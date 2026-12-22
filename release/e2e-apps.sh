#!/usr/bin/env bash
# Uji ujung ke ujung: seluruh umur aplikasi lewat HTTP panel, di Ubuntu dengan systemd, Caddy, SSH, dan penyimpanan S3
# sungguhan. Dipakai job apps-test di .github/workflows/ci.yml, dijalankan dari checkout sesudah Shiplite terpasang dan
# `e2e-s3.sh start`. Panel dibuka lewat pintu lokal (http://localhost:4600, sama dengan terowongan SSH); pintu lain
# diuji e2e-panel.sh.
#
#   1      dua socket agent: pemilik, mode, dan grup proses panel
#   2-3    akun panel, lalu semua halaman yang hanya membaca
#   4-6    daftarkan dua aplikasi, isi variabel, deploy pertama lewat SSH dengan kunci dari jawaban panel
#   7      variabel aplikasi yang sedang jalan, dibaca lagi lewat Perintah
#   8-9    perintah panjang: pekerjaan kedua ditolak, dihentikan, dan selamat dari panel yang dimulai ulang
#   10     aplikasi dengan agent-access: diterima di agent.sock, ditolak di admin.sock
#   11-14  penyimpanan, pencadangan, kepala berkas (Range), pemeriksaan, pemulihan, cadangan malam
#   15     pengaturan notifikasi: panel me-restart dirinya, nilai yang sah dan nilai yang dikembalikan
#   16-18  hapus aplikasi, deploy aplikasi lain, daftar ulang nama yang sama
#   19     tidak ada rahasia di journald, catatan pekerjaan, log, audit, dan argumen proses; tidak ada sisa
#
# S3_ENV=<berkas dari e2e-s3.sh>. Mengubah banyak hal di server: jangan dijalankan di server sungguhan.
# Butuh sudo, curl, jq, ssh, dan node 24.
set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
E2E_NAME="e2e aplikasi"
# shellcheck source=release/e2e-lib.sh
. "$HERE/e2e-lib.sh"

A="uji-satu"
B="uji-dua"
ADMIN_USER="pengelola-ci"
PANEL_SCHEME="http"
PANEL_HOST="localhost:4600"
# Mulai ulang dan pemulihan menunggu aplikasi sehat sebelum menjawab.
CURL_MAX_TIME=150
PROCESSES="$WORK/proses.txt"
PANEL_DROP_IN="/etc/systemd/system/app@panel.service.d/90-ci-tolak.conf"
STARTED="@$(date +%s)"
CODE=""         # kode HTTP dari call/expect terakhir
JOB=""          # id pekerjaan terakhir
JOB_STATUS=""
JOB_ERROR=""
JOB_LOG=""
WATCH_PID=""
TIMER_STOPPED=""  # terisi selama timer cadangan malam dihentikan
UNLOCKED_UNTIL=0
declare -A PORTS=()

# shellcheck source=/dev/null
. "${S3_ENV:?isi S3_ENV dengan berkas dari e2e-s3.sh}"

stop_watch() {
  if [[ -n "$WATCH_PID" ]]; then sudo pkill -TERM -f 'secrets\.mjs watch' || true; fi
  WATCH_PID=""
}

apps_cleanup() {
  stop_watch
  if sudo test -e "$PANEL_DROP_IN"; then
    sudo rm -f "$PANEL_DROP_IN"
    sudo systemctl daemon-reload
  fi
  if [[ -n "$TIMER_STOPPED" ]]; then sudo systemctl start shiplite-backup.timer; fi
  sudo rm -f -- "$PROCESSES"
  e2e_cleanup
}
trap apps_cleanup EXIT

# Kunci 32 byte dalam base64url: dicari juga dalam bentuk lain yang bisa muncul di log. Argumen: nama, kunci.
add_key_secret() {
  local hex
  hex="$(printf '%s=' "$2" | basenc --base64url -d | od -An -v -tx1 | tr -d ' \n')"
  add_secret "$1" "$2"
  add_secret "$1 (hex)" "$hex"
  add_secret "$1 (hex besar)" "${hex^^}"
  add_secret "$1 (base64)" "$(tr '_-' '/+' <<< "$2")"
}

# Dipanggil fail: keadaan server dan catatan terakhir. fail menyamarkan rahasia uji di keluarannya.
diagnose() {
  echo "--- jawaban panel terakhir (HTTP $CODE): $(head -c 2000 "$BODY") $(cat "$CURL_ERROR")"
  echo "--- unit Shiplite"
  sudo systemctl list-units --all --no-pager --no-legend 'app@*' 'app-worker@*' 'shiplite-*' caddy.service ci-s3.service
  echo "--- journald: agent, pekerjaan, perintah"
  sudo journalctl --since="$STARTED" --no-pager -n 60 -t shiplite-agent -t shiplite-job -t shiplite-backup
  sudo journalctl --since="$STARTED" --no-pager -n 40 -u 'shiplite-job-*' -u 'shiplite-exec-*'
  echo "--- journald: aplikasi dan panel"
  sudo journalctl --since="$STARTED" --no-pager -n 60 -u 'app@*'
  if [[ -n "$JOB" ]]; then
    echo "--- pekerjaan $JOB"
    sudo sh -c 'cat "$1"/job.json; tail -c 4000 "$1"/log.*' sh "/var/lib/shiplite/jobs/$JOB"
  fi
}

# call METODE PATH [JSON] → CODE dan $BODY.
call() {
  if [[ "$1" == "GET" ]]; then CODE="$(panel_request "$2" -b "$JAR")"; else CODE="$(panel_post "$2" "${3:-"{}"}" "$1")"; fi
}

# expect KODE METODE PATH [JSON]
expect() {
  call "${@:2}"
  if [[ "$CODE" != "$1" ]]; then fail "$2 ${3%%\?*} menjawab $CODE, seharusnya $1"; fi
}

# Seperti expect, dengan kode 2FA baru di dalam JSON-nya. Satu kode hanya berlaku sekali, jadi bisa menunggu 30 detik.
expect_with_code() {
  local json
  next_totp
  json="$(E2E_TOTP="$TOTP" jq -c '. + {code: env.E2E_TOTP}' <<< "$4")"
  expect "$1" "$2" "$3" "$json"
}

body() {
  jq -r "$1" "$BODY"
}

# equals YANG_DIPERIKSA DIDAPAT SEHARUSNYA
equals() {
  if [[ "$2" != "$3" ]]; then fail "$1: \"$(redact <<< "$2")\", seharusnya \"$(redact <<< "$3")\""; fi
}

# Variabel dan Perintah aplikasi A terbuka 10 menit; minta kode lagi sebelum habis.
unlock_a() {
  if (($(date +%s) < UNLOCKED_UNTIL)); then return 0; fi
  expect_with_code 200 POST /api/unlock "{\"app\":\"$A\"}"
  UNLOCKED_UNTIL=$(($(date +%s) + 480))
}

# Tunggu pekerjaan $JOB selesai, juga selagi panel dimulai ulang. Hasil: JOB_STATUS, JOB_ERROR.
wait_job() {
  local end=$((SECONDS + ${1:-120})) row
  while ((SECONDS < end)); do
    call GET /api/jobs
    if [[ "$CODE" == "200" ]]; then
      row="$(jq -c --arg id "$JOB" '.[] | select(.id == $id)' "$BODY")"
      JOB_STATUS="$(jq -r .status <<< "$row")"
      JOB_ERROR="$(jq -r '.error // empty' <<< "$row")"
      if [[ "$JOB_STATUS" != "running" ]]; then return 0; fi
    fi
    sleep 1
  done
  fail "pekerjaan $JOB belum selesai setelah ${1:-120} detik"
}

# Log pekerjaan $JOB lewat panel. Hasil: JOB_LOG.
read_job_log() {
  expect 200 GET "/api/jobs/$JOB?offset=0"
  JOB_LOG="$(body .text)"
}

# Pekerjaan yang baru dijawab panel harus berakhir dengan STATUS. Argumen: nama untuk pesan, status, batas detik.
job_ends() {
  JOB="$(body '.job.id // empty')"
  if [[ -z "$JOB" ]]; then fail "$1: jawaban panel tidak memuat pekerjaan"; fi
  wait_job "${3:-120}"
  if [[ "$JOB_STATUS" != "$2" ]]; then fail "$1: pekerjaan $JOB berakhir \"$JOB_STATUS\", seharusnya \"$2\" ($(redact <<< "$JOB_ERROR"))"; fi
}

# Perintah di tab Perintah aplikasi A sampai selesai. Hasil: JOB_LOG.
run_command() {
  unlock_a
  expect 200 POST "/api/apps/$A/exec" "$(E2E_COMMAND="$1" jq -nc '{command: env.E2E_COMMAND}')"
  job_ends "perintah" ok
  read_job_log
}

main_pid() {
  systemctl show -p MainPID --value "$1"
}

group_ids() {
  sudo awk '$1 == "Groups:" { $1 = ""; print $0 " " }' "/proc/$1/status"
}

# Daftarkan aplikasi lewat panel dan simpan kunci SSH-nya, seperti pemilik yang menyalinnya ke GitHub.
register() {
  local app="$1" line port
  expect 200 POST /api/manifest/check "$(manifest "$app" null)"
  equals "isian deploy.json $app" "$(body '.problems | join("; ")')" ""
  port="$(body .port)"
  expect_with_code 200 POST /api/apps "{\"name\":\"$app\",\"port\":$port}"
  equals "port $app" "$(body .port)" "$port"
  PORTS[$app]="$port"
  (umask 077 && body .privateKey > "$WORK/kunci-$app")
  printf 'shiplite-uji %s\n' "$(body .hostKey)" > "$WORK/known_hosts-$app"
  # Baris pertama badan kunci OpenSSH sama untuk semua kunci ed25519.
  while IFS= read -r line; do add_secret "kunci SSH $app" "$line"; done < <(grep -v -- '-----' "$WORK/kunci-$app" | sed 1d | grep -E '.{8}')
}

# {"manifest": …} untuk aplikasi uji. Argumen: nama, port (null = minta usulan).
manifest() {
  jq -nc --arg name "$1" --argjson port "$2" '{manifest: ({
    name: $name, type: "node", node: "24", domains: ["\($name).example.test"],
    package: ["server.js", "data.js", "socket.js"], start: ["node", "server.js"], health: "/health",
    shared: ["data"], backup: ["data/app.db", "data/unggahan"], memory: "200M", required_env: ["E2E_RAHASIA"]
  } + (if $port == null then {} else {port: $port} end))}'
}

# Deploy seperti .github/workflows/deploy.yml: paket lewat SSH dengan kunci dari panel. Argumen: aplikasi, sha, judul.
# Mencetak keluaran server; kode keluar = kode ssh. SSH_KEY=<berkas> memakai kunci lain daripada yang terakhir.
ssh_deploy() {
  local app="$1" dir="$WORK/paket-$1"
  rm -rf -- "$dir"
  mkdir "$dir"
  cp "$HERE"/e2e/app/*.js "$dir/"
  manifest "$app" "${PORTS[$app]}" | jq .manifest > "$dir/deploy.json"
  printf '%s\n' "$3" > "$dir/.shiplite-commit"
  tar --owner=0 --group=0 -czf "$WORK/$app.tgz" -C "$dir" deploy.json server.js data.js socket.js .shiplite-commit
  ssh -i "${SSH_KEY:-$WORK/kunci-$app}" -o IdentitiesOnly=yes -o BatchMode=yes -o StrictHostKeyChecking=yes -o ConnectTimeout=20 \
    -o UserKnownHostsFile="$WORK/known_hosts-$app" -o HostKeyAlias=shiplite-uji \
    deploy@127.0.0.1 "deploy $2 contoh/$app" < "$WORK/$app.tgz" 2>&1
}

deploy() {
  local out release
  out="$(ssh_deploy "$@")" || fail "deploy $1 lewat SSH gagal: $(redact <<< "$out")"
  release="$(curl -fsS --max-time 5 "http://127.0.0.1:${PORTS[$1]}/health" | jq -r '.release // empty')" \
    || fail "$1 tidak menjawab /health setelah deploy"
  if [[ "$release" != *"-${2:0:12}"* ]]; then fail "$1 menjawab release \"$release\", seharusnya memuat ${2:0:12}"; fi
  expect 200 GET "/api/apps/$1"
  equals "status $1" "$(body .unit.active)" "active"
  equals "judul commit $1" "$(body .current.title)" "$3"
  equals "sha $1" "$(body .current.sha)" "$2"
}

# sshd sendiri harus menolak kuncinya. Deploy yang gagal saja belum cukup: untuk aplikasi yang tidak terdaftar, perintah
# di server juga gagal walaupun kuncinya masih diterima. Argumen: aplikasi, berkas kunci, keadaan.
key_refused() {
  local out rc=0
  out="$(SSH_KEY="$2" ssh_deploy "$1" "$(random_hex 20)" "tidak boleh masuk")" || rc=$?
  if [[ "$rc" != "255" || "$out" != *"Permission denied"* ]]; then
    fail "kunci SSH $1 $3 tidak ditolak sshd (kode keluar ssh $rc): $out"
  fi
}

# Jumlah kunci aplikasi di authorized_keys.
authorized_lines() {
  sudo awk -v comment="deploy-$1" '$NF == comment { n++ } END { print n + 0 }' /home/deploy/.ssh/authorized_keys
}

# Pemilik, mode, tujuan symlink, dan isi semua berkas di data aplikasi. Isi app.db diperiksa terpisah (data.js), karena
# databasenya terus dibuka; salinan *.sebelum-restore-* dari pemulihan tidak ikut.
snapshot() {
  # shellcheck disable=SC2016 # $1 milik sh yang dijalankan sudo
  sudo sh -c 'cd "$1" && {
    find . ! -path "*.sebelum-restore-*" ! -name "app.db-*" -printf "%p|%y|%u:%g|%m|%l\n"
    find . -type f ! -path "*.sebelum-restore-*" ! -name "app.db*" -exec sha256sum {} +
  } | LC_ALL=C sort' sh "/srv/apps/$1/shared"
}

# Tunggu panel baru (startedAt berganti) dan hasil simpan notifikasinya. Argumen: startedAt lama, state yang ditunggu.
wait_saved() {
  local end=$((SECONDS + 120)) state=""
  while ((SECONDS < end)); do
    call GET /api/notifications
    if [[ "$CODE" == "200" && "$(body .startedAt)" != "$1" ]]; then
      state="$(body '.lastSave.state // empty')"
      if [[ "$state" == "$2" ]]; then return 0; fi
    fi
    sleep 1
  done
  fail "simpan notifikasi: keadaan terakhir \"$state\", seharusnya \"$2\" di panel yang baru dimulai"
}

random_hex() {
  head -c "$1" /dev/urandom | od -An -tx1 | tr -d ' \n'
}

# --------------------------------------------------------------------------------------------------------------
# Argumen semua proses dicatat sejak awal. Berkas hasilnya milik root.
sudo node "$HERE/e2e/secrets.mjs" watch "$PROCESSES" &
WATCH_PID=$!

add_secret "kunci penyimpanan S3" "$S3_SECRET_KEY"

step "1. Dua socket agent"

equals "admin.sock" "$(sudo stat -c '%F %U:%G %a' /run/shiplite/admin.sock)" "socket root:platform-admin 660"
equals "agent.sock" "$(sudo stat -c '%F %U:%G %a' /run/shiplite/agent.sock)" "socket root:platform-agent 660"
for unit in shiplite-admin.socket shiplite-agent.socket; do
  equals "$unit" "$(systemctl is-active "$unit")" "active"
  equals "$unit saat server menyala" "$(systemctl is-enabled "$unit")" "enabled"
done
equals "anggota grup platform-admin" "$(getent group platform-admin | cut -d: -f4)" "app-panel"
admin_gid="$(getent group platform-admin | cut -d: -f3)"
panel_pid="$(main_pid app@panel)"
if [[ "$(group_ids "$panel_pid")" != *" $admin_gid "* ]]; then
  fail "proses panel (pid $panel_pid) tidak punya grup platform-admin; grup prosesnya:$(group_ids "$panel_pid")"
fi
ok "pemilik dan mode socket benar; hanya proses panel yang punya grup platform-admin"

# --------------------------------------------------------------------------------------------------------------
step "2. Akun panel"

wait_panel_ok /api/health || fail "panel tidak menjawab di http://localhost:4600"
password="$(random_hex 12)"
expect 200 GET /api/setup/status
if [[ "$(body .firstAdmin)" == "true" ]]; then
  setup_output="$(sudo shiplite panel-setup-code)" || fail "shiplite panel-setup-code gagal"
else
  setup_output="$(sudo shiplite panel-user add "$ADMIN_USER")" || fail "shiplite panel-user add gagal"
fi
setup="$(setup_code <<< "$setup_output")"
if [[ -z "$setup" ]]; then fail "perintah panel tidak mencetak kode penyiapan"; fi
create_account "$setup" "$ADMIN_USER" "$password"
ok "pengguna $ADMIN_USER masuk dengan 2FA"

# --------------------------------------------------------------------------------------------------------------
step "3. Halaman yang hanya membaca, lewat admin.sock"

for path in overview version checks dns runtimes jobs users notifications backup doors audit alerts; do
  expect 200 GET "/api/$path"
  jq -e . "$BODY" > /dev/null || fail "GET /api/$path bukan JSON"
done
expect 200 GET /api/version
equals "versi di panel" "$(body .version)" "$(sudo cat /usr/local/lib/shiplite/VERSION)"
ok "semua menjawab 200"

# --------------------------------------------------------------------------------------------------------------
step "4. Daftarkan dua aplikasi"

register "$A"
UNLOCKED_UNTIL=$(($(date +%s) + 480)) # mendaftarkan juga membuka Variabel dan Perintah
register "$B"
if [[ "${PORTS[$A]}" == "${PORTS[$B]}" ]]; then fail "dua aplikasi baru mendapat port yang sama: ${PORTS[$A]}"; fi
expect 200 GET "/api/apps/$A"
equals "versi aktif $A sebelum deploy" "$(body .current)" "null"
ok "$A di port ${PORTS[$A]}, $B di port ${PORTS[$B]}"

# --------------------------------------------------------------------------------------------------------------
step "5. Variabel sebelum deploy pertama"

secret_value="rahasia-$(random_hex 12)"
add_secret "variabel E2E_RAHASIA" "$secret_value"
values="$(E2E_VALUE="$secret_value" jq -nc '{values: {E2E_RAHASIA: env.E2E_VALUE, E2E_TAMPAK: "sebelum deploy"}}')"
expect 200 PUT "/api/apps/$A/env" "$values"
equals "variabel $A sebelum deploy" "$(body '.restart | "\(.ok) \(.skipped)"')" "true true"
expect 200 PUT "/api/apps/$B/env" "$values"
ok "tersimpan tanpa memulai ulang apa pun"

# --------------------------------------------------------------------------------------------------------------
step "6. Deploy pertama lewat SSH dengan kunci dari panel"

deploy "$A" "$(random_hex 20)" 'Halaman depan baru: "é" & <b>'
deploy "$B" "$(random_hex 20)" "Rilis pertama aplikasi kedua"
ok "dua aplikasi sehat, judul commit tampil di riwayat"

# --------------------------------------------------------------------------------------------------------------
step "7. Variabel aplikasi yang sedang jalan"

# Karakter yang punya arti khusus di .env, systemd, dan shell harus sampai apa adanya.
# shellcheck disable=SC2016
visible='nilai "kutip" $HOME #bukan komentar \ é'
pid_before="$(main_pid "app@$A")"
expect 200 PUT "/api/apps/$A/env" \
  "$(E2E_VALUE="$secret_value" E2E_VISIBLE="$visible" jq -nc '{values: {E2E_RAHASIA: env.E2E_VALUE, E2E_TAMPAK: env.E2E_VISIBLE, E2E_LAIN: "1"}}')"
equals "mulai ulang $A" "$(body .restart.ok)" "true"
if [[ "$(main_pid "app@$A")" == "$pid_before" ]]; then fail "$A tidak dimulai ulang setelah variabelnya berubah"; fi
expect 200 GET "/api/apps/$A/env"
equals "nama variabel $A" "$(body '.keys | sort | join(",")')" "E2E_LAIN,E2E_RAHASIA,E2E_TAMPAK"
# Rahasia lewat berkas, bukan argumen: pencatat proses di langkah 19 juga melihat grep ini.
if grep -qF -f <(printf '%s\n' "$secret_value") "$BODY"; then fail "daftar variabel memuat nilainya"; fi
run_command "printenv E2E_TAMPAK"
equals "nilai E2E_TAMPAK" "$JOB_LOG" "$visible"
run_command "id -un"
equals "pengguna yang menjalankan perintah" "$JOB_LOG" "app-$A"
ok "tiga nilai disimpan dengan satu kali mulai ulang dan terbaca persis oleh aplikasi"

# --------------------------------------------------------------------------------------------------------------
step "8. Pekerjaan kedua ditolak, perintah dihentikan"

unlock_a
expect 200 POST "/api/apps/$A/exec" '{"command":"sleep 300"}'
JOB="$(body .job.id)"
for ((i = 0; i < 20; i++)); do
  if systemctl is-active --quiet "shiplite-exec-$JOB"; then break; fi
  sleep 0.5
done
equals "unit perintah" "$(systemctl is-active "shiplite-exec-$JOB")" "active"
expect 424 POST /api/dns/sync
if [[ "$(body .error)" != *"Pekerjaan lain sedang berjalan"* ]]; then fail "pekerjaan kedua ditolak dengan pesan lain: $(body .error)"; fi
expect 200 POST "/api/jobs/$JOB/stop"
wait_job 45
equals "status setelah dihentikan" "$JOB_STATUS" "stopped"
if systemctl is-active --quiet "shiplite-exec-$JOB"; then fail "unit perintah masih jalan setelah dihentikan"; fi
if pgrep -u "app-$A" -x sleep > /dev/null; then fail "proses sleep milik $A masih hidup setelah dihentikan"; fi
ok "pekerjaan kedua ditolak; perintah berhenti beserta prosesnya"

# --------------------------------------------------------------------------------------------------------------
step "9. Pekerjaan tetap jalan selagi panel dimulai ulang"

# Penanda ini sengaja tampil di argumen proses, journald, audit, dan log pekerjaan: pembanding untuk langkah 19.
marker="penanda-$(random_hex 8)"
for place in journald proses log audit; do add_secret "penanda-$place" "$marker"; done
unlock_a
expect 200 POST "/api/apps/$A/exec" "{\"command\":\"sh -c \\\"echo $marker; sleep 20; echo selesai\\\"\"}"
JOB="$(body .job.id)"
job_pid="$(main_pid "shiplite-job-$JOB")"
panel_pid="$(main_pid app@panel)"
call POST /api/apps/panel/restart # koneksinya boleh putus: panel yang menjawab ikut berhenti
wait_panel_ok /api/session -b "$JAR" || fail "panel tidak kembali dalam $WAIT_SECONDS detik setelah dimulai ulang"
if [[ "$(main_pid app@panel)" == "$panel_pid" ]]; then fail "proses panel tidak berganti"; fi
equals "pid unit pekerjaan" "$(main_pid "shiplite-job-$JOB")" "$job_pid"
wait_job 60
equals "status pekerjaan" "$JOB_STATUS" "ok"
read_job_log
equals "log pekerjaan" "$JOB_LOG" "$marker"$'\n'"selesai"
ok "panel berganti proses, pekerjaan selesai dengan log lengkap"

# --------------------------------------------------------------------------------------------------------------
step "10. Aplikasi dengan agent-access"

ask() {
  run_command "node socket.js /run/shiplite/$1 '$2'"
}
ask agent.sock '{"op":"list"}'
equals "agent.sock tanpa agent-access" "$JOB_LOG" "ditolak EACCES"
sudo shiplite agent-access "$A"
ask agent.sock '{"op":"list"}'
equals "list di agent.sock" "$JOB_LOG" "diterima 3"
ask agent.sock '{"op":"job-list"}'
equals "operasi admin di agent.sock" "$JOB_LOG" "dijawab operasi tidak dikenal"
ask agent.sock '{"op":"env-set","name":"panel","key":"NODE_OPTIONS","value":"--inspect"}'
if [[ "$JOB_LOG" != "dijawab "*"tidak dapat diubah lewat socket ini" ]]; then fail "env panel di agent.sock: \"$JOB_LOG\""; fi
ask admin.sock '{"op":"list"}'
equals "admin.sock dengan agent-access" "$JOB_LOG" "ditolak EACCES"
equals "anggota grup platform-admin" "$(getent group platform-admin | cut -d: -f4)" "app-panel"
ok "agent.sock menerima operasi dasar saja; admin.sock tidak bisa dibuka"

# --------------------------------------------------------------------------------------------------------------
step "11. Penyimpanan cadangan"

# Timer malam (20:00-20:15 UTC) tidak boleh menyela: ia akan menambah cadangan dan menolak pekerjaan uji.
equals "timer cadangan" "$(systemctl is-active shiplite-backup.timer)" "active"
TIMER_STOPPED=1
sudo systemctl stop shiplite-backup.timer
for ((i = 0; i < 60; i++)); do
  if [[ "$(systemctl show -p ActiveState --value shiplite-backup.service)" == "inactive" ]]; then break; fi
  sleep 1
done
keys="$(node "$HERE/e2e/backup-key.mjs" new)"
public_key="$(jq -r .publicKey <<< "$keys")"
private_key="$(jq -r .privateKey <<< "$keys")"
add_secret "kunci privat cadangan" "$private_key"
add_key_secret "kunci privat cadangan tanpa awalan" "${private_key#spb-priv-}"
storage="$(E2E_S3_SECRET="$S3_SECRET_KEY" jq -nc --arg e "$S3_ENDPOINT" --arg b "$S3_BUCKET" --arg r "$S3_REGION" \
  --arg a "$S3_ACCESS_KEY" --arg p "$public_key" \
  '{publicKey: $p, storage: {endpoint: $e, bucket: $b, region: $r, accessKeyId: $a, secretAccessKey: env.E2E_S3_SECRET}}')"
expect_with_code 200 PUT /api/backup/storage "$storage"
expect 200 GET /api/backup
equals "pengaturan cadangan" "$(body '"\(.configured) \(.bucket) \(.region) \(.publicKey)"')" "true $S3_BUCKET $S3_REGION $public_key"
if grep -qF -f <(printf '%s\n' "$S3_SECRET_KEY" "$S3_ACCESS_KEY") "$BODY"; then fail "GET /api/backup memuat kredensial penyimpanan"; fi
equals "backup.json" "$(sudo stat -c '%U:%G %a' /etc/shiplite/backup.json)" "root:root 600"
ok "penyimpanan diuji dan disimpan"

# --------------------------------------------------------------------------------------------------------------
step "12. Cadangkan, ambil kepala berkas, periksa"

run_command "node data.js isi"
equals "data uji" "$JOB_LOG" "catatan=200 asli=200"
snapshot "$A" > "$WORK/sebelum.txt"
expect 200 POST /api/backup/now "{\"app\":\"$A\"}"
job_ends "pencadangan $A" ok

expect 200 GET "/api/backup/$A"
equals "jumlah cadangan $A" "$(body length)" "1"
backup_key="$(body '.[0].key')"
backup_bytes="$(body '.[0].bytes')"
expect 200 GET "/api/backup/$A/header?key=$(jq -rn --arg k "$backup_key" '$k | @uri')"
header="$(body .header)"
equals "kepala berkas" "$(base64 -d <<< "$header" | wc -c) $(base64 -d <<< "$header" | head -c 4)" "48 SPB1"
# Server S3 benar-benar menjawab sebagian: 206 dengan 48 byte, bukan seluruh berkas.
ranged="$(sudo cat "$S3_ACCESS_LOG" | jq -rs '[.[] | select(.request.headers.Range == ["bytes=0-47"])] | last | "\(.status) \(.size)"')"
equals "jawaban S3 untuk kepala berkas ($backup_bytes byte)" "$ranged" "206 48"

file_key="$(E2E_KEY="$private_key" E2E_HEADER="$header" jq -nc '{privateKey: env.E2E_KEY, header: env.E2E_HEADER}' \
  | node "$HERE/e2e/backup-key.mjs" file "$public_key")"
add_key_secret "kunci berkas cadangan" "$file_key"
file_request="$(E2E_FILE_KEY="$file_key" jq -nc --arg k "$backup_key" '{key: $k, fileKey: env.E2E_FILE_KEY}')"
expect 200 POST "/api/backup/$A/verify" "$file_request"
job_ends "pemeriksaan cadangan" ok
read_job_log
if [[ "$JOB_LOG" != *"✓ Cadangan dapat dibuka dan isinya utuh."* ]]; then fail "log pemeriksaan tidak menyatakan cadangan utuh"; fi

wrong_key="$(head -c 32 /dev/urandom | base64 | tr '+/' '-_' | tr -d '=\n')"
expect 200 POST "/api/backup/$A/verify" "$(E2E_FILE_KEY="$wrong_key" jq -c '.fileKey = env.E2E_FILE_KEY' <<< "$file_request")"
job_ends "pemeriksaan dengan kunci yang salah" failed
if sudo test -e "/run/shiplite/jobs/$JOB"; then fail "kunci berkas masih ada di /run/shiplite/jobs"; fi
ok "cadangan terbuka dengan kunci berkasnya saja; kunci yang salah ditolak"

# --------------------------------------------------------------------------------------------------------------
step "13. Pulihkan"

unlock_a
expect 200 PUT "/api/apps/$A/env" '{"values":{"E2E_TAMPAK":"sesudah dicadangkan"}}'
run_command "node data.js rusak"
equals "data yang dirusak" "$JOB_LOG" "catatan=1 asli=0"
expect_with_code 200 POST "/api/backup/$A/restore" "$(jq -c --arg n "$A" '. + {withEnv: true, confirm: $n}' <<< "$file_request")"
job_ends "pemulihan $A" ok 180
snapshot "$A" > "$WORK/sesudah.txt"
if ! diff -u "$WORK/sebelum.txt" "$WORK/sesudah.txt" > "$WORK/beda.txt"; then
  fail "pemilik, mode, atau isi data $A berbeda setelah dipulihkan:"$'\n'"$(redact < "$WORK/beda.txt")"
fi
run_command "node data.js hitung"
equals "isi database setelah dipulihkan" "$JOB_LOG" "catatan=200 asli=200"
run_command "printenv E2E_TAMPAK"
equals "variabel setelah dipulihkan" "$JOB_LOG" "$visible"
expect 200 GET "/api/apps/$A"
equals "$A setelah dipulihkan" "$(body .unit.active)" "active"
curl -fsS --max-time 5 -o /dev/null "http://127.0.0.1:${PORTS[$A]}/health" || fail "$A tidak sehat setelah dipulihkan"
ok "isi, pemilik, dan mode sama dengan saat dicadangkan; aplikasi sehat"

# --------------------------------------------------------------------------------------------------------------
step "14. Cadangan malam (unit yang dipanggil timer)"

equals "timer cadangan saat server menyala" "$(systemctl is-enabled shiplite-backup.timer)" "enabled"
sudo systemctl start shiplite-backup.service || fail "shiplite-backup.service gagal"
expect 200 GET /api/backup
equals "hasil cadangan malam" "$(body '"\(.lastRun.ok) \([.apps[] | select(.planned) | "\(.name)=\(.last.ok)"] | sort | join(","))"')" \
  "true panel=true,$B=true,$A=true"
ok "semua aplikasi dan panel ikut dicadangkan"

# --------------------------------------------------------------------------------------------------------------
step "15. Notifikasi: panel me-restart dirinya"

save_notifications() {
  expect_with_code 202 PUT /api/notifications "$(E2E_TOKEN="$1" jq -nc --arg z "$2" '{values: {TELEGRAM_BOT_TOKEN: env.E2E_TOKEN, ALERT_TIMEZONE: $z}}')"
}
panel_env_sum() {
  sudo sha256sum /srv/apps/panel/shared/.env
}
# Token tanpa chat ID: disimpan, tetapi belum ada pesan yang dikirim ke luar.
telegram="1234567890:$(random_hex 20)"
add_secret "token Telegram" "${telegram#*:}"
expect 200 GET /api/notifications
started_at="$(body .startedAt)"
save_notifications "$telegram" "Asia/Makassar"
wait_saved "$started_at" applied
equals "Telegram setelah disimpan" "$(body .telegram)" "no-chat"
ok "nilai yang sah: tersimpan, sesi tetap berlaku di panel yang baru"

# Nilai yang lolos pemeriksaan panel tetapi membuat unitnya gagal menyala.
sudo tee "$PANEL_DROP_IN" > /dev/null << 'UNIT'
[Service]
ExecStartPre=/bin/sh -c 'test "$$ALERT_TIMEZONE" != Asia/Jayapura'
UNIT
sudo systemctl daemon-reload
env_before="$(panel_env_sum)"
started_at="$(body .startedAt)"
second="1234567890:$(random_hex 20)"
add_secret "token Telegram kedua" "${second#*:}"
save_notifications "$second" "Asia/Jayapura"
wait_saved "$started_at" failed
equals ".env panel setelah dikembalikan" "$(panel_env_sum)" "$env_before"
equals "mode .env panel" "$(sudo stat -c '%U:%G %a' /srv/apps/panel/shared/.env)" "root:root 600"
expect 200 GET /api/audit
if ! jq -e 'map(select(.action == "notifications" and (.ok | not))) | length > 0' "$BODY" > /dev/null; then
  fail "audit tidak mencatat simpan notifikasi yang gagal"
fi
sudo rm -f "$PANEL_DROP_IN"
sudo systemctl daemon-reload
ok "nilai yang gagal: isi lama kembali persis, panel hidup, kegagalannya tercatat"

# --------------------------------------------------------------------------------------------------------------
step "16. Hapus $A, datanya disimpan"

equals "kunci $A di authorized_keys" "$(authorized_lines "$A")" "1"
cp "$WORK/kunci-$A" "$WORK/kunci-lama"
expect_with_code 200 POST "/api/apps/$A/remove" "{\"confirm\":\"$A\",\"purge\":false}"
job_ends "penghapusan $A" ok
expect 424 GET "/api/apps/$A"
if systemctl is-active --quiet "app@$A"; then fail "app@$A masih jalan setelah dihapus"; fi
if sudo test -e "/etc/caddy/sites/$A.caddy"; then fail "situs Caddy $A masih ada setelah dihapus"; fi
equals "authorized_keys" "$(sudo stat -c '%U:%G %a' /home/deploy/.ssh/authorized_keys)" "deploy:deploy 600"
equals "kunci $A di authorized_keys setelah dihapus" "$(authorized_lines "$A")" "0"
equals "kunci $B di authorized_keys setelah $A dihapus" "$(authorized_lines "$B")" "1"
key_refused "$A" "$WORK/kunci-lama" "setelah aplikasinya dihapus"
deploy "$B" "$(random_hex 20)" "Deploy sesudah aplikasi lain dihapus"
ok "$A hilang, kuncinya ditolak, dan deploy $B tetap berhasil"

# --------------------------------------------------------------------------------------------------------------
step "17. Daftarkan lagi $A"

register "$A"
UNLOCKED_UNTIL=$(($(date +%s) + 480))
equals "authorized_keys" "$(sudo stat -c '%U:%G %a' /home/deploy/.ssh/authorized_keys)" "deploy:deploy 600"
expect 200 GET "/api/apps/$A"
equals "versi aktif $A sebelum deploy" "$(body .current)" "null"
equals "kunci $A di authorized_keys setelah didaftarkan lagi" "$(authorized_lines "$A")" "1"
key_refused "$A" "$WORK/kunci-lama" "yang lama, setelah namanya didaftarkan lagi,"
deploy "$A" "$(random_hex 20)" "Kembali dengan nama yang sama"
run_command "node data.js hitung"
equals "data lama" "$JOB_LOG" "catatan=200 asli=200"
snapshot "$A" > "$WORK/kembali.txt"
if ! diff -u "$WORK/sebelum.txt" "$WORK/kembali.txt" > "$WORK/beda.txt"; then
  fail "pemilik, mode, atau isi data $A berbeda setelah didaftarkan lagi:"$'\n'"$(redact < "$WORK/beda.txt")"
fi
ok "kunci lama tetap ditolak; data dan variabel lama dipakai lagi, pemiliknya tetap benar"

# --------------------------------------------------------------------------------------------------------------
step "18. Hapus beserta datanya, lalu daftarkan dari nol"

expect_with_code 200 POST "/api/apps/$A/remove" "{\"confirm\":\"$A\",\"purge\":true}"
job_ends "penghapusan $A beserta datanya" ok
if sudo test -e "/srv/apps/$A"; then fail "/srv/apps/$A masih ada setelah dihapus beserta datanya"; fi
if id "app-$A" > /dev/null 2>&1; then fail "pengguna app-$A masih ada"; fi
equals "sisa folder penghapusan" "$(sudo find /srv/apps -maxdepth 1 -name '.hapus-*')" ""
register "$A"
UNLOCKED_UNTIL=$(($(date +%s) + 480))
expect 200 PUT "/api/apps/$A/env" "$values"
deploy "$A" "$(random_hex 20)" "Mulai dari nol"
run_command "node data.js hitung"
equals "database baru" "$JOB_LOG" "catatan=0 asli=0"
equals "folder shared" "$(sudo stat -c '%U:%G %a' "/srv/apps/$A/shared")" "root:app-$A 750"
equals ".env" "$(sudo stat -c '%U:%G %a' "/srv/apps/$A/shared/.env")" "root:root 600"
equals "berkas data yang bukan milik app-$A" "$(sudo find "/srv/apps/$A/shared/data" ! -user "app-$A" -o ! -group "app-$A")" ""
for app in "$A" "$B"; do
  expect_with_code 200 POST "/api/apps/$app/remove" "{\"confirm\":\"$app\",\"purge\":true}"
  job_ends "penghapusan $app beserta datanya" ok
done
expect 200 GET /api/overview
equals "aplikasi yang tersisa" "$(sudo shiplite list --json | jq -r 'map(.name) | join(",")')" "panel"
ok "nama yang sama mulai dari kosong; sesudah dibersihkan hanya panel yang tersisa"

# --------------------------------------------------------------------------------------------------------------
step "19. Tidak ada rahasia di log dan tidak ada sisa"

stop_watch
for ((i = 0; i < 50; i++)); do
  if sudo test -s "$PROCESSES"; then break; fi
  sleep 0.2
done
sudo node --disable-warning=ExperimentalWarning "$HERE/e2e/secrets.mjs" scan "$SECRETS" "$STARTED" "$PROCESSES" "$WORK" \
  || fail "rahasia uji tertinggal di tempat yang disebut di atas"
equals "kunci di /run/shiplite/jobs" "$(sudo find /run/shiplite/jobs -type f)" ""
equals "sisa folder kerja cadangan" "$(sudo find /var/tmp/shiplite-backup -mindepth 1)" ""
equals "unit Shiplite yang gagal" "$(systemctl list-units --all --failed --no-legend --plain 'shiplite-*' 'app@*' | awk '{ print $1 }')" ""
equals "izin catatan pekerjaan" "$(sudo stat -c '%U:%G %a' /var/lib/shiplite/jobs)" "root:root 700"
ok "journald, catatan pekerjaan, log, audit, /tmp, dan argumen proses yang tertangkap bersih"

printf '\n✓ e2e aplikasi lolos\n'

#!/usr/bin/env bash
# Uji ujung ke ujung: perbarui server yang memakai rilis terbitan sebelumnya ke paket ini. Dipakai job upgrade-test di
# .github/workflows/ci.yml, di runner yang belum pernah dipasangi Shiplite.
#
#   bash release/e2e-upgrade.sh <versi lama, mis. v0.3.0-rc.1> <shiplite.tar.gz yang baru>
#
#   1  pasang rilis lama dari GitHub, buat akun panel, deploy satu aplikasi
#   2  perbarui engine saja: aplikasi dan panel lama tidak disentuh, dan panel lama tetap bekerja lewat agent.sock
#   3  perbarui seperti biasa: panel baru menjangkau admin.sock, aplikasi tetap tidak dimulai ulang, sesi tetap berlaku
#   4  kembali ke rilis lama dengan langkah di engine/README.md bagian 8: aplikasi tidak dimulai ulang, lalu login,
#      mulai ulang, dan deploy bekerja di rilis lama
#   5  perbarui sekali lagi
#
# Memasang Shiplite: jangan dijalankan di server sungguhan. Butuh sudo, curl, jq, ssh, node 24, dan internet.
set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
E2E_NAME="e2e pembaruan"
# shellcheck source=release/e2e-lib.sh
. "$HERE/e2e-lib.sh"

OLD_VERSION="${1:?isi versi lama, mis. v0.3.0-rc.1}"
PACKAGE="${2:?isi path paket baru}"
APP="hello"
APP_SHA="4444444"
NEW_APP="hello-baru"   # didaftarkan lewat panel versi baru, sebelum kembali ke rilis lama
ADMIN_USER="pemilik-ci"
PANEL_SCHEME="http"
PANEL_HOST="localhost:4600"
CURL_MAX_TIME=60
CODE=""

# Dipanggil fail, yang menyamarkan rahasia uji di keluarannya.
diagnose() {
  echo "--- jawaban panel terakhir (HTTP $CODE): $(head -c 1000 "$BODY") $(cat "$CURL_ERROR")"
  sudo systemctl list-units --all --no-pager --no-legend 'app@*' 'shiplite-*'
  sudo stat -c '%F %U:%G %a %n' /run/shiplite/*
  sudo journalctl --no-pager -n 80 -u 'app@*' -u 'shiplite-admin*' -u 'shiplite-agent*'
  sudo tail -n 60 /var/log/shiplite/setup.log
}

call() {
  CODE="$(panel_request "$1" -b "$JAR")"
}

# expect_post KODE PATH JSON
expect_post() {
  CODE="$(panel_post "$2" "$3")"
  if [[ "$CODE" != "$1" ]]; then fail "POST $2 menjawab $CODE, seharusnya $1"; fi
}

# Deploy lewat SSH dengan kunci dari `register`, lalu catat proses dan release barunya. Argumen: sha.
deploy_app() {
  local out
  out="$(ssh -i "$WORK/kunci" -o IdentitiesOnly=yes -o BatchMode=yes -o StrictHostKeyChecking=accept-new -o ConnectTimeout=20 \
    -o UserKnownHostsFile="$WORK/known_hosts" deploy@127.0.0.1 "deploy $1 contoh/$APP" < "$WORK/$APP.tgz" 2>&1)" \
    || fail "deploy $APP lewat SSH gagal: $out"
  remember_app
  if [[ "$app_release" != *"-$1" ]]; then fail "$APP menjawab release \"$app_release\" setelah deploy, seharusnya …-$1"; fi
}

remember_app() {
  app_pid="$(main_pid "app@$APP")"
  app_release="$(curl -fsS --max-time 5 http://127.0.0.1:4900/health | jq -r '.release // empty')" || fail "$APP tidak menjawab /health"
}

# Panel dari paket baru: di grup platform-admin, dan rute yang hanya ada di admin.sock menjawab. Argumen: tahap.
new_panel_works() {
  wait_panel_ok /api/health || fail "panel tidak menjawab setelah $1"
  if ! in_admin_group; then fail "proses panel baru tidak punya grup platform-admin"; fi
  if [[ "$(sudo stat -c '%U:%G %a' /run/shiplite/admin.sock)" != "root:platform-admin 660" ]]; then fail "pemilik atau mode admin.sock salah"; fi
  for path in session overview "apps/$APP" version checks dns runtimes jobs backup; do expect 200 "/api/$path"; done
  expect 200 /api/version
  if [[ "$(jq -r .version "$BODY")" != "$new_version" ]]; then fail "/api/version bukan $new_version"; fi
}

expect() {
  call "$2"
  if [[ "$CODE" != "$1" ]]; then fail "GET $2 menjawab $CODE, seharusnya $1"; fi
}

main_pid() {
  systemctl show -p MainPID --value "$1"
}

in_admin_group() {
  local groups
  groups="$(sudo awk '$1 == "Groups:" { $1 = ""; print $0 " " }' "/proc/$(main_pid app@panel)/status")"
  [[ "$groups" == *" $(getent group platform-admin | cut -d: -f3) "* ]]
}

# Aplikasi biasa tidak boleh dimulai ulang oleh pembaruan. Argumen: tahap.
app_untouched() {
  local pid release
  pid="$(main_pid "app@$APP")"
  if [[ "$pid" != "$app_pid" ]]; then fail "$APP dimulai ulang oleh $1 (pid $app_pid → $pid)"; fi
  release="$(curl -fsS --max-time 5 http://127.0.0.1:4900/health | jq -r '.release // empty')" || fail "$APP tidak menjawab /health setelah $1"
  if [[ "$release" != "$app_release" ]]; then fail "$APP menjawab release \"$release\" setelah $1, sebelumnya \"$app_release\""; fi
}

# --------------------------------------------------------------------------------------------------------------
step "1. Server dengan Shiplite $OLD_VERSION"

sudo bash "$HERE/shiplite-install.sh" --version "$OLD_VERSION" install --runtime node:24
# Tanpa tunnel dan dengan sertifikat lokal: pintu panel diuji e2e-panel.sh. Keluarannya memuat kode penyiapan.
# shellcheck disable=SC2024 # berkas milik user ini, sengaja ditulis tanpa sudo
sudo SHIPLITE_PANEL_TUNNEL=off SHIPLITE_PANEL_IP_TLS=internal shiplite panel-deploy --ip 203.0.113.10 > "$WORK/panel-deploy.txt" 2>&1 \
  || fail "panel-deploy $OLD_VERSION gagal: $(tail -n 3 "$WORK/panel-deploy.txt")"
if [[ "v$(sudo cat /usr/local/lib/shiplite/VERSION)" != "$OLD_VERSION" ]]; then fail "versi yang terpasang bukan $OLD_VERSION"; fi

wait_panel_ok /api/health || fail "panel $OLD_VERSION tidak menjawab di http://localhost:4600"
setup="$(sudo shiplite panel-setup-code | setup_code)"
if [[ -z "$setup" ]]; then fail "shiplite panel-setup-code tidak mencetak kode"; fi
password="$(head -c 12 /dev/urandom | od -An -tx1 | tr -d ' \n')"
create_account "$setup" "$ADMIN_USER" "$password"

# Keluaran register memuat private key deploy; tidak dicetak.
(umask 077 && sudo shiplite register "$APP" | sed -n '/BEGIN [A-Z ]*PRIVATE KEY/,/END [A-Z ]*PRIVATE KEY/p' > "$WORK/kunci")
if [[ ! -s "$WORK/kunci" ]]; then fail "register $APP tidak mencetak private key"; fi
tar --owner=0 --group=0 -czf "$WORK/$APP.tgz" -C "$HERE/fixtures/hello" deploy.json server.js
deploy_app "$APP_SHA"
panel_pid="$(main_pid app@panel)"
expect 200 "/api/apps/$APP"
ok "$APP jalan (pid $app_pid), panel lama masuk dengan 2FA"

# --------------------------------------------------------------------------------------------------------------
step "2. Engine baru, panel lama"

# SP_PANEL_JSON ke berkas yang tidak ada = langkah panel dilewati, seperti saat pembaruan terputus sebelum langkah itu.
sudo SP_PANEL_JSON=/nonexistent bash "$HERE/shiplite-install.sh" --file "$PACKAGE" install
new_version="$(sudo cat /usr/local/lib/shiplite/VERSION)"
if [[ "$new_version" != "$(cat "$HERE/../VERSION")" ]]; then fail "engine yang terpasang $new_version, bukan versi paket ini"; fi
app_untouched "pembaruan engine"
if [[ "$(main_pid app@panel)" != "$panel_pid" ]]; then fail "panel lama dimulai ulang padahal langkah panel dilewati"; fi
if in_admin_group; then fail "proses panel lama sudah punya grup platform-admin"; fi
for path in session overview "apps/$APP" "apps/$APP/env" "apps/$APP/logs" doors; do expect 200 "/api/$path"; done
ok "$APP dan panel lama tidak dimulai ulang; panel lama tetap membaca aplikasi, variabel, log, dan pintu"

# --------------------------------------------------------------------------------------------------------------
step "3. Pembaruan biasa"

sudo bash "$HERE/shiplite-install.sh" --file "$PACKAGE" install
# Sesi dari panel lama masih berlaku.
new_panel_works "pembaruan"
app_untouched "pembaruan"
if [[ "$(main_pid app@panel)" == "$panel_pid" ]]; then fail "panel tidak dipasang ulang oleh pembaruan"; fi
ok "$APP tidak dimulai ulang, sesi lama berlaku, dan panel baru menjangkau admin.sock"

# --------------------------------------------------------------------------------------------------------------
step "4. Kembali ke $OLD_VERSION"

# Aplikasi yang baru didaftarkan dan di-deploy di versi ini harus tetap berjalan di rilis lama.
next_totp
expect_post 200 /api/apps "$(E2E_TOTP="$TOTP" jq -nc --arg name "$NEW_APP" '{name: $name, port: 4901, code: env.E2E_TOTP}')"
mkdir "$WORK/baru"
cp "$HERE/fixtures/hello/server.js" "$WORK/baru/"
jq --arg name "$NEW_APP" '.name = $name | .port = 4901 | .domains = ["\($name).example.test"]' \
  "$HERE/fixtures/hello/deploy.json" > "$WORK/baru/deploy.json"
tar --owner=0 --group=0 -czf "$WORK/baru.tgz" -C "$WORK/baru" deploy.json server.js
# shellcheck disable=SC2024 # paket milik user ini, sengaja dibaca tanpa sudo
sudo shiplite-deploy "$NEW_APP" 7777777 < "$WORK/baru.tgz"
new_app_pid="$(main_pid "app@$NEW_APP")"

# Satu perintah dari panel, supaya ada catatan pekerjaan yang harus ikut dibuang.
next_totp
expect_post 200 /api/unlock "$(E2E_TOTP="$TOTP" jq -nc --arg app "$APP" '{app: $app, code: env.E2E_TOTP}')"
expect_post 200 "/api/apps/$APP/exec" '{"command":"node --version"}'
for ((i = 0; i < 60; i++)); do
  if [[ -z "$(systemctl list-units --no-legend 'shiplite-job-*')" ]]; then break; fi
  sleep 1
done

# Mulai di sini persis langkah di engine/README.md bagian 8.
jobs="$(systemctl list-units --no-legend 'shiplite-job-*')"
if [[ -n "$jobs" ]]; then fail "masih ada pekerjaan berjalan: $jobs"; fi
if [[ -z "$(sudo find /var/lib/shiplite/jobs -name 'log.*')" ]]; then fail "pekerjaan uji tidak meninggalkan log"; fi
sudo systemctl disable --now shiplite-admin.socket
curl -fsSL "https://github.com/dodi345/shiplite/releases/download/$OLD_VERSION/shiplite-install.sh" \
  | sudo bash -s -- --version "$OLD_VERSION" install
sudo rm -rf /var/lib/shiplite/jobs

if [[ "v$(sudo cat /usr/local/lib/shiplite/VERSION)" != "$OLD_VERSION" ]]; then fail "versi yang terpasang bukan $OLD_VERSION"; fi
version="$(sudo shiplite version)"
if [[ "$version" != "Shiplite ${OLD_VERSION#v} "* ]]; then fail "shiplite version menjawab \"$version\", seharusnya ${OLD_VERSION#v}"; fi
# Kode keluar 1 wajar di sini (sertifikat uji, cadangan belum diatur); yang diperiksa layanannya.
health="$(sudo shiplite periksa || true)"
printf '%s\n' "$health"
for unit in caddy shiplite-agent.socket app@panel; do
  if [[ "$health" != *"✓ Layanan $unit aktif"* ]]; then fail "shiplite periksa tidak menyatakan $unit aktif di $OLD_VERSION"; fi
done
app_untouched "kembali ke $OLD_VERSION"
if [[ "$(main_pid "app@$NEW_APP")" != "$new_app_pid" ]]; then fail "$NEW_APP dimulai ulang oleh kembali ke $OLD_VERSION"; fi
curl -fsS --max-time 5 -o /dev/null http://127.0.0.1:4901/health || fail "$NEW_APP tidak menjawab /health di $OLD_VERSION"
if sudo test -S /run/shiplite/admin.sock && systemctl is-active --quiet shiplite-admin.socket; then fail "admin.sock masih melayani"; fi
wait_panel_ok /api/health || fail "panel $OLD_VERSION tidak menjawab"
login "$ADMIN_USER" "$password"
for path in overview "apps/$APP" "apps/$NEW_APP" "apps/$APP/env" "apps/$APP/logs" doors; do expect 200 "/api/$path"; done
expect_post 200 "/api/apps/$APP/restart" '{}'
if [[ "$(main_pid "app@$APP")" == "$app_pid" ]]; then fail "$APP tidak dimulai ulang dari panel $OLD_VERSION"; fi
deploy_app 5555555
ok "$APP tidak dimulai ulang oleh pemasangan; login, mulai ulang, dan deploy bekerja di $OLD_VERSION"

# --------------------------------------------------------------------------------------------------------------
step "5. Perbarui sekali lagi"

sudo bash "$HERE/shiplite-install.sh" --file "$PACKAGE" install
new_panel_works "pembaruan kedua"
app_untouched "pembaruan kedua"
if [[ "$(sudo stat -c '%U:%G %a' /var/lib/shiplite/jobs)" != "root:root 700" ]]; then fail "folder pekerjaan tidak dibuat lagi"; fi
if [[ "$(systemctl is-enabled shiplite-admin.socket)" != "enabled" ]]; then fail "shiplite-admin.socket tidak diaktifkan lagi"; fi
login "$ADMIN_USER" "$password"
deploy_app 6666666
ok "panel baru menjangkau admin.sock lagi; login dan deploy bekerja"

printf '\n✓ e2e pembaruan lolos\n'

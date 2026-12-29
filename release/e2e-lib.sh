# shellcheck shell=bash
# Alat bantu bersama uji ujung ke ujung (e2e-panel.sh, e2e-apps.sh, e2e-github.sh, e2e-upgrade.sh). Hanya untuk di-source.
#
# Rahasia tidak pernah menjadi argumen proses: isi permintaan masuk ke curl lewat stdin, dan jq membacanya dari
# environment. e2e-apps.sh memeriksa argumen semua proses selama uji berjalan, termasuk milik uji ini sendiri.

E2E_NAME="${E2E_NAME:-e2e}"
WORK="$(mktemp -d)"
JAR="$WORK/cookies.txt"
BODY="$WORK/body.json"
CURL_ERROR="$WORK/curl-error.txt"   # pesan curl dari permintaan terakhir (kosong = tersambung)
REMOTE_IP="$WORK/remote-ip.txt"     # IP yang menjawab permintaan terakhir
PANEL_SCHEME="https"
PANEL_HOST=""                       # alamat panel saat ini tanpa https:// (IP, hostname tunnel, atau localhost:4600)
CURL_DOOR=()                        # opsi curl khusus pintu yang diuji
CURL_MAX_TIME=15
WAIT_SECONDS=60
TOTP_MODULE="/usr/local/lib/shiplite/panel/dist/auth/totp.js"
SECRET=""                           # rahasia 2FA admin uji
TOTP=""                             # hasil next_totp
LAST_STEP=0                         # langkah TOTP terakhir yang sudah dipakai
SECRETS="$WORK/rahasia.tsv"         # rahasia uji, disamarkan di semua pesan gagal (add_secret)
CODE=""                             # kode HTTP dari call/expect terakhir
JOB=""                              # id pekerjaan terakhir
JOB_STATUS=""
JOB_ERROR=""
JOB_LOG=""
SITE_CA=""                          # for site_get
OLD_PHP=""                          # from find_old_php

e2e_cleanup() {
  rm -rf -- "$WORK"
}
: > "$BODY"
: > "$CURL_ERROR"
: > "$SECRETS"
trap e2e_cleanup EXIT

# Catat satu rahasia uji. Argumen: nama, nilai (minimal 8 karakter).
add_secret() {
  printf '%s\t%s\n' "$1" "$(printf '%s' "$2" | base64 -w0)" >> "$SECRETS"
}

# stdin → stdout tanpa rahasia. Kalau penyamarannya sendiri gagal, tidak ada yang dicetak.
redact() {
  node "$HERE/e2e/secrets.mjs" redact "$SECRETS" || echo "(tidak dicetak: penyamaran rahasia gagal)"
}

# Skrip yang punya fungsi `diagnose` mencetak keadaan server sebelum berhenti. Semuanya disamarkan. Di subshell hanya
# pesannya: kegagalannya diteruskan ke skrip utama, yang mendiagnosis satu kali.
fail() {
  trap - ERR
  set +e
  printf '::error::%s: %s\n' "$E2E_NAME" "$(redact <<< "$*")" >&2
  if declare -F diagnose > /dev/null && ((BASH_SUBSHELL == 0)); then
    diagnose 2>&1 | redact >&2
  fi
  exit 1
}

# Perintah yang gagal tanpa pesan sendiri tidak boleh menghentikan uji diam-diam. Yang dicetak teks perintahnya di
# skrip, sebelum variabelnya diisi.
set -E
trap 'fail "perintah gagal (kode $?) di ${BASH_SOURCE[0]##*/}:$LINENO: $BASH_COMMAND"' ERR

ok() {
  printf '✓ %s\n' "$*"
}

step() {
  printf '\n==> %s\n' "$*"
}

# Request ke panel lewat pintu yang diuji. Argumen: path lalu opsi curl. Mencetak kode HTTP ke stdout dan menyimpan
# body di $BODY; kode 000 = koneksi/TLS gagal (pintu tidak ada, atau panel sedang dimulai ulang).
panel_request() {
  local path="$1" out="" status rc=0
  shift
  : > "$BODY"
  out="$(curl -sS --max-time "$CURL_MAX_TIME" "${CURL_DOOR[@]}" -o "$BODY" -w '%{http_code} %{remote_ip}' "$@" \
    "$PANEL_SCHEME://$PANEL_HOST$path" 2> "$CURL_ERROR")" || rc=$?
  status="${out%% *}"
  printf '%s' "${out#* }" > "$REMOTE_IP"
  if [[ "$rc" != "0" ]]; then status="000"; fi
  printf '%s' "$status"
}

# Panel menjawab 200 untuk PATH (opsi curl tambahan sesudahnya), maksimal WAIT_SECONDS detik.
wait_panel_ok() {
  local path="$1" end=$((SECONDS + WAIT_SECONDS))
  shift
  while ((SECONDS < end)); do
    if [[ "$(panel_request "$path" "$@")" == "200" ]]; then return 0; fi
    sleep 1
  done
  return 1
}

# Kirim JSON dengan Origin pintu itu dan cookie jar. Argumen: path, isi JSON, metode (default POST). Mencetak kode HTTP.
panel_post() {
  panel_request "$1" -X "${3:-POST}" -H "Origin: $PANEL_SCHEME://$PANEL_HOST" -H 'Content-Type: application/json' \
    -b "$JAR" -c "$JAR" --data-binary @- <<< "$2"
}

# Kode TOTP berikutnya dari modul panel yang terpasang (kode yang sama dengan yang dipakai aplikasi authenticator).
# Hasil: TOTP. Panel menolak langkah yang sudah pernah dipakai dan menerima satu langkah ke depan, jadi login sesaat
# setelah setup memakai langkah berikutnya, dan paling lama menunggu 30 detik.
next_totp() {
  local step
  step=$(($(date +%s) / 30))
  if ((step <= LAST_STEP)); then step=$((LAST_STEP + 1)); fi
  while (($(date +%s) / 30 < step - 1)); do sleep 1; done
  LAST_STEP="$step"
  TOTP="$(E2E_TOTP_SECRET="$SECRET" node --input-type=module -e '
    const { codeAt } = await import(process.argv[1]);
    process.stdout.write(codeAt(process.env.E2E_TOTP_SECRET, Number(process.argv[2])));
  ' "$TOTP_MODULE" "$step")" || fail "tidak bisa menghitung kode TOTP dari $TOTP_MODULE"
  if [[ ! "$TOTP" =~ ^[0-9]{6}$ ]]; then fail "kode TOTP bukan 6 digit"; fi
}

# Kode setup dari keluaran `shiplite panel-setup-code` atau `panel-user add` di stdin.
setup_code() {
  sed -nE 's/.*[Kk]ode (setup:?|untuk [^ ]+:) ([2-9A-HJ-NP-Z]{4}-[2-9A-HJ-NP-Z]{4}) .*/\2/p'
}

# Kode setup → 2FA → sesi aktif di cookie jar. Argumen: kode, username, password. Hasil: SECRET.
# Kode salah dihitung limiter (5 gagal per IP per 15 menit), jadi tidak ada percobaan ulang.
create_account() {
  local code
  add_secret "kata sandi panel" "$3"
  code="$(panel_post /api/setup/check "$(E2E_CODE="$1" jq -nc '{code: env.E2E_CODE}')")"
  if [[ "$code" != "200" ]]; then fail "POST /api/setup/check menjawab $code, seharusnya 200: $(cat "$BODY")"; fi
  SECRET="$(jq -r '.secret // empty' "$BODY")"
  if [[ -z "$SECRET" ]]; then fail "/api/setup/check tidak mengembalikan secret 2FA"; fi
  add_secret "rahasia 2FA" "$SECRET"

  LAST_STEP=0
  next_totp
  code="$(panel_post /api/setup/finish "$(E2E_CODE="$1" E2E_USER="$2" E2E_PASSWORD="$3" E2E_TOTP="$TOTP" \
    jq -nc '{code: env.E2E_CODE, username: env.E2E_USER, password: env.E2E_PASSWORD, totp: env.E2E_TOTP}')")"
  if [[ "$code" != "200" ]]; then fail "POST /api/setup/finish menjawab $code, seharusnya 200: $(cat "$BODY")"; fi
  # Cookie HttpOnly ditulis curl dengan awalan "#HttpOnly_", jadi cari host-nya, bukan baris tanpa "#".
  if ! grep -qF "${PANEL_HOST%%:*}" "$JAR" 2> /dev/null; then fail "cookie sesi tidak diterima dari /api/setup/finish"; fi
  if [[ "$(jq -r '.username // empty' "$BODY")" != "$2" ]]; then fail "setup/finish tidak mengembalikan username $2"; fi
  local name value
  while read -r name value; do add_secret "cookie $name" "$value"; done < <(awk 'NF == 7 { print $6, $7 }' "$JAR")
}

# Masuk seperti browser baru (tanpa cookie lama) di alamat panel saat ini. Satu kali percobaan (limiter).
# Argumen: username, password.
login() {
  local code
  rm -f -- "$JAR"
  next_totp
  code="$(panel_post /api/login "$(E2E_USER="$1" E2E_PASSWORD="$2" E2E_TOTP="$TOTP" \
    jq -nc '{username: env.E2E_USER, password: env.E2E_PASSWORD, code: env.E2E_TOTP}')")"
  if [[ "$code" != "200" ]]; then fail "POST /api/login menjawab $code, seharusnya 200: $(cat "$BODY" "$CURL_ERROR")"; fi
  code="$(panel_request /api/overview -b "$JAR")"
  if [[ "$code" != "200" ]]; then fail "GET /api/overview setelah login menjawab $code, seharusnya 200"; fi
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
  # shellcheck disable=SC2034 # read by the scripts that source this file
  JOB_LOG="$(body .text)"
}

# Pekerjaan yang baru dijawab panel harus berakhir dengan STATUS. Argumen: nama untuk pesan, status, batas detik.
job_ends() {
  JOB="$(body '.job.id // empty')"
  if [[ -z "$JOB" ]]; then fail "$1: jawaban panel tidak memuat pekerjaan"; fi
  wait_job "${3:-120}"
  if [[ "$JOB_STATUS" != "$2" ]]; then fail "$1: pekerjaan $JOB berakhir \"$JOB_STATUS\", seharusnya \"$2\" ($(redact <<< "$JOB_ERROR"))"; fi
}

# A page of a site through Caddy. Right after a first deployment Caddy still makes the certificate and ends the handshake
# (curl: 35). Only that is tried again: a wrong answer, such as 403, is an answer.
# Arguments: host, path, more options for curl. SITE_CA has to be the certificate of Caddy's own authority.
site_get() {
  local host="$1" path="$2" code try
  shift 2
  for try in {1..15}; do
    code=0
    curl -sS --max-time 20 --cacert "$SITE_CA" --resolve "$host:443:127.0.0.1" "$@" "https://$host$path" || code=$?
    if [[ "$code" != 35 ]]; then return "$code"; fi
    echo "    no certificate for $host yet (try $try)" >&2
    sleep 2
  done
  return 35
}

# The PHP-FPM that runs an app, such as "php-fpm8.4"; with " (deleted)" when an update has replaced it. Argument: app.
php_of() {
  local group pid
  group="$(systemctl show -p ControlGroup --value "app@$1")"
  while read -r pid; do sudo readlink "/proc/$pid/exe" || true; done < "/sys/fs/cgroup$group/cgroup.procs" \
    | sed -n 's|^/usr/sbin/||p' | sort -u
}

# Sets OLD_PHP to the apps `shiplite check` names because they still use a replaced PHP, separated by spaces. Fails when
# periksa broke or could not look, because "names nobody" would then prove nothing. Not in $( ): fail has to end the test.
find_old_php() {
  local output code=0
  output="$(sudo shiplite check)" || code=$?
  if [[ "$code" != 0 && "$code" != 1 ]]; then fail "shiplite check ended with code $code: $output"; fi
  if [[ "$output" != *"✓ Layanan caddy aktif"* ]]; then fail "shiplite check did not check the server: $output"; fi
  if [[ "$output" == *"PHP aplikasi: tidak dapat diperiksa"* ]]; then fail "shiplite check could not look at PHP: $output"; fi
  # shellcheck disable=SC2034 # read by the scripts that call this
  OLD_PHP="$(sed -nE 's/.* (App|Aplikasi) ([^ ]+) masih memakai PHP lama.*/\2/p' <<< "$output" | paste -sd' ')"
}

# Makes dpkg believe that an older patch of a PHP version is installed, so that the packages in the repository are newer.
# It changes /var/lib/dpkg/status: only for a server that is thrown away after the test. Argument: PHP version, "8.4".
pretend_older_php() {
  local full older
  full="$(dpkg-query -W -f='${Version}' "php$1-fpm")"
  older="$(sed -E 's/^([0-9]+:)?([0-9]+\.[0-9]+)\.[0-9]+/\1\2.0/' <<< "$full")"
  if ! dpkg --compare-versions "$older" lt "$full"; then fail "no version older than $full"; fi
  sudo sed -i "s/${full//./\\.}/$older/g" /var/lib/dpkg/status
  equals "version dpkg believes in" "$(dpkg-query -W -f='${Version}' "php$1-fpm")" "$older"
}

main_pid() {
  systemctl show -p MainPID --value "$1"
}

random_hex() {
  head -c "$1" /dev/urandom | od -An -tx1 | tr -d ' \n'
}

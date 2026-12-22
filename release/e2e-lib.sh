# shellcheck shell=bash
# Alat bantu bersama uji ujung ke ujung (e2e-panel.sh, e2e-apps.sh, e2e-upgrade.sh). Hanya untuk di-source.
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

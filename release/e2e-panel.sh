#!/usr/bin/env bash
# Uji ujung ke ujung pintu masuk panel di server yang baru dipasang lewat installer satu baris (dipakai job
# install-test di .github/workflows/ci.yml, dijalankan dari checkout setelah bootstrap). DOOR memilih jalurnya:
#
# DOOR=tunnel  Seperti server pengguna: panel di https://<acak>.trycloudflare.com, dibuka lewat internet.
#   1-2  alamat dari panel-url, panel sehat di sana (installer jatuh ke pintu IP: panel-tunnel on dicoba sekali)
#   3-5  kode setup → admin pertama (password + TOTP) → login → header X-Shiplite-Entry palsu tidak mengubah pintu
#   6    shiplite-tunnel di-restart: panel-url dan baris login SSH menampilkan alamat baru, panel sehat di sana
#   7    panel-deploy dengan domain + Access: layanan tunnel mati, alamatnya tidak membuka panel lagi
#   8    panel-tunnel on: login di alamat baru + peringatan; tunnel dibiarkan hidup untuk uji RAM dan update
#   9    shiplite periksa: kode keluar 0 atau 1, layanan Caddy ✓, tunnel ✓
#
# DOOR=ip      Server dipasang dengan SHIPLITE_PANEL_TUNNEL=off: panel di https://<IP>, sertifikat dari CA lokal Caddy
#              (SHIPLITE_PANEL_IP_TLS=internal), jadi request ke pintu IP memakai --connect-to ke 127.0.0.1 dan
#              --cacert dengan root CA itu.
#   1-2  panel sehat lewat pintu IP
#   3-5  sama dengan jalur tunnel, tanpa login ulang
#   6    panel-deploy dengan domain + Access: pintu IP hilang, request lokal tanpa header tetap diterima (401)
#   7    panel-ip on: cookie lama berlaku lagi + peringatan; panel-ip off: pintu IP tertutup lagi
#   9    shiplite periksa: kode keluar 0 atau 1, layanan Caddy ✓
#
# Mengubah status panel (domain uji dan Access palsu di panel.json). Jangan dijalankan di server sungguhan.
# Butuh sudo, curl, jq, dan node.
set -euo pipefail

DOOR="${DOOR:-}"
PANEL_JSON="/etc/shiplite/panel.json"
CA_SOURCE="/var/lib/caddy/.local/share/caddy/pki/authorities/local/root.crt"
TOTP_MODULE="/usr/local/lib/shiplite/panel/dist/auth/totp.js"
TEST_DOMAIN="panel.example.test"
TEST_TEAM="uji-ci"
TEST_AUD="aud-uji-ci-bukan-rahasia"
ADMIN_USER="admin-ci"
ADMIN_PASSWORD="kata-sandi-uji-ci-panjang"
WAIT_SECONDS=60
TUNNEL_DNS_SECONDS=150   # alamat tunnel baru: jawaban DNS "tidak ada" di-cache resolver sampai 60 detik

WORK="$(mktemp -d)"
trap 'rm -rf -- "$WORK"' EXIT
JAR="$WORK/cookies.txt"
CA="$WORK/caddy-root.crt"
BODY="$WORK/body.json"
CURL_ERROR="$WORK/curl-error.txt"   # pesan curl dari permintaan terakhir (kosong = tersambung)
REMOTE_IP="$WORK/remote-ip.txt"     # IP yang menjawab permintaan terakhir
PANEL_HOST=""     # alamat panel saat ini tanpa https:// (IP atau hostname tunnel)
CURL_DOOR=()      # opsi curl khusus pintu yang diuji
# Nama tunnel di-resolve langsung ke DNS Cloudflare (DoH), bukan cache DNS runner.
TUNNEL_DNS=(-4 --doh-url https://cloudflare-dns.com/dns-query)
SECRET=""         # secret 2FA admin uji
TOTP=""           # hasil next_totp
LAST_STEP=0       # langkah TOTP terakhir yang sudah dipakai

fail() {
  printf '::error::e2e panel: %s\n' "$*" >&2
  exit 1
}

ok() {
  printf '✓ %s\n' "$*"
}

step() {
  printf '\n==> %s\n' "$*"
}

# Request ke panel lewat pintu yang diuji. Argumen: path lalu opsi curl. Mencetak kode HTTP ke stdout dan menyimpan
# body di $BODY; kode 000 = koneksi/TLS gagal (pintu tidak ada).
panel_request() {
  local path="$1" out="" status rc=0
  shift
  : > "$BODY"
  out="$(curl -sS --max-time 15 "${CURL_DOOR[@]}" -o "$BODY" -w '%{http_code} %{remote_ip}' "$@" \
    "https://$PANEL_HOST$path" 2> "$CURL_ERROR")" || rc=$?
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

# Panel tidak menjawab 2xx lagi di alamat ini, maksimal WAIT_SECONDS detik.
wait_panel_gone() {
  local end=$((SECONDS + WAIT_SECONDS))
  while ((SECONDS < end)); do
    if [[ ! "$(panel_request /api/health)" =~ ^2 ]]; then return 0; fi
    sleep 1
  done
  return 1
}

# POST JSON dengan Origin pintu itu dan cookie jar. Argumen: path, isi JSON. Mencetak kode HTTP.
panel_post() {
  panel_request "$1" -X POST -H "Origin: https://$PANEL_HOST" -H 'Content-Type: application/json' \
    -b "$JAR" -c "$JAR" --data "$2"
}

# Satu nilai dari panel.json (root 600).
panel_state() {
  sudo jq -r "$1" "$PANEL_JSON"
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
  TOTP="$(node --input-type=module -e '
    const { codeAt } = await import(process.argv[1]);
    process.stdout.write(codeAt(process.argv[2], Number(process.argv[3])));
  ' "$TOTP_MODULE" "$SECRET" "$step")" || fail "tidak bisa menghitung kode TOTP dari $TOTP_MODULE"
  if [[ ! "$TOTP" =~ ^[0-9]{6}$ ]]; then fail "kode TOTP bukan 6 digit"; fi
}

# Login seperti browser baru (tanpa cookie lama) di alamat panel saat ini. Satu kali percobaan (limiter).
login() {
  local code
  rm -f -- "$JAR"
  next_totp
  code="$(panel_post /api/login "$(jq -nc --arg u "$ADMIN_USER" --arg p "$ADMIN_PASSWORD" --arg t "$TOTP" \
    '{username: $u, password: $p, code: $t}')")"
  if [[ "$code" != "200" ]]; then fail "POST /api/login menjawab $code, seharusnya 200: $(cat "$BODY" "$CURL_ERROR")"; fi
  code="$(panel_request /api/overview -b "$JAR")"
  if [[ "$code" != "200" ]]; then fail "GET /api/overview setelah login menjawab $code, seharusnya 200"; fi
}

# /api/session harus memuat doorWarning (Access aktif dan pintu lain terbuka).
expect_door_warning() {
  local code warning
  code="$(panel_request /api/session -b "$JAR")"
  if [[ "$code" != "200" ]]; then fail "GET /api/session menjawab $code, seharusnya 200"; fi
  warning="$(jq -r '.doorWarning // empty' "$BODY")"
  if [[ -z "$warning" ]]; then fail "/api/session tidak memuat doorWarning padahal Access aktif dan pintu $DOOR terbuka"; fi
  ok "doorWarning ada: $warning"
}

access_on() {
  sudo shiplite panel-deploy --domain "$TEST_DOMAIN" --access-team "$TEST_TEAM" --access-aud "$TEST_AUD" \
    || fail "panel-deploy --domain $TEST_DOMAIN dengan Access gagal"
}

# Hostname tunnel menurut `shiplite panel-url`; kosong = tunnel mati atau pintunya tertutup.
tunnel_host() {
  sudo shiplite panel-url | sed -nE 's#^Tunnel +https://([a-z0-9-]+\.trycloudflare\.com)$#\1#p' || true
}

# Tunggu panel-url menampilkan alamat tunnel selain LAMA (boleh kosong), maksimal WAIT_SECONDS detik. Hasil: PANEL_HOST.
poll_tunnel() {
  local old="$1" host="" end=$((SECONDS + WAIT_SECONDS))
  while ((SECONDS < end)); do
    host="$(tunnel_host)"
    if [[ -n "$host" && "$host" != "$old" ]]; then
      PANEL_HOST="$host"
      return 0
    fi
    sleep 2
  done
  return 1
}

no_tunnel_address() {
  printf '::error::Cloudflare tidak memberi alamat quick tunnel\n' >&2
  exit 1
}

# Seperti poll_tunnel, tapi layanan tunnel di-restart sekali kalau alamatnya tidak muncul.
wait_tunnel() {
  if poll_tunnel "$1"; then return 0; fi
  printf '! Alamat tunnel belum muncul; shiplite-tunnel di-restart sekali\n'
  sudo systemctl restart shiplite-tunnel || fail "systemctl restart shiplite-tunnel gagal"
  poll_tunnel "$1" || no_tunnel_address
}

# Alamat tunnel baru bisa dibuka dari internet, maksimal TUNNEL_DNS_SECONDS detik. DNS-nya muncul beberapa detik setelah
# tunnel tersambung; jawaban "tidak ada" ikut di-cache resolver, jadi beri jeda sebelum percobaan pertama. Resolver
# Cloudflare banyak dan cache-nya sendiri-sendiri: setelah satu menjawab, yang lain masih bisa bilang "tidak ada". Jadi
# IP yang menjawab dipakai terus untuk alamat ini, seperti browser yang menyimpan hasil DNS.
wait_tunnel_healthy() {
  local ip
  CURL_DOOR=("${TUNNEL_DNS[@]}")
  sleep 5
  WAIT_SECONDS="$TUNNEL_DNS_SECONDS" wait_panel_ok /api/health \
    || fail "/api/health di https://$PANEL_HOST tidak menjawab 200 dalam $TUNNEL_DNS_SECONDS detik (kode terakhir: $(panel_request /api/health) $(cat "$CURL_ERROR"))"
  ip="$(cat "$REMOTE_IP")"
  if [[ -z "$ip" ]]; then fail "curl tidak melaporkan IP untuk https://$PANEL_HOST"; fi
  CURL_DOOR=(--resolve "$PANEL_HOST:443:$ip")
  ok "/api/health 200 di https://$PANEL_HOST"
}

# ------------------------------------------------------------------------------------------- jalur tunnel

open_tunnel_door() {
  step "1. Alamat tunnel"
  # Lewat internet, dengan CA sistem.
  CURL_DOOR=("${TUNNEL_DNS[@]}")
  if [[ "$(panel_state .tunnel)" != "true" ]]; then
    if [[ "$(panel_state .ipOpen)" != "true" ]]; then fail "pintu tunnel dan pintu IP sama-sama tertutup setelah pasang"; fi
    printf '::warning::installer memakai pintu IP (tunnel tidak hidup saat pasang); panel-tunnel on dicoba sekali\n'
    sudo shiplite panel-tunnel on || fail "panel-tunnel on gagal"
    poll_tunnel "" || no_tunnel_address
    sudo shiplite panel-ip off || fail "panel-ip off gagal"
  else
    wait_tunnel ""
  fi
  if [[ "$(panel_state .tunnel)" != "true" ]]; then fail "pintu tunnel tidak terbuka (.tunnel)"; fi
  if [[ "$(panel_state .ipOpen)" != "false" ]]; then fail "pintu IP terbuka padahal tunnel hidup (.ipOpen)"; fi
  ok "panel di https://$PANEL_HOST, pintu IP tertutup"

  step "2. Panel sehat lewat tunnel"
  wait_tunnel_healthy
}

test_tunnel_doors() {
  local old motd

  step "6. Tunnel di-restart: alamat baru"
  old="$PANEL_HOST"
  sudo systemctl restart shiplite-tunnel || fail "systemctl restart shiplite-tunnel gagal"
  wait_tunnel "$old"
  ok "panel-url menampilkan alamat baru: https://$PANEL_HOST"
  # Cara pam_motd menjalankannya: environment kosong. Skrip motd lain di runner boleh gagal.
  motd="$(sudo timeout 120 env -i PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin \
    run-parts --lsbsysinit /etc/update-motd.d 2> /dev/null)" || true
  if ! grep -qxF "Panel: https://$PANEL_HOST" <<< "$motd"; then
    fail "pesan login SSH tidak menampilkan alamat baru: \"$(grep -iE 'panel' <<< "$motd" || true)\""
  fi
  ok "pesan login SSH menampilkan alamat baru"
  wait_tunnel_healthy

  step "7. Domain + Access: tunnel mati"
  old="$PANEL_HOST"
  access_on
  if [[ "$(panel_state .tunnel)" != "false" ]]; then fail "pintu tunnel tetap terbuka setelah Access dinyalakan (.tunnel)"; fi
  if systemctl is-active --quiet shiplite-tunnel; then fail "shiplite-tunnel masih jalan setelah Access dinyalakan"; fi
  wait_panel_gone || fail "alamat tunnel masih membuka panel setelah Access dinyalakan"
  ok "shiplite-tunnel mati, alamat tunnel tidak membuka panel lagi"

  step "8. Darurat: panel-tunnel on"
  sudo shiplite panel-tunnel on || fail "panel-tunnel on gagal"
  wait_tunnel "$old"
  if [[ "$(panel_state .tunnel)" != "true" ]]; then fail "pintu tunnel tidak terbuka setelah panel-tunnel on (.tunnel)"; fi
  wait_tunnel_healthy
  # Cookie sesi terikat ke alamat lama, jadi login lagi, seperti pengguna di alamat baru.
  login
  ok "login di alamat baru"
  expect_door_warning
}

# ------------------------------------------------------------------------------------------- jalur IP

open_ip_door() {
  local i
  step "1. Alamat IP dan CA lokal Caddy"
  PANEL_HOST="$(panel_state '.ip // empty')"
  if [[ ! "$PANEL_HOST" =~ ^[0-9]+\.[0-9]+\.[0-9]+\.[0-9]+$ ]]; then fail "panel.json tidak punya IP (.ip = \"$PANEL_HOST\")"; fi
  if [[ "$(panel_state .ipOpen)" != "true" ]]; then fail "pintu IP tidak terbuka setelah pasang (.ipOpen)"; fi

  # Root CA dibuat Caddy saat sertifikat internal pertama terbit. Folder Caddy hanya terbaca root, jadi disalin ke
  # folder kerja yang terbaca user ini.
  for ((i = 0; i < WAIT_SECONDS; i++)); do
    if sudo test -s "$CA_SOURCE"; then break; fi
    sleep 1
  done
  sudo test -s "$CA_SOURCE" || fail "root CA Caddy tidak ada di $CA_SOURCE setelah $WAIT_SECONDS detik"
  # shellcheck disable=SC2024 # salinan sengaja ditulis user ini (bukan root) supaya curl tanpa sudo bisa membacanya
  sudo cat "$CA_SOURCE" > "$CA"
  chmod 644 "$CA"
  CURL_DOOR=(--cacert "$CA" --connect-to "$PANEL_HOST:443:127.0.0.1:443")
  ok "panel di IP $PANEL_HOST, CA lokal disalin"

  step "2. Panel sehat lewat pintu IP"
  wait_panel_ok /api/health || fail "/api/health lewat https://$PANEL_HOST tidak menjawab 200 dalam $WAIT_SECONDS detik (kode terakhir: $(panel_request /api/health))"
  ok "/api/health 200 lewat pintu IP"
}

test_ip_doors() {
  local i rc local_code=""

  step "6. Domain + Access: pintu IP hilang"
  access_on
  if [[ "$(panel_state .ipOpen)" != "false" ]]; then fail "pintu IP tetap terbuka setelah Access dinyalakan (.ipOpen)"; fi
  wait_panel_gone || fail "pintu IP masih menjawab setelah Access dinyalakan (situs IP seharusnya hilang dari Caddy)"
  ok "pintu IP tidak menjawab lagi"

  # Request lokal tanpa header (terowongan SSH) selalu diterima, apa pun pintu yang terbuka; tanpa cookie = belum login.
  for ((i = 0; i < 20; i++)); do
    rc=0
    local_code="$(curl -sS --max-time 5 -o "$BODY" -w '%{http_code}' http://127.0.0.1:4600/api/session 2> /dev/null)" || rc=$?
    if [[ "$rc" != "0" ]]; then local_code="000"; fi
    if [[ "$local_code" == "401" ]]; then break; fi
    sleep 1
  done
  if [[ "$local_code" != "401" ]]; then fail "http://127.0.0.1:4600/api/session menjawab $local_code, seharusnya 401 (terowongan SSH selalu diterima)"; fi
  if [[ "$(jq -r '.error // empty' "$BODY")" != "Belum login" ]]; then fail "request lokal tanpa cookie tidak dijawab \"Belum login\""; fi
  ok "request lokal tanpa header diterima, belum login (401)"

  step "7. Darurat: panel-ip on / off"
  sudo shiplite panel-ip on || fail "panel-ip on gagal"
  wait_panel_ok /api/overview -b "$JAR" || fail "setelah panel-ip on, /api/overview dengan cookie lama tidak 200 dalam $WAIT_SECONDS detik (kode terakhir: $(panel_request /api/overview -b "$JAR"))"
  ok "pintu IP terbuka lagi, cookie lama berlaku"
  expect_door_warning

  sudo shiplite panel-ip off || fail "panel-ip off gagal"
  wait_panel_gone || fail "pintu IP masih menjawab setelah panel-ip off"
  ok "pintu IP tertutup lagi"
}

# ------------------------------------------------------------------------------------------- utama

case "$DOOR" in
  tunnel) open_tunnel_door ;;
  ip) open_ip_door ;;
  *) fail "DOOR harus tunnel atau ip (DOOR=\"$DOOR\")" ;;
esac

# --------------------------------------------------------------------------------------------------------------
step "3. Kode setup"

# Hanya satu kali panggil: kode salah dihitung limiter (5 gagal per IP per 15 menit), jadi tidak ada percobaan ulang.
SETUP_OUTPUT="$(sudo shiplite panel-setup-code)" || fail "shiplite panel-setup-code gagal"
CODE="$(sed -nE 's/.*[Kk]ode setup:? ([2-9A-HJ-NP-Z]{4}-[2-9A-HJ-NP-Z]{4}) .*/\1/p' <<< "$SETUP_OUTPUT")"
if [[ -z "$CODE" ]]; then
  # Formatnya mungkin berubah: apa pun yang mirip kode disamarkan sebelum masuk log.
  fail "tidak ada kode setup XXXX-XXXX di keluaran panel-setup-code: $(sed -E 's/[2-9A-Z]{4}-[2-9A-Z]{4}/****-****/g' <<< "$SETUP_OUTPUT" | tr '\n' ' ')"
fi
ok "kode setup diterima"

# --------------------------------------------------------------------------------------------------------------
step "4. Setup admin pertama (kode → 2FA → sesi)"

code="$(panel_post /api/setup/check "$(jq -nc --arg code "$CODE" '{code: $code}')")"
if [[ "$code" != "200" ]]; then fail "POST /api/setup/check menjawab $code, seharusnya 200: $(cat "$BODY")"; fi
SECRET="$(jq -r '.secret // empty' "$BODY")"
if [[ -z "$SECRET" ]]; then fail "/api/setup/check tidak mengembalikan secret 2FA"; fi

next_totp
code="$(panel_post /api/setup/finish "$(jq -nc --arg code "$CODE" --arg u "$ADMIN_USER" --arg p "$ADMIN_PASSWORD" --arg t "$TOTP" \
  '{code: $code, username: $u, password: $p, totp: $t}')")"
if [[ "$code" != "200" ]]; then fail "POST /api/setup/finish menjawab $code, seharusnya 200: $(cat "$BODY")"; fi
# Cookie HttpOnly ditulis curl dengan awalan "#HttpOnly_", jadi cari host-nya, bukan baris tanpa "#".
if ! grep -qF "$PANEL_HOST" "$JAR" 2> /dev/null; then fail "cookie sesi tidak diterima dari /api/setup/finish"; fi
if [[ "$(jq -r '.username // empty' "$BODY")" != "$ADMIN_USER" ]]; then fail "setup/finish tidak mengembalikan username $ADMIN_USER"; fi
ok "admin $ADMIN_USER dibuat, sesi aktif"

# --------------------------------------------------------------------------------------------------------------
step "5. Sesi dan pintu tidak bisa dipalsukan"

code="$(panel_request /api/overview -b "$JAR")"
if [[ "$code" != "200" ]]; then fail "GET /api/overview dengan cookie menjawab $code, seharusnya 200"; fi
ok "/api/overview 200 dengan cookie sesi"

# Jalur tunnel: login biasa (password + 2FA) lewat internet, bukan hanya sesi dari halaman setup.
if [[ "$DOOR" == "tunnel" ]]; then
  login
  ok "login lewat tunnel"
fi

code="$(panel_request /api/session -b "$JAR" -H 'X-Shiplite-Entry: domain')"
if [[ "$code" != "200" ]]; then fail "GET /api/session dengan header palsu menjawab $code, seharusnya 200"; fi
entry="$(jq -r '.entry // empty' "$BODY")"
if [[ "$entry" != "$DOOR" ]]; then fail "header X-Shiplite-Entry palsu lolos: entry = \"$entry\", seharusnya \"$DOOR\""; fi
ok "header X-Shiplite-Entry palsu ditimpa Caddy (entry tetap \"$DOOR\")"

if [[ "$DOOR" == "tunnel" ]]; then test_tunnel_doors; else test_ip_doors; fi

# --------------------------------------------------------------------------------------------------------------
step "9. shiplite periksa"

periksa_rc=0
PERIKSA_OUTPUT="$(sudo shiplite periksa)" || periksa_rc=$?
printf '%s\n' "$PERIKSA_OUTPUT"
# 1 = ada baris ✗ (di runner mis. sertifikat domain uji yang tidak mungkin terbit); selain 0 dan 1 = periksa rusak.
if [[ "$periksa_rc" != "0" && "$periksa_rc" != "1" ]]; then fail "shiplite periksa keluar dengan kode $periksa_rc, seharusnya 0 atau 1"; fi
if ! grep -qE '✓ Layanan caddy' <<< "$PERIKSA_OUTPUT"; then fail "keluaran periksa tidak memuat baris ✓ untuk layanan Caddy"; fi
if [[ "$DOOR" == "tunnel" ]] && ! grep -qF "✓ Tunnel panel jalan: https://$PANEL_HOST" <<< "$PERIKSA_OUTPUT"; then
  fail "keluaran periksa tidak memuat baris ✓ untuk tunnel panel"
fi
ok "periksa berjalan (kode keluar $periksa_rc), Caddy aktif"

printf '\n✓ e2e panel lolos (jalur %s)\n' "$DOOR"

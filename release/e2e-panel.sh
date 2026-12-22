#!/usr/bin/env bash
# Uji ujung ke ujung pintu masuk panel di server yang baru dipasang lewat installer satu baris (dipakai job
# install-test di .github/workflows/ci.yml, dijalankan dari checkout setelah bootstrap). Server uji: panel di
# https://<IP>, sertifikat dari CA lokal Caddy (SHIPLITE_PANEL_IP_TLS=internal), jadi semua request ke pintu IP
# memakai --connect-to ke 127.0.0.1 dan --cacert dengan root CA itu.
#
# Urutan:
#   1-2  panel sehat lewat pintu IP
#   3-4  kode setup → admin pertama (password + TOTP) → cookie sesi
#   5    sesi bisa dipakai; header X-Shiplite-Entry palsu tidak mengubah pintu
#   6    panel-deploy dengan domain + Access: pintu IP hilang, request lokal tanpa header ditolak
#   7    panel-ip on: cookie lama berlaku lagi + peringatan; panel-ip off: pintu IP tertutup lagi
#   8    shiplite periksa: kode keluar 0 atau 1, layanan Caddy ✓
#
# Mengubah status panel (domain uji dan Access palsu di panel.json). Jangan dijalankan di server sungguhan.
# Butuh sudo, curl, jq, dan node.
set -euo pipefail

PANEL_JSON="/etc/shiplite/panel.json"
CA_SOURCE="/var/lib/caddy/.local/share/caddy/pki/authorities/local/root.crt"
TOTP_MODULE="/usr/local/lib/shiplite/panel/dist/auth/totp.js"
TEST_DOMAIN="panel.example.test"
TEST_TEAM="uji-ci"
TEST_AUD="aud-uji-ci-bukan-rahasia"
ADMIN_USER="admin-ci"
ADMIN_PASSWORD="kata-sandi-uji-ci-panjang"
WAIT_SECONDS=60

WORK="$(mktemp -d)"
trap 'rm -rf -- "$WORK"' EXIT
JAR="$WORK/cookies.txt"
CA="$WORK/caddy-root.crt"
BODY="$WORK/body.json"
IP=""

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

# Request ke pintu IP (lewat Caddy di 127.0.0.1:443) dengan sertifikat CA lokal. Argumen: path lalu opsi curl.
# Mencetak kode HTTP ke stdout dan menyimpan body di $BODY; kode 000 = koneksi/TLS gagal (pintu tidak ada).
ip_request() {
  local path="$1" status="" rc=0
  shift
  : > "$BODY"
  status="$(curl -sS --max-time 15 --cacert "$CA" --connect-to "$IP:443:127.0.0.1:443" \
    -o "$BODY" -w '%{http_code}' "$@" "https://$IP$path" 2> /dev/null)" || rc=$?
  if [[ "$rc" != "0" ]]; then status="000"; fi
  printf '%s' "$status"
}

# Pintu IP menjawab 200 untuk PATH (opsi curl tambahan sesudahnya), maksimal WAIT_SECONDS detik.
wait_ip_ok() {
  local path="$1" code="" i
  shift
  for ((i = 0; i < WAIT_SECONDS; i++)); do
    code="$(ip_request "$path" "$@")"
    if [[ "$code" == "200" ]]; then return 0; fi
    sleep 1
  done
  return 1
}

# Pintu IP tidak menjawab 2xx lagi (situs IP hilang dari Caddy), maksimal WAIT_SECONDS detik.
wait_ip_gone() {
  local code="" i
  for ((i = 0; i < WAIT_SECONDS; i++)); do
    code="$(ip_request /api/health)"
    if [[ ! "$code" =~ ^2 ]]; then return 0; fi
    sleep 1
  done
  return 1
}

# POST JSON ke pintu IP dengan Origin pintu itu dan cookie jar. Argumen: path, isi JSON. Mencetak kode HTTP.
ip_post() {
  ip_request "$1" -X POST -H "Origin: https://$IP" -H 'Content-Type: application/json' \
    -b "$JAR" -c "$JAR" --data "$2"
}

# --------------------------------------------------------------------------------------------------------------
step "1. Alamat IP dan CA lokal Caddy"

IP="$(sudo jq -r '.ip // empty' "$PANEL_JSON")"
if [[ ! "$IP" =~ ^[0-9]+\.[0-9]+\.[0-9]+\.[0-9]+$ ]]; then fail "panel.json tidak punya IP (.ip = \"$IP\")"; fi
if [[ "$(sudo jq -r '.ipOpen' "$PANEL_JSON")" != "true" ]]; then fail "pintu IP tidak terbuka setelah pasang (.ipOpen)"; fi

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
ok "panel di IP $IP, CA lokal disalin"

# --------------------------------------------------------------------------------------------------------------
step "2. Panel sehat lewat pintu IP"

wait_ip_ok /api/health || fail "/api/health lewat https://$IP tidak menjawab 200 dalam $WAIT_SECONDS detik (kode terakhir: $(ip_request /api/health))"
ok "/api/health 200 lewat pintu IP"

# --------------------------------------------------------------------------------------------------------------
step "3. Kode setup"

# Hanya satu kali panggil: kode salah dihitung limiter (5 gagal per IP per 15 menit), jadi tidak ada percobaan ulang.
SETUP_OUTPUT="$(sudo shiplite panel-setup-code)" || fail "shiplite panel-setup-code gagal"
CODE="$(grep -oE '[2-9A-HJ-NP-Z]{4}-[2-9A-HJ-NP-Z]{4}' <<< "$SETUP_OUTPUT" | head -n 1 || true)"
if [[ -z "$CODE" ]]; then fail "tidak ada kode setup XXXX-XXXX di keluaran panel-setup-code: $(tr '\n' ' ' <<< "$SETUP_OUTPUT")"; fi
ok "kode setup diterima"

# --------------------------------------------------------------------------------------------------------------
step "4. Setup admin pertama (kode → 2FA → sesi)"

code="$(ip_post /api/setup/check "$(jq -nc --arg code "$CODE" '{code: $code}')")"
if [[ "$code" != "200" ]]; then fail "POST /api/setup/check menjawab $code, seharusnya 200: $(cat "$BODY")"; fi
SECRET="$(jq -r '.secret // empty' "$BODY")"
if [[ -z "$SECRET" ]]; then fail "/api/setup/check tidak mengembalikan secret 2FA"; fi

# Kode TOTP dari modul panel yang terpasang (kode yang sama dengan yang dipakai aplikasi authenticator).
TOTP="$(node --input-type=module -e '
  const { codeAt } = await import(process.argv[1]);
  process.stdout.write(codeAt(process.argv[2], Math.floor(Date.now() / 1000 / 30)));
' "$TOTP_MODULE" "$SECRET")" || fail "tidak bisa menghitung kode TOTP dari $TOTP_MODULE"
if [[ ! "$TOTP" =~ ^[0-9]{6}$ ]]; then fail "kode TOTP bukan 6 digit"; fi

code="$(ip_post /api/setup/finish "$(jq -nc --arg code "$CODE" --arg u "$ADMIN_USER" --arg p "$ADMIN_PASSWORD" --arg t "$TOTP" \
  '{code: $code, username: $u, password: $p, totp: $t}')")"
if [[ "$code" != "200" ]]; then fail "POST /api/setup/finish menjawab $code, seharusnya 200: $(cat "$BODY")"; fi
# Cookie HttpOnly ditulis curl dengan awalan "#HttpOnly_", jadi cari host-nya, bukan baris tanpa "#".
if ! grep -q "$IP" "$JAR" 2> /dev/null; then fail "cookie sesi tidak diterima dari /api/setup/finish"; fi
if [[ "$(jq -r '.username // empty' "$BODY")" != "$ADMIN_USER" ]]; then fail "setup/finish tidak mengembalikan username $ADMIN_USER"; fi
ok "admin $ADMIN_USER dibuat, sesi aktif"

# --------------------------------------------------------------------------------------------------------------
step "5. Sesi dan pintu tidak bisa dipalsukan"

code="$(ip_request /api/overview -b "$JAR")"
if [[ "$code" != "200" ]]; then fail "GET /api/overview dengan cookie menjawab $code, seharusnya 200"; fi
ok "/api/overview 200 dengan cookie sesi"

code="$(ip_request /api/session -b "$JAR" -H 'X-Shiplite-Entry: domain')"
if [[ "$code" != "200" ]]; then fail "GET /api/session dengan header palsu menjawab $code, seharusnya 200"; fi
entry="$(jq -r '.entry // empty' "$BODY")"
if [[ "$entry" != "ip" ]]; then fail "header X-Shiplite-Entry palsu lolos: entry = \"$entry\", seharusnya \"ip\""; fi
ok "header X-Shiplite-Entry palsu ditimpa Caddy (entry tetap \"ip\")"

# --------------------------------------------------------------------------------------------------------------
step "6. Domain + Access: pintu IP hilang"

sudo shiplite panel-deploy --domain "$TEST_DOMAIN" --access-team "$TEST_TEAM" --access-aud "$TEST_AUD" \
  || fail "panel-deploy --domain $TEST_DOMAIN dengan Access gagal"
if [[ "$(sudo jq -r '.ipOpen' "$PANEL_JSON")" != "false" ]]; then fail "pintu IP tetap terbuka setelah Access dinyalakan (.ipOpen)"; fi
wait_ip_gone || fail "pintu IP masih menjawab setelah Access dinyalakan (situs IP seharusnya hilang dari Caddy)"
ok "pintu IP tidak menjawab lagi"

# Request lokal tanpa header langsung ke panel dianggap pintu IP, yang sedang tertutup.
local_code="" rc=0
for ((i = 0; i < 20; i++)); do
  rc=0
  local_code="$(curl -sS --max-time 5 -o /dev/null -w '%{http_code}' http://127.0.0.1:4600/api/session 2> /dev/null)" || rc=$?
  if [[ "$rc" != "0" ]]; then local_code="000"; fi
  if [[ "$local_code" == "403" ]]; then break; fi
  sleep 1
done
if [[ "$local_code" != "403" ]]; then fail "http://127.0.0.1:4600/api/session menjawab $local_code, seharusnya 403 (pintu IP tertutup)"; fi
ok "request lokal tanpa header ditolak (403)"

# --------------------------------------------------------------------------------------------------------------
step "7. Darurat: panel-ip on / off"

sudo shiplite panel-ip on || fail "panel-ip on gagal"
wait_ip_ok /api/overview -b "$JAR" || fail "setelah panel-ip on, /api/overview dengan cookie lama tidak 200 dalam $WAIT_SECONDS detik (kode terakhir: $(ip_request /api/overview -b "$JAR"))"
ok "pintu IP terbuka lagi, cookie lama berlaku"

code="$(ip_request /api/session -b "$JAR")"
if [[ "$code" != "200" ]]; then fail "GET /api/session setelah panel-ip on menjawab $code, seharusnya 200"; fi
warning="$(jq -r '.doorWarning // empty' "$BODY")"
if [[ -z "$warning" ]]; then fail "/api/session tidak memuat doorWarning padahal Access aktif dan pintu IP terbuka"; fi
ok "doorWarning ada: $warning"

sudo shiplite panel-ip off || fail "panel-ip off gagal"
wait_ip_gone || fail "pintu IP masih menjawab setelah panel-ip off"
ok "pintu IP tertutup lagi"

# --------------------------------------------------------------------------------------------------------------
step "8. shiplite periksa"

periksa_rc=0
PERIKSA_OUTPUT="$(sudo shiplite periksa)" || periksa_rc=$?
printf '%s\n' "$PERIKSA_OUTPUT"
# 1 = ada baris ✗ (di runner mis. sertifikat domain uji yang tidak mungkin terbit); selain 0 dan 1 = periksa rusak.
if [[ "$periksa_rc" != "0" && "$periksa_rc" != "1" ]]; then fail "shiplite periksa keluar dengan kode $periksa_rc, seharusnya 0 atau 1"; fi
if ! grep -qE '✓ Layanan caddy' <<< "$PERIKSA_OUTPUT"; then fail "keluaran periksa tidak memuat baris ✓ untuk layanan Caddy"; fi
ok "periksa berjalan (kode keluar $periksa_rc), Caddy aktif"

printf '\n✓ e2e panel lolos\n'

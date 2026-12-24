#!/usr/bin/env bash
# Uji asap Shiplite di server yang sudah terpasang (dipakai CI dan alur rilis): app uji "hello" dari
# release/fixtures/hello didaftarkan → deploy sha 1111111 → sehat → deploy 2222222 → rollback → versi aktif 1111111
# → dihapus (--purge). App itu tidak memakai database, jadi unit-nya tidak boleh berubah karenanya.
#
# Lalu RAM saat diam proses utama Caddy + panel + cloudflared (tunnel panel), diukur setelah panel dan cloudflared hidup
# ≥ 60 detik; gagal kalau memori terpakai ≥ 100 MB. Memori terpakai = Pss_Anon + Pss_Shmem dari
# /proc/<pid>/smaps_rollup: memori milik proses, tanpa halaman file program (binary Node/Caddy/cloudflared) yang dibagi
# dengan proses lain dan bisa dilepas kernel. PSS penuh ikut dicetak sebagai pembanding. Yang tidak aktif tidak ikut
# diukur: panel (dengan catatan) dan cloudflared (pintu tunnel tertutup).
#
# Tidak menyentuh app lain. Berhenti tanpa mengubah apa pun kalau app "hello" (atau foldernya) sudah ada, atau kalau
# DNS otomatis sudah diatur (domain uji hello.example.test pasti ditolak Cloudflare). Gagal di tengah jalan: status
# dan log app uji dicetak, lalu app uji dihapus lagi.
#
# Pemakaian: sudo bash /usr/local/lib/shiplite/release/smoke-test.sh
# GITHUB_STEP_SUMMARY (opsional, diisi GitHub Actions): baris hasil RAM juga ditulis ke file itu.
set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
FIXTURE="$HERE/fixtures/hello"
APP="hello"
SHA_OLD="1111111"
SHA_NEW="2222222"
BIN="/usr/local/bin"                   # = SL_BIN di engine/setup/lib/paths.sh
APP_DIR="/srv/apps/$APP"               # = appPaths().dir di engine/lib/registry.js
DNS_CONFIG="/etc/shiplite/dns.json"    # = platformPaths().dnsConfig di engine/lib/system.js
RAM_LIMIT_MB=100
MIN_UPTIME=60

WORK=""     # folder sementara (paket app uji)
CREATED=0   # 1 = app uji dibuat oleh skrip ini dan belum dihapus
PORT=""
IDLE_PID=""

die() {
  printf '✗ %s\n' "$*" >&2
  exit 1
}

step() {
  printf '\n==> %s\n' "$*"
}

ok() {
  printf '✓ %s\n' "$*"
}

# Saat keluar: app uji yang tertinggal (uji gagal) dicetak status dan log-nya, lalu dihapus.
cleanup() {
  local rc=$?
  if [[ "$CREATED" == "1" ]]; then
    CREATED=0
    printf '\n! Uji gagal; status dan log %s sebelum dihapus:\n' "$APP" >&2
    "$BIN/shiplite" status "$APP" >&2 || true
    journalctl -u "app@$APP" --no-pager -n 50 >&2 || true
    printf '%s\n' "$APP" | "$BIN/shiplite" remove "$APP" --purge >&2 || true
  fi
  if [[ -n "$WORK" ]]; then rm -rf -- "$WORK"; fi
  exit "$rc"
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

# Satu field app dari `shiplite list --json` (kosong kalau app tidak ada atau nilainya null).
app_field() {
  "$BIN/shiplite" list --json | node -e '
    let text = "";
    process.stdin.on("data", (chunk) => (text += chunk)).on("end", () => {
      const app = JSON.parse(text).find((a) => a.name === process.argv[1]);
      process.stdout.write(String(app?.[process.argv[2]] ?? ""));
    });
  ' "$1" "$2"
}

# Nama release yang sedang menjawab GET /health app uji; exit 1 kalau tidak menjawab 200.
running_release() {
  node -e '
    fetch(process.argv[1], { signal: AbortSignal.timeout(5000) })
      .then((res) => {
        if (!res.ok) throw new Error("HTTP " + res.status);
        return res.json();
      })
      .then((body) => process.stdout.write(String(body.release ?? "")))
      .catch((error) => {
        console.error(process.argv[1] + ": " + error.message);
        process.exit(1);
      });
  ' "http://127.0.0.1:$PORT/health"
}

# Versi tercatat (state) dan versi yang benar-benar menjawab /health harus sha ini.
expect_active() {
  local sha="$1" active status release
  active="$(app_field "$APP" sha)"
  status="$(app_field "$APP" status)"
  if [[ "$active" != "$sha" ]]; then die "versi aktif $APP: \"$active\", seharusnya $sha"; fi
  if [[ "$status" != "active" ]]; then die "status $APP: \"$status\", seharusnya active"; fi
  release="$(running_release)" || die "health check $APP gagal"
  if [[ "$release" != *"-$sha" ]]; then die "/health dijawab release \"$release\", seharusnya …-$sha"; fi
  ok "$APP $sha aktif dan sehat (release $release)"
}

deploy_fixture() {
  local sha="$1"
  step "Deploy $APP $sha"
  "$BIN/shiplite-deploy" "$APP" "$sha" < "$WORK/$APP.tgz"
  expect_active "$sha"
}

main_pid() {
  systemctl show -p MainPID --value "$1" 2> /dev/null || true
}

# Satu proses, dalam kB: "<terpakai> <pss>". Terpakai = Pss_Anon + Pss_Shmem (lihat kepala file).
mem_kb() {
  awk '$1 == "Pss:" { pss = $2; n++ } $1 == "Pss_Anon:" { used += $2; n++ } $1 == "Pss_Shmem:" { used += $2; n++ }
    END { if (n != 3) exit 1; print used, pss }' "/proc/$1/smaps_rollup"
}

# kB → MB dengan satu desimal (dibulatkan ke bawah, supaya angka yang tampil tidak melewati batas padahal lolos).
mb() {
  awk -v kb="$1" 'BEGIN { printf "%.1f", int(kb * 10 / 1024) / 10 }'
}

# Tunggu sampai proses utama UNIT hidup ≥ MIN_UPTIME detik (diukur saat diam, bukan saat start). Argumen: unit, nama
# untuk pesan. Hasil: IDLE_PID.
wait_idle() {
  local unit="$1" label="$2" pid up
  while :; do
    pid="$(main_pid "$unit")"
    if [[ ! "$pid" =~ ^[1-9][0-9]*$ ]]; then die "$label berhenti saat ditunggu"; fi
    up="$(ps -o etimes= -p "$pid" 2> /dev/null | tr -d ' ' || true)"
    if [[ ! "$up" =~ ^[0-9]+$ ]]; then die "umur proses $label (pid $pid) tidak terbaca"; fi
    if ((up >= MIN_UPTIME)); then
      IDLE_PID="$pid"
      return 0
    fi
    printf '%s baru hidup %s detik; tunggu %s detik lagi.\n' "$label" "$up" "$((MIN_UPTIME - up))"
    sleep "$((MIN_UPTIME - up))"
  done
}

measure_ram() {
  local caddy_pid panel_pid="" tunnel_pid="" mem kb pss_kb total=0 pss=0 parts="" pss_parts="" line pss_line note="" entry
  step "RAM saat diam (memori terpakai Caddy + panel + cloudflared)"
  # Ditunggu dulu semuanya, baru diukur berurutan.
  if systemctl is-active --quiet app@panel; then
    wait_idle app@panel panel
    panel_pid="$IDLE_PID"
  else
    note="Catatan: panel tidak aktif di server ini, jadi tidak ikut diukur."
  fi
  if systemctl is-active --quiet shiplite-tunnel; then
    wait_idle shiplite-tunnel cloudflared
    tunnel_pid="$IDLE_PID"
  fi
  caddy_pid="$(main_pid caddy)"
  if [[ ! "$caddy_pid" =~ ^[1-9][0-9]*$ ]]; then die "Caddy tidak jalan"; fi

  for entry in "Caddy:$caddy_pid" "panel:$panel_pid" "cloudflared:$tunnel_pid"; do
    if [[ -z "${entry#*:}" ]]; then continue; fi
    mem="$(mem_kb "${entry#*:}")" || die "memori ${entry%%:*} (pid ${entry#*:}) tidak terbaca"
    read -r kb pss_kb <<< "$mem"
    total=$((total + kb))
    pss=$((pss + pss_kb))
    parts+="${parts:+, }${entry%%:*} $(mb "$kb")"
    pss_parts+="${pss_parts:+, }${entry%%:*} $(mb "$pss_kb")"
  done
  line="RAM saat diam: $(mb "$total") MB terpakai ($parts)"
  pss_line="PSS termasuk file program: $(mb "$pss") MB ($pss_parts)"
  printf '%s\n' "$line" "$pss_line"
  if [[ -n "$note" ]]; then printf '%s\n' "$note"; fi
  if [[ -n "${GITHUB_STEP_SUMMARY:-}" ]]; then
    printf '%s\n' "$line" "$pss_line" ${note:+"$note"} >> "$GITHUB_STEP_SUMMARY"
  fi
  if ((total >= RAM_LIMIT_MB * 1024)); then die "RAM saat diam ≥ $RAM_LIMIT_MB MB (batas: di bawah $RAM_LIMIT_MB MB)"; fi
  ok "RAM saat diam di bawah $RAM_LIMIT_MB MB"
}

# ---------------------------------------------------------------- utama

if [[ "$EUID" -ne 0 ]]; then die "jalankan sebagai root: sudo bash $0"; fi
for cmd in "$BIN/shiplite" "$BIN/shiplite-deploy"; do
  if [[ ! -x "$cmd" ]]; then die "$cmd tidak ada; pasang Shiplite dulu (sudo bash shiplite-install.sh install)"; fi
done
command -v node > /dev/null || die "node tidak ditemukan (dipasang installer Shiplite di /usr/bin/node)"
for file in deploy.json server.js; do
  if [[ ! -f "$FIXTURE/$file" ]]; then die "fixture tidak lengkap: $FIXTURE/$file tidak ada"; fi
done
registered="$(app_field "$APP" name)"
if [[ -e "$APP_DIR" || -n "$registered" ]]; then
  die "app \"$APP\" (atau $APP_DIR) sudah ada; uji asap memakai nama itu, jadi tidak dijalankan di server ini"
fi
if [[ -e "$DNS_CONFIG" ]]; then
  die "DNS otomatis sudah diatur ($DNS_CONFIG): domain uji hello.example.test pasti ditolak; jalankan uji asap di server tanpa dns-setup"
fi
PORT="$(node -e 'process.stdout.write(String(require(process.argv[1]).port))' "$FIXTURE/deploy.json")"

printf 'Uji asap %s\n' "$("$BIN/shiplite" version)"
WORK="$(mktemp -d)"
# Paket seperti langkah "Bungkus paket" di .github/workflows/deploy.yml: deploy.json + isi "package".
tar --owner=0 --group=0 -czf "$WORK/$APP.tgz" -C "$FIXTURE" deploy.json server.js

step "Daftarkan $APP"
CREATED=1
# Output register memuat private key deploy (sekali tampil); tidak dicetak ke log.
if ! out="$("$BIN/shiplite" register "$APP" 2>&1)"; then
  printf '%s\n' "$out" >&2
  die "register $APP gagal"
fi
ok "$APP terdaftar (key deploy uji tidak ditampilkan)"

deploy_fixture "$SHA_OLD"
deploy_fixture "$SHA_NEW"

step "Database"
if [[ -e "/etc/systemd/system/app@$APP.service.d/30-database.conf" ]]; then die "$APP tidak memakai database, tetapi unit-nya diatur untuk itu"; fi
"$BIN/shiplite" db list > /dev/null || die "shiplite db list gagal"
ok "daftar database terbaca, dan $APP tanpa database tidak berubah"

step "Rollback $APP"
"$BIN/shiplite" rollback "$APP"
expect_active "$SHA_OLD"

step "Hapus $APP (--purge)"
printf '%s\n' "$APP" | "$BIN/shiplite" remove "$APP" --purge
CREATED=0
registered="$(app_field "$APP" name)"
if [[ -n "$registered" ]]; then die "$APP masih terdaftar setelah remove"; fi
if [[ -e "$APP_DIR" ]]; then die "$APP_DIR masih ada setelah remove --purge"; fi
if systemctl is-active --quiet "app@$APP"; then die "app@$APP masih jalan setelah remove"; fi
if running_release > /dev/null 2>&1; then die "port $PORT masih menjawab setelah remove"; fi
ok "$APP terhapus bersih"

measure_ram
printf '\n✓ Uji asap lolos\n'

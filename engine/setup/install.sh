#!/usr/bin/env bash
# Pasang atau perbarui Shiplite: dbus, Caddy, Node.js untuk perintah `shiplite`, cloudflared (tunnel panel), perintah
# `shiplite` (alias `app`), user deploy, template systemd, agent panel, timer backup, config Caddy, lalu runtime app
# (`shiplite runtime ensure`).
# Aman dijalankan ulang dan tidak pernah bertanya. Biasanya dijalankan oleh installer, yang mengunduh paket rilis,
# mencocokkan checksum, membukanya ke /var/lib/shiplite/src/<versi>/, lalu menjalankan skrip ini dari situ.
# Perbarui Shiplite ke rilis terbaru:
#
#   curl -fsSLO https://github.com/dodi345/shiplite/releases/latest/download/shiplite-install.sh
#   sudo bash shiplite-install.sh install
#
# Opsi: --runtime <daftar> (mis. node:24,php:8.6,go, atau none) menambah runtime app; tidak pernah mencopot. Tanpa
# --runtime: runtime yang tercatat di /etc/shiplite/setup.json (server lama tanpa file itu: node:24,python:3.12).
# Server harus khusus untuk platform: berhenti kalau port 80/443 dipakai program lain.
# shellcheck source-path=SCRIPTDIR
set -Eeuo pipefail

NODE_MAJOR=24
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
SRC="$(dirname "$HERE")"
# Akar paket rilis (berisi engine/, VERSION, COMMIT, panel/, release/).
PKG_ROOT="$(dirname "$SRC")"
# shellcheck source=lib/paths.sh
. "$HERE/lib/paths.sh"
# shellcheck source=lib/choices.sh
. "$HERE/lib/choices.sh"
# shellcheck source=lib/ui.sh
. "$HERE/lib/ui.sh"

# SP_DRY_RUN=1 (seam test): cek port lalu cetak rencana langkah; tidak mengubah apa pun.
DRY_RUN="${SP_DRY_RUN:-0}"
SETUP_JSON="${SP_SETUP_JSON:-$SL_ETC/setup.json}"
# Seam test: panel.json dan perintah shiplite untuk step_panel.
PANEL_JSON="${SP_PANEL_JSON:-$SL_ETC/panel.json}"
SHIPLITE_CMD="${SP_SHIPLITE_BIN:-$SL_BIN/shiplite}"
# Seam test: awalan path untuk step_cloudflared (keyring, sources apt, /usr/bin/cloudflared).
APT_ROOT="${SP_APT_ROOT:-}"
# Seam test: awalan path untuk step_caddy_config (/etc/caddy, /etc/systemd, /run/caddy, /srv/apps) dan step_units (/srv/apps, PostgreSQL).
CADDY_ROOT="${SP_CADDY_ROOT:-}"
export DEBIAN_FRONTEND=noninteractive

die() {
  printf '%s✗ %s%s\n' "$UI_RED" "$*" "$UI_RESET" >&2
  exit 1
}

# ---------------------------------------------------------------- langkah (dijalankan ui_step di proses latar)

# dbus dibutuhkan systemd-run untuk sudo shiplite exec.
step_dbus() {
  if ! dpkg -s dbus > /dev/null 2>&1; then
    apt-get -o DPkg::Lock::Timeout=600 update -q
    apt-get -o DPkg::Lock::Timeout=600 -y -q install dbus
  fi
  systemctl start dbus.socket dbus.service 2> /dev/null || true
}

# Caddy dari repo resmi caddyserver.com.
step_caddy() {
  if ! command -v caddy > /dev/null; then
    apt-get -o DPkg::Lock::Timeout=600 update -q
    apt-get -o DPkg::Lock::Timeout=600 -y -q install debian-keyring debian-archive-keyring apt-transport-https curl gnupg
    curl -1sLf 'https://dl.cloudsmith.io/public/caddy/stable/gpg.key' \
      | gpg --dearmor --yes -o /usr/share/keyrings/caddy-stable-archive-keyring.gpg
    curl -1sLf 'https://dl.cloudsmith.io/public/caddy/stable/debian.deb.txt' \
      > /etc/apt/sources.list.d/caddy-stable.list
    chmod o+r /usr/share/keyrings/caddy-stable-archive-keyring.gpg /etc/apt/sources.list.d/caddy-stable.list
    apt-get -o DPkg::Lock::Timeout=600 update -q
    apt-get -o DPkg::Lock::Timeout=600 -y -q install caddy
  fi
  caddy version
}

# Node milik platform (NodeSource, /usr/bin/node): menjalankan perintah shiplite, shiplite-deploy, shiplite-agent, shiplite-job.
# Runtime app ada terpisah di /opt/runtimes (shiplite runtime ensure).
step_node() {
  if [[ "$(node --version 2> /dev/null | sed -E 's/^v([0-9]+).*/\1/')" != "$NODE_MAJOR" ]]; then
    install -d -m 0755 /etc/apt/keyrings
    curl -fsSL https://deb.nodesource.com/gpgkey/nodesource-repo.gpg.key \
      | gpg --dearmor --yes -o /etc/apt/keyrings/nodesource.gpg
    echo "deb [signed-by=/etc/apt/keyrings/nodesource.gpg] https://deb.nodesource.com/node_${NODE_MAJOR}.x nodistro main" \
      > /etc/apt/sources.list.d/nodesource.list
    apt-get -o DPkg::Lock::Timeout=600 update -q
    apt-get -o DPkg::Lock::Timeout=600 -y -q install nodejs
  fi
  if [[ "$(command -v node)" != /usr/bin/node ]]; then
    echo "node harus di /usr/bin/node (dipakai template systemd)"
    return 1
  fi
  node --version
}

# cloudflared dari repo resmi Cloudflare: cloudflared_from_repo KEYRING LIST. Dipanggil di dalam if (set -e tidak
# berlaku), jadi setiap perintah dicek sendiri. File yang sudah ada (repo dari pemilik server) dipakai apa adanya.
cloudflared_from_repo() {
  local keyring="$1" list="$2"
  if [[ ! -e "$keyring" ]]; then
    curl -fsSL --connect-timeout 10 --max-time 30 --retry 2 -o "$keyring.new" \
      https://pkg.cloudflare.com/cloudflare-public-v2.gpg || return 1
    chmod 644 "$keyring.new" || return 1
    mv -f "$keyring.new" "$keyring" || return 1
  fi
  if [[ ! -e "$list" ]]; then
    echo "deb [signed-by=$keyring] https://pkg.cloudflare.com/cloudflared any main" > "$list" || return 1
    chmod 644 "$list" || return 1
  fi
  apt-get -o DPkg::Lock::Timeout=600 update -q || return 1
  apt-get -o DPkg::Lock::Timeout=600 -y -q install cloudflared || return 1
}

# cloudflared untuk pintu tunnel panel (systemd/shiplite-tunnel.service). Gagal tidak menggagalkan install: pintu
# panel lain tetap jalan, dan file apt yang ditambahkan di sini dihapus lagi supaya apt-get update berikutnya tidak rusak.
step_cloudflared() {
  local keyring="$APT_ROOT/usr/share/keyrings/cloudflare-public-v2.gpg"
  local list="$APT_ROOT/etc/apt/sources.list.d/cloudflared.list"
  local file found
  local -a added=("$keyring.new")
  if found="$(command -v cloudflared)"; then
    if [[ ! -x "$APT_ROOT/usr/bin/cloudflared" ]]; then
      echo "! cloudflared ada di $found, bukan /usr/bin/cloudflared; akses panel melalui tunnel belum tersedia."
      return 0
    fi
    cloudflared --version || true
    return 0
  fi
  for file in "$keyring" "$list"; do
    if [[ ! -e "$file" ]]; then added+=("$file"); fi
  done
  if cloudflared_from_repo "$keyring" "$list"; then
    cloudflared --version || true
  else
    rm -f -- "${added[@]}"
    echo "! cloudflared gagal dipasang; akses panel melalui tunnel belum tersedia. Ulangi nanti dengan installer yang sama."
  fi
}

# Isi paket selain kode engine, ke folder DEST: VERSION dan COMMIT (untuk `shiplite version`), bundle panel siap pakai
# (dipasang `shiplite panel-deploy`), dan release/. Checkout dev tanpa COMMIT atau tanpa panel yang sudah di-build tetap
# bisa dipasang: yang tidak ada dilewati dengan peringatan "! ...".
copy_package_files() {
  local dest="$1" file part missing=""
  local -a panel=(dist node_modules package.json deploy.template.json)
  for file in VERSION COMMIT; do
    if [[ -f "$PKG_ROOT/$file" ]]; then
      cp "$PKG_ROOT/$file" "$dest/$file"
    else
      echo "! $file tidak ada di $PKG_ROOT (bukan paket rilis): shiplite version tidak lengkap"
    fi
  done
  for part in "${panel[@]}"; do
    if [[ ! -e "$PKG_ROOT/panel/$part" ]]; then missing+="${missing:+, }panel/$part"; fi
  done
  if [[ -z "$missing" ]]; then
    mkdir -p "$dest/panel"
    for part in "${panel[@]}"; do cp -R "$PKG_ROOT/panel/$part" "$dest/panel/"; done
  else
    echo "! bundle panel tidak lengkap ($missing tidak ada; bukan paket rilis): panel tidak dapat dipasang dari sini"
  fi
  if [[ -d "$PKG_ROOT/release" ]]; then cp -R "$PKG_ROOT/release" "$dest/release"; fi
}

# An update that stopped between the two renames in step_cli leaves the engine only at $SL_LIB.old, so no command works.
restore_engine() {
  if [[ ! -e "$SL_LIB" && -e "$SL_LIB.old" ]]; then
    mv -T "$SL_LIB.old" "$SL_LIB"
    echo "Kode Shiplite dari pembaruan yang terputus dikembalikan ke $SL_LIB"
  fi
}

# Kode ke $SL_LIB, perintah di $SL_BIN berupa symlink ke sana; `app` = alias untuk `shiplite`.
step_cli() {
  rm -rf "$SL_LIB.new" "$SL_LIB.old"
  mkdir -p "$SL_LIB.new"
  cp -R "$SRC/bin" "$SRC/lib" "$SRC/vendor" "$SRC/templates" "$SRC/package.json" "$SL_LIB.new/"
  copy_package_files "$SL_LIB.new"
  chown -R root:root "$SL_LIB.new"
  chmod -R go-w "$SL_LIB.new"
  chmod 755 "$SL_LIB.new"/bin/*
  # Two renames instead of deleting first: requests from the panel and deployments keep arriving during an update.
  if [ -e "$SL_LIB" ]; then mv -T "$SL_LIB" "$SL_LIB.old"; fi
  mv -T "$SL_LIB.new" "$SL_LIB"
  rm -rf "$SL_LIB.old"
  local cmd
  for cmd in shiplite shiplite-deploy shiplite-deploy-ssh shiplite-agent shiplite-job; do
    ln -sfn "$SL_LIB/bin/$cmd" "$SL_BIN/$cmd"
  done
  ln -sfn "$SL_BIN/shiplite" "$SL_BIN/app"
}

# User deploy hanya untuk GitHub Actions: tanpa password, key per app.
step_deploy_user() {
  if ! id deploy > /dev/null 2>&1; then
    useradd --create-home --shell /bin/sh deploy
  fi
  usermod -p '*' deploy # tanpa password, tapi tidak dikunci (login dengan key tetap bisa)
  install -d -m 700 -o deploy -g deploy /home/deploy/.ssh
  touch /home/deploy/.ssh/authorized_keys
  chown deploy:deploy /home/deploy/.ssh/authorized_keys
  chmod 600 /home/deploy/.ssh/authorized_keys
}

# deploy hanya boleh menjalankan shiplite-deploy (path yang sama dengan bin/shiplite-deploy-ssh).
step_sudoers() {
  local tmp
  tmp="$(mktemp)"
  printf 'deploy ALL=(root) NOPASSWD: %s\n' "$SL_BIN/shiplite-deploy" > "$tmp"
  if ! visudo -cqf "$tmp"; then
    rm -f "$tmp"
    echo "sudoers tidak valid"
    return 1
  fi
  install -m 440 "$tmp" "$SL_SUDOERS"
  rm -f "$tmp"
}

# Template app, unit tunnel panel, dan baris alamat panel saat login SSH. Unit tunnel hanya dipasang: dinyalakan oleh
# `shiplite panel-deploy`/`panel-tunnel on`, dan tidak di-restart saat update (proses baru = alamat baru).
step_units() {
  install -m 644 "$SRC/systemd/app@.service" /etc/systemd/system/app@.service
  install -m 644 "$SRC/systemd/app-worker@.service" /etc/systemd/system/app-worker@.service
  install -m 644 "$SRC/systemd/shiplite-tunnel.service" /etc/systemd/system/shiplite-tunnel.service
  install -D -m 755 "$SRC/setup/motd/60-shiplite-panel" /etc/update-motd.d/60-shiplite-panel
  # Riwayat deploy dari Shiplite sebelum 0.4 bisa dibaca semua app; yang baru ditulis 600 (lib/registry.js).
  local state
  for state in "$CADDY_ROOT"/srv/apps/*/state.json; do
    if [[ -f "$state" && ! -L "$state" ]]; then chmod 600 "$state"; fi
  done
  # Only for a PostgreSQL that Shiplite installed: its settings file ends with this line (lib/db-service.js).
  if [[ "$(tail -n 1 "$CADDY_ROOT/etc/postgresql/16/main/conf.d/shiplite.conf" 2> /dev/null)" == "# shiplite: installation complete" ]]; then
    install -D -m 644 "$SRC/templates/postgresql-shiplite.conf" "$CADDY_ROOT/etc/systemd/system/postgresql@16-main.service.d/10-shiplite.conf"
  fi
  systemctl daemon-reload
  # Slices of the spaces. Running apps are not restarted; the panel names those that are not in their slice yet.
  if ! "$SHIPLITE_CMD" space sync; then
    echo "! Batas RAM dan CPU aplikasi belum dipasang. Perbaiki, lalu: sudo shiplite space sync"
  fi
  # Left by an installation of the tools for PostgreSQL 17 or 18 that was cut off; with the tools it stays.
  if [[ -f "$APT_ROOT/etc/apt/sources.list.d/shiplite-postgresql.sources" ]] && ! "$SHIPLITE_CMD" db tools clean; then
    echo "! Sumber paket PostgreSQL belum diperiksa. Ulangi: sudo shiplite db tools clean"
  fi
}

# Agent, dua socket: /run/shiplite/agent.sock (grup platform-agent, app dengan `shiplite agent-access`) dan
# /run/shiplite/admin.sock (grup platform-admin, hanya panel). Keanggotaan panel diberikan `shiplite panel-deploy` di
# step_panel, yang juga me-restart panel sehingga grup barunya berlaku; app lain tidak di-restart.
step_agent() {
  local group
  for group in platform-agent platform-admin; do
    getent group "$group" > /dev/null || groupadd --system "$group"
  done
  install -m 644 "$SRC/systemd/shiplite-agent.socket" /etc/systemd/system/shiplite-agent.socket
  install -m 644 "$SRC/systemd/shiplite-agent@.service" /etc/systemd/system/shiplite-agent@.service
  install -m 644 "$SRC/systemd/shiplite-admin.socket" /etc/systemd/system/shiplite-admin.socket
  install -m 644 "$SRC/systemd/shiplite-admin@.service" /etc/systemd/system/shiplite-admin@.service
  # Catatan pekerjaan panel (lib/jobs.js); /run/shiplite/jobs dibuat saat dibutuhkan karena isi /run hilang saat reboot.
  install -d -m 700 "$SL_VAR_LIB" "$SL_VAR_LIB/jobs"
  systemctl daemon-reload
  systemctl enable --quiet shiplite-agent.socket shiplite-admin.socket
  systemctl restart shiplite-agent.socket shiplite-admin.socket
}

# Backup off-site: timer harian, aktif setelah sudo shiplite backup-setup.
step_backup() {
  install -d -m 700 "$SL_ETC" "$SL_VAR_LIB"
  install -d -m 711 "$SL_BACKUP_TMP"
  install -m 644 "$SRC/systemd/shiplite-backup.service" /etc/systemd/system/shiplite-backup.service
  install -m 644 "$SRC/systemd/shiplite-backup.timer" /etc/systemd/system/shiplite-backup.timer
  systemctl daemon-reload
  systemctl enable --quiet --now shiplite-backup.timer
}

# Some provider images comment out the security line in Ubuntu's 50unattended-upgrades: updates then run every day and
# install nothing. This file of Shiplite adds the security archive and the PHP repository; Ubuntu's file is not touched.
# Automatic updates that are off stay off (the owner's choice), and nothing is removed. unattended-upgrades fills in
# ${distro_id} and ${distro_codename} itself.
step_security_updates() {
  local file="$APT_ROOT/etc/apt/apt.conf.d/52shiplite-upgrades" dump content
  if [[ "$(dpkg-query -W -f='${db:Status-Status}' unattended-upgrades 2> /dev/null)" != "installed" ]]; then return 0; fi
  dump="$(apt-config dump 2> /dev/null)" || return 0
  # The interval may also be "always" or "1d": only "0" and empty are off. Enable "0" switches all of it off.
  if ! grep -qE '^APT::Periodic::Unattended-Upgrade "([^0"]|0[^"])[^"]*";$' <<< "$dump"; then return 0; fi
  if grep -qxF 'APT::Periodic::Enable "0";' <<< "$dump"; then return 0; fi
  # shellcheck disable=SC2016 # literal text in the file
  content='Unattended-Upgrade::Allowed-Origins:: "${distro_id}:${distro_codename}-security";
Unattended-Upgrade::Allowed-Origins:: "deb.sury.org:${distro_codename}";'
  if [[ -f "$file" && "$(< "$file")" == "$content" ]]; then return 0; fi
  printf '%s\n' "$content" > "$file"
  chmod 644 "$file"
}

# Tulis Caddyfile versi paket ini sebagai Caddyfile.new dan periksa bersama global.d/ dan sites/ (import-nya relatif, jadi
# di folder yang sama). Gagal = berkas itu dihapus, dan tidak ada yang berubah.
new_caddyfile() {
  local etc="$1" out own
  install -m 644 "$SRC/caddy/Caddyfile" "$etc/Caddyfile.new"
  if out="$(caddy validate --config "$etc/Caddyfile.new" --adapter caddyfile 2>&1)"; then
    printf '%s\n' "$out"
    return 0
  fi
  rm -f "$etc/Caddyfile.new"
  printf '%s\n' "$out"
  # Caddy names the Caddyfile here, not the owner's file that has the same option.
  if [[ "$out" == *"duplicate global log option"* ]]; then
    own="$(grep -lE '^[[:space:]]*log([[:space:]]+default)?[[:space:]]*(\{|$)' "$etc"/global.d/*.caddy | paste -sd ' ')" || own=""
    echo "Shiplite sudah mengatur log bawaan Caddy. Di ${own:-$etc/global.d}, beri opsi log itu nama lain: log <nama> { ... }. Lalu ulangi."
  fi
  echo "config Caddy tidak valid; Caddy yang sedang berjalan dan $etc/Caddyfile tidak diubah"
  return 1
}

# Before the engine and the units are replaced: an option of the owner in global.d/ may not fit the new Caddyfile.
step_caddy_check() {
  local etc="$CADDY_ROOT/etc/caddy"
  install -d -m 755 "$etc"
  new_caddyfile "$etc"
  rm -f "$etc/Caddyfile.new"
}

# Caddyfile utama selalu versi paket ini; yang berbeda (config lama atau diedit pemilik) disimpan sebagai .bak-<waktu>.
# Config baru divalidasi (new_caddyfile) sebelum menggantikan yang lama. Admin API Caddy ada di socket
# /run/caddy/admin.sock, dan `caddy reload` mencarinya di alamat menurut config baru. Jadi Caddy yang masih jalan tanpa
# socket itu (baru dipasang apt, atau dari Shiplite sebelum 0.3) harus di-restart sekali; sesudahnya cukup reload.
step_caddy_config() {
  local etc="$CADDY_ROOT/etc/caddy"
  install -d -m 755 "$etc/sites" "$etc/global.d" "$CADDY_ROOT/srv/apps"
  install -D -m 644 "$SRC/systemd/caddy-shiplite.conf" "$CADDY_ROOT/etc/systemd/system/caddy.service.d/10-shiplite.conf"
  systemctl daemon-reload
  new_caddyfile "$etc"
  if cmp -s "$etc/Caddyfile.new" "$etc/Caddyfile"; then
    rm -f "$etc/Caddyfile.new"
  else
    if [[ -f "$etc/Caddyfile" ]]; then cp "$etc/Caddyfile" "$etc/Caddyfile.bak-$(date +%Y%m%d%H%M%S)"; fi
    mv -f "$etc/Caddyfile.new" "$etc/Caddyfile"
  fi
  systemctl enable --quiet caddy
  if [[ -S "$CADDY_ROOT/run/caddy/admin.sock" ]]; then
    systemctl reload-or-restart caddy
  else
    systemctl restart caddy
  fi
}

# Panel: dipasang ulang dari paket ini kalau sebelumnya sudah pernah (ada panel.json, domain tersimpan). Gagal tidak
# menggagalkan install; baris "! ..." tampil sebagai peringatan oleh ui_step.
step_panel() {
  if [[ ! -f "$PANEL_JSON" ]]; then return 0; fi
  local out rc=0
  out="$("$SHIPLITE_CMD" panel-deploy 2>&1)" || rc=$?
  printf '%s\n' "$out"
  if [[ "$rc" != "0" ]]; then
    echo "! Panel gagal dipasang ulang (kode $rc; panel yang lama tetap berjalan jika sudah aktif). Perbaiki, lalu: sudo shiplite panel-deploy"
    printf '! %s\n' "$(printf '%s\n' "$out" | tail -n 1)"
  fi
}

STEP_LABELS=(
  "dbus"
  "Caddy"
  "Periksa config Caddy"
  "Node.js $NODE_MAJOR (untuk perintah shiplite)"
  "cloudflared (tunnel panel)"
  "Perintah shiplite dan shiplite-deploy"
  "Pengguna deploy"
  "sudoers untuk deploy"
  "Template systemd app@, app-worker@"
  "Agent untuk panel"
  "Jadwal pencadangan"
  "Pembaruan keamanan otomatis"
  "Config Caddy"
  "Panel (jika sudah pernah dipasang)"
)
STEP_FUNCS=(
  step_dbus
  step_caddy
  step_caddy_check
  step_node
  step_cloudflared
  step_cli
  step_deploy_user
  step_sudoers
  step_units
  step_agent
  step_backup
  step_security_updates
  step_caddy_config
  step_panel
)

# Langkah terakhir: runtime app. Output-nya tampil di layar apa adanya (juga ke log), termasuk peringatan "! ...".
run_ensure() {
  local rc=0
  printf '\n### Runtime aplikasi: shiplite %s\n' "${ENSURE_ARGS[*]}" >> "$UI_LOG"
  if [[ "$UI_FANCY" == "1" ]]; then
    printf '  %s›%s Runtime aplikasi\n' "$UI_CYAN" "$UI_RESET"
  else
    printf '==> Runtime aplikasi\n'
  fi
  "$SL_BIN/shiplite" "${ENSURE_ARGS[@]}" < /dev/null 2>&1 | tee -a "$UI_LOG" | sed -u 's/^/    /' || rc=$?
  if [[ "$rc" != "0" ]]; then
    printf '  %s✗%s Runtime aplikasi belum lengkap (kode %s)\nLog lengkap: %s\n' "$UI_RED" "$UI_RESET" "$rc" "$UI_LOG"
    exit "$rc"
  fi
}

# ---------------------------------------------------------------- utama

main() {
  local start title listening conflicts runtime="" i

  while [[ $# -gt 0 ]]; do
    case "$1" in
      --runtime)
        sp_parse_args --runtime "${2:-}" # validasi sama dengan bootstrap.sh; salah = exit 2
        runtime="$OPT_RUNTIME"
        shift 2 ;;
      *)
        echo "opsi tidak dikenal: $1 (install.sh hanya menerima --runtime <daftar>)" >&2
        exit 2 ;;
    esac
  done
  ENSURE_ARGS=(runtime ensure)
  if [[ -n "$runtime" ]]; then ENSURE_ARGS+=(--runtime "$runtime"); fi

  # Dry-run tanpa SP_LOG: log di folder sementara (tidak butuh root), dihapus saat keluar.
  if [[ "$DRY_RUN" == "1" && -z "${SP_LOG:-}" ]]; then
    DRY_TMP="$(mktemp -d)"
    SP_LOG="$DRY_TMP/setup.log"
  fi
  ui_init
  if [[ -n "${DRY_TMP:-}" ]]; then
    # Rantai dengan trap EXIT dari ui_init (pemulihan kursor), jangan diganti.
    trap 'ui__restore; rm -rf -- "$DRY_TMP"' EXIT
  fi
  title="Pasang platform"
  if [[ -e "$SETUP_JSON" ]]; then title="Update platform"; fi
  ui_header "$title" "Shiplite $SP_VERSION"
  if [[ "$DRY_RUN" != "1" && $EUID -ne 0 ]]; then die "jalankan sebagai root (sudo)"; fi

  # Platform memegang port 80/443 (Caddy): berhenti sebelum mengubah apa pun kalau program lain memakainya.
  listening="$(ss -H -ltnp)" || die "ss -H -ltnp gagal; port 80/443 tidak dapat diperiksa"
  conflicts="$(sp_port_conflicts <<< "$listening")"
  if [[ -n "$conflicts" ]]; then
    die "port 80/443 dipakai ${conflicts//$'\n'/, }; Shiplite memerlukan server khusus (lihat README)"
  fi

  if [[ "$DRY_RUN" == "1" ]]; then
    ui_rule "Langkah"
    printf '%s\n' "${STEP_LABELS[@]}"
    printf 'shiplite %s\n' "${ENSURE_ARGS[*]}"
    exit 0
  fi

  restore_engine

  # ui_step tidak boleh dipanggil di dalam if/||/&& (set -e di fungsi langkah jadi tidak berlaku).
  start="$(date +%s)"
  printf '\n'
  for i in "${!STEP_FUNCS[@]}"; do
    ui_step "${STEP_LABELS[i]}" -- "${STEP_FUNCS[i]}"
  done
  run_ensure

  printf '\n%s✓ Shiplite terpasang (%s).%s Periksa: sudo shiplite list\n' \
    "$UI_GREEN" "$(ui_duration $(($(date +%s) - start)))" "$UI_RESET"
}

# Di-source (test fungsi langkah dengan perintah palsu): hanya definisi, main tidak jalan.
if [[ "${BASH_SOURCE[0]}" == "$0" ]]; then main "$@"; fi

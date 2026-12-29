#!/usr/bin/env bash
# Setup awal server baru (Ubuntu 24.04 x86_64), lalu pasang Shiplite dan panel. Jalankan sebagai root lewat installer
# (unduh paket rilis, cocokkan checksum, buka ke /var/lib/shiplite/src/<versi>/, lalu jalankan skrip ini dari situ):
#
#   curl -fsSL https://github.com/dodi345/shiplite/releases/latest/download/shiplite-install.sh | sudo bash
#
# User harian (sudo, login SSH), dengan aturan utama: tidak pernah mengunci pemilik.
#   --user <nama>              user itu (dibuat kalau belum ada; password dibuat lewat /dev/tty, jadi tetap bisa walaupun
#                              skrip datang dari pipa). Login root lewat SSH dimatikan.
#   tanpa --user, lewat sudo   user yang menjalankan sudo (SUDO_USER: bukan root, UID >= 1000, punya shell login).
#                              Password tidak diminta: user itu sudah terbukti bisa sudo. Login root lewat SSH dimatikan.
#   tanpa --user, root         tanpa user harian (root mode): tidak membuat user dan login root tidak diubah.
# Opsi (yang tidak diberikan ditanyakan lewat menu kalau stdin terminal; tanpa terminal atau dengan --yes dipakai
# default, tanpa pertanyaan):
#   --user <nama>              user harian (lihat di atas)
#   --runtime <daftar>         bahasa untuk app, mis. node:24,php:8.6,go, atau none (default node:24,python:3.12)
#   --swap <ukuran>|none       mis. 2G atau 512M (default: saran dari RAM; dilewati kalau server sudah memiliki swap)
#   --ssh-password yes|no      no = login SSH hanya dengan key (default yes)
#   --firewall yes|no          ufw: SSH, 80, 443 (default yes)
#   --fail2ban yes|no          (default yes)
#   --auto-updates yes|no      update keamanan otomatis (default yes)
#   --timezone <zona>|keep     (default Asia/Jakarta)
#   --yes                      tanpa pertanyaan
# Pilihan disimpan di /etc/shiplite/bootstrap.conf dan jadi default kalau dijalankan ulang. Aman dijalankan ulang.
# Langkah yang selesai dicatat di /var/lib/shiplite/bootstrap.state: perintah yang sama dijalankan lagi setelah terputus
# melanjutkan dari langkah yang belum selesai; file itu dihapus setelah semuanya selesai. Isi: update sistem, user
# sudo, SSH, pengamanan yang dipilih, swap, batas log, install.sh, panel (shiplite panel-deploy), lalu kode setup admin
# pertama (shiplite panel-setup-code).
# shellcheck source-path=SCRIPTDIR
set -Eeuo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=lib/paths.sh
. "$HERE/lib/paths.sh"
# shellcheck source=lib/choices.sh
. "$HERE/lib/choices.sh"
# shellcheck source=lib/ui.sh
. "$HERE/lib/ui.sh"

# SP_DRY_RUN=1 (seam test): hanya ringkasan, pemeriksaan awal, dan rencana langkah; tidak mengubah apa pun.
DRY_RUN="${SP_DRY_RUN:-0}"
SETUP_JSON="${SP_SETUP_JSON:-$SL_ETC/setup.json}"
BOOTSTRAP_CONF="${SP_BOOTSTRAP_CONF:-$SL_ETC/bootstrap.conf}"
KEY_SOURCES="${SP_KEY_SOURCES-/root/.ssh/authorized_keys /home/ubuntu/.ssh/authorized_keys}"
NODE_PLATFORM=24 # sama dengan NODE_MAJOR di install.sh
SSHD_CONF="${SP_SSHD_CONF:-/etc/ssh/sshd_config.d/00-hardening.conf}"
SSHD_RUN_DIR="${SP_SSHD_RUN_DIR:-/run/sshd}"
# Seam test: file status langkah, authorized_keys root (root mode), dan perintah shiplite (panel). Installer melihat
# file status yang sama (shiplite-install.sh: ada file ini = perintah default bootstrap).
STATE_FILE="${SP_BOOTSTRAP_STATE:-$SL_VAR_LIB/bootstrap.state}"
ROOT_KEYS="${SP_ROOT_KEYS:-/root/.ssh/authorized_keys}"
SHIPLITE_CMD="${SP_SHIPLITE_BIN:-$SL_BIN/shiplite}"
export DEBIAN_FRONTEND=noninteractive

# Diisi main (choose_user, pemeriksaan awal); dibaca fungsi langkah.
USER_NAME="" USER_FROM_SUDO=0 ROOT_MODE=0 USER_EXISTED=0 START=0
# 1 kalau login SSH dengan password diubah lewat menu (ask_security); lihat ssh_password_chosen.
SSH_PASSWORD_MENU=0
# 1 selama langkah berjalan: keluar dengan kode bukan 0 = terputus (on_exit).
STEPS_RUNNING=0

die() {
  printf '%s✗ %s%s\n' "$UI_RED" "$*" "$UI_RESET" >&2
  exit 1
}

in_list() { [[ ",$2," == *",$1,"* ]]; }
on_if() { if [[ "$1" == "$2" ]]; then echo on; else echo off; fi; }

lang_label() {
  case "$1" in
    node) echo "Node" ;;
    php) echo "PHP" ;;
    python) echo "Python" ;;
    go) echo "Go" ;;
    *) echo "$1" ;;
  esac
}

user_home() { { getent passwd "$1" || true; } | cut -d: -f6; }

# Baris passwd user. SP_PASSWD_ENTRY (test): baris pengganti getent; kosong = user belum ada.
passwd_entry() { printf '%s' "${SP_PASSWD_ENTRY-$(getent passwd "$1" || true)}"; }

# Baris passwd ini akun login biasa: UID >= 1000 dan shell bukan nologin/false.
login_account() {
  local uid shell
  IFS=: read -r _ _ uid _ _ _ shell <<< "$1"
  [[ "$uid" =~ ^[0-9]+$ ]] && (( 10#$uid >= 1000 )) && [[ "$shell" != */nologin && "$shell" != */false ]]
}

# Akun yang sudah ada harus akun login biasa. Akun sistem (www-data dsb.) tidak bisa login SSH, jadi setelah root
# diblokir pemilik terkunci.
user_account_problem() {
  local user="$1" entry uid shell
  entry="$(passwd_entry "$user")"
  if [[ -z "$entry" ]] || login_account "$entry"; then return 0; fi
  IFS=: read -r _ _ uid _ _ _ shell <<< "$entry"
  echo "pengguna $user sudah ada sebagai akun sistem atau tanpa shell login (UID $uid, shell ${shell:-/bin/sh}): tidak dapat digunakan untuk login harian; gunakan nama pengguna lain"
}

# User harian (lihat kepala file): USER_NAME, dan USER_FROM_SUDO=1 (dari sudo) atau ROOT_MODE=1 (USER_NAME=root, tanpa
# user harian). SUDO_USER yang bukan akun login biasa (root, akun sistem) dianggap root langsung: tidak ada user yang
# dibuat dan login root tidak diubah.
choose_user() {
  local problem entry
  USER_FROM_SUDO=0 ROOT_MODE=0
  if [[ -n "$OPT_USER" ]]; then
    if [[ "$OPT_USER" == "root" ]]; then
      die "--user root tidak dapat digunakan: setelah bootstrap root tidak dapat login melalui SSH; gunakan pengguna lain (misalnya --user budi)"
    fi
    USER_NAME="$OPT_USER"
    problem="$(user_account_problem "$USER_NAME")"
    [[ -z "$problem" ]] || die "$problem"
    return 0
  fi
  if [[ -n "${SUDO_USER:-}" && "$SUDO_USER" != "root" ]]; then
    entry="$(passwd_entry "$SUDO_USER")"
    if [[ -n "$entry" ]] && login_account "$entry"; then
      USER_NAME="$SUDO_USER"
      USER_FROM_SUDO=1
      return 0
    fi
  fi
  USER_NAME="root"
  ROOT_MODE=1
}

# Baris KEYWORD (huruf kecil, mis. permitrootlogin) di config sshd FILE, apa adanya (yang pertama, sebelum blok Match
# pertama); kosong kalau tidak ada.
sshd_line() {
  awk -v key="$2" '{ l = tolower($0) }
    l ~ /^[ \t]*match([ \t]|$)/ { exit }
    l ~ "^[ \t]*" key "([ \t=]|$)" { print; exit }' "$1"
}

# Nilai PermitRootLogin yang berlaku (huruf kecil): dari sshd -T; kalau sshd -T gagal (mis. /run/sshd belum ada, dan
# pemeriksaan awal tidak boleh mengubah apa pun), dari baris di $SSHD_CONF (ditulis bootstrap sebelumnya). Kosong
# kalau tidak diketahui.
root_login_state() {
  local value
  value="$(sshd -T 2> /dev/null | awk '$1 == "permitrootlogin" { print tolower($2); exit }')" || value=""
  if [[ -z "$value" && -f "$SSHD_CONF" ]]; then
    value="$(sshd_line "$SSHD_CONF" permitrootlogin | awk '{ sub(/^[ \t]*[A-Za-z]+[ \t]*=?[ \t]*/, ""); print tolower($1) }')"
  fi
  printf '%s' "$value"
}

# Jumlah key SSH root yang bisa dipakai login (root mode). 0 kalau login root lewat SSH sudah dimatikan
# (PermitRootLogin no): key root tidak bisa dipakai masuk.
root_key_count() {
  if [[ "$(root_login_state)" == "no" ]]; then
    echo 0
    return 0
  fi
  sp_usable_keys "$ROOT_KEYS" | sort -u | wc -l | tr -d ' '
}

# Login SSH dengan password dipilih sendiri: lewat --ssh-password atau diubah di menu. Root mode hanya mengubah
# PasswordAuthentication kalau dipilih sendiri (step_ssh): menulis "yes" bawaan bisa membuka login password root di
# server yang penyedianya hanya mengizinkan key.
ssh_password_chosen() { [[ -n "${OPT_SSH_PASSWORD:-}" || "$SSH_PASSWORD_MENU" == "1" ]]; }

# Pilihan SSH untuk pemeriksaan awal: "keep" kalau root mode tidak mengubah PasswordAuthentication.
preflight_ssh_password() {
  if [[ "$ROOT_MODE" == "1" ]] && ! ssh_password_chosen; then echo keep; else echo "$CH_SSH_PASSWORD"; fi
}

# 1 kalau /dev/tty bisa dibuka (password bisa dibuat walaupun stdin pipa), selain itu 0. SP_HAS_TTY (test): 1 atau 0.
detect_has_tty() {
  if [[ -n "${SP_HAS_TTY:-}" ]]; then
    if [[ "$SP_HAS_TTY" == "1" ]]; then echo 1; else echo 0; fi
    return 0
  fi
  if (: < /dev/tty) 2> /dev/null; then echo 1; else echo 0; fi
}

# Key akan disalin: sumber punya key, dan user belum ada atau belum punya key yang bisa dipakai login.
keys_to_copy() {
  local home
  local -a srcs
  read -r -a srcs <<< "$KEY_SOURCES"
  if [[ -z "$(sp_usable_keys "${srcs[@]}")" ]]; then return 1; fi
  home="$(user_home "$USER_NAME")"
  [[ -z "$home" || -z "$(sp_usable_keys "$home/.ssh/authorized_keys")" ]]
}

# Salin key dari KEY_SOURCES ke authorized_keys user yang sudah ada: tanpa duplikat (baris utuh), folder 700, file 600.
# Hanya kalau user belum punya key yang bisa dipakai login: key yang sudah diganti atau dicabut pemilik tidak
# ditambahkan lagi saat bootstrap dijalankan ulang.
copy_keys() {
  local user="$1" home group dest src line forced
  local -a srcs
  read -r -a srcs <<< "$KEY_SOURCES"
  home="$(user_home "$user")"
  group="$(id -gn "$user")"
  if [[ -z "$home" || ! -d "$home" ]]; then
    echo "! folder home $user tidak ada; kunci SSH tidak disalin"
    return 0
  fi
  dest="$home/.ssh/authorized_keys"
  if [[ -L "$home/.ssh" || -L "$dest" ]]; then
    echo "! $dest berupa symlink; kunci SSH tidak disalin"
    return 0
  fi
  if [[ -n "$(sp_usable_keys "$dest")" ]]; then return 0; fi
  install -d -m 700 -o "$user" -g "$group" "$home/.ssh"
  if [[ ! -f "$dest" ]]; then install -m 600 -o "$user" -g "$group" /dev/null "$dest"; fi
  if [[ -s "$dest" && -n "$(tail -c1 "$dest")" ]]; then printf '\n' >> "$dest"; fi
  for src in "${srcs[@]}"; do
    if [[ ! -f "$src" ]] || [[ "$src" -ef "$dest" ]]; then continue; fi
    forced="$(awk 'NF && $1 !~ /^#/ && $1 !~ /^(ssh-|ecdsa-|sk-)/ && /command=/' "$src" | wc -l)"
    if (( forced > 0 )); then
      echo "! $forced kunci dengan command= di $src tidak disalin (kunci itu hanya menjalankan perintah paksa, bukan untuk login)"
    fi
    while IFS= read -r line; do
      grep -qxF -- "$line" "$dest" || printf '%s\n' "$line" >> "$dest"
    done < <(sp_usable_keys "$src")
  done
  chown "$user:$group" "$dest"
  chmod 600 "$dest"
}

# ---------------------------------------------------------------- menu (hanya di terminal, tanpa --yes)

ask_runtime() {
  local lang label versions hint picked ver def result="" item
  local -a items=() vs=()
  for lang in node php python go; do
    versions="$(sp_runtime_versions "$lang")"
    hint="${versions// / · }"
    [[ -n "$hint" ]] || hint="tanpa runtime (program dibangun di GitHub)"
    printf -v label '%-8s' "$(lang_label "$lang")"
    if in_list "$lang" "$(runtime_langs "$CH_RUNTIME")"; then
      items+=("$lang|$label|$hint|on")
    else
      items+=("$lang|$label|$hint|off")
    fi
  done
  ui_multiselect picked "Bahasa untuk aplikasi" "${items[@]}"
  for lang in ${picked//,/ }; do
    read -r -a vs <<< "$(sp_runtime_versions "$lang")"
    if [[ ${#vs[@]} -eq 0 ]]; then
      result+="${result:+,}$lang"
      continue
    fi
    def="$(runtime_version "$lang" "$CH_RUNTIME")"
    [[ -n "$def" ]] || def="$(sp_runtime_default "$lang")"
    ver="${vs[0]}"
    if [[ ${#vs[@]} -gt 1 ]]; then
      items=()
      for item in "${vs[@]}"; do items+=("$item|$item||off"); done
      ui_select ver "Versi $(lang_label "$lang")" "$def" "${items[@]}"
    fi
    result+="${result:+,}$lang:$ver"
  done
  CH_RUNTIME="${result:-none}"
}

# "node:24,go" -> "node,go"
runtime_langs() {
  local item out=""
  for item in ${1//,/ }; do out+="${out:+,}${item%%:*}"; done
  echo "$out"
}

# runtime_version LANG LIST: versi LANG di LIST (kosong kalau tidak ada).
runtime_version() {
  local item
  for item in ${2//,/ }; do
    if [[ "$item" == "$1:"* ]]; then
      echo "${item#*:}"
      return 0
    fi
  done
  return 0
}

ask_swap() {
  local sug picked
  local -a items=()
  sug="$(sp_swap_suggestion "$SYS_RAM_MB")"
  items+=("none|Tanpa swap||off" "$sug|$(printf '%-10s' "$sug")|disarankan untuk RAM $(sp_ram_label "$SYS_RAM_MB")|off")
  if [[ "$sug" != "2G" ]]; then items+=("2G|2G||off"); fi
  if [[ "$CH_SWAP" != "none" && "$CH_SWAP" != "$sug" && "$CH_SWAP" != "2G" ]]; then
    items+=("$CH_SWAP|$(printf '%-10s' "$CH_SWAP")|pilihan sebelumnya|off")
  fi
  items+=("other|Ukuran lain…||off")
  ui_select picked "Swap" "$CH_SWAP" "${items[@]}"
  if [[ "$picked" == "other" ]]; then
    ui_input CH_SWAP "Ukuran swap" "$sug" '^([1-9][0-9]{0,4}M|[1-9][0-9]?G)$' "misalnya 512M atau 3G"
  else
    CH_SWAP="$picked"
  fi
}

ask_security() {
  local picked keys hint before
  local -a items=()
  if [[ -z "$OPT_SSH_PASSWORD" ]]; then
    keys="$(sp_count_keys "$USER_NAME")"
    hint="dianjurkan; $keys kunci SSH ditemukan"
    [[ "$keys" != "0" ]] || hint="memerlukan kunci SSH; belum ada kunci"
    items+=("ssh-key|Login SSH hanya dengan kunci|$hint|$(on_if "$CH_SSH_PASSWORD" no)")
  fi
  if [[ -z "$OPT_FIREWALL" ]]; then items+=("firewall|Firewall ufw|22, 80, 443|$(on_if "$CH_FIREWALL" yes)"); fi
  if [[ -z "$OPT_FAIL2BAN" ]]; then items+=("fail2ban|fail2ban|blokir IP setelah 5 gagal login|$(on_if "$CH_FAIL2BAN" yes)"); fi
  if [[ -z "$OPT_AUTO_UPDATES" ]]; then items+=("auto-updates|Update keamanan otomatis||$(on_if "$CH_AUTO_UPDATES" yes)"); fi
  if [[ ${#items[@]} -eq 0 ]]; then return 0; fi
  ui_multiselect picked "Pengamanan" "${items[@]}"
  if [[ -z "$OPT_SSH_PASSWORD" ]]; then
    before="$CH_SSH_PASSWORD"
    if in_list ssh-key "$picked"; then CH_SSH_PASSWORD=no; else CH_SSH_PASSWORD=yes; fi
    if [[ "$CH_SSH_PASSWORD" != "$before" ]]; then SSH_PASSWORD_MENU=1; fi
  fi
  if [[ -z "$OPT_FIREWALL" ]]; then
    if in_list firewall "$picked"; then CH_FIREWALL=yes; else CH_FIREWALL=no; fi
  fi
  if [[ -z "$OPT_FAIL2BAN" ]]; then
    if in_list fail2ban "$picked"; then CH_FAIL2BAN=yes; else CH_FAIL2BAN=no; fi
  fi
  if [[ -z "$OPT_AUTO_UPDATES" ]]; then
    if in_list auto-updates "$picked"; then CH_AUTO_UPDATES=yes; else CH_AUTO_UPDATES=no; fi
  fi
}

ask_choices() {
  if [[ -z "$OPT_RUNTIME" ]]; then ask_runtime; fi
  # Server yang sudah punya swap tidak diubah, jadi ukurannya tidak ditanyakan.
  if [[ -z "$OPT_SWAP" && -z "$SWAP_ACTIVE" ]]; then ask_swap; fi
  ask_security
  if [[ -z "$OPT_TIMEZONE" ]]; then
    printf '\n'
    ui_input CH_TIMEZONE "Zona waktu" "$CH_TIMEZONE" '^(keep|[A-Za-z_]+(/[A-Za-z0-9_+-]+)*)$' "misalnya Asia/Jakarta, atau keep"
  fi
}

show_summary() {
  local swap ssh tz security=""
  if [[ "$CH_SWAP" == "none" ]]; then
    swap="tanpa swap"
  elif [[ -n "$SWAP_ACTIVE" ]]; then
    swap="$CH_SWAP (dilewati: server sudah memiliki swap)"
  else
    swap="$CH_SWAP"
  fi
  if [[ "$CH_SSH_PASSWORD" == "no" ]]; then ssh="kunci SSH saja"; else ssh="kata sandi atau kunci SSH"; fi
  if [[ "$ROOT_MODE" == "1" ]]; then
    ssh+=" · login root tidak diubah"
  else
    ssh+=" · root tidak dapat login"
    if keys_to_copy; then ssh+=" · kunci disalin ke $USER_NAME"; fi
  fi
  if [[ "$CH_FIREWALL" == "yes" ]]; then security+="${security:+ · }ufw"; fi
  if [[ "$CH_FAIL2BAN" == "yes" ]]; then security+="${security:+ · }fail2ban"; fi
  if [[ "$CH_AUTO_UPDATES" == "yes" ]]; then security+="${security:+ · }update otomatis"; fi
  tz="$CH_TIMEZONE"
  [[ "$tz" != "keep" ]] || tz="tidak diubah"

  ui_rule "Ringkasan"
  ui_kv "Bahasa" "$(sp_runtime_summary "$CH_RUNTIME")"
  ui_kv "Swap" "$swap"
  ui_kv "SSH" "$ssh"
  ui_kv "Keamanan" "${security:-tidak ada}"
  ui_kv "Zona waktu" "$tz"
  ui_kv "Platform" "Caddy · Node $NODE_PLATFORM (untuk perintah shiplite)"
}

# ---------------------------------------------------------------- langkah (dijalankan ui_step di proses latar)
# Fungsi langkah hanya membaca variabel global; yang diubah di dalamnya tidak kembali ke skrip ini.

step_update() {
  apt-get -o DPkg::Lock::Timeout=600 update -q
  apt-get -o DPkg::Lock::Timeout=600 -y -q -o Dpkg::Options::=--force-confold full-upgrade
  apt-get -o DPkg::Lock::Timeout=600 -y -q install curl ca-certificates gnupg
}

step_timezone() {
  timedatectl set-timezone "$CH_TIMEZONE"
}

step_user() {
  if ! id "$USER_NAME" > /dev/null 2>&1; then
    # Password diminta sesudah langkah ini, langsung di terminal (set_password), bukan lewat adduser.
    adduser --disabled-password --gecos "" "$USER_NAME"
  fi
  usermod -aG sudo "$USER_NAME"
  # User yang sudah ada mendapat key sebelum pemeriksaan awal; di sini untuk user yang baru dibuat.
  if [[ "$USER_EXISTED" == "0" ]]; then copy_keys "$USER_NAME"; fi
}

# sshd -t dan sshd -T gagal kalau folder ini tidak ada. Di Ubuntu 24.04 (ssh.socket) folder itu milik ssh.service dan
# hilang saat service berhenti, mis. setelah update openssh di step_update.
ensure_sshd_run_dir() {
  if [[ ! -d "$SSHD_RUN_DIR" ]]; then install -d -m 755 "$SSHD_RUN_DIR"; fi
}

step_ssh() {
  local keys root_line="PermitRootLogin no" password_line="PasswordAuthentication $CH_SSH_PASSWORD" key_only=0
  if [[ "$CH_SSH_PASSWORD" == "no" ]]; then key_only=1; fi
  rm -f "$SSHD_CONF.prev" "$SSHD_CONF.new"
  # Root mode: login root tidak diubah. Baris PermitRootLogin yang sudah ada di file ini (mis. dari bootstrap dengan
  # user harian) disalin apa adanya, jadi login root yang sudah dimatikan tetap mati; tanpa baris itu tidak ditulis.
  # PasswordAuthentication sama, kecuali dipilih sendiri (ssh_password_chosen).
  if [[ "$ROOT_MODE" == "1" ]]; then
    root_line=""
    if [[ -f "$SSHD_CONF" ]]; then root_line="$(sshd_line "$SSHD_CONF" permitrootlogin)"; fi
    if ! ssh_password_chosen; then
      password_line="" key_only=0
      if [[ -f "$SSHD_CONF" ]]; then password_line="$(sshd_line "$SSHD_CONF" passwordauthentication)"; fi
    fi
  fi
  if [[ "$key_only" == "1" ]]; then
    if [[ "$ROOT_MODE" == "1" ]]; then keys="$ROOT_KEYS"; else keys="$(user_home "$USER_NAME")/.ssh/authorized_keys"; fi
    if [[ -z "$(sp_usable_keys "$keys")" ]]; then
      echo "PasswordAuthentication no memerlukan kunci SSH di $keys, tetapi tidak ada; SSH tidak diubah agar Anda tidak terkunci"
      return 1
    fi
  fi
  if [[ -f "$SSHD_CONF" ]]; then cp -p "$SSHD_CONF" "$SSHD_CONF.prev"; fi
  # File sementara tanpa akhiran .conf (tidak ikut dibaca sshd) lalu diganti sekaligus.
  {
    echo "# Shiplite (bootstrap.sh). Nama 00- supaya dibaca sebelum file bawaan (50-cloud-init.conf)."
    if [[ -n "$root_line" ]]; then printf '%s\n' "$root_line"; fi
    if [[ -n "$password_line" ]]; then printf '%s\n' "$password_line"; fi
    printf '%s\n' "KbdInteractiveAuthentication no" "MaxAuthTries 3" "LoginGraceTime 30"
  } > "$SSHD_CONF.new"
  chmod 644 "$SSHD_CONF.new"
  mv -f "$SSHD_CONF.new" "$SSHD_CONF"
  ensure_sshd_run_dir
  if ! sshd -t; then
    if [[ -f "$SSHD_CONF.prev" ]]; then mv -f "$SSHD_CONF.prev" "$SSHD_CONF"; else rm -f "$SSHD_CONF"; fi
    echo "config sshd tidak valid; $SSHD_CONF dikembalikan seperti semula dan ssh tidak di-restart"
    return 1
  fi
  rm -f "$SSHD_CONF.prev"
  systemctl restart ssh
}

step_fail2ban() {
  dpkg -s fail2ban > /dev/null 2>&1 || apt-get -o DPkg::Lock::Timeout=600 -y -q install fail2ban
  cat > /etc/fail2ban/jail.local << 'EOF'
[sshd]
enabled  = true
backend  = systemd
maxretry = 5
findtime = 10m
bantime  = 1h
EOF
  systemctl enable --quiet fail2ban
  systemctl restart fail2ban
}

# Port tempat SSH benar-benar menerima login: Port dari sshd -T, port lokal sesi ini (SSH_CONNECTION), listener sshd
# menurut ss, dan ListenStream ssh.socket (Ubuntu 24.04: override di ssh.socket tidak terlihat oleh sshd -T).
ssh_ports() {
  {
    sshd -T 2> /dev/null | awk '$1 == "port" { print $2 }' || true
    if [[ -n "${SSH_CONNECTION:-}" ]]; then awk '{ print $4 }' <<< "$SSH_CONNECTION"; fi
    ss -H -ltnp 2> /dev/null | awk '/\("sshd",/ { n = split($4, a, ":"); print a[n] }' || true
    systemctl show -p Listen --value ssh.socket 2> /dev/null | awk '{ n = split($1, a, ":"); print a[n] }' || true
  } | { grep -xE '[0-9]{1,5}' || true; } | sort -un
}

step_firewall() {
  local port
  dpkg -s ufw > /dev/null 2>&1 || apt-get -o DPkg::Lock::Timeout=600 -y -q install ufw
  ufw allow OpenSSH > /dev/null
  ensure_sshd_run_dir
  # Semua port SSH dibuka sebelum ufw diaktifkan, supaya sesi dan login SSH berikutnya tidak terkunci.
  for port in $(ssh_ports); do
    if [[ "$port" != "22" ]]; then ufw allow "$port/tcp" > /dev/null; fi
  done
  ufw allow 80/tcp > /dev/null
  ufw allow 443/tcp > /dev/null
  ufw --force enable
}

step_auto_updates() {
  dpkg -s unattended-upgrades > /dev/null 2>&1 || apt-get -o DPkg::Lock::Timeout=600 -y -q install unattended-upgrades
  cat > /etc/apt/apt.conf.d/20auto-upgrades << 'EOF'
APT::Periodic::Update-Package-Lists "1";
APT::Periodic::Unattended-Upgrade "1";
EOF
}

# Hanya dijalankan kalau server belum memiliki swap; swappiness hanya untuk swap yang dibuat di sini.
step_swap() {
  fallocate -l "$CH_SWAP" /swapfile
  chmod 600 /swapfile
  mkswap /swapfile > /dev/null
  swapon /swapfile
  grep -q '^/swapfile ' /etc/fstab || echo '/swapfile none swap sw 0 0' >> /etc/fstab
  echo 'vm.swappiness=10' > /etc/sysctl.d/99-swap.conf
  sysctl -q --system
}

step_journald() {
  mkdir -p /etc/systemd/journald.conf.d
  printf '[Journal]\nSystemMaxUse=200M\n' > /etc/systemd/journald.conf.d/00-size.conf
  systemctl restart systemd-journald
}

add_step() {
  STEP_LABELS+=("$1")
  STEP_FUNCS+=("$2")
}

plan_steps() {
  local root="tanpa login root"
  STEP_LABELS=() STEP_FUNCS=()
  if [[ "$ROOT_MODE" == "1" ]]; then root="login root tidak diubah"; fi
  add_step "Update sistem" step_update
  if [[ "$CH_TIMEZONE" != "keep" ]]; then add_step "Zona waktu $CH_TIMEZONE" step_timezone; fi
  if [[ "$ROOT_MODE" != "1" ]]; then add_step "Pengguna $USER_NAME (sudo, kunci SSH)" step_user; fi
  if [[ "$CH_SSH_PASSWORD" == "no" ]]; then
    add_step "SSH: kunci saja, $root" step_ssh
  else
    add_step "SSH: kata sandi atau kunci, $root" step_ssh
  fi
  if [[ "$CH_FAIL2BAN" == "yes" ]]; then add_step "fail2ban (5 gagal = blokir 1 jam)" step_fail2ban; fi
  if [[ "$CH_FIREWALL" == "yes" ]]; then add_step "Firewall ufw (SSH, 80, 443)" step_firewall; fi
  if [[ "$CH_AUTO_UPDATES" == "yes" ]]; then add_step "Update keamanan otomatis" step_auto_updates; fi
  if [[ "$CH_SWAP" != "none" && -z "$SWAP_ACTIVE" ]]; then add_step "Swap $CH_SWAP" step_swap; fi
  add_step "Batas log journald (200 MB)" step_journald
}

# Password user (untuk sudo, dan login SSH kalau dipilih) langsung di terminal: tidak lewat ui_step, tidak masuk log.
# Dibaca dari /dev/tty, jadi tetap bisa walaupun skrip datang dari pipa (curl … | sudo bash). User dari sudo tidak
# ditanya (sudah terbukti bisa sudo; pemeriksaan awal memastikan punya password atau key); root mode tanpa user.
set_password() {
  local why="sudo"
  if [[ "$USER_FROM_SUDO" == "1" || "$ROOT_MODE" == "1" ]]; then return 0; fi
  if [[ "$(sp_passwd_status "$USER_NAME")" == "P" ]]; then return 0; fi
  if [[ "$CH_SSH_PASSWORD" == "yes" ]]; then why="sudo dan login SSH"; fi
  printf '\nPengguna %s belum memiliki kata sandi (untuk %s):\n' "$USER_NAME" "$why"
  passwd "$USER_NAME" < /dev/tty || die "kata sandi $USER_NAME belum dibuat"
}

# Shiplite: install.sh dengan runtime pilihan (tampilannya sendiri, bukan lewat ui_step).
step_install() {
  bash "$HERE/install.sh" --runtime "$CH_RUNTIME"
}

# Panel: server baru = pintu tunnel, atau pintu IP kalau tunnel tidak bisa dipakai (SHIPLITE_PANEL_TUNNEL dan
# SHIPLITE_PANEL_IP_TLS diteruskan lewat environment). Satu perintah saja, tidak bergantung pada set -e, jadi
# ui_step-nya boleh dicek di if (gagal = peringatan, bukan berhenti).
step_panel() {
  "$SHIPLITE_CMD" panel-deploy
}

# ---------------------------------------------------------------- file status (melanjutkan setelah terputus)

# Baris pertama file status: versi paket yang mencatatnya. Catatan dari versi lain tidak dipakai, supaya langkah yang
# dicatat versi lama (mis. install.sh lama) tidak membuat versi baru melewatinya.
state_header() { printf 'version=%s' "$SP_VERSION"; }

# File status dicatat oleh versi paket ini.
state_current() { [[ "$(head -n 1 -- "$STATE_FILE" 2> /dev/null)" == "$(state_header)" ]]; }

# Langkah FUNC sudah tercatat selesai (oleh versi paket ini).
step_done() { [[ -f "$STATE_FILE" ]] && state_current && grep -qxF -- "$1" "$STATE_FILE"; }

# Catat langkah FUNC selesai: satu nama fungsi per baris, sesudah baris versi. Hanya dipanggil setelah langkahnya
# selesai seluruhnya.
mark_done() {
  local dir
  dir="$(dirname "$STATE_FILE")"
  if [[ ! -d "$dir" ]]; then install -d -m 700 "$dir"; fi
  (
    umask 077
    if [[ ! -s "$STATE_FILE" ]]; then printf '%s\n' "$(state_header)" >> "$STATE_FILE"; fi
    printf '%s\n' "$1" >> "$STATE_FILE"
  )
}

# File status dari versi paket lain (atau tanpa baris versi): dibuang, semua langkah dijalankan dari awal.
drop_stale_state() {
  if [[ -f "$STATE_FILE" ]] && ! state_current; then
    printf '! Catatan langkah bootstrap dari versi lain dibuang; semua langkah dijalankan dari awal.\n'
    rm -f -- "$STATE_FILE"
  fi
}

# Langkah yang dilewati karena sudah tercatat.
show_done() {
  if [[ "$UI_FANCY" == "1" ]]; then
    printf '  %s✓ %s (sudah)%s\n' "$UI_DIM" "$1" "$UI_RESET"
  else
    printf '==> %s (sudah)\n' "$1"
  fi
}

# Baris rencana dry-run: LABEL, ditandai "(sudah)" kalau FUNC sudah tercatat.
plan_line() {
  if step_done "$2"; then printf '%s (sudah)\n' "$1"; else printf '%s\n' "$1"; fi
}

# Baris tidak kosong terakhir dari TEKS, tanpa awalan "✗ " (pesan gagal perintah shiplite).
last_line() {
  local line
  line="$(printf '%s\n' "$1" | sed '/^[[:space:]]*$/d' | tail -n 1)"
  printf '%s' "${line#✗ }"
}

# Saat keluar: kursor kembali, log dry-run dihapus, dan kalau langkah sudah mulai tapi belum selesai (gagal, Ctrl-C,
# TERM, SSH putus): cara melanjutkan. Menggantikan trap EXIT dari ui_init.
on_exit() {
  local rc=$?
  ui__restore
  if [[ -n "${DRY_TMP:-}" ]]; then rm -rf -- "$DRY_TMP"; fi
  if [[ "$rc" != "0" && "$STEPS_RUNNING" == "1" ]]; then
    printf '\n%sTerputus. Jalankan lagi perintah yang sama untuk melanjutkan.%s\n' "$UI_RED" "$UI_RESET" >&2
  fi
}

# ---------------------------------------------------------------- langkah dan penutup

# Penutup: kode setup panel (kalau panel terpasang) sebagai langkah 1, uji SSH dari terminal lain (kalau ada user
# harian) atau saran membuat user harian (root mode), reboot, daftarkan app.
finish() {
  local panel_ok="$1" out="" rc=0 line first=1 n=1 reboot
  local -a next=()
  if [[ "$panel_ok" == "1" ]]; then
    # Bisa menunggu tunnel atau sertifikat IP (paling lama 90 detik): dikatakan, supaya layar yang diam tidak
    # di-Ctrl-C. Kode setup tidak ditulis ke log.
    if [[ "$UI_FANCY" == "1" ]]; then
      printf '\n  %s›%s Kode setup panel\n' "$UI_CYAN" "$UI_RESET"
      printf '    %smenunggu alamat panel (maks 90 detik)…%s\n' "$UI_DIM" "$UI_RESET"
    else
      printf '\n==> Kode setup panel\n'
      printf 'menunggu alamat panel (maks 90 detik)…\n'
    fi
    out="$("$SHIPLITE_CMD" panel-setup-code < /dev/null 2>&1)" || rc=$?
    if [[ "$rc" == "0" && -n "$out" ]]; then
      while IFS= read -r line; do
        if [[ "$first" == "1" ]]; then next+=("$n. $line"); else next+=("   $line"); fi
        first=0
      done <<< "$out"
    else
      line="$(last_line "$out")"
      next+=("$n. ! Kode setup panel belum dapat dibuat${line:+: $line}. Ulangi: sudo shiplite panel-setup-code")
    fi
    n=$(( n + 1 ))
  fi
  if [[ "$ROOT_MODE" == "1" ]]; then
    next+=("$n. Saran: buat pengguna untuk login harian dan nonaktifkan login root: curl -fsSL https://github.com/dodi345/shiplite/releases/latest/download/shiplite-install.sh | sudo bash -s -- bootstrap --user <nama>")
  else
    next+=("$n. Dari terminal LAIN di komputer Anda, uji: ssh $USER_NAME@<ip-server>  lalu  sudo -v")
    next+=("   (root sudah tidak dapat login melalui SSH; jangan tutup sesi ini sebelum pengujian berhasil)")
  fi
  n=$(( n + 1 ))
  reboot="Server tidak perlu dimulai ulang."
  if [[ -f /var/run/reboot-required ]]; then reboot="Server perlu dimulai ulang: sudo reboot"; fi
  next+=("$n. $reboot")
  n=$(( n + 1 ))
  next+=("$n. Daftarkan aplikasi: sudo shiplite register <nama-aplikasi>")
  ui_done "$START" "${next[@]}"
}

# Langkah sistem (STEP_FUNCS), simpan pilihan, install.sh, panel, lalu penutup. Langkah yang tercatat di STATE_FILE
# dilewati; langkah dicatat setelah selesai seluruhnya; file status dihapus setelah semuanya selesai.
run_steps() {
  local i rc line offset panel_ok=0
  STEPS_RUNNING=1
  trap on_exit EXIT
  printf '\n'
  drop_stale_state
  for i in "${!STEP_FUNCS[@]}"; do
    if step_done "${STEP_FUNCS[i]}"; then
      show_done "${STEP_LABELS[i]}"
      continue
    fi
    # ui_step tidak boleh dipanggil di dalam if/||/&& (set -e di fungsi langkah jadi tidak berlaku).
    ui_step "${STEP_LABELS[i]}" -- "${STEP_FUNCS[i]}"
    # Langkah user baru selesai setelah password dibuat: kalau dicatat lebih dulu, saat dilanjutkan password tidak
    # ditanya lagi dan login root tetap dimatikan untuk user tanpa password.
    if [[ "${STEP_FUNCS[i]}" == "step_user" ]]; then set_password; fi
    mark_done "${STEP_FUNCS[i]}"
  done

  if [[ ! -d "$(dirname "$BOOTSTRAP_CONF")" ]]; then install -d -m 700 "$(dirname "$BOOTSTRAP_CONF")"; fi
  sp_save_choices "$BOOTSTRAP_CONF"
  if step_done step_install; then
    show_done "Pasang Shiplite"
  else
    step_install
    mark_done step_install
  fi

  if step_done step_panel; then
    show_done "Panel"
    panel_ok=1
  else
    offset="$(stat -c %s "$UI_LOG")"
    if ui_step "Panel" -- step_panel; then
      mark_done step_panel
      panel_ok=1
    else
      rc=$?
      # Keluaran langkah ini di log, sesudah judul "### Panel" (dua baris) yang ditulis ui_step.
      line="$(last_line "$(tail -c "+$(( offset + 1 ))" "$UI_LOG" | tail -n +3)")"
      printf '%s! Panel gagal dipasang: %s. Ulangi: sudo shiplite panel-deploy%s\n' "$UI_YELLOW" "${line:-kode $rc}" "$UI_RESET"
    fi
  fi

  finish "$panel_ok"
  rm -f -- "$STATE_FILE"
  STEPS_RUNNING=0
}

# ---------------------------------------------------------------- utama

main() {
  local title problems line key_count root_login i

  # 1. Tampilan. Dry-run tanpa SP_LOG: log di folder sementara (tidak butuh root), dihapus saat keluar (on_exit).
  if [[ "$DRY_RUN" == "1" && -z "${SP_LOG:-}" ]]; then
    DRY_TMP="$(mktemp -d)"
    SP_LOG="$DRY_TMP/setup.log"
  fi
  ui_init
  trap on_exit EXIT

  # 2–3. Opsi, sistem, user harian. Sistem yang tidak didukung berhenti di sini, sebelum apa pun.
  sp_parse_args "$@"
  sp_detect_system
  title="Setup server baru"
  if [[ -e "$SETUP_JSON" ]]; then title="Update platform"; fi
  ui_header "$title" "${SYS_OS_PRETTY:-?} · $SYS_CPUS CPU · $(sp_ram_label "$SYS_RAM_MB") RAM"
  sp_check_supported || exit 1
  choose_user

  # 4. Root.
  if [[ "$DRY_RUN" != "1" && $EUID -ne 0 ]]; then die "jalankan sebagai root"; fi

  # 5–7. Pilihan, menu, ringkasan. Menu dan "Lanjut?" hanya kalau stdin terminal (bukan dari pipa curl … | bash).
  sp_load_defaults
  SWAP_ACTIVE="$(swapon --show --noheadings 2> /dev/null || true)"
  IS_TTY=0
  if [[ -t 0 ]]; then IS_TTY=1; fi
  HAS_TTY="$(detect_has_tty)"
  if [[ "$IS_TTY" == "1" && "$UI_FANCY" == "1" && -z "$OPT_YES" ]]; then ask_choices; fi
  show_summary
  if [[ "$IS_TTY" == "1" && -z "$OPT_YES" ]]; then
    printf '\n'
    ui_confirm "Lanjut?" || die "dibatalkan; tidak ada yang diubah"
  fi

  # 8. Pemeriksaan awal: berhenti sebelum mengubah apa pun kalau bisa macet atau mengunci. Jumlah key = key user
  # ditambah sumber yang akan disalin ke user (sama dengan sesudah langkah 9); root mode: key root saja (0 kalau login
  # root lewat SSH sudah dimatikan).
  root_login=""
  if [[ "$ROOT_MODE" == "1" ]]; then
    key_count="$(root_key_count)"
    root_login="$(root_login_state)"
  else
    key_count="$(sp_count_keys "$USER_NAME")"
  fi
  if ! problems="$(sp_preflight "$USER_NAME" "$HAS_TTY" "$(sp_passwd_status "$USER_NAME")" "$key_count" "$(preflight_ssh_password)" "$USER_FROM_SUDO" "$ROOT_MODE" "$root_login")"; then
    while IFS= read -r line; do
      if [[ -n "$line" ]]; then printf '%s✗ %s%s\n' "$UI_RED" "$line" "$UI_RESET" >&2; fi
    done <<< "$problems"
    exit 1
  fi

  plan_steps
  if [[ "$DRY_RUN" == "1" ]]; then
    ui_rule "Langkah"
    for i in "${!STEP_FUNCS[@]}"; do plan_line "${STEP_LABELS[i]}" "${STEP_FUNCS[i]}"; done
    plan_line "install.sh --runtime $CH_RUNTIME" step_install
    plan_line "shiplite panel-deploy" step_panel
    printf 'shiplite panel-setup-code\n'
    exit 0
  fi

  # 9. Key SSH untuk user yang sudah ada: perubahan pertama, sesudah pemeriksaan awal. User baru: di step_user.
  if [[ "$ROOT_MODE" != "1" ]] && id "$USER_NAME" > /dev/null 2>&1; then USER_EXISTED=1; fi
  if [[ "$USER_EXISTED" == "1" ]]; then copy_keys "$USER_NAME"; fi

  # 10–13. Langkah, Shiplite, panel, penutup.
  START="$(date +%s)"
  run_steps
}

# Di-source (test fungsi langkah dengan perintah palsu): hanya definisi, main tidak jalan.
if [[ "${BASH_SOURCE[0]}" == "$0" ]]; then main "$@"; fi

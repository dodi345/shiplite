# shellcheck shell=bash
# shellcheck disable=SC2034  # dipakai oleh skrip yang men-source file ini
# Lokasi Shiplite di server untuk skrip setup: satu-satunya sumber di bash (padanannya di JS: platformPaths()
# di lib/system.js; keduanya dicocokkan oleh test/setup.test.js). Di-source oleh lib/choices.sh, bootstrap.sh, dan
# install.sh; aman di-source berkali-kali. Nilainya tetap, tidak dibaca dari environment.

SL_ETC="/etc/shiplite"
SL_LIB="/usr/local/lib/shiplite"
SL_VAR_LIB="/var/lib/shiplite"
SL_BACKUP_TMP="/var/tmp/shiplite-backup"
SL_LOG_DIR="/var/log/shiplite"
SL_BIN="/usr/local/bin"
SL_SUDOERS="/etc/sudoers.d/shiplite"

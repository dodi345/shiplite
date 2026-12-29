#!/usr/bin/env bash
# Installer Shiplite: unduh paket rilis dari GitHub, cocokkan checksum-nya dengan SHA256SUMS dari rilis yang sama,
# buka ke /var/lib/shiplite/src/<versi>/, lalu jalankan skrip setup dari paket itu. Server tidak butuh git dan tidak
# pernah build. Wajib root.
#
#   Pasang atau perbarui:  curl -fsSL https://github.com/dodi345/shiplite/releases/latest/download/shiplite-install.sh | sudo bash
#   Dengan opsi:           curl -fsSL …/shiplite-install.sh | sudo bash -s -- bootstrap --user budi --runtime node:24,php:8.6
#
# Tanpa perintah: bootstrap di server baru (atau bootstrap yang terputus, ada /var/lib/shiplite/bootstrap.state), dan
# install (update) kalau Shiplite sudah terpasang (/usr/local/lib/shiplite/VERSION ada). Seluruh isi skrip ada di
# dalam fungsi yang baru dipanggil di baris terakhir, jadi unduhan yang terputus tidak menjalankan apa pun.
#
# Hanya memakai bash, curl, tar, gzip, sha256sum, mktemp, dan coreutils.
# Seam test (tidak pernah diisi di server):
#   SL_INSTALL_ROOT=<folder>  awalan semua path yang dibaca dan ditulis installer; tanpa cek root, karena installer hanya
#                             menulis di bawah awalan itu dan di TMPDIR (skrip setup yang dijalankan mengecek root sendiri).
#   SL_INSTALL_DRY_RUN=1      tanpa unduhan dan tanpa cek root; skrip setup tidak dijalankan, perintahnya dicetak;
#                             dengan --file checksum tetap dicek dan paket tetap dibuka.

main() {
  set -euo pipefail

  USAGE="Pemakaian: curl -fsSL https://github.com/dodi345/shiplite/releases/latest/download/shiplite-install.sh | sudo bash [-s -- ...]
     atau: sudo bash shiplite-install.sh [--version vX.Y.Z | --file <shiplite.tar.gz>] [bootstrap|install] [opsi...]

  (tanpa perintah)   server baru: bootstrap; Shiplite sudah terpasang: install (update)
  bootstrap          setup awal server baru (user, SSH, firewall, swap, ...), lalu pasang Shiplite dan panel
  install            pasang atau perbarui Shiplite saja (opsi: --runtime <daftar>)

  --version vX.Y.Z   rilis tertentu (default: rilis terbaru)
  --file <path>      paket yang sudah diunduh; SHA256SUMS dari rilis yang sama harus ada di folder yang sama

Opsi lain diteruskan apa adanya ke skrip setup, mis.:
  curl -fsSL https://github.com/dodi345/shiplite/releases/latest/download/shiplite-install.sh | sudo bash -s -- bootstrap --user budi --runtime node:24"

  RELEASES="https://github.com/dodi345/shiplite/releases"
  PACKAGE="shiplite.tar.gz"
  SUMS="SHA256SUMS"
  VERSION_RE='^[0-9]+\.[0-9]+\.[0-9]+(-rc\.[0-9]+)?$'
  ROOT="${SL_INSTALL_ROOT:-}"
  DRY_RUN="${SL_INSTALL_DRY_RUN:-0}"
  STATE_DIR="$ROOT/var/lib/shiplite" # = SL_VAR_LIB di engine/setup/lib/paths.sh
  SRC_DIR="$STATE_DIR/src"
  BOOTSTRAP_STATE="$STATE_DIR/bootstrap.state" # = STATE_FILE di engine/setup/bootstrap.sh
  INSTALLED_VERSION="$ROOT/usr/local/lib/shiplite/VERSION" # SL_LIB, disalin install.sh

  WORK=""  # folder unduhan sementara
  STAGE="" # folder sementara di samping tujuan (src/.tmp-*): paket dibuka di sini dulu

  die() {
    printf '✗ %s\n' "$*" >&2
    exit 1
  }

  usage_error() {
    printf '✗ %s\n\n%s\n' "$1" "$USAGE" >&2
    exit 2
  }

  # Dipanggil saat keluar (juga saat gagal): tidak ada folder sementara atau folder versi setengah jadi yang tertinggal.
  cleanup() {
    if [[ -n "$STAGE" ]]; then rm -rf -- "$STAGE"; fi
    if [[ -n "$WORK" ]]; then rm -rf -- "$WORK"; fi
    STAGE="" WORK=""
  }
  trap cleanup EXIT
  trap 'exit 130' INT
  trap 'exit 143' TERM

  # Dry-run: cetak perintah setup yang akan dijalankan; argumen yang diteruskan dikutip hanya kalau perlu.
  print_command() {
    local line="bash $1" arg
    shift
    for arg in "$@"; do
      if [[ ! "$arg" =~ ^[A-Za-z0-9_./:,=@%+-]+$ ]]; then arg="'${arg//\'/\'\\\'\'}'"; fi
      line+=" $arg"
    done
    printf '%s\n' "$line"
  }

  download() {
    local url="$1" out="$2"
    printf 'Unduh %s\n' "$url"
    if [[ "$DRY_RUN" == "1" ]]; then return 0; fi
    curl -fsSL --proto '=https' --tlsv1.2 --retry 3 -o "$out" "$url" \
      || die "unduhan gagal: $url (periksa koneksi internet dan nomor versinya)"
  }

  # Checksum paket harus tercatat di SHA256SUMS dan cocok. SHA256SUMS tanpa baris untuk shiplite.tar.gz = gagal (bukan
  # dilewati seperti sha256sum -c --ignore-missing).
  verify_checksum() {
    local pkg="$1" sums="$2" hash name extra expected="" actual
    while read -r hash name extra || [[ -n "$hash" ]]; do
      if [[ -n "$extra" || ( "$name" != "$PACKAGE" && "$name" != "*$PACKAGE" ) ]]; then continue; fi
      if [[ -n "$expected" ]]; then die "$SUMS berisi lebih dari satu checksum untuk $PACKAGE; paket tidak dipasang"; fi
      if [[ ! "$hash" =~ ^[0-9a-fA-F]{64}$ ]]; then die "$SUMS: checksum $PACKAGE tidak valid; paket tidak dipasang"; fi
      expected="${hash,,}"
    done < "$sums"
    if [[ -z "$expected" ]]; then die "$SUMS tidak berisi checksum untuk $PACKAGE; paket tidak dipasang"; fi
    actual="$(sha256sum < "$pkg")" || die "sha256sum gagal membaca $pkg"
    actual="${actual%% *}"
    if [[ "$actual" != "$expected" ]]; then
      die "checksum $PACKAGE tidak cocok dengan $SUMS (unduhan rusak atau berubah); paket tidak dipasang"
    fi
    printf '✓ checksum cocok\n'
  }

  # Semua isi paket harus di bawah satu folder atas shiplite/, tanpa path mutlak dan tanpa "..".
  check_members() {
    local pkg="$1" listing name
    listing="$(tar -tzf "$pkg")" || die "paket tidak valid: $PACKAGE tidak dapat dibaca sebagai tar.gz"
    if [[ -z "$listing" ]]; then die "paket tidak valid: $PACKAGE kosong"; fi
    while IFS= read -r name; do
      case "$name" in
        shiplite | shiplite/*) ;;
        *) die "paket tidak valid: $name di luar folder shiplite/" ;;
      esac
      case "/$name/" in
        */../*) die "paket tidak valid: $name memuat .." ;;
      esac
    done <<< "$listing"
  }

  # Buka paket ke folder sementara di samping tujuan, baca VERSION, lalu ganti src/<VERSION> dengan isi baru (rename).
  # Gagal di tengah jalan: folder sementara dihapus (cleanup) dan src/<VERSION> yang lama tetap. Hasil: DEST.
  extract() {
    local pkg="$1" version="" top
    check_members "$pkg"
    if [[ ! -d "$STATE_DIR" ]]; then
      mkdir -p -- "$(dirname -- "$STATE_DIR")"
      mkdir -m 700 -- "$STATE_DIR"
    fi
    mkdir -p -- "$SRC_DIR"
    STAGE="$(mktemp -d "$SRC_DIR/.tmp-XXXXXX")"
    tar -xzf "$pkg" -C "$STAGE" --no-same-owner || die "paket tidak valid: $PACKAGE gagal dibuka"
    top="$STAGE/shiplite"
    if [[ ! -d "$top" || -L "$top" ]]; then die "paket tidak valid: folder shiplite/ tidak ada"; fi
    if [[ ! -f "$top/VERSION" || -L "$top/VERSION" ]]; then die "paket tidak valid: shiplite/VERSION tidak ada"; fi
    IFS= read -r version < "$top/VERSION" || true
    if [[ ! "$version" =~ $VERSION_RE ]]; then die "paket tidak valid: isi shiplite/VERSION bukan nomor versi (misalnya 0.1.0)"; fi
    if [[ -n "$TAG" && "$version" != "${TAG#v}" ]]; then die "paket berisi Shiplite $version, bukan ${TAG#v}"; fi
    if [[ ! -f "$top/engine/setup/$COMMAND.sh" ]]; then die "paket tidak valid: engine/setup/$COMMAND.sh tidak ada"; fi

    DEST="$SRC_DIR/$version"
    if [[ -e "$DEST" || -L "$DEST" ]]; then mv -- "$DEST" "$STAGE/lama"; fi
    if ! mv -- "$top" "$DEST"; then
      if [[ -e "$STAGE/lama" ]]; then mv -- "$STAGE/lama" "$DEST" || true; fi
      die "paket gagal dipindah ke $DEST"
    fi
    rm -rf -- "$STAGE"
    STAGE=""
    printf '✓ Shiplite %s dibuka ke %s\n' "$version" "$DEST"
  }

  # -------------------------------------------------------------- utama

  # Opsi installer sendiri dulu. Kata pertama selain itu: bootstrap/install = perintah; kata lain yang tidak diawali
  # "-" ditolak; opsi lain = perintah default, dan semua sisa argumen diteruskan ke skrip setup (yang memvalidasinya).
  TAG=""
  FILE=""
  COMMAND=""
  while [[ $# -gt 0 ]]; do
    case "$1" in
      --version)
        if [[ $# -lt 2 ]]; then usage_error "--version memerlukan nomor versi, misalnya --version v0.1.0"; fi
        TAG="$2"
        shift 2 ;;
      --file)
        if [[ $# -lt 2 ]]; then usage_error "--file memerlukan path paket, misalnya --file ./shiplite.tar.gz"; fi
        FILE="$2"
        shift 2 ;;
      -h | --help)
        printf '%s\n' "$USAGE"
        exit 0 ;;
      bootstrap | install)
        COMMAND="$1"
        shift
        break ;;
      -*) break ;;
      *) usage_error "perintah tidak dikenal: $1 (pilih bootstrap atau install, atau tanpa perintah)" ;;
    esac
  done
  if [[ -n "$TAG" && -n "$FILE" ]]; then usage_error "pilih salah satu: --version atau --file"; fi
  if [[ -n "$TAG" ]]; then
    if [[ "$TAG" != v* ]]; then TAG="v$TAG"; fi
    if [[ ! "${TAG#v}" =~ $VERSION_RE ]]; then usage_error "versi tidak valid: $TAG (misalnya v0.1.0)"; fi
  fi

  if [[ "$DRY_RUN" != "1" && -z "$ROOT" && "$EUID" -ne 0 ]]; then
    die "jalankan sebagai root, misalnya: curl -fsSL $RELEASES/latest/download/shiplite-install.sh | sudo bash"
  fi
  for tool in tar gzip sha256sum mktemp; do
    command -v "$tool" > /dev/null || die "perintah $tool tidak ditemukan (dibutuhkan installer)"
  done

  # Perintah default: bootstrap yang terputus dilanjutkan; Shiplite yang sudah terpasang diperbarui (install tidak
  # menyentuh SSH dan user); selain itu server baru.
  if [[ -z "$COMMAND" ]]; then
    if [[ -e "$BOOTSTRAP_STATE" || ! -e "$INSTALLED_VERSION" ]]; then
      COMMAND="bootstrap"
      printf 'Perintah: bootstrap (server baru)\n'
    else
      COMMAND="install"
      printf 'Perintah: install (update Shiplite yang sudah terpasang)\n'
    fi
  fi

  if [[ -n "$FILE" ]]; then
    if [[ ! -f "$FILE" ]]; then die "paket tidak ditemukan: $FILE"; fi
    PKG_FILE="$FILE"
    SUMS_FILE="$(dirname -- "$FILE")/$SUMS"
    if [[ ! -f "$SUMS_FILE" ]]; then
      die "$SUMS tidak ditemukan di samping $FILE; unduh juga dari halaman rilis yang sama"
    fi
  else
    if [[ -n "$TAG" ]]; then BASE="$RELEASES/download/$TAG"; else BASE="$RELEASES/latest/download"; fi
    if [[ "$DRY_RUN" != "1" ]]; then
      command -v curl > /dev/null || die "perintah curl tidak ditemukan (pasang terlebih dahulu: apt-get install -y curl)"
      WORK="$(mktemp -d)"
    fi
    PKG_FILE="$WORK/$PACKAGE"
    SUMS_FILE="$WORK/$SUMS"
    download "$BASE/$PACKAGE" "$PKG_FILE"
    download "$BASE/$SUMS" "$SUMS_FILE"
    if [[ "$DRY_RUN" == "1" ]]; then
      # Tanpa unduhan versinya belum diketahui (kecuali --version).
      version="${TAG#v}"
      print_command "$SRC_DIR/${version:-<versi>}/engine/setup/$COMMAND.sh" "$@"
      exit 0
    fi
  fi

  verify_checksum "$PKG_FILE" "$SUMS_FILE"
  extract "$PKG_FILE"
  if [[ "$DRY_RUN" == "1" ]]; then
    print_command "$DEST/engine/setup/$COMMAND.sh" "$@"
    exit 0
  fi
  cleanup
  trap - EXIT
  exec bash "$DEST/engine/setup/$COMMAND.sh" "$@"
}

main "$@"

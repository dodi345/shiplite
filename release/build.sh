#!/usr/bin/env bash
# Bangun paket rilis Shiplite ke release-out/: shiplite.tar.gz (folder atas shiplite/), shiplite-install.sh, dan
# SHA256SUMS untuk keduanya. Panel dibangun di salinan sementara (npm ci, npm run build, npm prune --omit=dev);
# working tree tidak diubah. Periksa hasilnya dengan release/check-package.sh.
#
#   COMMIT=<40 heksa>         commit yang dibangun (default: git rev-parse HEAD)
#   RELEASE_VERSION=<versi>   mis. 0.1.0 atau 0.1.0-rc.1 (default: isi file VERSION)
#
# Pemakaian (dari mana saja): bash release/build.sh
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
OUT="$ROOT/release-out"
VERSION_RE='^[0-9]+\.[0-9]+\.[0-9]+(-rc\.[0-9]+)?$'

# Isi paket dari working tree, relatif ke akar repo (VERSION, COMMIT, dan panel ditulis terpisah di bawah).
# Menambah isi paket: satu baris di sini, dan satu baris di REQUIRED pada release/check-package.sh.
PACKAGE_PATHS=(
  LICENSE
  README.md
  engine/bin
  engine/lib
  engine/vendor
  engine/setup
  engine/systemd
  engine/caddy
  engine/templates
  engine/package.json
  release/smoke-test.sh
  release/fixtures
)
# Bundle panel siap pakai: hasil build di salinan sementara (relatif ke panel/).
PANEL_PATHS=(dist node_modules package.json deploy.template.json)

die() {
  printf '✗ %s\n' "$*" >&2
  exit 1
}

commit="${COMMIT:-$(git -C "$ROOT" rev-parse HEAD 2> /dev/null || true)}"
if [[ ! "$commit" =~ ^[0-9a-f]{40}$ ]]; then
  die "COMMIT harus 40 karakter heksa huruf kecil (default: git rev-parse HEAD), dapat: \"$commit\""
fi
version="${RELEASE_VERSION:-}"
if [[ -z "$version" ]]; then IFS= read -r version < "$ROOT/VERSION" || true; fi
if [[ ! "$version" =~ $VERSION_RE ]]; then
  die "versi tidak valid: \"$version\" (RELEASE_VERSION atau isi VERSION, mis. 0.1.0 atau 0.1.0-rc.1)"
fi
for p in "${PACKAGE_PATHS[@]}" panel/package.json panel/package-lock.json panel/deploy.template.json; do
  if [[ ! -e "$ROOT/$p" ]]; then die "$p tidak ada"; fi
done

WORK="$(mktemp -d)"
trap 'rm -rf -- "$WORK"' EXIT

# 1. Panel: salin sumber tanpa hasil build, dependency, data lokal, dan .env; build dan buang dependency dev di salinan.
printf '==> Build panel (salinan sementara)\n'
mkdir "$WORK/panel"
tar -C "$ROOT/panel" --exclude=./node_modules --exclude=./dist --exclude=./data --exclude=./coverage \
  --exclude='./.env*' -cf - . | tar -C "$WORK/panel" -xf -
(
  cd "$WORK/panel"
  npm ci --no-audit --no-fund
  npm run build
  npm prune --omit=dev --no-audit --no-fund
  # prune meninggalkan folder kosong (scope dependency dev seperti @biomejs/, .bin/, .vite-temp/).
  find node_modules -mindepth 1 -type d -empty -delete
)
if [[ ! -f "$WORK/panel/dist/index.js" ]]; then die "build panel tidak menghasilkan dist/index.js"; fi

# 2. Susun folder shiplite/.
printf '==> Susun paket Shiplite %s (%s)\n' "$version" "${commit:0:7}"
STAGE="$WORK/pkg/shiplite"
mkdir -p "$STAGE/panel"
printf '%s\n' "$version" > "$STAGE/VERSION"
printf '%s\n' "$commit" > "$STAGE/COMMIT"
for p in "${PACKAGE_PATHS[@]}"; do
  mkdir -p "$STAGE/$(dirname "$p")"
  cp -R "$ROOT/$p" "$STAGE/$p"
done
for p in "${PANEL_PATHS[@]}"; do
  cp -R "$WORK/panel/$p" "$STAGE/panel/$p"
done

# 3. Tulis release-out/: pemilik root, izin baca untuk semua (tanpa tulis untuk grup/lainnya), urutan tetap.
rm -rf "$OUT"
mkdir -p "$OUT"
tar -C "$WORK/pkg" --sort=name --owner=0 --group=0 --numeric-owner --mode='u+rwX,go+rX,go-w' -cf - shiplite \
  | gzip -9n > "$OUT/shiplite.tar.gz"
cp "$ROOT/release/shiplite-install.sh" "$OUT/shiplite-install.sh"
(cd "$OUT" && sha256sum shiplite.tar.gz shiplite-install.sh > SHA256SUMS)

printf '✓ %s (%s byte), shiplite-install.sh, SHA256SUMS\n' "$OUT/shiplite.tar.gz" "$(stat -c %s "$OUT/shiplite.tar.gz")"

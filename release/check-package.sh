#!/usr/bin/env bash
# Periksa paket rilis sebelum diunggah. Gagal kalau: ada isi di luar folder atas shiplite/ (atau path mutlak/".."),
# file wajib tidak ada, ada .env, ada folder test/tests milik kita (di luar node_modules), ada koneksi atau kunci
# (mis. github.json), ada pengaturan SHIPLITE_GITHUB_API, atau ada dependency dev panel di panel/node_modules.
# Exit 0 = lolos; exit 1 = daftar masalah.
#
# Pemakaian: bash release/check-package.sh release-out/shiplite.tar.gz
set -euo pipefail

# Wajib ada (relatif ke shiplite/): isi yang dibangun release/build.sh. Menambah isi paket: tambah juga di sini.
REQUIRED=(
  VERSION
  COMMIT
  LICENSE
  README.md
  engine/bin/shiplite
  engine/bin/shiplite-deploy
  engine/bin/shiplite-deploy-ssh
  engine/bin/shiplite-agent
  engine/bin/shiplite-job
  engine/lib
  engine/lib/php-repository.asc
  engine/lib/postgresql-repository.asc
  engine/vendor/README.md
  engine/vendor/tweetnacl/nacl-fast.js
  engine/vendor/tweetnacl/package.json
  engine/vendor/noble-hashes/blake2.js
  engine/templates/caller-workflow.yml
  engine/templates/caller-workflow-app.yml
  engine/templates/postgresql-shiplite.conf
  engine/setup/bootstrap.sh
  engine/setup/install.sh
  engine/setup/lib
  engine/setup/motd/60-shiplite-panel
  engine/systemd
  engine/systemd/caddy-shiplite.conf
  engine/systemd/shiplite-admin.socket
  engine/systemd/shiplite-admin@.service
  engine/systemd/shiplite-tunnel.service
  engine/caddy
  engine/templates
  engine/package.json
  panel/dist/index.js
  panel/node_modules
  panel/package.json
  panel/deploy.template.json
  release/smoke-test.sh
  release/fixtures
)
# Dependency dev panel yang tidak boleh ada di panel/node_modules (tanda npm prune --omit=dev tidak jalan).
DEV_DEPS=(vitest typescript vite @biomejs)

die() {
  printf '✗ %s\n' "$*" >&2
  exit 1
}

if [[ $# -ne 1 ]]; then die "pemakaian: bash release/check-package.sh <shiplite.tar.gz>"; fi
pkg="$1"
if [[ ! -f "$pkg" ]]; then die "paket tidak ditemukan: $pkg"; fi

listing="$(tar -tzf "$pkg")" || die "$pkg tidak bisa dibaca sebagai tar.gz"
# Satu nama per baris, tanpa garis miring penutup folder.
names="${listing//$'/\n'/$'\n'}"
names="${names%/}"
problems=()

# Isi di luar shiplite/, path mutlak, atau "..".
while IFS= read -r name; do
  case "$name" in
    shiplite | shiplite/*) ;;
    *) problems+=("di luar folder shiplite/: $name") ;;
  esac
  case "/$name/" in
    */../*) problems+=("path memuat ..: $name") ;;
  esac
done <<< "$names"

# File/folder wajib (folder: harus ada isinya).
for rel in "${REQUIRED[@]}"; do
  if grep -qF -- "shiplite/$rel/" <<< "$names"; then continue; fi # folder berisi
  if grep -qxF -- "shiplite/$rel/" <<< "$listing"; then
    problems+=("folder kosong: shiplite/$rel")
  elif ! grep -qxF -- "shiplite/$rel" <<< "$names"; then
    problems+=("wajib ada: shiplite/$rel")
  fi
done

# .env (kecuali contoh .env.example).
while IFS= read -r name; do
  problems+=("file .env tidak boleh ikut: $name")
done < <(grep -E '(^|/)\.env(\.[^/]*)?$' <<< "$names" | grep -vE '(^|/)\.env\.example$' || true)

# Folder test/tests milik kita (di luar node_modules).
while IFS= read -r name; do
  problems+=("folder test tidak boleh ikut: $name")
done < <(grep -vE '(^|/)node_modules(/|$)' <<< "$names" | grep -E '(^|/)tests?$' || true)

# Connections and keys belong to one server and must never be in the package (outside node_modules).
while IFS= read -r name; do
  problems+=("koneksi atau kunci tidak boleh ikut: $name")
done < <(grep -vE '(^|/)node_modules(/|$)' <<< "$names" \
  | grep -E '(^|/)(github|github-pending|cloudflare|panel|setup|backup|notify)\.json$|(^|/)(credentials|authorized_keys|id_[a-z0-9]+)$|\.(pem|key)$' || true)

# The address of the GitHub API is changed only by root on a server (a systemd setting in the tests), never by the package.
if settings="$(tar -xzOf "$pkg" shiplite/engine/systemd shiplite/engine/setup shiplite/engine/caddy 2> /dev/null | grep -aF SHIPLITE_GITHUB_API)"; then
  problems+=("SHIPLITE_GITHUB_API diatur di dalam paket: $settings")
fi

# Dependency dev panel.
for dep in "${DEV_DEPS[@]}"; do
  if grep -qxF -- "shiplite/panel/node_modules/$dep" <<< "$names"; then
    problems+=("dependency dev panel ikut: panel/node_modules/$dep")
  fi
done

if [[ ${#problems[@]} -gt 0 ]]; then
  printf '✗ %s\n' "${problems[@]}" >&2
  printf '%s masalah di %s\n' "${#problems[@]}" "$pkg" >&2
  exit 1
fi
printf '✓ %s lolos pemeriksaan (%s entri, %s byte)\n' "$pkg" "$(wc -l <<< "$names" | tr -d ' ')" "$(stat -c %s "$pkg")"

#!/usr/bin/env bash
# Uji ujung ke ujung: perbarui server yang memakai rilis terbitan sebelumnya ke paket ini. Dipakai job upgrade-test di
# .github/workflows/ci.yml, di runner yang belum pernah dipasangi Shiplite.
#
#   bash release/e2e-upgrade.sh <old version, e.g. v0.6.0-rc.1> <the new shiplite.tar.gz> <minio>
#
#   1  install the old release from GitHub with two panel accounts, GitHub connected (the fake one in e2e/github.mjs), a
#      manual domain, a Node app from SSH, one from a repository, a PHP app and a static site, and storage for backups
#   2  update the engine only: apps and the old panel are not touched, and the old panel works with the new engine
#   3  update as usual: new panel, apps not restarted, sessions still valid, every account manages the server, connections
#      and variables kept, from 0.6.1 also the units of the apps; the code of an app is closed to other apps, and `periksa`
#      and `space sync` notice and repair an open folder; a restart moves an app into the slice of the main space and into
#      its isolation. A deployment that this version refuses is explained
#   4  go back to the old release with one space, with the steps in engine/README.md section 8: no app is restarted;
#      login, restart and deploy work in the old release, also the first deploy of a static site that this one registered.
#      The old release shows the refused deployment in the history and leaves failures.json alone
#   5  update again. From 0.7.0-rc.3 this version opens the backup of a database that the old release made, and goes back to
#      the database that it kept after a restore. From before 0.6.1 the PHP app is still on the FrankenPHP of the old release; its next deployment moves
#      it to PHP-FPM and FrankenPHP is deleted. A rollback to the release of the old version works. `shiplite runtime
#      update php` restarts a running app and leaves a stopped one stopped
#   6  give the PHP app a MariaDB and a PostgreSQL database (from 0.7.0-rc.2 it has them since step 1, and every update and
#      way back leaves them and their services alone), restore one of them from its backup and change the password of the
#      other (from 0.7.0-rc.3 the old release did that in step 1), make a second space with an app, and go back once more:
#      the PHP app and its databases run on without the new version, also after a restart of the services and of the app.
#      From 0.5 the space is frozen first and the account of its member deleted, because 0.5 knows no spaces: the frozen
#      app stays down
#   7  update once more: the list of databases is still there and in use, and the app still belongs to its space (from 0.5:
#      and runs again after unfreezing it)
#   8  two apps share a domain, which only this version can do. Back in the old release both still answer, also after a
#      restart, and a deployment of one of them is refused without harm; after the last update both can be deployed again
#
# After every update and every way back all apps and the site answer, the history of the apps is whole, and a nightly
# backup works.
#
# The old version must be 0.5, 0.6, 0.7.0 from rc.2 on, or 0.8. Installs Shiplite and changes what dpkg knows about installed
# packages: only for a server that is thrown away afterwards. Needs sudo, curl, jq, ssh, node 24 and the internet.
set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
E2E_NAME="e2e pembaruan"
# shellcheck source=release/e2e-lib.sh
. "$HERE/e2e-lib.sh"
# shellcheck source=release/e2e-github-lib.sh
. "$HERE/e2e-github-lib.sh"

OLD_VERSION="${1:?isi versi lama, mis. v0.5.0-rc.3}"
PACKAGE="${2:?isi path paket baru}"
MINIO="${3:?isi path program minio}"
if [[ "$OLD_VERSION" == v0.5.* ]]; then OLD_HAS_SPACES=""; else OLD_HAS_SPACES=1; fi
if [[ "$OLD_VERSION" == v0.5.* || "$OLD_VERSION" == v0.6.0* ]]; then OLD_HAS_FRANKEN=1; else OLD_HAS_FRANKEN=""; fi
if [[ "$OLD_VERSION" == v0.5.* || "$OLD_VERSION" == v0.6.* ]]; then OLD_HAS_DATABASES=""; else OLD_HAS_DATABASES=1; fi
if [[ -z "$OLD_HAS_DATABASES" || "$OLD_VERSION" == v0.7.0-rc.[12] ]]; then OLD_HAS_RESTORE=""; else OLD_HAS_RESTORE=1; fi # backups of databases
APP="hello"
REPO_APP="hello-github" # connected to a repository
SPACE_APP="kedai"       # in the second space
ADMIN_USER="pemilik-ci"
SECOND_USER="rekan-ci"
MEMBER="citra"          # of the second space
PHP_APP="notes-php"
STOPPED_APP="archive-php" # the same PHP app once more, stopped by its owner
SITE="site"             # static, served by Caddy
NEW_SITE="new-site"     # registered in 0.6, deployed for the first time after going back
SITES=("$SITE")         # static and deployed
APPS=("$APP" "$REPO_APP" "$PHP_APP") # of the main space, with a process
CONNECTIONS=(github.json dns-modes.json backup.json)
CADDY_OPTIONS="/etc/caddy/global.d/90-ci.caddy"
DATABASES="/etc/shiplite/databases.json"
declare -A PORT=([hello]=4900 [hello-github]=4901 [kedai]=4902 [notes-php]=4903 [archive-php]=4904 [shared-api]=4905 [shared-web]=4906) APP_PID=() APP_RELEASE=() HISTORY=()
REFUSED="4545454"       # the version of $APP that is refused
PANEL_SCHEME="http"
PANEL_HOST="localhost:4600"
CURL_MAX_TIME=60
GITHUB="$WORK/github"
SITE_CA="/usr/local/share/ci-s3-ca.crt" # put there by e2e-s3.sh

upgrade_cleanup() {
  stop_github
  sudo bash "$HERE/e2e-s3.sh" stop || true
  sudo rm -f -- "$CADDY_OPTIONS"
  e2e_cleanup
}
trap upgrade_cleanup EXIT

# Dipanggil fail, yang menyamarkan rahasia uji di keluarannya.
diagnose() {
  if [[ -n "$GITHUB_PID" ]]; then collect_secrets 2> /dev/null || true; fi
  echo "--- jawaban panel terakhir (HTTP $CODE): $(head -c 1000 "$BODY") $(cat "$CURL_ERROR")"
  sudo systemctl list-units --all --no-pager --no-legend 'app@*' 'shiplite-*'
  sudo stat -c '%F %U:%G %a %n' /run/shiplite/*
  sudo journalctl --no-pager -n 80 -u 'app@*' -u 'shiplite-admin*' -u 'shiplite-agent*'
  sudo tail -n 60 /var/log/shiplite/setup.log
}

# expect_post KODE PATH JSON
expect_post() {
  CODE="$(panel_post "$2" "$3")"
  if [[ "$CODE" != "$1" ]]; then fail "POST $2 menjawab $CODE, seharusnya $1"; fi
}

# Deploy lewat SSH dengan kunci dari `register`, lalu catat proses dan release barunya. Argumen: sha.
deploy_app() {
  local out
  out="$(ssh -i "$WORK/kunci" -o IdentitiesOnly=yes -o BatchMode=yes -o StrictHostKeyChecking=accept-new -o ConnectTimeout=20 \
    -o UserKnownHostsFile="$WORK/known_hosts" deploy@127.0.0.1 "deploy $1 contoh/$APP" < "$WORK/$APP.tgz" 2>&1)" \
    || fail "deploy $APP lewat SSH gagal: $out"
  remember "$APP" "$1"
}

# Deploy an app that has no key of its own on this machine. Arguments: app, sha.
deploy_here() {
  local dir="$WORK/$1"
  mkdir -p "$dir"
  cp "$HERE/fixtures/hello/server.js" "$dir/"
  manifest "$1" > "$dir/deploy.json"
  tar --owner=0 --group=0 -czf "$WORK/$1.tgz" -C "$dir" deploy.json server.js
  # shellcheck disable=SC2024 # paket milik user ini, sengaja dibaca tanpa sudo
  sudo shiplite-deploy "$1" "$2" < "$WORK/$1.tgz"
  remember "$1" "$2"
}

manifest() {
  jq --arg name "$1" --argjson port "${PORT[$1]}" '.name = $name | .port = $port | .domains = ["\($name).example.test"]' "$HERE/fixtures/hello/deploy.json"
}

release_of() {
  curl -fsS --max-time 5 "http://127.0.0.1:${PORT[$1]}/health" | jq -r '.release // empty' || fail "$1 tidak menjawab /health"
}

# Arguments: app, sha that must be active.
remember() {
  APP_PID[$1]="$(main_pid "app@$1")"
  APP_RELEASE[$1]="$(release_of "$1")"
  if [[ "${APP_RELEASE[$1]}" != *"-$2" ]]; then fail "$1 menjawab release \"${APP_RELEASE[$1]}\" setelah deploy, seharusnya …-$2"; fi
}

# Panel dari paket baru: di grup platform-admin, dan rute yang hanya ada di admin.sock menjawab. Argumen: tahap.
new_panel_works() {
  wait_panel_ok /api/health || fail "panel tidak menjawab setelah $1"
  if ! in_admin_group; then fail "proses panel baru tidak punya grup platform-admin"; fi
  if [[ "$(sudo stat -c '%U:%G %a' /run/shiplite/admin.sock)" != "root:platform-admin 660" ]]; then fail "pemilik atau mode admin.sock salah"; fi
  for path in session overview "apps/$APP" version checks dns runtimes jobs backup spaces usage; do expect 200 GET "/api/$path"; done
  expect 200 GET "/api/version"
  if [[ "$(jq -r .version "$BODY")" != "$new_version" ]]; then fail "/api/version bukan $new_version"; fi
}

in_admin_group() {
  local groups
  groups="$(sudo awk '$1 == "Groups:" { $1 = ""; print $0 " " }' "/proc/$(main_pid app@panel)/status")"
  [[ "$groups" == *" $(getent group platform-admin | cut -d: -f3) "* ]]
}

# The deployments that an app had before are still the first ones in its history. Argument: stage.
history_kept() {
  local app now
  for app in "${APPS[@]}"; do
    now="$(sudo jq -c '.history | map({at, sha, result})' "/srv/apps/$app/state.json")"
    if [[ "$(jq --argjson before "${HISTORY[$app]:-[]}" '.[:($before | length)] == $before' <<< "$now")" != "true" ]]; then
      fail "riwayat $app setelah $1: $now, sebelumnya ${HISTORY[$app]}"
    fi
    HISTORY[$app]="$now"
  done
}

failures_sum() {
  sudo sha256sum "/srv/apps/$APP/failures.json"
}

# This version refuses a deployment of $APP, because a variable is missing, and tells why.
refused_deployment() {
  local out code=0
  mkdir -p "$WORK/refused"
  cp "$HERE/fixtures/hello/server.js" "$WORK/refused/"
  jq '.required_env = ["BELUM_DIISI"]' "$HERE/fixtures/hello/deploy.json" > "$WORK/refused/deploy.json"
  tar --owner=0 --group=0 -czf "$WORK/refused.tgz" -C "$WORK/refused" deploy.json server.js
  # shellcheck disable=SC2024 # paket milik user ini, sengaja dibaca tanpa sudo
  if out="$(sudo shiplite-deploy "$APP" "$REFUSED" < "$WORK/refused.tgz" 2>&1)"; then
    fail "deploy $APP tanpa variabel yang diminta seharusnya ditolak: $out"
  fi
  expect 200 GET "/api/apps/$APP"
  equals "penyebab yang ditampilkan panel" "$(body '"\(.failure.title) \(.failure.sha)"')" "Variabel belum diisi $REFUSED"
  sudo shiplite explain "$APP" > /dev/null || code=$?
  equals "kode shiplite explain" "$code" "1"
  untouched "deploy yang ditolak"
  failures="$(failures_sum)"
}

# The results of the history that the panel shows for the refused version.
refused_in_panel() {
  expect 200 GET "/api/apps/$APP"
  body "[.history[] | select(.sha == \"$REFUSED\") | .result] | join(\" \")"
}

# Aplikasi biasa tidak boleh dimulai ulang oleh pembaruan, dan semuanya tetap menjawab. Argumen: tahap.
untouched() {
  local app stage="$1"
  for app in "${APPS[@]}"; do
    equals "proses $app setelah $stage" "$(main_pid "app@$app")" "${APP_PID[$app]}"
    equals "release $app setelah $stage" "$(release_of "$app")" "${APP_RELEASE[$app]}"
  done
  history_kept "$stage"
  site_answers "$stage"
}

# Caddy reads the files of a static site itself.
site_answers() {
  local page site
  for site in "${SITES[@]}"; do
    page="$(site_get "$site.example.test" / -f)" || fail "$site tidak menjawab setelah $1"
    if [[ "$page" != *"static site"* ]]; then fail "$site menjawab halaman lain setelah $1"; fi
  done
}

# Deploy one of the apps in e2e/upgrade-apps. Arguments: app, its folder there, sha.
deploy_folder() {
  local dir="$WORK/$1"
  rm -rf -- "$dir"
  cp -R "$HERE/e2e/upgrade-apps/$2" "$dir"
  jq --arg name "$1" --arg port "${PORT[$1]:-}" '.name = $name | .domains = ["\($name).example.test"]
    | if .port then .port = ($port | tonumber) else . end' "$HERE/e2e/upgrade-apps/$2/deploy.json" > "$dir/deploy.json"
  tar --owner=0 --group=0 -czf "$WORK/$1.tgz" -C "$dir" deploy.json public
  # shellcheck disable=SC2024 # paket milik user ini, sengaja dibaca tanpa sudo
  sudo shiplite-deploy "$1" "$3" < "$WORK/$1.tgz"
}

# The PHP app still runs as the old release started it: before 0.6.1 with a FrankenPHP of its own. Argument: stage.
on_old_php() {
  local program
  if [[ -z "$OLD_HAS_FRANKEN" ]]; then
    on_fpm "$1"
    return
  fi
  program="$(sudo readlink "/proc/$(main_pid "app@$PHP_APP")/exe")"
  if [[ "$program" != /opt/runtimes/php/*/frankenphp ]]; then fail "$PHP_APP berjalan dengan $program setelah $1, seharusnya FrankenPHP"; fi
}

# Every PHP app that runs uses the PHP-FPM that is installed now. Argument: stage.
on_fpm() {
  equals "PHP milik $PHP_APP setelah $1" "$(php_of "$PHP_APP")" "php-fpm8.6"
}

# Since 0.6 only an app itself may read its code, and it has no systemd of its own. Caddy has to read a static site.
folders_closed() {
  local app health
  for app in "${APPS[@]}" "${SITES[@]}"; do
    equals "systemd milik app-$app setelah $1" "$(systemctl show -p LoadState --value "user@$(id -u "app-$app")")" "masked"
  done
  for app in "${APPS[@]}"; do equals "folder release $app setelah $1" "$(release_folder "$app")" "root:app-$app 750"; done
  for app in "${SITES[@]}"; do equals "folder release $app setelah $1" "$(release_folder "$app")" "root:app-$app 755"; done
  health="$(sudo shiplite periksa || true)"
  if [[ "$health" != *"✓ Isolasi cadangan tersedia"* ]]; then fail "shiplite periksa tidak menyatakan isolasi cadangan tersedia setelah $1: $health"; fi
  if [[ "$health" == *"salah izinnya"* ]]; then fail "shiplite periksa menyebut folder yang salah izinnya setelah $1: $health"; fi
}

release_folder() {
  sudo stat -c '%U:%G %a' "/srv/apps/$1/releases"
}

# The nightly backup, as its timer starts it. Argument: stage.
nightly_backup() {
  sudo systemctl start shiplite-backup.service || fail "backup malam setelah $1 gagal: $(sudo journalctl -u shiplite-backup --no-pager -n 20)"
  expect 200 GET /api/backup
  equals "backup malam setelah $1" "$(body '"\(.lastRun.ok) \([.apps[] | select(.name == "notes-php") | .last.ok] | first)"')" "true true"
}

connections() {
  local file
  for file in "${CONNECTIONS[@]}"; do sudo sha256sum "/etc/shiplite/$file" | cut -d' ' -f1; done | paste -sd' '
}

# The entries of /srv/apps that the service of an app sees, and how many processes of other users.
seen_by() {
  local pid
  pid="$(main_pid "app@$1")"
  sudo nsenter -t "$pid" -m setpriv --reuid="app-$1" --regid="app-$1" --clear-groups sh -c '
    n=0
    for p in /proc/[0-9]*; do if [ "$(stat -c %u "$p" 2> /dev/null)" != "$(id -u)" ]; then n=$((n + 1)); fi; done
    echo "$(ls /srv/apps | paste -sd,) $n"'
}

# Variables of the apps, as one checksum; and everything systemd reads for them, except from releases that had other units.
app_files() {
  local app
  for app in "${APPS[@]}"; do
    sudo sh -c 'cat "$1"' sh "/srv/apps/$app/shared/.env"
    if [[ -z "$OLD_HAS_FRANKEN" ]]; then systemctl cat "app@$app" 2> /dev/null; fi
  done | sha256sum
}

# Both services from the panel, and a database in each for the PHP app. Argument: sha that is active.
make_databases() {
  local engine name prefix database
  for engine in mariadb postgres; do
    expect 200 POST "/api/databases/services/$engine/install" '{"consent":true}'
    job_ends "pemasangan $engine" ok 600
  done
  expect_with_code 200 POST /api/unlock "{\"app\":\"$PHP_APP\"}"
  # Service, name of the database, start of the names of its variables.
  for database in "mariadb notes DB" "postgres visits PG"; do
    read -r engine name prefix <<< "$database"
    expect 200 POST /api/databases "$(jq -nc --arg engine "$engine" --arg name "$name" --arg prefix "$prefix" --arg app "$PHP_APP" '{engine: $engine, name: $name, app: $app,
      variables: [["HOST", "host"], ["PORT", "port"], ["DATABASE", "database"], ["USERNAME", "user"], ["PASSWORD", "password"]] | map({name: "\($prefix)_\(.[0])", part: .[1]})}')"
    equals "$PHP_APP dengan $engine" "$(body '"\(.restart.ok) \(.database.links | length)"')" "true 1"
  done
  curl -fsS --max-time 20 -o /dev/null "http://127.0.0.1:${PORT[$PHP_APP]}/add" || fail "$PHP_APP tidak dapat menulis ke databasenya"
  remember "$PHP_APP" "$1"
  remember_databases
  service_pids="$(database_services)"
}

database_services() {
  echo "$(main_pid postgresql@16-main) $(main_pid mariadb)"
}

# One process of PostgreSQL that the system stops for lack of RAM must not take the service along. Argument: stage.
postgres_goes_on() {
  equals "PostgreSQL tanpa RAM setelah $1" "$(systemctl show -p OOMPolicy --value postgresql@16-main)" "continue"
}

remember_databases() {
  local value
  while read -r value; do add_secret "sandi database" "$value"; done < <(sudo cat "$DATABASES" | jq -r '.databases[] | (.connection, .previous[].connection) | .password')
  database_list="$(sudo sha256sum "$DATABASES")"
  databases_before="$(sudo cat "$DATABASES" | jq -r '[.databases[] | "\(.name): \(.previous | map(.connection.database) | join(","))"] | sort | join("; ")')"
}

# The newest backup of a database.
newest_backup() {
  expect 200 GET "/api/databases/$1/backups"
  body '.[0].key'
}

# That backup and the key of its file, as the browser makes it. Argument: id. Results: BACKUP, FILE_KEY.
open_backup() {
  local header
  BACKUP="$(newest_backup "$1")"
  expect 200 GET "/api/databases/$1/backups/header?key=$(jq -rn --arg k "$BACKUP" '$k | @uri')"
  header="$(body .header)"
  FILE_KEY="$(E2E_KEY="$(jq -r .privateKey <<< "$keys")" E2E_HEADER="$header" jq -nc '{privateKey: env.E2E_KEY, header: env.E2E_HEADER}' \
    | node "$HERE/e2e/backup-key.mjs" file "$(jq -r .publicKey <<< "$keys")")"
  add_secret "kunci berkas cadangan" "$FILE_KEY"
}

# Argument: name of a database.
database_id() {
  expect 200 GET /api/databases
  body ".databases[] | select(.name == \"$1\") | .id"
}

# The database that `notes` uses, and those before.
notes_databases() {
  sudo cat "$DATABASES" | jq -r '.databases[] | select(.name == "notes") | "\(.connection.database) \([.previous[].connection.database] | join(","))"'
}

# A restore of one database, so that the list has a database before, and a new password for the other. The other release has
# to live with both. Argument: sha that is active.
change_databases() {
  local id other
  id="$(database_id notes)"
  other="$(database_id visits)"
  expect 200 POST "/api/databases/$id/backups" '{}'
  job_ends "cadangan database notes" ok 300
  open_backup "$id"
  expect_with_code 200 POST "/api/databases/$id/backups/restore" "$(E2E_FILE_KEY="$FILE_KEY" jq -nc --arg k "$BACKUP" '{key: $k, fileKey: env.E2E_FILE_KEY}')"
  job_ends "pemulihan database notes" ok 300
  expect_with_code 200 POST "/api/databases/$other/password" '{}'
  job_ends "sandi baru database visits" ok 300
  equals "notes sesudah dipulihkan" "$(notes_databases)" "notes_2 notes"
  remember "$PHP_APP" "$1"
  remember_databases
}

# This version opens the backup of the old release and goes back to the database that it kept. Argument: sha that is active.
use_old_databases() {
  local id
  id="$(database_id notes)"
  open_backup "$id"
  equals "cadangan buatan $OLD_VERSION" "$BACKUP" "$old_backup"
  expect 200 POST "/api/databases/$id/backups/verify" "$(E2E_FILE_KEY="$FILE_KEY" jq -nc --arg k "$BACKUP" '{key: $k, fileKey: env.E2E_FILE_KEY}')"
  job_ends "pemeriksaan cadangan buatan $OLD_VERSION" ok 300
  expect 200 GET "/api/databases/$id"
  expect_with_code 200 POST "/api/databases/$id/previous" "$(body '.previous[0] | {database, until}')"
  job_ends "kembali ke database sebelumnya" ok 300
  equals "notes sesudah kembali" "$(notes_databases)" "notes notes_2"
  remember "$PHP_APP" "$1"
  remember_databases
}

# The nightly run of the new version backs up both databases as well. Argument: stage.
databases_backed_up() {
  expect 200 GET /api/backup
  equals "cadangan database setelah $1" "$(body '[(.databases // [])[] | "\(.name)=\(.last.ok)"] | sort | join(" ")')" "notes=true visits=true"
}

# The PHP app has its row in both databases, and is started again and again while they are away. Argument: stage.
databases_work() {
  equals "data $PHP_APP setelah $1" "$(curl -fsS --max-time 20 "http://127.0.0.1:${PORT[$PHP_APP]}/data")" '{"mysql":1,"pgsql":1}'
  equals "daftar database setelah $1" "$(sudo sha256sum "$DATABASES")" "$database_list"
  equals "proses layanan database setelah $1" "$(database_services)" "$service_pids"
  if ! sudo test -e "/etc/systemd/system/app@$PHP_APP.service.d/30-database.conf"; then fail "$PHP_APP tidak lagi dinyalakan terus setelah $1"; fi
}

# One of the two apps on https://shared.example.test. Arguments: app, sha. The output is in $WORK/<app>.txt.
deploy_shared() {
  local dir="$WORK/$1" paths="[]"
  if [[ "$1" == "shared-api" ]]; then paths='["/health"]'; fi
  mkdir -p "$dir"
  cp "$HERE/fixtures/hello/server.js" "$dir/"
  manifest "$1" | jq --argjson paths "$paths" '.domains = ["shared.example.test"] | if $paths == [] then . else .paths = $paths end' > "$dir/deploy.json"
  tar --owner=0 --group=0 -czf "$WORK/$1.tgz" -C "$dir" deploy.json server.js
  # shellcheck disable=SC2024 # paket milik user ini, sengaja dibaca tanpa sudo
  sudo shiplite-deploy "$1" "$2" < "$WORK/$1.tgz" > "$WORK/$1.txt" 2>&1
}

# /health belongs to one app and every other address to the other, which answers it with 404. Argument: stage.
shared_domain_works() {
  equals "alamat shared-api setelah $1" "$(site_get shared.example.test /health | jq -r .release)" "$(release_of shared-api)"
  equals "alamat shared-web setelah $1" "$(site_get shared.example.test /lain -w ' %{http_code}' | paste -sd' ')" "not found  404"
}

unit_state() {
  systemctl show -p ActiveState -p UnitFileState --value "app@$1" | paste -sd,
}

slice_of() {
  systemctl show -p Slice --value "app@$1"
}

# The steps of engine/README.md section 8, except those for other spaces.
go_back() {
  local jobs version health unit
  for ((i = 0; i < 60; i++)); do
    if [[ -z "$(systemctl list-units --no-legend 'shiplite-job-*')" ]]; then break; fi
    sleep 1
  done
  jobs="$(systemctl list-units --no-legend 'shiplite-job-*')"
  if [[ -n "$jobs" ]]; then fail "masih ada pekerjaan berjalan: $jobs"; fi
  curl -fsSL "https://github.com/dodi345/shiplite/releases/download/$OLD_VERSION/shiplite-install.sh" \
    | sudo bash -s -- --version "$OLD_VERSION" install
  if [[ "v$(sudo cat /usr/local/lib/shiplite/VERSION)" != "$OLD_VERSION" ]]; then fail "versi yang terpasang bukan $OLD_VERSION"; fi
  if [[ -z "$OLD_HAS_SPACES" ]]; then sudo bash -c 'chmod 755 /srv/apps/*/releases'; fi
  version="$(sudo shiplite version)"
  if [[ "$version" != "Shiplite ${OLD_VERSION#v} "* ]]; then fail "shiplite version menjawab \"$version\", seharusnya ${OLD_VERSION#v}"; fi
  # Kode keluar 1 wajar di sini (sertifikat uji, cadangan belum diatur); yang diperiksa layanannya.
  health="$(sudo shiplite periksa || true)"
  printf '%s\n' "$health"
  for unit in caddy shiplite-agent.socket app@panel; do
    if [[ "$health" != *"✓ Layanan $unit aktif"* ]]; then fail "shiplite periksa tidak menyatakan $unit aktif di $OLD_VERSION"; fi
  done
  equals "sambungan setelah kembali ke $OLD_VERSION" "$(connections)" "$connection"
  wait_panel_ok /api/health || fail "panel $OLD_VERSION tidak menjawab"
}

# The old release does its daily work. Argument: sha to deploy.
old_release_works() {
  login "$ADMIN_USER" "$password"
  for path in overview "apps/$APP" "apps/$REPO_APP" "apps/$APP/env" "apps/$APP/logs" doors jobs; do expect 200 GET "/api/$path"; done
  equals "pekerjaan di $OLD_VERSION" "$(jobs_seen)" "app-exec github-setup"
  expect_post 200 "/api/apps/$APP/restart" '{}'
  if [[ "$(main_pid "app@$APP")" == "${APP_PID[$APP]}" ]]; then fail "$APP tidak dimulai ulang dari panel $OLD_VERSION"; fi
  deploy_app "$1"
  untouched "deploy di $OLD_VERSION"
  nightly_backup "kembali ke $OLD_VERSION"
  if [[ -n "$OLD_HAS_RESTORE" ]]; then
    databases_backed_up "kembali ke $OLD_VERSION"
    old_backup="$(newest_backup "$(database_id notes)")"
  fi
}

# Kinds of job in the panel's list, without repeats.
jobs_seen() {
  call GET /api/jobs
  body 'map(.type) | unique | map(select(. == "app-exec" or . == "github-setup")) | join(" ")'
}

# The engine reaches GitHub with the stored App and sees the one repository. Argument: stage.
github_works() {
  expect 200 POST /api/connections/github/test
  equals "uji koneksi GitHub setelah $1" "$(body '"\(.ok) \(.problem)"')" "true null"
  expect 200 GET /api/github
  equals "koneksi GitHub setelah $1" "$(body '"\(.state) \(.repos)"')" "ok 1"
}

# --------------------------------------------------------------------------------------------------------------
step "1. Server dengan Shiplite $OLD_VERSION"

sudo bash "$HERE/shiplite-install.sh" --version "$OLD_VERSION" install --runtime node:24,php:8.6
# Before the first app: otherwise Caddy asks a real certificate authority for *.example.test.
echo local_certs | sudo tee "$CADDY_OPTIONS" > /dev/null
sudo systemctl reload caddy
# Tanpa tunnel dan dengan sertifikat lokal: pintu panel diuji e2e-panel.sh. Keluarannya memuat kode penyiapan.
# shellcheck disable=SC2024 # berkas milik user ini, sengaja ditulis tanpa sudo
sudo SHIPLITE_PANEL_TUNNEL=off SHIPLITE_PANEL_IP_TLS=internal shiplite panel-deploy --ip 203.0.113.10 > "$WORK/panel-deploy.txt" 2>&1 \
  || fail "panel-deploy $OLD_VERSION gagal: $(tail -n 3 "$WORK/panel-deploy.txt")"
if [[ "v$(sudo cat /usr/local/lib/shiplite/VERSION)" != "$OLD_VERSION" ]]; then fail "versi yang terpasang bukan $OLD_VERSION"; fi

wait_panel_ok /api/health || fail "panel $OLD_VERSION tidak menjawab di http://localhost:4600"
setup="$(sudo shiplite panel-setup-code | setup_code)"
if [[ -z "$setup" ]]; then fail "shiplite panel-setup-code tidak mencetak kode"; fi
password="$(random_hex 12)"
create_account "$setup" "$ADMIN_USER" "$password"

# Keluaran register memuat private key deploy; tidak dicetak.
(umask 077 && sudo shiplite register "$APP" | sed -n '/BEGIN [A-Z ]*PRIVATE KEY/,/END [A-Z ]*PRIVATE KEY/p' > "$WORK/kunci")
if [[ ! -s "$WORK/kunci" ]]; then fail "register $APP tidak mencetak private key"; fi
tar --owner=0 --group=0 -czf "$WORK/$APP.tgz" -C "$HERE/fixtures/hello" deploy.json server.js
sudo shiplite env-set "$APP" SALAM <<< "selamat datang"
deploy_app 4444444

for app in "$PHP_APP" "$SITE"; do
  sudo shiplite register "$app" > /dev/null
done
deploy_folder "$PHP_APP" php 1212121
deploy_folder "$SITE" static 1212121
remember "$PHP_APP" 1212121
sudo bash "$HERE/e2e-s3.sh" start "$MINIO" "$WORK/s3.env"
site_answers "dipasang"
keys="$(node "$HERE/e2e/backup-key.mjs" new)"
# shellcheck source=/dev/null
storage="$(. "$WORK/s3.env"; E2E_S3_SECRET="$S3_SECRET_KEY" jq -nc --arg e "$S3_ENDPOINT" --arg b "$S3_BUCKET" --arg r "$S3_REGION" \
  --arg a "$S3_ACCESS_KEY" --arg p "$(jq -r .publicKey <<< "$keys")" \
  '{publicKey: $p, storage: {endpoint: $e, bucket: $b, region: $r, accessKeyId: $a, secretAccessKey: env.E2E_S3_SECRET}}')"
add_secret "kunci S3" "$(jq -r .storage.secretAccessKey <<< "$storage")"
expect_with_code 200 PUT /api/backup/storage "$storage"
nightly_backup "dipasang"

start_github
connect_github
repo="$(github repo <<< "{\"name\":\"$REPO_APP\",\"folder\":\"$HERE/e2e/repos/express\"}" | jq -r .id)"
github install <<< "{\"repos\":[\"$REPO_APP\"]}" > /dev/null
github_works "dihubungkan"
sudo shiplite dns-manual "$REPO_APP.example.test"
expect_with_code 200 POST /api/apps "$(jq -nc --arg name "$REPO_APP" --argjson port "${PORT[$REPO_APP]}" '{name: $name, port: $port, key: false}')"
expect_with_code 200 POST "/api/apps/$REPO_APP/github" "$(manifest "$REPO_APP" | jq -c --argjson repo "$repo" '{repo: $repo, manifest: .}')"
job_ends "$REPO_APP: github-setup" ok
expect 200 GET "/api/apps/$REPO_APP/github"
pull="$(body .pull.url)"
equals "alamat pull request" "$pull" "https://github.com/contoh/$REPO_APP/pull/1"
collect_secrets
deploy_here "$REPO_APP" 7777777
# One command from the panel, so that every later release also finds the record and log of a finished job.
expect_with_code 200 POST /api/unlock "{\"app\":\"$APP\"}"
expect 200 POST "/api/apps/$APP/exec" '{"command":"node --version"}'
job_ends "perintah $APP" ok
connection="$(connections)"

# The second account, with cookies and 2FA of its own.
owner=("$JAR" "$SECRET" "$LAST_STEP")
JAR="$WORK/cookies-rekan.txt"
second_password="$(random_hex 12)"
create_account "$(sudo shiplite panel-user add "$SECOND_USER" | setup_code)" "$SECOND_USER" "$second_password"
JAR="${owner[0]}" SECRET="${owner[1]}" LAST_STEP="${owner[2]}"
if [[ -n "$OLD_HAS_DATABASES" ]]; then
  make_databases 1212121
  if [[ -n "$OLD_HAS_RESTORE" ]]; then change_databases 1212121; fi
  databases_work "dibuat di $OLD_VERSION"
fi
panel_pid="$(main_pid app@panel)"
files="$(app_files)"
history_kept "dipasang"
expect 200 GET "/api/apps/$APP"
ok "$APP dan $REPO_APP jalan; dua akun, GitHub, dan satu domain manual tersimpan"

# --------------------------------------------------------------------------------------------------------------
step "2. Engine baru, panel lama"

# SP_PANEL_JSON ke berkas yang tidak ada = langkah panel dilewati, seperti saat pembaruan terputus sebelum langkah itu.
sudo SP_PANEL_JSON=/nonexistent bash "$HERE/shiplite-install.sh" --file "$PACKAGE" install
new_version="$(sudo cat /usr/local/lib/shiplite/VERSION)"
if [[ "$new_version" != "$(cat "$HERE/../VERSION")" ]]; then fail "engine yang terpasang $new_version, bukan versi paket ini"; fi
untouched "pembaruan engine"
on_old_php "pembaruan engine"
equals "variabel dan unit aplikasi setelah pembaruan engine" "$(app_files)" "$files"
folders_closed "pembaruan engine"
if [[ "$(main_pid app@panel)" != "$panel_pid" ]]; then fail "panel lama dimulai ulang padahal langkah panel dilewati"; fi
for path in session overview "apps/$APP" "apps/$APP/env" "apps/$APP/logs" doors version checks runtimes jobs backup dns; do expect 200 GET "/api/$path"; done
github_works "engine diperbarui"
nightly_backup "pembaruan engine"
if [[ -n "$OLD_HAS_DATABASES" ]]; then databases_work "pembaruan engine"; fi
ok "aplikasi dan panel lama tidak dimulai ulang; panel lama tetap bekerja dengan engine baru"

# --------------------------------------------------------------------------------------------------------------
step "3. Pembaruan biasa"

sudo bash "$HERE/shiplite-install.sh" --file "$PACKAGE" install
# Sesi dari panel lama masih berlaku.
new_panel_works "pembaruan"
untouched "pembaruan"
on_old_php "pembaruan"
equals "variabel dan unit aplikasi setelah pembaruan" "$(app_files)" "$files"
expect 200 GET /api/databases
if [[ -n "$OLD_HAS_DATABASES" ]]; then
  databases_work "pembaruan"
  postgres_goes_on "pembaruan"
  equals "layanan database setelah pembaruan" "$(body '"\(.databases | length) \([.services[].state] | join(" "))"')" "2 ours ours"
else
  if sudo test -e "$DATABASES"; then fail "pembaruan membuat daftar database, padahal belum ada database"; fi
  equals "layanan database setelah pembaruan" "$(body '"\(.databases | length) \([.services[].state] | join(" "))"')" "0 absent absent"
fi
folders_closed "pembaruan"
if [[ "$(main_pid app@panel)" == "$panel_pid" ]]; then fail "panel tidak dipasang ulang oleh pembaruan"; fi
equals "sambungan setelah pembaruan" "$(connections)" "$connection"
github_works "pembaruan"
expect 200 GET /api/session
equals "akun pertama" "$(body '"\(.role) \(.shared) \(.spaces | map(.id) | join(","))"')" "manager false main"
expect 200 GET /api/spaces
equals "peran semua akun" "$(body '.spaces[] | "\(.id): " + (.members | map("\(.username)=\(.role)") | sort | join(" "))')" "main: $ADMIN_USER=manager $SECOND_USER=manager"
JAR="$WORK/cookies-rekan.txt"
expect 200 GET /api/session
equals "akun kedua" "$(body '"\(.role) \(.spaces | map(.id) | join(","))"')" "manager main"
JAR="${owner[0]}"
nightly_backup "pembaruan"
if [[ -n "$OLD_HAS_DATABASES" ]]; then databases_backed_up "pembaruan"; fi
ok "aplikasi tidak dimulai ulang, sesi lama berlaku, sambungan tetap, dan kedua akun mengelola server"

# A folder that was opened and a user manager that was allowed again are noticed and repaired, without a restart.
sudo chmod 755 "/srv/apps/$APP/releases"
sudo chmod 750 "/srv/apps/$SITE/releases"
sudo systemctl unmask "user@$(id -u "app-$APP")"
health="$(sudo shiplite periksa || true)"
for app in "$APP" "$SITE"; do
  if [[ "$health" != *"Folder /srv/apps/$app/releases salah izinnya"* ]]; then fail "shiplite periksa tidak menyebut folder $app yang salah izinnya: $health"; fi
done
sudo shiplite space sync
folders_closed "space sync"
untouched "space sync"
sudo shiplite register "$NEW_SITE" > /dev/null
equals "folder release $NEW_SITE sebelum deploy pertama" "$(release_folder "$NEW_SITE")" "root:app-$NEW_SITE 750"
ok "shiplite periksa dan space sync menemukan dan memperbaiki folder yang salah izinnya"

# The new main configuration of Caddy is installed and loaded, not only copied.
sudo cmp /etc/caddy/Caddyfile "$HERE/../engine/caddy/Caddyfile" || fail "Caddyfile di server bukan Caddyfile versi ini"
# An update detects the server's address again, so it is no longer the one given to panel-deploy above.
callback_while_panel_is_down "$(sudo jq -r .ip /etc/shiplite/panel.json)"
ok "Caddyfile baru aktif: alamat kembali dari GitHub dicatat tanpa code dan state"

waiting=""
if [[ -z "$OLD_HAS_SPACES" ]]; then
  # A running app stays where it was until it is started again.
  if [[ "$(cat "/proc/${APP_PID[$APP]}/cgroup")" == *shiplite.slice* ]]; then fail "$APP sudah di dalam slice tanpa dimulai ulang"; fi
  expect 200 GET /api/usage
  equals "aplikasi yang menunggu dimulai ulang" "$(body '.pendingRestart | sort | join(" ")')" "$APP $REPO_APP $PHP_APP"
  before="$(seen_by "$APP")"
  if [[ "$before" != *"$REPO_APP"* || "$before" == *" 0" ]]; then fail "sebelum dimulai ulang $APP seharusnya masih melihat yang lain, bukan \"$before\""; fi
  waiting="$REPO_APP $PHP_APP"
fi
expect 200 POST "/api/apps/$APP/restart" '{}'
APP_PID[$APP]="$(main_pid "app@$APP")"
equals "slice $APP" "$(cut -d: -f3 "/proc/${APP_PID[$APP]}/cgroup")" "/shiplite.slice/shiplite-main.slice/app@$APP.service"
equals "yang dilihat $APP" "$(seen_by "$APP")" "$APP 0"
expect 200 GET /api/usage
equals "aplikasi yang menunggu dimulai ulang" "$(body '.pendingRestart | sort | join(" ")')" "$waiting"
expect 200 POST "/api/apps/$PHP_APP/restart" '{}'
APP_PID[$PHP_APP]="$(main_pid "app@$PHP_APP")"
equals "yang dilihat $PHP_APP" "$(seen_by "$PHP_APP")" "$PHP_APP 0"
on_old_php "dimulai ulang"
untouched "dimulai ulang"
nightly_backup "dimulai ulang"
ok "setelah dimulai ulang, $APP dan $PHP_APP tidak melihat aplikasi lain; $APP berjalan di slice ruang utama"

refused_deployment
ok "deployment yang ditolak ada di riwayat, dan panel serta shiplite explain menyebut penyebabnya"

# --------------------------------------------------------------------------------------------------------------
step "4. Kembali ke $OLD_VERSION dengan satu ruang"

go_back
untouched "kembali ke $OLD_VERSION"
if [[ -n "$OLD_HAS_DATABASES" ]]; then databases_work "kembali ke $OLD_VERSION"; fi
equals "deployment yang ditolak di panel $OLD_VERSION" "$(refused_in_panel)" "failed"
old_release_works 5555555
equals "failures.json di $OLD_VERSION" "$(failures_sum)" "$failures"
deploy_folder "$NEW_SITE" static 1313131
SITES+=("$NEW_SITE")
site_answers "deploy pertama di $OLD_VERSION"
github_works "kembali ke $OLD_VERSION"
ok "aplikasi tidak dimulai ulang oleh pemasangan; login, mulai ulang, deploy, dan GitHub bekerja di $OLD_VERSION"

# --------------------------------------------------------------------------------------------------------------
step "5. Perbarui lagi, lalu deploy aplikasi PHP"

sudo bash "$HERE/shiplite-install.sh" --file "$PACKAGE" install
new_panel_works "pembaruan kedua"
untouched "pembaruan kedua"
folders_closed "pembaruan kedua"
equals "deployment yang ditolak setelah pembaruan kedua" "$(refused_in_panel)" "failed"
# The old release deployed a version that works, so the failure is no longer open. It is still in the list.
equals "kegagalan setelah pembaruan kedua" "$(body '"\(.failure) \(.failures | map(.title) | join(", "))"')" "null Variabel belum diisi"
equals "sambungan setelah pembaruan kedua" "$(connections)" "$connection"
if [[ "$(sudo stat -c '%U:%G %a' /var/lib/shiplite/jobs)" != "root:root 700" ]]; then fail "folder pekerjaan tidak dibuat lagi"; fi
if [[ "$(systemctl is-enabled shiplite-admin.socket)" != "enabled" ]]; then fail "shiplite-admin.socket tidak diaktifkan lagi"; fi
on_old_php "pembaruan kedua"
if [[ -n "$OLD_HAS_DATABASES" ]]; then databases_work "pembaruan kedua"; fi

login "$ADMIN_USER" "$password"
if [[ -n "$OLD_HAS_RESTORE" ]]; then
  use_old_databases 1212121
  databases_work "kembali ke database sebelumnya"
fi
deploy_folder "$PHP_APP" php 1414141
remember "$PHP_APP" 1414141
on_fpm "deploy dengan versi baru"
if sudo test -e /opt/runtimes/php; then fail "FrankenPHP masih ada, padahal tidak ada lagi yang memakainya"; fi
expect 200 POST "/api/apps/$PHP_APP/rollback" "{\"confirm\":\"$PHP_APP\"}"
remember "$PHP_APP" 1212121
on_fpm "rollback ke rilis buatan $OLD_VERSION"
deploy_folder "$PHP_APP" php 1515151
remember "$PHP_APP" 1515151
untouched "pemindahan ke PHP-FPM"
nightly_backup "pemindahan ke PHP-FPM"
ok "deploy berikutnya memakai PHP-FPM, FrankenPHP tidak ada, dan rollback ke rilis buatan $OLD_VERSION berhasil"

sudo shiplite register "$STOPPED_APP" > /dev/null
deploy_folder "$STOPPED_APP" php 1616161
sudo systemctl stop "app@$STOPPED_APP"
pretend_older_php 8.6
php_pid="${APP_PID[$PHP_APP]}"
sudo shiplite runtime update php 8.6
remember "$PHP_APP" 1515151
if [[ "${APP_PID[$PHP_APP]}" == "$php_pid" ]]; then fail "$PHP_APP tidak dimulai ulang oleh runtime update"; fi
on_fpm "runtime update"
equals "$STOPPED_APP setelah runtime update" "$(systemctl show -p ActiveState --value "app@$STOPPED_APP")" "inactive"
untouched "runtime update"
find_old_php
equals "aplikasi yang disebut periksa setelah runtime update" "$OLD_PHP" ""
sudo shiplite remove "$STOPPED_APP" --purge <<< "$STOPPED_APP"
ok "runtime update php memulai ulang $PHP_APP saja; $STOPPED_APP tetap berhenti"

# --------------------------------------------------------------------------------------------------------------
step "6. Buat database dan ruang kedua, lalu kembali ke $OLD_VERSION"

if [[ -z "$OLD_HAS_DATABASES" ]]; then make_databases 1515151; fi
databases_work "ditautkan"
postgres_goes_on "ditautkan"
if [[ -z "$OLD_HAS_RESTORE" ]]; then change_databases 1515151; fi
databases_work "dipulihkan dan diganti sandinya"
ok "$PHP_APP memakai MariaDB dan PostgreSQL yang dipasang dari panel"

expect_with_code 200 POST /api/spaces "{\"name\":\"Dapur Citra\",\"member\":\"$MEMBER\"}"
space="$(body .id)"
setup="$(body .member.setup.code)"
owner=("$JAR" "$SECRET" "$LAST_STEP")
JAR="$WORK/cookies-citra.txt"
create_account "$setup" "$MEMBER" "$(random_hex 12)"
expect_with_code 200 POST /api/apps "$(jq -nc --arg name "$SPACE_APP" --argjson port "${PORT[$SPACE_APP]}" '{name: $name, port: $port, key: false}')"
deploy_here "$SPACE_APP" 8888888
equals "slice $SPACE_APP" "$(slice_of "$SPACE_APP")" "shiplite-$space.slice"
JAR="${owner[0]}" SECRET="${owner[1]}" LAST_STEP="${owner[2]}"

if [[ -n "$OLD_HAS_SPACES" ]]; then
  APPS+=("$SPACE_APP")
else
  # Steps 2 and 3 of engine/README.md section 8: freeze the space, then delete the account of its member, because the old
  # release gives every account all power. A last member first has to leave the space, on its page.
  sudo shiplite space freeze "Dapur Citra"
  expect 200 GET /api/users
  member_id="$(body ".[] | select(.username == \"$MEMBER\") | .id")"
  expect_with_code 200 DELETE "/api/spaces/$space/members/$member_id" '{}'
  expect_with_code 200 DELETE "/api/users/$member_id" '{}'
  equals "$SPACE_APP dibekukan" "$(unit_state "$SPACE_APP")" "inactive,disabled"
  frozen_state="$(sudo sha256sum /etc/shiplite/spaces.json "/var/lib/shiplite/spaces/$space/freeze.json")"
fi
go_back
untouched "kembali ke $OLD_VERSION"
databases_work "kembali ke $OLD_VERSION"
old_release_works 6666666
sudo systemctl restart postgresql mariadb
service_pids="$(database_services)"
wait_until 30 "database setelah layanannya dimulai ulang di $OLD_VERSION" curl -fsS --max-time 5 -o /dev/null "http://127.0.0.1:${PORT[$PHP_APP]}/data"
databases_work "layanannya dimulai ulang di $OLD_VERSION"
# Its unit names only its own release and the PHP of the system, so it does not need the version that made it.
expect 200 POST "/api/apps/$PHP_APP/restart" '{}'
if [[ "$(main_pid "app@$PHP_APP")" == "${APP_PID[$PHP_APP]}" ]]; then fail "$PHP_APP tidak dimulai ulang di $OLD_VERSION"; fi
wait_until 30 "$PHP_APP setelah dimulai ulang di $OLD_VERSION" curl -fsS --max-time 5 -o /dev/null "http://127.0.0.1:${PORT[$PHP_APP]}/health"
remember "$PHP_APP" 1515151
on_fpm "dimulai ulang di $OLD_VERSION"
databases_work "dimulai ulang di $OLD_VERSION"
ok "$PHP_APP tetap berjalan dengan PHP-FPM dan kedua databasenya di $OLD_VERSION, juga sesudah dimulai ulang"
expect 200 GET /api/users
if [[ -n "$OLD_HAS_SPACES" ]]; then
  equals "akun di $OLD_VERSION" "$(body 'map(.username) | sort | join(" ")')" "$MEMBER $ADMIN_USER $SECOND_USER"
  ok "kedua ruang bekerja di $OLD_VERSION"
else
  equals "akun di $OLD_VERSION" "$(body 'map(.username) | sort | join(" ")')" "$ADMIN_USER $SECOND_USER"
  equals "$SPACE_APP di $OLD_VERSION" "$(unit_state "$SPACE_APP")" "inactive,disabled"
  equals "berkas ruang di $OLD_VERSION" "$(sudo sha256sum /etc/shiplite/spaces.json "/var/lib/shiplite/spaces/$space/freeze.json")" "$frozen_state"
  ok "ruang utama bekerja di $OLD_VERSION; $SPACE_APP tetap berhenti dan akun anggotanya tidak ada"
fi

# --------------------------------------------------------------------------------------------------------------
step "7. Perbarui sekali lagi"

sudo bash "$HERE/shiplite-install.sh" --file "$PACKAGE" install
new_panel_works "pembaruan ketiga"
untouched "pembaruan ketiga"
folders_closed "pembaruan ketiga"
on_fpm "pembaruan ketiga"
if sudo test -e /opt/runtimes/php; then fail "FrankenPHP yang dipasang lagi oleh $OLD_VERSION tidak dihapus oleh pembaruan"; fi
databases_work "pembaruan ketiga"
login "$ADMIN_USER" "$password"
deploy_app 9999999
expect 200 GET /api/databases
equals "database di panel setelah pembaruan ketiga" "$(body '[.databases[] | "\(.engine) \(.name) \(.links[].app) \(.bytes > 0)"] | sort | join(", ")')" \
  "mariadb notes $PHP_APP true, postgres visits $PHP_APP true"
equals "database sebelumnya di panel setelah pembaruan ketiga" "$(body '[.databases[] | "\(.name): \(.previous | map(.database) | join(","))"] | sort | join("; ")')" "$databases_before"
for id in $(body '.databases[].id'); do
  expect 200 POST "/api/databases/$id/test" '{}'
  equals "tes koneksi setelah pembaruan ketiga" "$(body '[.steps[].ok] | join(" ")')" "true true true true true"
done
deploy_folder "$PHP_APP" php 1717171
remember "$PHP_APP" 1717171
databases_work "deploy sesudah pembaruan ketiga"
equals "sambungan setelah pembaruan ketiga" "$(connections)" "$connection"
github_works "pembaruan ketiga"
nightly_backup "pembaruan ketiga"
databases_backed_up "pembaruan ketiga"
databases_work "backup malam setelah pembaruan ketiga"
expect 200 GET "/api/apps/$REPO_APP/github"
equals "pull request setelah pembaruan ketiga" "$(body .pull.url)" "$pull"
expect 200 GET /api/spaces
equals "ruang kedua" "$(body ".spaces[] | select(.id == \"$space\") | \"\(.frozen) \(.apps | map(.name) | join(\",\"))\"")" "$([[ -z "$OLD_HAS_SPACES" ]] && echo true || echo false) $SPACE_APP"
expect 404 GET "/api/apps/$SPACE_APP"
if [[ -z "$OLD_HAS_SPACES" ]]; then
  expect_with_code 200 POST "/api/spaces/$space/unfreeze" '{}'
  job_ends "pencairan ruang" ok
fi
equals "release $SPACE_APP di ruangnya" "$(release_of "$SPACE_APP")" "${APP_RELEASE[$SPACE_APP]}"
equals "slice $SPACE_APP" "$(slice_of "$SPACE_APP") $(unit_state "$SPACE_APP")" "shiplite-$space.slice active,enabled"
ok "sambungan, repositori, dan ruang kedua masih ada; $SPACE_APP berjalan"

# --------------------------------------------------------------------------------------------------------------
step "8. Dua aplikasi di satu domain, kembali ke $OLD_VERSION, lalu perbarui"

if [[ -z "$OLD_HAS_SPACES" ]]; then
  ok "dilewati: $OLD_VERSION tidak mengenal ruang, dan ruang kedua sudah dicairkan"
else
  for app in shared-api shared-web; do
    sudo shiplite register "$app" > /dev/null
    if [[ "$app" == "shared-web" ]]; then
      if deploy_shared "$app" 1010101; then fail "$app mendapat sebagian domain shared-api tanpa izin"; fi
      sudo shiplite domain-share "$app" shared.example.test
    fi
    deploy_shared "$app" 1010101 || fail "deploy $app: $(cat "$WORK/$app.txt")"
    remember "$app" 1010101
    APPS+=("$app")
  done
  shared_domain_works "deploy pertama"
  go_back
  untouched "kembali ke $OLD_VERSION dengan domain bersama"
  shared_domain_works "kembali ke $OLD_VERSION"
  for app in shared-api shared-web; do
    sudo systemctl restart "app@$app"
    wait_until 30 "$app setelah dimulai ulang di $OLD_VERSION" curl -fsS --max-time 5 -o /dev/null "http://127.0.0.1:${PORT[$app]}/health"
    remember "$app" 1010101
    if deploy_shared "$app" 2020202; then fail "$OLD_VERSION menerima $app, padahal domainnya dipakai bersama: $(cat "$WORK/$app.txt")"; fi
    # It may only be refused by Caddy, after the service was started again with the new version; then the old one is back.
    wait_until 30 "$app setelah deploy yang ditolak $OLD_VERSION" curl -fsS --max-time 5 -o /dev/null "http://127.0.0.1:${PORT[$app]}/health"
    remember "$app" 1010101
    HISTORY[$app]="$(sudo jq -c '.history | map({at, sha, result})' "/srv/apps/$app/state.json")"
  done
  untouched "deploy yang ditolak $OLD_VERSION"
  shared_domain_works "deploy yang ditolak $OLD_VERSION"
  deploy_here "$REPO_APP" 3030303
  shared_domain_works "deploy aplikasi lain di $OLD_VERSION"
  sudo bash "$HERE/shiplite-install.sh" --file "$PACKAGE" install
  new_panel_works "pembaruan keempat"
  untouched "pembaruan keempat"
  shared_domain_works "pembaruan keempat"
  for app in shared-api shared-web; do
    deploy_shared "$app" 4040404 || fail "deploy $app setelah pembaruan keempat: $(cat "$WORK/$app.txt")"
    remember "$app" 4040404
    shared_domain_works "deploy $app setelah pembaruan keempat"
  done
  ok "domain bersama tetap dijawab di $OLD_VERSION, dan dapat diperbarui lagi sesudahnya"
fi

printf '\n✓ e2e pembaruan lolos\n'

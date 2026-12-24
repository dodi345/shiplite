#!/usr/bin/env bash
# End-to-end test of databases, through the panel's HTTP routes, on Ubuntu with real systemd, Caddy, SSH, PostgreSQL,
# MariaDB and MySQL. GitHub is the fake in e2e/github.mjs, and its build machine (e2e/runner/) builds both apps. Used by the
# database-test job in .github/workflows/ci.yml, from the checkout, after Shiplite and the panel are installed.
#
#   1      a new server has no database service; the client programs for a test are installed when they are missing
#   2      both services are installed from the panel and answer on this server only
#   3-4    Laravel with MariaDB and Node with PostgreSQL, from the repository to a page with data from the database
#   5      variables of a database cannot be changed as variables of the app
#   6      "Pakai yang sudah ada": a PostgreSQL that is not Shiplite's, on another port; a wrong password
#   7      a second space: its own database, moving a linked app, removing a space that has a database
#   8      both services are away for 50 seconds, and the apps come back by themselves
#   9      kill -9 while a database is made, on both services: the nightly run leaves nothing of it
#   10     unlink, remove, and take the services off the server
#   11     MySQL from Ubuntu's package, connected by its address
#   12     no password in journald, job records, logs, the panel's database, process arguments, or the output of this script
#
#   E2E_RUNNER_IMAGE=<image>     built from release/e2e/runner; this script starts the build machine
#   E2E_RUNNER_EXTERNAL=<folder> instead: a build machine started elsewhere uses the control socket in this folder
#
# Installs and removes database servers with everything in them: only for a server that is thrown away afterwards. Needs
# sudo, curl, jq, git, node 24, python3-yaml, and a server without PostgreSQL, MariaDB and MySQL.
set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
E2E_NAME="e2e database"
# shellcheck source=release/e2e-lib.sh
. "$HERE/e2e-lib.sh"
# shellcheck source=release/e2e-github-lib.sh
. "$HERE/e2e-github-lib.sh"

PANEL_SCHEME="http"
PANEL_HOST="localhost:4600"
# Linking restarts the app and waits until it is healthy, or has its old variables back.
CURL_MAX_TIME=150
SERVER_IP="203.0.113.10" # the address given to panel-deploy; RFC 5737, so it exists on this machine only
CADDY_OPTIONS="/etc/caddy/global.d/90-ci.caddy"
CADDY_ROOT="/var/lib/caddy/.local/share/caddy/pki/authorities/local/root.crt"
SITE_CA="$WORK/caddy-root.crt"
DATABASES="/etc/shiplite/databases.json"
OWN_UNIT="ci-own-postgres" # a PostgreSQL that somebody else runs, as in a container
OWN_DIR="/var/lib/$OWN_UNIT"
OWN_PORT=5433
OUTAGE=50
BUILD_WAIT=600
PROCESSES="$WORK/processes.txt"
OUTPUT="$WORK/output.txt"
GITHUB="${E2E_RUNNER_EXTERNAL:-$WORK/github}"
STARTED="@$(date +%s)"
WATCH_PID=""
RUNNER_PID=""
ADDRESS_ADDED=""

SHOP="toko"     # Laravel, with MariaDB
ARCHIVE="arsip" # Node, with PostgreSQL
APPS=("$SHOP" "$ARCHIVE")
declare -A FOLDER=([toko]=laravel-mysql [arsip]=node-postgres)
# laravel/laravel v12.12.2, with the lock files in e2e/repos/laravel-12, as in e2e-github.sh.
LARAVEL_COMMIT="945f4e5a9fd3695dc0ee512f497c650fb82cfbb8"
LARAVEL_VARIABLES='[
  {"name":"DB_CONNECTION","part":"connection","scheme":"mysql"}, {"name":"DB_HOST","part":"host"}, {"name":"DB_PORT","part":"port"},
  {"name":"DB_DATABASE","part":"database"}, {"name":"DB_USERNAME","part":"user"}, {"name":"DB_PASSWORD","part":"password"}]'
declare -A REPO_ID=() PORT=() DATABASE_ID=() ACCOUNT_SECRET=() ACCOUNT_STEP=() UNLOCKED=()
ACCOUNT=""

# Everything this script says is kept, for the search for passwords at the end.
exec > >(tee "$OUTPUT") 2>&1

database_cleanup() {
  if [[ -n "$WATCH_PID" ]]; then sudo pkill -TERM -f 'secrets\.mjs watch' || true; fi
  # The build machine removes its containers, which hold deploy keys, before it ends.
  if [[ -n "$RUNNER_PID" ]]; then
    kill "$RUNNER_PID" 2> /dev/null || true
    wait "$RUNNER_PID" || true
  fi
  stop_github
  sudo systemctl stop "$OWN_UNIT" 2> /dev/null || true
  sudo rm -rf -- "$OWN_DIR"
  if [[ -n "$ADDRESS_ADDED" ]]; then sudo ip address del "$SERVER_IP/32" dev lo || true; fi
  if sudo test -e "$CADDY_OPTIONS"; then
    sudo rm -f -- "$CADDY_OPTIONS"
    sudo systemctl reload caddy || true
  fi
  sudo rm -f -- "$PROCESSES"
  e2e_cleanup
}
trap database_cleanup EXIT

# Called by fail, which hides the secrets of this test in the output.
diagnose() {
  local log
  collect_secrets 2> /dev/null || true
  collect_passwords || true
  echo "--- last answer of the panel (HTTP $CODE): $(head -c 2000 "$BODY") $(cat "$CURL_ERROR")"
  for log in "$GITHUB"/run-*.log; do
    if [[ -f "$log" ]]; then echo "--- $log"; tail -n 40 "$log"; fi
  done
  sudo systemctl list-units --all --no-pager --no-legend 'app@*' 'shiplite-*' 'postgresql*' 'mariadb*' 'mysql*' "$OWN_UNIT*"
  sudo journalctl --since="$STARTED" --no-pager -n 60 -t shiplite-agent -t shiplite-job -t shiplite-backup
  sudo journalctl --since="$STARTED" --no-pager -n 60 -u 'app@*'
  if [[ -n "$JOB" ]]; then sudo sh -c 'cat "$1"/job.json; tail -c 4000 "$1"/log.*' sh "/var/lib/shiplite/jobs/$JOB"; fi
}

# ---- The panel ---------------------------------------------------------------------------------------------------------

# From here on this account sits at the panel; a 2FA code is accepted once per account, so several save time. With a second
# argument every request names that space, as the pages do for someone who is in more than one.
as() {
  if [[ -n "$ACCOUNT" ]]; then ACCOUNT_STEP[$ACCOUNT]="$LAST_STEP"; fi
  ACCOUNT="$1"
  JAR="$WORK/cookies-$1.txt"
  SECRET="${ACCOUNT_SECRET[$1]:-}"
  LAST_STEP="${ACCOUNT_STEP[$1]:-0}"
  CURL_DOOR=()
  if [[ -n "${2:-}" ]]; then CURL_DOOR=(-H "X-Space: $2"); fi
}

# Arguments: name, setup code.
new_account() {
  as "$1"
  if [[ -z "$2" ]]; then fail "no setup code for the panel account $1"; fi
  create_account "$2" "$1" "$(random_hex 12)"
  ACCOUNT_SECRET[$1]="$SECRET"
}

# A request that has to be refused with this reason. Arguments: text of the reason, method, path, JSON.
refused() {
  local reason="$1"
  shift
  call "$@"
  if [[ "$CODE" != 4?? && "$CODE" != 502 ]]; then fail "$1 $2 answers $CODE, expected a refusal"; fi
  if [[ "$(body '.error // empty')" != *"$reason"* ]]; then fail "$1 $2 is refused for another reason: $(body '.error // empty')"; fi
}

# The same with a new 2FA code in the JSON.
refused_with_code() {
  next_totp
  refused "$1" "$2" "$3" "$(E2E_TOTP="$TOTP" jq -c '. + {code: env.E2E_TOTP}' <<< "$4")"
}

# The panel lets this account write variables of an app for ten minutes after a code. Argument: app.
unlock() {
  if (($(date +%s) < ${UNLOCKED[$ACCOUNT $1]:-0})); then return 0; fi
  expect_with_code 200 POST /api/unlock "{\"app\":\"$1\"}"
  UNLOCKED[$ACCOUNT $1]=$(($(date +%s) + 480))
}

# ---- Databases ---------------------------------------------------------------------------------------------------------

# The passwords the engine has now, for redact and for the search at the end. A database that is gone stays on the list.
collect_passwords() {
  local password
  while read -r password; do
    if ! cut -f2 "$SECRETS" | grep -xF -f <(printf '%s' "$password" | base64 -w0) > /dev/null; then add_secret "password of a database" "$password"; fi
  done < <(sudo find /etc/shiplite -name databases.json -exec cat {} + \
    | jq -r '.databases[] | (.connection, .pending, .previous[].connection) | select(. != null) | .password')
}

# What the engine has written down about a database of the main space. Arguments: name, jq filter.
record() {
  sudo cat "$DATABASES" | jq -r --arg name "$1" ".databases[] | select(.name == \$name) | $2"
}

# Both services as a member sees them: "postgres=<state>/<product>/<running> mariadb=…".
services() {
  expect 200 GET /api/databases
  body '[.services[] | "\(.engine)=\(.state)/\(.product)/\(.running)"] | join(" ")'
}

# Steps of the last test of a connection: "address=true port=true login=false".
steps() {
  body '[.steps[] | "\(.step)=\(.ok)"] | join(" ")'
}
ALL_STEPS="address=true port=true login=true database=true create-table=true"

# SQL as administrator, on standard input. Values that come back are separated by "|".
postgres_admin() {
  sudo -u postgres psql -XqAt -v ON_ERROR_STOP=1 -d postgres
}
mariadb_admin() {
  sudo mariadb -N | tr '\t' '|'
}

# Databases and users that Shiplite made, as the services themselves know them.
on_the_services() {
  {
    echo "SELECT datname FROM pg_database WHERE datname NOT IN ('postgres', 'template0', 'template1') ORDER BY 1;
      SELECT 'user' FROM pg_roles WHERE rolname LIKE 'u\_%';" | postgres_admin
    echo "SELECT schema_name FROM information_schema.schemata
        WHERE schema_name NOT IN ('mysql', 'sys', 'information_schema', 'performance_schema') ORDER BY 1;
      SELECT 'user' FROM mysql.user WHERE User LIKE 'u\_%' GROUP BY User;" | mariadb_admin
  } | paste -sd' '
}

# What an app answers from its database: "<name of the database> <notes>". Arguments: app, path.
data() {
  curl -fsS --max-time 20 "http://127.0.0.1:${PORT[$1]}$2" > "$WORK/data.json" || return 1
  jq -r 'if . == null then "none" else "\(.name) \(.notes | join(","))" end' "$WORK/data.json"
}

# The database server that gave the last answer of `data`. Arguments: app, pattern of its version.
server_is() {
  local server
  server="$(jq -r .server "$WORK/data.json")"
  if [[ ! "$server" =~ $2 ]]; then fail "$1 uses another database server: $server"; fi
}

# Arguments: app, expected answer.
answers() {
  [[ "$(data "$1" /data 2> /dev/null)" == "$2" ]]
}

env_hash() {
  sudo sha256sum "/srv/apps/$1/shared/.env" | cut -d' ' -f1
}

# How many variables of an app have a name that starts like this. Arguments: app, pattern.
variables_like() {
  sudo awk -v start="^($2)" '$0 ~ start { n++ } END { print n + 0 }' "/srv/apps/$1/shared/.env"
}

# The unit setting that an app has only while it is linked to a database.
database_unit() {
  if sudo test -e "/etc/systemd/system/app@$1.service.d/30-database.conf"; then echo linked; else echo none; fi
}

# ---- Apps from a repository --------------------------------------------------------------------------------------------

run_ended() {
  github state <<< '{}' | jq -e --argjson id "$1" 'any(.repos[].runs[]; .id == $id and .status == "completed")' > /dev/null
}

# From the repository to the page: the proposal, its database, the variables, the pull request, the build. Arguments: app,
# service, command that is run before each version (JSON), other variables (JSON).
add_app() {
  local app="$1" engine="$2" release="$3" values="$4" id="${REPO_ID[$1]}" proposal suggested manifest name answer run runtime variables

  expect 200 GET "/api/github/repos/$id"
  proposal="$(cat "$BODY")"
  suggested="$(jq -c .database <<< "$proposal")"
  equals "$app: database in the proposal" "$(jq -r '"\(.engine) \(.name)"' <<< "$suggested")" "${engine/mariadb/mysql} $app"
  runtime="$(jq -r '.manifest | "\(.type) \(.[.type])"' <<< "$proposal")"
  expect 200 GET /api/runtimes
  if [[ "$(body "any(.installed[]; \"\\(.lang) \\(.version)\" == \"$runtime\")")" != "true" ]]; then
    expect 200 POST /api/runtimes "{\"action\":\"add\",\"lang\":\"${runtime% *}\",\"version\":\"${runtime#* }\"}"
    job_ends "runtime $runtime" ok 600
  fi

  manifest="$(jq -c --arg name "$app" --argjson release "$release" \
    '.manifest + {name: $name, domains: ["\($name).example.test"]} + (if $release == null then {} else {release: $release} end)' <<< "$proposal")"
  expect 200 POST /api/manifest/check "$(jq -c '{manifest: .}' <<< "$manifest")"
  equals "$app: proposal" "$(body '.problems | join("; ")')" ""
  PORT[$app]="$(body .port)"
  manifest="$(jq -c --argjson port "${PORT[$app]}" '.port = $port' <<< "$manifest")"
  expect_with_code 200 POST /api/apps "$(jq -c --arg name "$app" --argjson port "${PORT[$app]}" '{
    name: $name, port: $port, key: false, dns: {domain: "\($name).example.test", mode: "manual"},
    origin: {language, framework, repo}}' <<< "$proposal")"
  UNLOCKED[$ACCOUNT $app]=$(($(date +%s) + 480))

  # The database comes before the variables, and is tested before the pull request.
  expect 200 GET "/api/databases/name?engine=$engine&name=$app"
  name="$(body .database)"
  equals "$app: name of the database" "$name" "$app"
  variables="$(jq -c .variables <<< "$suggested")"
  expect 200 POST /api/databases "$(jq -nc --arg engine "$engine" --arg name "$app" --argjson variables "$variables" \
    '{engine: $engine, name: $name, app: $name, variables: $variables}')"
  DATABASE_ID[$app]="$(body .database.id)"
  collect_passwords
  equals "$app: database" "$(body '.database | "\(.origin) \(.engine) \(.host) \(.database) \(.local) \(.connectionLimit) \(.links | map(.app) | join(","))"')" \
    "created $engine 127.0.0.1 $app true 15 $app"
  if grep -qiF password <<< "$(body '.database | keys | join(" ")')"; then fail "$app: the answer has a password"; fi
  expect 200 POST "/api/databases/${DATABASE_ID[$app]}/test" '{}'
  equals "$app: test of the connection" "$(steps) $(body .server.product)" "$ALL_STEPS $engine"
  if [[ "$values" != "{}" ]]; then expect 200 PUT "/api/apps/$app/env" "$(jq -c '{values: .}' <<< "$values")"; fi
  equals "$app: variables of the database" "$(sudo sed -nE 's/^([A-Z0-9_]+)=.*/\1/p' "/srv/apps/$app/shared/.env" | sort | paste -sd' ')" \
    "$(jq -r --argjson linked "$variables" '[$linked[].name] + keys | sort | join(" ")' <<< "$values")"

  expect_with_code 200 POST "/api/apps/$app/github" "$(jq -c --argjson repo "$id" '{repo: $repo, manifest: .}' <<< "$manifest")"
  job_ends "$app: github-setup" ok
  answer="$(github merge <<< "{\"repo\":\"$app\"}")" || fail "$app: the pull request cannot be merged"
  run="$(jq -r .run <<< "$answer")"
  wait_until "$BUILD_WAIT" "build of $app" run_ended "$run"
  expect 200 GET "/api/apps/$app/github"
  equals "$app: build and deployment" "$(body '"\(.pull.state) \(.run.status) \(.run.step)"')" "merged ok null"
}

# --------------------------------------------------------------------------------------------------------------
step "1. A new server has no database service"

sudo node "$HERE/e2e/secrets.mjs" watch "$PROCESSES" &
WATCH_PID=$!
wait_panel_ok /api/health || fail "the panel does not answer at http://localhost:4600"
equals "address of the server" "$(sudo jq -r .ip /etc/shiplite/panel.json)" "$SERVER_IP"
new_account owner "$(sudo shiplite panel-setup-code | setup_code)"
for account in helper reader; do new_account "$account" "$(sudo shiplite panel-user add "$account" | setup_code)"; done

as owner
equals "services" "$(services)" "postgres=absent/postgres/false mariadb=absent/mariadb/false"
equals "databases" "$(body '.databases | length')" "0"
if sudo test -e "$DATABASES"; then fail "a new server has a list of databases"; fi

# A test needs the client programs. They come from Ubuntu, without the service.
nobody='{"connection":{"engine":"postgres","host":"127.0.0.1","port":5432,"database":"x","user":"x","password":"tidak-dipakai","tls":"off","ca":null,"options":""}}'
expect 200 POST /api/databases/test "$nobody"
equals "test without client programs" "$(cat "$BODY")" '{"missing":"postgresql-client-16"}'
expect 200 POST /api/databases/tools '{"tool":"postgresql-client-16"}'
job_ends "client programs" ok 300
expect 200 POST /api/databases/test "$nobody"
equals "test without a service" "$(steps)" "address=true port=false"
equals "services after that" "$(services)" "postgres=absent/postgres/false mariadb=absent/mariadb/false"
ok "nothing is installed, and the test of a connection says at which step it stops"

# --------------------------------------------------------------------------------------------------------------
step "2. Install both services"

for engine in postgres mariadb; do
  expect 200 GET /api/databases/overview
  estimate="$(jq -c --arg engine "$engine" '.services[] | select(.engine == $engine) | .estimate' "$BODY")"
  echo "  RAM with $engine: $(jq -r '"\(.availableMb) MB available, about \(.afterMb) MB after it"' <<< "$estimate")"
  expect 200 POST "/api/databases/services/$engine/install" "$(jq -c '{consent: .needsConsent}' <<< "$estimate")"
  job_ends "installation of $engine" ok 600
done
equals "services" "$(services)" "postgres=ours/postgres/true mariadb=ours/mariadb/true"
# Exactly these addresses, so a service that listens nowhere is no proof either. Not every machine has ::1.
equals "addresses of the services" "$(sudo ss -Hltn 'sport = :5432 or sport = :3306' | awk '$4 !~ /^\[::1\]:/ { print $4 }' | sort | paste -sd' ')" \
  "127.0.0.1:3306 127.0.0.1:5432"
equals "what is on them" "$(on_the_services)" ""
ok "PostgreSQL and MariaDB run, and only this server can reach them"

# --------------------------------------------------------------------------------------------------------------
step "3. Laravel with MariaDB"

start_github
if [[ -z "${E2E_RUNNER_EXTERNAL:-}" ]]; then
  node "$HERE/e2e/runner/runner.mjs" "$GITHUB" "${E2E_RUNNER_IMAGE:?set E2E_RUNNER_IMAGE}" host > "$WORK/runner.txt" 2>&1 &
  RUNNER_PID=$!
fi
# Certificates from Caddy's own authority, and the server's address on this machine: as in e2e-github.sh.
sudo mkdir -p "$(dirname "$CADDY_OPTIONS")"
echo local_certs | sudo tee "$CADDY_OPTIONS" > /dev/null
sudo systemctl reload caddy
if [[ -z "$(ip -o address show dev lo to "$SERVER_IP/32")" ]]; then
  sudo ip address add "$SERVER_IP/32" dev lo
  ADDRESS_ADDED=1
fi
connect_github
git init -q "$WORK/$SHOP"
git -C "$WORK/$SHOP" fetch -q --depth 1 https://github.com/laravel/laravel "$LARAVEL_COMMIT"
git -C "$WORK/$SHOP" checkout -q FETCH_HEAD
cp -R "$HERE/e2e/repos/laravel-12/." "$HERE/e2e/repos/${FOLDER[$SHOP]}/." "$WORK/$SHOP/"
cp -R "$HERE/e2e/repos/${FOLDER[$ARCHIVE]}" "$WORK/$ARCHIVE"
for app in "${APPS[@]}"; do REPO_ID[$app]="$(github repo <<< "{\"name\":\"$app\",\"folder\":\"$WORK/$app\"}" | jq -r .id)"; done
github install <<< "{\"repos\":[\"$SHOP\",\"$ARCHIVE\"]}" > /dev/null
expect 200 POST /api/connections/github/test

as helper
laravel_key="base64:$(head -c 32 /dev/urandom | base64 -w0)"
add_secret "APP_KEY of Laravel" "$laravel_key"
add_app "$SHOP" mariadb '["php","artisan","migrate","--force"]' "$(E2E_KEY="$laravel_key" jq -nc '{APP_KEY: env.E2E_KEY, LOG_CHANNEL: "stderr"}')"
# shellcheck disable=SC2024 # a file of this user, on purpose without sudo
sudo cat "$CADDY_ROOT" > "$SITE_CA"
# The front page keeps the session of its visitor in the database.
site_get "$SHOP.example.test" / -f -o "$WORK/page.html" || fail "$SHOP does not answer through Caddy"
problem="$(node "$HERE/e2e/page.mjs" Laravel < "$WORK/page.html")" || fail "$SHOP: $problem"
equals "$SHOP: a note" "$(data "$SHOP" /add/kopi)" "$SHOP kopi"
server_is "$SHOP" '^10\.11\..*-MariaDB'
equals "sessions in the database" "$(echo "SELECT count(*) > 0 FROM $SHOP.sessions;" | mariadb_admin)" "1"
ok "$SHOP: migrated by its first deployment, and its page comes from MariaDB"

# --------------------------------------------------------------------------------------------------------------
step "4. Node with PostgreSQL"

as owner
add_app "$ARCHIVE" postgres null '{}'
equals "$ARCHIVE: a note" "$(data "$ARCHIVE" /add/surat)" "$ARCHIVE surat"
server_is "$ARCHIVE" '^PostgreSQL 16\.'
for app in "${APPS[@]}"; do equals "$app: unit" "$(database_unit "$app")" "linked"; done
equals "what is on the services" "$(on_the_services)" "$ARCHIVE user $SHOP user"

expect_with_code 200 POST "/api/databases/${DATABASE_ID[$ARCHIVE]}/reveal" '{}'
equals "address that is shown" "$(jq -r .url "$BODY" | sha256sum)" "$(sudo sed -n 's/^DATABASE_URL=//p' "/srv/apps/$ARCHIVE/shared/.env" | tr -d "\"'" | sha256sum)"
: > "$BODY"
expect 200 GET "/api/databases/${DATABASE_ID[$ARCHIVE]}"
equals "size and connections" "$(body '"\(.bytes > 1000000) \(.connections)"')" "true 1"
ok "$ARCHIVE: its page comes from PostgreSQL"

# --------------------------------------------------------------------------------------------------------------
step "5. Variables of a database are locked"

as helper
before="$(env_hash "$SHOP") $(main_pid "app@$SHOP")"
unlock "$SHOP"
refused "variabel DB_HOST diatur oleh database \"$SHOP\"; ubah di halaman Database" PUT "/api/apps/$SHOP/env" '{"values":{"APP_NAME":"Lain","DB_HOST":"192.0.2.7"}}'
refused "variabel DB_PASSWORD diatur oleh database \"$SHOP\"; ubah di halaman Database" DELETE "/api/apps/$SHOP/env/DB_PASSWORD"
equals "$SHOP after two refusals" "$(env_hash "$SHOP") $(main_pid "app@$SHOP")" "$before"
expect 200 GET "/api/apps/$SHOP/env"
equals "variables that the panel shows as locked" "$(body '.locked | to_entries | map("\(.key)=\(.value.name)") | sort | join(" ")')" \
  "DB_CONNECTION=$SHOP DB_DATABASE=$SHOP DB_HOST=$SHOP DB_PASSWORD=$SHOP DB_PORT=$SHOP DB_USERNAME=$SHOP"
expect 200 PUT "/api/apps/$SHOP/env" '{"values":{"APP_NAME":"Toko Uji"}}'
equals "an ordinary variable" "$(body .restart.ok)" "true"
equals "$SHOP after a restart" "$(data "$SHOP" /data)" "$SHOP kopi"
ok "the panel refuses them by name, also beside an ordinary one, and nothing changes"

# --------------------------------------------------------------------------------------------------------------
step "6. A PostgreSQL that is not Shiplite's"

# As the image of PostgreSQL for Docker does it: a server of its own, an own administrator, and only a port to reach it by.
own_password="s4ndi@gudang:/%+$(random_hex 8)"
own_encoded="$(E2E_VALUE="$own_password" jq -nr 'env.E2E_VALUE | @uri')"
add_secret "password of the other PostgreSQL" "$own_password"
add_secret "password of the other PostgreSQL in an address" "$own_encoded"
sudo install -d -o postgres -g postgres -m 700 "$OWN_DIR"
sudo -u postgres sh -c 'umask 077; cat > "$1/password"' sh "$OWN_DIR" <<< "$own_password"
sudo -u postgres /usr/lib/postgresql/16/bin/initdb -D "$OWN_DIR/data" -U gudang -A scram-sha-256 --pwfile="$OWN_DIR/password" > /dev/null
sudo systemd-run --quiet --collect --unit="$OWN_UNIT" --property=User=postgres --property=RuntimeDirectory="$OWN_UNIT" \
  /usr/lib/postgresql/16/bin/postgres -D "$OWN_DIR/data" -p "$OWN_PORT" -k "/run/$OWN_UNIT" -c listen_addresses=127.0.0.1
own_sql() {
  PGPASSWORD="$own_password" psql -XqAt -v ON_ERROR_STOP=1 -h 127.0.0.1 -p "$OWN_PORT" -U gudang -d "$1"
}
own_ready() { own_sql postgres <<< 'SELECT 1' > /dev/null 2>&1; }
wait_until 30 "the other PostgreSQL" own_ready
own_sql postgres <<< 'CREATE DATABASE gudang'
own_sql gudang <<< "CREATE TABLE notes (id serial PRIMARY KEY, text text NOT NULL); INSERT INTO notes (text) VALUES ('barang lama');"

as owner
# Arguments: password as it stands in an address, more fields.
own_connection() {
  E2E_URL="postgresql://gudang:$1@127.0.0.1:$OWN_PORT/gudang" jq -nc --argjson more "${2:-"{}"}" '{connection: {url: env.E2E_URL, tls: "off"}} + $more'
}
wrong="sandi-salah-$(random_hex 8)"
add_secret "wrong password" "$wrong"
expect 200 POST /api/databases/test "$(own_connection "$wrong")"
equals "test with a wrong password" "$(steps)" "address=true port=true login=false"
echo "  $(body '.steps[-1].problem' | redact)"
expect 200 POST /api/databases/test "$(own_connection "$own_encoded")"
equals "test with the right password" "$(steps) $(body '"\(.server.product) \(.encrypted)"')" "$ALL_STEPS postgres false"

link='{"name":"gudang","backup":false,"app":"arsip","variables":[{"name":"DATABASE_URL","part":"url"}],"replace":true}'
unlock "$ARCHIVE"
refused "variabel DATABASE_URL diatur oleh database \"$ARCHIVE\"" POST /api/databases/connect "$(own_connection "$own_encoded" "$link")"
before="$(env_hash "$ARCHIVE") $(main_pid "app@$ARCHIVE")"
expect 200 DELETE "/api/databases/${DATABASE_ID[$ARCHIVE]}/links/$ARCHIVE" '{"keepValues":true}'
equals "$ARCHIVE after unlinking with its values" "$(env_hash "$ARCHIVE") $(main_pid "app@$ARCHIVE") $(database_unit "$ARCHIVE")" "$before none"

refused "variabel ini sudah berisi nilai lain di aplikasi \"$ARCHIVE\": DATABASE_URL" POST /api/databases/connect \
  "$(own_connection "$own_encoded" "$(jq -c 'del(.replace)' <<< "$link")")"
# With a password that does not work the app does not start, and gets back what it had.
expect 200 POST /api/databases/connect "$(own_connection "$wrong" "$link")"
equals "linking with a wrong password" "$(body '"\(.restart.ok) \(.restart.reverted) \(.database.links | length)"')" "false true 0"
expect 200 POST "/api/databases/$(body .database.id)/forget" '{}'
equals "$ARCHIVE after that" "$(env_hash "$ARCHIVE") $(data "$ARCHIVE" /data)" "${before% *} $ARCHIVE surat"

expect 200 POST /api/databases/connect "$(own_connection "$own_encoded" "$link")"
DATABASE_ID[gudang]="$(body .database.id)"
collect_passwords
equals "the other database" "$(body '"\(.restart.ok) \(.database.origin) \(.database.local) \(.database.bytes)"')" "true connected true null"
equals "$ARCHIVE with the other database" "$(data "$ARCHIVE" /add/kiriman)" "gudang barang lama,kiriman"

# Back to its own.
refused "masih dipakai aplikasi $ARCHIVE" POST "/api/databases/${DATABASE_ID[gudang]}/forget"
expect 200 DELETE "/api/databases/${DATABASE_ID[gudang]}/links/$ARCHIVE" '{"keepValues":false}'
equals "$ARCHIVE without a database" "$(body .restart.ok) $(data "$ARCHIVE" /data) $(variables_like "$ARCHIVE" DATABASE)" "true none 0"
expect 200 POST "/api/databases/${DATABASE_ID[gudang]}/forget" '{}'
equals "the other database after Shiplite forgot it" "$(own_sql gudang <<< 'SELECT count(*) FROM notes')" "2"
sudo systemctl stop "$OWN_UNIT"
expect 200 POST "/api/databases/${DATABASE_ID[$ARCHIVE]}/links" '{"app":"arsip","variables":[{"name":"DATABASE_URL","part":"url"}]}'
equals "$ARCHIVE with its own database again" "$(body .restart.ok) $(data "$ARCHIVE" /data) $(database_unit "$ARCHIVE")" "true $ARCHIVE surat linked"
ok "tested, connected, used and forgotten; a wrong password stops at the step \"login\" and does not stop the app"

# --------------------------------------------------------------------------------------------------------------
step "7. A second space"

as helper
expect_with_code 200 POST /api/spaces '{"name":"Studio Budi","member":"budi"}'
SPACE="$(body .id)"
new_account budi "$(body .member.setup.code)"
expect 200 GET /api/databases
equals "databases that budi sees" "$(body '.databases | length')" "0"
expect 404 GET "/api/databases/${DATABASE_ID[$ARCHIVE]}"
# PostgreSQL has one list of names for all spaces, so the second one gets a number.
expect 200 GET "/api/databases/name?engine=postgres&name=$ARCHIVE"
equals "name that is taken" "$(body .database)" "${ARCHIVE}_2"
expect 200 POST /api/databases "{\"engine\":\"postgres\",\"name\":\"$ARCHIVE\"}"
equals "database of budi" "$(body '.database | "\(.name) \(.database) \(.links | length)"')" "$ARCHIVE ${ARCHIVE}_2 0"
DATABASE_ID[budi]="$(body .database.id)"
collect_passwords

# With the user of budi: into its own database, and not into that of the main space.
budi="$(sudo cat "/etc/shiplite/spaces/$SPACE/databases.json" | jq -c '.databases[0].connection')"
as_budi() {
  PGPASSWORD="$(jq -r .password <<< "$budi")" psql -XqAt -h 127.0.0.1 -U "$(jq -r .user <<< "$budi")" -d "$1" -c 'SELECT current_database()' 2>&1
}
equals "budi in the own database" "$(as_budi "${ARCHIVE}_2")" "${ARCHIVE}_2"
if [[ "$(as_budi "$ARCHIVE" || true)" != *"permission denied for database"* ]]; then fail "the user of budi gets into the database $ARCHIVE of another space"; fi

# Someone who is in both spaces may move an app, but not one with a database.
as helper
expect_with_code 200 POST "/api/spaces/$SPACE/members" '{"username":"reader"}'
as reader main
reason="aplikasi ini tertaut ke database, dan database belum dapat ikut pindah ke ruang lain"
refused "$reason" GET "/api/apps/$ARCHIVE/move-plan?to=$SPACE"
expect_with_code 200 POST "/api/apps/$ARCHIVE/move" "{\"to\":\"$SPACE\"}"
job_ends "move of an app with a database" failed
if [[ "$JOB_ERROR" != *"$reason"* ]]; then fail "the move is refused for another reason: $JOB_ERROR"; fi
equals "$ARCHIVE after the refused move" "$(sudo jq -r '.space // "main"' "/srv/apps/$ARCHIVE/app.json") $(data "$ARCHIVE" /data)" "main $ARCHIVE surat"

as helper
refused_with_code "Ruang ini masih memiliki database: $ARCHIVE" POST "/api/spaces/$SPACE/remove" '{"confirm":"Studio Budi"}'
as budi
expect_with_code 200 POST "/api/databases/${DATABASE_ID[budi]}/remove" "{\"name\":\"$ARCHIVE\",\"withoutBackup\":true}"
job_ends "removal of the database of budi" ok
as helper
expect_with_code 200 POST "/api/spaces/$SPACE/remove" '{"confirm":"Studio Budi"}'
job_ends "removal of the space without a database" ok
equals "what is on the services" "$(on_the_services)" "$ARCHIVE user $SHOP user"
ok "a space sees and enters its own databases only; moving a linked app and removing a space with a database are refused"

# --------------------------------------------------------------------------------------------------------------
step "8. Both services are away for $OUTAGE seconds"

shop_pid="$(main_pid "app@$SHOP")"
sudo systemctl stop postgresql mariadb
sleep "$OUTAGE"
if answers "$ARCHIVE" "$ARCHIVE surat" || answers "$SHOP" "$SHOP kopi"; then fail "an app still has data while the services are stopped"; fi
restarts="$(systemctl show -p NRestarts --value "app@$ARCHIVE")"
if ((restarts < 2)); then fail "$ARCHIVE was started again $restarts times during the outage, so this proves nothing"; fi
sudo systemctl start postgresql mariadb
back=$SECONDS
# The longest pause between two tries is a minute.
wait_until 90 "$ARCHIVE after the outage" answers "$ARCHIVE" "$ARCHIVE surat"
wait_until 30 "$SHOP after the outage" answers "$SHOP" "$SHOP kopi"
equals "$SHOP, which does not end without its database" "$(main_pid "app@$SHOP")" "$shop_pid"
ok "both apps have their data again $((SECONDS - back)) seconds after the services started, without a hand on them"

# --------------------------------------------------------------------------------------------------------------
step "9. kill -9 while a database is made"

# Kills the process that makes the database NAME as soon as its files are there. Arguments: name, folder of the service,
# expression for a new entry in it.
kill_maker() {
  sudo node -e '
    const fs = require("node:fs");
    const [name, list, folder, pattern] = process.argv.slice(1);
    const before = new Set(fs.readdirSync(folder));
    const end = Date.now() + 60_000;
    while (Date.now() < end) {
      if (!fs.readdirSync(folder).some((entry) => !before.has(entry) && new RegExp(pattern).test(entry))) continue;
      const { pending } = JSON.parse(fs.readFileSync(list, "utf8")).databases.find((database) => database.name === name);
      process.kill(pending.maker.pid, "SIGKILL");
      process.exit(0);
    }
    process.exit(1);
  ' "$1" "$DATABASES" "$2" "$3"
}

as owner
unlock "$ARCHIVE"
before="$(env_hash "$ARCHIVE") $(main_pid "app@$ARCHIVE")"
found="$(on_the_services)"
declare -A SERVICE_FILES=([postgres]="/var/lib/postgresql/16/main/base" [mariadb]="/var/lib/mysql") ENTRY=([postgres]='^\d+$' [mariadb]='^terputus$')
for engine in postgres mariadb; do
  kill_maker terputus "${SERVICE_FILES[$engine]}" "${ENTRY[$engine]}" &
  killer=$!
  sleep 1
  call POST /api/databases "{\"engine\":\"$engine\",\"name\":\"terputus\",\"app\":\"$ARCHIVE\",\"variables\":[{\"name\":\"DATABASE2_URL\",\"part\":\"url\"}]}"
  answer="$CODE"
  wait "$killer" || fail "$engine: the process that makes the database was not killed in time"
  if [[ "$answer" == "200" ]]; then fail "$engine: the database was made although its process was killed"; fi
  collect_passwords
  equals "$engine: record of the database that was cut off" "$(record terputus '"\(.pending != null) \(.links | length)"')" "true 0"
  # Otherwise there is nothing to clean up, and the rest proves nothing.
  cut_off() { [[ " $(on_the_services) " == *" terputus "* ]]; }
  wait_until 20 "$engine: the database that was cut off" cut_off
  expect 200 GET /api/databases
  equals "$engine: databases in the panel" "$(body '.databases | map(.name) | sort | join(" ")')" "$ARCHIVE $SHOP"
  sudo systemctl start shiplite-backup.service || fail "the nightly run failed: $(sudo journalctl -u shiplite-backup --no-pager -n 20)"
  equals "$engine: record after the nightly run" "$(record terputus .id)" ""
  equals "$engine: on the services after the nightly run" "$(on_the_services)" "$found"
  equals "$engine: $ARCHIVE" "$(env_hash "$ARCHIVE") $(main_pid "app@$ARCHIVE")" "$before"
done
# These units failed because this test killed them.
sudo systemctl reset-failed 'shiplite-admin@*'
ok "the nightly run removes the database, its user and its record; the app is not touched"

# --------------------------------------------------------------------------------------------------------------
step "10. Unlink, remove, and take the services away"

as owner
for app in "${APPS[@]}"; do
  refused_with_code "masih dipakai aplikasi $app" POST "/api/databases/${DATABASE_ID[$app]}/remove" "{\"name\":\"$app\",\"withoutBackup\":true}"
  unlock "$app"
  expect 200 DELETE "/api/databases/${DATABASE_ID[$app]}/links/$app" '{"keepValues":false}'
  equals "$app: restart without its database" "$(body .restart.ok) $(database_unit "$app")" "true none"
  equals "$app: database variables that are left" "$(variables_like "$app" 'DB_|DATABASE')" "0"
done
as helper
expect_with_code 200 POST /api/databases/services/mariadb/uninstall '{}'
job_ends "removal of a service with a database" failed
if [[ "$JOB_ERROR" != *"masih berisi 1 database"* ]]; then fail "the removal of MariaDB is refused for another reason: $JOB_ERROR"; fi
for app in "${APPS[@]}"; do
  as helper
  refused_with_code "Ketik nama database" POST "/api/databases/${DATABASE_ID[$app]}/remove" '{"name":"lain","withoutBackup":true}'
  as owner
  expect_with_code 200 POST "/api/databases/${DATABASE_ID[$app]}/remove" "{\"name\":\"$app\",\"withoutBackup\":true}"
  job_ends "removal of the database $app" ok
done
equals "what is on the services" "$(on_the_services)" ""
expect 200 GET /api/databases
equals "databases in the panel" "$(body '.databases | length')" "0"
for engine in postgres mariadb; do
  as "$([[ "$engine" == postgres ]] && echo helper || echo owner)"
  expect_with_code 200 POST "/api/databases/services/$engine/uninstall" '{}'
  job_ends "removal of $engine" ok 300
done
equals "services" "$(services)" "postgres=absent/postgres/false mariadb=absent/mariadb/false"
equals "ports of the services" "$(sudo ss -Hltn 'sport = :5432 or sport = :3306')" ""
ok "a database that is in use, or whose name is typed wrong, is not removed; then everything is gone"

# --------------------------------------------------------------------------------------------------------------
step "11. MySQL from Ubuntu's package"

# The administrator clears away what is left of MariaDB, and installs MySQL without Shiplite.
by_hand() {
  # shellcheck disable=SC2024 # a file of this user, on purpose without sudo
  sudo DEBIAN_FRONTEND=noninteractive apt-get "$@" > "$WORK/apt.txt" 2>&1 || fail "apt-get $1 failed: $(tail -n 5 "$WORK/apt.txt")"
}
by_hand purge -y -q 'mariadb-*' mysql-common
sudo rm -rf /var/lib/mysql /etc/mysql
by_hand install -y -q --no-install-recommends mysql-server
mysql_password="mysql-$(random_hex 12)"
add_secret "password of MySQL" "$mysql_password"
sudo mysql <<< "CREATE DATABASE toko_lama; CREATE USER 'toko_lama'@'127.0.0.1' IDENTIFIED BY '$mysql_password'; GRANT ALL ON \`toko\\_lama\`.* TO 'toko_lama'@'127.0.0.1';"

as owner
equals "services" "$(services)" "postgres=absent/postgres/false mariadb=existing/mysql/true"
packages() { dpkg-query -W -f='${db:Status-Abbrev} ${Package} ${Version}\n' | sha256sum; }
before="$(packages)"
expect 200 POST /api/databases/services/mariadb/install '{"consent":true}'
job_ends "MariaDB beside MySQL" failed
if [[ "$JOB_ERROR" != *"MySQL sudah terpasang di server ini"* ]]; then fail "MariaDB is refused for another reason: $JOB_ERROR"; fi
equals "packages after the refusal" "$(packages)" "$before"

connection="$(E2E_PASSWORD="$mysql_password" jq -nc '{engine: "mysql", host: "127.0.0.1", port: 3306, database: "toko_lama", user: "toko_lama", password: env.E2E_PASSWORD, tls: "off", ca: null, options: ""}')"
expect 200 POST /api/databases/test "$(jq -c '{connection: .}' <<< "$connection")"
equals "test of MySQL" "$(steps) $(body .server.product)" "$ALL_STEPS mysql"
unlock "$SHOP"
expect 200 POST /api/databases/connect "$(jq -c --argjson variables "$LARAVEL_VARIABLES" '{name: "toko lama", backup: false, app: "toko", variables: $variables, connection: .}' <<< "$connection")"
equals "$SHOP with MySQL" "$(body '"\(.restart.ok) \(.database.engine)"')" "true mysql"
collect_passwords
# These markers are meant to be found: they prove that step 12 looks in every place.
marker="penanda-$(random_hex 8)"
for place in journald proses log audit; do add_secret "penanda-$place" "$marker"; done
expect 200 POST "/api/apps/$SHOP/exec" "{\"command\":\"sh -c \\\"php artisan migrate --force && echo $marker && sleep 2\\\"\"}"
job_ends "migration in MySQL" ok
equals "$SHOP: a note in MySQL" "$(data "$SHOP" /add/teh)" "toko_lama teh"
server_is "$SHOP" '^8\.[0-9.]+-[0-9]ubuntu'
ok "MySQL $(jq -r .server "$WORK/data.json") stays as it is, and $SHOP uses it"

# --------------------------------------------------------------------------------------------------------------
step "12. No password anywhere else"

collect_secrets
collect_passwords
sudo pkill -TERM -f 'secrets\.mjs watch' || true
WATCH_PID=""
wait_until 10 "list of processes" sudo test -s "$PROCESSES"
sudo node --disable-warning=ExperimentalWarning "$HERE/e2e/secrets.mjs" scan "$SECRETS" "$STARTED" "$PROCESSES" "$WORK" \
  || fail "a secret was left behind in the places named above"
equals "Shiplite units that failed" "$(systemctl list-units --all --failed --no-legend --plain 'shiplite-*' 'app@*' | awk '{ print $1 }')" ""
equals "list of databases" "$(sudo stat -c '%U:%G %a' "$DATABASES")" "root:root 600"
ok "journald, job records, logs, the panel's database, /tmp and the process arguments that were caught are clean"
sleep 1 # for tee
redact < "$OUTPUT" > "$WORK/redacted.txt"
if ! cmp -s "$WORK/redacted.txt" "$OUTPUT"; then fail "this script has printed a secret"; fi
ok "the output of this script is clean ($(grep -c . "$SECRETS") secrets)"

printf '\n✓ e2e database passed\n'

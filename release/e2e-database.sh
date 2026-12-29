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
#   7      a second space: its own database, an app that moves there and back with its database, and a last backup of its
#          database when it is removed
#   8      back up to a real S3 server, damage the data, verify, restore, go back to the database before, new password
#   9      the nightly run backs up apps and databases
#   10     wrong key, storage that dies during the upload, full disk during the dump, an app that does not start with the
#          restored database, kill -9 of a restore while it fills the database and while the apps change over
#   11     both services are away for 50 seconds, and the apps come back by themselves
#   12     kill -9 while a database is made, on both services: the nightly run leaves nothing of it
#   13     import a dump of mysqldump 8.4 (e2e/mysql-8.4.sql) into the database of an app that runs, through the address that
#          a browser uses; a file with a command for psql, and one that the server refuses half-way, change nothing
#   14     unlink, remove with a last backup, and make a new database of a removed one
#   15     a MySQL of somebody else in a container: backed up, restored into an empty database, refused into another, never in
#          the list twice, and copied into a new database on this server
#   16     take the services off the server and lose what Shiplite knows: the databases come back from the storage with the
#          commands of "Pindah VM" in engine/README.md, step 2
#   17     MySQL from Ubuntu's package, connected by its address
#   18     no password and no key in journald, job records, uploads, logs, the panel's database, process arguments, or this
#          output
#
#   bash release/e2e-database.sh <minio>    program of MinIO, for e2e-s3.sh
#
#   E2E_RUNNER_IMAGE=<image>     built from release/e2e/runner; this script starts the build machine
#   E2E_RUNNER_EXTERNAL=<folder> instead: a build machine started elsewhere uses the control socket in this folder
#   E2E_MYSQL_PORT=<port>, E2E_MYSQL_PASSWORD_FILE=<file>    the MySQL of step 15 on 127.0.0.1, and the password of its root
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

MINIO="${1:?fill in the path of the program minio}"
: "${E2E_MYSQL_PORT:?}" "${E2E_MYSQL_PASSWORD_FILE:?}"
PANEL_SCHEME="http"
PANEL_HOST="localhost:4600"
# Linking restarts the app and waits until it is healthy, or has its old variables back.
CURL_MAX_TIME=150
SERVER_IP="203.0.113.10" # the address given to panel-deploy; RFC 5737, so it exists on this machine only
CADDY_OPTIONS="/etc/caddy/global.d/90-ci.caddy"
CADDY_ROOT="/var/lib/caddy/.local/share/caddy/pki/authorities/local/root.crt"
SITE_CA="$WORK/caddy-root.crt"
DATABASES="/etc/shiplite/databases.json"
UPLOADS="/srv/apps/panel/shared/uploads"
OWN_UNIT="ci-own-postgres" # a PostgreSQL that somebody else runs, as in a container
OWN_DIR="/var/lib/$OWN_UNIT"
OWN_PORT=5433
OUTAGE=50
BACKUP_WORK="/var/tmp/shiplite-backup" # where the engine puts a dump before it is uploaded
S3_DATA="/var/lib/ci-s3/data"
S3_CA="/usr/local/share/ci-s3-ca.crt"
BUILD_WAIT=600
PROCESSES="$WORK/processes.txt"
OUTPUT="$WORK/output.txt"
SEEN="$WORK/seen-passwords.txt"
GITHUB="${E2E_RUNNER_EXTERNAL:-$WORK/github}"
STARTED="@$(date +%s)"
WATCH_PID=""
RUNNER_PID=""
ADDRESS_ADDED=""
STORAGE_STARTED=""

SHOP="toko"     # Laravel, with MariaDB
ARCHIVE="arsip" # Node, with PostgreSQL
APPS=("$SHOP" "$ARCHIVE")
declare -A FOLDER=([toko]=laravel-mysql [arsip]=node-postgres) ENGINE=([toko]=mariadb [arsip]=postgres) NOTE=([toko]=kopi [arsip]=surat)
declare -A SERVICE_FILES=([postgres]="/var/lib/postgresql/16/main/base" [mariadb]="/var/lib/mysql")
STAFF=(owner helper reader) # of the main space
# laravel/laravel v12.12.2, with the lock files in e2e/repos/laravel-12, as in e2e-github.sh.
LARAVEL_COMMIT="945f4e5a9fd3695dc0ee512f497c650fb82cfbb8"
LARAVEL_VARIABLES='[
  {"name":"DB_CONNECTION","part":"connection","scheme":"mysql"}, {"name":"DB_HOST","part":"host"}, {"name":"DB_PORT","part":"port"},
  {"name":"DB_DATABASE","part":"database"}, {"name":"DB_USERNAME","part":"user"}, {"name":"DB_PASSWORD","part":"password"}]'
declare -A REPO_ID=() PORT=() DATABASE_ID=() ACCOUNT_SECRET=() ACCOUNT_STEP=() UNLOCKED=() PUBLIC_KEY=() PRIVATE_KEY=()
ACCOUNT=""
TURN=0
BACKUP=""   # from open_backup
FILE_KEY="" # from open_backup

# Everything this script says is kept, for the search for passwords at the end.
exec > >(tee "$OUTPUT") 2>&1

database_cleanup() {
  if [[ -n "$WATCH_PID" ]]; then sudo pkill -TERM -f 'secrets\.mjs watch' || true; fi
  sudo pkill -TERM -f 'seen-passwords\.txt' || true
  if mountpoint -q "$BACKUP_WORK"; then sudo umount "$BACKUP_WORK" || true; fi
  if [[ -n "$STORAGE_STARTED" ]]; then sudo bash "$HERE/e2e-s3.sh" stop || true; fi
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
  sudo rm -f -- "$PROCESSES" "$SEEN"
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

# The next account of the main space, because each has to wait for its next 2FA code.
turn() {
  TURN=$(((TURN + 1) % ${#STAFF[@]}))
  as "${STAFF[$TURN]}" main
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

# Writes down every password that stands in a list of the engine, also one that is there for a second only, such as that of a
# restore that goes back. Runs until the end of the test.
watch_passwords() {
  sudo node -e '
    const fs = require("node:fs");
    const [out] = process.argv.slice(1);
    const seen = new Set();
    fs.writeFileSync(out, "", { mode: 0o600 });
    setInterval(() => {
      const spaces = fs.existsSync("/etc/shiplite/spaces") ? fs.readdirSync("/etc/shiplite/spaces").map((id) => `spaces/${id}/`) : [];
      for (const space of ["", ...spaces]) {
        let text = "";
        try {
          text = fs.readFileSync(`/etc/shiplite/${space}databases.json`, "utf8");
        } catch {
          continue; // no database there
        }
        for (const [, password] of text.matchAll(/"password": ?("(?:[^"\\]|\\.)*")/g)) {
          if (password === `""` || seen.has(password)) continue;
          seen.add(password);
          fs.appendFileSync(out, `${JSON.parse(password)}\n`);
        }
      }
    }, 20);
  ' "$SEEN" &
}

# Passwords the engine had until now, for redact and for the search at the end.
collect_passwords() {
  local password
  sleep 0.1 # for watch_passwords
  while read -r password; do
    if ! cut -f2 "$SECRETS" | grep -xF -f <(printf '%s' "$password" | base64 -w0) > /dev/null; then add_secret "password of a database" "$password"; fi
  done < <(sudo cat "$SEEN")
}

# A key of 32 bytes as base64url: also in the other forms in which a log could have it. Arguments: name, key.
add_key_secret() {
  local hex
  hex="$(printf '%s=' "$2" | basenc --base64url -d | od -An -v -tx1 | tr -d ' \n')"
  add_secret "$1" "$2"
  add_secret "$1 (hex)" "$hex"
  add_secret "$1 (hex, capitals)" "${hex^^}"
  add_secret "$1 (base64)" "$(tr '_-' '/+' <<< "$2")"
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

# After a failure: every database and user that Shiplite made is on a list, and everything on a list is there. Argument: stage.
all_recorded() {
  equals "$1: databases and users on the services" "$(on_the_services | tr ' ' '\n' | sort | paste -sd' ')" \
    "$(sudo find /etc/shiplite -name databases.json -exec cat {} + | jq -r '.databases[] | select(.origin == "created")
      | (.connection, .pending, .switching, .previous[].connection) | select(. != null) | .database, "user"' | sort | paste -sd' ')"
}

# SQL as administrator in the database that belongs to an app now, on standard input. Argument: app.
in_database() {
  local database
  database="$(record "$1" .connection.database)"
  if [[ "${ENGINE[$1]}" == postgres ]]; then sudo -u postgres psql -XqAt -v ON_ERROR_STOP=1 -d "$database"; else sudo mariadb -N --raw --default-character-set=utf8mb4 "$database"; fi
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

# ---- Backups -----------------------------------------------------------------------------------------------------------

# Backups of the space of this account go to the test's storage. Argument: name for the keys, which are made in the browser.
connect_storage() {
  local keys storage
  keys="$(node "$HERE/e2e/backup-key.mjs" new)"
  PUBLIC_KEY[$1]="$(jq -r .publicKey <<< "$keys")"
  PRIVATE_KEY[$1]="$(jq -r .privateKey <<< "$keys")"
  add_secret "backup key of $1" "${PRIVATE_KEY[$1]}"
  add_key_secret "backup key of $1 without its prefix" "${PRIVATE_KEY[$1]#spb-priv-}"
  # shellcheck source=/dev/null
  storage="$(. "$WORK/s3.env"; E2E_S3_SECRET="$S3_SECRET_KEY" jq -nc --arg e "$S3_ENDPOINT" --arg b "$S3_BUCKET" --arg r "$S3_REGION" \
    --arg a "$S3_ACCESS_KEY" --arg p "${PUBLIC_KEY[$1]}" \
    '{publicKey: $p, storage: {endpoint: $e, bucket: $b, region: $r, accessKeyId: $a, secretAccessKey: env.E2E_S3_SECRET}}')"
  expect_with_code 200 PUT /api/backup/storage "$storage"
}

# Objects in the storage, one key per line.
bucket() {
  (
    # shellcheck source=/dev/null
    . "$WORK/s3.env"
    export S3_ENDPOINT S3_BUCKET S3_REGION S3_ACCESS_KEY S3_SECRET_KEY
    NODE_EXTRA_CA_CERTS="$S3_CA" node --input-type=module -e '
      const { createS3 } = await import("/usr/local/lib/shiplite/lib/s3.js");
      const { S3_ENDPOINT: endpoint, S3_BUCKET: bucket, S3_REGION: region, S3_ACCESS_KEY: accessKeyId, S3_SECRET_KEY: secretAccessKey } = process.env;
      for (const { key } of await createS3({ endpoint, bucket, region, accessKeyId, secretAccessKey }).listObjects("")) console.log(key);
    '
  )
}

storage_answers() {
  curl -fsS --cacert "$S3_CA" --max-time 5 --resolve s3.example.test:9443:127.0.0.1 -o /dev/null https://s3.example.test:9443/minio/health/ready 2> /dev/null
}

storage_back() {
  sudo systemctl start ci-s3
  wait_until 30 "storage" storage_answers
}

# Argument: a name in DATABASE_ID.
back_up() {
  expect 200 POST "/api/databases/${DATABASE_ID[$1]}/backups" '{}'
  job_ends "backup of the database $1" ok 300
}

# The key for the newest backup of a database, made as the browser does it. Arguments: name in DATABASE_ID, name of the keys.
# Results: BACKUP and FILE_KEY.
open_backup() {
  local header id="${DATABASE_ID[$1]}"
  expect 200 GET "/api/databases/$id/backups"
  BACKUP="$(body '.[0].key')"
  if [[ "$BACKUP" != "databases/$id/"* ]]; then fail "$1: the newest backup has the key \"$BACKUP\""; fi
  expect 200 GET "/api/databases/$id/backups/header?key=$(jq -rn --arg k "$BACKUP" '$k | @uri')"
  header="$(body .header)"
  equals "$1: header of the backup" "$(base64 -d <<< "$header" | wc -c) $(base64 -d <<< "$header" | head -c 4)" "48 SPB1"
  FILE_KEY="$(E2E_KEY="${PRIVATE_KEY[$2]}" E2E_HEADER="$header" jq -nc '{privateKey: env.E2E_KEY, header: env.E2E_HEADER}' \
    | node "$HERE/e2e/backup-key.mjs" file "${PUBLIC_KEY[$2]}")"
  add_key_secret "file key of a backup" "$FILE_KEY"
}

# Somebody who types `shiplite` in a terminal. What it prints is in TERMINAL. Arguments: what, [["a part of the question",
# "answer"], ...] as JSON, command.
in_terminal() {
  local what="$1" answers="$2" code=0
  shift 2
  TERMINAL="$(python3 -c '
import json, os, pty, select, sys, time
answers = json.load(sys.stdin)
pid, tty = pty.fork()
if pid == 0:
    os.execvp(sys.argv[1], sys.argv[1:])
said, asked, end = b"", b"", time.time() + 600
while time.time() < end:
    if not select.select([tty], [], [], 1)[0]:
        continue
    try:
        data = os.read(tty, 65536)
    except OSError:  # it has ended
        break
    if not data:
        break
    said += data
    asked += data
    if answers and answers[0][0].encode() in asked:
        time.sleep(0.5)
        os.write(tty, answers.pop(0)[1].encode() + b"\r")
        asked = b""
else:
    said += b"\n(no end after 10 minutes)\n"
    os.close(tty)
sys.stdout.buffer.write(said.replace(b"\r", b""))
sys.exit(os.waitstatus_to_exitcode(os.waitpid(pid, 0)[1]) & 255)
' sudo NODE_EXTRA_CA_CERTS="$S3_CA" shiplite "$@" <<< "$answers")" || code=$?
  if ((code != 0)) && [[ -z "${TERMINAL_MAY_FAIL:-}" ]]; then fail "$what: shiplite $1 ended with $code: $(redact <<< "$TERMINAL")"; fi
  if [[ "$(redact <<< "$TERMINAL")" != "$TERMINAL" ]]; then fail "$what: shiplite $1 shows a secret"; fi
}

# The JSON to open that backup. Argument: more fields.
file_request() {
  # Not as an argument of jq: a connection has a password.
  E2E_FILE_KEY="$FILE_KEY" E2E_MORE="${1:-"{}"}" jq -nc --arg k "$BACKUP" '{key: $k, fileKey: env.E2E_FILE_KEY} + (env.E2E_MORE | fromjson)'
}

# Restore the backup of open_backup. Arguments: name in DATABASE_ID, how the job has to end, more fields for the request.
restore() {
  expect_with_code 200 POST "/api/databases/${DATABASE_ID[$1]}/backups/restore" "$(file_request "${3:-}")"
  job_ends "restore of the database $1" "$2" 400
}

# Names of the databases before. Argument: name in DATABASE_ID.
previous() {
  expect 200 GET "/api/databases/${DATABASE_ID[$1]}"
  body '[.previous[].database] | join(" ")'
}

# Arguments: name in DATABASE_ID, name of the database before.
go_back_to() {
  local entry
  expect 200 GET "/api/databases/${DATABASE_ID[$1]}"
  entry="$(E2E_NAME="$2" jq -c '[.previous[] | select(.database == env.E2E_NAME)] | first | {database, until, server}' "$BODY")"
  if ! jq -e '.server != null and .until != null' <<< "$entry" > /dev/null; then fail "$1: the database before does not say where it is and until when: $entry"; fi
  refused "Database sebelumnya itu tidak ada" POST "/api/databases/${DATABASE_ID[$1]}/previous" "$(jq -c '{database, until: "2020-01-01T00:00:00.000Z"}' <<< "$entry")"
  expect_with_code 200 POST "/api/databases/${DATABASE_ID[$1]}/previous" "$(jq -c '{database, until}' <<< "$entry")"
  job_ends "back to the database $2" ok 300
}

# Everything that a refused or failed change must leave as it is. Argument: app.
untouched_state() {
  echo "$(env_hash "$1") $(main_pid "app@$1") $(record "$1" '[.connection, .previous, .switching // null]' | sha256sum | cut -d' ' -f1) $(data "$1" /data)"
}

# The reason why the last job failed. Arguments: what, part of the text.
failed_because() {
  echo "  $(redact <<< "$JOB_ERROR")"
  if [[ "$JOB_ERROR" != *"$2"* ]]; then fail "$1 failed for another reason: $JOB_ERROR"; fi
}

# Nothing is left of a backup or restore that failed. Argument: stage.
no_leftovers() {
  equals "$1: work folders" "$(sudo find "$BACKUP_WORK" -mindepth 1)" ""
  equals "$1: keys of jobs" "$(sudo find /run/shiplite/jobs -type f)" ""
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
watch_passwords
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

# Someone who is in both spaces moves an app. Its database goes along, unless another app uses it as well.
as helper
expect_with_code 200 POST "/api/spaces/$SPACE/members" '{"username":"reader"}'
as owner main
unlock "$SHOP"
expect 200 POST "/api/databases/${DATABASE_ID[$ARCHIVE]}/links" "{\"app\":\"$SHOP\",\"variables\":[{\"name\":\"ARSIP_URL\",\"part\":\"url\"}]}"
as reader main
refused "database \"$ARCHIVE\" juga dipakai aplikasi $SHOP" GET "/api/apps/$ARCHIVE/move-plan?to=$SPACE"
as owner main
expect 200 DELETE "/api/databases/${DATABASE_ID[$ARCHIVE]}/links/$SHOP" '{"keepValues":false}'
SPACE_DATABASES="/etc/shiplite/spaces/$SPACE/databases.json"
databases_in() { sudo cat "$1" 2> /dev/null | jq -Sc '[.databases[] | {id, name, connection, links, previous}]'; }
kept="$(databases_in "$DATABASES" | jq -c --arg name "$ARCHIVE" 'map(select(.name == $name))')"
variables="$(env_hash "$ARCHIVE")"
# Arguments: to, from, databases of the list it leaves, somebody who is only in the space it leaves.
move_archive() {
  as reader "$2"
  expect 200 GET "/api/apps/$ARCHIVE/move-plan?to=$1"
  equals "plan to $1" "$(body '"\(.databases | map("\(.id) \(.name) \(.engine) \(.bytes > 1000000)") | join(",")) \(.backups) \(.diskOk)"')" \
    "${DATABASE_ID[$ARCHIVE]} $ARCHIVE postgres true none true"
  expect_with_code 200 POST "/api/apps/$ARCHIVE/move" "{\"to\":\"$1\"}"
  job_ends "move of $ARCHIVE to $1" ok 180
  equals "$ARCHIVE after the move to $1" "$(sudo jq -r '.space // "main"' "/srv/apps/$ARCHIVE/app.json") $(data "$ARCHIVE" /data) $(database_unit "$ARCHIVE")" \
    "$1 $ARCHIVE surat linked"
  equals "variables of $ARCHIVE after the move" "$(env_hash "$ARCHIVE")" "$variables"
  # The page of an app opens for its members, whatever space they are looking at, so for that one it takes somebody else.
  expect 404 GET "/api/databases/${DATABASE_ID[$ARCHIVE]}"
  as "$4" "$2"
  for path in "databases/${DATABASE_ID[$ARCHIVE]}" "databases/${DATABASE_ID[$ARCHIVE]}/backups" "apps/$ARCHIVE"; do expect 404 GET "/api/$path"; done
  expect 200 GET /api/databases
  equals "databases that $2 still sees" "$(body '.databases | map(.name) | join(" ")')" "$3"
  as reader "$1"
  expect 200 POST "/api/databases/${DATABASE_ID[$ARCHIVE]}/test" '{}'
  equals "test of the connection in $1" "$(steps)" "$ALL_STEPS"
}
move_archive "$SPACE" main "$SHOP" owner
equals "list of the new space" "$(databases_in "$SPACE_DATABASES")" "$kept"
equals "list of the main space" "$(databases_in "$DATABASES" | jq -r 'map(.name) | join(" ")')" "$SHOP"
move_archive main "$SPACE" "" budi
equals "list of the main space" "$(databases_in "$DATABASES" | jq -c --arg name "$ARCHIVE" 'map(select(.name == $name))')" "$kept"
equals "list of the space it left" "$(databases_in "$SPACE_DATABASES")" "[]"

as budi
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

# The last backup comes first, so without a storage nothing is deleted.
sudo bash "$HERE/e2e-s3.sh" start "$MINIO" "$WORK/s3.env"
STORAGE_STARTED=1
add_secret "key of the storage" "$(sed -n 's/^S3_SECRET_KEY=//p' "$WORK/s3.env")"
# At night it would refuse the jobs of this test.
sudo systemctl stop shiplite-backup.timer
as budi
refused_with_code "penyimpanan cadangan ruang ini belum diatur" POST "/api/databases/${DATABASE_ID[budi]}/remove" "{\"name\":\"$ARCHIVE\",\"withoutBackup\":false}"
as helper
expect_with_code 200 POST "/api/spaces/$SPACE/remove" '{"confirm":"Studio Budi"}'
job_ends "removal of the space without a storage" failed
failed_because "the removal of the space" "Penyimpanan cadangan ruang ini belum diatur"
equals "budi in the own database after the refusal" "$(as_budi "${ARCHIVE}_2")" "${ARCHIVE}_2"
expect_with_code 200 POST "/api/spaces/$SPACE/unfreeze" '{}'
job_ends "unfreezing the space" ok
as budi
connect_storage budi
as helper
expect_with_code 200 POST "/api/spaces/$SPACE/remove" '{"confirm":"Studio Budi"}'
job_ends "removal of the space with a database" ok 300
if [[ ! "$(bucket)" =~ ^"spaces/$SPACE/databases/${DATABASE_ID[budi]}/"[^/]+\.tar\.gz\.spb$ ]]; then fail "the storage does not have exactly one last backup of the database of budi: $(bucket)"; fi
equals "what is on the services" "$(on_the_services)" "$ARCHIVE user $SHOP user"
ok "a space sees and enters its own databases only; an app takes its database along; removing the space backs up its database first"

# --------------------------------------------------------------------------------------------------------------
step "8. Back up, restore, go back, new password"

as owner
connect_storage main
# 40 MB that hardly get smaller, so that dump, upload and restore take long enough to be disturbed in step 10.
in_database "$ARCHIVE" <<< "SET ROLE $(record "$ARCHIVE" .connection.user);
  CREATE TABLE ballast AS SELECT n, (SELECT string_agg(md5(random()::text || n || i), '') FROM generate_series(1, 32) AS i) AS text FROM generate_series(1, 40000) AS n;"
in_database "$SHOP" <<< "CREATE TABLE ballast (n int PRIMARY KEY, bytes blob NOT NULL); INSERT INTO ballast SELECT seq, RANDOM_BYTES(1000) FROM seq_1_to_40000;"

for app in "${APPS[@]}"; do
  turn
  id="${DATABASE_ID[$app]}"
  back_up "$app"
  open_backup "$app" main
  expect 200 GET "/api/databases/$id"
  equals "$app: last backup" "$(body '.lastBackup | "\(.ok) \(.key) \(.error) \(.warnings | join("; ")) \(.bytes > 10000000)"')" "true $BACKUP null  true"
  expect 200 POST "/api/databases/$id/backups/verify" "$(file_request)"
  job_ends "$app: verification" ok 300
  read_job_log
  if [[ "$JOB_LOG" != *"✓ Cadangan dapat dibuka dan isinya utuh."* ]]; then fail "$app: the log of the verification does not say that the backup is whole"; fi

  in_database "$app" <<< "DELETE FROM notes; INSERT INTO notes (text) VALUES ('rusak');"
  equals "$app: damaged data" "$(data "$app" /data)" "$app rusak"
  before="$(main_pid "app@$app")"
  turn
  restore "$app" ok
  equals "$app: data after the restore" "$(data "$app" /data)" "${app}_2 ${NOTE[$app]}"
  if [[ "$(main_pid "app@$app")" == "$before" ]]; then fail "$app was not restarted by the restore"; fi
  equals "$app: rows of the ballast" "$(in_database "$app" <<< 'SELECT count(*) FROM ballast')" "40000"
  equals "$app: databases before" "$(previous "$app")" "$app"
  expect 200 GET "/api/databases/$id"
  equals "$app: name in the panel" "$(body '"\(.name) \(.database) \(.links | map(.app) | join(","))"')" "$app ${app}_2 $app"

  turn
  go_back_to "$app" "$app"
  equals "$app: data in the database before" "$(data "$app" /data)" "$app rusak"
  equals "$app: databases before, after going back" "$(previous "$app")" "${app}_2"
  turn
  go_back_to "$app" "${app}_2"
  equals "$app: data in the restored database" "$(data "$app" /data)" "${app}_2 ${NOTE[$app]}"

  turn
  old="$(record "$app" '.connection | {engine, host, port, database, user, password, tls, ca, options}' | jq -c '{connection: .}')"
  expect_with_code 200 POST "/api/databases/$id/password" '{}'
  job_ends "$app: new password" ok 300
  collect_passwords
  if [[ "$(record "$app" .connection.password | sha256sum)" == "$(jq -r .connection.password <<< "$old" | sha256sum)" ]]; then fail "$app: the password is the same as before"; fi
  equals "$app: data with the new password" "$(data "$app" /add/baru)" "${app}_2 ${NOTE[$app]},baru"
  expect 200 POST /api/databases/test "$old"
  equals "$app: test with the old password" "$(steps)" "address=true port=true login=false"
  expect 200 POST "/api/databases/$id/test" '{}'
  equals "$app: test with the new password" "$(steps)" "$ALL_STEPS"
  equals "$app: databases before, after the new password" "$(previous "$app")" "$app"
done
all_recorded "backups and restores"
no_leftovers "backups and restores"
ok "damaged data comes back from the storage, the damaged database is one step away, and a new password reaches the app"

# --------------------------------------------------------------------------------------------------------------
step "9. The nightly run"

started="$(date -u +%FT%T)"
sudo systemctl start shiplite-backup.service || fail "the nightly run failed: $(sudo journalctl -u shiplite-backup --no-pager -n 20)"
as owner
expect 200 GET /api/backup
equals "result of the nightly run" "$(body .lastRun.ok)" "true"
equals "apps in the nightly run" "$(body '[.apps[] | select(.planned) | "\(.name)=\(.last.ok)"] | sort | join(" ")')" "$ARCHIVE=true panel=true $SHOP=true"
equals "databases in the nightly run" "$(body '[.databases[] | "\(.name)=\(.planned)/\(.last.ok)"] | sort | join(" ")')" "$ARCHIVE=true/true $SHOP=true/true"
equals "all of them made by this run" "$(body "[(.apps[] | select(.planned)), .databases[]] | all(.last.at[0:19] >= \"$started\")")" "true"
ok "every app and every database has a backup of this run"

# --------------------------------------------------------------------------------------------------------------
step "10. Backups and restores that fail"

# Runs while a job works, looks again and again, and does its harm as soon as the moment is there. Arguments: JavaScript
# with `fs` that returns true when it is done, values for `args`.
at_the_moment() {
  sudo node -e '
    const fs = require("node:fs");
    const [code, ...args] = process.argv.slice(1);
    const attempt = new Function("fs", "args", code);
    const end = Date.now() + 120_000;
    while (Date.now() < end) {
      try {
        if (attempt(fs, args)) process.exit(0);
      } catch {
        // a file or folder that has just gone
      }
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 2);
    }
    process.exit(1);
  ' "$@"
}

echo "  a wrong key:"
turn
open_backup "$SHOP" main
before="$(untouched_state "$SHOP")"
right_key="$FILE_KEY"
FILE_KEY="$(head -c 32 /dev/urandom | base64 | tr '+/' '-_' | tr -d '=\n')"
add_key_secret "wrong file key" "$FILE_KEY"
expect 200 POST "/api/databases/${DATABASE_ID[$SHOP]}/backups/verify" "$(file_request)"
job_ends "verification with a wrong key" failed 300
failed_because "the verification with a wrong key" "tidak dapat dibuka"
restore "$SHOP" failed
failed_because "the restore with a wrong key" "tidak dapat dibuka"
equals "$SHOP after a wrong key" "$(untouched_state "$SHOP")" "$before"
FILE_KEY="$right_key"

echo "  the storage dies during the upload:"
turn
db_alert() {
  call GET /api/alerts
  [[ "$CODE" == 200 && "$(body "any(.open[]; .key == \"db-backup:${DATABASE_ID[$SHOP]}\")")" == "$1" ]]
}
stored="$(bucket | sort)"
# shellcheck disable=SC2016 # JavaScript
at_the_moment 'const [folder, pid] = args;
  if (!fs.readdirSync(folder, { recursive: true }).some((file) => /part\.\d+$/.test(file))) return false;
  process.kill(Number(pid), "SIGKILL");
  return true;' "$S3_DATA/.minio.sys/multipart" "$(main_pid ci-s3)" &
harm=$!
expect 200 POST "/api/databases/${DATABASE_ID[$SHOP]}/backups" '{}'
job_ends "backup while the storage dies" failed 400
wait "$harm" || fail "the storage was not killed during the upload, so this proves nothing"
failed_because "the backup without a storage" "Penyimpanan"
expect 200 GET "/api/databases/${DATABASE_ID[$SHOP]}"
equals "$SHOP: last backup" "$(body '.lastBackup | "\(.ok) \(.key) \(.lastSuccessAt != null) \(.error | startswith("Penyimpanan"))"')" "false null true true"
equals "$SHOP without a storage" "$(untouched_state "$SHOP")" "$before"
no_leftovers "without a storage"
wait_until 150 "alert about the failed backup" db_alert true
storage_back
equals "what is in the storage" "$(bucket | sort)" "$stored"
back_up "$SHOP"
wait_until 150 "end of the alert about the backup" db_alert false

echo "  the disk is full, before and during the dump:"
turn
before="$(untouched_state "$ARCHIVE")"
stored="$(bucket | sort)"
sudo mount -t tmpfs -o size=20m,mode=711 tmpfs "$BACKUP_WORK"
expect 200 POST "/api/databases/${DATABASE_ID[$ARCHIVE]}/backups" '{}'
job_ends "backup without room for it" failed 300
failed_because "the backup without room for it" "ruang disk tidak cukup"
sudo umount "$BACKUP_WORK"
sudo mount -t tmpfs -o size=200m,mode=711 tmpfs "$BACKUP_WORK"
# shellcheck disable=SC2016 # JavaScript
at_the_moment 'const [folder] = args;
  const dump = fs.readdirSync(folder, { recursive: true }).find((file) => file.endsWith("dump.pgdump"));
  if (dump === undefined || (fs.statSync(`${folder}/${dump}`, { throwIfNoEntry: false })?.size ?? 0) < 100_000) return false;
  const block = Buffer.alloc(4 * 1024 * 1024);
  const out = fs.openSync(`${folder}/filler`, "w");
  try { for (;;) fs.writeSync(out, block); } catch (error) { return error.code === "ENOSPC"; }' "$BACKUP_WORK" &
harm=$!
expect 200 POST "/api/databases/${DATABASE_ID[$ARCHIVE]}/backups" '{}'
job_ends "backup while the disk fills up" failed 300
wait "$harm" || fail "the disk was not filled during the dump, so this proves nothing"
failed_because "the backup on a full disk" "Ruang disk habis"
sudo rm -f "$BACKUP_WORK/filler"
no_leftovers "full disk"
sudo umount "$BACKUP_WORK"
equals "what is in the storage" "$(bucket | sort)" "$stored"
equals "$ARCHIVE after a full disk" "$(untouched_state "$ARCHIVE")" "$before"

echo "  the app does not start with the restored database:"
# A type with the name of its table: the app cannot make that table and ends.
in_database "$ARCHIVE" <<< "SET ROLE $(record "$ARCHIVE" .connection.user); ALTER TABLE notes RENAME TO notes_aside; CREATE TYPE notes AS ENUM ('x');"
back_up "$ARCHIVE"
in_database "$ARCHIVE" <<< "DROP TYPE notes; ALTER TABLE notes_aside RENAME TO notes;"
turn
open_backup "$ARCHIVE" main
before="$(record "$ARCHIVE" '[.connection, .previous, .switching // null]' | sha256sum) $(env_hash "$ARCHIVE") $(data "$ARCHIVE" /data)"
restore "$ARCHIVE" failed
failed_because "the restore for an app that does not start" "$ARCHIVE sehat lagi"
equals "$ARCHIVE after the restore that went back" \
  "$(record "$ARCHIVE" '[.connection, .previous, .switching // null]' | sha256sum) $(env_hash "$ARCHIVE") $(data "$ARCHIVE" /data)" "$before"
all_recorded "restore that went back"
no_leftovers "restore that went back"

# Kills the job that restores the database NAME: "load" = while the new database is being filled, "switch" = when the list has
# the new one and the app does not run with it yet. Arguments: name, stage, folder with the files of the service.
kill_restore() {
  # shellcheck disable=SC2016 # JavaScript
  at_the_moment 'const [name, stage, list, folder, known] = args;
    const { connection, switching } = JSON.parse(fs.readFileSync(list, "utf8")).databases.find((database) => database.name === name);
    if (!switching?.maker) return false;
    const isInUse = switching.database === connection.database;
    if (isInUse !== (stage === "switch")) return false;
    // Until the first restart a restore that is cut off goes back; from then on it goes on to the new database.
    if (stage === "switch" && switching.back) return false;
    if (stage === "load") {
      if (switching.made !== true) return false;
      const bytes = (entry) => fs.readdirSync(`${folder}/${entry}`).reduce((sum, file) => sum + (fs.statSync(`${folder}/${entry}/${file}`, { throwIfNoEntry: false })?.size ?? 0), 0);
      const isFilling = fs.readdirSync(folder, { withFileTypes: true }).some((entry) => entry.isDirectory() && !known.split(" ").includes(entry.name) && bytes(entry.name) > 15_000_000);
      if (!isFilling) return false;
    }
    process.kill(switching.maker.pid, "SIGKILL");
    return true;' "$1" "$2" "$DATABASES" "$3" "$(sudo ls "$3" | paste -sd' ')"
}

for app in "${APPS[@]}"; do
  echo "  kill -9 of a restore of $app:"
  turn
  back_up "$app"
  open_backup "$app" main
  data "$app" /add/sesudahnya > /dev/null
  before="$(untouched_state "$app")"
  kill_restore "$app" load "${SERVICE_FILES[${ENGINE[$app]}]}" &
  harm=$!
  restore "$app" lost
  wait "$harm" || fail "$app: the restore was not killed while it filled the database"
  equals "$app after a kill during the load" "$(untouched_state "$app")" "$before"
  all_recorded "$app, killed during the load"
  no_leftovers "$app, killed during the load"

  turn
  old="$(record "$app" .connection.database)"
  kill_restore "$app" switch "${SERVICE_FILES[${ENGINE[$app]}]}" &
  harm=$!
  restore "$app" lost
  wait "$harm" || fail "$app: the restore was not killed while the app changed over"
  equals "$app: claim after a kill during the switch" "$(record "$app" '.switching // null')" "null"
  new="$(record "$app" .connection.database)"
  if [[ "$new" == "$old" ]]; then fail "$app: the list went back to $old although it had the new database"; fi
  wait_until 60 "$app after a kill during the switch" answers "$app" "$new ${NOTE[$app]},baru"
  if [[ " $(previous "$app") " != *" $old "* ]]; then fail "$app: $old is not among the databases before"; fi
  all_recorded "$app, killed during the switch"
  no_leftovers "$app, killed during the switch"
  # What was written after the backup is still in the database before.
  turn
  go_back_to "$app" "$old"
  equals "$app: back after the kill" "$(data "$app" /data)" "$old ${NOTE[$app]},baru,sesudahnya"
done
# These units failed because this test killed them.
sudo systemctl reset-failed 'shiplite-job-*' || true
ok "the apps answer with their data after every one of these, and nothing is left without a record"

# --------------------------------------------------------------------------------------------------------------
step "11. Both services are away for $OUTAGE seconds"

shop_pid="$(main_pid "app@$SHOP")"
declare -A NOW=()
for app in "${APPS[@]}"; do NOW[$app]="$(data "$app" /data)"; done
sudo systemctl stop postgresql mariadb
sleep "$OUTAGE"
if answers "$ARCHIVE" "${NOW[$ARCHIVE]}" || answers "$SHOP" "${NOW[$SHOP]}"; then fail "an app still has data while the services are stopped"; fi
restarts="$(systemctl show -p NRestarts --value "app@$ARCHIVE")"
if ((restarts < 2)); then fail "$ARCHIVE was started again $restarts times during the outage, so this proves nothing"; fi
sudo systemctl start postgresql mariadb
back=$SECONDS
# The longest pause between two tries is a minute.
wait_until 90 "$ARCHIVE after the outage" answers "$ARCHIVE" "${NOW[$ARCHIVE]}"
wait_until 30 "$SHOP after the outage" answers "$SHOP" "${NOW[$SHOP]}"
equals "$SHOP, which does not end without its database" "$(main_pid "app@$SHOP")" "$shop_pid"
ok "both apps have their data again $((SECONDS - back)) seconds after the services started, without a hand on them"

# --------------------------------------------------------------------------------------------------------------
step "12. kill -9 while a database is made"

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
declare -A ENTRY=([postgres]='^\d+$' [mariadb]='^terputus$')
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
step "13. Import a dump"

# A file for the page Impor, sent to the address that a browser uses, because Caddy has a limit for requests as well.
# Arguments: name in DATABASE_ID, file. Result: UPLOAD.
upload() {
  (umask 077 && awk 'NF == 7 { printf "%s%s=%s", (n++ ? "; " : "Cookie: "), $6, $7 } END { print "" }' "$JAR" > "$WORK/cookie.txt")
  CODE="$(
    PANEL_SCHEME=https PANEL_HOST="$SERVER_IP"
    panel_request "/api/databases/${DATABASE_ID[$1]}/import/upload" -X POST --cacert "$SITE_CA" -H "@$WORK/cookie.txt" \
      -H "Origin: https://$SERVER_IP" -H 'Content-Type: application/octet-stream' --data-binary "@$2"
  )"
  rm -f "$WORK/cookie.txt"
  if [[ "$CODE" != "200" ]]; then fail "the upload of $(stat -c %s "$2") bytes answers $CODE"; fi
  equals "bytes that arrived" "$(body .bytes)" "$(stat -c %s "$2")"
  UPLOAD="$(body .upload)"
  equals "$1: uploaded file" "$(sudo stat -c '%U %a' "$UPLOADS" "$UPLOADS/$UPLOAD" | paste -sd' ')" "app-panel 700 app-panel 600"
}
# Arguments: name in DATABASE_ID, how the job has to end.
import() {
  expect_with_code 200 POST "/api/databases/${DATABASE_ID[$1]}/import" "{\"upload\":\"$UPLOAD\"}"
  job_ends "import into the database $1" "$2" 300
  equals "$1: uploads after the import" "$(sudo find "$UPLOADS" -mindepth 1)" ""
  no_leftovers "import into $1"
}
# The dump of mysqldump 8.4 with a row of this run, and larger than any other request to the panel. Argument: SQL in front of
# its last line. The file has the tables that Laravel makes, and a view, a trigger and a procedure of root.
mysql_dump() {
  head -n -1 "$HERE/e2e/mysql-8.4.sql" | sed -f <(printf 's/CATATAN-RAHASIA/%s/\n' "$imported")
  head -c 300000 /dev/zero | tr '\0' x | fold -w 100 | sed 's/^/-- /'
  printf '\n%s\n' "${1:-}"
  tail -n 1 "$HERE/e2e/mysql-8.4.sql"
}
# A row of the file: only the database may have it.
imported="baris-impor-$(random_hex 12)"
add_secret "row of the imported file" "$imported"

turn
before="$(untouched_state "$ARCHIVE")"
found="$(on_the_services)"
cat > "$WORK/import.sql" << 'SQL'
CREATE TABLE notes (id serial PRIMARY KEY, text text NOT NULL);
\! touch /var/tmp/import-ran
COPY notes (text) FROM PROGRAM 'touch /var/tmp/import-ran';
SQL
upload "$ARCHIVE" "$WORK/import.sql"
import "$ARCHIVE" failed
failed_because "the import with a command for psql" "tidak diizinkan di dalam berkas impor"
equals "$ARCHIVE after the refused import" "$(untouched_state "$ARCHIVE")" "$before"

turn
before="$(untouched_state "$SHOP")"
mysql_dump "SELECT text FROM notes INTO OUTFILE '/var/tmp/import-ran';" > "$WORK/import.sql"
upload "$SHOP" "$WORK/import.sql"
import "$SHOP" failed
failed_because "the import that writes a file" "Access denied"
equals "$SHOP after the refused import" "$(untouched_state "$SHOP")" "$before"
if sudo test -e /var/tmp/import-ran; then fail "an imported file ran a command or wrote a file"; fi
equals "what is on the services after both" "$(on_the_services)" "$found"

turn
mysql_dump > "$WORK/import.sql"
upload "$SHOP" "$WORK/import.sql"
uploader="$ACCOUNT"
turn
refused "Berkas unggahan itu tidak ada lagi" POST "/api/databases/${DATABASE_ID[$SHOP]}/import" "{\"upload\":\"$UPLOAD\"}"
as "$uploader" main
old="$(record "$SHOP" .connection.database)"
import "$SHOP" ok
read_job_log
if [[ "$JOB_LOG" != *"Impor selesai: 11 tabel."*"aturan urutan huruf disesuaikan"* ]]; then fail "the log of the import has another result: $(tail -n 3 <<< "$JOB_LOG")"; fi
collect_passwords
new="$(record "$SHOP" .connection.database)"
notes="kerupuk,it's \\n \"soto\"; -- 🍲,$imported"
equals "$SHOP with the imported data" "$(data "$SHOP" /data)" "$new $notes"
if [[ "$new" == "$old" || " $(previous "$SHOP") " != *" $old "* ]]; then fail "$SHOP: $old is not among the databases before"; fi
equals "$SHOP: a note after the import" "$(data "$SHOP" /add/lodeh)" "$new $notes,lodeh"
equals "the trigger and the view of the dump" "$(in_database "$SHOP" <<< 'SELECT count(*) FROM note_log; SELECT count(*) FROM long_notes' | paste -sd' ')" "4 3"
unlock "$SHOP"
expect 200 POST "/api/apps/$SHOP/exec" '{"command":"php artisan migrate --force"}'
job_ends "migration after the import" ok
read_job_log
if [[ "$JOB_LOG" != *"Nothing to migrate"* ]]; then fail "Laravel wants to migrate the imported tables: $JOB_LOG"; fi
all_recorded "import"
ok "$SHOP has the data of MySQL 8.4, and its database before is kept; refused files change nothing, and no file stays"

# --------------------------------------------------------------------------------------------------------------
step "14. Unlink, remove with a last backup, and restore a removed database"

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
if [[ "$JOB_ERROR" != *"masih berisi "*" database"* ]]; then fail "the removal of MariaDB is refused for another reason: $JOB_ERROR"; fi

sudo systemctl stop ci-s3
as owner
expect_with_code 200 POST "/api/databases/${DATABASE_ID[$SHOP]}/remove" "{\"name\":\"$SHOP\",\"withoutBackup\":false}"
job_ends "removal while the storage does not answer" failed 400
failed_because "the removal without a last backup" "cadangan terakhir gagal, jadi database \"$SHOP\" tidak dihapus"
all_recorded "removal without a last backup"
storage_back
declare -A NOTES=()
for app in "${APPS[@]}"; do
  turn
  refused_with_code "Ketik nama database" POST "/api/databases/${DATABASE_ID[$app]}/remove" '{"name":"lain","withoutBackup":false}'
  NOTES[$app]="$(in_database "$app" <<< 'SELECT text FROM notes ORDER BY id' | paste -sd,)"
  turn
  expect_with_code 200 POST "/api/databases/${DATABASE_ID[$app]}/remove" "{\"name\":\"$app\",\"withoutBackup\":false}"
  job_ends "removal of the database $app" ok 300
done
equals "what is on the services" "$(on_the_services)" "" # also not the databases before
expect 200 GET /api/databases
equals "databases in the panel" "$(body '.databases | length')" "0"
expect 200 GET /api/backup
equals "removed databases in the panel" "$(body '[.removed[] | "\(.name) \(.engine)"] | sort | join(", ")')" "$ARCHIVE postgres, $SHOP mariadb"

for app in "${APPS[@]}"; do
  turn
  open_backup "$app" main
  refused_with_code "nama database: 1–48 huruf" POST "/api/databases/${DATABASE_ID[$app]}/backups/restore" "$(file_request '{"as":"nama lain"}')"
  turn
  restore "$app" ok "{\"as\":\"$app-kembali\"}"
  expect 200 GET /api/databases
  DATABASE_ID[$app-kembali]="$(body ".databases[] | select(.name == \"$app-kembali\") | .id")"
  if [[ "${DATABASE_ID[$app-kembali]}" == "${DATABASE_ID[$app]}" ]]; then fail "$app: the new database has the id of the removed one"; fi
  equals "$app: apps of the new database" "$(body ".databases[] | select(.name == \"$app-kembali\") | .links | length")" "0"
  name="$(record "$app-kembali" .connection.database)"
  if [[ "${ENGINE[$app]}" == postgres ]]; then rows="$(sudo -u postgres psql -XqAt -d "$name")"; else rows="$(sudo mariadb -N --raw --default-character-set=utf8mb4 "$name")"; fi <<< 'SELECT text FROM notes ORDER BY id'
  equals "$app: data in the new database" "$(paste -sd, <<< "$rows")" "${NOTES[$app]}"
done
expect 200 GET /api/backup
equals "removed databases after that" "$(body '.removed // [] | length')" "0"
all_recorded "removed databases restored"
unlock "$ARCHIVE"
expect 200 POST "/api/databases/${DATABASE_ID[$ARCHIVE-kembali]}/links" "{\"app\":\"$ARCHIVE\",\"variables\":[{\"name\":\"DATABASE_URL\",\"part\":\"url\"}]}"
equals "$ARCHIVE with the new database" "$(body .restart.ok) $(data "$ARCHIVE" /data)" "true $(record "$ARCHIVE-kembali" .connection.database) ${NOTES[$ARCHIVE]}"
expect 200 DELETE "/api/databases/${DATABASE_ID[$ARCHIVE-kembali]}/links/$ARCHIVE" '{"keepValues":false}'
for app in "${APPS[@]}"; do
  turn
  expect_with_code 200 POST "/api/databases/${DATABASE_ID[$app-kembali]}/remove" "{\"name\":\"$app-kembali\",\"withoutBackup\":true}"
  job_ends "removal of the database $app-kembali" ok
done
equals "what is on the services" "$(on_the_services)" ""
ok "nothing is removed without a last backup unless that is asked for, and a removed database comes back as a new one"

# --------------------------------------------------------------------------------------------------------------
step "15. A MySQL of somebody else, in a container"

root_password="$(cat "$E2E_MYSQL_PASSWORD_FILE")"
add_secret "password of the root of MySQL in the container" "$root_password"
container_password="wadah-$(random_hex 12)"
add_secret "password of MySQL in the container" "$container_password"
container_sql() {
  MYSQL_PWD="$root_password" mariadb --protocol=tcp -h 127.0.0.1 -P "$E2E_MYSQL_PORT" -u root -N
}
container_ready() { container_sql <<< 'SELECT 1' > /dev/null 2>&1; }
wait_until 120 "MySQL in the container" container_ready
container_sql <<< "CREATE USER 'lapak'@'%' IDENTIFIED BY '$container_password';
  CREATE DATABASE lapak; CREATE DATABASE lapak_kosong; CREATE DATABASE lapak_isi; CREATE TABLE lapak_isi.milik_orang (n int);
  GRANT ALL ON \`lapak\`.* TO 'lapak'@'%'; GRANT ALL ON \`lapak\\_kosong\`.* TO 'lapak'@'%'; GRANT ALL ON \`lapak\\_isi\`.* TO 'lapak'@'%';"
# Argument: name of the database there.
container_connection() {
  E2E_PASSWORD="$container_password" jq -nc --arg database "$1" --argjson port "$E2E_MYSQL_PORT" \
    '{engine: "mysql", host: "127.0.0.1", port: $port, database: $database, user: "lapak", password: env.E2E_PASSWORD, tls: "off", ca: null, options: ""}'
}
as owner
unlock "$SHOP"
expect 200 POST /api/databases/connect "$(container_connection lapak | jq -c --argjson variables "$LARAVEL_VARIABLES" \
  '{name: "lapak", backup: true, app: "toko", variables: $variables, connection: .}')"
DATABASE_ID[lapak]="$(body .database.id)"
equals "$SHOP with MySQL in a container" "$(body '"\(.restart.ok) \(.database.origin) \(.database.engine)"')" "true connected mysql"
expect 200 POST "/api/apps/$SHOP/exec" '{"command":"php artisan migrate --force"}'
job_ends "migration in the container" ok
equals "$SHOP: a note in the container" "$(data "$SHOP" /add/gula)" "lapak gula"
server_is "$SHOP" '^8\.4\.'
back_up lapak
open_backup lapak main
container_sql <<< "UPDATE lapak.notes SET text = 'rusak'"

refused_with_code "isi koneksi database kosong" POST "/api/databases/${DATABASE_ID[lapak]}/backups/restore" "$(file_request)"
refused_with_code "sedang memakai database itu" POST "/api/databases/${DATABASE_ID[lapak]}/backups/restore" \
  "$(file_request "$(container_connection lapak | jq -c '{connection: .}')")"
turn
restore lapak failed "$(container_connection lapak_isi | jq -c '{connection: .}')"
failed_because "the restore into a database with a table" "database tujuan sudah berisi tabel"
equals "tables in the filled database" "$(container_sql <<< "SELECT table_name FROM information_schema.tables WHERE table_schema = 'lapak_isi'")" "milik_orang"
equals "$SHOP after the refusals" "$(data "$SHOP" /data)" "lapak rusak"
# Two records of one database: removing or restoring one of them would damage the other.
managed="database itu sudah dikelola Shiplite di server ini; pakai database lain"
as owner
refused "$managed" POST /api/databases/connect "$(container_connection lapak | jq -c '{name: "lapak dua", backup: false, connection: .}')"
expect 200 POST /api/databases/connect "$(container_connection lapak_kosong | jq -c '{name: "lapak dua", backup: false, connection: .}')"
other="$(body .database.id)"
turn
restore lapak failed "$(container_connection lapak_kosong | jq -c '{connection: .}')"
failed_because "the restore into a database of another record" "$managed"
expect 200 POST "/api/databases/$other/forget" '{}'
equals "$SHOP after that refusal" "$(data "$SHOP" /data)" "lapak rusak"
turn
restore lapak ok "$(container_connection lapak_kosong | jq -c '{connection: .}')"
equals "$SHOP after the restore" "$(data "$SHOP" /data)" "lapak_kosong gula"
equals "database before" "$(previous lapak)" "lapak"
turn
refused_with_code "kata sandi hanya dapat diganti untuk database yang dibuat Shiplite" POST "/api/databases/${DATABASE_ID[lapak]}/password" '{}'
go_back_to lapak lapak
equals "$SHOP in the database before" "$(data "$SHOP" /data)" "lapak rusak"
as owner
unlock "$SHOP"
expect 200 DELETE "/api/databases/${DATABASE_ID[lapak]}/links/$SHOP" '{"keepValues":false}'
expect 200 POST "/api/databases/${DATABASE_ID[lapak]}/forget" '{}'
equals "both databases after Shiplite forgot them" "$(container_sql <<< 'SELECT text FROM lapak.notes UNION ALL SELECT text FROM lapak_kosong.notes' | paste -sd' ')" "rusak gula"
no_leftovers "MySQL in a container"

# The same MySQL as the source of a new database here, for no app yet.
as owner
expect 200 POST /api/databases '{"engine":"mariadb","name":"salinan"}'
DATABASE_ID[salinan]="$(body .database.id)" ENGINE[salinan]=mariadb
turn
expect_with_code 200 POST "/api/databases/${DATABASE_ID[salinan]}/import" "$(container_connection lapak_kosong | jq -c '{connection: .}')"
job_ends "copy of a database" ok 300
collect_passwords
equals "copied notes" "$(in_database salinan <<< 'SELECT text FROM notes')" "gula"
equals "the source after the copy" "$(container_sql <<< 'SELECT text FROM lapak_kosong.notes')" "gula"
all_recorded "copy"
no_leftovers "copy"
turn
expect_with_code 200 POST "/api/databases/${DATABASE_ID[salinan]}/remove" '{"name":"salinan","withoutBackup":true}'
job_ends "removal of the copy" ok
equals "what is on the services" "$(on_the_services)" ""
ok "backed up, restored into an empty database only, and copied; what somebody else made is never dropped"

# --------------------------------------------------------------------------------------------------------------
step "16. A new server"

for engine in postgres mariadb; do
  as "$([[ "$engine" == postgres ]] && echo helper || echo owner)"
  expect_with_code 200 POST "/api/databases/services/$engine/uninstall" '{}'
  job_ends "removal of $engine" ok 300
done
equals "services" "$(services)" "postgres=absent/postgres/false mariadb=absent/mariadb/false"
equals "ports of the services" "$(sudo ss -Hltn 'sport = :5432 or sport = :3306')" ""
echo "  PostgreSQL and MariaDB are gone"

# What a new server does not have.
sudo mkdir -m 700 "$WORK/lost"
for file in "$DATABASES" /etc/shiplite/backup.json /etc/shiplite/backup-kept.json /var/lib/shiplite/backup-state.json; do
  if sudo test -e "$file"; then sudo mv "$file" "$WORK/lost/"; fi
done
expect 200 GET /api/databases
equals "databases of the new server" "$(body '.databases | length')" "0"
expect 404 GET "/api/databases/${DATABASE_ID[$SHOP]}/backups"
started=$SECONDS
(umask 077 && printf '%s\n' "${PRIVATE_KEY[main]}" > "$WORK/backup.key")
in_terminal storage "$(
  # shellcheck source=/dev/null
  . "$WORK/s3.env"
  E2E_S3_SECRET="$S3_SECRET_KEY" jq -nc --arg e "$S3_ENDPOINT" --arg b "$S3_BUCKET" --arg a "$S3_ACCESS_KEY" \
    '[["Endpoint S3", $e], ["Nama bucket", $b], ["Access Key ID", $a], ["Secret Access Key", env.E2E_S3_SECRET]]'
)" backup-setup --public-key "${PUBLIC_KEY[main]}" --region "$(sed -n 's/^S3_REGION=//p' "$WORK/s3.env")"
# The old values come back with the data of the app. The database is not there yet, so one of the two apps does not start.
for app in "${APPS[@]}"; do
  TERMINAL_MAY_FAIL=1 in_terminal "data of $app" "[[\"Ketik nama aplikasi\", \"$app\"]]" backup-restore "$app" --with-env --key-file "$WORK/backup.key"
  if [[ "$TERMINAL" != *"✓ Dipulihkan dari "*" .env"* ]]; then fail "the data of $app did not come back: $(redact <<< "$TERMINAL")"; fi
  if (($(variables_like "$app" 'DB_|DATABASE') == 0)); then fail "$app does not have the values of the lost server"; fi
done
in_terminal "backups of the lost server" '[]' db backups --found
found="$TERMINAL"
for app in "${APPS[@]}"; do
  id="${DATABASE_ID[$app]}"
  if ! grep -q "^$id " <<< "$found"; then fail "$app: --found does not name $id: $found"; fi
  in_terminal "installation of ${ENGINE[$app]}" '[["Ketik ya", "ya"]]' db install "${ENGINE[$app]}"
  in_terminal "verification of $id" '[]' db verify "$id" latest --key-file "$WORK/backup.key"
  if [[ "$TERMINAL" != *"Isinya database \"$app\" dari"* ]]; then fail "$app: the verification does not say the name of the database: $TERMINAL"; fi
  in_terminal "restore of $id" "[[\"Ketik nama database\", \"$app\"]]" db restore "$id" --as "$app" --key-file "$WORK/backup.key"
  collect_passwords
  in_terminal "link of $app" '[["Ketik ya", "ya"]]' db link "$app" "$app" --replace
  equals "$app on the new server" "$(data "$app" /data)" "$(record "$app" .connection.database) ${NOTES[$app]}"
  equals "$app: unit" "$(database_unit "$app")" "linked"
done
rm -f "$WORK/backup.key"
sudo rm -rf "$WORK/lost"
all_recorded "new server"
no_leftovers "new server"
echo "  back after $((SECONDS - started)) seconds"
for app in "${APPS[@]}"; do
  DATABASE_ID[$app]="$(record "$app" .id)"
  turn
  unlock "$app"
  expect 200 DELETE "/api/databases/${DATABASE_ID[$app]}/links/$app" '{"keepValues":false}'
  expect_with_code 200 POST "/api/databases/${DATABASE_ID[$app]}/remove" "{\"name\":\"$app\",\"withoutBackup\":true}"
  job_ends "removal of the database $app" ok
  in_terminal "removal of ${ENGINE[$app]}" "[[\"Ketik ${ENGINE[$app]}\", \"${ENGINE[$app]}\"]]" db uninstall "${ENGINE[$app]}"
done
ok "the commands of the manual bring back both databases, and the apps have their data again"

# --------------------------------------------------------------------------------------------------------------
step "17. MySQL from Ubuntu's package"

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
# These markers are meant to be found: they prove that step 18 looks in every place.
marker="penanda-$(random_hex 8)"
for place in journald proses log audit; do add_secret "penanda-$place" "$marker"; done
expect 200 POST "/api/apps/$SHOP/exec" "{\"command\":\"sh -c \\\"php artisan migrate --force && echo $marker && sleep 2\\\"\"}"
job_ends "migration in MySQL" ok
equals "$SHOP: a note in MySQL" "$(data "$SHOP" /add/teh)" "toko_lama teh"
server_is "$SHOP" '^8\.[0-9.]+-[0-9]ubuntu'
ok "MySQL $(jq -r .server "$WORK/data.json") stays as it is, and $SHOP uses it"

# --------------------------------------------------------------------------------------------------------------
step "18. No password and no key anywhere else"

collect_secrets
collect_passwords
sudo pkill -TERM -f 'secrets\.mjs watch' || true
WATCH_PID=""
wait_until 10 "list of processes" sudo test -s "$PROCESSES"
sudo node --disable-warning=ExperimentalWarning "$HERE/e2e/secrets.mjs" scan "$SECRETS" "$STARTED" "$PROCESSES" "$WORK" \
  || fail "a secret was left behind in the places named above"
equals "Shiplite units that failed" "$(systemctl list-units --all --failed --no-legend --plain 'shiplite-*' 'app@*' | awk '{ print $1 }')" ""
no_leftovers "all of this"
equals "list of databases" "$(sudo stat -c '%U:%G %a' "$DATABASES")" "root:root 600"
ok "journald, job records, logs, the panel's database, /tmp and the process arguments that were caught are clean"
sleep 1 # for tee
redact < "$OUTPUT" > "$WORK/redacted.txt"
if ! cmp -s "$WORK/redacted.txt" "$OUTPUT"; then fail "this script has printed a secret"; fi
ok "the output of this script is clean ($(grep -c . "$SECRETS") secrets)"

printf '\n✓ e2e database passed\n'

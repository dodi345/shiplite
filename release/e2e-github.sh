#!/usr/bin/env bash
# End-to-end test of "connect GitHub", through the panel's HTTP routes, on Ubuntu with real systemd, Caddy and SSH and
# without a Cloudflare token. GitHub is the fake in e2e/github.mjs; its build machine (e2e/runner/) executes the real
# steps of .github/workflows/deploy.yml in a container and deploys over SSH with the key from the repository's secrets.
# Used by the github-test job in .github/workflows/ci.yml, from the checkout, after Shiplite and the panel are installed.
#
#   1      a new server has no connection of any kind
#   2-3    the App is created from the panel's form, returned through /github/callback, and installed
#   4      the API address: only root can change it, no request can
#   5-6    eleven starter repositories without deploy.json: the engine's proposal, one pull request, merged, healthy.
#          Laravel 10, 12 and 13, CodeIgniter, and PHP without a framework each get the PHP version of the proposal,
#          installed from the panel. Their pages are checked by title and contents, not only by status
#   7      what a PHP app knows about its visitor (https, address), sessions, uploads, SQLite
#   8      a second deployment keeps uploads, SQLite and the sessions CodeIgniter stores in writable/; a version whose front
#          page fails is refused, and its error is in the journal and in the log of the deployment, not in the answer
#   9      an automatic update of PHP while the app runs: the app uses the new one, and `shiplite check` agrees
#   10     Rust makes an HTTPS request; manual domains and the real DNS resolver
#   11     a failed build keeps the running version; a rotated key goes straight into the repository's secrets
#   12     six deployments that fail for six reasons: the panel, `shiplite explain` and one message on a fake Telegram
#          (e2e/outside.mjs) name the right one, the version before answers, the next good deployment ends it, and no
#          secret of the apps is in any of these
#   13     an app is removed together with its secrets
#   14     the callback address while the panel is down
#   15     no secret in journald, job records, logs, audit, or process arguments
#
#   E2E_RUNNER_IMAGE=<image>     built from release/e2e/runner; this script starts the build machine
#   E2E_RUNNER_EXTERNAL=<folder> instead: a build machine started elsewhere uses the control socket in this folder
#
# Changes a lot on the server, even what dpkg knows about installed packages (step 9): only for a server that is thrown
# away afterwards. Needs sudo, curl, jq, git, node 24, python3-yaml, and unattended-upgrades that is switched on.
set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
E2E_NAME="e2e GitHub"
# shellcheck source=release/e2e-lib.sh
. "$HERE/e2e-lib.sh"
# shellcheck source=release/e2e-github-lib.sh
. "$HERE/e2e-github-lib.sh"

PANEL_SCHEME="http"
PANEL_HOST="localhost:4600"
CURL_MAX_TIME=60
SERVER_IP="203.0.113.10"           # the address given to panel-deploy; RFC 5737, so it exists on this machine only
VISITOR_IP="198.51.100.20"         # a visitor with an address of its own, also RFC 5737 and only on this machine
DECOY_PORT=4811
OUTSIDE_PORT=4812                  # the fake Telegram
OUTSIDE="$WORK/outside"
OUTSIDE_SITE="/etc/caddy/sites/_ci-outside.caddy"
PANEL_CA="/usr/local/share/ci-caddy-root.crt"
PANEL_DROP_IN="/etc/systemd/system/app@panel.service.d/90-ci-ca.conf"
NO_SWAP="/etc/systemd/system/app@flask.service.d/90-ci-no-swap.conf"
CADDY_OPTIONS="/etc/caddy/global.d/90-ci.caddy"
CADDY_ROOT="/var/lib/caddy/.local/share/caddy/pki/authorities/local/root.crt"
SITE_CA="$WORK/caddy-root.crt"
ONLY_PHP="/etc/apt/apt.conf.d/99-ci-only-php"
BUILD_WAIT=600
PROCESSES="$WORK/proses.txt"
GITHUB="${E2E_RUNNER_EXTERNAL:-$WORK/github}"
STARTED="@$(date +%s)"
PIDS=()
WATCH_PID=""
RUNNER_PID=""
OUTSIDE_PID=""
ADDRESSES_ADDED=()

# Order = order of the pull requests. Express first: the shortest build shows problems early.
PHP_APPS=(php-plain codeigniter laravel-10 laravel-12 laravel)
APPS=(express astro flask go bun rust "${PHP_APPS[@]}")
declare -A LANGUAGE=([express]=node [astro]=static [flask]=python [go]=go [bun]=bun [rust]=rust)
declare -A FRAMEWORK=([express]=express [astro]=astro [flask]=flask [bun]=hono [laravel-10]=laravel [laravel-12]=laravel
  [laravel]=laravel)
for app in "${PHP_APPS[@]}"; do LANGUAGE[$app]=php; done
# What the proposal has to say, and the server has to get for it. Nothing here is given to the panel.
declare -A RUNTIME=([express]="node 24" [flask]="python 3.12" [php-plain]="php 8.5" [codeigniter]="php 8.5"
  [laravel-10]="php 8.3" [laravel-12]="php 8.5" [laravel]="php 8.6")
declare -A EXPECTED_HEALTH=([php-plain]=/ [codeigniter]=/ [laravel-10]=/ [laravel-12]=/up [laravel]=/up)
declare -A EXPECTED=([express]="Express" [astro]="<h1>Astro</h1>" [flask]="Hello, World!" [go]="Hello from Go!"
  [bun]="Hello Hono!" [rust]="Hello from Rust!")
# Projects that are fetched while the test runs: the newest release of each line. The commit id is also the checksum. Lock
# files and small changes are in e2e/repos/<app>.
declare -A COMMIT=(
  [laravel-10]="laravel/laravel d3287461e15862d1c7a8f10925988b4f1640d92b"           # v10.3.3
  [laravel-12]="laravel/laravel 945f4e5a9fd3695dc0ee512f497c650fb82cfbb8"           # v12.12.2
  [laravel]="laravel/laravel 06d016a364a37430eec9cbc52209adce3d7667ce"              # v13.11.0
  [codeigniter]="codeigniter4/appstarter bd19f999b7a74a4cebdb509ea2ee3518cee16158"  # v4.7.7
)
INSTALLED=()                       # runtimes the panel had to install
declare -A REPO_ID=() PORT=() HEALTH=() VERSION_NOW=()
# Step 12: why the deployment of each app fails. The titles are those of engine/lib/failure-rules.js.
BROKEN=(express astro bun php-plain go flask)
declare -A TITLE=([express]="Versi paket tidak ada" [astro]="Secret GitHub untuk server kosong" [bun]="Server menolak kunci deployment"
  [php-plain]="Variabel belum diisi" [go]="Aplikasi memakai port yang salah" [flask]="RAM habis saat dinyalakan")
declare -A FOUND_BY=([express]=github [astro]=github [bun]=github [php-plain]=server [go]=server [flask]=server)
declare -A ACTION=([express]=open-run [astro]=github-link [bun]=github-link [php-plain]=variables [go]=edit-manifest [flask]=edit-manifest)
declare -A PUSHED=() UNDO=()
OTHER_PORT=4899                    # where go listens instead of on the port in its deploy.json
MONITOR_WAIT=360                   # the panel looks at GitHub every five minutes
declare -A ACCOUNT_SECRET=() ACCOUNT_STEP=()

github_cleanup() {
  if [[ -n "$WATCH_PID" ]]; then sudo pkill -TERM -f 'secrets\.mjs watch' || true; fi
  if ((${#PIDS[@]} > 0)); then kill "${PIDS[@]}" 2> /dev/null || true; fi
  # The build machine removes its containers, which hold deploy keys, before it ends.
  if [[ -n "$RUNNER_PID" ]]; then
    kill "$RUNNER_PID" 2> /dev/null || true
    wait "$RUNNER_PID" || true
  fi
  stop_github
  if [[ -n "$OUTSIDE_PID" ]]; then
    kill "$OUTSIDE_PID" 2> /dev/null || true
    # /etc/hosts stays as it is: the panel still has the bot of the test, and would now use it at the real Telegram.
    sudo rm -f -- "$OUTSIDE_SITE" "$PANEL_DROP_IN" "$PANEL_CA" "$NO_SWAP"
    sudo systemctl daemon-reload
    sudo systemctl reload caddy || true
  fi
  for address in "${ADDRESSES_ADDED[@]}"; do sudo ip address del "$address/32" dev lo || true; done
  sudo rm -f -- "$ONLY_PHP"
  if sudo test -e "$CADDY_OPTIONS"; then
    sudo rm -f -- "$CADDY_OPTIONS"
    sudo systemctl reload caddy || true
  fi
  sudo rm -f -- "$PROCESSES"
  e2e_cleanup
}
trap github_cleanup EXIT

diagnose() {
  collect_secrets 2> /dev/null || true
  echo "--- last answer of the panel (HTTP $CODE): $(head -c 2000 "$BODY") $(cat "$CURL_ERROR")"
  echo "--- fake GitHub: $(github state <<< '{}' | jq -c '{faults, queue}')"
  if [[ -n "$OUTSIDE_PID" ]]; then echo "--- fake Telegram: $(outside state <<< '{}' | jq -c '[.strangers, .people.server.messages]')"; fi
  for app in "${!PUSHED[@]}"; do echo "--- failures of $app: $(sudo cat "/srv/apps/$app/failures.json")"; done
  for log in "$GITHUB"/run-*.log; do
    if [[ -f "$log" ]]; then echo "--- $log"; tail -n 40 "$log"; fi
  done
  sudo systemctl list-units --all --no-pager --no-legend 'app@*' 'shiplite-*' caddy.service
  sudo journalctl --since="$STARTED" --no-pager -n 60 -t shiplite-agent -t shiplite-job
  sudo journalctl --since="$STARTED" --no-pager -n 60 -u 'app@*'
  sudo tail -n 40 /var/log/unattended-upgrades/unattended-upgrades.log
  if [[ -n "$JOB" ]]; then sudo sh -c 'cat "$1"/job.json; tail -c 4000 "$1"/log.*' sh "/var/lib/shiplite/jobs/$JOB"; fi
}

# One panel account per app: a 2FA code is accepted once per account, so a single account would wait 30 seconds each time.
use_account() {
  if [[ -n "${ACCOUNT:-}" ]]; then ACCOUNT_STEP[$ACCOUNT]="$LAST_STEP"; fi
  ACCOUNT="$1"
  JAR="$WORK/cookies-$1.txt"
  SECRET="${ACCOUNT_SECRET[$1]:-}"
  LAST_STEP="${ACCOUNT_STEP[$1]:-0}"
}

new_account() {
  local output code
  use_account "$1"
  if [[ "$1" == "owner" ]]; then output="$(sudo shiplite panel-setup-code)"; else output="$(sudo shiplite panel-user add "$1")"; fi
  code="$(setup_code <<< "$output")"
  if [[ -z "$code" ]]; then fail "no setup code for the panel account $1"; fi
  create_account "$code" "$1" "$(random_hex 12)"
  ACCOUNT_SECRET[$1]="$SECRET"
}

# A request straight to admin.sock, as root. Argument: JSON.
agent() {
  sudo node -e '
    const socket = require("node:net").connect("/run/shiplite/admin.sock");
    socket.end(`${process.argv[1]}\n`);
    socket.pipe(process.stdout);
  ' "$1"
}

# The newest run has ended at GitHub. Arguments: app, run id.
run_ended() {
  github state <<< '{}' | jq -e --argjson id "$2" 'any(.repos[].runs[]; .id == $id and .status == "completed")' > /dev/null
}

# What the panel shows for the app: "<pull request state> <workflow state> <failed step>".
progress() {
  expect 200 GET "/api/apps/$1/github"
  body '"\(.pull.state) \(.run.status) \(.run.step)"'
}

# The app answers on its port and through Caddy with a certificate, with the page it is meant to have. Argument: app.
healthy() {
  local app="$1" page="$WORK/page-$1.html" status
  if [[ -n "${PORT[$app]}" ]]; then
    curl -fsS --max-time 10 -o /dev/null "http://127.0.0.1:${PORT[$app]}${HEALTH[$app]}" || fail "$app does not answer ${HEALTH[$app]}"
  fi
  status="$(site_get "$app.example.test" / -o "$page" -w '%{http_code}')" || fail "$app does not answer through Caddy"
  equals "$app: status of the front page" "$status" "200"
  if [[ "${LANGUAGE[$app]}" == "php" ]]; then
    php_page "$app" "$page"
  elif ! grep -qF "${EXPECTED[$app]}" "$page"; then
    fail "$app answers something else: $(head -c 300 "$page")"
  fi
}

# Version of a package in the lock file of an app. Arguments: app, package.
locked() {
  jq -r --arg name "$2" '.packages[] | select(.name == $name) | .version' "$HERE/e2e/repos/$1/composer.lock"
}

# The front page of a PHP app: title, contents, no error text, no address without https, and the PHP that runs it.
# Arguments: app, file with the page.
php_page() {
  local app="$1" page="$2" title="Laravel" texts=() problem asset
  case "$app" in
    php-plain) title="Buku tamu" texts=("Jumlah pesan: ") ;;
    codeigniter) title="Welcome to CodeIgniter 4!" texts=("Welcome to CodeIgniter $(locked "$app" codeigniter4/framework | tr -d v)") ;;
    # This page names both versions itself.
    laravel-10) texts=("Laracasts" "Laravel $(locked "$app" laravel/framework) (PHP v8.3.") ;;
    *) texts=("Laracasts" "Let's get started" "https://$app.example.test/build/assets/") ;;
  esac
  problem="$(node "$HERE/e2e/page.mjs" "$title" "${texts[@]}" < "$page")" || fail "$app: $problem"
  if grep -qF "http://$app.example.test" "$page"; then fail "$app: the page has an address without https"; fi
  equals "$app: PHP that runs it" "$(php_of "$app")" "php-fpm${RUNTIME[$app]#php }"
  asset="$(grep -oE "https://$app\.example\.test/build/assets/[A-Za-z0-9_.-]+\.css" "$page" | head -n 1 || true)"
  if [[ -n "$asset" ]]; then
    equals "$app: style sheet of the page" "$(site_get "$app.example.test" "${asset#https://*.test}" -o /dev/null -w '%{http_code} %{content_type}')" \
      "200 text/css; charset=utf-8"
  elif [[ "$app" == "laravel" || "$app" == "laravel-12" ]]; then
    fail "$app: the page has no style sheet"
  fi
}

# A runtime that the proposal needs and the server does not have is installed from the panel, as in the form.
# Arguments: language, version.
need_runtime() {
  expect 200 GET /api/runtimes
  if [[ "$(jq --arg lang "$1" --arg version "$2" 'any(.installed[]; .lang == $lang and .version == $version)' "$BODY")" == "true" ]]; then return; fi
  expect 200 POST /api/runtimes "{\"action\":\"add\",\"lang\":\"$1\",\"version\":\"$2\"}"
  job_ends "runtime $1 $2" ok 600
  INSTALLED+=("$1 $2")
}

# A project from GitHub with the files of e2e/repos on top. Argument: app.
fetch_project() {
  local dir="$WORK/$1" repo commit
  read -r repo commit <<< "${COMMIT[$1]}"
  git init -q "$dir"
  git -C "$dir" fetch -q --depth 1 "https://github.com/$repo" "$commit"
  git -C "$dir" checkout -q FETCH_HEAD
  cp -R "$HERE/e2e/repos/$1/." "$dir/"
}

# {port} in the start command → a port. Argument: port; deploy.json on stdin.
with_port() {
  jq -c --arg port "$1" 'if .start then .start |= map(gsub("[{]port[}]"; $port)) else . end'
}

# Checks the proposal, registers the app, fills its variables and opens the pull request. Argument: app.
propose() {
  local app="$1" id="${REPO_ID[$1]}" proposal manifest runtime values='{}'
  use_account "user-$app"
  expect 200 GET "/api/github/repos/$id"
  proposal="$(cat "$BODY")"
  equals "$app: language and framework" "$(body '"\(.language) \(.framework // "")"')" "${LANGUAGE[$app]} ${FRAMEWORK[$app]:-}"
  equals "$app: existing Shiplite files" "$(body '"\(.existing.deployJson) \(.existing.workflow)"')" "null false"
  body '.warnings[] | "  \(.code)"' | tr '\n' ' '
  echo
  runtime="$(body '.manifest | select(IN(.type; "node", "python", "php")) | "\(.type) \(.[.type])"')"
  equals "$app: runtime" "$runtime" "${RUNTIME[$app]:-}"
  # shellcheck disable=SC2086 # two words
  if [[ -n "$runtime" ]]; then need_runtime $runtime; fi

  # Only name, domain and port are filled in, as the form does; its first check also uses 4500 for {port}.
  manifest="$(jq -c --arg name "$app" '.manifest + {name: $name, domains: ["\($name).example.test"]}' <<< "$proposal")"
  expect 200 POST /api/manifest/check "$(with_port 4500 <<< "$manifest" | jq -c '{manifest: .}')"
  equals "$app: proposal" "$(body '.problems | join("; ")')" ""
  PORT[$app]=""
  if [[ "${LANGUAGE[$app]}" != "static" ]]; then
    PORT[$app]="$(body .port)"
    manifest="$(with_port "${PORT[$app]}" <<< "$manifest" | jq -c --argjson port "${PORT[$app]}" '.port = $port')"
  fi
  HEALTH[$app]="$(jq -r '.health // "/"' <<< "$manifest")"
  if [[ -n "${EXPECTED_HEALTH[$app]:-}" ]]; then equals "$app: health" "${HEALTH[$app]}" "${EXPECTED_HEALTH[$app]}"; fi

  expect_with_code 200 POST /api/apps "$(jq -c --arg name "$app" --arg port "${PORT[$app]}" '{
    name: $name, port: ($port | if . == "" then null else tonumber end), key: false,
    dns: {domain: "\($name).example.test", mode: "manual"},
    origin: {language, framework, repo}}' <<< "$proposal")"
  equals "$app: key in the answer" "$(body 'has("privateKey")')" "false"
  equals "$app: keys on the server before setup" "$(authorized_lines "$app")" "0"

  if [[ "$app" == "laravel-10" ]]; then
    # Its errors go to the log that the panel shows, instead of a file in storage/.
    values="$(E2E_KEY="$laravel_key" jq -nc '{values: {APP_KEY: env.E2E_KEY, LOG_CHANNEL: "stderr"}}')"
    expect 200 PUT "/api/apps/$app/env" "$values"
  elif [[ "$app" == laravel* ]]; then
    # What the warnings of the proposal ask for, and files instead of database tables, because nothing is migrated.
    values="$(E2E_KEY="$laravel_key" jq -nc '{values: {APP_KEY: env.E2E_KEY, DB_DATABASE: "storage/app/database.sqlite", SESSION_DRIVER: "file", CACHE_STORE: "file"}}')"
    expect 200 PUT "/api/apps/$app/env" "$values"
  elif [[ "$app" == "express" ]]; then
    # An app's own variable must not reach the job that talks to GitHub.
    expect 200 PUT "/api/apps/$app/env" "{\"values\":{\"SHIPLITE_GITHUB_API\":\"http://127.0.0.1:$DECOY_PORT\"}}"
  fi

  expect_with_code 200 POST "/api/apps/$app/github" "$(jq -c --argjson repo "$id" '{repo: $repo, manifest: .}' <<< "$manifest")"
  job_ends "$app: github-setup" ok
  equals "$app: progress before the merge" "$(progress "$app")" "open null null"
  equals "$app: address of the pull request" "$(body .pull.url)" "https://github.com/contoh/$app/pull/1"
  equals "$app: keys on the server after setup" "$(authorized_lines "$app")" "1"
}

# Merges the pull request and leaves the build running. Hasil: RUN.
merge() {
  local answer
  answer="$(github merge <<< "{\"repo\":\"$1\"}")" || fail "$1: the pull request cannot be merged"
  # deploy.json is the proposal, except for name, domain, and port.
  equals "$1: files in the pull request" "$(jq -r '.changed | join(" ")' <<< "$answer")" ".github/workflows/deploy.yml deploy.json"
  RUN="$(jq -r .run <<< "$answer")"
}

# Number of keys of this app that the server accepts.
authorized_lines() {
  sudo awk -v comment="deploy-$1" '$NF == comment { n++ } END { print n + 0 }' /home/deploy/.ssh/authorized_keys
}

# One action at the fake Telegram.
outside() {
  node "$HERE/e2e/outside.mjs" "$1" "$OUTSIDE"
}

# The messages that reached Telegram about failed deployments of an app, one line of JSON each. There are others: Caddy's own
# certificates are only valid for hours, and the panel did not trust them until start_telegram.
messages_about() {
  outside state <<< '{}' | jq -c --arg start "Deployment $1 gagal " '.people.server.messages[] | select(contains($start))'
}

told() {
  [[ -n "$(messages_about "$1")" ]]
}

# The panel sends its messages to a fake Telegram from now on: its real name leads to this machine, where Caddy answers.
# Only root can do that; the package has no such setting.
start_telegram() {
  local bot started_at
  mkdir -p "$OUTSIDE"
  node "$HERE/e2e/outside.mjs" serve "$OUTSIDE_PORT" "$OUTSIDE" > "$WORK/outside.txt" 2>&1 &
  OUTSIDE_PID=$!
  wait_until 20 "fake Telegram" test -S "$OUTSIDE/control.sock"
  echo '127.0.0.1 api.telegram.org' | sudo tee -a /etc/hosts > /dev/null
  printf 'https://api.telegram.org {\n\ttls internal\n\treverse_proxy 127.0.0.1:%s\n}\n' "$OUTSIDE_PORT" | sudo tee "$OUTSIDE_SITE" > /dev/null
  sudo install -m 644 "$CADDY_ROOT" "$PANEL_CA"
  sudo mkdir -p "$(dirname "$PANEL_DROP_IN")"
  printf '[Service]\nEnvironment=NODE_EXTRA_CA_CERTS=%s\n' "$PANEL_CA" | sudo tee "$PANEL_DROP_IN" > /dev/null
  sudo systemctl daemon-reload
  sudo systemctl reload caddy
  sudo systemctl restart app@panel
  wait_panel_ok /api/health || fail "the panel does not come back"

  bot="1000000001:$(random_hex 20)"
  add_secret "Telegram bot" "${bot#*:}"
  E2E_BOT="$bot" jq -nc '{name: "server", bot: env.E2E_BOT, chat: "9000001"}' | outside person > /dev/null
  use_account owner
  expect 200 GET /api/notifications
  started_at="$(body .startedAt)"
  expect_with_code 202 PUT /api/notifications "$(E2E_BOT="$bot" jq -nc '{values: {TELEGRAM_BOT_TOKEN: env.E2E_BOT, TELEGRAM_CHAT_ID: "9000001"}}')"
  wait_until 90 "restart of the panel with its new channel" notifications_applied "$started_at"
  expect 200 POST /api/alerts/test '{"channel":"telegram"}'
}

# Argument: when the panel started before.
notifications_applied() {
  call GET /api/notifications
  [[ "$CODE" == "200" && "$(body .startedAt)" != "$1" && "$(body .lastSave.state)" == "applied" ]]
}

# --------------------------------------------------------------------------------------------------------------
step "1. A new server has no connection"

sudo node "$HERE/e2e/secrets.mjs" watch "$PROCESSES" &
WATCH_PID=$!
wait_panel_ok /api/health || fail "the panel does not answer at http://localhost:4600"
# The secret DEPLOY_HOST comes from here. Any other address would make the build machine contact somebody's real server.
equals "address of the server" "$(sudo jq -r .ip /etc/shiplite/panel.json)" "$SERVER_IP"
new_account owner
expect 200 GET /api/connections
equals "connections of a new server" "$(body 'del(.steps) | map_values(.state) | to_entries | map("\(.key)=\(.value)") | sort | join(" ")')" \
  "access=none cloudflare=none discord=none github=none healthchecks=none storage=none telegram=none"
equals "files of connections" "$(sudo find /etc/shiplite /var/lib/shiplite -maxdepth 1 \
  \( -name 'github*' -o -name 'dns*' -o -name 'backup*' \) -printf '%f ')" ""
equals "PHP on a new server" "$({ dpkg-query -W -f='${db:Status-Status} ${Package}\n' 'php*' 2> /dev/null || true; } | awk '$1 == "installed" { print $2 }' | paste -sd' ')" ""
if sudo grep -rlF SHIPLITE_GITHUB_API /etc/systemd /etc/shiplite /etc/environment > /dev/null; then
  fail "a new server has a setting for the address of the GitHub API"
fi
ok "every connection is \"none\" and nothing is stored"

# --------------------------------------------------------------------------------------------------------------
step "2. Create the GitHub App"

for app in "${APPS[@]}"; do new_account "user-$app"; done
start_github
# Counts every connection. Nothing may ever reach it.
node -e 'require("node:net").createServer((socket) => { console.log("connection"); socket.destroy(); }).listen(Number(process.argv[1]), "127.0.0.1")' \
  "$DECOY_PORT" > "$WORK/decoy.txt" 2>&1 &
PIDS+=($!)
if [[ -z "${E2E_RUNNER_EXTERNAL:-}" ]]; then
  node "$HERE/e2e/runner/runner.mjs" "$GITHUB" "${E2E_RUNNER_IMAGE:?set E2E_RUNNER_IMAGE}" host > "$WORK/runner.txt" 2>&1 &
  RUNNER_PID=$!
fi
# Certificates from Caddy's own authority: Let's Encrypt cannot check example.test. The server's address is on this
# machine, so that the build machine reaches SSH under the address from the secret DEPLOY_HOST.
sudo mkdir -p "$(dirname "$CADDY_OPTIONS")"
echo local_certs | sudo tee "$CADDY_OPTIONS" > /dev/null
sudo systemctl reload caddy
for address in "$SERVER_IP" "$VISITOR_IP"; do
  if [[ -n "$(ip -o address show dev lo to "$address/32")" ]]; then continue; fi
  sudo ip address add "$address/32" dev lo
  ADDRESSES_ADDED+=("$address")
done

use_account owner
# The extra fields try to redirect the engine; see step 4.
decoy="http://127.0.0.1:$DECOY_PORT"
connect_github "$(jq -nc --arg url "$decoy" '{apiUrl: $url, SHIPLITE_GITHUB_API: $url, env: {SHIPLITE_GITHUB_API: $url}}')"
ok "$(sudo jq -r .name /etc/shiplite/github.json) exists; code and state work once"

# --------------------------------------------------------------------------------------------------------------
step "3. Install the App on ${#APPS[@]} repositories"

declare -A FETCHES=()
for app in "${!COMMIT[@]}"; do
  fetch_project "$app" &
  FETCHES[$app]=$!
done
for app in "${!FETCHES[@]}"; do wait "${FETCHES[$app]}" || fail "the project of $app cannot be fetched"; done
laravel_key="base64:$(head -c 32 /dev/urandom | base64 -w0)"
add_secret "APP_KEY of Laravel" "$laravel_key"
for app in "${APPS[@]}"; do
  folder="$HERE/e2e/repos/$app"
  if [[ -n "${COMMIT[$app]:-}" ]]; then folder="$WORK/$app"; fi
  REPO_ID[$app]="$(github repo <<< "{\"name\":\"$app\",\"folder\":\"$folder\"}" | jq -r .id)"
done
github repo <<< '{"name":"not-chosen"}' > /dev/null
github install <<< "$(printf '%s\n' "${APPS[@]}" | jq -Rnc '{repos: [inputs]}')" > /dev/null
expect 200 POST /api/connections/github/test
equals "connection test" "$(body '"\(.ok) \(.problem)"')" "true null"
expect 200 GET /api/github
equals "connection" "$(body '"\(.state) \(.repos)"')" "ok ${#APPS[@]}"
expect 200 GET /api/github/repos
equals "repositories offered" "$(body 'map(.fullName | ltrimstr("contoh/")) | sort | join(" ")')" "$(printf '%s\n' "${APPS[@]}" | sort | paste -sd' ')"
ok "only the chosen repositories are visible"

# --------------------------------------------------------------------------------------------------------------
step "4. No request can change the address of the GitHub API"

for request in '{"op":"github-status"}' '{"op":"github-repos"}' "{\"op\":\"github-inspect\",\"repo\":${REPO_ID[express]}}"; do
  agent "$(jq -c --arg url "$decoy" '. + {apiUrl: $url, SHIPLITE_GITHUB_API: $url, env: {SHIPLITE_GITHUB_API: $url}, setenv: "SHIPLITE_GITHUB_API=\($url)"}' <<< "$request")" > "$WORK/agent.json"
  equals "answer to $request" "$(jq -r .ok "$WORK/agent.json")" "true"
done
if [[ -s "$WORK/decoy.txt" ]]; then fail "a request led the engine to another address"; fi
ok "extra fields are ignored or refused"

# --------------------------------------------------------------------------------------------------------------
step "5. From repository to pull request, ${#APPS[@]} times"

declare -A RUNS=()
for app in "${APPS[@]}"; do
  propose "$app"
  merge "$app"
  RUNS[$app]="$RUN"
  ok "$app: pull request merged, build ${RUNS[$app]} started (port ${PORT[$app]:-none}, ${RUNTIME[$app]:-no runtime})"
done
equals "runtimes installed from the panel" "$(printf '%s\n' "${INSTALLED[@]}" | sort | paste -sd,)" "php 8.3,php 8.5,php 8.6,python 3.12"
agent "$(jq -nc --arg url "$decoy" --argjson repo "${REPO_ID[express]}" \
  '{op: "job-start", type: "github-setup", name: "express", args: {repo: $repo, manifest: {}, apiUrl: $url}}')" > "$WORK/agent.json"
equals "job with an address in its arguments" "$(jq -r .error "$WORK/agent.json")" "argumen pekerjaan tidak dikenal: apiUrl"
if [[ -s "$WORK/decoy.txt" ]]; then fail "a variable of an app led the engine to another address"; fi

# --------------------------------------------------------------------------------------------------------------
step "6. Build, deploy over SSH, healthy"

# shellcheck disable=SC2024 # a file of this user, on purpose without sudo
sudo cat "$CADDY_ROOT" > "$SITE_CA"
broken=()
for app in "${APPS[@]}"; do
  wait_until "$BUILD_WAIT" "build of $app" run_ended "$app" "${RUNS[$app]}"
  use_account "user-$app"
  shown="$(progress "$app")"
  if [[ "$shown" != "merged ok null" ]]; then
    printf '✗ %s: the panel shows "%s"\n' "$app" "$shown"
    broken+=("$app")
    continue
  fi
  healthy "$app"
  expect 200 GET "/api/apps/$app"
  VERSION_NOW[$app]="$(body .current.sha)"
  equals "$app: title of the release" "$(body .current.title)" "Siapkan deployment dengan Shiplite (#1)"
  equals "$app: language, framework, repository" "$(body '"\(.language) \(.framework // "") \(.repo.fullName)"')" \
    "${LANGUAGE[$app]} ${FRAMEWORK[$app]:-} contoh/$app"
  ok "$app is live"
done
if ((${#broken[@]} > 0)); then fail "not deployed: ${broken[*]}"; fi
equals "requests GitHub would not accept" "$(github state <<< '{}' | jq -r '.faults | join("; ")')" ""
equals "tokens that open more than they may" "$(github state <<< '{}' | tokens_too_wide "${APPS[@]/#/contoh/}")" ""
# The check itself: each of these three is too wide.
for token in '{"contents":"read"} contoh/go' '{"actions":"read","contents":"write","metadata":"read"} contoh/go' \
  '{"actions":"read","contents":"read","metadata":"read"} contoh/not-chosen'; do
  made_up="$(jq -nc --argjson permissions "${token% *}" --arg repo "${token##* }" '{tokens: [{repositoryIds: [1, 2], $permissions, repos: ["contoh/bun", $repo]}]}')"
  if [[ -z "$(tokens_too_wide "${APPS[@]/#/contoh/}" <<< "$made_up")" ]]; then fail "a token that is too wide is not noticed: $made_up"; fi
done

# --------------------------------------------------------------------------------------------------------------
step "7. What a PHP app knows, and what it can write"

# One request to an app from the visitor's own address, with headers that pretend another one. Arguments: app, path, more
# options for curl.
visit() {
  local app="$1" path="$2"
  shift 2
  site_get "$app.example.test" "$path" --interface "$VISITOR_IP" -H 'X-Forwarded-For: 192.0.2.66' -H 'X-Real-IP: 192.0.2.66' \
    -H 'X-Forwarded-Proto: http' -b "$WORK/visitor-$app.txt" -c "$WORK/visitor-$app.txt" "$@"
}
for app in "${PHP_APPS[@]}"; do : > "$WORK/visitor-$app.txt"; done

for visits in 1 2; do
  equals "laravel-10: visit $visits" "$(visit laravel-10 /visitor | jq -c .)" \
    "{\"link\":\"https://laravel-10.example.test/x\",\"address\":\"$VISITOR_IP\",\"ip\":\"$VISITOR_IP\",\"visits\":$visits}"
  equals "codeigniter: visit $visits" "$(visit codeigniter /visits)" "$visits"
done

# PHP without a framework: a form with a session, a second page by its own address, SQLite, and uploads.
equals "php-plain: answer to the form" "$(visit php-plain / -o /dev/null -w '%{http_code}' --form-string name=Sari --form-string 'message=Halo <b>dunia</b>')" "303"
# The guest book after that one message, as this visitor sees it. Argument: more text that has to be there.
guest_book() {
  local problem
  problem="$(visit php-plain / | node "$HERE/e2e/page.mjs" "Buku tamu" "Jumlah pesan: 1" "<li>Sari: Halo &lt;b&gt;dunia&lt;/b&gt;</li>" "$@")" \
    || fail "php-plain: $problem"
}
guest_book "Selamat datang kembali, Sari."
problem="$(visit php-plain /tentang.php | node "$HERE/e2e/page.mjs" "Tentang" "Ditulis dengan ${RUNTIME[php-plain]/php/PHP} tanpa framework.")" || fail "php-plain: $problem"
echo "isi foto $(random_hex 8)" > "$WORK/foto.txt"
echo '<?php echo "dijalankan: ", 6 * 7;' > "$WORK/jahat.php"
for file in foto.txt jahat.php; do
  equals "php-plain: upload of $file" "$(visit php-plain /unggah.php -F "file=@$WORK/$file")" "/uploads/$file"
done
# What was uploaded can be opened, but PHP does not run it, whichever way the address is written.
uploads() {
  local path answer
  equals "php-plain: uploaded file" "$(visit php-plain /uploads/foto.txt -w ' %{http_code}')" "$(cat "$WORK/foto.txt")"$'\n'" 200"
  for path in /uploads/jahat.php /uploads/jahat.php/x /uploads/jahat.php?x=1 /uploads/%6aahat.php //uploads/jahat.php /uploads/./jahat.php; do
    answer="$(visit php-plain "$path" --path-as-is -w ' %{http_code}')"
    if [[ "$answer" == *dijalankan* || "$answer" != *" 404" ]]; then fail "php-plain: $path answers \"${answer:0:200}\", expected 404"; fi
  done
}
uploads
# A dump that was left in the public folder is not shown, but the app may have a page with such an address. Nothing from
# outside the public folder is ever shown.
answer="$(visit php-plain /contoh.sql -w ' %{http_code}')"
if [[ "$answer" == *isi-cadangan-rahasia* || "$answer" != *" 404" ]]; then fail "php-plain: /contoh.sql answers \"${answer:0:200}\", expected 404"; fi
for path in /laporan.sql /deploy.json /data/guests.sqlite; do
  problem="$(visit php-plain "$path" | node "$HERE/e2e/page.mjs" "Buku tamu" "Jumlah pesan: 1")" || fail "php-plain: $path is not the app's own page: $problem"
done
ok "https and the visitor's address are right; sessions, SQLite and uploads work; an uploaded .php file is not run, a dump is not shown"

# --------------------------------------------------------------------------------------------------------------
step "8. A second deployment, and one whose front page fails"

error="kegagalan-uji-$(random_hex 8)"
routes="$(sed "s/return view('welcome');/throw new RuntimeException('$error');/" "$HERE/e2e/repos/laravel-10/routes/web.php")"
if [[ "$routes" != *"$error"* ]]; then fail "the front page of laravel-10 was not changed"; fi
since="@$(date +%s)"
# Everything laravel-10 answers while the version that fails is tried.
while true; do
  curl -s --max-time 5 -w '\nstatus %{http_code}\n' "http://127.0.0.1:${PORT[laravel-10]}/" || true
  sleep 0.5
done > "$WORK/answers.txt" &
POLL=$!
PIDS+=("$POLL")
RUNS[laravel-10]="$(jq -nc --arg routes "$routes" '{repo: "laravel-10", title: "Broken front page", files: {"routes/web.php": $routes}}' | github push | jq -r .run)"
for app in php-plain codeigniter; do
  RUNS[$app]="$(github push <<< "{\"repo\":\"$app\",\"title\":\"Second deployment\",\"files\":{\"CHANGES.md\":\"second\"}}" | jq -r .run)"
done
for app in php-plain codeigniter; do
  wait_until "$BUILD_WAIT" "second build of $app" run_ended "$app" "${RUNS[$app]}"
  use_account "user-$app"
  equals "second deployment of $app" "$(progress "$app")" "merged ok null"
  healthy "$app"
  expect 200 GET "/api/apps/$app"
  equals "$app: title of the release" "$(body .current.title)" "Second deployment"
done
guest_book
uploads
equals "codeigniter: visit after a second deployment" "$(visit codeigniter /visits)" "3"
ok "uploads, SQLite and CodeIgniter's session are still there after a second deployment"

wait_until "$BUILD_WAIT" "build of the version that fails" run_ended laravel-10 "${RUNS[laravel-10]}"
kill "$POLL"
use_account user-laravel-10
shown="$(progress laravel-10)"
if [[ "$shown" != "merged failed Kirim ke server dan deploy "* ]]; then fail "deployment of the version that fails: the panel shows \"$shown\""; fi
healthy laravel-10
expect 200 GET /api/apps/laravel-10
equals "laravel-10: version after the failed deployment" "$(body .current.sha)" "${VERSION_NOW[laravel-10]}"
if ! grep -qxF "status 500" "$WORK/answers.txt"; then fail "no answer of the version that fails was seen, so the next check proves nothing"; fi
if grep -qF "$error" "$WORK/answers.txt"; then fail "the error of laravel-10 is in its answer"; fi
if ! sudo journalctl -u app@laravel-10 --since="$since" --no-pager -o cat | grep -F "$error" > /dev/null; then fail "the error of laravel-10 is not in the journal"; fi
# What the owner reads first is the log of the deployment, which shows the last lines of the app's log.
if ! grep -qF "$error" "$GITHUB/run-${RUNS[laravel-10]}.log"; then fail "the error of laravel-10 is not in the log of its deployment"; fi
ok "refused; the old version answers; the error is in the journal and in the deployment log, not in the answer"

# --------------------------------------------------------------------------------------------------------------
step "9. An automatic update of PHP while the app runs"

if ! sudo grep -qF 'deb.sury.org:${distro_codename}' /etc/apt/apt.conf.d/52shiplite-upgrades; then fail "automatic updates do not include PHP"; fi
# Ubuntu's own updates would take minutes on this machine, so everything except PHP is on the blacklist. Not a strict
# whitelist: that replaces the priorities in /etc/apt/preferences.d, and then Ubuntu's own PHP 8.3 is installed.
echo 'Unattended-Upgrade::Package-Blacklist { "(?!php)"; };' | sudo tee "$ONLY_PHP" > /dev/null
full="$(dpkg-query -W -f='${Version}' php8.3-fpm)"
# Ubuntu has a PHP 8.3 of its own. The checks below compare with this version, so its origin has to be right.
if [[ "$full" != *debsuryorg* ]]; then fail "PHP 8.3 is $full, not the one from packages.sury.org"; fi

# First without needrestart, so the app is left behind: the check has to be able to notice that.
pretend_older_php 8.3
sudo NEEDRESTART_SUSPEND=1 unattended-upgrade
equals "PHP after an update without a restart" "$(dpkg-query -W -f='${Version}' php8.3-fpm) $(php_of laravel-10)" "$full php-fpm8.3 (deleted)"
find_old_php
equals "apps that periksa names" "$OLD_PHP" "laravel-10"

# Then as every night. The stamp of the last run would make it wait until tomorrow.
NIGHTLY_STAMP="/var/lib/apt/periodic/upgrade-stamp"
pretend_older_php 8.3
sudo rm -f "$NIGHTLY_STAMP"
nightly_ended() { [[ -e "$NIGHTLY_STAMP" && "$(systemctl show -p ActiveState --value apt-daily-upgrade.service)" == "inactive" ]]; }
# Without waiting in systemctl: needrestart also lets systemd start itself again, and that ends the connection. systemd then
# forgets how and when the service ended. The stamp tells: apt writes it only after an update without errors.
sudo systemctl start --no-block apt-daily-upgrade.service
wait_until 600 "the nightly update" nightly_ended
equals "PHP after the automatic update" "$(dpkg-query -W -f='${Version}' php8.3-fpm)" "$full"
wait_until 30 "laravel-10 after the automatic update" curl -fsS --max-time 5 -o /dev/null "http://127.0.0.1:${PORT[laravel-10]}/"
healthy laravel-10
find_old_php
equals "apps that periksa names after the automatic update" "$OLD_PHP" ""
sudo rm -f -- "$ONLY_PHP"
ok "PHP $full was installed again by the nightly update, and laravel-10 was restarted with it"

# --------------------------------------------------------------------------------------------------------------
step "10. TLS from an app, manual domains, the real resolver"

equals "HTTPS request made by the Rust app" "$(curl -sS --max-time 30 "http://127.0.0.1:${PORT[rust]}/tls" | cut -d' ' -f1)" "200"
equals "modes of the domains" "$(sudo jq -r '[.. | strings] | unique | join(" ")' /etc/shiplite/dns-modes.json)" "manual"
use_account owner
expect 200 POST /api/domains/astro.example.test/check
equals "domain without a record" "$(body '"\(.state) \(.expected)"')" "missing $SERVER_IP"
expect_with_code 200 PUT /api/domains/example.com/mode '{"mode":"manual"}'
expect 200 POST /api/domains/example.com/check
equals "domain that points to another server" "$(body '"\(.state) \(.a | length > 0) \(.certificate)"')" "elsewhere true waiting"
ok "the app trusts the server's certificates; the resolver answers for both domains"

# --------------------------------------------------------------------------------------------------------------
step "11. A failed build, then a new key"

use_account user-express
# These markers are meant to be found: they prove that step 15 looks in every place.
marker="penanda-$(random_hex 8)"
for place in journald proses log audit; do add_secret "penanda-$place" "$marker"; done
expect_with_code 200 POST /api/unlock '{"app":"express"}'
expect 200 POST /api/apps/express/exec "{\"command\":\"sh -c \\\"echo $marker; sleep 2\\\"\"}"
job_ends "marker command" ok
expect 200 GET /api/apps/express
release="$(body .current.sha)"
RUN="$(jq -nc '{repo: "express", title: "Broken lock file", files: {"package-lock.json": "{"}}' | github push | jq -r .run)"
wait_until "$BUILD_WAIT" "broken build" run_ended express "$RUN"
equals "failed build in the panel" "$(progress express)" "merged failed Build"
equals "address of the failed build" "$(body .run.url)" "https://github.com/contoh/express/actions/runs/$RUN"
healthy express
expect 200 GET /api/apps/express
equals "version after a failed build" "$(body .current.sha)" "$release"

# shellcheck disable=SC2024 # as above
sudo awk '$NF == "deploy-express"' /home/deploy/.ssh/authorized_keys > "$WORK/keys-before"
expect_with_code 200 POST /api/apps/express/key '{}'
equals "key in the answer to the panel" "$(body 'has("privateKey")')" "false"
equals "keys of express after the rotation" "$(authorized_lines express)" "1"
if sudo grep -qxFf "$WORK/keys-before" /home/deploy/.ssh/authorized_keys; then fail "the old key still works"; fi
RUN="$(jq -c '{repo: "express", title: "Lock file repaired", files: {"package-lock.json": (. | tojson)}}' "$HERE/e2e/repos/express/package-lock.json" | github push | jq -r .run)"
wait_until "$BUILD_WAIT" "build with the new key" run_ended express "$RUN"
equals "build with the new key" "$(progress express)" "merged ok null"
healthy express
expect 200 GET /api/apps/express
equals "title of the release" "$(body .current.title)" "Lock file repaired"
ok "the panel names the failed step; the new key arrived in the repository without passing the panel"

# --------------------------------------------------------------------------------------------------------------
step "12. Six deployments that fail, and why"

# A push to an app that is live; the files on stdin as JSON (null deletes). Arguments: app, title of the commit.
# Results: RUNS, PUSHED (so it may not be the end of a pipe).
change() {
  local answer
  answer="$(jq -c --arg repo "$1" --arg title "$2" '{repo: $repo, title: $title, files: .}' | github push)" || fail "$1: the push failed"
  RUNS[$1]="$(jq -r .run <<< "$answer")"
  PUSHED[$1]="$(jq -r .sha <<< "$answer")"
}

# A file of a repository as {"<path>": "<content>"}. Arguments: app, path.
repo_file() {
  github file <<< "{\"repo\":\"$1\",\"path\":\"$2\"}" | jq -c --arg path "$2" '{($path): .content}'
}

# deploy.json of a repository with a change. Arguments: app, filter for jq.
with_manifest() {
  repo_file "$1" deploy.json | jq -c '."deploy.json" |= (fromjson | '"$2"' | tojson)'
}

unlock() {
  use_account "user-$1"
  expect_with_code 200 POST /api/unlock "{\"app\":\"$1\"}"
}

# The panel found the failure of express by itself. Only what is stored is asked for: /build would ask GitHub.
monitor_found() {
  expect 200 GET /api/apps/express
  [[ "$(body .failure.sha)" == "${PUSHED[express]}" ]]
}

# The failure in $BODY, from /api/apps/<app> or /build, is the one of the last push. Argument: app.
right_cause() {
  equals "$1: cause" "$(body '.failure | "\(.source) \(.known) \(.action.kind) \(.title)"')" "${FOUND_BY[$1]} true ${ACTION[$1]} ${TITLE[$1]}"
  equals "$1: commit and build of the failure" "$(body '.failure | "\(.sha) \(.commitTitle) \(.run.id)"')" "${PUSHED[$1]} Broken $1 ${RUNS[$1]}"
  equals "$1: build" "$(body '.build | "\(.id) \(.status)"')" "${RUNS[$1]} failed"
}

# `shiplite explain`, with the output in $WORK/seen. Arguments: app, expected code.
explain() {
  local code=0
  # shellcheck disable=SC2024 # a file of this user, on purpose without sudo
  sudo shiplite explain "$1" > "$WORK/seen/explain-$1.txt" || code=$?
  equals "$1: code of shiplite explain" "$code" "$2"
}

start_telegram
expect 200 POST /api/databases/services/postgres/install '{"consent":true}'
job_ends "installation of PostgreSQL" ok 600

# What an app knows and may not be repeated: a variable and the password of its database. Flask prints both when it starts,
# so they are in its own log; the other places are searched below. Express prints its key while it is built.
smtp_password="sandi-$(random_hex 12)"
express_key="kunci-$(random_hex 12)"
toko_password="lapak-$(random_hex 12)"
github_token="ghp_$(random_hex 18)"
unlock flask
expect 200 POST /api/databases '{"engine":"postgres","name":"flask","app":"flask","variables":[{"name":"DATABASE_URL","part":"url"}]}'
equals "flask with a database" "$(body '"\(.restart.ok) \(.database.links | length)"')" "true 1"
expect 200 PUT /api/apps/flask/env "$(E2E_VALUE="$smtp_password" jq -nc '{values: {SMTP_PASSWORD: env.E2E_VALUE}}')"
unlock express
expect 200 PUT /api/apps/express/env "$(E2E_VALUE="$express_key" jq -nc '{values: {API_KEY: env.E2E_VALUE}}')"
database_password="$(sudo cat /etc/shiplite/databases.json | jq -r '.databases[] | select(.name == "flask") | .connection.password')"
if ((${#database_password} < 12)); then fail "the password of the database is not known, so nothing can be searched for"; fi
printf '%s\n' "$smtp_password" "$database_password" "$express_key" "$toko_password" "$github_token" > "$WORK/markers.txt"
for value in "$express_key" "$toko_password" "$github_token"; do add_secret "printed by the build of express" "$value"; done
# Not looked for in step 15, because they are in the journal of flask, where flask itself has put them.
for value in "$smtp_password" "$database_password"; do add_secret "printed by flask" "$value"; done
for app in "${BROKEN[@]}"; do
  healthy "$app"
  expect 200 GET "/api/apps/$app"
  equals "$app: failure before" "$(body .failure)" "null"
  VERSION_NOW[$app]="$(body .current.sha)"
done

# Of express and flask the lines just before the cause hold secrets, so that they are among the evidence.
UNDO[express]="$(jq -sc 'add + {"catatan.txt": null}' <(repo_file express deploy.json) <(repo_file express package.json))"
note="API_KEY=$express_key"$'\n'"mysql://toko:$toko_password@db.example.test/toko $github_token"$'\n'
change express "Broken express" < <(E2E_NOTE="$note" jq -sc 'add + {"catatan.txt": env.E2E_NOTE}' \
  <(with_manifest express '.build = "cat catatan.txt && npm install"') \
  <(repo_file express package.json | jq -c '."package.json" |= (fromjson | .dependencies["cookie-parser"] = "99.0.0" | tojson)'))
github forget-secrets <<< '{"repo":"astro"}' > /dev/null
change astro "Broken astro" <<< '{"CHANGES.md":"new"}'
sudo sed -i '/ deploy-bun$/d' /home/deploy/.ssh/authorized_keys
equals "keys of bun" "$(authorized_lines bun)" "0"
change bun "Broken bun" <<< '{"CHANGES.md":"new"}'
change php-plain "Broken php-plain" < <(with_manifest php-plain '.required_env = ["MAIL_FROM"]')
UNDO[go]="$(repo_file go main.go)"
wrong="$(jq -c --arg port "$OTHER_PORT" '."main.go" |= sub("127[.]0[.]0[.]1:\"[+]port"; "127.0.0.1:\($port)\"")' <<< "${UNDO[go]}")"
if [[ "$wrong" == "${UNDO[go]}" ]]; then fail "the port of go was not changed"; fi
change go "Broken go" <<< "$wrong"
# With swap it depends on the disk how long it takes until the memory is really used up. An app that swaps first can be
# recorded as too-slow instead of start-out-of-memory; that is accepted, and not tested here.
sudo mkdir -p "$(dirname "$NO_SWAP")"
printf '[Service]\nMemorySwapMax=0\n' | sudo tee "$NO_SWAP" > /dev/null
sudo systemctl daemon-reload
UNDO[flask]="$(jq -sc 'add' <(repo_file flask deploy.json) <(repo_file flask app.py))"
hungry='import os

print("memakai", os.environ["DATABASE_URL"], os.environ["SMTP_PASSWORD"], flush=True)
hoard = []
while True:
    hoard.append(os.urandom(4 << 20))
'
change flask "Broken flask" < <(with_manifest flask '.memory = "128M"' | jq -c --arg text "$hungry" '. + {"app.py": $text}')

for app in "${BROKEN[@]}"; do
  wait_until "$BUILD_WAIT" "failing build of $app" run_ended "$app" "${RUNS[$app]}"
  if [[ "$app" == "express" ]]; then express_ended="$SECONDS"; fi
done
ok "six builds have failed"

mkdir -p "$WORK/seen"
use_account owner
for app in "${BROKEN[@]}"; do
  if [[ "$app" == "express" ]]; then continue; fi
  expect 200 GET "/api/apps/$app/build"
  cp "$BODY" "$WORK/seen/build-$app.json"
  right_cause "$app"
done
ok "the page of an app asks GitHub and shows the cause: astro, bun, php-plain, go, flask"
wait_until "$MONITOR_WAIT" "the failure of express, which nobody asks for" monitor_found
ok "the panel found the failure of express by itself, $((SECONDS - express_ended)) seconds after its build"

for app in "${BROKEN[@]}"; do
  expect 200 GET "/api/apps/$app"
  cp "$BODY" "$WORK/seen/app-$app.json"
  right_cause "$app"
  equals "$app: the newest of its failures" "$(body '.failures[0].title')" "${TITLE[$app]}"
  equals "$app: version after the failure" "$(body .current.sha)" "${VERSION_NOW[$app]}"
  equals "$app: evidence outside the list of failures" "$(body '.failure | has("evidence")')" "false"
  healthy "$app"
  explain "$app" 1
  if [[ "$(head -n 1 "$WORK/seen/explain-$app.txt")" != "✗ ${TITLE[$app]}" ]]; then fail "shiplite explain $app says something else: $(cat "$WORK/seen/explain-$app.txt")"; fi
  if ! grep -qxF "Versi sebelumnya tetap berjalan." "$WORK/seen/explain-$app.txt"; then fail "shiplite explain $app does not say that the version before runs"; fi
done
equals "go: ports in the explanation" "$(jq -r '.failure.text' "$WORK/seen/app-go.json")" \
  "Aplikasi mendengarkan di port $OTHER_PORT, sedangkan deploy.json menyebut port ${PORT[go]}."
equals "php-plain: variables of the button" "$(jq -r '.failure.action.value' "$WORK/seen/app-php-plain.json")" "MAIL_FROM"
ok "the panel and shiplite explain name the right cause, and the versions before answer"

for app in "${BROKEN[@]}"; do
  wait_until 130 "message about $app" told "$app"
  message="$(messages_about "$app")"
  if [[ "$message" != *"Deployment $app gagal (${PUSHED[$app]:0:7})"*"${TITLE[$app]}."* ]]; then fail "the message about $app says something else: $message"; fi
done
ok "Telegram has a message about each, with the cause"

# Everything a person or another program gets to see. Of the journal without what flask itself wrote.
for app in "${BROKEN[@]}"; do
  for file in failures state; do sudo cat "/srv/apps/$app/$file.json" | cat > "$WORK/seen/$file-$app.json"; done
done
for path in alerts overview jobs; do
  expect 200 GET "/api/$path"
  cp "$BODY" "$WORK/seen/$path.json"
done
outside state <<< '{}' > "$WORK/seen/telegram.json"
sudo journalctl --since="$STARTED" --all --no-pager -o json --output-fields=MESSAGE,_SYSTEMD_UNIT,_CMDLINE \
  | jq -r 'select(._SYSTEMD_UNIT != "app@flask.service") | .MESSAGE, ._CMDLINE | if type == "array" then implode else . // "" end' > "$WORK/seen/journal.txt"
for file in "$WORK"/seen/*; do if [[ ! -s "$file" ]]; then fail "${file##*/} is empty, so nothing was searched there"; fi; done
# The secrets were there to be found, and lines with them are shown.
if ! grep -qFf "$WORK/markers.txt" "$GITHUB/run-${RUNS[express]}.log"; then fail "the build of express did not print its secrets"; fi
for value in "$smtp_password" "$database_password"; do
  if ! sudo journalctl -u app@flask --since="$STARTED" --no-pager -o cat | grep -F -f <(printf '%s\n' "$value") > /dev/null; then fail "flask did not print its secrets"; fi
done
for app in express flask; do
  equals "$app: hidden secrets in the evidence" "$(jq '.failures[0].evidence | any(contains("<rahasia>"))' "$WORK/seen/app-$app.json")" "true"
done
leaks="$(grep -lFf "$WORK/markers.txt" "$WORK"/seen/* | sed 's|.*/||' | paste -sd' ' || true)"
if [[ -n "$leaks" ]]; then fail "secrets of the apps are in: $leaks"; fi
ok "no secret of express or flask in $(find "$WORK/seen" -type f | wc -l) places: records, history, answers, messages, explanations, journal"

# What the explanations ask for, and then a deployment that works.
for app in astro bun; do
  use_account "user-$app"
  expect_with_code 200 POST "/api/apps/$app/key" '{}'
done
unlock php-plain
expect 200 PUT /api/apps/php-plain/env '{"values":{"MAIL_FROM":"toko@example.test"}}'
for app in astro bun php-plain; do change "$app" "Repaired $app" <<< '{"CHANGES.md":"again"}'; done
for app in express go flask; do change "$app" "Repaired $app" <<< "${UNDO[$app]}"; done
for app in "${BROKEN[@]}"; do wait_until "$BUILD_WAIT" "repaired build of $app" run_ended "$app" "${RUNS[$app]}"; done
use_account owner
for app in "${BROKEN[@]}"; do
  expect 200 GET "/api/apps/$app/build"
  equals "$app: after a deployment that works" "$(body '"\(.failure) \(.build.id) \(.build.status)"')" "null ${RUNS[$app]} ok"
  expect 200 GET "/api/apps/$app"
  equals "$app: failure, version, failures that are kept" "$(body '"\(.failure) \(.current.sha) \(.failures[0].title)"')" "null ${PUSHED[$app]} ${TITLE[$app]}"
  explain "$app" 0
  equals "$app: shiplite explain" "$(cat "$WORK/seen/explain-$app.txt")" "Tidak ada masalah yang tercatat untuk $app."
  healthy "$app"
  equals "messages about $app" "$(messages_about "$app" | wc -l)" "1"
done
equals "tokens that open more than they may" "$(github state <<< '{}' | tokens_too_wide "${APPS[@]/#/contoh/}")" ""
equals "requests Telegram would not accept" "$(outside state <<< '{}' | jq -c .strangers)" "[]"
equals "requests GitHub would not accept" "$(github state <<< '{}' | jq -r '.faults | join("; ")')" ""
ok "after a deployment that works nothing is left to explain, and each failure was told once"

# --------------------------------------------------------------------------------------------------------------
step "13. Remove an app and its secrets"

secret_names() {
  github state <<< '{}' | jq -r --arg name "contoh/$1" '.repos[] | select(.name == $name) | .secrets | sort | join(" ")'
}
use_account user-go
equals "secrets of go" "$(secret_names go)" "DEPLOY_HOST DEPLOY_HOST_KEY DEPLOY_SSH_KEY"
collect_secrets
expect_with_code 200 POST /api/apps/go/remove '{"confirm":"go","purge":true,"removeSecrets":true}'
job_ends "removal of go" ok
equals "secrets of go after the removal" "$(secret_names go)" ""
equals "keys of go after the removal" "$(authorized_lines go)" "0"
ok "the repository has no DEPLOY_* secrets left"

# --------------------------------------------------------------------------------------------------------------
step "14. The callback address while the panel is down"

callback_while_panel_is_down "$SERVER_IP"
ok "answered with 502, and the log line has no code or state"

# --------------------------------------------------------------------------------------------------------------
step "15. No secret in logs, and nothing left over"

collect_secrets
sudo pkill -TERM -f 'secrets\.mjs watch' || true
WATCH_PID=""
wait_until 10 "list of processes" sudo test -s "$PROCESSES"
grep -v '^printed by flask' "$SECRETS" > "$WORK/scan.tsv"
sudo node --disable-warning=ExperimentalWarning "$HERE/e2e/secrets.mjs" scan "$WORK/scan.tsv" "$STARTED" "$PROCESSES" "$WORK" \
  || fail "a secret was left behind in the places named above"
equals "Shiplite units that failed" "$(systemctl list-units --all --failed --no-legend --plain 'shiplite-*' 'app@*' | awk '{ print $1 }')" ""
if [[ -s "$WORK/decoy.txt" ]]; then fail "the engine contacted another address"; fi
ok "journald, job records, logs, audit, /tmp and the process arguments that were caught are clean"

printf '\n✓ e2e GitHub passed\n'

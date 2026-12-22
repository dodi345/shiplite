#!/usr/bin/env bash
# End-to-end test of "connect GitHub", through the panel's HTTP routes, on Ubuntu with real systemd, Caddy and SSH and
# without a Cloudflare token. GitHub is the fake in e2e/github.mjs; its build machine (e2e/runner/) executes the real
# steps of .github/workflows/deploy.yml in a container and deploys over SSH with the key from the repository's secrets.
# Used by the github-test job in .github/workflows/ci.yml, from the checkout, after Shiplite and the panel are installed.
#
#   1      a new server has no connection of any kind
#   2-3    the App is created from the panel's form, returned through /github/callback, and installed
#   4      the API address: only root can change it, no request can
#   5-6    seven starter repositories without deploy.json: the engine's proposal, one pull request, merged, healthy
#   7      Rust makes an HTTPS request; manual domains and the real DNS resolver
#   8      a failed build keeps the running version; a rotated key goes straight into the repository's secrets
#   9      an app is removed together with its secrets
#   10     the callback address while the panel is down
#   11     no secret in journald, job records, logs, audit, or process arguments
#
#   E2E_RUNNER_IMAGE=<image>     built from release/e2e/runner; this script starts the build machine
#   E2E_RUNNER_EXTERNAL=<folder> instead: a build machine started elsewhere uses the control socket in this folder
#
# Changes a lot on the server: never run it on a real one. Needs sudo, curl, jq, git, node 24 and python3-yaml.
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
DECOY_PORT=4811
CADDY_OPTIONS="/etc/caddy/global.d/90-ci.caddy"
CADDY_ROOT="/var/lib/caddy/.local/share/caddy/pki/authorities/local/root.crt"
# laravel/laravel v13.11.0. The commit id is also the checksum; the lock files are in e2e/repos/laravel.
LARAVEL_COMMIT="06d016a364a37430eec9cbc52209adce3d7667ce"
BUILD_WAIT=600
PROCESSES="$WORK/proses.txt"
GITHUB="${E2E_RUNNER_EXTERNAL:-$WORK/github}"
STARTED="@$(date +%s)"
PIDS=()
WATCH_PID=""
RUNNER_PID=""
ADDRESS_ADDED=""

# Order = order of the pull requests. Express first: the shortest build shows problems early.
APPS=(express astro flask go bun rust laravel)
declare -A LANGUAGE=([express]=node [astro]=static [flask]=python [go]=go [bun]=bun [rust]=rust [laravel]=php)
declare -A FRAMEWORK=([express]=express [astro]=astro [flask]=flask [go]="" [bun]=hono [rust]="" [laravel]=laravel)
declare -A EXPECTED=([express]="Express" [astro]="<h1>Astro</h1>" [flask]="Hello, World!" [go]="Hello from Go!"
  [bun]="Hello Hono!" [rust]="Hello from Rust!" [laravel]="Laravel")
declare -A REPO_ID=() PORT=() HEALTH=()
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
  if [[ -n "$ADDRESS_ADDED" ]]; then sudo ip address del "$SERVER_IP/32" dev lo || true; fi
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
  for log in "$GITHUB"/run-*.log; do
    if [[ -f "$log" ]]; then echo "--- $log"; tail -n 40 "$log"; fi
  done
  sudo systemctl list-units --all --no-pager --no-legend 'app@*' 'shiplite-*' caddy.service
  sudo journalctl --since="$STARTED" --no-pager -n 60 -t shiplite-agent -t shiplite-job
  sudo journalctl --since="$STARTED" --no-pager -n 60 -u 'app@*'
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

# The app answers on its port and through Caddy with a certificate. Argument: app.
healthy() {
  local app="$1" answer
  if [[ -n "${PORT[$app]}" ]]; then
    curl -fsS --max-time 10 -o /dev/null "http://127.0.0.1:${PORT[$app]}${HEALTH[$app]}" || fail "$app does not answer ${HEALTH[$app]}"
  fi
  answer="$(curl -fsS --max-time 20 --cacert "$WORK/caddy-root.crt" --resolve "$app.example.test:443:127.0.0.1" "https://$app.example.test/")" \
    || fail "$app does not answer through Caddy"
  if [[ "$answer" != *"${EXPECTED[$app]}"* ]]; then fail "$app answers something else: ${answer:0:300}"; fi
}

# {port} in the start command → a port. Argument: port; deploy.json on stdin.
with_port() {
  jq -c --arg port "$1" 'if .start then .start |= map(gsub("[{]port[}]"; $port)) else . end'
}

# Checks the proposal, registers the app, fills its variables and opens the pull request. Argument: app.
propose() {
  local app="$1" id="${REPO_ID[$1]}" proposal manifest values='{}'
  use_account "user-$app"
  expect 200 GET "/api/github/repos/$id"
  proposal="$(cat "$BODY")"
  equals "$app: language and framework" "$(body '"\(.language) \(.framework // "")"')" "${LANGUAGE[$app]} ${FRAMEWORK[$app]}"
  equals "$app: existing Shiplite files" "$(body '"\(.existing.deployJson) \(.existing.workflow)"')" "null false"
  body '.warnings[] | "  \(.code)"' | tr '\n' ' '
  echo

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

  expect_with_code 200 POST /api/apps "$(jq -c --arg name "$app" --arg port "${PORT[$app]}" '{
    name: $name, port: ($port | if . == "" then null else tonumber end), key: false,
    dns: {domain: "\($name).example.test", mode: "manual"},
    origin: {language, framework, repo}}' <<< "$proposal")"
  equals "$app: key in the answer" "$(body 'has("privateKey")')" "false"
  equals "$app: keys on the server before setup" "$(authorized_lines "$app")" "0"

  if [[ "$app" == "laravel" ]]; then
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
  equals "$1: files in the pull request" "$(jq -r '.changed | join(" ")' <<< "$answer")" ".github/workflows/deploy.yml deploy.json"
  RUN="$(jq -r .run <<< "$answer")"
}

# Number of keys of this app that the server accepts.
authorized_lines() {
  sudo awk -v comment="deploy-$1" '$NF == comment { n++ } END { print n + 0 }' /home/deploy/.ssh/authorized_keys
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
if [[ -z "$(ip -o address show dev lo to "$SERVER_IP/32")" ]]; then
  sudo ip address add "$SERVER_IP/32" dev lo
  ADDRESS_ADDED=1
fi

use_account owner
# The extra fields try to redirect the engine; see step 4.
decoy="http://127.0.0.1:$DECOY_PORT"
connect_github "$(jq -nc --arg url "$decoy" '{apiUrl: $url, SHIPLITE_GITHUB_API: $url, env: {SHIPLITE_GITHUB_API: $url}}')"
ok "$(sudo jq -r .name /etc/shiplite/github.json) exists; code and state work once"

# --------------------------------------------------------------------------------------------------------------
step "3. Install the App on seven repositories"

git init -q "$WORK/laravel"
git -C "$WORK/laravel" fetch -q --depth 1 https://github.com/laravel/laravel "$LARAVEL_COMMIT"
git -C "$WORK/laravel" checkout -q FETCH_HEAD
cp "$HERE"/e2e/repos/laravel/* "$WORK/laravel/"
laravel_key="base64:$(head -c 32 /dev/urandom | base64 -w0)"
add_secret "APP_KEY of Laravel" "$laravel_key"
for app in "${APPS[@]}"; do
  folder="$HERE/e2e/repos/$app"
  if [[ "$app" == "laravel" ]]; then folder="$WORK/laravel"; fi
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
step "5. From repository to pull request, seven times"

# The runtimes the proposals need, installed from the panel as in the form.
for runtime in '{"action":"add","lang":"python","version":"3.12"}' '{"action":"add","lang":"php","version":"8.6"}'; do
  expect 200 POST /api/runtimes "$runtime"
  job_ends "runtime $runtime" ok 400
done
declare -A RUNS=()
for app in "${APPS[@]}"; do
  propose "$app"
  merge "$app"
  RUNS[$app]="$RUN"
  ok "$app: pull request merged, build ${RUNS[$app]} started (port ${PORT[$app]:-none})"
done
agent "$(jq -nc --arg url "$decoy" --argjson repo "${REPO_ID[express]}" \
  '{op: "job-start", type: "github-setup", name: "express", args: {repo: $repo, manifest: {}, apiUrl: $url}}')" > "$WORK/agent.json"
equals "job with an address in its arguments" "$(jq -r .error "$WORK/agent.json")" "argumen pekerjaan tidak dikenal: apiUrl"
if [[ -s "$WORK/decoy.txt" ]]; then fail "a variable of an app led the engine to another address"; fi

# --------------------------------------------------------------------------------------------------------------
step "6. Build, deploy over SSH, healthy"

# shellcheck disable=SC2024 # a file of this user, on purpose without sudo
sudo cat "$CADDY_ROOT" > "$WORK/caddy-root.crt"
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
  equals "$app: title of the release" "$(body .current.title)" "Siapkan deployment dengan Shiplite (#1)"
  equals "$app: language, framework, repository" "$(body '"\(.language) \(.framework // "") \(.repo.fullName)"')" \
    "${LANGUAGE[$app]} ${FRAMEWORK[$app]} contoh/$app"
  ok "$app is live"
done
if ((${#broken[@]} > 0)); then fail "not deployed: ${broken[*]}"; fi
equals "requests GitHub would not accept" "$(github state <<< '{}' | jq -r '.faults | join("; ")')" ""
equals "tokens for more than one repository, other than to list them" "$(github state <<< '{}' \
  | jq '[.tokens[] | select(.repositoryIds == null or (.repositoryIds | length) != 1) | select(.permissions != {metadata: "read"})] | length')" "0"

# --------------------------------------------------------------------------------------------------------------
step "7. TLS from an app, manual domains, the real resolver"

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
step "8. A failed build, then a new key"

use_account user-express
# These markers are meant to be found: they prove that step 11 looks in every place.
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
step "9. Remove an app and its secrets"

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
step "10. The callback address while the panel is down"

callback_while_panel_is_down "$SERVER_IP"
ok "answered with 502, and the log line has no code or state"

# --------------------------------------------------------------------------------------------------------------
step "11. No secret in logs, and nothing left over"

collect_secrets
sudo pkill -TERM -f 'secrets\.mjs watch' || true
WATCH_PID=""
wait_until 10 "list of processes" sudo test -s "$PROCESSES"
sudo node --disable-warning=ExperimentalWarning "$HERE/e2e/secrets.mjs" scan "$SECRETS" "$STARTED" "$PROCESSES" "$WORK" \
  || fail "a secret was left behind in the places named above"
equals "Shiplite units that failed" "$(systemctl list-units --all --failed --no-legend --plain 'shiplite-*' 'app@*' | awk '{ print $1 }')" ""
if [[ -s "$WORK/decoy.txt" ]]; then fail "the engine contacted another address"; fi
ok "journald, job records, logs, audit, /tmp and the process arguments that were caught are clean"

printf '\n✓ e2e GitHub passed\n'

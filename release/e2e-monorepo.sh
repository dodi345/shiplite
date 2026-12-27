#!/usr/bin/env bash
# End-to-end test of repositories with several apps, through the panel's HTTP routes, on Ubuntu with real systemd, Caddy
# and SSH. GitHub is the fake in e2e/github.mjs; its build machine executes the real steps of .github/workflows/deploy.yml.
# Used by the monorepo-test job in .github/workflows/ci.yml, from the checkout, after Shiplite and the panel are installed.
# The four repositories are in e2e/repos/monorepo, one for each way in which a frontend and a backend belong together:
#
#   1  shop: Next.js and Laravel share a domain; one pull request, and one merge starts both
#   2  signing in through the shared domain, with the session cookie and the CSRF check of Laravel
#   3  a change in one folder deploys only that app; a version that does not start leaves both as they are
#   4  kasir: a Flask app that serves the frontend built with it
#   5  catalog: a JavaScript workspace with three apps; a change in a library deploys them all, at the same time
#   6  notes: a Go API and a static site on two domains
#   7  rollback, and removal of one of two apps that share a domain and a repository
#   8  RAM of the idle apps; nothing left over, no secret in logs
#
#   E2E_RUNNER_EXTERNAL=<folder>  a build machine started elsewhere uses the control socket in this folder
#
# Changes a lot on the server: only for one that is thrown away afterwards. Needs sudo, curl, jq, git, node 24, python3-yaml.
set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
E2E_NAME="e2e monorepo"
# shellcheck source=release/e2e-lib.sh
. "$HERE/e2e-lib.sh"
# shellcheck source=release/e2e-github-lib.sh
. "$HERE/e2e-github-lib.sh"

PANEL_SCHEME="http"
PANEL_HOST="localhost:4600"
CURL_MAX_TIME=60
SERVER_IP="203.0.113.10"           # the address given to panel-deploy; RFC 5737, so it exists on this machine only
CADDY_OPTIONS="/etc/caddy/global.d/90-ci.caddy"
CADDY_ROOT="/var/lib/caddy/.local/share/caddy/pki/authorities/local/root.crt"
SITE_CA="$WORK/caddy-root.crt"
BUILD_WAIT=600
GITHUB="${E2E_RUNNER_EXTERNAL:?start release/e2e/runner and name the folder of its socket}"
STARTED="@$(date +%s)"
PROCESSES="$WORK/processes.txt"
WATCHING=""
ADDRESS_ADDED=""
LARAVEL="laravel/laravel 06d016a364a37430eec9cbc52209adce3d7667ce" # v13.11.0, as in e2e-github.sh
REPOS=(shop kasir catalog notes)
APPS=(shop-api shop-web kasir catalog-api catalog-admin catalog-site notes-api notes-web)
declare -A ACCOUNT_SECRET=() ACCOUNT_STEP=() REPO_ID=() PORT=() RUNS=()

monorepo_cleanup() {
  if [[ -n "$WATCHING" ]]; then sudo pkill -TERM -f 'secrets\.mjs watch' || true; fi
  stop_github
  if [[ -n "$ADDRESS_ADDED" ]]; then sudo ip address del "$SERVER_IP/32" dev lo || true; fi
  if sudo test -e "$CADDY_OPTIONS"; then
    sudo rm -f -- "$CADDY_OPTIONS"
    sudo systemctl reload caddy || true
  fi
  sudo rm -f -- "$PROCESSES"
  e2e_cleanup
}
trap monorepo_cleanup EXIT

diagnose() {
  collect_secrets 2> /dev/null || true
  echo "--- last answer of the panel (HTTP $CODE): $(head -c 2000 "$BODY") $(cat "$CURL_ERROR")"
  echo "--- fake GitHub: $(github state <<< '{}' | jq -c '{faults, queue}')"
  for log in "$GITHUB"/run-*.log; do
    if [[ -f "$log" ]]; then echo "--- $log"; tail -n 30 "$log"; fi
  done
  sudo systemctl list-units --all --no-pager --no-legend 'app@*' caddy.service
  sudo journalctl --since="$STARTED" --no-pager -n 60 -t shiplite-agent -t shiplite-job
  sudo journalctl --since="$STARTED" --no-pager -n 60 -u 'app@*' -u caddy
  sudo sh -c 'tail -n +1 /etc/caddy/sites/*.caddy'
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

# What the panel finds in a repository. Arguments: repository, expected list "<folder>:<name>:<role>:<paths>" per app.
# Result: $WORK/found-<repository>.json.
inspect() {
  use_account "user-${1}"
  expect 200 GET "/api/github/repos/${REPO_ID[$1]}"
  cp "$BODY" "$WORK/found-$1.json"
  equals "$1: apps found" "$(body '[.apps[] | "\(.directory):\(.name):\(.role):\(.paths | join(","))"] | join(" ")')" "$2"
}

need_runtime() {
  expect 200 GET /api/runtimes
  if [[ "$(jq --arg lang "$1" --arg version "$2" 'any(.installed[]; .lang == $lang and .version == $version)' "$BODY")" == "true" ]]; then return; fi
  expect 200 POST /api/runtimes "{\"action\":\"add\",\"lang\":\"$1\",\"version\":\"$2\"}"
  job_ends "runtime $1 $2" ok 600
}

# From the proposal for one folder to the pull request, as the form does it. Arguments: repository, folder ("" = root),
# app, domain, jq filter that changes the manifest, variables as JSON.
setup_app() {
  local repo="$1" folder="$2" app="$3" domain="$4" change="${5:-.}" values="${6:-}" found manifest runtime separate=true answer
  if [[ -z "$folder" ]]; then separate=false; fi
  use_account "user-$app"
  found="$(jq -c --arg folder "$folder" '.repo as $repo | .apps[] | select(.directory == $folder) | . + {$repo}' "$WORK/found-$repo.json")"
  runtime="$(jq -r '.manifest | select(IN(.type; "node", "python", "php")) | "\(.type) \(.[.type])"' <<< "$found")"
  # shellcheck disable=SC2086 # two words
  if [[ -n "$runtime" ]]; then need_runtime $runtime; fi
  manifest="$(jq -c --arg name "$app" --arg domain "$domain" ".manifest + {name: \$name, domains: [\$domain]} | $change" <<< "$found")"
  answer="$(jq -c 'if .start then .start |= map(gsub("[{]port[}]"; "4500")) else . end | {manifest: .}' <<< "$manifest")"
  expect 200 POST /api/manifest/check "$answer"
  equals "$app: proposal" "$(body '.problems | join("; ")')" ""
  PORT[$app]=""
  if [[ "$(jq -r .type <<< "$manifest")" != "static" ]]; then
    PORT[$app]="$(body .port)"
    manifest="$(jq -c --arg port "${PORT[$app]}" '.port = ($port | tonumber) | if .start then .start |= map(gsub("[{]port[}]"; $port)) else . end' <<< "$manifest")"
  fi
  expect_with_code 200 POST /api/apps "$(jq -c --arg name "$app" --arg port "${PORT[$app]}" --arg domain "$domain" --argjson separate "$separate" '{
    name: $name, port: ($port | if . == "" then null else tonumber end), key: false, dns: {domain: $domain, mode: "manual"},
    origin: {language, framework, repo: (.repo + if $separate then {separate: true} else {} end)}}' <<< "$found")"
  if [[ -n "$values" ]]; then expect 200 PUT "/api/apps/$app/env" "$values"; fi
  expect_with_code 200 POST "/api/apps/$app/github" "$(jq -c --argjson manifest "$manifest" --argjson separate "$separate" \
    '{repo: .repo.id, manifest: $manifest} + if $separate then {separate: true, watch: ([.directory + "/"] + .watch)} else {} end' <<< "$found")"
  job_ends "$app: github-setup" ok
  ok "$app is in the pull request (port ${PORT[$app]:-none})"
}

# The runs in an answer of the fake GitHub on stdin → RUNS[<app>]. Argument: apps that should have been started, sorted.
started() {
  local answer file id
  answer="$(cat)"
  equals "apps that were started" "$(jq -r '.runs | keys | map(ltrimstr("deploy-") | rtrimstr(".yml")) | join(" ")' <<< "$answer")" "$1"
  while read -r file id; do
    file="${file#deploy-}"
    RUNS[${file%.yml}]="$id"
  done < <(jq -r '.runs | to_entries[] | "\(.key) \(.value)"' <<< "$answer")
}

run_ended() {
  github state <<< '{}' | jq -e --argjson id "$1" 'any(.repos[].runs[]; .id == $id and .status == "completed")' > /dev/null
}

# The build of an app has ended, and the panel shows it like this. Arguments: app, "<status> <failed step>", [run].
build_ends() {
  wait_until "$BUILD_WAIT" "build of $1" run_ended "${3:-${RUNS[$1]}}"
  use_account "user-$1"
  expect 200 GET "/api/apps/$1/github"
  equals "$1: build in the panel" "$(body '"\(.run.status) \(.run.step)"')" "$2"
}

version_of() {
  use_account "user-$1"
  expect 200 GET "/api/apps/$1"
  body .current.sha
}

# A push. Arguments: repository, title; files as JSON on stdin. The answer goes to $WORK/push.json, because `started` sets
# variables and may not be the end of a pipe.
push() {
  jq -c --arg repo "$1" --arg title "$2" '{repo: $repo, title: $title, files: .}' | github push > "$WORK/push.json" || fail "$1: the push failed"
}

# A page has to contain a text. Arguments: host, path, text.
shows() {
  local page
  page="$(site_get "$1" "$2" -w ' %{http_code}')" || fail "$1$2 does not answer"
  if [[ "$page" != *" 200" || "$page" != *"$3"* ]]; then fail "$1$2 does not show \"$3\": ${page:0:400}"; fi
}

status_of() {
  site_get "$1" "$2" -o /dev/null -w '%{http_code}'
}

secret_names() {
  github state <<< '{}' | jq -r --arg name "contoh/$1" '.repos[] | select(.name == $name) | .secrets | sort | join(" ")'
}

# --------------------------------------------------------------------------------------------------------------
step "Prepare: panel, GitHub App, four repositories"

sudo node "$HERE/e2e/secrets.mjs" watch "$PROCESSES" &
WATCHING=1
wait_panel_ok /api/health || fail "the panel does not answer at http://localhost:4600"
equals "address of the server" "$(sudo jq -r .ip /etc/shiplite/panel.json)" "$SERVER_IP"
new_account owner
for name in "${REPOS[@]}" "${APPS[@]}"; do
  if [[ -z "${ACCOUNT_SECRET[user-$name]:-}" ]]; then new_account "user-$name"; fi
done
start_github
sudo mkdir -p "$(dirname "$CADDY_OPTIONS")"
echo local_certs | sudo tee "$CADDY_OPTIONS" > /dev/null
sudo systemctl reload caddy
if [[ -z "$(ip -o address show dev lo to "$SERVER_IP/32")" ]]; then
  sudo ip address add "$SERVER_IP/32" dev lo
  ADDRESS_ADDED=1
fi
use_account owner
connect_github

read -r project commit <<< "$LARAVEL"
cp -R "$HERE/e2e/repos/monorepo" "$WORK/repos"
git init -q "$WORK/laravel"
git -C "$WORK/laravel" fetch -q --depth 1 "https://github.com/$project" "$commit"
git -C "$WORK/laravel" checkout -q FETCH_HEAD
rm -rf "$WORK/laravel/.git"
cp -R "$HERE/e2e/repos/laravel/." "$WORK/laravel/"
cp -R "$WORK/repos/shop/api/." "$WORK/laravel/"
cp -R "$WORK/laravel/." "$WORK/repos/shop/api/"
for repo in "${REPOS[@]}"; do
  REPO_ID[$repo]="$(github repo <<< "{\"name\":\"$repo\",\"folder\":\"$WORK/repos/$repo\"}" | jq -r .id)"
done
github install <<< "$(printf '%s\n' "${REPOS[@]}" | jq -Rnc '{repos: [inputs]}')" > /dev/null
ok "connected"

# --------------------------------------------------------------------------------------------------------------
step "1. shop: Next.js and Laravel on one domain"

inspect shop "api:shop-api:backend:/api web:shop-web:frontend:"
laravel_key="base64:$(head -c 32 /dev/urandom | base64 -w0)"
add_secret "APP_KEY of Laravel" "$laravel_key"
setup_app shop api shop-api shop.example.test '.paths = ["/api"]' \
  "$(E2E_KEY="$laravel_key" jq -nc '{values: {APP_KEY: env.E2E_KEY, DB_DATABASE: "storage/app/database.sqlite", SESSION_DRIVER: "file", CACHE_STORE: "file"}}')"
setup_app shop web shop-web shop.example.test '.build_env = {NEXT_PUBLIC_API_URL: "https://shop.example.test"}' \
  "{\"values\":{\"API_URL\":\"http://127.0.0.1:${PORT[shop-api]}\"}}"
github merge <<< '{"repo":"shop"}' > "$WORK/push.json" || fail "shop: the pull request cannot be merged"
equals "files in the pull request" "$(jq -r '.changed | join(" ")' "$WORK/push.json")" \
  ".github/workflows/deploy-shop-api.yml .github/workflows/deploy-shop-web.yml .shiplite/shop-api.json .shiplite/shop-web.json"
started "shop-api shop-web" < "$WORK/push.json"
equals "secrets of the repository" "$(secret_names shop)" "DEPLOY_HOST DEPLOY_HOST_KEY DEPLOY_SSH_KEY_SHOP_API DEPLOY_SSH_KEY_SHOP_WEB"
build_ends shop-api "ok null"
build_ends shop-web "ok null"
# shellcheck disable=SC2024 # a file of this user, on purpose without sudo
sudo cat "$CADDY_ROOT" > "$SITE_CA"
shows shop.example.test / "Toko versi 1"
shows shop.example.test / "Kopi"
shows shop.example.test / 'data-api="https://shop.example.test"'
equals "answer of the backend" "$(site_get shop.example.test /api/produk)" '{"nama":"Kopi"}'
equals "address that belongs to neither" "$(status_of shop.example.test /tidak-ada)" "404"
# /up is a page of Laravel outside its part of the domain, so Next.js answers.
equals "address of Laravel outside /api" "$(status_of shop.example.test /up)" "404"
ok "both answer on https://shop.example.test, each on its own part"

# --------------------------------------------------------------------------------------------------------------
step "2. Signing in through the shared domain"

visit() {
  site_get shop.example.test "$1" -b "$WORK/visitor.txt" -c "$WORK/visitor.txt" -H 'Accept: application/json' "${@:2}"
}
: > "$WORK/visitor.txt"
token="$(visit /api/token | jq -r .token)"
equals "sign-in without the token" "$(visit /api/masuk -o /dev/null -w '%{http_code}' --form-string nama=Sari)" "419"
equals "sign-in" "$(visit /api/masuk -H "X-CSRF-TOKEN: $token" --form-string nama=Sari | jq -r .alamat)" "https://shop.example.test/api/saya"
equals "who is signed in" "$(visit /api/saya)" '{"nama":"Sari"}'
equals "cookies that also go over http" "$(awk '$1 ~ /shop\.example\.test$/ && $4 != "TRUE"' "$WORK/visitor.txt")" ""
ok "session, CSRF check and https addresses are right"

# --------------------------------------------------------------------------------------------------------------
step "3. A change in one folder"

api_version="$(version_of shop-api)"
page="$(cat "$WORK/repos/shop/web/app/page.jsx")"
jq -n --arg page "${page/versi 1/versi 2}" '{"web/app/page.jsx": $page}' | push shop "Page 2"
started "shop-web" < "$WORK/push.json"
build_ends shop-web "ok null"
shows shop.example.test / "Toko versi 2"
equals "version of the backend" "$(version_of shop-api)" "$api_version"
push shop "Only text" <<< '{"README.md":"about this shop"}'
started "" < "$WORK/push.json"
web_version="$(version_of shop-web)"
jq -n --arg page "${page/export const dynamic/throw new Error(\"kegagalan uji\"); export const dynamic}" '{"web/app/page.jsx": $page}' | push shop "Broken page"
started "shop-web" < "$WORK/push.json"
wait_until "$BUILD_WAIT" "build of the broken page" run_ended "${RUNS[shop-web]}"
equals "version after a page that fails" "$(version_of shop-web)" "$web_version"
shows shop.example.test / "Toko versi 2"
equals "still signed in" "$(visit /api/saya)" '{"nama":"Sari"}'
ok "only the changed app is deployed; one that fails leaves both as they were"

# --------------------------------------------------------------------------------------------------------------
step "4. kasir: Flask serves the frontend"

inspect kasir ":kasir:backend:/api web:kasir-web:frontend:"
equals "folder the root may serve" "$(jq -r .servedBy "$WORK/found-kasir.json")" "web"
# What the panel does when the owner says so (withServed in panel/web/src/lib/repo-apps.ts).
site="$(jq -c '.apps[] | select(.directory == "web") | .manifest' "$WORK/found-kasir.json")"
setup_app kasir "" kasir kasir.example.test \
  "$(jq -r '".build += \(" && (cd web && \(.build))" | tojson) | .package += [\"web/\(.root)\"] | .node = \(.node | tojson)"' <<< "$site")"
github merge <<< '{"repo":"kasir"}' > "$WORK/push.json" || fail "kasir: the pull request cannot be merged"
equals "files in the pull request" "$(jq -r '.changed | join(" ")' "$WORK/push.json")" ".github/workflows/deploy.yml deploy.json"
RUNS[kasir]="$(jq -r .run "$WORK/push.json")"
build_ends kasir "ok null"
shows kasir.example.test / "Kasir versi 1"
asset="$(site_get kasir.example.test / | grep -oE '/assets/[A-Za-z0-9_.-]+\.js')"
equals "script of the page" "$(status_of kasir.example.test "$asset")" "200"
equals "answer of Flask" "$(site_get kasir.example.test /api/total | jq -c .)" '{"total":42}'
ok "one app, built from two folders"

# --------------------------------------------------------------------------------------------------------------
step "5. catalog: a workspace with three apps"

inspect catalog "apps/admin:catalog-admin:backend: apps/api:catalog-api:backend:/api apps/site:catalog-site:frontend: packages/harga:catalog-harga:library:"
setup_app catalog apps/api catalog-api catalog.example.test '.paths = ["/api"]'
setup_app catalog apps/admin catalog-admin admin.example.test
setup_app catalog apps/site catalog-site catalog.example.test
github merge <<< '{"repo":"catalog"}' > "$WORK/push.json" || fail "catalog: the pull request cannot be merged"
started "catalog-admin catalog-api catalog-site" < "$WORK/push.json"
for app in catalog-admin catalog-api catalog-site; do build_ends "$app" "ok null"; done
shows catalog.example.test / "Katalog versi 1"
shows catalog.example.test /api/harga "Rp15.000"
shows admin.example.test / "admin versi 1"

# Three pushes in a row, each to another app, and then the library they share.
for app in admin api; do
  jq -n --rawfile server "$WORK/repos/catalog/apps/$app/server.js" --arg file "apps/$app/server.js" '{($file): ($server | gsub("versi 1"; "versi 2") | gsub("15000"; "25000"))}' | push catalog "Second $app"
  started "catalog-$app" < "$WORK/push.json"
done
jq -n --rawfile page "$WORK/repos/catalog/apps/site/index.html" '{"apps/site/index.html": ($page | gsub("versi 1"; "versi 2"))}' | push catalog "Second site"
started "catalog-site" < "$WORK/push.json"
for app in catalog-admin catalog-api catalog-site; do build_ends "$app" "ok null"; done
shows catalog.example.test / "Katalog versi 2"
shows catalog.example.test /api/harga "Rp25.000"
shows admin.example.test / "admin versi 2"
# shellcheck disable=SC2016 # JavaScript
push catalog "Library" <<< '{"packages/harga/index.js":"export const rupiah = (value) => `IDR ${value}`;\n"}'
started "catalog-admin catalog-api catalog-site" < "$WORK/push.json"
for app in catalog-admin catalog-api catalog-site; do build_ends "$app" "ok null"; done
shows catalog.example.test /api/harga "IDR 25000"
ok "every push reached its own app, and the library all three"

# --------------------------------------------------------------------------------------------------------------
step "6. notes: two domains"

inspect notes "api:notes-api:backend:/api web:notes-web:frontend:"
setup_app notes api notes-api api.notes.example.test '.health = "/notes"' '{"values":{"SITE_URL":"https://notes.example.test"}}'
setup_app notes web notes-web notes.example.test '.build_env = {VITE_API_URL: "https://api.notes.example.test"}'
github merge <<< '{"repo":"notes"}' > "$WORK/push.json" || fail "notes: the pull request cannot be merged"
started "notes-api notes-web" < "$WORK/push.json"
for app in notes-api notes-web; do build_ends "$app" "ok null"; done
asset="$(site_get notes.example.test / | grep -oE '/assets/[A-Za-z0-9_.-]+\.js')"
shows notes.example.test "$asset" "https://api.notes.example.test"
equals "answer to the page of the other domain" "$(site_get api.notes.example.test /notes -D - -o /dev/null | tr -d '\r' | awk 'tolower($1) == "access-control-allow-origin:" { print $2 }')" "https://notes.example.test"
ok "the page knows the address of its API"

# --------------------------------------------------------------------------------------------------------------
step "7. Rollback and removal"

# RAM that systemd counts for the service of each app.
ram_of() {
  local app
  for app in "$@"; do printf '    %s: %s MB\n' "$app" "$(($(systemctl show -p MemoryCurrent --value "app@$app") / 1048576))"; done
}

ram_of shop-web shop-api

use_account user-shop-web
expect 200 POST /api/apps/shop-web/rollback '{"confirm":"shop-web"}'
shows shop.example.test / "Toko versi 1"
equals "backend after the rollback" "$(site_get shop.example.test /api/produk)" '{"nama":"Kopi"}'

collect_secrets
expect_with_code 200 POST /api/apps/shop-web/remove '{"confirm":"shop-web","purge":true,"removeSecrets":true}'
job_ends "removal of shop-web" ok
equals "secrets after the removal of one app" "$(secret_names shop)" "DEPLOY_HOST DEPLOY_HOST_KEY DEPLOY_SSH_KEY_SHOP_API"
equals "backend after the removal of the frontend" "$(site_get shop.example.test /api/produk)" '{"nama":"Kopi"}'
equals "front page after the removal" "$(status_of shop.example.test /)" "404"
use_account user-shop-api
expect_with_code 200 POST /api/apps/shop-api/remove '{"confirm":"shop-api","purge":true,"removeSecrets":true}'
job_ends "removal of shop-api" ok
equals "secrets after the removal of the last app" "$(secret_names shop)" ""
if sudo grep -rqF shop.example.test /etc/caddy; then fail "Caddy still knows the domain of two removed apps"; fi
ok "the other app keeps its address and its secrets until it is removed too"

# --------------------------------------------------------------------------------------------------------------
step "8. RAM, and nothing left over"

ram_of kasir catalog-api catalog-admin notes-api

# These markers are meant to be found: they prove that the scan below looks in every place.
marker="penanda-$(random_hex 8)"
for place in journald proses log audit; do add_secret "penanda-$place" "$marker"; done
use_account user-kasir
expect 200 POST /api/apps/kasir/exec "{\"command\":\"sh -c \\\"echo $marker; sleep 2\\\"\"}"
job_ends "marker command" ok
equals "requests GitHub would not accept" "$(github state <<< '{}' | jq -r '.faults | join("; ")')" ""
equals "tokens that open more than they may" "$(github state <<< '{}' | tokens_too_wide "${REPOS[@]/#/contoh/}")" ""
equals "Shiplite units that failed" "$(systemctl list-units --all --failed --no-legend --plain 'shiplite-*' 'app@*' | awk '{ print $1 }')" ""
collect_secrets
sudo pkill -TERM -f 'secrets\.mjs watch' || true
WATCHING=""
wait_until 10 "list of processes" sudo test -s "$PROCESSES"
sudo node --disable-warning=ExperimentalWarning "$HERE/e2e/secrets.mjs" scan "$SECRETS" "$STARTED" "$PROCESSES" "$WORK" \
  || fail "a secret was left behind in the places named above"
ok "journald, job records, logs, audit, /tmp and the process arguments that were caught are clean"

printf '\n✓ e2e monorepo passed\n'

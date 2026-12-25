#!/usr/bin/env bash
# End-to-end test of one server shared by three people, through the panel's HTTP routes, on Ubuntu with real systemd, Caddy
# and SSH. Everybody has their own GitHub (e2e/github.mjs), Cloudflare and notification channel (e2e/outside.mjs), and S3
# server (e2e-s3.sh). Used by the spaces-test job in .github/workflows/ci.yml, from the checkout, after Shiplite and the
# panel are installed and after three times `e2e-s3.sh start`: names andi, budi and citra.
#
#   1      one owner, then two more people with a space each; no quota anywhere
#   2-3    everybody connects their own accounts and deploys from the panel; only their own credentials are used
#   4      everybody tries every route of the panel against the apps of the others
#   5      what an app can see of other apps from the inside: its service and a command
#   6-7    CPU is shared evenly without quotas; a space that uses up its RAM hurts only itself
#   8      the nightly backup of all spaces, also when one storage is down; only the own key opens a backup
#   9      disk quota: a warning, then refusals (deployment, restore, new app), and success after files are deleted
#   10     who was told what: alerts reach the channel of their own space only
#   11     moving apps, with and without the target's access to the repository and the DNS zone
#   12-13  freeze, restart of the server, unfreeze; a member leaves, the space is emptied and removed
#   14     no secret in logs, nothing left over, RAM when idle
#
# S3_ENVS=<folder with andi.env, budi.env and citra.env>. Changes a lot on the server: never run it on a real one. Needs
# sudo, curl, jq, ssh, and node 24.
set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
E2E_NAME="e2e spaces"
# shellcheck source=release/e2e-lib.sh
. "$HERE/e2e-lib.sh"
# shellcheck source=release/e2e-github-lib.sh
. "$HERE/e2e-github-lib.sh"

PANEL_SCHEME="http"
PANEL_HOST="localhost:4600"
CURL_MAX_TIME=150
SERVER_IP="203.0.113.10" # the address given to panel-deploy; RFC 5737
OUTSIDE_PORT=4812
OUTSIDE_SITE="/etc/caddy/sites/_ci-outside.caddy"
CADDY_OPTIONS="/etc/caddy/global.d/90-ci.caddy"
CA="/usr/local/share/ci-s3-ca.crt" # Caddy's own authority, put there by e2e-s3.sh
PANEL_DROP_IN="/etc/systemd/system/app@panel.service.d/90-ci-ca.conf"
CGROUP="/sys/fs/cgroup/shiplite.slice"
RAM_LIMIT_MB=100 # as in smoke-test.sh
PROCESSES="$WORK/processes.txt"
GITHUB="$WORK/github"
OUTSIDE="$WORK/outside"
STARTED="@$(date +%s)"
WATCH_PID=""
OUTSIDE_PID=""
POLL_PID=""
TIMER_STOPPED=""

PEOPLE=(andi budi citra) # andi has the server; budi and citra get a space each
APPS=(toko blog kedai warung)
declare -A OWNER=([toko]=andi [blog]=budi [kedai]=citra [warung]=citra)
declare -A SPACE=([andi]=main) SPACE_NAME=([andi]=Utama [budi]="Studio Budi" [citra]="Dapur Citra")
declare -A PASSWORD=() TOTP_SECRET=() TOTP_STEP=() REPO=() PORT=() PUBLIC_KEY=() PRIVATE_KEY=() UNLOCKED=() JOB_OF=()
declare -A DATABASE_OF=([toko]=dtoko0001 [blog]=dblog0001 [kedai]=dkedai001 [warung]=dwarung01) # ids, see step 4
PERSON=""

domain() {
  printf '%s.%s.example.test' "$1" "${OWNER[$1]}"
}

spaces_cleanup() {
  if [[ -n "$POLL_PID" ]]; then kill "$POLL_PID" 2> /dev/null || true; fi
  if [[ -n "$WATCH_PID" ]]; then sudo pkill -TERM -f 'secrets\.mjs watch' || true; fi
  if [[ -n "$OUTSIDE_PID" ]]; then kill "$OUTSIDE_PID" 2> /dev/null || true; fi
  stop_github
  if [[ -n "$TIMER_STOPPED" ]]; then sudo systemctl start shiplite-backup.timer || true; fi
  sudo sed -i "\\|$CA|d" /etc/environment
  # /etc/hosts stays as it is: the panel still has the credentials of the test, and would now use them at the real
  # Cloudflare, Telegram and Discord.
  sudo rm -f -- "$OUTSIDE_SITE" "$CADDY_OPTIONS" "$PANEL_DROP_IN" "$PROCESSES"
  sudo systemctl daemon-reload
  sudo systemctl reload caddy || true
  e2e_cleanup
}
trap spaces_cleanup EXIT

# Called by fail, which hides the secrets of this test in the output.
diagnose() {
  collect_secrets 2> /dev/null || true
  echo "--- last answer of the panel to ${PERSON:-nobody} (HTTP $CODE): $(head -c 2000 "$BODY") $(cat "$CURL_ERROR")"
  sudo systemctl list-units --all --no-pager --no-legend 'app@*' 'shiplite-*' 'ci-s3*' caddy.service
  sudo cat /etc/shiplite/spaces.json
  echo "--- outside"
  outside state <<< '{}' | jq -c '.strangers, (.people | map_values({writes, messages}))'
  echo "--- journald"
  sudo journalctl --since="$STARTED" --no-pager -n 60 -t shiplite-agent -t shiplite-job -t shiplite-backup
  sudo journalctl --since="$STARTED" --no-pager -n 40 -u 'app@*'
  if [[ -n "$JOB" ]]; then
    echo "--- job $JOB"
    sudo sh -c 'cat "$1"/job.json; tail -c 4000 "$1"/log.*' sh "/var/lib/shiplite/jobs/$JOB"
  fi
}

# ---- People ------------------------------------------------------------------------------------------------------------

# From here on this person sits at the panel. With a second argument every request names that space, as the panel's pages
# do for someone who is in more than one.
as() {
  if [[ -n "$PERSON" ]]; then TOTP_STEP[$PERSON]="$LAST_STEP"; fi
  PERSON="$1"
  JAR="$WORK/cookies-$1.txt"
  SECRET="${TOTP_SECRET[$1]:-}"
  LAST_STEP="${TOTP_STEP[$1]:-0}"
  GITHUB="$GITHUB_ROOT/$1"
  CURL_DOOR=()
  if [[ -n "${2:-}" ]]; then CURL_DOOR=(-H "X-Space: $2"); fi
}

# Argument: name, setup code.
new_account() {
  as "$1"
  if [[ -z "$2" ]]; then fail "no setup code for $1"; fi
  PASSWORD[$1]="$(random_hex 12)"
  create_account "$2" "$1" "${PASSWORD[$1]}"
  TOTP_SECRET[$1]="$SECRET"
}

# One action at the fake Cloudflare, Telegram and Discord.
outside() {
  node "$HERE/e2e/outside.mjs" "$1" "$OUTSIDE"
}

# All messages that reached this person, or "server".
messages() {
  outside state <<< '{}' | jq -r --arg name "$1" '.people[$name].messages[]'
}

# Did a message with this text reach them? Arguments: person, text.
told() {
  grep -qF -- "$2" <<< "$(messages "$1")"
}

# DNS records of an app: "<zone> <type> <content>", one per line. Arguments: app, another domain than its first.
records() {
  outside state <<< '{}' | jq -r --arg name "${2:-$(domain "$1")}" '[.people[].records[] | select(.name == $name) | "\(.zone) \(.type) \(.content)"] | unique[]'
}

# ---- Apps --------------------------------------------------------------------------------------------------------------

manifest() {
  local memory=200M
  # More than the quota of its space in step 7, so that the quota is what stops it.
  if [[ "$1" == "blog" ]]; then memory=700M; fi
  jq -nc --arg name "$1" --arg domain "$(domain "$1")" --arg memory "$memory" --argjson port "${PORT[$1]:-null}" '{
    name: $name, type: "node", node: "24", domains: [$domain], package: ["server.js", "look.js", "watch.js"], start: ["node", "server.js"],
    health: "/health", shared: ["data"], backup: ["data/secret.txt"], memory: $memory, required_env: ["APP_SECRET"]
  } + (if $port == null then {} else {port: $port} end)'
}

# From the repository to a merged pull request, as its owner does it in the panel. Argument: app.
connect_app() {
  local app="$1" value
  equals "repositories offered to $PERSON" "$(expect 200 GET /api/github/repos; body "map(.fullName) | index(\"$PERSON/$app\") != null")" "true"
  expect 200 GET "/api/github/repos/${REPO[$app]}"
  expect 200 POST /api/manifest/check "$(manifest "$app" | jq -c '{manifest: .}')"
  equals "$app: problems" "$(body '.problems | join("; ")')" ""
  PORT[$app]="$(body .port)"
  expect_with_code 200 POST /api/apps "$(jq -nc --arg name "$app" --arg domain "$(domain "$app")" --argjson port "${PORT[$app]}" \
    --argjson repo "${REPO[$app]}" --arg full "$PERSON/$app" '{name: $name, port: $port, key: false, dns: {domain: $domain, mode: "auto"},
    origin: {language: "node", repo: {id: $repo, fullName: $full}}}')"
  UNLOCKED[$app]=$(($(date +%s) + 480)) # registering also opens Variabel and Perintah
  value="value-of-$app-$(random_hex 12)"
  add_secret "variable of $app" "$value"
  expect 200 PUT "/api/apps/$app/env" "$(E2E_VALUE="$value" jq -nc '{values: {APP_SECRET: env.E2E_VALUE}}')"
}

merge_app() {
  local app="$1"
  expect_with_code 200 POST "/api/apps/$app/github" "$(manifest "$app" | jq -c --argjson repo "${REPO[$app]}" '{repo: $repo, manifest: .}')"
  job_ends "$app: github-setup" ok
  JOB_OF[$app]="$JOB"
  github merge <<< "{\"repo\":\"$app\"}" > /dev/null || fail "$app: the pull request cannot be merged"
  collect_secrets
}

# The build machine of GitHub: takes the oldest waiting run of the app's owner and deploys over SSH with the secrets of
# that repository. e2e-github.sh does this with the real workflow. Argument: app. Results: DEPLOY_LOG, DEPLOY_CODE,
# DEPLOY_SECONDS, SHA.
build() {
  local app="$1" run="$WORK/run.json" dir="$WORK/build" file content id conclusion=success files=()
  local GITHUB="$GITHUB_ROOT/${OWNER[$1]}"
  rm -rf -- "$dir"
  mkdir "$dir"
  github next <<< '{}' > "$run"
  equals "repository of the build" "$(jq -r .repository "$run")" "${OWNER[$app]}/$app"
  equals "DEPLOY_HOST of $app" "$(jq -r .secrets.DEPLOY_HOST "$run")" "$SERVER_IP"
  while IFS=$'\t' read -r file content; do
    mkdir -p "$dir/$(dirname "$file")"
    base64 -d <<< "$content" > "$dir/$file"
  done < <(jq -r '.files[] | [.path, .content] | @tsv' "$run")
  jq -r .title "$run" > "$dir/.shiplite-commit"
  mapfile -t files < <(jq -r '.package[]' "$dir/deploy.json")
  tar --owner=0 --group=0 -czf "$WORK/build.tgz" -C "$dir" deploy.json "${files[@]}" .shiplite-commit
  (umask 077 && jq -r .secrets.DEPLOY_SSH_KEY "$run" > "$WORK/key")
  printf '%s %s\n' "$SERVER_IP" "$(jq -r .secrets.DEPLOY_HOST_KEY "$run")" > "$WORK/known_hosts"
  SHA="$(jq -r .sha "$run")"
  DEPLOY_CODE=0
  DEPLOY_SECONDS=$SECONDS
  DEPLOY_LOG="$(ssh -i "$WORK/key" -o IdentitiesOnly=yes -o BatchMode=yes -o StrictHostKeyChecking=yes -o ConnectTimeout=20 \
    -o UserKnownHostsFile="$WORK/known_hosts" -o HostKeyAlias="$SERVER_IP" deploy@127.0.0.1 "deploy $SHA ${OWNER[$app]}/$app" \
    < "$WORK/build.tgz" 2>&1)" || DEPLOY_CODE=$?
  DEPLOY_SECONDS=$((SECONDS - DEPLOY_SECONDS))
  if [[ "$DEPLOY_CODE" != "0" ]]; then conclusion=failure; fi
  id="$(jq -r .id "$run")"
  github step <<< "{\"id\":$id,\"name\":\"Deploy\",\"conclusion\":\"$conclusion\"}" > /dev/null
  github "done" <<< "{\"id\":$id,\"conclusion\":\"$conclusion\"}" > /dev/null
}

deployed() {
  local release
  build "$1"
  if [[ "$DEPLOY_CODE" != "0" ]]; then fail "$1: the deployment failed: $DEPLOY_LOG"; fi
  release="$(answer "$1" /health | jq -r .release)"
  if [[ "$release" != *"-${SHA:0:12}"* ]]; then fail "$1 answers release \"$release\", expected ${SHA:0:12}"; fi
}

# A push by the owner of the repository; `build` or `deployed` then runs it. Arguments: app, title, another deploy.json.
push() {
  local GITHUB="$GITHUB_ROOT/${OWNER[$1]}"
  jq -nc --arg repo "$1" --arg title "$2" --arg manifest "${3:-}" '{repo: $repo, title: $title, files: ({"notes.txt": $title}
    + if $manifest == "" then {} else {"deploy.json": $manifest} end)}' | github push > /dev/null
}

# The app itself, on its port. Arguments: app, path.
answer() {
  curl -fsS --max-time 20 "http://127.0.0.1:${PORT[$1]}$2" || fail "$1 does not answer $2"
}

# Status of the app through Caddy. Right after a first deployment Caddy still makes the certificate and ends the handshake
# (curl: 35). Only that is tried again.
through_caddy() {
  local code status try
  for try in {1..15}; do
    code=0
    status="$(curl -sS --max-time 20 --cacert "$CA" --resolve "$(domain "$1"):443:127.0.0.1" -o /dev/null -w '%{http_code}' "https://$(domain "$1")/health")" || code=$?
    if [[ "$code" != 35 ]]; then break; fi
    echo "    no certificate for $1 yet (try $try)" >&2
    sleep 2
  done
  printf '%s' "$status"
}

# What the page of an app says about the certificates of its domains. It may be waiting for Caddy, but nothing may have failed.
certificate_ready() {
  call GET "/api/apps/$1/certificates"
  if [[ "$CODE" != "200" || "$(body '[.domains[].state] | index("failed") != null')" == "true" ]]; then fail "certificate of $1: $CODE $(cat "$BODY")"; fi
  [[ "$(body '.domains | map("\(.domain) \(.state) \(.reason)") | join(", ")')" == "$(domain "$1") ready null" ]]
}

# Open Variabel and Perintah of an app for some minutes. This can wait for the next 2FA code. Argument: app.
unlock_app() {
  expect_with_code 200 POST /api/unlock "{\"app\":\"$1\"}"
  UNLOCKED[$1]=$(($(date +%s) + 480))
}

# A command on the page Perintah of an app, as the person at the panel. Result: JOB_LOG. Arguments: app, command.
run_command() {
  if (($(date +%s) >= ${UNLOCKED[$1]:-0})); then unlock_app "$1"; fi
  expect 200 POST "/api/apps/$1/exec" "$(E2E_COMMAND="$2" jq -nc '{command: env.E2E_COMMAND}')"
  job_ends "command in $1" ok
  read_job_log
}

# Neither of these names may be in the last answer, nor a variable of an app of somebody else. Arguments: what is checked, names.
silent_about() {
  local what="$1" name app
  shift
  for app in "${APPS[@]}"; do
    if [[ "${OWNER[$app]}" != "$PERSON" ]] && grep -qF -- "value-of-$app-" "$BODY"; then fail "$what gives $PERSON a variable of $app"; fi
  done
  for name in "$@"; do
    if grep -qwF -- "$name" "$BODY"; then fail "$what tells $PERSON about \"$name\": $(head -c 600 "$BODY")"; fi
  done
}

# Names that this person must never see: apps, domains, spaces and storage of the others.
foreign_names() {
  local app person
  for app in "${APPS[@]}"; do if [[ "${OWNER[$app]}" != "$1" ]]; then printf '%s\n' "$app"; fi; done
  for person in "${PEOPLE[@]}"; do
    if [[ "$person" != "$1" ]]; then printf '%s\n' "$person.example.test" "uji-cadangan-$person" "${SPACE_NAME[$person]}"; fi
  done
}

# Quota of one space, or null. Arguments: person, JSON. The person at the panel must be andi.
set_quota() {
  expect_with_code 200 PUT /api/spaces/limits "{\"limits\":{\"${SPACE[$1]}\":$2}}"
}

# Ask the given apps for /health all the time, until stop_polling. Arguments: apps.
start_polling() {
  : > "$WORK/poll.txt"
  (
    trap - ERR
    set +e
    while :; do
      for app in "$@"; do
        printf '%s %s\n' "$app" "$(curl -s -o /dev/null --max-time 10 -w '%{http_code} %{time_total}' "http://127.0.0.1:${PORT[$app]}/health")" >> "$WORK/poll.txt"
      done
      sleep 0.1
    done
  ) &
  POLL_PID=$!
}

# Every answer must have been 200, within 3 seconds. Argument: what was going on.
stop_polling() {
  local bad
  kill "$POLL_PID"
  wait "$POLL_PID" 2> /dev/null || true
  POLL_PID=""
  bad="$(awk '$2 != 200 || $3 > 3' "$WORK/poll.txt")"
  if [[ -n "$bad" ]]; then fail "the neighbours were disturbed by $1: $bad"; fi
  awk -v what="$1" '{ n++; if ($3 > max) max = $3 } END { if (n < 10) exit 1; printf "  %d answers during %s, slowest %.0f ms\n", n, what, max * 1000 }' "$WORK/poll.txt" \
    || fail "too few answers were measured during $1"
}

pids() {
  local app
  for app in "$@"; do printf '%s=%s ' "$app" "$(main_pid "app@$app")"; done
}

cpu_used() {
  sudo awk '$1 == "usage_usec" { print $2 }' "$CGROUP/shiplite-$1.slice/cpu.stat"
}

# A look at the bucket of a person, not through Shiplite's own settings. Arguments: person, JavaScript with `s3`, values
# for process.argv[1] and on.
at_storage() {
  (
    # shellcheck source=/dev/null
    . "$S3_ENVS/$1.env"
    export S3_ENDPOINT S3_BUCKET S3_REGION S3_ACCESS_KEY S3_SECRET_KEY
    NODE_EXTRA_CA_CERTS="$CA" node --input-type=module -e '
      const { createS3 } = await import("/usr/local/lib/shiplite/lib/s3.js");
      const { S3_ENDPOINT: endpoint, S3_BUCKET: bucket, S3_REGION: region, S3_ACCESS_KEY: accessKeyId, S3_SECRET_KEY: secretAccessKey } = process.env;
      const s3 = createS3({ endpoint, bucket, region, accessKeyId, secretAccessKey });
    '"$2" -- "${@:3}"
  )
}

# Objects in the bucket of a person, one key per line.
bucket() {
  at_storage "$1" 'for (const { key } of await s3.listObjects("")) console.log(key);'
}

# Copy an object in the bucket of citra. Arguments: from, to.
copy_object() {
  # shellcheck disable=SC2016 # JavaScript
  at_storage citra 'const [, from, to] = process.argv; await s3.putObject(to, await s3.getObject(from));' "$1" "$2"
}

# Apps with a backup in the bucket of this person, by folder.
backed_up() {
  local keys
  keys="$(bucket "$1")"
  sed -E 's|/[^/]*$||' <<< "$keys" | sort -u | paste -sd' '
}

# Key for the newest backup of an app, made in the browser of its owner. Arguments: app, whose key. Results: BACKUP, and
# FILE_KEY, which is empty when the key does not fit.
open_backup() {
  local header
  expect 200 GET "/api/backup/$1"
  BACKUP="$(body '.[0].key')"
  expect 200 GET "/api/backup/$1/header?key=$(jq -rn --arg k "$BACKUP" '$k | @uri')"
  header="$(body .header)"
  FILE_KEY="$(E2E_KEY="${PRIVATE_KEY[$2]}" E2E_HEADER="$header" jq -nc '{privateKey: env.E2E_KEY, header: env.E2E_HEADER}' \
    | node "$HERE/e2e/backup-key.mjs" file "${PUBLIC_KEY[$2]}" 2> /dev/null)" || FILE_KEY=""
  if [[ -n "$FILE_KEY" ]]; then add_secret "file key of a backup" "$FILE_KEY"; fi
}

file_request() {
  E2E_FILE_KEY="$FILE_KEY" jq -nc --arg k "$BACKUP" '{key: $k, fileKey: env.E2E_FILE_KEY}'
}

# --------------------------------------------------------------------------------------------------------------
sudo node "$HERE/e2e/secrets.mjs" watch "$PROCESSES" &
WATCH_PID=$!

step "1. One owner, then two more people"

for person in "${PEOPLE[@]}"; do
  # shellcheck source=/dev/null
  add_secret "S3 key of $person" "$(. "${S3_ENVS:?set S3_ENVS}/$person.env" && printf '%s' "$S3_SECRET_KEY")"
done
mkdir -p "$OUTSIDE"
node "$HERE/e2e/outside.mjs" serve "$OUTSIDE_PORT" "$OUTSIDE" > "$WORK/outside.txt" 2>&1 &
OUTSIDE_PID=$!
wait_until 20 "fake Cloudflare, Telegram and Discord" test -S "$OUTSIDE/control.sock"
GITHUB_PEOPLE=("${PEOPLE[@]}")
start_github
# These names lead to this machine for everything on it. Only root can do that; the package has no such setting.
echo '127.0.0.1 api.cloudflare.com api.telegram.org discord.com' | sudo tee -a /etc/hosts > /dev/null
# A deployment runs under sshd and sudo, which take their environment from here.
printf 'NODE_EXTRA_CA_CERTS=%s\n' "$CA" | sudo tee -a /etc/environment > /dev/null
printf '[Service]\nEnvironment=NODE_EXTRA_CA_CERTS=%s\n' "$CA" | sudo tee "$PANEL_DROP_IN" > /dev/null
sudo tee "$OUTSIDE_SITE" > /dev/null << SITE
https://api.cloudflare.com, https://api.telegram.org, https://discord.com {
	tls internal
	reverse_proxy 127.0.0.1:$OUTSIDE_PORT
}
SITE
echo local_certs | sudo tee "$CADDY_OPTIONS" > /dev/null
sudo systemctl daemon-reload
sudo systemctl reload caddy
sudo systemctl restart app@panel
wait_panel_ok /api/health || fail "the panel does not answer at http://localhost:4600"
equals "address of the server" "$(sudo jq -r .ip /etc/shiplite/panel.json)" "$SERVER_IP"

new_account andi "$(sudo shiplite panel-setup-code | setup_code)"
expect 200 GET /api/session
equals "the only account" "$(body '"\(.role) \(.spaces | length) \(.shared)"')" "manager 1 false"
for person in budi citra; do
  as andi
  expect_with_code 200 POST /api/spaces "$(jq -nc --arg name "${SPACE_NAME[$person]}" --arg member "$person" '{name: $name, member: $member}')"
  SPACE[$person]="$(body .id)"
  equals "quota of a new space" "$(body .limits)" "null"
  setup="$(body .member.setup.code)"
  new_account "$person" "$setup"
  expect 200 GET /api/session
  equals "account of $person" "$(body '"\(.role) \(.shared) \(.spaces | map(.id) | join(","))"')" "member true ${SPACE[$person]}"
done
for person in "${PEOPLE[@]}"; do
  sudo test -f "/etc/systemd/system/shiplite-${SPACE[$person]}.slice" || fail "the space of $person has no slice"
done
if sudo grep -lE '^Memory' /etc/systemd/system/shiplite-*.slice; then fail "a space has a RAM limit that nobody asked for"; fi
ok "andi manages the server; budi and citra are members of one space each, without quotas"

# --------------------------------------------------------------------------------------------------------------
step "2. Everybody connects their own accounts"

declare -A CF_TOKEN=()
for person in "${PEOPLE[@]}"; do
  CF_TOKEN[$person]="cf-$person-$(random_hex 16)"
  add_secret "Cloudflare token of $person" "${CF_TOKEN[$person]}"
done
# The main space has no channel of its own, so its messages go to the server's.
SERVER_BOT="1000000001:$(random_hex 20)"
BUDI_BOT="1000000002:$(random_hex 20)"
CITRA_HOOK="https://discord.com/api/webhooks/1000000003/$(random_hex 24)"
add_secret "server's Telegram" "${SERVER_BOT#*:}"
add_secret "saluran ruang" "${BUDI_BOT#*:}"
add_secret "saluran ruang" "${CITRA_HOOK##*/}"
person_outside() {
  outside person > /dev/null
}
E2E_BOT="$SERVER_BOT" jq -nc '{name: "server", bot: env.E2E_BOT, chat: "9000001"}' | person_outside
E2E_TOKEN="${CF_TOKEN[andi]}" jq -nc '{name: "andi", token: env.E2E_TOKEN, zones: ["andi.example.test"]}' | person_outside
E2E_TOKEN="${CF_TOKEN[budi]}" E2E_BOT="$BUDI_BOT" jq -nc '{name: "budi", token: env.E2E_TOKEN, zones: ["budi.example.test"], bot: env.E2E_BOT, chat: "9000002"}' | person_outside
E2E_TOKEN="${CF_TOKEN[citra]}" E2E_HOOK="$CITRA_HOOK" jq -nc '{name: "citra", token: env.E2E_TOKEN, zones: ["citra.example.test"], webhook: env.E2E_HOOK}' | person_outside

for app in "${APPS[@]}"; do
  as "${OWNER[$app]}"
  REPO[$app]="$(github repo <<< "{\"name\":\"$app\",\"folder\":\"$HERE/e2e/space-app\"}" | jq -r .id)"
done
# One kind after the other: a 2FA code works once per account, so three accounts wait less than one.
for person in "${PEOPLE[@]}"; do
  as "$person"
  GITHUB_JSON="/etc/shiplite/spaces/${SPACE[$person]}/github.json"
  if [[ "$person" == "andi" ]]; then GITHUB_JSON="/etc/shiplite/github.json"; fi
  connect_github
  for app in "${APPS[@]}"; do if [[ "${OWNER[$app]}" == "$person" ]]; then echo "$app"; fi; done \
    | jq -Rnc '{repos: [inputs]}' | github install > /dev/null
  expect 200 POST /api/connections/github/test
  equals "GitHub of $person" "$(body '"\(.ok) \(.problem)"')" "true null"
done
ok "three GitHub Apps, each with its own key"

for person in "${PEOPLE[@]}"; do
  as "$person"
  expect_with_code 200 POST /api/dns/setup "$(E2E_TOKEN="${CF_TOKEN[$person]}" jq -nc --arg ip "$SERVER_IP" '{token: env.E2E_TOKEN, originIp: $ip}')"
  expect 200 GET /api/dns
  equals "zones of $person" "$(body '.zoneNames | join(" ")')" "$person.example.test"
done
for person in "${PEOPLE[@]}"; do
  as "$person"
  keys="$(node "$HERE/e2e/backup-key.mjs" new)"
  PUBLIC_KEY[$person]="$(jq -r .publicKey <<< "$keys")"
  PRIVATE_KEY[$person]="$(jq -r .privateKey <<< "$keys")"
  add_secret "backup key of $person" "${PRIVATE_KEY[$person]#spb-priv-}"
  # shellcheck source=/dev/null
  storage="$(. "$S3_ENVS/$person.env"; E2E_S3_SECRET="$S3_SECRET_KEY" jq -nc --arg e "$S3_ENDPOINT" --arg b "$S3_BUCKET" --arg r "$S3_REGION" \
    --arg a "$S3_ACCESS_KEY" --arg p "${PUBLIC_KEY[$person]}" \
    '{publicKey: $p, storage: {endpoint: $e, bucket: $b, region: $r, accessKeyId: $a, secretAccessKey: env.E2E_S3_SECRET}}')"
  expect_with_code 200 PUT /api/backup/storage "$storage"
done
as budi
expect_with_code 200 PUT /api/notifications/space "$(E2E_BOT="$BUDI_BOT" jq -nc '{values: {TELEGRAM_BOT_TOKEN: env.E2E_BOT, TELEGRAM_CHAT_ID: "9000002"}}')"
expect 200 POST /api/notifications/space/test '{"channel":"telegram"}'
as citra
expect_with_code 200 PUT /api/notifications/space "$(E2E_HOOK="$CITRA_HOOK" jq -nc '{values: {DISCORD_WEBHOOK_URL: env.E2E_HOOK}}')"
expect 200 POST /api/notifications/space/test '{"channel":"discord"}'
told budi "ruang ${SPACE_NAME[budi]}" || fail "the test message of budi did not arrive"
told citra "ruang ${SPACE_NAME[citra]}" || fail "the test message of citra did not arrive"
# Last: the server's channels are variables of the panel, which restarts for them.
as andi
expect 200 GET /api/notifications
started_at="$(body .startedAt)"
expect_with_code 202 PUT /api/notifications "$(E2E_BOT="$SERVER_BOT" jq -nc '{values: {TELEGRAM_BOT_TOKEN: env.E2E_BOT, TELEGRAM_CHAT_ID: "9000001"}}')"
notifications_applied() {
  call GET /api/notifications
  [[ "$CODE" == "200" && "$(body .startedAt)" != "$started_at" && "$(body .lastSave.state)" == "applied" ]]
}
wait_until 90 "restart of the panel with its new channel" notifications_applied
for folder in /etc/shiplite "/etc/shiplite/spaces/${SPACE[budi]}" "/etc/shiplite/spaces/${SPACE[citra]}"; do
  equals "$folder" "$(sudo stat -c '%U:%G %a' "$folder")" "root:root 700"
  for file in github dns backup; do equals "$folder/$file.json" "$(sudo stat -c '%U:%G %a' "$folder/$file.json")" "root:root 600"; done
done
ok "Cloudflare, storage and notifications are connected per space"

# --------------------------------------------------------------------------------------------------------------
step "3. Everybody deploys from the panel"

for app in toko blog kedai; do as "${OWNER[$app]}"; connect_app "$app"; done
for app in toko blog kedai; do as "${OWNER[$app]}"; merge_app "$app"; done
as citra
connect_app warung
merge_app warung
# The runs of one person wait in the order of the merges.
for app in "${APPS[@]}"; do
  deployed "$app"
  # A new record is waited for at the name servers of its zone. This Cloudflare names none, so there is nothing to wait for.
  if ((DEPLOY_SECONDS >= 30)) || [[ "$DEPLOY_LOG" == *"server nama zona"* ]]; then fail "$app: the deployment took $DEPLOY_SECONDS s: $DEPLOY_LOG"; fi
  as "${OWNER[$app]}"
  wait_until 30 "certificate of $app" certificate_ready "$app"
  equals "DNS of $app" "$(records "$app")" "${OWNER[$app]}.example.test CNAME origin.${OWNER[$app]}.example.test"
  equals "$app through Caddy" "$(through_caddy "$app")" "200"
  slice="$(systemctl show -p ControlGroup --value "app@$app")"
  equals "slice of $app" "$slice" "/shiplite.slice/shiplite-${SPACE[${OWNER[$app]}]}.slice/app@$app.service"
done
credentials() {
  local person
  outside state <<< '{}' > "$WORK/outside.json"
  equals "requests outside with credentials of nobody" "$(jq -r '.strangers | join("; ")' "$WORK/outside.json")" ""
  for person in "$@"; do
    equals "zones changed with the token of $person" "$(jq -r --arg p "$person" '.people[$p].writes | join(" ")' "$WORK/outside.json")" "$person.example.test"
    equals "repositories opened with the App of $person" "$(GITHUB="$GITHUB_ROOT/$person" github state <<< '{}' | jq -r '.asked | join(" ")')" "$person"
    equals "requests GitHub would not accept from $person" "$(GITHUB="$GITHUB_ROOT/$person" github state <<< '{}' | jq -r '.faults | join("; ")')" ""
  done
}
credentials "${PEOPLE[@]}"
ok "four apps are live with a certificate; every App, token and key was used for its own space only"

# --------------------------------------------------------------------------------------------------------------
step "4. Every route of the panel against the apps of the others"

# From the installed panel, so that a new route is tried as well: "<scope> <method> <path>".
node -e '
  const { globSync, readFileSync } = require("node:fs");
  for (const file of globSync("/usr/local/lib/shiplite/panel/dist/http/*.js"))
    for (const [, scope, method, path] of readFileSync(file, "utf8").matchAll(/\broute\(\s*app,\s*"(\w+)",\s*"([A-Z]+)",\s*"([^"]+)"/g))
      console.log(scope, method, path);
' > "$WORK/routes.txt"
# The three routes that are made in a loop, and proof that the list is not empty for another reason.
for action in freeze unfreeze remove; do echo "manager POST /api/spaces/:id/$action" >> "$WORK/routes.txt"; done
for known in "app GET /api/apps/:name" "app POST /api/backup/:name/restore" "space GET /api/overview" "manager PUT /api/spaces/limits"; do
  grep -qxF "$known" "$WORK/routes.txt" || fail "the list of routes lacks \"$known\""
done

# Every space has databases on the list, one for each of its apps. No server is behind them: whoever may not see them must be
# told that they do not exist before anything is asked there. e2e-database.sh has real ones.
databases_file() { if [[ "$1" == "andi" ]]; then echo /etc/shiplite/databases.json; else echo "/etc/shiplite/spaces/${SPACE[$1]}/databases.json"; fi; }
for person in "${PEOPLE[@]}"; do
  for app in "${APPS[@]}"; do if [[ "${OWNER[$app]}" == "$person" ]]; then echo "${DATABASE_OF[$app]} $app"; fi; done \
    | jq -Rnc '{version: 1, databases: [inputs | split(" ") | {id: .[0], name: "data \(.[1])", origin: "connected",
        connection: {engine: "postgres", host: "192.0.2.9", port: 5432, database: .[1], user: .[1], password: "value-of-\(.[1])-database", tls: "off", ca: null, options: ""},
        backup: false, connectionLimit: null, createdAt: "2026-12-24T00:00:00.000Z", links: [], previous: [], pending: null}]}' \
    | sudo install -m 600 /dev/stdin "$(databases_file "$person")"
done

# One request as the person at the panel. Arguments: method, path, body.
try() {
  if [[ "$2" == */import/upload ]]; then
    CODE="$(panel_request "$2" -X "$1" -H "Origin: $PANEL_SCHEME://$PANEL_HOST" -H 'Content-Type: application/octet-stream' -b "$JAR" --data-binary @- <<< 'SELECT 1;')"
  else
    call "$1" "$2" "${3:-"{}"}"
  fi
}
tried=0
for person in "${PEOPLE[@]}"; do
  as "$person"
  mapfile -t secret_names < <(foreign_names "$person")
  # A manager may know names, and the state of apps, but nothing that is inside.
  if [[ "$person" == "andi" ]]; then secret_names=("${secret_names[@]/#/no-such-name-}"); fi
  # Pages and lists: they work, and nothing of the others is in them.
  unexpected=""
  while read -r scope method path; do
    if [[ "$method" != "GET" || "$path" == *:* ]]; then continue; fi
    expected=200
    if [[ "$scope" == "manager" && "$person" != "andi" ]]; then expected=403; fi
    if [[ "$path" == "/api/doors/check" ]]; then path+="?domain=panel.example.test"; fi
    # Refused, because this server has no PostgreSQL.
    if [[ "$path" == "/api/databases/name" ]]; then path+="?engine=postgres&name=contoh" expected=424; fi
    try GET "$path"
    tried=$((tried + 1))
    if [[ "$CODE" != "$expected" ]]; then unexpected+="GET $path: $CODE, not $expected ($(head -c 200 "$BODY")); "; fi
    silent_about "GET $path ($CODE)" "${secret_names[@]}"
  done < "$WORK/routes.txt"
  equals "pages and lists for $person" "$unexpected" ""
  expect 200 GET /api/databases
  equals "databases that $person sees" "$(body '.databases | map(.name) | sort | join(", ")')" \
    "$(for app in "${APPS[@]}"; do if [[ "${OWNER[$app]}" == "$person" ]]; then echo "data $app"; fi; done | sort | paste -sd, | sed 's/,/, /g')"
  for app in "${APPS[@]}"; do
    owner="${OWNER[$app]}"
    if [[ "$owner" == "$person" ]]; then continue; fi
    while read -r scope method path; do
      if [[ "$path" != *:* && ! ("$scope" == "manager" && "$person" != "andi") ]]; then continue; fi
      target="${path//:name/$app}"
      # Bodies that would be accepted for an own app, except that there is no 2FA code.
      json="$(jq -nc --arg app "$app" --arg to "${SPACE[$person]}" '{confirm: $app, purge: true, withEnv: true, to: $to, command: "id",
        repo: 1, values: {A: "1"}, mode: "manual", key: "apps/\($app)/2026-12-23T00-00-00Z.tar.gz.spb", fileKey: ("A" * 43)}')"
      expected=404
      case "$path" in
        /api/apps/:name/move | /api/apps/:name/move-plan)
          # A manager may move an app only out of a frozen space, and that is what they are told.
          if [[ "$person" == "andi" ]]; then expected=409; fi
          if [[ "$path" == *move-plan ]]; then target+="?to=${SPACE[$person]}"; fi ;;
        /api/apps/:name | /api/apps/:name/* | /api/backup/:name | /api/backup/:name/* | /api/metrics/apps/:name) target="${target//:key/APP_SECRET}" ;;
        /api/domains/:domain/*) target="${path/:domain/$(domain "$app")}" ;;
        /api/jobs/:id | /api/jobs/:id/stop) target="${path/:id/${JOB_OF[$app]}}" ;;
        /api/github/repos/:id) target="${path/:id/${REPO[$app]}}" expected=424 ;;
        /api/connections/:kind | /api/connections/:kind/test) continue ;; # names no app; the account is that of the space
        /api/databases/:id | /api/databases/:id/test | /api/databases/:id/links | /api/databases/:id/links/:app | /api/databases/:id/reveal | \
          /api/databases/:id/forget | /api/databases/:id/remove | /api/databases/:id/backups | /api/databases/:id/backups/header | \
          /api/databases/:id/backups/verify | /api/databases/:id/backups/restore | /api/databases/:id/previous | /api/databases/:id/password | \
          /api/databases/:id/import | /api/databases/:id/import/upload)
          target="${path/:id/${DATABASE_OF[$app]}}"
          target="${target/:app/$app}"
          backup="databases/${DATABASE_OF[$app]}/2026-12-23T00-00-00Z.tar.gz.spb"
          if [[ "$path" == */header ]]; then target+="?key=$backup"; fi
          json="$(jq -nc --arg app "$app" --arg key "$backup" '{app: $app, variables: [{name: "DATABASE_URL", part: "url"}], keepValues: true,
            backup: true, name: "data \($app)", withoutBackup: true, database: $app, key: $key, fileKey: ("A" * 43), upload: ("a" * 32)}')" ;;
        *)
          if [[ "$scope" != "manager" ]]; then fail "this test does not know what to put into $method $path"; fi
          if [[ "$person" == "andi" ]]; then continue; fi
          target="$(sed -E "s|:id|${SPACE[$owner]}|; s|:userId|1|; s|:domain|$(domain "$app")|" <<< "$path")"
          expected=403 ;;
      esac
      try "$method" "$target" "$json"
      tried=$((tried + 1))
      equals "$method $path of $app for $person ($(head -c 200 "$BODY"))" "$CODE" "$expected"
      silent_about "$method $path" "$app" "$(domain "$app")" "${SPACE_NAME[$owner]}"
    done < "$WORK/routes.txt"
    # Routes that take the app from the body.
    while IFS='|' read -r method path json; do
      try "$method" "$path" "$json"
      tried=$((tried + 1))
      equals "$method $path with $app for $person ($(head -c 200 "$BODY"))" "$CODE" "404"
      silent_about "$method $path" "$app" "$(domain "$app")" "${SPACE_NAME[$owner]}"
    done << BODIES
POST|/api/unlock|{"app":"$app","code":"000000"}
POST|/api/dns/sync|{"app":"$app"}
POST|/api/backup/now|{"app":"$app"}
PUT|/api/domains/modes|{"app":"$app","modes":[{"domain":"baru.$person.example.test","mode":"manual"}],"code":"000000"}
PUT|/api/domains/modes|{"modes":[{"domain":"$(domain "$app")","mode":"manual"}],"code":"000000"}
BODIES
    # Another space than one's own.
    as "$person" "${SPACE[$owner]}"
    for path in overview dns backup jobs audit alerts usage connections github; do
      try GET "/api/$path"
      tried=$((tried + 1))
      equals "GET /api/$path in the space of $owner for $person" "$CODE" "404"
    done
    as "$person"
  done
done
for person in "${PEOPLE[@]}"; do
  equals "databases of $person after all of this" "$(sudo jq -r '.databases | map("\(.id) \(.name) \(.backup) \(.links | length)") | sort | join(", ")' "$(databases_file "$person")")" \
    "$(for app in "${APPS[@]}"; do if [[ "${OWNER[$app]}" == "$person" ]]; then echo "${DATABASE_OF[$app]} data $app false 0"; fi; done | sort | paste -sd, | sed 's/,/, /g')"
  sudo rm -f -- "$(databases_file "$person")"
done
# The name, port and domains of somebody else's app are taken, and the answer does not say by whom.
as budi
expect 200 POST /api/manifest/check "$(manifest kedai | jq -c '.domains = ["menu.kedai.citra.example.test"] | {manifest: .}')"
if [[ "$(body '.problems | length')" == "0" ]]; then fail "budi may use the name, port and a subdomain of an app of citra"; fi
silent_about "POST /api/manifest/check" warung toko "${SPACE_NAME[citra]}" citra/kedai
expect_with_code 424 POST /api/apps '{"name":"kedai","port":4999,"key":false}'
silent_about "POST /api/apps" "${SPACE_NAME[citra]}" "$(domain kedai)" citra
# A suffix that many owners share is nobody's domain.
expect 200 POST /api/manifest/check "$(manifest blog | jq -c '.domains = ["co.id"] | {manifest: .}')"
if [[ "$(body '.problems | join("; ")')" != *"akhiran umum"* ]]; then fail "budi may use co.id: $(body .problems)"; fi
# What one space stores about a domain that nobody uses must not hinder the space that is going to serve it (step 5).
SHARED_DOMAIN="titip.citra.example.test"
expect_with_code 200 PUT /api/domains/modes "{\"app\":\"blog\",\"modes\":[{\"domain\":\"$SHARED_DOMAIN\",\"mode\":\"manual\"}]}"
for app in "${APPS[@]}"; do equals "$app after all of this" "$(through_caddy "$app")" "200"; done
ok "$tried requests: 404 for what belongs to others, 403 for what belongs to the manager, and no names"

# --------------------------------------------------------------------------------------------------------------
step "5. What an app sees of the others"

for app in blog kedai; do
  as "${OWNER[$app]}"
  others="$(printf '%s\n' "${APPS[@]}" | grep -vx "$app" | paste -sd,)"
  run_command "$app" "node look.js $others"
  equals "a command of $app sees" "$(jq -c '[.folders, .readable, .processes, .sockets]' <<< "$JOB_LOG")" "[[\"$app\"],[],[],[]]"
  equals "the service of $app sees" "$(answer "$app" "/look?apps=$others" | jq -c '[.folders, .readable, .processes]')" "[[\"$app\"],[],[]]"
done
# The same program finds these files when it runs outside: otherwise the empty lists prove nothing.
seen="$(sudo node "$HERE/e2e/space-app/look.js" toko | jq -r '"\(.readable | length > 5) \(.processes | length > 0) \(.sockets | join(","))"')"
if [[ "$seen" != "true "*"admin,agent" ]]; then fail "look.js does not find what root can see: $seen"; fi

# The same through other processes of its own user: a command from the panel, and the helpers of a backup.
as citra
watch_from_kedai() {
  curl -sS --fail-with-body --max-time 60 -o "$WORK/watch.json" "http://127.0.0.1:${PORT[kedai]}/watch?apps=toko,blog,warung&seconds=$1" &
  POLL_PID=$!
  sleep 1
}
# Without its own file in at least one view, the empty list of files proves nothing. Argument: what was going on.
watched() {
  wait "$POLL_PID" || fail "kedai could not watch: $(cat "$WORK/watch.json")"
  POLL_PID=""
  if (($(jq .during.own "$WORK/watch.json") < 1)); then fail "kedai did not even see its own file during $1: $(cat "$WORK/watch.json")"; fi
  equals "folders that kedai sees during $1" "$(jq -r '.during.folders | join(" ")' "$WORK/watch.json")" "kedai"
  equals "files of others that kedai reads through $1" "$(jq -r '.during.readable + .after.readable | unique | join(" ")' "$WORK/watch.json")" ""
}
unlock_app kedai # now, because a wait for the next code must not use up the time of the watcher
watch_from_kedai 14
run_command kedai "sleep 2"
watched "a command that has ended"
# When a command has ended, its view turns into that of the server (engine/README.md). Then only permissions protect the
# others, and this shows that they were really tried.
if (($(jq .after.own "$WORK/watch.json") < 1)); then fail "kedai did not see its own file after a command: $(cat "$WORK/watch.json")"; fi
watch_from_kedai 20
expect 200 POST /api/backup/now '{"app":"kedai"}'
job_ends "backup of kedai while it watches" ok
watched "the helpers of a backup"
# Their view has nothing else in it, also when they have ended.
equals "folders that kedai sees after a backup" "$(jq -r '.after.folders | join(" ")' "$WORK/watch.json")" "kedai"

# A backup path that leads into the folder of another app. The new version also serves the domain that budi made manual.
run_command kedai "ln -s /srv/apps/blog/current data/copy"
push kedai "Backup through a link" "$(manifest kedai | jq --arg domain "$SHARED_DOMAIN" '.domains += [$domain] | .backup += ["data/copy/deploy.json"]')"
deployed kedai
equals "DNS of the domain that budi made manual" "$(records kedai "$SHARED_DOMAIN")" "citra.example.test CNAME origin.citra.example.test"
backups="$(bucket citra)"
expect 200 POST /api/backup/now '{"app":"kedai"}'
job_ends "backup through a link" failed
read_job_log
if [[ "$JOB_LOG" != *"data/copy adalah symlink"* ]]; then fail "the backup through a link is refused for another reason: $JOB_LOG"; fi
equals "backups after the refusal" "$(bucket citra)" "$backups"
run_command kedai "rm data/copy"

# With the site of another app broken, the log of a deployment does not say whose it is.
site="/etc/caddy/sites/blog.caddy"
sudo cp "$site" "$WORK/blog.caddy"
echo 'broken {{{' | sudo tee -a "$site" > /dev/null
push kedai "While another site is broken" "$(manifest kedai)"
build kedai
sudo cp "$WORK/blog.caddy" "$site"
if [[ "$DEPLOY_CODE" == "0" || "$DEPLOY_LOG" != *"caddy validate gagal"* ]]; then fail "a broken site does not stop the deployment ($DEPLOY_CODE): $DEPLOY_LOG"; fi
if grep -qE "blog|budi" <<< "$DEPLOY_LOG"; then fail "the log of kedai names the site of budi: $DEPLOY_LOG"; fi
push kedai "Normal again"
deployed kedai
equals "DNS of the domain that kedai gave up" "$(records kedai "$SHARED_DOMAIN")" ""
ok "no code, variables, data or processes of other apps, and no socket of Shiplite; no way around it through a command, a backup or a log"

# --------------------------------------------------------------------------------------------------------------
step "6. CPU without quotas"

cpus="$(nproc)"
before="$(pids "${APPS[@]}")"
# Three times as many busy programs in one space as in the other. Sets share, the part of citra in percent.
measure_share() {
  local budi_cpu citra_cpu
  answer blog "/cpu?busy=$((cpus * 3))&seconds=14" > /dev/null
  answer kedai "/cpu?busy=$cpus&seconds=14" > /dev/null
  sleep 2
  budi_cpu="$(cpu_used "${SPACE[budi]}")" citra_cpu="$(cpu_used "${SPACE[citra]}")"
  sleep 8
  budi_cpu=$(($(cpu_used "${SPACE[budi]}") - budi_cpu)) citra_cpu=$(($(cpu_used "${SPACE[citra]}") - citra_cpu))
  share=$((100 * citra_cpu / (budi_cpu + citra_cpu)))
}
start_polling toko warung
measure_share
as andi
expect 200 GET /api/overview
stop_polling "a full CPU"
# Equal weights in the kernel are the promise. What is measured lies below 50% when the machine has other work or a CPU
# limit of its own (seen: 36% to 50%); without the weights it would be 25%, one part in four of the programs. Two busy
# programs outside the test server gave 18% once and 44% the next time, so a low share is measured again, twice at most.
# With a wrong weight (3 to 1) six measurements gave 11% to 28%, never enough.
for _ in 1 2; do
  if ((share >= 32)); then break; fi
  echo "  citra got $share% of the CPU, measured again"
  sleep 6 # until the busy programs have ended
  measure_share
done
for person in budi citra; do
  equals "CPU weight and limit of $person" "$(sudo cat "$CGROUP/shiplite-${SPACE[$person]}.slice/cpu.weight" "$CGROUP/shiplite-${SPACE[$person]}.slice/cpu.max" | xargs)" "100 max 100000"
done
if ((share < 32 || share > 62)); then fail "citra got $share% of the CPU against three times as many programs of budi, expected about 50%"; fi
equals "processes of the apps" "$(pids "${APPS[@]}")" "$before"
ok "$cpus CPU: citra got $share% against three times as many programs of budi"

# --------------------------------------------------------------------------------------------------------------
step "7. A space that uses up its RAM"

as andi
set_quota budi '{"memoryMb":250,"diskMb":150}'
equals "RAM limit of budi, without a restart" "$(sudo cat "$CGROUP/shiplite-${SPACE[budi]}.slice/memory.max") $(main_pid app@blog)" "$((250 * 1024 * 1024)) $(sed -E 's/.*blog=([0-9]+).*/\1/' <<< "$before")"
as budi
expect 200 GET /api/usage
equals "quota that budi sees" "$(body '"\(.limits.memoryMb) \(.limits.diskMb)"')" "250 150"
start_polling toko kedai warung
curl -s --max-time 60 -o /dev/null "http://127.0.0.1:${PORT[blog]}/memory?mb=500" || true
blog_restarted() {
  [[ "$(main_pid app@blog)" != "0" && "$(pids blog)" != "$(sed -E 's/.*(blog=[0-9]+ ).*/\1/' <<< "$before")" ]] \
    && curl -fsS --max-time 5 -o /dev/null "http://127.0.0.1:${PORT[blog]}/health"
}
wait_until 60 "restart of blog" blog_restarted
sleep 2
stop_polling "blog running out of RAM"
others_before="$(sed -E 's/blog=[0-9]+ //' <<< "$before")"
equals "processes of the other apps" "$(pids toko kedai warung)" "$others_before"
if (($(sudo awk '$1 == "oom_kill" { print $2 }' "$CGROUP/shiplite-${SPACE[budi]}.slice/memory.events") < 1)); then fail "blog was not stopped by the quota of its space"; fi
ok "the system stopped blog and started it again; nobody else noticed"

# --------------------------------------------------------------------------------------------------------------
step "8. Nightly backup of every space"

equals "timer" "$(systemctl is-active shiplite-backup.timer)" "active"
TIMER_STOPPED=1
sudo systemctl stop shiplite-backup.timer
folder() {
  if [[ "${OWNER[$1]}" == "andi" ]]; then echo "apps/$1"; else echo "spaces/${SPACE[${OWNER[$1]}]}/apps/$1"; fi
}
nightly() {
  local code=0
  sudo systemctl start shiplite-backup.service || code=$?
  printf '%s' "$code"
}
equals "nightly backup" "$(nightly)" "0"
equals "bucket of andi" "$(backed_up andi)" "apps/panel $(folder toko)"
equals "bucket of budi" "$(backed_up budi)" "$(folder blog)"
equals "bucket of citra" "$(backed_up citra)" "$(folder kedai) $(folder warung)"

for app in toko blog kedai; do
  owner="${OWNER[$app]}"
  as "$owner"
  open_backup "$app" "$owner"
  if [[ -z "$FILE_KEY" ]]; then fail "the key of $owner does not open the backup of $app"; fi
  expect 200 POST "/api/backup/$app/verify" "$(file_request)"
  job_ends "check of the backup of $app" ok
  for person in "${PEOPLE[@]}"; do
    if [[ "$person" == "$owner" ]]; then continue; fi
    open_backup "$app" "$person"
    if [[ -n "$FILE_KEY" ]]; then
      expect 200 POST "/api/backup/$app/verify" "$(file_request)"
      job_ends "check of the backup of $app with the key of $person" failed
    fi
  done
done

# One storage is down: the others are backed up, and the run says that something failed.
keys_before="$(bucket andi | wc -l) $(bucket budi | wc -l)"
sudo systemctl stop ci-s3-citra
equals "nightly backup with a storage that is down" "$(nightly)" "1"
sudo systemctl start ci-s3-citra
read -r andi_keys budi_keys <<< "$keys_before"
equals "new backups of the others" "$(bucket andi | wc -l) $(bucket budi | wc -l)" "$((andi_keys + 2)) $((budi_keys + 1))"
as citra
expect 200 GET /api/backup
equals "what citra sees" "$(body '"\(.lastRun.ok) \([.apps[] | "\(.name)=\(.last.ok)"] | sort | join(" "))"')" "false kedai=false warung=false"
as budi
expect 200 GET /api/backup
equals "what budi sees" "$(body '"\(.lastRun.ok) \([.apps[] | "\(.name)=\(.last.ok)"] | join(" "))"')" "true blog=true"
silent_about "GET /api/backup" kedai warung toko
# So that the next steps start from a good state. The alert has to be sent first.
wait_until 130 "message about the failed backup" told citra "Cadangan warung gagal"
ok "every bucket has the apps of its own space only, each opened by one key; a storage that is down stops nobody else"

# --------------------------------------------------------------------------------------------------------------
step "9. Disk quota"

as budi
open_backup blog budi
restore="$(file_request | jq -c '. + {withEnv: false, confirm: "blog"}')"
run_command blog 'sh -c "head -c 140M /dev/zero > data/large"'
push blog "Almost full"
deployed blog
wait_until 130 "message about the disk quota to budi" told budi "Jatah disk ruang ${SPACE_NAME[budi]} hampir habis"
told server "Jatah disk ruang ${SPACE_NAME[budi]} hampir habis" || fail "the manager was not told about the quota of budi"
if told citra "Jatah disk"; then fail "citra was told about the quota of budi"; fi

run_command blog 'sh -c "head -c 20M /dev/zero > data/large-too"'
pid="$(main_pid app@blog)"
push blog "Too much"
build blog
if [[ "$DEPLOY_CODE" == "0" || "$DEPLOY_LOG" != *"jatah disk habis"* ]]; then fail "a deployment over the disk quota was not refused ($DEPLOY_CODE): $DEPLOY_LOG"; fi
equals "blog after the refusal" "$(main_pid app@blog)" "$pid"
expect_with_code 424 POST /api/apps '{"name":"notes","port":4998,"key":false}'
if [[ "$(body .error)" != *"jatah disk habis"* ]]; then fail "a new app over the disk quota is refused for another reason: $(body .error)"; fi
expect_with_code 200 POST /api/backup/blog/restore "$restore"
job_ends "restore over the disk quota" failed
if [[ "$JOB_ERROR" != *"jatah disk habis"* ]]; then fail "the restore is refused for another reason: $JOB_ERROR"; fi
expect 200 POST /api/apps/blog/restart
push kedai "Not affected by the quota of budi"
deployed kedai

run_command blog "rm data/large data/large-too"
push blog "Room again"
deployed blog
expect_with_code 200 POST /api/backup/blog/restore "$restore"
job_ends "restore with room again" ok 180
wait_until 130 "message that the quota is fine again" told budi "Pulih: Jatah disk ruang ${SPACE_NAME[budi]}"
ok "warned at 90%; at 100% deployment, new app and restore are refused, restart is not; deleting files is enough"

# --------------------------------------------------------------------------------------------------------------
step "10. Who was told what"

told budi "blog berhenti mendadak" || fail "budi was not told that blog stopped"
for person in server budi citra; do messages "$person" > "$WORK/messages-$person.txt"; done
for app in "${APPS[@]}"; do
  receiver="${OWNER[$app]}"
  if [[ "$receiver" == "andi" ]]; then receiver=server; fi
  grep -qF "Sertifikat $(domain "$app")" "$WORK/messages-$receiver.txt" || fail "$receiver was not told about the certificate of $app"
  for person in server budi citra; do
    if [[ "$person" == "$receiver" ]]; then continue; fi
    # The daily summary of the manager may name apps, but never their domains, backups or crashes.
    if grep -qE "$(domain "$app")|$app (berhenti|tidak sehat)|(Cadangan|Deployment) $app" "$WORK/messages-$person.txt"; then fail "$person was told about $app: $(cat "$WORK/messages-$person.txt")"; fi
  done
done
for person in budi citra; do
  while read -r name; do
    if grep -qwF -- "$name" "$WORK/messages-$person.txt"; then fail "a message to $person names $name"; fi
  done < <(foreign_names "$person" | grep -vx Utama)
done
equals "requests outside with credentials of nobody" "$(outside state <<< '{}' | jq -r '.strangers | join("; ")')" ""
ok "server $(grep -c . "$WORK/messages-server.txt"), budi $(grep -c . "$WORK/messages-budi.txt") and citra $(grep -c . "$WORK/messages-citra.txt") lines, each about their own apps"

# --------------------------------------------------------------------------------------------------------------
step "11. Moving apps"

B="${SPACE[budi]}" C="${SPACE[citra]}"
as citra
expect 404 GET "/api/apps/kedai/move-plan?to=$B"
as andi
expect_with_code 200 POST "/api/spaces/$C/members" '{"username":"budi"}'
as budi
expect 400 GET /api/overview # with two spaces a request has to name one

# Neither the repository nor the DNS zone is open to the target.
move() {
  local app="$1" to="$2"
  expect 200 GET "/api/apps/$app/move-plan?to=$to"
  equals "plan for $app" "$(body '"\(.repo) \(.domains[0].mode) \(.backups) \(.diskOk)"')" "$3"
  pid="$(main_pid "app@$app")"
  expect_with_code 200 POST "/api/apps/$app/move" "{\"to\":\"$to\"}"
  job_ends "move of $app" ok 180
  equals "space of $app" "$(sudo jq -r .space "/srv/apps/$app/app.json")" "$to"
  equals "slice of $app" "$(systemctl show -p ControlGroup --value "app@$app")" "/shiplite.slice/shiplite-$to.slice/app@$app.service"
  if [[ "$(main_pid "app@$app")" == "$pid" ]]; then fail "$app was not restarted in its new space"; fi
}
repo_of() {
  sudo jq -r '.repo.fullName // .repo' "/srv/apps/$1/app.json"
}
data="$(sudo sha256sum /srv/apps/kedai/shared/data/secret.txt /srv/apps/kedai/shared/.env)"
# Access to the agent was given for the apps of the old space only.
sudo shiplite agent-access kedai
groups_of_kedai="$(id -nG app-kedai)"
if [[ " $groups_of_kedai " != *" platform-agent "* ]]; then fail "kedai did not get access to the agent: $groups_of_kedai"; fi
as budi "$C"
move kedai "$B" "unlinked manual kept-at-old true"
groups_of_kedai="$(id -nG app-kedai)"
if [[ " $groups_of_kedai " == *" platform-agent "* ]]; then fail "kedai still has access to the agent after the move"; fi
equals "data and variables of kedai" "$(sudo sha256sum /srv/apps/kedai/shared/data/secret.txt /srv/apps/kedai/shared/.env)" "$data"
as budi "$B"
equals "repository of kedai" "$(repo_of kedai)" "null"
expect 200 GET /api/apps/kedai/github
equals "pull request of kedai" "$(body .pull)" "null"
as citra
expect 404 GET /api/apps/kedai
# The key is in the repository of citra, so deploying still works.
push kedai "Deployed after the move"
deployed kedai
as budi "$B"
expect 200 POST /api/backup/now '{"app":"kedai"}'
job_ends "backup of kedai in its new space" ok
equals "bucket of budi" "$(backed_up budi)" "$(printf '%s\n' "spaces/$B/apps/blog" "spaces/$B/apps/kedai" | sort | paste -sd' ')"

# Both are open: the App of budi is installed on the repository, and the token sees the zone.
as budi
github install <<< '{"repos":["blog"],"shared":["citra/warung"]}' > /dev/null
outside share <<< '{"zone":"citra.example.test","from":"citra","to":"budi"}' > /dev/null
as budi "$C"
move warung "$B" "kept kept kept-at-old true"
as budi "$B"
equals "repository of warung" "$(repo_of warung)" "citra/warung"
expect 200 GET /api/apps/warung/github
equals "pull request of warung" "$(body .pull.state)" "merged"
push warung "Deployed with the token of budi"
deployed warung
equals "DNS of warung" "$(records warung)" "citra.example.test CNAME origin.citra.example.test"
# And back, by the same person, for the steps below. The domain that became manual stays manual.
as budi "$B"
move kedai "$C" "none kept kept-at-old true"
as budi "$B"
move warung "$C" "kept kept none true"
as citra
expect 200 GET /api/apps/warung
equals "requests outside with credentials of nobody" "$(outside state <<< '{}' | jq -r '.strangers | join("; ")')" ""
ok "the plan says what will change, data goes along, and deployments and backups go on in the new space"

# --------------------------------------------------------------------------------------------------------------
step "12. Freeze, restart of the server, unfreeze"

frozen_file="/var/lib/shiplite/spaces/$C/freeze.json"
units() {
  local app
  for app in "$@"; do printf '%s=%s ' "$app" "$(systemctl show -p ActiveState -p UnitFileState --value "app@$app" | paste -sd,)"; done
}
# Freezing does not wait for what somebody else is running there.
as citra
unlock_app warung # the moves closed Variabel and Perintah again
expect 200 POST /api/apps/warung/exec '{"command":"sleep 600"}'
command="$(body .job.id)"
as andi
expect_with_code 200 POST "/api/spaces/$C/freeze" '{}'
job_ends "freeze" ok 60
frozen_since=$SECONDS
equals "apps of the frozen space" "$(units kedai warung)" "kedai=inactive,disabled warung=inactive,disabled "
equals "sites of the frozen space" "$(through_caddy kedai) $(through_caddy warung) $(through_caddy blog)" "503 503 200"
as citra
JOB="$command"
wait_job 60
if [[ "$JOB_STATUS" != "failed" || "$JOB_ERROR" != *"dibekukan"* ]]; then fail "the running command ended \"$JOB_STATUS\" ($JOB_ERROR), it should be stopped by the freeze"; fi
expect 200 GET /api/apps/warung # reading still works
expect 200 GET /api/backup/warung
for request in "/api/apps/warung/restart" "/api/apps/warung/exec"; do
  expect 424 POST "$request" '{"command":"id"}'
  if [[ "$(body .error)" != *"dibekukan"* ]]; then fail "POST $request is refused for another reason: $(body .error)"; fi
done
push warung "While frozen"
build warung
if [[ "$DEPLOY_CODE" == "0" || "$DEPLOY_LOG" != *"sedang dibekukan"* ]]; then fail "a deployment to a frozen space was not refused ($DEPLOY_CODE): $DEPLOY_LOG"; fi
# As a boot does it: systemd reads its units again, and the target starts what is enabled.
sudo systemctl stop app@blog
sudo systemctl daemon-reexec
sudo systemctl start multi-user.target
wait_until 60 "blog after the restart" curl -fsS -o /dev/null --max-time 5 "http://127.0.0.1:${PORT[blog]}/health"
equals "after the restart" "$(units blog kedai warung)" "blog=active,enabled kedai=inactive,disabled warung=inactive,disabled "
before="$(bucket citra | grep -c .)"
equals "nightly backup with a frozen space" "$(nightly)" "0"
equals "new backups of the frozen space" "$(($(bucket citra | grep -c .) - before))" "2"
# An app that does not answer is reported after three rounds of one minute (RULES.appDownSamples), a frozen one never.
no_alert_about_the_freeze() {
  local app
  for app in kedai warung; do
    if told citra "$app tidak sehat"; then fail "citra got an alert because of the freeze"; fi
  done
}
while ((SECONDS - frozen_since < 250)); do sleep 1; done
no_alert_about_the_freeze
as andi
expect_with_code 200 POST "/api/spaces/$C/unfreeze" '{}'
job_ends "unfreeze" ok 180
equals "after unfreezing" "$(units kedai warung)" "kedai=active,enabled warung=active,enabled "
equals "sites after unfreezing" "$(through_caddy kedai) $(through_caddy warung)" "200 200"
if sudo test -e "$frozen_file"; then fail "$frozen_file is left"; fi
no_alert_about_the_freeze
ok "apps frozen for more than four minutes stay down after a restart, are backed up, cause no alert, and come back as they were"

# --------------------------------------------------------------------------------------------------------------
step "13. A member leaves, an app is moved out, the space is removed"

as andi
expect 200 GET "/api/spaces"
member() {
  jq -r --arg space "$C" --arg name "$1" '.spaces[] | select(.id == $space) | .members[] | select(.username == $name) | .id' "$WORK/spaces.json"
}
cp "$BODY" "$WORK/spaces.json"
expect_with_code 200 DELETE "/api/spaces/$C/members/$(member budi)" '{}'
as budi "$C"
expect 404 GET /api/overview
as budi
expect 404 GET /api/apps/warung
expect 200 GET /api/overview # with one space left it needs no name again
as andi
expect_with_code 200 DELETE "/api/spaces/$C/members/$(member citra)" '{"freeze":true}'
job_ends "freeze when the last member leaves" ok
as citra
expect 404 GET /api/overview
expect 404 GET "/api/jobs/${JOB_OF[warung]}"

as andi
expect 200 GET "/api/apps/kedai/move-plan?to=main"
expect_with_code 200 POST /api/apps/kedai/move '{"to":"main"}'
job_ends "move of kedai out of the frozen space" ok 180
equals "kedai in the main space" "$(units kedai)$(through_caddy kedai) $(systemctl show -p Slice --value app@kedai)" "kedai=active,enabled 200 shiplite-main.slice"
equals "data and variables of kedai" "$(sudo sha256sum /srv/apps/kedai/shared/data/secret.txt /srv/apps/kedai/shared/.env)" "$data"

# Nothing is deleted while the last backup cannot be made.
others_before="$(pids toko blog kedai)"
warung_data="$(sudo cat /srv/apps/warung/shared/data/secret.txt | sha256sum) $(sudo cat /srv/apps/warung/shared/.env | sha256sum)"
repo_secrets() {
  GITHUB="$GITHUB_ROOT/citra" github state <<< '{}' | jq -r --arg name "citra/$1" '.repos[] | select(.name == $name) | .secrets | sort | join(" ")'
}
equals "secrets in the repository of warung" "$(repo_secrets warung)" "$(repo_secrets kedai)"
if [[ "$(repo_secrets warung)" != *DEPLOY_SSH_KEY* ]]; then fail "no secrets are found in the repository of warung"; fi
call POST "/api/spaces/$C/remove" '{"confirm":"Dapur"}'
equals "removal without the right name" "$CODE" "400"
# A file that `backup` in deploy.json does not name would be lost.
sudo install -o app-warung -g app-warung -m 640 /dev/null /srv/apps/warung/shared/data/not-backed-up.txt
expect_with_code 200 POST "/api/spaces/$C/remove" "{\"confirm\":\"${SPACE_NAME[citra]}\"}"
job_ends "removal while a file is in no backup" failed 300
if [[ "$JOB_ERROR" != *"warung"*"Tidak ada yang dihapus"* ]]; then fail "the removal is refused for another reason: $JOB_ERROR"; fi
sudo rm /srv/apps/warung/shared/data/not-backed-up.txt
sudo systemctl stop ci-s3-citra
expect_with_code 200 POST "/api/spaces/$C/remove" "{\"confirm\":\"${SPACE_NAME[citra]}\"}"
job_ends "removal while the storage does not answer" failed 300
if [[ "$JOB_ERROR" != *"adangan terakhir"*"warung"* || "$JOB_ERROR" != *"Tidak ada yang dihapus"* ]]; then fail "the removal is refused for another reason: $JOB_ERROR"; fi
equals "data of warung after the refusal" "$(sudo cat /srv/apps/warung/shared/data/secret.txt | sha256sum) $(sudo cat /srv/apps/warung/shared/.env | sha256sum)" "$warung_data"
equals "DNS of warung after the refusal" "$(records warung)" "citra.example.test CNAME origin.citra.example.test"
if [[ -z "$(repo_secrets warung)" ]]; then fail "the refused removal took the secrets out of the repository"; fi

sudo systemctl start ci-s3-citra
storage_answers() {
  curl -s --cacert "$CA" --max-time 5 --resolve s3-citra.example.test:9443:127.0.0.1 -o /dev/null -f https://s3-citra.example.test:9443/minio/health/ready
}
wait_until 30 "storage of citra" storage_answers
bucket citra | sort > "$WORK/keys-before.txt"
expect_with_code 200 POST "/api/spaces/$C/remove" "{\"confirm\":\"${SPACE_NAME[citra]}\"}"
job_ends "removal" ok 300
last="$(bucket citra | sort | comm -13 "$WORK/keys-before.txt" -)"
if [[ "$(wc -l <<< "$last")" != "1" || "$last" != "spaces/$C/apps/warung/"* ]]; then fail "the last backup is not one new file of warung: $last"; fi
if [[ -e /srv/apps/warung ]] || id app-warung > /dev/null 2>&1; then fail "warung is not deleted"; fi
left="$(sudo find /etc/shiplite/spaces /var/lib/shiplite/spaces /etc/systemd/system /etc/caddy/sites -name "*$C*" -o -name '*warung*')"
equals "files of the removed space" "$left" ""
equals "space in the list" "$(sudo jq -r --arg id "$C" '"\(.spaces | map(.id) | index($id)) \(.usedIds | index($id) != null)"' /etc/shiplite/spaces.json)" "null true"
equals "secrets left in the repository of warung" "$(repo_secrets warung)" ""
# As when a single app is removed: Shiplite's own record goes, the origin stays, and kedai was made manual by its move.
equals "DNS of warung" "$(records warung)" ""
equals "DNS of kedai" "$(records kedai)" "citra.example.test CNAME origin.citra.example.test"
equals "processes of the other apps" "$(pids toko blog kedai)" "$others_before"
equals "requests GitHub would not accept" "$(GITHUB="$GITHUB_ROOT/citra" github state <<< '{}' | jq -r '.faults | join("; ")')" ""

# The last backup is worth something: with its key it brings warung back in a new space. The panel looks in the folder of
# that new space, so the file is copied there first, as its owner would do at the storage.
expect_with_code 200 POST /api/spaces '{"name":"Dapur Baru","member":"citra"}'
N="$(body .id)"
if [[ "$N" == "$C" ]]; then fail "the id of the removed space is used again"; fi
as citra
expect_with_code 200 PUT /api/backup/storage "$storage"
connect_plain_app() {
  expect_with_code 200 POST /api/apps "{\"name\":\"$1\",\"port\":${PORT[$1]},\"key\":false}"
  UNLOCKED[$1]=$(($(date +%s) + 480))
  expect 200 PUT "/api/apps/$1/env" '{"values":{"APP_SECRET":"temporary"}}'
  mkdir -p "$WORK/plain"
  cp "$HERE/e2e/space-app/server.js" "$HERE/e2e/space-app/look.js" "$HERE/e2e/space-app/watch.js" "$WORK/plain/"
  manifest "$1" > "$WORK/plain/deploy.json"
  tar --owner=0 --group=0 -czf "$WORK/plain.tgz" -C "$WORK/plain" deploy.json server.js look.js watch.js
  # shellcheck disable=SC2024 # the package belongs to this user
  sudo shiplite-deploy "$1" 5555555 < "$WORK/plain.tgz"
}
connect_plain_app warung
expect 200 GET /api/jobs
equals "jobs that the new owner of the name sees" "$(body '[.[] | select(.app == "warung" or .target == "warung") | .type] | join(" ")')" ""
copy_object "$last" "spaces/$N/apps/warung/${last##*/}"
open_backup warung citra
if [[ -z "$FILE_KEY" ]]; then fail "the key of citra does not open the last backup"; fi
expect_with_code 200 POST /api/backup/warung/restore "$(file_request | jq -c '. + {withEnv: true, confirm: "warung"}')"
job_ends "restore of the last backup" ok 180
equals "restored data and variables" "$(sudo cat /srv/apps/warung/shared/data/secret.txt | sha256sum) $(sudo cat /srv/apps/warung/shared/.env | sha256sum)" "$warung_data"
equals "warung after the restore" "$(units warung)" "warung=active,enabled "
ok "a last backup comes first and can be restored; only the app, secrets and DNS records of that space are gone"

# --------------------------------------------------------------------------------------------------------------
step "14. No secret in logs, nothing left over, RAM when idle"

# These markers are meant to be found: they prove that the search looks in every place.
marker="penanda-$(random_hex 8)"
for place in journald proses log audit; do add_secret "penanda-$place" "$marker"; done
as budi
run_command blog "sh -c \"echo $marker; sleep 2\""
collect_secrets
sudo pkill -TERM -f 'secrets\.mjs watch' || true
WATCH_PID=""
wait_until 10 "list of process arguments" sudo test -s "$PROCESSES"
sudo node --disable-warning=ExperimentalWarning "$HERE/e2e/secrets.mjs" scan "$SECRETS" "$STARTED" "$PROCESSES" "$WORK" \
  || fail "secrets were left in the places named above"
equals "keys in /run/shiplite/jobs" "$(sudo find /run/shiplite/jobs -type f)" ""
equals "work folders of backups" "$(sudo find /var/tmp/shiplite-backup -mindepth 1)" ""
for app in "${APPS[@]}"; do
  if [[ -e "/srv/apps/$app" ]]; then equals "$app at the end" "$(systemctl is-active "app@$app")" "active"; fi
done

# As smoke-test.sh measures it: private and shared memory, without the pages of program files.
total=0 parts=""
for unit in caddy app@panel shiplite-tunnel; do
  pid="$(main_pid "$unit")"
  if [[ "$pid" == "0" ]]; then continue; fi
  while (($(ps -o etimes= -p "$pid") < 60)); do sleep 5; done
  kb="$(sudo awk '$1 == "Pss_Anon:" || $1 == "Pss_Shmem:" { used += $2 } END { print used }' "/proc/$pid/smaps_rollup")"
  total=$((total + kb))
  parts+="${parts:+, }$unit $((kb / 1024))"
done
if ((total >= RAM_LIMIT_MB * 1024)); then fail "RAM when idle is $((total / 1024)) MB ($parts), the limit is $RAM_LIMIT_MB MB"; fi
line="RAM when idle, with three spaces: $((total / 1024)) MB ($parts)"
if [[ -n "${GITHUB_STEP_SUMMARY:-}" ]]; then echo "$line" >> "$GITHUB_STEP_SUMMARY"; fi
ok "journald, job records, logs, audit, /tmp and process arguments are clean. $line"

printf '\n✓ e2e spaces passed\n'

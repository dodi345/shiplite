# shellcheck shell=bash
# The fake GitHub (e2e/github.mjs) for e2e-github.sh, e2e-upgrade.sh and e2e-spaces.sh: start it, point the engine at it,
# and connect the panel. Source it after e2e-lib.sh and after setting GITHUB to the folder of its control socket.

GITHUB_API_PORT=4810
AGENT_DROP_IN="/etc/systemd/system/shiplite-admin@.service.d/90-ci-github.conf"
GITHUB_PID=""
GITHUB_PEOPLE=()                    # set before start_github: people who each get an account; none = one account
GITHUB_JSON="/etc/shiplite/github.json" # where the engine keeps the connection that is being made

# One action at the fake GitHub: JSON on stdin, JSON answer on stdout.
github() {
  node "$HERE/e2e/github.mjs" "$1" "$GITHUB"
}

# Secrets the fake GitHub has handed out so far, for redact and for the search at the end.
collect_secrets() {
  local lines="" person answer
  # Without an answer the list stays as it is.
  for person in "${GITHUB_PEOPLE[@]:-}"; do
    answer="$(GITHUB="${person:+$GITHUB_ROOT/}${person:-$GITHUB}" github secrets <<< '{}')" || return 1
    lines+="$(jq -r '.lines[] | "github " + .' <<< "$answer")"$'\n'
  done
  { grep -v '^github ' "$SECRETS" || true; printf '%s' "$lines"; } > "$WORK/secrets.new"
  mv "$WORK/secrets.new" "$SECRETS"
}

# Wait until COMMAND succeeds. Arguments: seconds, what is waited for, command.
wait_until() {
  local end=$((SECONDS + $1)) what="$2"
  shift 2
  while ! "$@"; do
    if ((SECONDS >= end)); then fail "$what: not within the time limit"; fi
    sleep 1
  done
}

# The tokens in the state of the fake GitHub (stdin) that open more than they may, one line of JSON each. A token is for one
# repository. Only listing the repositories, and looking at the last builds (READ_BUILDS in engine/lib/build-watch.js), may
# be for several, with exactly these permissions, and only for repositories of one space. Arguments: those repositories.
tokens_too_wide() {
  jq -c --args '.tokens[] | select(.repositoryIds == null or (.repositoryIds | length) != 1)
    | select((.permissions | IN({metadata: "read"}, {actions: "read", contents: "read", metadata: "read"}) | not) or .repos - $ARGS.positional != [])' "$@"
}

# The address of the API is changed for the agent's unit, which only root can do. The package has no such setting.
# With GITHUB_PEOPLE, GITHUB has to be $GITHUB_ROOT/<person> of the one who acts.
start_github() {
  local folder folders=("$GITHUB")
  GITHUB_ROOT="$GITHUB"
  if ((${#GITHUB_PEOPLE[@]} > 0)); then folders=("${GITHUB_PEOPLE[@]/#/$GITHUB/}"); fi
  mkdir -p "$GITHUB_ROOT"
  node "$HERE/e2e/github.mjs" serve "$GITHUB_API_PORT" "$GITHUB_ROOT" "${GITHUB_PEOPLE[@]}" > "$WORK/github.txt" 2>&1 &
  GITHUB_PID=$!
  for folder in "${folders[@]}"; do wait_until 20 "fake GitHub" test -S "$folder/control.sock"; done
  sudo mkdir -p "$(dirname "$AGENT_DROP_IN")"
  printf '[Service]\nEnvironment=SHIPLITE_GITHUB_API=http://127.0.0.1:%s\n' "$GITHUB_API_PORT" | sudo tee "$AGENT_DROP_IN" > /dev/null
  sudo systemctl daemon-reload
}

stop_github() {
  if [[ -n "$GITHUB_PID" ]]; then kill "$GITHUB_PID" 2> /dev/null || true; fi
  if sudo test -e "$AGENT_DROP_IN"; then
    sudo rm -f "$AGENT_DROP_IN"
    sudo systemctl daemon-reload
  fi
}

# From "Hubungkan" to an App that is not installed yet, as the browser does it. Argument: extra JSON fields for the first
# request. The panel must be open through http://localhost:4600.
connect_github() {
  local page status form answer location finish
  expect_with_code 200 POST /api/github/start "$(jq -c '. + {owner: null}' <<< "${1:-"{}"}")"
  page="$(body .page)"
  status="$(panel_request "$page" -b "$JAR" -D "$WORK/headers.txt")"
  equals "form page" "$status" "200"
  if ! grep -qi "^content-security-policy:.*form-action https://github.com;" "$WORK/headers.txt"; then fail "the form page does not allow https://github.com only"; fi
  form="$(node -e '
    const html = require("node:fs").readFileSync(0, "utf8");
    const plain = (text) => text.replace(/&(lt|gt|quot|#39|amp);/g, (_, name) => ({ lt: "<", gt: ">", quot: "\"", "#39": "\u0027", amp: "&" })[name]);
    const [, action] = /<form method="post" action="([^"]*)"/.exec(html);
    const [, manifest] = /name="manifest" value="([^"]*)"/.exec(html);
    console.log(JSON.stringify({ action: plain(action), manifest: plain(manifest) }));
  ' < "$BODY")"
  answer="$(github create-app <<< "$form")" || fail "GitHub refuses the form"
  collect_secrets
  equals "permissions of the App" "$(jq -r '.permissions | to_entries | map("\(.key)=\(.value)") | sort | join(" ")' <<< "$answer")" \
    "actions=read contents=write metadata=read pull_requests=write secrets=write workflows=write"
  equals "second use of the form page" "$(panel_request "$page" -b "$JAR")" "410"

  # GitHub sends the browser back; that request has no session cookie. The address holds secrets, so it goes in by stdin.
  location="$(jq -r .location <<< "$answer")"
  if [[ "$location" != "http://localhost:4600/github/callback?"* ]]; then fail "GitHub returns the browser to another address"; fi
  equals "callback page without a session" "$(curl -sS --max-time 15 -o /dev/null -w '%{http_code}' -K - <<< "url = \"$location\"")" "200"
  finish="$(jq -c '{code, state}' <<< "$answer")"
  expect 403 POST /api/github/finish "$(jq -c '.state |= (explode | reverse | implode)' <<< "$finish")"
  expect 200 POST /api/github/finish "$finish"
  equals "state before the installation" "$(body .state)" "not-installed"
  expect 403 POST /api/github/finish "$finish"
  equals "github.json" "$(sudo stat -c '%U:%G %a' "$GITHUB_JSON")" "root:root 600"
}

# GitHub returns the browser to an address with code and state. While the panel is down Caddy answers 502 and logs the
# request; the two values must not be in that line. Argument: the address of the panel's IP entry.
callback_while_panel_is_down() {
  local code state since status line
  code="$(random_hex 20)"
  state="$(random_hex 32)"
  add_secret "code while the panel is down" "$code"
  add_secret "state while the panel is down" "$state"
  since="@$(date +%s)"
  sudo systemctl stop app@panel
  status="$(curl -ksS --max-time 15 --connect-to ::127.0.0.1:443 -o /dev/null -w '%{http_code}' -K - \
    <<< "url = \"https://$1/github/callback?code=$code&state=$state\"")"
  sudo systemctl start app@panel
  equals "answer while the panel is down" "$status" "502"
  sleep 1
  line="$(sudo journalctl -u caddy --since="$since" --no-pager -o cat | grep -F /github/callback || true)"
  if [[ -z "$line" ]]; then fail "Caddy did not log the failed request, so this check proves nothing"; fi
  if [[ "$line" == *"$code"* || "$line" == *"$state"* ]]; then fail "Caddy logs the code or the state of the callback"; fi
  wait_panel_ok /api/health || fail "the panel does not come back"
}

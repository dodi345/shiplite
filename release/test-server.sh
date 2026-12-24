#!/usr/bin/env bash
# A new Ubuntu 24.04 server on this machine, for the jobs in .github/workflows/ that install Shiplite: a container with its
# own systemd, network, processes and disk (test-server/Dockerfile). GitHub's machines are no new servers. They carry many
# programs, and on some of them one of GitHub's own holds port 443 (https://github.com/actions/runner-images/issues/15496).
#
#   test-server.sh start [<folder>...]   build and start it; it sees the current folder, $RUNNER_TEMP, and these folders
#                                        read-only, all under the same path as outside
#   test-server.sh run <script>          run a step there, as user "runner" (sudo without a password), in the current
#                                        folder and with the variables of the step. In a workflow:
#                                        shell: bash release/test-server.sh run {0}
#   test-server.sh build-machine <image> <folder>
#                                        run release/e2e/runner here, outside, for the control socket in <folder>, until
#                                        SIGTERM. Its containers use the network and the process list of the server, so
#                                        they reach it like GitHub does, and the tests see the arguments of their programs
#   test-server.sh stop                  remove it with everything in it
#
# There is no docker in the server and no access to the docker outside. It is no protection against the server either: it
# is privileged, because systemd, ufw and limits for RAM need that. Only for tests, with code of this repository.
#
# TEST_SERVER_NAME      name of the container (default: shiplite-test-server)
# TEST_SERVER_OPTIONS   more options for `docker run`, separated by spaces, such as --memory=3g
set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
NAME="${TEST_SERVER_NAME:-shiplite-test-server}"
START_SECONDS=90

# Variables that describe the machine and the login outside. Everything else goes into the server, so that a step finds
# what the workflow, the job, the step and $GITHUB_ENV set.
OUTSIDE='^(PATH|HOME|USER|LOGNAME|SHELL|PWD|OLDPWD|SHLVL|_|HOSTNAME|TMPDIR|TERM|DEBIAN_FRONTEND|INVOCATION_ID|JOURNAL_STREAM|SYSTEMD_EXEC_PID|MEMORY_PRESSURE_.*|XDG_.*|SSH_.*|SUDO_.*|DBUS_.*|DOCKER_.*|TEST_SERVER_.*)$'

die() {
  printf '::error::test server: %s\n' "$*" >&2
  exit 1
}

start() {
  local folder state="" end mounts=() options=()
  : "${RUNNER_TEMP:?set RUNNER_TEMP}"
  read -r -a options <<< "${TEST_SERVER_OPTIONS:-}"
  for folder in "$PWD" "$RUNNER_TEMP" "$@"; do
    if [[ "$folder" != /* || ! -d "$folder" ]]; then die "not a folder with a full path: $folder"; fi
    # A server empties /tmp when it starts, and that would reach through the mount.
    if [[ "$folder/" =~ ^/(tmp|run|var/tmp)/ ]]; then die "$folder is in a folder that a server empties by itself"; fi
  done
  mounts=(--volume "$PWD:$PWD" --volume "$RUNNER_TEMP:$RUNNER_TEMP")
  for folder in "$@"; do mounts+=(--volume "$folder:$folder:ro"); done

  docker build -q --tag "$NAME" --build-arg "OWNER_ID=$(id -u)" "$HERE/test-server" > /dev/null
  # Docker lets everybody in a container use ports below 1024, switches IPv6 off, and gives little shared memory. A server
  # does none of that.
  docker run --detach --name "$NAME" --hostname server --privileged --cgroupns=private --tmpfs /run --tmpfs /run/lock \
    --sysctl net.ipv4.ip_unprivileged_port_start=1024 --sysctl net.ipv6.conf.all.disable_ipv6=0 --shm-size=1g \
    "${mounts[@]}" "${options[@]}" "$NAME" > /dev/null

  end=$((SECONDS + START_SECONDS))
  while ((SECONDS < end)); do
    state="$(docker exec "$NAME" systemctl is-system-running 2> /dev/null || true)"
    if [[ "$state" == "running" || "$state" == "degraded" ]]; then break; fi
    sleep 1
  done
  case "$state" in
    running) ;;
    degraded) printf '::warning::test server: units that failed: %s\n' "$(docker exec "$NAME" systemctl list-units --failed --plain --no-legend | awk '{ print $1 }' | paste -sd' ')" ;;
    *) docker logs "$NAME" >&2 || true; die "it did not start within $START_SECONDS seconds: ${state:-no answer}" ;;
  esac

  # Host keys, and a key for the owner: somebody without a password or a key could be locked out, and the installer refuses.
  # The daily work of apt starts at a random time; it stays enabled, but it must not hold the lock of apt in some runs.
  docker exec "$NAME" bash -euc '
    ssh-keygen -A > /dev/null
    systemctl restart ssh.socket
    systemctl stop apt-daily.timer apt-daily-upgrade.timer
    install -d -m 700 -o runner -g runner /home/runner/.ssh
    ssh-keygen -q -t ed25519 -N "" -C owner -f /run/owner-key
    install -m 600 -o runner -g runner /run/owner-key.pub /home/runner/.ssh/authorized_keys
    rm /run/owner-key /run/owner-key.pub
  '
  printf '✓ new server: %s, systemd %s, ports in use: %s\n' \
    "$(docker exec "$NAME" sh -c '. /etc/os-release; echo "$PRETTY_NAME"')" "$state" \
    "$(docker exec "$NAME" ss -Hltn | awk '{ n = split($4, part, ":"); print part[n] }' | sort -un | paste -sd' ')"
}

run() {
  local script="$1" name variables=()
  # Only the names: docker reads the values from the environment, so they are in no argument list.
  while IFS= read -r name; do
    if [[ ! "$name" =~ $OUTSIDE ]]; then variables+=(--env "$name"); fi
  done < <(compgen -e)
  # The options of bash are those of GitHub for "shell: bash".
  exec docker exec --user runner --env USER=runner --env LOGNAME=runner "${variables[@]}" --workdir "$PWD" "$NAME" \
    bash --noprofile --norc -eo pipefail "$script"
}

case "${1:-}" in
  start) start "${@:2}" ;;
  run) run "${2:?fill in the script}" ;;
  build-machine) exec node "$HERE/e2e/runner/runner.mjs" "${3:?fill in the folder}" "${2:?fill in the image}" "container:$NAME" ;;
  stop) docker rm --force --volumes "$NAME" > /dev/null ;;
  *) die "usage: start [<folder>...] | run <script> | build-machine <image> <folder> | stop" ;;
esac

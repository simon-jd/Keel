#!/usr/bin/env bash
# A separate rootless Docker daemon with runsc registered, for the gVisor trial.
# Everything it writes is under one directory. It shares nothing with the runner's
# daemon (scripts/rootless-docker.sh) or the system daemon, and needs no root.
set -euo pipefail

ROOT="${HOLDFAST_GVISOR_SPIKE:-$HOME/Desktop/holdfast-data/gvisor-spike}"
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
RUN="$ROOT/run"
HOST="unix://$RUN/docker.sock"
CONFIG="$RUN/daemon.json"
PIDFILE="$RUN/rootlesskit.pid"
LOG="$ROOT/dockerd.txt"
IMAGE="python@sha256:229a2c5bfa27522db7815ea81f9bed70af17ccb9de9fc7ad142b1877b5830d36"
export XDG_RUNTIME_DIR="/run/user/$(id -u)"

# The recorded pid counts only while it is still this daemon's rootlesskit.
daemon_pid() {
  local pid
  pid=$(cat "$PIDFILE" 2>/dev/null) || return 1
  tr '\0' ' ' < "/proc/$pid/cmdline" 2>/dev/null | grep -qF -- "--state-dir=$RUN/rootlesskit" || return 1
  echo "$pid"
}

answers() { timeout 8 docker --host "$HOST" info >/dev/null 2>&1; }

start() {
  if daemon_pid >/dev/null; then echo "already running: $HOST"; return 0; fi
  [ -x "$HERE/../../.tools/runsc/runsc" ] || { echo "run scripts/gvisor/fetch-runsc.sh first" >&2; return 1; }
  mkdir -p "$RUN" "$ROOT/docker-data"
  chmod 700 "$ROOT" "$RUN"
  rm -rf "$RUN/rootlesskit"
  cat > "$CONFIG" <<JSON
{
  "data-root": "$ROOT/docker-data",
  "exec-root": "$RUN/exec",
  "pidfile": "$RUN/dockerd.pid",
  "hosts": ["$HOST"],
  "exec-opts": ["native.cgroupdriver=systemd"],
  "bridge": "none",
  "iptables": false,
  "ip6tables": false,
  "ip-forward": false,
  "userland-proxy": false,
  "log-driver": "local",
  "log-opts": {"max-size": "1m", "max-file": "2"},
  "runtimes": {"runsc": {"path": "$HERE/runsc-scope"}}
}
JSON
  # As in scripts/rootless-docker.sh: containers use --network none, so the daemon
  # may share the host network, and it must not try to load AppArmor profiles.
  printf 'N\n' > "$RUN/apparmor-enabled"
  setsid -f /bin/bash -c 'echo $$ > "$1"; shift; exec "$@"' launcher "$PIDFILE" \
    /usr/bin/rootlesskit --net=host --copy-up=/etc --copy-up=/run --propagation=rslave \
    "--state-dir=$RUN/rootlesskit" \
    /bin/bash -c 'rm -f /run/docker /run/containerd /run/xtables.lock
[ ! -e /sys/module/apparmor/parameters/enabled ] || mount --bind "$1" /sys/module/apparmor/parameters/enabled
exec /usr/bin/dockerd --config-file "$2"' child "$RUN/apparmor-enabled" "$CONFIG" \
    >> "$LOG" 2>&1 < /dev/null
  for _ in $(seq 40); do
    if answers; then
      docker --host "$HOST" image inspect "$IMAGE" >/dev/null 2>&1 || timeout 600 docker --host "$HOST" pull --quiet "$IMAGE"
      echo "running: $HOST"
      return 0
    fi
    sleep 0.5
  done
  echo "the daemon did not start, see $LOG" >&2
  tail -n 20 "$LOG" >&2
  stop
  return 1
}

stop() {
  local pid containers
  if ! pid=$(daemon_pid); then echo "not running"; return 0; fi
  if answers; then
    containers=$(docker --host "$HOST" ps --all --quiet)
    [ -z "$containers" ] || docker --host "$HOST" rm --force $containers >/dev/null
  fi
  kill "$pid"
  for _ in $(seq 40); do
    kill -0 "$pid" 2>/dev/null || { rm -f "$PIDFILE"; echo "stopped"; return 0; }
    sleep 0.5
  done
  echo "pid $pid is still running" >&2
  return 1
}

case "${1:-}" in
  start) start ;;
  stop) stop ;;
  status) if daemon_pid >/dev/null && answers; then echo "running: $HOST"; else echo "stopped"; exit 1; fi ;;
  *) echo "usage: spike-docker.sh start|stop|status" >&2; exit 2 ;;
esac

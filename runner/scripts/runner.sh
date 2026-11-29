#!/usr/bin/env bash
# Start, stop or report the Holdfast runner from the deployment tree.
# The process runs inside rootlesskit (same subordinate uid map as the daemon)
# and detaches with env -u HOLDFAST_PROC_TAG, setsid and nohup.
set -euo pipefail

SCRIPT_DIR=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
REPO=$(CDPATH= cd -- "$SCRIPT_DIR/../.." && pwd)
DEPLOY="/home/postedism/Desktop/holdfast-data/runner-deploy"
BIN="${DEPLOY}/bin/holdfast-runner"
CONFIG="${DEPLOY}/var/local/runner.json"
SOCKET="/run/user/1000/holdfast-runner.sock"
STATE_DIR="/run/user/1000/holdfast-runnerkit"
PIDFILE="/run/user/1000/holdfast-runner.wrapper.pid"
LOG="${DEPLOY}/var/local/runner.txt"
LOCK="${DEPLOY}/pool.lock"

usage() {
  echo "usage: runner.sh start|stop|status" >&2
  exit 2
}

alive() {
  [[ -n "${1:-}" ]] && kill -0 "$1" 2>/dev/null
}

wrapper_pid() {
  [[ -f "$PIDFILE" ]] || return 1
  local pid cmd=""
  pid=$(tr -cd '0-9' < "$PIDFILE")
  [[ -n "$pid" ]] || return 1
  if [[ -r "/proc/${pid}/cmdline" ]]; then
    cmd=$(tr '\0' ' ' < "/proc/${pid}/cmdline" || true)
  fi
  case "$cmd" in
    *holdfast-runner-launcher*|*holdfast-runnerkit*|*"${BIN}"*)
      printf '%s\n' "$pid"
      return 0
      ;;
  esac
  return 1
}

build_binary() {
  mkdir -p "${DEPLOY}/bin" "${DEPLOY}/var/local"
  (
    cd "$REPO/runner"
    GOTOOLCHAIN=local go build -o "$BIN" ./cmd/holdfast-runner
  )
}

cmd_status() {
  local pid=""
  pid=$(wrapper_pid || true)
  if [[ -n "$pid" ]] && alive "$pid" && [[ -S "$SOCKET" ]]; then
    echo "holdfast runner: running ${SOCKET}"
    exit 0
  fi
  echo "holdfast runner: stopped" >&2
  exit 1
}

cmd_stop() {
  local pid=""
  pid=$(wrapper_pid || true)
  if [[ -z "$pid" ]]; then
    rm -f "$PIDFILE" "$SOCKET"
    echo "holdfast runner: stopped"
    return 0
  fi
  kill "$pid" 2>/dev/null || true
  local i
  for i in 1 2 3 4 5 6 7 8 9 10 11 12 13 14 15 16 17 18 19 20; do
    alive "$pid" || break
    sleep 0.5
  done
  if alive "$pid"; then
    kill -KILL "$pid" 2>/dev/null || true
    sleep 0.5
  fi
  rm -f "$PIDFILE" "$SOCKET"
  if [[ -d "$STATE_DIR" ]] && ! alive "$pid"; then
    rm -rf "$STATE_DIR"
  fi
  echo "holdfast runner: stopped"
}

cmd_start() {
  if wrapper_pid >/dev/null && [[ -S "$SOCKET" ]]; then
    local pid
    pid=$(wrapper_pid)
    if alive "$pid"; then
      echo "holdfast runner: already running ${SOCKET}"
      return 0
    fi
  fi
  exec 8>"$LOCK"
  flock -n 8 || { echo "pool.lock is held; not starting the runner" >&2; exit 1; }
  /usr/bin/python3 -B "$SCRIPT_DIR/deploy-config.py"
  build_binary
  cmd_stop >/dev/null
  mkdir -p "${DEPLOY}/var/local"
  echo "---- $(date -u +%Y-%m-%dT%H:%M:%SZ) start ----" >>"$LOG"
  rm -rf "$STATE_DIR"
  rm -f "$PIDFILE"
  # Close the inherited pool.lock fd before exec. The lock is on that open-file
  # description, so the detached runner must not keep a reference or it holds
  # pool.lock until it exits and blocks every later flock.
  env -u HOLDFAST_PROC_TAG -u OTEL_EXPORTER_OTLP_TRACES_ENDPOINT \
    XDG_RUNTIME_DIR=/run/user/1000 \
    FORGE_METRICS_LISTEN=127.0.0.1:18199 \
    setsid -f nohup /bin/bash -c 'exec 8>&-; echo $$ > "$1"; shift; exec "$@"' \
      holdfast-runner-launcher "$PIDFILE" \
      /usr/bin/rootlesskit --net=host --propagation=rslave --state-dir="$STATE_DIR" \
      "$BIN" -config "$CONFIG" \
      >>"$LOG" 2>&1 </dev/null
  # The lock is released when this process exits. The running runner keeps the
  # per-slot .forge-pool.lock files; pool.lock serializes start against the matrix.
  local i pid=""
  for i in 1 2 3 4 5 6 7 8 9 10 11 12 13 14 15 16 17 18 19 20 21 22 23 24 25 26 27 28 29 30; do
    pid=$(wrapper_pid || true)
    if [[ -n "$pid" ]] && alive "$pid" && [[ -S "$SOCKET" ]]; then
      echo "holdfast runner: running ${SOCKET}"
      return 0
    fi
    if [[ -n "$pid" ]] && ! alive "$pid"; then
      break
    fi
    sleep 1
  done
  echo "holdfast runner failed to start; log: ${LOG}" >&2
  tail -n 50 "$LOG" >&2 || true
  exit 1
}

[[ $# -eq 1 ]] || usage
case "$1" in
  start) cmd_start ;;
  stop) cmd_stop ;;
  status) cmd_status ;;
  *) usage ;;
esac

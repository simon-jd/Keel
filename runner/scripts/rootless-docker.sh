#!/usr/bin/env bash
# Holdfast rootless Docker daemon.
# data-root, socket, bridge none and iptables false are fixed. Sandbox containers
# use --network none, so the daemon itself may use rootlesskit host networking.
# slirp4netns, pasta and gvproxy are not installed. dockerd-rootless.sh rejects
# DOCKERD_ROOTLESS_ROOTLESSKIT_NET=host, so a failed default-driver start is
# retried as: rootlesskit --net=host dockerd. The daemon is shared infrastructure:
# start detaches with env -u HOLDFAST_PROC_TAG, setsid and nohup.
set -euo pipefail

DATA_ROOT="/home/postedism/Desktop/holdfast-data/docker-data"
CONFIG="/home/postedism/Desktop/holdfast-data/runner-deploy/var/rootless-docker.json"
LOG="${DATA_ROOT}/dockerd.txt"
HOST="unix:///run/user/1000/holdfast-runner-docker.sock"
SOCKET="/run/user/1000/holdfast-runner-docker.sock"
STATE_DIR="/run/user/1000/holdfast-runner-rootlesskit"
EXEC_ROOT="/run/user/1000/holdfast-runner-docker-exec"
PIDFILE="/run/user/1000/holdfast-runner-dockerd.pid"
WRAPPER_PID="/run/user/1000/holdfast-runner-docker.wrapper.pid"
PYTHON_IMAGE="python@sha256:229a2c5bfa27522db7815ea81f9bed70af17ccb9de9fc7ad142b1877b5830d36"
GOLANG_IMAGE="golang@sha256:9fdc884aacc3bec89b20ffc69f4bb369c78210e3e4f600387b5128b12c199f81"

usage() {
  echo "usage: rootless-docker.sh start|stop|status" >&2
  exit 2
}

alive() {
  local pid=$1
  [[ -n "$pid" ]] && kill -0 "$pid" 2>/dev/null
}

wrapper_pid() {
  [[ -f "$WRAPPER_PID" ]] || return 1
  local pid
  pid=$(tr -cd '0-9' < "$WRAPPER_PID")
  [[ -n "$pid" ]] || return 1
  local cmd=""
  if [[ -r "/proc/${pid}/cmdline" ]]; then
    cmd=$(tr '\0' ' ' < "/proc/${pid}/cmdline" || true)
  fi
  case "$cmd" in
    *holdfast-docker-launcher*|*holdfast-runner-rootlesskit*|*dockerd-rootless.sh*|*"${CONFIG}"*)
      printf '%s\n' "$pid"
      return 0
      ;;
  esac
  return 1
}

write_config() {
  mkdir -p "$DATA_ROOT" "$EXEC_ROOT"
  chmod 0700 "$DATA_ROOT"
  python3 -B - "$CONFIG" "$DATA_ROOT" "$EXEC_ROOT" "$PIDFILE" "$SOCKET" <<'PY'
import json, os, sys
path, data_root, exec_root, pidfile, socket = sys.argv[1:]
doc = {
    "data-root": data_root,
    "exec-root": exec_root,
    "pidfile": pidfile,
    "hosts": ["unix://" + socket],
    "exec-opts": ["native.cgroupdriver=systemd"],
    "bridge": "none",
    "iptables": False,
    "ip6tables": False,
    "ip-forward": False,
    "userland-proxy": False,
    "log-driver": "local",
    "log-opts": {"max-size": "1m", "max-file": "2"},
}
raw = (json.dumps(doc, indent=2) + "\n").encode()
tmp = path + ".tmp"
fd = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
try:
    os.write(fd, raw)
    os.fsync(fd)
finally:
    os.close(fd)
os.replace(tmp, path)
os.chmod(path, 0o600)
PY
}

daemon_info() {
  timeout 8 docker --host "$HOST" info >/dev/null 2>&1
}

image_present() {
  timeout 8 docker --host "$HOST" image inspect "$1" >/dev/null 2>&1
}

images_present() {
  image_present "$PYTHON_IMAGE" && image_present "$GOLANG_IMAGE"
}

pull_images() {
  timeout 600 docker --host "$HOST" pull "$PYTHON_IMAGE"
  timeout 900 docker --host "$HOST" pull "$GOLANG_IMAGE"
}

stop_wrapper() {
  local pid=""
  pid=$(wrapper_pid || true)
  if [[ -z "$pid" ]]; then
    if daemon_info; then
      echo "dockerd answers on ${HOST} but its wrapper pid is not the Holdfast launcher" >&2
      return 1
    fi
    rm -f "$WRAPPER_PID" "$SOCKET"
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
  rm -f "$WRAPPER_PID" "$SOCKET"
  if [[ -d "$STATE_DIR" ]] && ! alive "$pid"; then
    rm -rf "$STATE_DIR"
  fi
}

# setsid -f forks and the parent returns immediately. The child records its pid,
# then execs the daemon, so the recorded pid is the detached daemon.
launch() {
  local mode=$1
  mkdir -p "$DATA_ROOT" "$EXEC_ROOT"
  rm -rf "$STATE_DIR"
  rm -f "$WRAPPER_PID"
  if [[ "$mode" == "default" ]]; then
    env -u HOLDFAST_PROC_TAG \
      XDG_RUNTIME_DIR=/run/user/1000 \
      DOCKERD_ROOTLESS_ROOTLESSKIT_STATE_DIR="$STATE_DIR" \
      setsid -f nohup /bin/bash -c 'echo $$ > "$1"; shift; exec "$@"' \
        holdfast-docker-launcher "$WRAPPER_PID" \
        /usr/bin/dockerd-rootless.sh --config-file "$CONFIG" \
        >>"$LOG" 2>&1 </dev/null
  else
    echo "default rootless network driver unavailable; starting dockerd under rootlesskit --net=host" >>"$LOG"
    env -u HOLDFAST_PROC_TAG \
      XDG_RUNTIME_DIR=/run/user/1000 \
      setsid -f nohup /bin/bash -c 'echo $$ > "$1"; shift; exec "$@"' \
        holdfast-docker-launcher "$WRAPPER_PID" \
        /usr/bin/rootlesskit --net=host --copy-up=/etc --copy-up=/run \
        --propagation=rslave --state-dir="$STATE_DIR" \
        /bin/bash -c 'rm -f /run/docker /run/containerd /run/xtables.lock
if [ -e /sys/module/apparmor/parameters/enabled ]; then
  printf "N\n" > /tmp/holdfast-apparmor-enabled
  mount --bind /tmp/holdfast-apparmor-enabled /sys/module/apparmor/parameters/enabled
fi
exec "$@"' \
        holdfast-dockerd-child /usr/bin/dockerd --config-file "$CONFIG" \
        >>"$LOG" 2>&1 </dev/null
  fi
  local i
  for i in 1 2 3 4 5 6 7 8 9 10 11 12 13 14 15 16 17 18 19 20; do
    [[ -s "$WRAPPER_PID" ]] && return 0
    sleep 0.1
  done
  echo "daemon launcher did not record a pid" >&2
  return 1
}

wait_ready() {
  local tries=$1
  local i pid
  for i in $(seq 1 "$tries"); do
    if daemon_info; then
      return 0
    fi
    pid=$(wrapper_pid || true)
    if [[ -z "$pid" ]] || ! alive "$pid"; then
      return 1
    fi
    sleep 1
  done
  return 1
}

cmd_status() {
  if daemon_info && images_present; then
    echo "holdfast rootless docker: running ${HOST}"
    exit 0
  fi
  if daemon_info; then
    echo "holdfast rootless docker: running, pinned images missing" >&2
  else
    echo "holdfast rootless docker: stopped" >&2
  fi
  exit 1
}

cmd_stop() {
  stop_wrapper
  echo "holdfast rootless docker: stopped"
}

cmd_start() {
  if daemon_info && images_present; then
    echo "holdfast rootless docker: already running ${HOST}"
    exit 0
  fi
  if daemon_info; then
    pull_images
    echo "holdfast rootless docker: running ${HOST}"
    exit 0
  fi
  write_config
  echo "---- $(date -u +%Y-%m-%dT%H:%M:%SZ) start ----" >>"$LOG"
  launch default
  if ! wait_ready 20; then
    echo "---- default network driver failed; see log above ----" >>"$LOG"
    stop_wrapper
    launch host
    if ! wait_ready 30; then
      echo "holdfast rootless docker failed to start; log: ${LOG}" >&2
      tail -n 40 "$LOG" >&2 || true
      exit 1
    fi
  fi
  pull_images
  if ! images_present; then
    echo "pinned images missing after pull" >&2
    exit 1
  fi
  echo "holdfast rootless docker: running ${HOST}"
}

[[ $# -eq 1 ]] || usage
case "$1" in
  start) cmd_start ;;
  stop) cmd_stop ;;
  status) cmd_status ;;
  *) usage ;;
esac

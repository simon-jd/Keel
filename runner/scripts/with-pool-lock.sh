#!/usr/bin/env bash
# Run a command while holding the runner pool lock.
# If an ancestor already holds pool.lock, run the command directly. Linux flock
# is per open-file description, so a second exclusive lock in a child of
# `flock pool.lock make test-real` would deadlock.
set -euo pipefail

LOCK="/home/postedism/Desktop/holdfast-data/runner-deploy/pool.lock"

if [[ $# -lt 1 ]]; then
  echo "usage: with-pool-lock.sh command [args...]" >&2
  exit 2
fi

holds_lock() {
  local pid="$1" fd target
  [[ -d "/proc/${pid}/fd" ]] || return 1
  for fd in /proc/"${pid}"/fd/*; do
    [[ -e "$fd" ]] || continue
    target=$(readlink "$fd" 2>/dev/null || true)
    [[ "$target" == "$LOCK" ]] && return 0
  done
  return 1
}

pid=$$
held=0
while [[ -r "/proc/${pid}/status" ]]; do
  ppid=$(awk '/^PPid:/ { print $2 }' "/proc/${pid}/status")
  [[ -n "${ppid}" && "${ppid}" != "0" ]] || break
  if holds_lock "$ppid"; then
    held=1
    break
  fi
  pid=$ppid
done

if [[ "$held" == "1" ]]; then
  exec "$@"
fi
exec flock "$LOCK" "$@"

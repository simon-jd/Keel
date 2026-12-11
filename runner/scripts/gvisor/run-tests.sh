#!/usr/bin/env bash
# Run the opt-in gVisor tests against the trial daemon:
#   run-tests.sh TEST_REGEXP [NEW_ROWS_FILE]
# rootlesskit maps the same user IDs as the daemon does. Without it the test could
# not read files that the container user creates with mode 0600.
set -euo pipefail

ROOT="${HOLDFAST_GVISOR_SPIKE:-$HOME/Desktop/holdfast-data/gvisor-spike}"
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
[ $# -ge 1 ] || { echo "usage: run-tests.sh TEST_REGEXP [NEW_ROWS_FILE]" >&2; exit 2; }
rows=""
[ -z "${2:-}" ] || rows=$(realpath -m -- "$2")

mkdir -p "$ROOT/tmp"
cd "$HERE/../../internal/runnerclient"
GOTOOLCHAIN=local go test -c -o "$ROOT/runnerclient.test" .
state=$(mktemp -d "$ROOT/tmp/kit-XXXXXX")
trap 'rm -rf "$state"' EXIT
HOLDFAST_GVISOR_DOCKER_HOST="unix://$ROOT/run/docker.sock" HOLDFAST_ISOLATION_ROWS="$rows" \
  TMPDIR="$ROOT/tmp" XDG_RUNTIME_DIR="/run/user/$(id -u)" \
  /usr/bin/rootlesskit --net=host --propagation=rslave --state-dir="$state/state" \
  "$ROOT/runnerclient.test" -test.v -test.count=1 -test.timeout=15m -test.run "$1"

#!/usr/bin/env bash
# Reuse the actual inherited util-linux flock description when nested under make.
set -euo pipefail
script_dir=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
exec /usr/bin/python3 -IB "$script_dir/pool_lock.py" --delegate -- "$@"

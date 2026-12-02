#!/usr/bin/env bash
# Rerun make matrix-run / bfcl-run until batch_finished.remaining is 0; see run_until_done.py.
set -euo pipefail
exec /usr/bin/python3 -I -B "$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd -P)/run_until_done.py" "$@"

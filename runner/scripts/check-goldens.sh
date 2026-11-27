#!/bin/sh
# Regenerate canonical JSON, grant, and status-detail vectors with the fixed
# seed and require byte-for-byte equality with packages/executor/testdata.
set -eu
cd "$(dirname "$0")/.."
repo=$(CDPATH= cd .. && pwd)
out=$(mktemp -d)
trap 'rm -rf "$out"' EXIT HUP INT TERM
export GOTOOLCHAIN=local
go run ./cmd/goldens -out "$out"
status=0
for f in canonical.json grants.json status.json; do
  if ! cmp -s "$repo/packages/executor/testdata/$f" "$out/$f"; then
    echo "golden mismatch: $f" >&2
    diff -u "$repo/packages/executor/testdata/$f" "$out/$f" >&2 || true
    status=1
  fi
done
if [ "$status" -ne 0 ]; then
  exit "$status"
fi
echo "goldens match byte for byte"

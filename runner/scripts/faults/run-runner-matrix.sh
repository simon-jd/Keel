#!/usr/bin/env bash
# Crash matrix against the mounted Holdfast pool.
# The outer process builds the binaries, starts the Holdfast rootless daemon,
# quiesces the deployment runner, then holds pool.lock and re-execs this script
# inside rootlesskit. The inner process runs TestRealRunnerCrashMatrix.
set -euo pipefail

SCRIPT_DIR=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
REPO=$(CDPATH= cd -- "$SCRIPT_DIR/../../.." && pwd)
DEPLOY="/home/postedism/Desktop/holdfast-data/runner-deploy"
LOCK="${DEPLOY}/pool.lock"
STATE_DIR="/run/user/1000/holdfast-faults-kit"
OUTPUT_DIR="${REPO}/docs/evidence/runner-import"

if [[ "${1:-}" == "--help" ]]; then
  echo "usage: run-runner-matrix.sh [--output-dir DIR]"
  echo "Runs TestRealRunnerCrashMatrix inside rootlesskit while holding ${LOCK}."
  exit 0
fi
if [[ $# -eq 2 && "$1" == "--output-dir" ]]; then
  OUTPUT_DIR=$(realpath -m -- "$2")
  shift 2
fi
SUMMARY="$OUTPUT_DIR/crash-matrix.json"
LOG="$OUTPUT_DIR/crash-matrix.txt"
if [[ $# -ne 0 ]]; then
  echo "usage: run-runner-matrix.sh [--output-dir DIR]" >&2
  exit 2
fi

if [[ -z "${HOLDFAST_MATRIX_INNER:-}" ]]; then
  if [[ -z "${HOLDFAST_POOL_FD:-}" ]]; then
    exec "$REPO/runner/scripts/with-pool-lock.sh" "$0" --output-dir "$OUTPUT_DIR"
  fi
  # Verify the actual delegated open description before changing the deployment.
  /usr/bin/python3 -IB "$REPO/runner/scripts/pool_lock.py" --lock "$LOCK" -- /usr/bin/true
  "$REPO/runner/scripts/rootless-docker.sh" start
  mkdir -p "${DEPLOY}/bin" "$OUTPUT_DIR" "${DEPLOY}/var/fault-evidence"
  EVIDENCE=$(mktemp -d "${DEPLOY}/var/fault-evidence/suite-XXXXXXXX")
  NORMAL="$EVIDENCE/normal-runner"
  cp -- "${DEPLOY}/bin/holdfast-runner" "$NORMAL"
  NORMAL_SHA=$(sha256sum "$NORMAL" | cut -d' ' -f1)
  "$REPO/runner/scripts/runner.sh" start --restore-binary "$NORMAL" --sha256 "$NORMAL_SHA"
  trap '"$REPO/runner/scripts/runner.sh" start --restore-binary "$NORMAL" --sha256 "$NORMAL_SHA"' EXIT
  (
    cd "$REPO/runner"
    GOTOOLCHAIN=local go build -o "$EVIDENCE/fault-runner" ./cmd/holdfast-runner
    GOTOOLCHAIN=local go test -c -o "${DEPLOY}/bin/runner-faults.test" ./internal/runnerclient
  )
  export FORGE_RUNNER_FAULT_CONFIG="${FORGE_RUNNER_FAULT_CONFIG:-${DEPLOY}/var/local/runner.json}"
  export FORGE_RUNNER_FAULT_BINARY="${FORGE_RUNNER_FAULT_BINARY:-$EVIDENCE/fault-runner}"
  export FORGE_RUNNER_FAULT_TEST_BINARY="${FORGE_RUNNER_FAULT_TEST_BINARY:-${DEPLOY}/bin/runner-faults.test}"
  export FORGE_RUNNER_FAULT_EVIDENCE="${FORGE_RUNNER_FAULT_EVIDENCE:-$EVIDENCE}"
  export HOLDFAST_MATRIX_SUMMARY="$SUMMARY"
  export HOLDFAST_MATRIX_LOG="$LOG"
  "$REPO/runner/scripts/runner.sh" stop
  STATE_DIR=$(mktemp -d "/run/user/1000/holdfast-faults-kit-XXXXXXXX")
  env -u HOLDFAST_POOL_FD -u OTEL_EXPORTER_OTLP_TRACES_ENDPOINT \
    HOLDFAST_MATRIX_INNER=1 \
    XDG_RUNTIME_DIR=/run/user/1000 \
    FORGE_METRICS_LISTEN=127.0.0.1:18299 \
    /usr/bin/rootlesskit --net=host --propagation=rslave --state-dir="$STATE_DIR" \
    "$0"
  exit $?
fi

: "${FORGE_RUNNER_FAULT_CONFIG:?absolute existing real runner JSON required}"
: "${FORGE_RUNNER_FAULT_BINARY:?absolute newly built holdfast-runner required}"
: "${FORGE_RUNNER_FAULT_EVIDENCE:?absolute private evidence directory required}"
: "${FORGE_RUNNER_FAULT_TEST_BINARY:?absolute compiled runnerclient test binary required}"
for input in "$FORGE_RUNNER_FAULT_CONFIG" "$FORGE_RUNNER_FAULT_BINARY" "$FORGE_RUNNER_FAULT_TEST_BINARY"; do
  [[ "$input" = /* && -f "$input" ]] || { echo "expected absolute existing input file" >&2; exit 2; }
done
[[ "$FORGE_RUNNER_FAULT_EVIDENCE" = /* ]] || { echo "absolute evidence directory required" >&2; exit 2; }
mkdir -p "$FORGE_RUNNER_FAULT_EVIDENCE" "$(dirname "$HOLDFAST_MATRIX_LOG")"
chmod 0700 "$FORGE_RUNNER_FAULT_EVIDENCE"

set +e
"$FORGE_RUNNER_FAULT_TEST_BINARY" -test.v -test.run '^TestRealRunnerCrashMatrix$' -test.timeout=8m \
  > >(tee "$HOLDFAST_MATRIX_LOG") 2>&1
test_status=$?
set -e

GIT_SHA=$(git -C "$REPO" rev-parse HEAD 2>/dev/null || echo unknown)
UNAME=$(uname -srm)
HOST=$(uname -n)
GO_VERSION=$(go env GOVERSION 2>/dev/null || echo unknown)
ROOTLESSKIT_VERSION=$(/usr/bin/rootlesskit --version 2>/dev/null | awk 'NR==1{print $3}')
/usr/bin/python3 -B - "$HOLDFAST_MATRIX_SUMMARY" "$FORGE_RUNNER_FAULT_EVIDENCE" "$test_status" \
  "$GIT_SHA" "$UNAME" "$HOST" "$GO_VERSION" "${ROOTLESSKIT_VERSION:-unknown}" <<'PY'
import json, sys
from pathlib import Path
summary_path, evidence, status, git_sha, uname, host, go_version, rootlesskit = sys.argv[1:]
names = [
    "after_volume_lease",
    "after_import_file",
    "after_import_before_workspace",
    "after_prepared",
    "after_docker_create",
    "after_docker_start",
    "after_job_start",
    "after_job_exit",
    "after_receipt_before_commit",
    "after_start_acceptance",
    "takeover",
]
cases = []
passed = 0
root = Path(evidence)
for name in names:
    path = root / f"{name}.json"
    ok = False
    detail = "not run"
    if path.is_file():
        doc = json.loads(path.read_text())
        ok = bool(doc.get("passed"))
        detail = "passed" if ok else "failed"
    cases.append({"case": name, "passed": ok, "result": detail})
    passed += int(ok)
doc = {
    "total": len(names),
    "passed": passed,
    "test_exit_code": int(status),
    "cases": cases,
    "git_sha": git_sha,
    "machine": host,
    "uname": uname,
    "go_version": go_version,
    "rootlesskit_version": rootlesskit,
    "docker_host": "unix:///run/user/1000/holdfast-runner-docker.sock",
    "images": {
        "python": "python@sha256:229a2c5bfa27522db7815ea81f9bed70af17ccb9de9fc7ad142b1877b5830d36",
        "golang": "golang@sha256:9fdc884aacc3bec89b20ffc69f4bb369c78210e3e4f600387b5128b12c199f81",
    },
    "pool": "/home/postedism/Desktop/holdfast-data/runner-deploy",
    "evidence_dir": evidence,
}
Path(summary_path).write_text(json.dumps(doc, indent=2) + "\n")
print(f"crash matrix {passed}/{len(names)} exit {status}")
PY
exit "$test_status"

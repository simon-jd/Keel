#!/usr/bin/env bash
# Lost-reply incident (spec-b task B4.1): approve a LakeBridge refresh, let Bridge commit the job while hold_proxy.py
# withholds the reply, SIGKILL the Holdfast control process and its stdio MCP child, recover in a new process, and print
# `explain --session-id` with Bridge's by-key lookup. See docs/evidence/incidents/lost-reply/README.md.
#
# usage: bench/incidents/lost-reply/run.sh [--runs N] [--reason "<why>"]      (default 5 runs)
#        --reason is required to rewrite docs/evidence/incidents/lost-reply/ once its generations.json has an entry
# env:   HOLDFAST_WRITE_INCIDENT_EVIDENCE=1  rewrite docs/evidence/incidents/lost-reply/ (otherwise build/incidents/lost-reply/)
#        LAKEBRIDGE_ROOT (~/Desktop/LakeBridge), LAKEBRIDGE_DATA (~/Desktop/holdfast-data/lakebridge),
#        LAKEBRIDGE_DOCKER_PREFIX (hfdev-b4-1b), HOLD_PROXY_PYTHON (.tools/bench-venv/bin/python)
# LakeBridge is used read-only; Bridge's PostgreSQL is a Holdfast-owned container with its own volume and a free port;
# the DSN password and tokens are random, kept in a 0600 file under $LAKEBRIDGE_DATA, never printed, removed at the end.
set -euo pipefail

HERE=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
ROOT=$(cd "$HERE/../../.." && pwd)
RUNS=5
REASON=()
while [ $# -gt 0 ]; do
  case "$1" in
    --runs) [ $# -ge 2 ] || { echo "run.sh: --runs needs a number" >&2; exit 2; }; RUNS=$2; shift 2 ;;
    --reason) [ $# -ge 2 ] && [ -n "$2" ] || { echo "run.sh: --reason needs a text" >&2; exit 2; }; REASON=(--reason "$2"); shift 2 ;;
    -h|--help) sed -n '2,12p' "$0"; exit 0 ;;
    *) echo "run.sh: unknown argument: $1" >&2; exit 2 ;;
  esac
done
case "$RUNS" in ''|*[!0-9]*) echo "run.sh: --runs needs a number" >&2; exit 2 ;; esac

: "${LAKEBRIDGE_ROOT:=$HOME/Desktop/LakeBridge}"
: "${LAKEBRIDGE_DATA:=$HOME/Desktop/holdfast-data/lakebridge}"
: "${LAKEBRIDGE_DOCKER_PREFIX:=hfdev-b4-1b}"
: "${HOLD_PROXY_PYTHON:=$ROOT/.tools/bench-venv/bin/python}"
PNPM=$ROOT/.tools/pnpm/node_modules/.bin/pnpm

missing=0
for need in "$PNPM" "$HOLD_PROXY_PYTHON" "$LAKEBRIDGE_ROOT/.venv/bin/lakebridge-consumer" "$LAKEBRIDGE_ROOT/.venv-dbt/bin/dbt" "$LAKEBRIDGE_ROOT/ops-agent/.venv/bin/python"; do
  [ -x "$need" ] || { echo "run.sh: missing executable $need" >&2; missing=1; }
done
[ -d "$LAKEBRIDGE_ROOT/examples/consumer/pinned-exports/saas_seed_42" ] || { echo "run.sh: missing LakeBridge fixtures saas_seed_42" >&2; missing=1; }
command -v docker >/dev/null || { echo "run.sh: docker not found" >&2; missing=1; }
command -v node >/dev/null || { echo "run.sh: node not found" >&2; missing=1; }
[ -d "$ROOT/node_modules/.bin" ] || { echo "run.sh: run $PNPM install --frozen-lockfile --offline first" >&2; missing=1; }
[ "$missing" = 0 ] || exit 2

mkdir -p "$LAKEBRIDGE_DATA"
cd "$ROOT"
# One stack per prefix at a time: the lock covers the PostgreSQL container name, its volume and the secrets files.
exec flock -w 7200 "$LAKEBRIDGE_DATA/$LAKEBRIDGE_DOCKER_PREFIX.lock" \
  env LAKEBRIDGE_STACK_LOCKED=1 LAKEBRIDGE_ROOT="$LAKEBRIDGE_ROOT" LAKEBRIDGE_DATA="$LAKEBRIDGE_DATA" \
      LAKEBRIDGE_DOCKER_PREFIX="$LAKEBRIDGE_DOCKER_PREFIX" HOLD_PROXY_PYTHON="$HOLD_PROXY_PYTHON" PYTHONDONTWRITEBYTECODE=1 \
      HOLDFAST_WRITE_INCIDENT_EVIDENCE="${HOLDFAST_WRITE_INCIDENT_EVIDENCE:-0}" \
  "$PNPM" --filter data exec node --import tsx incident/main.ts --runs "$RUNS" "${REASON[@]}"

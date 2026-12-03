#!/usr/bin/env bash
# Print the index entries (`git ls-files -s`: mode, blob id, stage, path) of the code the
# harness-ablation measurements run. Index only: no history is read. The Makefile is listed
# because the measurements run through its targets; check-summary.py and this script check them.
#
# A5.1 stores this output as docs/evidence/harness-ablation/frozen-code.txt, and every later
# measurement package checks `bash bench/frozen-code.sh | diff - docs/evidence/harness-ablation/frozen-code.txt`.
set -euo pipefail
root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd -P)"
cd "$root"
LC_ALL=C git ls-files -s -- \
  'packages/' 'services/' 'scripts/' 'infra/' 'agents/' 'skills/' 'workloads/common/' \
  'bench/saas-long/' 'bench/eval-driver/' \
  ':(glob)harness/profiles/C*.json' \
  'package.json' 'pnpm-workspace.yaml' 'tsconfig.base.json' \
  'Makefile' 'bench/check-summary.py' 'bench/frozen-code.sh' \
  ':(exclude)packages/executor/' \
  ':(exclude,glob)packages/db/migrations/0006_*'

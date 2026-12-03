#!/usr/bin/env bash
# Print the index entries (`git ls-files -s`: mode, blob id, stage, path) of the code the
# write-staleness and coding-ablation measurements run. Index only: no history is read.
# Unlike bench/frozen-code.sh, this listing has no excludes (packages/executor/ is included).
#
# B5.2p stores this output as docs/evidence/write-staleness/frozen-code.txt. Measurement
# acceptance runs `set -o pipefail && bash bench/frozen-code-b.sh | diff - <study>/frozen-code.txt`.
# The listing is printed first. A non-empty `git status --porcelain --untracked-files=all`
# over the same paths then exits non-zero, so a dirty tree whose index listing is unchanged
# still fails the acceptance pipeline. Without pipefail that pipeline would pass.
set -euo pipefail
root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd -P)"
cd "$root"
paths=(
  'packages/' 'services/' 'scripts/' 'infra/' 'agents/' 'skills/' 'workloads/common/'
  'workloads/coding/' 'runner/' 'bench/saas-long/' 'bench/eval-driver/'
  'bench/write-staleness/' 'bench/coding/'
  ':(glob)harness/profiles/W*.json'
  ':(glob)harness/profiles/E*.json'
  ':(glob)harness/profiles/C*.json'
  'package.json' 'pnpm-workspace.yaml' 'pnpm-lock.yaml' 'tsconfig.base.json'
  'Makefile' 'bench/frozen-code-b.sh'
)
LC_ALL=C git ls-files -s -- "${paths[@]}"
status="$(LC_ALL=C git status --porcelain --untracked-files=all -- "${paths[@]}")"
if [[ -n "${status}" ]]; then
  printf '%s\n' "${status}" >&2
  exit 1
fi

#!/usr/bin/env bash
# Run from a full clone. Require Node 24, curl, taskset and git.
set -euo pipefail
cd "$(dirname "$0")/.."
dir=.cache/phase6/beir/fiqa
mkdir -p "$dir"
get() {
    if [[ ! -f "$dir/$2" ]]; then
        local tmp
        tmp=$(mktemp "$dir/.download-XXXXXXXX")
        curl --fail --location --retry 3 --silent --show-error "https://huggingface.co/datasets/$1/$2" -o "$tmp" || { rm -f "$tmp"; return 1; }
        mv "$tmp" "$dir/$2"
    fi
}
get BeIR/fiqa/resolve/e31855201132ea2a257d7df77c828d7c02427521 corpus.jsonl.gz
get BeIR/fiqa/resolve/e31855201132ea2a257d7df77c828d7c02427521 queries.jsonl.gz
get BeIR/fiqa-qrels/resolve/252958f2d646e22cab6d0c72dd3f0d5de6d0655a test.tsv
taskset -c "${CPU:-30}" node scripts/profile-bm25-phases.mjs >&2
exec taskset -c "${CPU:-30}" node scripts/bench-bm25.mjs \
    8b956f4dec15166ac9868334f2fef8e476a95c92 d619b7d26ac893d2c83545a71a28704ba60da6f1

# Exact BM25 top-100 retrieval

On the pinned BEIR FiQA test set, a bounded heap lifted median search throughput **2.33×** while reducing p99 by **65.6%**. Every result ID, rank and binary64 score matched. The timer covers analysis, postings, scoring, ranking and result construction in one in-memory search. Index construction and later reranking are separate.

| Implementation | Median queries/s (sample SD) | P50 / P95 / P99 / P99.9, ms | Median CPU s / 648 queries | Median peak RSS, KiB |
|---|---:|---|---:|---:|
| Full ranking, `8b956f4dec15166ac9868334f2fef8e476a95c92` | 35.78 (4.91) | 22.505 / 63.750 / 134.672 / 177.744 | 18.184 | 953,588 |
| Bounded ranking, `d619b7d26ac893d2c83545a71a28704ba60da6f1` | 83.29 (15.83) | 9.847 / 29.412 / 46.284 / 64.524 | 7.852 | 677,176 |

Six of six alternating AB/BA pairs improved throughput and p99 (two-sided sign test p = 0.03125 for each under independent pairs). Values are medians of within-run nearest ranks. P99.9 is the maximum of 648 samples. Peak RSS includes the index build and fell 29.0%. [All observations](docs/evidence/fiqa-ranking/pairs.json) retain the slowest trials and separate V8 profiles in pair zero.

## Where the time went

A separate [phase probe](docs/evidence/fiqa-ranking/phases.json) measured 7.010 s accumulating scores and 10.077 s building and ranking 18,399,924 candidates out of 17.105 s total. Full ranking used 58.9% of elapsed time. Eliminating all ranking cost at that mix would cap the gain near 2.44×. In the V8 comparison the old sorting and mapping callbacks accounted for 15,195 samples. The new top-hit selector took 1,775 samples and the remaining scoring loop dominated named frames.

The new selector keeps the worst retained hit at the root, compares IDs on ties and sorts only the winners. For M matches and K results, selection needs O(K) extra space and O(M log K) worst-case work. The O(M) score map stays intact, preserving accumulation order. Large K reduces the advantage. No query or answer cache is involved.

## Reproduction

```sh
CPU=30 bash scripts/replay-fiqa.sh > fiqa.json 2> fiqa.log
```

Use a full clone, git, curl, taskset and Node 24.23.0 with default flags. Select a local CPU if 30 is unavailable. The original run used an Intel Core i9-13900K E-core, 129,211,160 KiB physical memory, Ubuntu 26.04.1 and Linux 7.0.0-48-generic. The host also ran unrelated jobs. The script fetches the pinned public data and verifies all three SHA-256 digests. Each child builds the index from 57,638 documents, warms on 64 queries, times all 648 test queries in sorted ID order (one in flight), hashes ordered IDs and IEEE-754 scores, then exercises 64 cooldown calls. BM25 uses k1 = 0.9 and b = 0.4. NDCG@10 stayed at 0.234349 and recall@100 at 0.539512.

The permanent exhaustive reference test covers duplicate IDs, tied scores, Unicode, empty matches, repeated terms, fractional and negative cutoffs and three parameter sets. Run `pnpm --filter rag test` after installing the frozen workspace dependencies.

## Offline verification

After installing the pinned upstream fixtures and putting Go on PATH, the offline targets were checked in stages. The 23 TypeScript package suites totaled 1,625 passes and 126 skips, including 37 passes and 16 skips in rag. The Python suites ran 1,076 cases with one skip, including the complete 301-test bench adapter rerun. The Go runner passed normal tests, race detection and vet. The workspace passed type checking. The optional live provider and model evaluations are separate from these offline checks.

The first context run passed its assertions but timed out while acknowledging a Vitest progress update. The compact-bound test now yields to the event loop between independent tokenizer sweeps with the same cases, checks and time limits. Context passed 150 cases with one skip, and a separate rerun passed all 17 bound checks. An initial missing-Go setup error was also cleared by rerunning all 16 assignment tests with the local runner, including receiver crash recovery.

With the offline dependencies described in the repository installed, run the full targets with:

```sh
pnpm -r --workspace-concurrency=2 typecheck && make test && make -C runner test race vet
```

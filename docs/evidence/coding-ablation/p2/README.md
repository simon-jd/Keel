# Coding-agent harness ablation: partition 2 (registered run)

Spec B task B3.3, partition 2, run as fixed by `../preregistration.md` (and `../preregistration.json`): the last 10 held-out Forge tasks in `runner/configs/forge-fixtures.json` order x profiles E0-E3 = 40 registered episodes, model route `qwen3-14b-awq`, temperature 0, seed 0, root budget 60 model calls and 120 tool calls, fixed episode timeout 1800 s. `summary.json` in this directory was written by the frozen checker (`check_runs.py summarize --partition 2 --population registered`) from the four raw directories and is checked by `/usr/bin/python3 -IB bench/coding/check_runs.py runs --partition 2 --root .`, which recomputes every count, interval and test from the raw rows. Partition 1 is in `../p1/`; the merged 80-episode analysis (`../summary.json`) with the six registered McNemar tests and the report (`../report.md`) are in the parent directory. The numbers here are one half of the study, not its result.

The episodes ran on the repaired `read_file` tool (repair package B3.3-readfix, merge `2984be39098c4138b0eb0a2d2b2d9c977c4ce41f`): an `end_line` past the last line is served up to the last line and every successful read reports `end_line` and `total_lines`. The write-staleness coding scenario ran before that repair.

## Run

- Raw output (not in git): `~/Desktop/holdfast-data/eval/coding-ablation/p2/E0`, `~/Desktop/holdfast-data/eval/coding-ablation/p2/E1`, `~/Desktop/holdfast-data/eval/coding-ablation/p2/E2`, `~/Desktop/holdfast-data/eval/coding-ablation/p2/E3` (each: `rows.jsonl`, `attempts.jsonl`, `admissions.jsonl`, `run.json`, `runner/`, one directory per episode under `episodes/<task>/<profile>/`).
- Git SHA of every run record: `0172b0d709e101d1a8d458990f316e35094fa4ff`.
- Model: route `qwen3-14b-awq`, revision `31c69efc29464b6bb0aee1398b5a7b50a99340c3`; vLLM `0.17.1+cu130`, served through `scripts/gpu_run.py --local-only --serve-model qwen3-14b-awq`.
- Profile sha256 (equal to the preregistration):
  - E0: `d9f9034eb12d74a2c8d44663fc1b63257d4b1bd53e02bb24a8d5214bde2b2c0e`
  - E1: `8322801b3a2fafe344ab2d00eb3c7aace5d6987cc88d1aa59b4ef5d6e34d5d18`
  - E2: `cb25a24f7f572445d86fc278b5dbefbe0d996356b303d7555d01801eff901713`
  - E3: `451458247117582061ba2a8c81f5c54076861ebf0852c3e4693c139eb63b8d02`
- Frozen code listing at every admission: `ef452347beee62945c64bbb53c1bb41e86e0539689599f8c350ad38d4aea35cf` (= sha256 of `../frozen-code.txt`; the driver refuses a batch when `bench/frozen-code-b.sh` exits non-zero or its output differs).
- NVIDIA user space: pinned copy 595.99.02 (system has 595.112.07; libcuda sha256 192d4eedb1b39f05) (the loaded kernel module is 595.99.02; the system user space was upgraded without a reboot on 2026-12-04).

Invocations (one batch = one `scripts/gpu_run.py` invocation running the driver for one profile; profiles in the registered order E0, E1, E2, E3):

| invocation | started (UTC) | ended (UTC) | driver argv |
|---|---|---|---|
| `cb8b51fca9fa40b7b5ed2abe666115dd` | 2026-12-09T06:34:37Z | 2026-12-09T06:37:37Z | `bench/coding/run_forge_tasks.py --split heldout --profile E0 --partition 2 --out ~/Desktop/holdfast-data/eval/coding-ablation/p2/E0 --batch-seconds 3500` |
| `37035fd7bf7a46aeade25b7e01448f68` | 2026-12-09T06:37:57Z | 2026-12-09T06:44:50Z | `bench/coding/run_forge_tasks.py --split heldout --profile E1 --partition 2 --out ~/Desktop/holdfast-data/eval/coding-ablation/p2/E1 --batch-seconds 3500` |
| `ade07c4b39f1449984466544544a567d` | 2026-12-09T06:45:11Z | 2026-12-09T06:50:02Z | `bench/coding/run_forge_tasks.py --split heldout --profile E2 --partition 2 --out ~/Desktop/holdfast-data/eval/coding-ablation/p2/E2 --batch-seconds 3500` |
| `1b71ca5a399947749c0bc1118e49e35d` | 2026-12-09T06:50:21Z | 2026-12-09T07:03:36Z | `bench/coding/run_forge_tasks.py --split heldout --profile E3 --partition 2 --out ~/Desktop/holdfast-data/eval/coding-ablation/p2/E3 --batch-seconds 3500` |

Wrapper command of each batch (with `<E>` the batch's profile):

```sh
python3 scripts/gpu_run.py --local-only --serve-model qwen3-14b-awq --timeout-seconds 7200 -- /usr/bin/python3 -IB bench/coding/run_forge_tasks.py --split heldout --profile <E> --partition 2 --out ~/Desktop/holdfast-data/eval/coding-ablation/p2/<E> --batch-seconds 3500
```

### Runner identity (study-runner protocol, mode `plain`)

- Study runner binary (built from the tree): `54720f5cfbba8fde3e3c2898e9ac7e6ff8f40fe3a665a1f4d746c5b99ebba591`.
- Config copy sha256: `plain: 0f57ddc5a40435abc8d8359213e7777bd2ec50da3d0fc6b86a72f09aacf0eea8` (byte-equal to the shared `runner.json`).
- Shared `runner.json` sha256: `0f57ddc5a40435abc8d8359213e7777bd2ec50da3d0fc6b86a72f09aacf0eea8`.
- Image (from `runner/configs/forge-fixtures.json`): `hfdev-forge-runner@sha256:2a036d1a8d054153e1e1283dd16052d1da4eb0a14b3252c0f234230062139a5c`.
- Deployed shared runner recorded before the first stop of each batch: `eb9c79a8702d3cbd1a8da5a087ca35028c73456bc87e14f042589d3d301c2527`.
- After every batch the shared runner was restored (`runner.sh start --restore-binary`) and checked: deployed binary sha256 `eb9c79a8702d3cbd1a8da5a087ca35028c73456bc87e14f042589d3d301c2527`, `runner.json` unchanged, unreleased lease set only slot-001. Every episode released its workspace before its terminal row.

## Admission

Before each batch: the four GPU conditions (GPU lock free, only desktop graphics processes on the GPU, at least 19661 MiB free, ports 18000 and 18080 free), FleetRelay HOST-MEASURING absent or expired, no A5 exclusive package, `study_runner.py recover` exit 0, shared runner running, unreleased leases only slot-001; the driver adds the frozen code listing and its own admission record (`admissions.jsonl`). The files in `admission/` keep only the decision fields:

- `admission/gpu-admission-batch1-E0-20261209T063412Z.txt`
- `admission/gpu-admission-batch2-E1-20261209T063738Z.txt`
- `admission/gpu-admission-batch3-E2-20261209T064451Z.txt`
- `admission/gpu-admission-batch4-E3-20261209T065003Z.txt`

The driver's own admission records are copied unchanged as `admission/driver-admissions-<E>.jsonl` (one per profile; checked before copying to hold no host paths and no task or hidden-test content). Their field `"a5_exclusive": "expired"` refers to the `codex/A5-EXCLUSIVE` marker that this study's own measurement script created just before the batches (its `until` equals its creation time, so the driver reads it as expired while every other Holdfast package still sees it and stays off the host) and removed after them; see `../report.md`, Admission.

- `admission/driver-admissions-E0.jsonl`: 1 record(s)
- `admission/driver-admissions-E1.jsonl`: 1 record(s)
- `admission/driver-admissions-E2.jsonl`: 1 record(s)
- `admission/driver-admissions-E3.jsonl`: 1 record(s)

## Deviations

None recorded.

Restarted episodes (`retried` in `summary.json`): none.

## Results of partition 2 (descriptive; the registered tests use both partitions, see `../report.md`)

`verified` is the runner's verdict after the episode: the task's target command run against the hidden tests in the episode's workspace. Errors and timeouts stay in the denominator as not passed.

| profile | n | passed | failed | unverified | errors | passed, Wilson 95% | model calls (root / compaction / reviewer) | tool calls (root / reviewer) | prompt tokens | completion tokens | wall s (median / max) |
|---|---|---|---|---|---|---|---|---|---|---|---|
| E0 | 10 | 3 | 6 | 1 | 0 | 0.108–0.603 | 121 / 0 / 0 | 111 / 0 | 475448 | 5893 | 12.6 / 68.9 |
| E1 | 10 | 3 | 7 | 0 | 0 | 0.108–0.603 | 230 / 0 / 0 | 222 / 0 | 1806176 | 10644 | 17.7 / 139.4 |
| E2 | 10 | 2 | 8 | 0 | 0 | 0.057–0.510 | 225 / 0 / 0 | 133 / 0 | 1269157 | 9532 | 16.0 / 65.2 |
| E3 | 10 | 1 | 9 | 0 | 0 | 0.018–0.404 | 463 / 2 / 10 | 439 / 0 | 4180478 | 19742 | 69.6 / 159.1 |

Within-partition pairs (10 tasks each; exact two-sided McNemar on `passed`, recomputed by the checker; shown for completeness, not a registered test):

| pair | left only | right only | p |
|---|---|---|---|
| E0 vs E1 | 0 | 0 | 1 |
| E0 vs E2 | 3 | 2 | 1 |
| E0 vs E3 | 3 | 1 | 0.625 |
| E1 vs E2 | 3 | 2 | 1 |
| E1 vs E3 | 3 | 1 | 0.625 |
| E2 vs E3 | 1 | 0 | 1 |

`unverified` episodes (the hidden tests ran, but the grader does not count a result whose workspace changed files outside the task's allowed patch paths, `workloads/coding/verification.ts:155`; reasons from `verification.json`): `latency-tail/E0` (changed_outside_allowed_paths, test_ids_changed).

Host load recorded by the driver at each invocation (descriptive; correctness and counts do not depend on wall time): `cb8b51fca9fa40b7b5ed2abe666115dd` 2.76, 2.52, 2.23 load, 8 containers; `37035fd7bf7a46aeade25b7e01448f68` 2.52, 2.83, 2.43 load, 8 containers; `ade07c4b39f1449984466544544a567d` 1.82, 2.23, 2.30 load, 8 containers; `1b71ca5a399947749c0bc1118e49e35d` 2.56, 2.49, 2.39 load, 8 containers.

Per episode:

| episode | status | terminal | verified | wall s | model calls | tool calls | reviewer invocations | unknown outcomes |
|---|---|---|---|---|---|---|---|---|
| bounded-log-tail/E0 | completed | finish | failed | 12.9 | 6 | 5 | 0 | 0 |
| bounded-log-tail/E1 | completed | budget_model | failed | 99.6 | 60 | 60 | 0 | 0 |
| bounded-log-tail/E2 | completed | finish | failed | 8.0 | 5 | 3 | 0 | 0 |
| bounded-log-tail/E3 | completed | budget_model | failed | 107.4 | 61 | 58 | 1 | 0 |
| expiry-offset/E0 | completed | finish | passed | 9.5 | 6 | 5 | 0 | 0 |
| expiry-offset/E1 | completed | finish | passed | 11.7 | 6 | 5 | 0 | 0 |
| expiry-offset/E2 | completed | budget_model | failed | 62.6 | 60 | 32 | 0 | 0 |
| expiry-offset/E3 | completed | finish | failed | 68.0 | 48 | 44 | 1 | 0 |
| explicit-overrides/E0 | completed | finish | failed | 13.8 | 12 | 11 | 0 | 0 |
| explicit-overrides/E1 | completed | finish | failed | 50.0 | 35 | 34 | 0 | 0 |
| explicit-overrides/E2 | completed | finish | failed | 15.0 | 8 | 5 | 0 | 0 |
| explicit-overrides/E3 | completed | finish | failed | 67.8 | 48 | 44 | 1 | 0 |
| failed-run-cost/E0 | completed | finish | failed | 7.4 | 5 | 4 | 0 | 0 |
| failed-run-cost/E1 | completed | finish | failed | 8.8 | 5 | 4 | 0 | 0 |
| failed-run-cost/E2 | completed | finish | passed | 11.1 | 7 | 5 | 0 | 0 |
| failed-run-cost/E3 | completed | finish | passed | 14.8 | 9 | 6 | 1 | 0 |
| latency-tail/E0 | completed | finish | unverified | 68.9 | 53 | 52 | 0 | 0 |
| latency-tail/E1 | completed | budget_model | failed | 139.4 | 60 | 60 | 0 | 0 |
| latency-tail/E2 | completed | finish | passed | 52.8 | 34 | 16 | 0 | 0 |
| latency-tail/E3 | completed | finish | failed | 159.1 | 53 | 49 | 1 | 0 |
| redirect-cycle/E0 | completed | finish | passed | 12.5 | 7 | 6 | 0 | 0 |
| redirect-cycle/E1 | completed | finish | passed | 14.0 | 7 | 6 | 0 | 0 |
| redirect-cycle/E2 | completed | finish | failed | 8.9 | 6 | 4 | 0 | 0 |
| redirect-cycle/E3 | completed | finish | failed | 72.9 | 49 | 46 | 1 | 0 |
| retry-classification/E0 | completed | finish | passed | 10.8 | 6 | 5 | 0 | 0 |
| retry-classification/E1 | completed | finish | passed | 12.8 | 6 | 5 | 0 | 0 |
| retry-classification/E2 | completed | finish | failed | 10.4 | 5 | 3 | 0 | 0 |
| retry-classification/E3 | completed | budget_model | failed | 99.1 | 61 | 58 | 1 | 0 |
| terminal-usage/E0 | completed | finish | failed | 7.5 | 5 | 4 | 0 | 0 |
| terminal-usage/E1 | completed | finish | failed | 9.2 | 5 | 4 | 0 | 0 |
| terminal-usage/E2 | completed | budget_model | failed | 65.2 | 60 | 30 | 0 | 0 |
| terminal-usage/E3 | completed | finish | failed | 64.1 | 49 | 45 | 1 | 0 |
| unknown-charge/E0 | completed | finish | failed | 13.7 | 10 | 9 | 0 | 0 |
| unknown-charge/E1 | completed | finish | failed | 43.6 | 33 | 32 | 0 | 0 |
| unknown-charge/E2 | completed | finish | failed | 38.1 | 31 | 28 | 0 | 0 |
| unknown-charge/E3 | completed | finish | failed | 67.9 | 48 | 44 | 1 | 0 |
| utf8-backpressure/E0 | completed | finish | failed | 12.7 | 11 | 10 | 0 | 0 |
| utf8-backpressure/E1 | completed | finish | failed | 21.5 | 13 | 12 | 0 | 0 |
| utf8-backpressure/E2 | completed | finish | failed | 16.9 | 9 | 7 | 0 | 0 |
| utf8-backpressure/E3 | completed | finish | failed | 71.3 | 49 | 45 | 1 | 0 |

## Read tool outcome

Counted from each episode's root-loop `transcript.jsonl` (the E3 reviewer's calls are not in it), with the same definitions as `../readfix-dry-run/README.md`: *rejected* = the tool result carries an error; *clamped* = success with a returned `end_line` below the requested one; *partial* = the returned content's sha256 differs from the whole-file sha256 in the same result; *no result* = no stored request carries a readable result for the call.

| profile | read_file calls | with bounds | rejected | clamped | partial | whole file | no result | episodes with a rejected read |
|---|---|---|---|---|---|---|---|---|
| E0 | 31 | 10 | 0 | 0 | 10 | 21 | 0 | 0 of 10 |
| E1 | 25 | 0 | 0 | 0 | 0 | 25 | 0 | 0 of 10 |
| E2 | 24 | 0 | 0 | 0 | 0 | 24 | 0 | 0 of 10 |
| E3 | 17 | 0 | 0 | 0 | 0 | 17 | 0 | 0 of 10 |

Rejection errors: none.

## Samples

`samples/<task>-<profile>/` for all 40 episodes, redacted: no held-out task material, no hidden-test material, no model text, file contents or tool arguments. Each holds the terminal row (`row.json`), `host-result.json`, `verification.json` with the runner receipt replaced by its sha256 and length (the full receipt is in the raw output), `checkpoint-usage.json` without the model's final message, and `tool-sequence.json` (tool names per root model response).

## Checks

```sh
/usr/bin/python3 -IB bench/coding/check_runs.py runs --partition 2 --root .
sha256sum -c docs/evidence/coding-ablation/frozen.sha256
set -o pipefail && bash bench/frozen-code-b.sh | diff - docs/evidence/coding-ablation/frozen-code.txt
```

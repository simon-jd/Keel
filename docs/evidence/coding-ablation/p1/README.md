# Coding-agent harness ablation: partition 1 (registered run)

Spec B task B3.3, partition 1, run as fixed by `../preregistration.md` (and `../preregistration.json`): the first 10 held-out Forge tasks in `runner/configs/forge-fixtures.json` order x profiles E0-E3 = 40 registered episodes, model route `qwen3-14b-awq`, temperature 0, seed 0, root budget 60 model calls and 120 tool calls, fixed episode timeout 1800 s. `summary.json` in this directory was written by the frozen checker (`check_runs.py summarize --partition 1 --population registered`) from the four raw directories and is checked by `/usr/bin/python3 -IB bench/coding/check_runs.py runs --partition 1 --root .`, which recomputes every count, interval and test from the raw rows. Partition 2, the merged 80-episode analysis (`../summary.json`), the six registered McNemar tests and the report belong to the next package; nothing here is the study's result.

The episodes ran on the repaired `read_file` tool (repair package B3.3-readfix, merge `2984be39098c4138b0eb0a2d2b2d9c977c4ce41f`): an `end_line` past the last line is served up to the last line and every successful read reports `end_line` and `total_lines`. The write-staleness coding scenario ran before that repair.

## Run

- Raw output (not in git): `~/Desktop/holdfast-data/eval/coding-ablation/p1/E0`, `~/Desktop/holdfast-data/eval/coding-ablation/p1/E1`, `~/Desktop/holdfast-data/eval/coding-ablation/p1/E2`, `~/Desktop/holdfast-data/eval/coding-ablation/p1/E3` (each: `rows.jsonl`, `attempts.jsonl`, `admissions.jsonl`, `run.json`, `runner/`, one directory per episode under `episodes/<task>/<profile>/`).
- Git SHA of every run record: `4b1bdb52b5f3d163927de765ecb21961a9b01a5a`.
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
| `821933fadeb742a794383ba7237d48fe` | 2026-12-08T21:18:06Z | 2026-12-08T21:22:13Z | `bench/coding/run_forge_tasks.py --split heldout --profile E0 --partition 1 --out ~/Desktop/holdfast-data/eval/coding-ablation/p1/E0 --batch-seconds 3500` |
| `f2777fe4b4aa4078a9ccc139dc8473c3` | 2026-12-08T21:22:32Z | 2026-12-08T21:28:28Z | `bench/coding/run_forge_tasks.py --split heldout --profile E1 --partition 1 --out ~/Desktop/holdfast-data/eval/coding-ablation/p1/E1 --batch-seconds 3500` |
| `b7d95852dc0d4cb9a4c621fb46de2c75` | 2026-12-08T21:28:47Z | 2026-12-08T21:32:21Z | `bench/coding/run_forge_tasks.py --split heldout --profile E2 --partition 1 --out ~/Desktop/holdfast-data/eval/coding-ablation/p1/E2 --batch-seconds 3500` |
| `88160ed066944d8bb8624d93ad7e0d0f` | 2026-12-08T21:32:40Z | 2026-12-08T21:41:36Z | `bench/coding/run_forge_tasks.py --split heldout --profile E3 --partition 1 --out ~/Desktop/holdfast-data/eval/coding-ablation/p1/E3 --batch-seconds 3500` |

Wrapper command of each batch (with `<E>` the batch's profile):

```sh
python3 scripts/gpu_run.py --local-only --serve-model qwen3-14b-awq --timeout-seconds 7200 -- /usr/bin/python3 -IB bench/coding/run_forge_tasks.py --split heldout --profile <E> --partition 1 --out ~/Desktop/holdfast-data/eval/coding-ablation/p1/<E> --batch-seconds 3500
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

- `admission/gpu-admission-batch1-E0-20261208T211744Z.txt`
- `admission/gpu-admission-batch2-E1-20261208T212214Z.txt`
- `admission/gpu-admission-batch3-E2-20261208T212829Z.txt`
- `admission/gpu-admission-batch4-E3-20261208T213222Z.txt`

## Deviations

None recorded.

Restarted episodes (`retried` in `summary.json`): none.

## Results of partition 1 (descriptive; the registered tests use both partitions)

`verified` is the runner's verdict after the episode: the task's target command run against the hidden tests in the episode's workspace. Errors and timeouts stay in the denominator as not passed.

| profile | n | passed | failed | unverified | errors | passed, Wilson 95% | model calls (root / compaction / reviewer) | tool calls (root / reviewer) | prompt tokens | completion tokens | wall s (median / max) |
|---|---|---|---|---|---|---|---|---|---|---|---|
| E0 | 10 | 4 | 6 | 0 | 0 | 0.168–0.687 | 186 / 0 / 0 | 177 / 0 | 1088503 | 9140 | 13.9 / 95.2 |
| E1 | 10 | 4 | 6 | 0 | 0 | 0.168–0.687 | 246 / 0 / 0 | 237 / 0 | 1486824 | 11054 | 17.2 / 103.9 |
| E2 | 10 | 4 | 5 | 1 | 0 | 0.168–0.687 | 142 / 0 / 0 | 116 / 0 | 610770 | 5699 | 18.2 / 49.6 |
| E3 | 10 | 4 | 5 | 1 | 0 | 0.168–0.687 | 343 / 1 / 10 | 318 / 0 | 2854451 | 10754 | 61.5 / 112.5 |

Within-partition pairs (10 tasks each; exact two-sided McNemar on `passed`, recomputed by the checker; shown for completeness, not a registered test):

| pair | left only | right only | p |
|---|---|---|---|
| E0 vs E1 | 0 | 0 | 1 |
| E0 vs E2 | 1 | 1 | 1 |
| E0 vs E3 | 1 | 1 | 1 |
| E1 vs E2 | 1 | 1 | 1 |
| E1 vs E3 | 1 | 1 | 1 |
| E2 vs E3 | 0 | 0 | 1 |

`unverified` episodes (the hidden tests ran, but the grader does not count a result whose workspace changed files outside the task's allowed patch paths, `workloads/coding/verification.ts:155`; reasons from `verification.json`): `parallel-context/E2` (changed_outside_allowed_paths); `parallel-context/E3` (changed_outside_allowed_paths).

Host load recorded by the driver at each invocation (descriptive; correctness and counts do not depend on wall time): `821933fadeb742a794383ba7237d48fe` 2.46, 2.42, 2.54 load, 8 containers; `f2777fe4b4aa4078a9ccc139dc8473c3` 3.16, 3.36, 2.97 load, 8 containers; `b7d95852dc0d4cb9a4c621fb46de2c75` 2.66, 2.93, 2.91 load, 8 containers; `88160ed066944d8bb8624d93ad7e0d0f` 4.28, 3.08, 2.94 load, 8 containers.

Per episode:

| episode | status | terminal | verified | wall s | model calls | tool calls | reviewer invocations | unknown outcomes |
|---|---|---|---|---|---|---|---|---|
| cancelled-slot/E0 | completed | finish | passed | 14.2 | 13 | 12 | 0 | 0 |
| cancelled-slot/E1 | completed | finish | passed | 17.6 | 13 | 12 | 0 | 0 |
| cancelled-slot/E2 | completed | finish | failed | 24.8 | 16 | 13 | 0 | 0 |
| cancelled-slot/E3 | completed | finish | failed | 83.9 | 57 | 53 | 1 | 0 |
| deadline-clock/E0 | completed | finish | passed | 9.7 | 6 | 5 | 0 | 0 |
| deadline-clock/E1 | completed | finish | passed | 11.0 | 6 | 5 | 0 | 0 |
| deadline-clock/E2 | completed | finish | passed | 13.3 | 7 | 5 | 0 | 0 |
| deadline-clock/E3 | completed | finish | passed | 16.2 | 9 | 6 | 1 | 0 |
| idempotency-body/E0 | completed | finish | passed | 13.6 | 11 | 10 | 0 | 0 |
| idempotency-body/E1 | completed | finish | passed | 16.1 | 11 | 10 | 0 | 0 |
| idempotency-body/E2 | completed | finish | passed | 18.1 | 12 | 9 | 0 | 0 |
| idempotency-body/E3 | completed | finish | passed | 21.8 | 14 | 10 | 1 | 0 |
| line-reference/E0 | completed | finish | failed | 35.6 | 43 | 42 | 0 | 0 |
| line-reference/E1 | completed | finish | failed | 47.5 | 45 | 44 | 0 | 0 |
| line-reference/E2 | completed | finish | failed | 19.7 | 13 | 10 | 0 | 0 |
| line-reference/E3 | completed | finish | failed | 70.7 | 48 | 44 | 1 | 0 |
| nested-ranges/E0 | completed | finish | failed | 19.9 | 14 | 13 | 0 | 0 |
| nested-ranges/E1 | completed | finish | failed | 16.9 | 12 | 11 | 0 | 0 |
| nested-ranges/E2 | completed | finish | passed | 16.5 | 9 | 6 | 0 | 0 |
| nested-ranges/E3 | completed | finish | passed | 17.7 | 11 | 7 | 1 | 0 |
| nested-symbols/E0 | completed | finish | failed | 13.2 | 11 | 10 | 0 | 0 |
| nested-symbols/E1 | completed | finish | failed | 85.7 | 57 | 56 | 0 | 0 |
| nested-symbols/E2 | completed | finish | failed | 18.3 | 12 | 10 | 0 | 0 |
| nested-symbols/E3 | completed | finish | failed | 55.1 | 49 | 46 | 1 | 0 |
| parallel-context/E0 | completed | finish | failed | 6.8 | 5 | 4 | 0 | 0 |
| parallel-context/E1 | completed | finish | failed | 7.6 | 5 | 4 | 0 | 0 |
| parallel-context/E2 | completed | finish | unverified | 15.4 | 8 | 5 | 0 | 0 |
| parallel-context/E3 | completed | budget_model | unverified | 112.5 | 61 | 57 | 1 | 0 |
| patch-preflight/E0 | completed | finish | failed | 15.1 | 14 | 13 | 0 | 0 |
| patch-preflight/E1 | completed | finish | failed | 32.4 | 28 | 27 | 0 | 0 |
| patch-preflight/E2 | completed | finish | failed | 20.1 | 12 | 9 | 0 | 0 |
| patch-preflight/E3 | completed | finish | failed | 69.7 | 49 | 45 | 1 | 0 |
| subscriber-acks/E0 | completed | finish | passed | 13.1 | 9 | 8 | 0 | 0 |
| subscriber-acks/E1 | completed | finish | passed | 15.0 | 9 | 8 | 0 | 0 |
| subscriber-acks/E2 | completed | finish | passed | 15.1 | 8 | 6 | 0 | 0 |
| subscriber-acks/E3 | completed | finish | passed | 18.7 | 10 | 7 | 1 | 0 |
| unicode-lookup/E0 | completed | budget_model | failed | 95.2 | 60 | 60 | 0 | 0 |
| unicode-lookup/E1 | completed | budget_model | failed | 103.9 | 60 | 60 | 0 | 0 |
| unicode-lookup/E2 | completed | finish | failed | 49.6 | 45 | 43 | 0 | 0 |
| unicode-lookup/E3 | completed | finish | failed | 67.8 | 46 | 43 | 1 | 0 |

## Read tool outcome

Counted from each episode's root-loop `transcript.jsonl` (the E3 reviewer's calls are not in it), with the same definitions as `../readfix-dry-run/README.md`: *rejected* = the tool result carries an error; *clamped* = success with a returned `end_line` below the requested one; *partial* = the returned content's sha256 differs from the whole-file sha256 in the same result; *no result* = no stored request carries a readable result for the call.

| profile | read_file calls | with bounds | rejected | clamped | partial | whole file | no result | episodes with a rejected read |
|---|---|---|---|---|---|---|---|---|
| E0 | 19 | 0 | 0 | 0 | 0 | 19 | 0 | 0 of 10 |
| E1 | 56 | 0 | 0 | 0 | 0 | 56 | 0 | 0 of 10 |
| E2 | 18 | 0 | 0 | 0 | 0 | 18 | 0 | 0 of 10 |
| E3 | 18 | 0 | 0 | 0 | 0 | 18 | 0 | 0 of 10 |

Rejection errors: none.

## Samples

`samples/<task>-<profile>/` for all 40 episodes, redacted: no held-out task material, no hidden-test material, no model text, file contents or tool arguments. Each holds the terminal row (`row.json`), `host-result.json`, `verification.json` with the runner receipt replaced by its sha256 and length (the full receipt is in the raw output), `checkpoint-usage.json` without the model's final message, and `tool-sequence.json` (tool names per root model response).

## Checks

```sh
/usr/bin/python3 -IB bench/coding/check_runs.py runs --partition 1 --root .
sha256sum -c docs/evidence/coding-ablation/frozen.sha256
set -o pipefail && bash bench/frozen-code-b.sh | diff - docs/evidence/coding-ablation/frozen-code.txt
```

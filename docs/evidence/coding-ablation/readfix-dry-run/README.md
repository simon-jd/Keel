# read_file repair: real-model dev dry run

This dry run checks the `read_file` repair (the runner serves an `end_line` past the last line up to the last line, and every successful result reports `end_line` and `total_lines`; the tool descriptions say so; evidence capture uses the returned range) with the real model before the coding-ablation preregistration. It repeats the published pre-repair dev dry run `dev-20261205d` (`../dry-runs/README.md`) on the repaired tree: the two dev tasks `window-admission` and `retry-header`, each under E0, E1, E2 and E3 (8 episodes). No held-out task and none of the eight write-staleness coding tasks was run. A dry run is not a measurement: none of its results is used as an effect. It gives the preregistration package its per-partition wall-time projection.

`summary.json` passes `/usr/bin/python3 -IB bench/coding/check_runs.py summarize --partition all --population dry-run` recomputed from the raw directories it lists (byte-equal).

| | readfix-1 |
|---|---|
| Raw output | `~/Desktop/holdfast-data/eval/coding-ablation/dry-runs/readfix-1` |
| Git SHA | `f2abc18ff337a3ae72203194bb5e70dd70590b22` |
| Model | Qwen/Qwen3-14B-AWQ (route `qwen3-14b-awq`), revision `31c69efc29464b6bb0aee1398b5a7b50a99340c3` |
| vLLM | 0.17.1+cu130 (local vLLM distribution METADATA) |
| Sampling, budget | temperature 0, seed 0; root loop 60 model calls, 120 tool calls; E3 reviewer budget and invocation limit from `bench/coding/profiles/E3.json` |
| Episode timeout | 1,800 s for every episode (`episode_timeout_s` in `run.json`) |
| Profile sha256 | in `summary.json` (`profile_sha256`); unchanged from dev-20261205d |
| Study runner binary | `54720f5cfbba8fde3e3c2898e9ac7e6ff8f40fe3a665a1f4d746c5b99ebba591` (built from the tree, mode `plain`, config copy `0f57ddc5a40435abc8d8359213e7777bd2ec50da3d0fc6b86a72f09aacf0eea8`; the shared runner (`eb9c79a8702d3cbd…`) was restored afterwards) |
| Frozen code listing | clean, sha256 `be252307432cafb2ee44976a7d1986791b5dbfab305de9abec762f27899311b7` |
| Window (UTC) | 2026-12-08T08:19:52Z – 2026-12-08T08:22:22Z, 1 batch |
| GPU admission | `gpu-admission-readfix-1-1.txt` |

NVIDIA user space: pinned copy 595.99.02 (system has 595.112.07; libcuda sha256 192d4eedb1b39f05), matching the loaded kernel module (the system user space was upgraded without a reboot on 2026-12-04). GPU admission follows the four conditions of the run rules (lock free, only desktop graphics processes on the GPU, at least 19661 MiB free, ports 18000 and 18080 free). The admission files list only those decision fields.

## Command

```sh
python3 scripts/gpu_run.py --local-only --serve-model qwen3-14b-awq --timeout-seconds 7200 -- /usr/bin/python3 -IB bench/coding/run_forge_tasks.py --split dev --profile E0,E1,E2,E3 --partition all --out ~/Desktop/holdfast-data/eval/coding-ablation/dry-runs/readfix-1 --batch-seconds 3500 --summary docs/evidence/coding-ablation/readfix-dry-run/summary.json
```

## Read tool outcome

Counted from each episode's `transcript.jsonl` (root loop; the E3 reviewer's own tool calls are not in the transcript). A call is *rejected* when its tool result carries an error, *clamped* when it succeeded with a result `end_line` below the requested `end_line`, and *partial* when it succeeded and the returned content's sha256 differs from the whole-file sha256 in the same result. *No result* means no stored request carries a readable result for the call (the episode ended first, or every stored copy was replaced by a `[stale: …]` marker).

| episode | run | read_file calls | rejected | rejection errors | clamped | partial | whole file | no result |
|---|---|---|---|---|---|---|---|---|
| retry-header/E0 | dev-20261205d | 10 | 7 | invalid_argument 7 | 0 | 3 | 0 | 0 |
| retry-header/E0 | repaired | 2 | 0 | – | 0 | 0 | 2 | 0 |
| retry-header/E1 | dev-20261205d | 10 | 7 | invalid_argument 7 | 0 | 3 | 0 | 0 |
| retry-header/E1 | repaired | 2 | 0 | – | 0 | 0 | 2 | 0 |
| retry-header/E2 | dev-20261205d | 10 | 7 | invalid_argument 7 | 0 | 3 | 0 | 0 |
| retry-header/E2 | repaired | 2 | 0 | – | 0 | 0 | 2 | 0 |
| retry-header/E3 | dev-20261205d | 10 | 7 | invalid_argument 7 | 0 | 3 | 0 | 0 |
| retry-header/E3 | repaired | 2 | 0 | – | 0 | 0 | 2 | 0 |
| window-admission/E0 | dev-20261205d | 2 | 0 | – | 0 | 0 | 2 | 0 |
| window-admission/E0 | repaired | 2 | 0 | – | 0 | 0 | 2 | 0 |
| window-admission/E1 | dev-20261205d | 2 | 0 | – | 0 | 0 | 2 | 0 |
| window-admission/E1 | repaired | 2 | 0 | – | 0 | 0 | 2 | 0 |
| window-admission/E2 | dev-20261205d | 5 | 3 | invalid_argument 3 | 0 | 2 | 0 | 0 |
| window-admission/E2 | repaired | 1 | 0 | – | 0 | 0 | 1 | 0 |
| window-admission/E3 | dev-20261205d | 5 | 3 | invalid_argument 3 | 0 | 2 | 0 | 0 |
| window-admission/E3 | repaired | 1 | 0 | – | 0 | 0 | 1 | 0 |

| run | read_file calls | rejected | clamped | partial | whole file | no result | episodes with a rejected read |
|---|---|---|---|---|---|---|---|
| dev-20261205d | 54 | 34 | 0 | 16 | 4 | 0 | 6 of 8 |
| repaired | 14 | 0 | 0 | 0 | 14 | 0 | 0 of 8 |

No read in the repaired run asked for an `end_line` past the last line (every read omitted both bounds), so the clamp itself was not exercised by the model here; the Go and workload tests cover it. Each of the 14 reads returned the whole file.

Verified passed: 0 of 8 episodes before the repair, 6 of 8 after it. With two dev tasks and one episode per task and profile, this only shows that the read tool no longer blocks the dev tasks; it is not an effect estimate of the repair or of any profile.

## Per profile

Wall time is the episode host's wall time from start to terminal row, including verification and, for E3, the reviewer's model calls.

| profile | run | episodes | passed | failed | unverified | errors | wall s mean | wall s max | model calls mean (root + reviewer) | tool calls mean (root) | reviewer invocations | unreviewed admits |
|---|---|---|---|---|---|---|---|---|---|---|---|---|
| E0 | dev-20261205d | 2 | 0 | 2 | 0 | 0 | 19.1 | 22.2 | 17.0 (17.0 + 0.0) | 16.0 | 0 | 0 |
| E0 | repaired | 2 | 1 | 1 | 0 | 0 | 15.9 | 21.7 | 14.0 (14.0 + 0.0) | 13.0 | 0 | 0 |
| E1 | dev-20261205d | 2 | 0 | 2 | 0 | 0 | 20.7 | 21.8 | 17.0 (17.0 + 0.0) | 16.0 | 0 | 0 |
| E1 | repaired | 2 | 1 | 1 | 0 | 0 | 18.8 | 26.7 | 14.0 (14.0 + 0.0) | 13.0 | 0 | 0 |
| E2 | dev-20261205d | 2 | 0 | 2 | 0 | 0 | 20.4 | 20.6 | 14.0 (14.0 + 0.0) | 12.0 | 0 | 0 |
| E2 | repaired | 2 | 2 | 0 | 0 | 0 | 15.7 | 19.3 | 9.5 (9.5 + 0.0) | 6.5 | 0 | 0 |
| E3 | dev-20261205d | 2 | 0 | 2 | 0 | 0 | 47.3 | 59.9 | 40.0 (39.0 + 1.0) | 37.0 | 2 | 0 |
| E3 | repaired | 2 | 2 | 0 | 0 | 0 | 19.8 | 23.8 | 11.5 (10.5 + 1.0) | 7.5 | 2 | 0 |

## Per episode

| episode | run | status | verified | cause | wall s | model calls root / reviewer / total | tool calls root | prompt / completion tokens | unknown outcomes |
|---|---|---|---|---|---|---|---|---|---|
| retry-header/E0 | dev-20261205d | completed | failed |  | 16.0 | 14 / 0 / 14 | 13 | 22840 / 638 | 0 |
| retry-header/E0 | repaired | completed | passed |  | 10.0 | 6 / 0 / 6 | 5 | 9535 / 339 | 0 |
| retry-header/E1 | dev-20261205d | completed | failed |  | 19.7 | 14 / 0 / 14 | 13 | 22493 / 672 | 0 |
| retry-header/E1 | repaired | completed | passed |  | 10.9 | 6 / 0 / 6 | 5 | 9238 / 337 | 0 |
| retry-header/E2 | dev-20261205d | completed | failed |  | 20.6 | 14 / 0 / 14 | 13 | 25572 / 662 | 0 |
| retry-header/E2 | repaired | completed | passed |  | 12.0 | 8 / 0 / 8 | 5 | 14486 / 386 | 0 |
| retry-header/E3 | dev-20261205d | completed | failed |  | 34.8 | 25 / 1 / 26 | 24 | 82385 / 1297 | 0 |
| retry-header/E3 | repaired | completed | passed |  | 15.8 | 9 / 1 / 10 | 6 | 18234 / 608 | 0 |
| window-admission/E0 | dev-20261205d | completed | failed |  | 22.2 | 20 / 0 / 20 | 19 | 36993 / 991 | 0 |
| window-admission/E0 | repaired | completed | failed |  | 21.7 | 22 / 0 / 22 | 21 | 42684 / 908 | 0 |
| window-admission/E1 | dev-20261205d | completed | failed |  | 21.8 | 20 / 0 / 20 | 19 | 37003 / 503 | 0 |
| window-admission/E1 | repaired | completed | failed |  | 26.7 | 22 / 0 / 22 | 21 | 42699 / 882 | 0 |
| window-admission/E2 | dev-20261205d | completed | failed |  | 20.3 | 14 / 0 / 14 | 11 | 25926 / 733 | 0 |
| window-admission/E2 | repaired | completed | passed |  | 19.3 | 11 / 0 / 11 | 8 | 20591 / 881 | 0 |
| window-admission/E3 | dev-20261205d | completed | failed |  | 59.9 | 53 / 1 / 54 | 50 | 444374 / 1433 | 0 |
| window-admission/E3 | repaired | completed | passed |  | 23.8 | 12 / 1 / 13 | 9 | 25068 / 1220 | 0 |

## Wall-time projection per partition

A partition has 40 episodes (10 held-out tasks × E0–E3). Episodes run one after another. An episode starts only when its batch still has a full window left: timeout 1,800 s + host grace 30 s + cleanup 45 s = 1,875 s, and a batch is at most 3,500 s.

| basis | per episode | per partition (episodes only) |
|---|---|---|
| mean wall time per profile in this run (E0 15.9 s, E1 18.8 s, E2 15.7 s, E3 19.8 s), 10 episodes per profile | – | 701.0 s = 0.19 h |
| largest observed episode (window-admission/E1, 26.7 s) for all 40 | 26.7 s | 1066.3 s = 0.30 h |
| every episode runs to the 1,800 s timeout plus the 30 s grace | 1,830 s | 73,200 s = 20.33 h |

In the timeout case only one episode fits a 3,500 s batch (1,875 s window), so a partition needs 40 batches, and each batch adds its model-server start-up and runner setup on top of the episode time. Driver overhead in this run (invocation window from `run.json` minus the sum of its episodes' wall times): 2026-12-08T08:19:52Z: 9.8 s; the invocation window starts after the model server is up. The whole `gpu_run.py` batch, including model-server start-up and shutdown, ran readfix-1: 2026-12-08T08:19:21Z – 2026-12-08T08:22:23Z.

These figures are descriptive. They come from two dev tasks; held-out tasks can need more model calls. The preregistration applies its own projection rule to them.

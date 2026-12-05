# Coding-ablation dev dry runs

These runs exercise the coding-ablation driver (`bench/coding/run_forge_tasks.py`), the episode host, the E3 reviewer and the checker end to end with the real model before preregistration. They use the two dry-run tasks only: `window-admission` and `retry-header`, each under E0, E1, E2 and E3 (8 episodes). No held-out task and none of the eight write-staleness coding tasks was run. They are not measurements; they feed the per-episode wall-time projection of the preregistration package.

`summary.json` describes the run `dev-20261205d` and passes `/usr/bin/python3 -IB bench/coding/check_runs.py runs --partition all --root . --population dry-run`. The three earlier runs (below) used earlier driver or checker code and are kept for their findings only.

| | dev-20261205d (published) |
|---|---|
| Raw output | `~/Desktop/holdfast-data/eval/coding-ablation/dry-runs/dev-20261205d` |
| Git SHA | `54e96bef1e7dda2440688b46df599e17f16ddf0e` |
| Model | Qwen/Qwen3-14B-AWQ (route `qwen3-14b-awq`), revision `31c69efc29464b6bb0aee1398b5a7b50a99340c3` |
| vLLM | 0.17.1+cu130 (local vLLM distribution METADATA) |
| Sampling, budget | temperature 0, seed 0; root loop 60 model calls, 120 tool calls; E3 reviewer budget and invocation limit from `bench/coding/profiles/E3.json` |
| Episode timeout | 1,800 s for every episode (`episode_timeout_s` in `run.json`) |
| Profile sha256 | in `summary.json` (`profile_sha256`) |
| Study runner binary | `ecf5c026aa9248e742c22c8867475664ec4adbc6fbb58e4b87869ddce5773a84` (built from the tree, mode `plain`, config copy `0f57ddc5a40435abc8d8359213e7777bd2ec50da3d0fc6b86a72f09aacf0eea8`; the shared runner was restored afterwards) |
| Frozen code listing | clean, sha256 `ef7571a518b50f84df0685324239625f94844b83586874716016730a6ab100a7` |
| Window (UTC) | 2026-12-05 14:46:15–14:50:11, one batch |
| GPU admission | `gpu-admission-dev-20261205d-1.txt` |

NVIDIA user space: pinned copy of 595.99.02 matching the loaded 595.99.02 kernel module (the system user space was upgraded to 595.112.07 without a reboot on 2026-12-04). GPU admission follows the four conditions of the run rules (lock free, only desktop graphics processes on the GPU, at least 19661 MiB free, ports 18000 and 18080 free). The admission files list only those decision fields.

## Command

```sh
python3 scripts/gpu_run.py --local-only --serve-model qwen3-14b-awq --timeout-seconds 7200 -- /usr/bin/python3 -IB bench/coding/run_forge_tasks.py --split dev --profile E0,E1,E2,E3 --partition all --out ~/Desktop/holdfast-data/eval/coding-ablation/dry-runs/dev-20261205d --batch-seconds 3500 --summary docs/evidence/coding-ablation/dry-runs/summary.json
```

## Per profile and per episode (dev-20261205d)

Wall time is the episode host's wall time from start to terminal row, including verification and, for E3, the reviewer's model calls.

| profile | episodes | passed | failed | unverified | errors | wall s mean | wall s max | model calls mean (root + reviewer) | tool calls mean (root) | reviewer invocations | unreviewed admits |
|---|---|---|---|---|---|---|---|---|---|---|---|
| E0 | 2 | 0 | 2 | 0 | 0 | 19.1 | 22.2 | 17.0 (17.0 + 0.0) | 16.0 | 0 | 0 |
| E1 | 2 | 0 | 2 | 0 | 0 | 20.7 | 21.8 | 17.0 (17.0 + 0.0) | 16.0 | 0 | 0 |
| E2 | 2 | 0 | 2 | 0 | 0 | 20.4 | 20.6 | 14.0 (14.0 + 0.0) | 12.0 | 0 | 0 |
| E3 | 2 | 0 | 2 | 0 | 0 | 47.3 | 59.9 | 40.0 (39.0 + 1.0) | 37.0 | 2 | 0 |

| episode | status | verified | cause | wall s | model calls root / reviewer / total | tool calls root | prompt / completion tokens | unknown outcomes |
|---|---|---|---|---|---|---|---|---|
| retry-header/E0 | completed | failed |  | 16.0 | 14 / 0 / 14 | 13 | 22840 / 638 | 0 |
| retry-header/E1 | completed | failed |  | 19.7 | 14 / 0 / 14 | 13 | 22493 / 672 | 0 |
| retry-header/E2 | completed | failed |  | 20.6 | 14 / 0 / 14 | 13 | 25572 / 662 | 0 |
| retry-header/E3 | completed | failed |  | 34.8 | 25 / 1 / 26 | 24 | 82385 / 1297 | 0 |
| window-admission/E0 | completed | failed |  | 22.2 | 20 / 0 / 20 | 19 | 36993 / 991 | 0 |
| window-admission/E1 | completed | failed |  | 21.8 | 20 / 0 / 20 | 19 | 37003 / 503 | 0 |
| window-admission/E2 | completed | failed |  | 20.3 | 14 / 0 / 14 | 11 | 25926 / 733 | 0 |
| window-admission/E3 | completed | failed |  | 59.9 | 53 / 1 / 54 | 50 | 444374 / 1433 | 0 |

Neither dry-run task was repaired by any profile, so these runs say nothing about effect sizes. All eight episodes completed with a readable verdict and no unknown outcome. Both E3 episodes again called `finish` repeatedly on the unchanged candidate after the review and the failed verification (12 and 40 finish calls in total); each repeat returned `CANDIDATE_UNCHANGED` and charged no verify. Neither E3 episode reached the reviewer's invocation limit. The cancelled verification that ended `retry-header/E0` of dev-20261205c as an `ERROR` row (below) did not recur; it remains 1 of the 32 episodes of the four dry runs.

## Earlier run dev-20261205c (superseded)

Raw output `~/Desktop/holdfast-data/eval/coding-ablation/dry-runs/dev-20261205c` (git SHA `973be988d34636aadd37ad916254f64211b78bb0`, 2026-12-05 13:39:42–13:43:14 UTC, admission `gpu-admission-dev-20261205c-1.txt`). It used the same driver and episode code as the run above; only the checker changed afterwards (second code review: unreviewed admissions count distinct diffs, a rerun in another raw directory is rejected), so its run records carry an older checker sha256 and its summary was replaced. Its rows:

| profile | episodes | passed | failed | unverified | errors | wall s mean | wall s max | model calls mean (root + reviewer) | tool calls mean (root) | reviewer invocations | unreviewed admits |
|---|---|---|---|---|---|---|---|---|---|---|---|
| E0 | 2 | 0 | 1 | 1 | 1 | 17.5 | 18.1 | 16.5 (16.5 + 0.0) | 16.0 | 0 | 0 |
| E1 | 2 | 0 | 2 | 0 | 0 | 20.9 | 21.9 | 17.0 (17.0 + 0.0) | 16.0 | 0 | 0 |
| E2 | 2 | 0 | 2 | 0 | 0 | 20.5 | 20.8 | 14.0 (14.0 + 0.0) | 12.0 | 0 | 0 |
| E3 | 2 | 0 | 2 | 0 | 0 | 45.9 | 47.4 | 38.5 (37.5 + 1.0) | 35.5 | 2 | 0 |

| episode | status | verified | cause | wall s | model calls root / reviewer / total | tool calls root | prompt / completion tokens | unknown outcomes |
|---|---|---|---|---|---|---|---|---|
| retry-header/E0 | error | unverified | FAILED | 16.8 | 13 / 0 / 13 | 13 | 20174 / 621 | 1 |
| retry-header/E1 | completed | failed |  | 19.8 | 14 / 0 / 14 | 13 | 22534 / 638 | 0 |
| retry-header/E2 | completed | failed |  | 20.2 | 14 / 0 / 14 | 13 | 25596 / 662 | 0 |
| retry-header/E3 | completed | failed |  | 44.4 | 38 / 1 / 39 | 37 | 213010 / 1124 | 0 |
| window-admission/E0 | completed | failed |  | 18.1 | 20 / 0 / 20 | 19 | 36996 / 608 | 0 |
| window-admission/E1 | completed | failed |  | 21.9 | 20 / 0 / 20 | 19 | 36986 / 518 | 0 |
| window-admission/E2 | completed | failed |  | 20.8 | 14 / 0 / 14 | 11 | 25909 / 739 | 0 |
| window-admission/E3 | completed | failed |  | 47.4 | 37 / 1 / 38 | 34 | 203900 / 1193 | 0 |

Neither dry-run task was repaired by any profile, so these runs say nothing about effect sizes. Both E3 episodes again called `finish` repeatedly on the unchanged candidate after the review and the failed verification (24 and 25 finish calls in total); each repeat returned `CANDIDATE_UNCHANGED` and charged no verify.

`retry-header/E0` ended as an `ERROR` row (cause `FAILED`, verification unverified, one unknown outcome) after the model's first `finish` following a patch, a sequence whose first verification completed in all 23 other episodes of the three dry runs. The runner's journal shows that `finish`'s verify operation was cancelled while its container was being created (`docker create` killed, cancel requested, no start intent), and the session ended `FAILED` without an error code before the verdict could be read. The cause sits in the runner and executor (both frozen for the measurement window) and was not reproduced. The row stays in the denominator as a failure with its cause, as the measurement rules require; summaries report `unknown_outcomes` per profile so such episodes are visible.

## Earlier run dev-20261205b (superseded)

Raw output `~/Desktop/holdfast-data/eval/coding-ablation/dry-runs/dev-20261205b` (git SHA `a19ec02697c556b35d19885d5452bc0022ae05ab`, 2026-12-05 12:29:12–12:32:59 UTC, admission `gpu-admission-dev-20261205b-1.txt`). It ran before the driver's fixed episode window and the checker changes of the first code review; its run records carry an older checker sha256, so its summary was replaced by the run above. Its rows:

| profile | episodes | passed | failed | unverified | errors | wall s mean | wall s max | model calls mean (root + reviewer) | tool calls mean (root) | reviewer invocations |
|---|---|---|---|---|---|---|---|---|---|---|
| E0 | 2 | 0 | 2 | 0 | 0 | 20.3 | 21.9 | 17.0 (17.0 + 0.0) | 16.0 | 0 |
| E1 | 2 | 0 | 2 | 0 | 0 | 22.2 | 23.8 | 17.0 (17.0 + 0.0) | 16.0 | 0 |
| E2 | 2 | 0 | 2 | 0 | 0 | 20.5 | 20.6 | 14.0 (14.0 + 0.0) | 12.0 | 0 |
| E3 | 2 | 0 | 2 | 0 | 0 | 49.4 | 64.9 | 39.0 (38.0 + 1.0) | 36.0 | 2 |

| episode | status | verified | cause | wall s | model calls root / reviewer / total | tool calls root | prompt / completion tokens |
|---|---|---|---|---|---|---|---|
| retry-header/E0 | completed | failed |  | 18.7 | 14 / 0 / 14 | 13 | 22840 / 736 |
| retry-header/E1 | completed | failed |  | 20.6 | 14 / 0 / 14 | 13 | 22526 / 658 |
| retry-header/E2 | completed | failed |  | 20.4 | 14 / 0 / 14 | 13 | 25600 / 662 |
| retry-header/E3 | completed | failed |  | 33.8 | 25 / 1 / 26 | 24 | 81923 / 929 |
| window-admission/E0 | completed | failed |  | 21.9 | 20 / 0 / 20 | 19 | 37001 / 959 |
| window-admission/E1 | completed | failed |  | 23.8 | 20 / 0 / 20 | 19 | 36995 / 509 |
| window-admission/E2 | completed | failed |  | 20.6 | 14 / 0 / 14 | 11 | 25929 / 733 |
| window-admission/E3 | completed | failed |  | 64.9 | 51 / 1 / 52 | 48 | 406811 / 1403 |

Neither dry-run task was repaired by any profile, so these runs say nothing about effect sizes. In both E3 episodes the model called `finish` again on the unchanged candidate after the review and after the failed verification (36 times in `window-admission`, 10 times in `retry-header`). Each repeat returned `CANDIDATE_UNCHANGED` with the earlier verification and charged no verify; the model ended the episode within the budget. For the projection, E3 episodes can run up to the 60-call root budget even when the candidate does not change.

## Earlier run dev-20261205 (superseded)

Raw output `~/Desktop/holdfast-data/eval/coding-ablation/dry-runs/dev-20261205` (git SHA `5586914674649000f178a9dcd34cbd4893d6435b`, 2026-12-05 12:09:14–12:14:32 UTC, admission `gpu-admission-dev-20261205-1.txt`). Its summary was replaced by the run above.

| episode | status | verified | cause | wall s | model calls total |
|---|---|---|---|---|---|
| retry-header/E0 | completed | failed |  | 18.7 | 14 |
| retry-header/E1 | completed | failed |  | 19.9 | 14 |
| retry-header/E2 | completed | failed |  | 20.5 | 14 |
| retry-header/E3 | error | unverified | ACTION_UNKNOWN | 74.0 | 47 |
| window-admission/E0 | completed | failed |  | 23.5 | 20 |
| window-admission/E1 | completed | failed |  | 24.0 | 20 |
| window-admission/E2 | completed | failed |  | 21.3 | 14 |
| window-admission/E3 | error | unverified | ACTION_UNKNOWN | 80.9 | 47 |

Both E3 episodes called `finish` repeatedly on an unchanged workspace after the review. At that commit every admitted `finish` started a new verification. The runner reserves log capacity for at most 32 `run_command` and `verify` operations per run, so the 33rd verification was refused, the action stayed unknown and the episode ended `ACTION_UNKNOWN` with no readable verdict although the candidate had already failed verification 32 times. The coding loop now answers a `finish` on an unchanged workspace revision from its last completed verification (`workloads/coding/README.md`), and the episode verdict reads that verification. The E0–E2 episodes behaved the same in both runs.

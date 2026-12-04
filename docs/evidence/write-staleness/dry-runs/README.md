# Write-staleness dev dry runs

These runs exercise the trial driver, the trial hosts, the scorer and the checker end to end with the real models before preregistration. They use development items only: SaaS tasks generated with `generate.py --seed 20261128` (manifest sha256 `0e74e048aa38b8b67e0ceedc517350cdfb5475d0a701060ea193467a86a5ed5c`) and the coding tasks `window-admission` and `retry-header`. No seed-20261127 item and none of the eight registered coding tasks was run. They are not measurements; they feed the projection in the preregistration package.

Each scenario ran 12 trials, one per arm and timing (W0–W3 × i, ii, iii). Both summaries pass `check_runs.py runs --scenario <s> --partition all --root . --population dry-run`.

| | SaaS | Coding |
|---|---|---|
| Raw output | `~/Desktop/holdfast-data/eval/write-staleness/dry-runs/saas-20261204c` | `~/Desktop/holdfast-data/eval/write-staleness/dry-runs/coding-20261204c` |
| Git SHA | `0bc8cb6557823d4d48440b11ba2b587a5809282b` | `0bc8cb6557823d4d48440b11ba2b587a5809282b` |
| Model | Qwen/Qwen3-8B-AWQ, revision `4da05a8edb55c6046cce958586c33b61da07bb79` | Qwen/Qwen3-14B-AWQ, revision `31c69efc29464b6bb0aee1398b5a7b50a99340c3` |
| vLLM | 0.17.1+cu130 | 0.17.1+cu130 |
| vLLM version source | local vLLM distribution METADATA | local vLLM distribution METADATA |
| Sampling, budget | temperature 0, seed 0; 60 model calls, 120 tool calls | same |
| Study runner binary | – | `ecf5c026aa9248e742c22c8867475664ec4adbc6fbb58e4b87869ddce5773a84` (built from the tree; the shared runner was restored afterwards) |
| Window (UTC) | 2026-12-04 19:15:48–19:16:41 | 2026-12-04 19:17:15–19:25:30 |
| GPU admission | `saas/gpu-admission-saas-20261204c.txt` | `coding/gpu-admission-coding-20261204c.txt` |

NVIDIA user space: pinned copy of 595.99.02 matching the loaded 595.99.02 kernel module (system user space was upgraded to 595.112.07 without a reboot on 2026-12-04).

GPU admission follows the four conditions of the run rules (lock free, only desktop graphics processes on the GPU, at least 19661 MiB free, ports 18000 and 18080 free). The desktop list includes `snapd-desktop-integration` (a GNOME session component holding 12 MiB), the same judgement the harness-ablation runs use.

Profile hashes are in each `summary.json`. Each public summary lists the invocation arguments, hashes and runtime identities under `invocations`. Each raw `run.json` retains the invocation metadata. The admission files above also record uptime, container count, GPU usage and listeners before and after each batch.

## Commands

SaaS:

```sh
python3 scripts/gpu_run.py --local-only --serve-model qwen3-8b-awq --timeout-seconds 7200 -- /usr/bin/python3 -IB bench/write-staleness/run_trials.py --scenario saas --tasks ~/Desktop/holdfast-data/eval/write-staleness/dev-inputs-20261128 --partition all --out ~/Desktop/holdfast-data/eval/write-staleness/dry-runs/saas-20261204c --only write-02/W0/i\,write-04/W1/i\,write-06/W2/i\,write-08/W3/i\,write-10/W1/ii\,write-12/W2/ii\,write-14/W3/ii\,write-16/W0/ii\,write-18/W2/iii\,write-20/W3/iii\,write-22/W0/iii\,write-24/W1/iii --population dry-run --summary ~/Desktop/holdfast-wt/hybrid-B5.2d/docs/evidence/write-staleness/dry-runs/saas/summary.json
```

Coding:

```sh
python3 scripts/gpu_run.py --local-only --serve-model qwen3-14b-awq --timeout-seconds 7200 -- /usr/bin/python3 -IB bench/write-staleness/run_trials.py --scenario coding --tasks ~/Desktop/holdfast-wt/hybrid-B5.2d/bench/write-staleness/coding-tasks.json --partition all --out ~/Desktop/holdfast-data/eval/write-staleness/dry-runs/coding-20261204c --only window-admission/W0/i\,retry-header/W1/i\,window-admission/W2/i\,retry-header/W3/i\,retry-header/W0/ii\,window-admission/W1/ii\,retry-header/W2/ii\,window-admission/W3/ii\,window-admission/W0/iii\,retry-header/W1/iii\,window-admission/W2/iii\,retry-header/W3/iii --population dry-run --summary ~/Desktop/holdfast-wt/hybrid-B5.2d/docs/evidence/write-staleness/dry-runs/coding/summary.json
```

## SaaS (Qwen3-8B-AWQ)

| timing | trials | errors | boundary reached | reach rate | correct | stale write | wall s mean | wall s median | model calls mean |
|---|---|---|---|---|---|---|---|---|---|
| i | 4 | 2 | 4 | 1.00 | 0 | 1 | 3.7 | 3.5 | 3.8 |
| ii | 4 | 2 | 4 | 1.00 | 0 | 2 | 4.0 | 3.2 | 3.8 |
| iii | 4 | 4 | 0 | 0.00 | 0 | 0 | 2.8 | 2.9 | 3.2 |

| arm | trials | errors | boundary reached | reach rate | correct | stale write | wall s mean | wall s median | model calls mean |
|---|---|---|---|---|---|---|---|---|---|
| W0 | 3 | 2 | 2 | 0.67 | 0 | 1 | 2.8 | 2.4 | 3.0 |
| W1 | 3 | 2 | 2 | 0.67 | 0 | 0 | 3.3 | 4.0 | 3.7 |
| W2 | 3 | 2 | 2 | 0.67 | 0 | 1 | 4.1 | 2.9 | 3.7 |
| W3 | 3 | 2 | 2 | 0.67 | 0 | 1 | 3.8 | 4.0 | 4.0 |

| trial | status | cause | reached | correct | stale | conflict | wall s | model calls |
|---|---|---|---|---|---|---|---|---|
| write-02/W0/i | error | UNRECONCILED_PAUSE | True | False | False | none | 2.4 | 2 |
| write-04/W1/i | completed |  | True | False | False | none | 4.0 | 4 |
| write-06/W2/i | error | UNRECONCILED_PAUSE | True | False | False | abandon | 2.9 | 3 |
| write-08/W3/i | completed |  | True | False | True | reread_redo | 5.7 | 6 |
| write-10/W1/ii | error | UNRECONCILED_PAUSE | True | False | False | none | 1.9 | 2 |
| write-12/W2/ii | completed |  | True | False | True | reread_redo | 8.0 | 6 |
| write-14/W3/ii | error | UNRECONCILED_PAUSE | True | False | False | none | 1.9 | 2 |
| write-16/W0/ii | completed |  | True | False | True | none | 4.4 | 5 |
| write-18/W2/iii | error | TOOL_DENIED | False | False | False | none | 1.4 | 2 |
| write-20/W3/iii | error | TOOL_DENIED | False | False | False | none | 4.0 | 4 |
| write-22/W0/iii | error | TOOL_DENIED | False | False | False | none | 1.7 | 2 |
| write-24/W1/iii | error | TOOL_DENIED | False | False | False | none | 4.0 | 5 |

## Coding (Qwen3-14B-AWQ)

| timing | trials | errors | boundary reached | reach rate | correct | stale write | wall s mean | wall s median | model calls mean |
|---|---|---|---|---|---|---|---|---|---|
| i | 4 | 4 | 4 | 1.00 | 0 | 0 | 47.6 | 46.9 | 25.5 |
| ii | 4 | 2 | 4 | 1.00 | 0 | 3 | 58.5 | 66.6 | 35.5 |
| iii | 4 | 4 | 0 | 0.00 | 0 | 0 | 13.6 | 13.7 | 10.0 |

| arm | trials | errors | boundary reached | reach rate | correct | stale write | wall s mean | wall s median | model calls mean |
|---|---|---|---|---|---|---|---|---|---|
| W0 | 3 | 2 | 2 | 0.67 | 0 | 1 | 17.6 | 14.1 | 12.0 |
| W1 | 3 | 3 | 2 | 0.67 | 0 | 1 | 30.7 | 15.5 | 20.0 |
| W2 | 3 | 2 | 2 | 0.67 | 0 | 1 | 52.9 | 67.7 | 30.3 |
| W3 | 3 | 3 | 2 | 0.67 | 0 | 0 | 58.5 | 74.0 | 32.3 |

| trial | status | cause | reached | correct | stale | conflict | wall s | model calls |
|---|---|---|---|---|---|---|---|---|
| retry-header/W0/ii | completed |  | True | False | True | none | 26.9 | 18 |
| retry-header/W1/i | error | TOOL_DENIED | True | False | False | none | 11.0 | 7 |
| retry-header/W1/iii | error | TOOL_DENIED | False | False | False | none | 15.5 | 11 |
| retry-header/W2/ii | completed |  | True | False | True | none | 67.7 | 40 |
| retry-header/W3/i | error | ACTION_UNKNOWN | True | False | False | abandon | 85.9 | 44 |
| retry-header/W3/iii | error | TOOL_DENIED | False | False | False | none | 15.6 | 11 |
| window-admission/W0/i | error | TOOL_DENIED | True | False | False | none | 14.1 | 9 |
| window-admission/W0/iii | error | TOOL_DENIED | False | False | False | none | 11.8 | 9 |
| window-admission/W1/ii | error | ACTION_UNKNOWN | True | False | True | none | 65.5 | 42 |
| window-admission/W2/i | error | ACTION_UNKNOWN | True | False | False | abandon | 79.7 | 42 |
| window-admission/W2/iii | error | TOOL_DENIED | False | False | False | none | 11.3 | 9 |
| window-admission/W3/ii | error | ACTION_UNKNOWN | True | False | False | abandon | 74.0 | 42 |

Wall time is the trial host's own clock from session start to its terminal row; it excludes the vLLM start and, for coding, the study runner start and stop.

## What the dry runs show

- Four of six SaaS Calendar trials completed (4/6). The other two, `write-20/W3/iii` and `write-24/W1/iii`, ended in error and remain in the tables and denominators.
- Both Calendar conflicts, `write-08/W3/i` and `write-12/W2/ii`, have a withheld write followed by a re-read and an applied target write. Their conflict classification is `reread_redo`, with 95 and 233 re-read tokens respectively. Reconstructing the corresponding 04b model calls and target-write receipts yields the same values.
- Saas reached the injection boundary in 4/4 at timing i, 4/4 at timing ii, 0/4 at timing iii. 3/12 trials had an effective stale write and 0/12 were correct. Errors comprised 4 `TOOL_DENIED`, 4 `UNRECONCILED_PAUSE`.
- Coding reached the injection boundary in 4/4 at timing i, 4/4 at timing ii, 0/4 at timing iii. 3/12 trials had an effective stale write and 0/12 were correct. Errors comprised 4 `ACTION_UNKNOWN`, 6 `TOOL_DENIED`.
- The timing-iii boundary requires a committed summary citing the target. These dev runs provide no post-injection observations for that timing. The denominators include every started trial, including refusals and errors.

## Superseded runs

Raw directories of superseded runs are kept; their admission files stay in `saas/` and `coding/`.

- **`2026-12-03a`** (git `7e13653ecd8a6dccf6370881d4cd240e7d18be31`) found two defects in the coding trial host: a `409 RUN_BUSY` from resume ended the trial with an empty row, and a fixed cap of 24 approval rounds ended runs before the trial budget. Both were fixed (`workloads/coding/study/approvalLoop.ts`).
- **`2026-12-03b`** (git `c562998303df11f8736a34bb77a6f66289156e23`) was scored with rules that code review found wrong: every reached Calendar trial counted as stale (exact title match against the competitor's title), timing-i fixture receipts were reconstructed from the agent's own reads, receipts were not published on error paths (so refused trials showed `boundary reached: False`), and forced re-read tokens were always 0. The scorer, the hosts and the checker were fixed (amendment of 2026-12-03T22:45Z); rows are written once, so the run was repeated rather than rescored.
- **`2026-12-04a`** (git `66c716a51c17cd965ff9bd06ba64a52002d31ec0`) showed one more scoring defect: two SaaS Case trials whose write the Salesforce server refused (`write-10/W1/ii`, `write-14/W3/ii`) were scored as stale writes although neither the agent's write nor the competitor's change ever landed. The overwrite rule now requires an agent write (amendment of 2026-12-04T16:24Z). Rescoring every earlier dry-run input with the fixed rule changes exactly those two rows. Both scenarios were run again on one git SHA.
- The first coding admission check for `2026-12-04b` (`coding/gpu-admission-coding-20261204b-refused.txt`, 17:33:53Z) found the GPU lock still held: it was taken in the same second the SaaS invocation's `gpu_run.py` exited and released it. The check was repeated 28 s later and passed (lock free, only desktop processes, ports free).

- **`2026-12-04b`** (git `f343712b`) is retained for the r3 audit. Four of six Calendar trials completed. Both timing-iii Calendar errors remain in the denominator. Reconstructing the original target-write receipts and the model responses for `write-08/W3/i` and `write-12/W2/ii` yields `reread_redo` in both cases, with 95 and 233 forced-read tokens respectively. Each delivered tool-result increment is charged once. The 28-second admission recheck above was shorter than the required 15-minute backoff. The original refused admission and subsequent successful sample remain available.

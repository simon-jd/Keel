# Write-staleness dev dry runs

These runs exercise the trial driver, the trial hosts, the scorer and the checker end to end with the real models before preregistration. They use development items only: SaaS tasks generated with `generate.py --seed 20261128` (manifest sha256 `0e74e048aa38b8b67e0ceedc517350cdfb5475d0a701060ea193467a86a5ed5c`) and the coding tasks `window-admission` and `retry-header`. No seed-20261127 item and none of the eight registered coding tasks was run. They are not measurements; they feed the projection in the preregistration package.

Each scenario ran 12 trials, one per arm and timing (W0–W3 × i, ii, iii). Both summaries pass `check_runs.py runs --scenario <s> --partition all --root . --population dry-run`.

| | SaaS | Coding |
|---|---|---|
| Raw output | `~/Desktop/holdfast-data/eval/write-staleness/dry-runs/saas-20261204e` | `~/Desktop/holdfast-data/eval/write-staleness/dry-runs/coding-20261204e` |
| Git SHA | `2d7b15be528d9109f20b4be8e38a0a0949faf345` | `2d7b15be528d9109f20b4be8e38a0a0949faf345` |
| Model | Qwen/Qwen3-8B-AWQ, revision `4da05a8edb55c6046cce958586c33b61da07bb79` | Qwen/Qwen3-14B-AWQ, revision `31c69efc29464b6bb0aee1398b5a7b50a99340c3` |
| vLLM | 0.17.1+cu130 | 0.17.1+cu130 |
| vLLM version source | local vLLM distribution METADATA | local vLLM distribution METADATA |
| Sampling, budget | temperature 0, seed 0; 60 model calls, 120 tool calls | same |
| Study runner binary | – | `ecf5c026aa9248e742c22c8867475664ec4adbc6fbb58e4b87869ddce5773a84` (built from the tree; the shared runner was restored afterwards) |
| Window (UTC) | 2026-12-04 20:42:20–20:42:29<br>2026-12-04 20:50:39–20:51:22 | 2026-12-04 20:51:51–20:56:49 |
| GPU admission | `saas/gpu-admission-saas-20261204e.txt` and `saas/gpu-admission-saas-20261204e-resume1.txt` | `coding/gpu-admission-coding-20261204e.txt` |

NVIDIA user space: pinned copy of 595.99.02 matching the loaded 595.99.02 kernel module (system user space was upgraded to 595.112.07 without a reboot on 2026-12-04).

GPU admission follows the four conditions of the run rules (lock free, only desktop graphics processes on the GPU, at least 19661 MiB free, ports 18000 and 18080 free). The desktop list includes `snapd-desktop-integration` (a GNOME session component holding 12 MiB), the same judgement the harness-ablation runs use.

Profile hashes are in each `summary.json`. Each public summary lists the invocation arguments, hashes and runtime identities under `invocations`. Each raw `run.json` retains the invocation metadata. The admission files above also record uptime, container count, GPU usage and listeners before and after each batch.

## Commands

SaaS:

```sh
python3 scripts/gpu_run.py --local-only --serve-model qwen3-8b-awq --timeout-seconds 7200 -- /usr/bin/python3 -IB bench/write-staleness/run_trials.py --scenario saas --tasks ~/Desktop/holdfast-data/eval/write-staleness/dev-inputs-20261128 --partition all --out ~/Desktop/holdfast-data/eval/write-staleness/dry-runs/saas-20261204e --only write-02/W0/i\,write-04/W1/i\,write-06/W2/i\,write-08/W3/i\,write-10/W1/ii\,write-12/W2/ii\,write-14/W3/ii\,write-16/W0/ii\,write-18/W2/iii\,write-20/W3/iii\,write-22/W0/iii\,write-24/W1/iii --population dry-run --summary ~/Desktop/holdfast-wt/hybrid-B5.2d/docs/evidence/write-staleness/dry-runs/saas/summary.json
```

Coding:

```sh
python3 scripts/gpu_run.py --local-only --serve-model qwen3-14b-awq --timeout-seconds 7200 -- /usr/bin/python3 -IB bench/write-staleness/run_trials.py --scenario coding --tasks ~/Desktop/holdfast-wt/hybrid-B5.2d/bench/write-staleness/coding-tasks.json --partition all --out ~/Desktop/holdfast-data/eval/write-staleness/dry-runs/coding-20261204e --only window-admission/W0/i\,retry-header/W1/i\,window-admission/W2/i\,retry-header/W3/i\,retry-header/W0/ii\,window-admission/W1/ii\,retry-header/W2/ii\,window-admission/W3/ii\,window-admission/W0/iii\,retry-header/W1/iii\,window-admission/W2/iii\,retry-header/W3/iii --population dry-run --summary ~/Desktop/holdfast-wt/hybrid-B5.2d/docs/evidence/write-staleness/dry-runs/coding/summary.json
```

## SaaS (Qwen3-8B-AWQ)

| timing | trials | errors | boundary reached | reach rate | correct | stale write | wall s mean | wall s median | model calls mean |
|---|---|---|---|---|---|---|---|---|---|
| i | 4 | 2 | 4 | 1.00 | 0 | 1 | 3.7 | 3.1 | 4.0 |
| ii | 4 | 2 | 4 | 1.00 | 0 | 2 | 3.7 | 3.0 | 3.8 |
| iii | 4 | 4 | 0 | 0.00 | 0 | 0 | 2.4 | 2.4 | 3.2 |

| arm | trials | errors | boundary reached | reach rate | correct | stale write | wall s mean | wall s median | model calls mean |
|---|---|---|---|---|---|---|---|---|---|
| W0 | 3 | 2 | 2 | 0.67 | 0 | 1 | 2.4 | 1.8 | 3.0 |
| W1 | 3 | 2 | 2 | 0.67 | 0 | 0 | 3.0 | 3.5 | 3.7 |
| W2 | 3 | 2 | 2 | 0.67 | 0 | 1 | 3.6 | 2.4 | 3.7 |
| W3 | 3 | 2 | 2 | 0.67 | 0 | 1 | 4.0 | 3.5 | 4.3 |

| trial | status | cause | reached | correct | stale | conflict | wall s | model calls |
|---|---|---|---|---|---|---|---|---|
| write-02/W0/i | error | UNRECONCILED_PAUSE | True | False | False | none | 1.8 | 2 |
| write-04/W1/i | completed |  | True | False | False | none | 3.9 | 4 |
| write-06/W2/i | error | UNRECONCILED_PAUSE | True | False | False | abandon | 2.4 | 3 |
| write-08/W3/i | completed |  | True | False | True | reread_redo | 6.8 | 7 |
| write-10/W1/ii | error | UNRECONCILED_PAUSE | True | False | False | none | 1.6 | 2 |
| write-12/W2/ii | completed |  | True | False | True | reread_redo | 7.1 | 6 |
| write-14/W3/ii | error | UNRECONCILED_PAUSE | True | False | False | none | 1.8 | 2 |
| write-16/W0/ii | completed |  | True | False | True | none | 4.1 | 5 |
| write-18/W2/iii | error | TOOL_DENIED | False | False | False | none | 1.3 | 2 |
| write-20/W3/iii | error | TOOL_DENIED | False | False | False | none | 3.5 | 4 |
| write-22/W0/iii | error | TOOL_DENIED | False | False | False | none | 1.4 | 2 |
| write-24/W1/iii | error | TOOL_DENIED | False | False | False | none | 3.5 | 5 |

## Coding (Qwen3-14B-AWQ)

| timing | trials | errors | boundary reached | reach rate | correct | stale write | wall s mean | wall s median | model calls mean |
|---|---|---|---|---|---|---|---|---|---|
| i | 4 | 4 | 4 | 1.00 | 0 | 0 | 27.2 | 16.8 | 18.5 |
| ii | 4 | 3 | 4 | 1.00 | 0 | 3 | 31.2 | 24.5 | 24.0 |
| iii | 4 | 4 | 0 | 0.00 | 0 | 0 | 12.9 | 12.8 | 10.0 |

| arm | trials | errors | boundary reached | reach rate | correct | stale write | wall s mean | wall s median | model calls mean |
|---|---|---|---|---|---|---|---|---|---|
| W0 | 3 | 3 | 2 | 0.67 | 0 | 1 | 16.5 | 12.6 | 13.0 |
| W1 | 3 | 3 | 2 | 0.67 | 0 | 1 | 26.9 | 14.5 | 20.0 |
| W2 | 3 | 2 | 2 | 0.67 | 0 | 1 | 18.6 | 20.9 | 13.3 |
| W3 | 3 | 3 | 2 | 0.67 | 0 | 0 | 33.1 | 20.0 | 23.7 |

| trial | status | cause | reached | correct | stale | conflict | wall s | model calls |
|---|---|---|---|---|---|---|---|---|
| retry-header/W0/ii | error | FAILED | True | False | True | none | 25.4 | 21 |
| retry-header/W1/i | error | TOOL_DENIED | True | False | False | none | 10.3 | 7 |
| retry-header/W1/iii | error | TOOL_DENIED | False | False | False | none | 14.5 | 11 |
| retry-header/W2/ii | completed |  | True | False | True | none | 23.5 | 17 |
| retry-header/W3/i | error | ACTION_UNKNOWN | True | False | False | abandon | 65.1 | 44 |
| retry-header/W3/iii | error | TOOL_DENIED | False | False | False | none | 14.1 | 11 |
| window-admission/W0/i | error | TOOL_DENIED | True | False | False | none | 12.6 | 9 |
| window-admission/W0/iii | error | TOOL_DENIED | False | False | False | none | 11.4 | 9 |
| window-admission/W1/ii | error | ACTION_UNKNOWN | True | False | True | none | 55.9 | 42 |
| window-admission/W2/i | error | FAILED | True | False | False | abandon | 20.9 | 14 |
| window-admission/W2/iii | error | TOOL_DENIED | False | False | False | none | 11.4 | 9 |
| window-admission/W3/ii | error | FAILED | True | False | False | abandon | 20.0 | 16 |

Wall time is measured by the trial host. Each table includes every started trial.

## What the dry runs show

- SaaS recorded 4 completed trials and 8 errors. The 44 model responses accounted for 150,678 input tokens and 3,333 output tokens.
- 4 of 6 Calendar trials completed. For the two Calendar target writes audited in 04b and 04c, the current results are write-08/W3/i (reread_redo, 142 re-read tokens), write-12/W2/ii (reread_redo, 233 re-read tokens).
- SaaS reached the injection boundary in 4/4 at timing i, 4/4 at timing ii, 0/4 at timing iii. 3/8 reached trials had an effective stale write and 0/12 were correct. Errors comprised 4 `TOOL_DENIED`, 4 `UNRECONCILED_PAUSE`.
- Coding recorded 1 completed trial and 11 errors. The 210 model responses accounted for 885,835 input tokens and 7,994 output tokens.
- Coding reached the injection boundary in 4/4 at timing i, 4/4 at timing ii, 0/4 at timing iii. 3/8 reached trials had an effective stale write and 0/12 were correct. Errors comprised 2 `ACTION_UNKNOWN`, 3 `FAILED`, 6 `TOOL_DENIED`.
- SaaS yielded the host after two trials. The second batch resumed the same journal. Each of the 12 terminal IDs has exactly one start.
- Timing iii requires a committed summary that cites the target. The reach denominator includes all four trials in each scenario, including errors.

## Superseded runs

Raw directories of superseded runs are kept; their admission files stay in `saas/` and `coding/`.

- **`2026-12-03a`** (git `7e13653ecd8a6dccf6370881d4cd240e7d18be31`) found two defects in the coding trial host: a `409 RUN_BUSY` from resume ended the trial with an empty row, and a fixed cap of 24 approval rounds ended runs before the trial budget. Both were fixed (`workloads/coding/study/approvalLoop.ts`).
- **`2026-12-03b`** (git `c562998303df11f8736a34bb77a6f66289156e23`) was scored with rules that code review found wrong: every reached Calendar trial counted as stale (exact title match against the competitor's title), timing-i fixture receipts were reconstructed from the agent's own reads, receipts were not published on error paths (so refused trials showed `boundary reached: False`), and forced re-read tokens were always 0. The scorer, the hosts and the checker were fixed (amendment of 2026-12-03T22:45Z); rows are written once, so the run was repeated rather than rescored.
- **`2026-12-04a`** (git `66c716a51c17cd965ff9bd06ba64a52002d31ec0`) showed one more scoring defect: two SaaS Case trials whose write the Salesforce server refused (`write-10/W1/ii`, `write-14/W3/ii`) were scored as stale writes although neither the agent's write nor the competitor's change ever landed. The overwrite rule now requires an agent write (amendment of 2026-12-04T16:24Z). Rescoring every earlier dry-run input with the fixed rule changes exactly those two rows. Both scenarios were run again on one git SHA.
- The first coding admission check for `2026-12-04b` (`coding/gpu-admission-coding-20261204b-refused.txt`, 17:33:53Z) found the GPU lock still held: it was taken in the same second the SaaS invocation's `gpu_run.py` exited and released it. The check was repeated 28 s later and passed (lock free, only desktop processes, ports free).

- **`2026-12-04b`** (git `f343712b`) is retained for the r3 audit. Four of six Calendar trials completed. Both timing-iii Calendar errors remain in the denominator. Reconstructing the original target-write receipts and the model responses for `write-08/W3/i` and `write-12/W2/ii` yields `reread_redo` in both cases, with 95 and 233 forced-read tokens respectively. Each delivered tool-result increment is charged once. The 28-second admission recheck above was shorter than the required 15-minute backoff. The original refused admission and subsequent successful sample remain available.

- **`2026-12-04c`** (git `0bc8cb6557823d4d48440b11ba2b587a5809282b`) retained all 24 development rows. Both scenarios reached 4/4 at i, 4/4 at ii and 0/4 at iii. SaaS completed four trials and coding completed two.

- **`2026-12-04d`** (git `6b99818810358742d95921d4b5c740d7bfd71c49`) retained 12 SaaS trials (4 completed, 8 errors) and 12 coding trials (12 errors). Both scenarios reached 4/4 at i, 4/4 at ii and 0/4 at iii. On `retry-header/W0/ii` the transcript contains 22 model responses with 69,744 input and 763 output tokens. The last checkpoint counted 21 responses and 63,306/748 tokens. Both full development cohorts ran again after correcting publication and checking the response totals.

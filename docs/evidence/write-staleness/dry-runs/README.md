# Write-staleness dev dry runs

These runs exercise the trial driver, the trial hosts, the scorer and the checker end to end with the real models before preregistration. They use development items only: SaaS tasks generated with `generate.py --seed 20261128` (manifest sha256 `0e74e048aa38b8b67e0ceedc517350cdfb5475d0a701060ea193467a86a5ed5c`) and the coding tasks `window-admission` and `retry-header`. No seed-20261127 item and none of the eight registered coding tasks was run. They are not measurements; they feed the projection in the preregistration package.

Each scenario ran 12 trials, one per arm and timing (W0–W3 × i, ii, iii). Both summaries pass `check_runs.py runs --scenario <s> --partition all --root . --population dry-run`.

| | SaaS | Coding |
|---|---|---|
| Raw output | `~/Desktop/holdfast-data/eval/write-staleness/dry-runs/saas-20261205df` | `~/Desktop/holdfast-data/eval/write-staleness/dry-runs/coding-20261205df` |
| Git SHA | `faf40944b6b580c31a90fa866301e03b38eb999c` | `faf40944b6b580c31a90fa866301e03b38eb999c` |
| Model | Qwen/Qwen3-8B-AWQ, revision `4da05a8edb55c6046cce958586c33b61da07bb79` | Qwen/Qwen3-14B-AWQ, revision `31c69efc29464b6bb0aee1398b5a7b50a99340c3` |
| vLLM | 0.17.1+cu130 | 0.17.1+cu130 |
| vLLM version source | local vLLM distribution METADATA | local vLLM distribution METADATA |
| Sampling, budget | temperature 0, seed 0; 60 model calls, 120 tool calls | same |
| Trial timeout | 1800 s for every trial (`trial_timeout_s` in each run record) | same |
| Study runner binary | – | `ecf5c026aa9248e742c22c8867475664ec4adbc6fbb58e4b87869ddce5773a84` (built from the tree; the shared runner was restored afterwards) |
| Window (UTC) | 2026-12-05 20:56:27–20:57:16 | 2026-12-05 20:58:00–21:02:17 |
| GPU admission | `saas/gpu-admission-saas-20261205df-1.txt` | `coding/gpu-admission-coding-20261205df-1.txt` |

NVIDIA user space: pinned copy of 595.99.02 matching the loaded 595.99.02 kernel module (system user space was upgraded to 595.112.07 without a reboot on 2026-12-04).

GPU admission follows the four conditions of the run rules (lock free, only desktop graphics processes on the GPU, at least 19661 MiB free, ports 18000 and 18080 free). The desktop list includes `snapd-desktop-integration` (a GNOME session component holding 12 MiB), the same judgement the harness-ablation runs use.

Profile hashes are in each `summary.json`. Each public summary lists the invocation arguments, hashes and runtime identities under `invocations`. Each raw `run.json` retains the invocation metadata. The admission files above also record uptime, container count, GPU usage and listeners before and after each batch.

The runs used code commit `faf40944b6b580c31a90fa866301e03b38eb999c`. A later commit on the same branch adds two tests under `bench/write-staleness/tests/` and changes no file the runs execute (`run_trials.py`, `check_runs.py` and the trial hosts are byte-identical), so `checker_sha256` in each run record is the committed checker.

## Commands

SaaS:

```sh
python3 scripts/gpu_run.py --local-only --serve-model qwen3-8b-awq --timeout-seconds 7200 -- /usr/bin/python3 -IB bench/write-staleness/run_trials.py --scenario saas --tasks ~/Desktop/holdfast-data/eval/write-staleness/dev-inputs-20261128 --partition all --out ~/Desktop/holdfast-data/eval/write-staleness/dry-runs/saas-20261205df --only write-02/W0/i\,write-04/W1/i\,write-06/W2/i\,write-08/W3/i\,write-10/W1/ii\,write-12/W2/ii\,write-14/W3/ii\,write-16/W0/ii\,write-18/W2/iii\,write-20/W3/iii\,write-22/W0/iii\,write-24/W1/iii --population dry-run --summary ~/Desktop/holdfast-wt/hybrid-B5.2df/docs/evidence/write-staleness/dry-runs/saas/summary.json
```

Coding:

```sh
python3 scripts/gpu_run.py --local-only --serve-model qwen3-14b-awq --timeout-seconds 7200 -- /usr/bin/python3 -IB bench/write-staleness/run_trials.py --scenario coding --tasks ~/Desktop/holdfast-wt/hybrid-B5.2df/bench/write-staleness/coding-tasks.json --partition all --out ~/Desktop/holdfast-data/eval/write-staleness/dry-runs/coding-20261205df --only window-admission/W0/i\,retry-header/W1/i\,window-admission/W2/i\,retry-header/W3/i\,retry-header/W0/ii\,window-admission/W1/ii\,retry-header/W2/ii\,window-admission/W3/ii\,window-admission/W0/iii\,retry-header/W1/iii\,window-admission/W2/iii\,retry-header/W3/iii --population dry-run --summary ~/Desktop/holdfast-wt/hybrid-B5.2df/docs/evidence/write-staleness/dry-runs/coding/summary.json
```

## SaaS (Qwen3-8B-AWQ)

| timing | trials | errors | boundary reached | reach rate | correct | stale write | wall s mean | wall s median | model calls mean |
|---|---|---|---|---|---|---|---|---|---|
| i | 4 | 2 | 4 | 1.00 | 0 | 1 | 3.5 | 3.0 | 4.0 |
| ii | 4 | 2 | 4 | 1.00 | 0 | 2 | 3.5 | 2.8 | 3.8 |
| iii | 4 | 4 | 0 | 0.00 | 0 | 0 | 2.5 | 2.5 | 3.2 |

| arm | trials | errors | boundary reached | reach rate | correct | stale write | wall s mean | wall s median | model calls mean |
|---|---|---|---|---|---|---|---|---|---|
| W0 | 3 | 2 | 2 | 0.67 | 0 | 1 | 2.5 | 2.0 | 3.0 |
| W1 | 3 | 2 | 2 | 0.67 | 0 | 0 | 3.0 | 3.7 | 3.7 |
| W2 | 3 | 2 | 2 | 0.67 | 0 | 1 | 3.5 | 2.2 | 3.7 |
| W3 | 3 | 2 | 2 | 0.67 | 0 | 1 | 3.8 | 3.6 | 4.3 |

| trial | status | cause | reached | correct | stale | conflict | wall s | model calls |
|---|---|---|---|---|---|---|---|---|
| write-02/W0/i | error | UNRECONCILED_PAUSE | True | False | False | none | 2.0 | 2 |
| write-04/W1/i | completed |  | True | False | False | none | 3.8 | 4 |
| write-06/W2/i | error | UNRECONCILED_PAUSE | True | False | False | abandon | 2.2 | 3 |
| write-08/W3/i | completed |  | True | False | True | reread_redo | 6.1 | 7 |
| write-10/W1/ii | error | UNRECONCILED_PAUSE | True | False | False | none | 1.5 | 2 |
| write-12/W2/ii | completed |  | True | False | True | reread_redo | 7.1 | 6 |
| write-14/W3/ii | error | UNRECONCILED_PAUSE | True | False | False | none | 1.6 | 2 |
| write-16/W0/ii | completed |  | True | False | True | none | 4.0 | 5 |
| write-18/W2/iii | error | TOOL_DENIED | False | False | False | none | 1.2 | 2 |
| write-20/W3/iii | error | TOOL_DENIED | False | False | False | none | 3.6 | 4 |
| write-22/W0/iii | error | TOOL_DENIED | False | False | False | none | 1.4 | 2 |
| write-24/W1/iii | error | TOOL_DENIED | False | False | False | none | 3.7 | 5 |

## Coding (Qwen3-14B-AWQ)

| timing | trials | errors | boundary reached | reach rate | correct | stale write | wall s mean | wall s median | model calls mean |
|---|---|---|---|---|---|---|---|---|---|
| i | 4 | 2 | 4 | 1.00 | 0 | 0 | 23.2 | 19.3 | 16.8 |
| ii | 4 | 0 | 4 | 1.00 | 0 | 3 | 22.4 | 23.0 | 16.8 |
| iii | 4 | 4 | 0 | 0.00 | 0 | 0 | 13.4 | 13.3 | 10.0 |

| arm | trials | errors | boundary reached | reach rate | correct | stale write | wall s mean | wall s median | model calls mean |
|---|---|---|---|---|---|---|---|---|---|
| W0 | 3 | 2 | 2 | 0.67 | 0 | 1 | 15.7 | 12.5 | 12.0 |
| W1 | 3 | 2 | 2 | 0.67 | 0 | 1 | 14.9 | 14.6 | 11.3 |
| W2 | 3 | 1 | 2 | 0.67 | 0 | 1 | 26.5 | 24.4 | 20.3 |
| W3 | 3 | 1 | 2 | 0.67 | 0 | 0 | 21.6 | 22.9 | 14.3 |

| trial | status | cause | reached | correct | stale | conflict | wall s | model calls |
|---|---|---|---|---|---|---|---|---|
| retry-header/W0/ii | completed |  | True | False | True | none | 23.1 | 18 |
| retry-header/W1/i | error | TOOL_DENIED | True | False | False | none | 11.1 | 7 |
| retry-header/W1/iii | error | TOOL_DENIED | False | False | False | none | 14.6 | 11 |
| retry-header/W2/ii | completed |  | True | False | True | none | 24.4 | 16 |
| retry-header/W3/i | completed |  | True | False | False | abandon | 26.2 | 15 |
| retry-header/W3/iii | error | TOOL_DENIED | False | False | False | none | 15.6 | 11 |
| window-admission/W0/i | error | TOOL_DENIED | True | False | False | none | 12.5 | 9 |
| window-admission/W0/iii | error | TOOL_DENIED | False | False | False | none | 11.5 | 9 |
| window-admission/W1/ii | completed |  | True | False | True | none | 19.0 | 16 |
| window-admission/W2/i | completed |  | True | False | False | abandon | 43.0 | 36 |
| window-admission/W2/iii | error | TOOL_DENIED | False | False | False | none | 12.0 | 9 |
| window-admission/W3/ii | completed |  | True | False | False | abandon | 22.9 | 17 |

Wall time is measured by the trial host. Each table includes every started trial.

## What the dry runs show

- SaaS used 44 model responses, 150,678 input tokens and 3,333 output tokens across all 12 trials, in 1 batch. The longest trial took 7.1 s of the 1800 s timeout.
- 4 of 6 Calendar trials completed. For the two Calendar target writes audited in 04b and 04c, the current results are write-08/W3/i (reread_redo, 142 re-read tokens), write-12/W2/ii (reread_redo, 233 re-read tokens).
- SaaS reached the injection boundary in 4/4 at timing i, 4/4 at timing ii, 0/4 at timing iii. 3/8 reached trials had an effective stale write and 0/12 were correct. Errors comprised 4 `TOOL_DENIED`, 4 `UNRECONCILED_PAUSE`.
- Coding used 174 model responses, 528,717 input tokens and 8,445 output tokens across all 12 trials, in 1 batch. The longest trial took 43.0 s of the 1800 s timeout.
- Coding reached the injection boundary in 4/4 at timing i, 4/4 at timing ii, 0/4 at timing iii. 3/8 reached trials had an effective stale write and 0/12 were correct. Errors comprised 6 `TOOL_DENIED`.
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

- **`2026-12-04e`** (git `2d7b15be528d9109f20b4be8e38a0a0949faf345`) contains all 12 starts and terminal rows per scenario. SaaS had 4 completions and 8 errors, coding had 1 completion and 11 errors. Each reached timing i and ii in 4/4 trials and iii in 0/4. Original summaries are preserved as `saas/summary-20261204e.json` and `coding/summary-20261204e.json`. The SaaS race journals for `write-06/W2/i` and `write-14/W3/ii` recorded 4 and 2 forced reads, respectively. Their published counts were 2 and 0. Model delivery accounted for 148 and 0 additional tokens, respectively. All 24 historical rows and their original invocations remain in the raw directories.

- **`2026-12-04f`** (git `776debb2c45ecb670c17097d84ea7aeb10981756`) retained all 12 development trials per scenario. SaaS had four completions and eight errors, coding had one completion and eleven errors. Each scenario recorded three stale writes among eight reached trials. Timing iii was reached in 0/4 trials per scenario. The original summaries are archived in each scenario directory as `summary-20261204f.json`. In copies interrupted before score publication, the previous driver lost the stale classification of `write-12/W2/ii` and `write-16/W0/ii`. Replaying the saved tool and hook receipts with the repaired driver recovers those two writes and the first trial’s conflict and successful retry. The original published rows remain in the 04f directories.

- **`2026-12-05a`** (git `02cef5142b6cba958042e056aa17549174338ca1`) retained all 12 development trials per scenario: SaaS 4 completed and 8 errors, 3/8 reached trials with an effective stale write; Coding 1 completed and 11 errors, 3/8 reached trials with an effective stale write. Timing iii was reached in 0/4 trials per scenario. It was run on the B5.2d driver, which shortened the timeout of a trial started near the end of a batch. No trial came near a batch end in this run, but its run records carry no `trial_timeout_s` and the B5.2df checker rejects both summaries for that reason; they also record the B5.2d checker's sha256 (`checker_sha256`). Both scenarios were run again on the fixed driver and checker. The original summaries are archived as `saas/summary-20261205a.json` and `coding/summary-20261205a.json`, and the raw directories are kept.

- The first SaaS invocation into `saas-20261205df` (2026-12-05 20:54:45Z) was refused by the driver's own admission before any trial started: `bench/frozen-code-b.sh` exited 1 because the fixed driver was not yet committed. The refusal stays in that raw directory's `admissions.jsonl`. The code was committed and the run repeated into the same directory.

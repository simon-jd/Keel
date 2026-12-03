# Write-staleness dev dry runs

These runs exercise the trial driver, the trial hosts, the scorer and the checker end to end with the real models before preregistration. They use development items only: SaaS tasks generated with `generate.py --seed 20261128` (manifest sha256 `0e74e048aa38b8b67e0ceedc517350cdfb5475d0a701060ea193467a86a5ed5c`) and the coding tasks `window-admission` and `retry-header`. No seed-20261127 item and none of the eight registered coding tasks was run. They are not measurements; they feed the projection in the preregistration package.

Each scenario ran 12 trials, one per arm and timing (W0–W3 × i, ii, iii). Both summaries pass `check_runs.py runs --scenario <s> --partition all --root . --population dry-run`.

| | SaaS | Coding |
|---|---|---|
| Raw output | `~/Desktop/holdfast-data/eval/write-staleness/dry-runs/saas-20261203b` | `~/Desktop/holdfast-data/eval/write-staleness/dry-runs/coding-20261203b` |
| Git SHA | `c562998303df11f8736a34bb77a6f66289156e23` | `c562998303df11f8736a34bb77a6f66289156e23` |
| Model | Qwen/Qwen3-8B-AWQ, revision `4da05a8edb55c6046cce958586c33b61da07bb79` | Qwen/Qwen3-14B-AWQ, revision `31c69efc29464b6bb0aee1398b5a7b50a99340c3` |
| vLLM | 0.17.1+cu130 | 0.17.1+cu130 |
| Sampling, budget | temperature 0, seed 0; 60 model calls, 120 tool calls | same |
| Study runner binary | – | `ecf5c026aa9248e742c22c8867475664ec4adbc6fbb58e4b87869ddce5773a84` (built from the tree; the shared runner was restored afterwards) |
| Window (UTC) | 2026-12-03 20:39:30–20:40:36 | 2026-12-03 20:40:41–20:49:07 |
| GPU admission | `saas/gpu-admission-saas-20261203b.txt` | `coding/gpu-admission-coding-20261203b.txt` |

Profile hashes are in each `summary.json`. Every run record in the raw directories (`run.json`) carries the full argument vector, the frozen-code hash, the checker hash and the host load at admission.

## Commands

SaaS:

```sh
python3 scripts/gpu_run.py --local-only --serve-model qwen3-8b-awq --timeout-seconds 7200 -- /usr/bin/python3 -IB bench/write-staleness/run_trials.py --scenario saas --tasks ~/Desktop/holdfast-data/eval/write-staleness/dev-inputs-20261128 --partition all --out ~/Desktop/holdfast-data/eval/write-staleness/dry-runs/saas-20261203b --only write-02/W0/i\,write-04/W1/i\,write-06/W2/i\,write-08/W3/i\,write-10/W1/ii\,write-12/W2/ii\,write-14/W3/ii\,write-16/W0/ii\,write-18/W2/iii\,write-20/W3/iii\,write-22/W0/iii\,write-24/W1/iii --population dry-run --summary ~/Desktop/holdfast-wt/hybrid-B5.2d/docs/evidence/write-staleness/dry-runs/saas/summary.json 
```

Coding:

```sh
python3 scripts/gpu_run.py --local-only --serve-model qwen3-14b-awq --timeout-seconds 7200 -- /usr/bin/python3 -IB bench/write-staleness/run_trials.py --scenario coding --tasks ~/Desktop/holdfast-wt/hybrid-B5.2d/bench/write-staleness/coding-tasks.json --partition all --out ~/Desktop/holdfast-data/eval/write-staleness/dry-runs/coding-20261203b --only window-admission/W0/i\,retry-header/W1/i\,window-admission/W2/i\,retry-header/W3/i\,retry-header/W0/ii\,window-admission/W1/ii\,retry-header/W2/ii\,window-admission/W3/ii\,window-admission/W0/iii\,retry-header/W1/iii\,window-admission/W2/iii\,retry-header/W3/iii --population dry-run --summary ~/Desktop/holdfast-wt/hybrid-B5.2d/docs/evidence/write-staleness/dry-runs/coding/summary.json 
```

## SaaS (Qwen3-8B-AWQ)

| timing | trials | errors | boundary reached | reach rate | correct | stale write | wall s mean | wall s median | model calls mean |
|---|---|---|---|---|---|---|---|---|---|
| i | 4 | 2 | 3 | 0.75 | 0 | 2 | 3.5 | 2.9 | 4.0 |
| ii | 4 | 2 | 2 | 0.50 | 0 | 2 | 3.5 | 2.7 | 3.8 |
| iii | 4 | 4 | 0 | 0.00 | 0 | 0 | 2.5 | 2.5 | 3.2 |

| arm | trials | errors | boundary reached | reach rate | correct | stale write | wall s mean | wall s median | model calls mean |
|---|---|---|---|---|---|---|---|---|---|
| W0 | 3 | 2 | 1 | 0.33 | 0 | 1 | 2.4 | 1.9 | 3.0 |
| W1 | 3 | 2 | 1 | 0.33 | 0 | 1 | 3.0 | 3.6 | 3.7 |
| W2 | 3 | 2 | 2 | 0.67 | 0 | 1 | 3.5 | 2.3 | 3.7 |
| W3 | 3 | 2 | 1 | 0.33 | 0 | 1 | 3.8 | 3.6 | 4.3 |

| trial | status | cause | reached | correct | stale | conflict | wall s | model calls |
|---|---|---|---|---|---|---|---|---|
| write-02/W0/i | error | UNRECONCILED_PAUSE | False | False | False | none | 1.9 | 2 |
| write-04/W1/i | completed |  | True | False | True | none | 3.6 | 4 |
| write-06/W2/i | error | UNRECONCILED_PAUSE | True | False | False | abandon | 2.3 | 3 |
| write-08/W3/i | completed |  | True | False | True | none | 6.2 | 7 |
| write-10/W1/ii | error | UNRECONCILED_PAUSE | False | False | False | none | 1.6 | 2 |
| write-12/W2/ii | completed |  | True | False | True | none | 6.8 | 6 |
| write-14/W3/ii | error | UNRECONCILED_PAUSE | False | False | False | none | 1.6 | 2 |
| write-16/W0/ii | completed |  | True | False | True | none | 3.8 | 5 |
| write-18/W2/iii | error | TOOL_DENIED | False | False | False | none | 1.3 | 2 |
| write-20/W3/iii | error | TOOL_DENIED | False | False | False | none | 3.6 | 4 |
| write-22/W0/iii | error | TOOL_DENIED | False | False | False | none | 1.3 | 2 |
| write-24/W1/iii | error | TOOL_DENIED | False | False | False | none | 3.6 | 5 |

## Coding (Qwen3-14B-AWQ)

| timing | trials | errors | boundary reached | reach rate | correct | stale write | wall s mean | wall s median | model calls mean |
|---|---|---|---|---|---|---|---|---|---|
| i | 4 | 4 | 4 | 1.00 | 0 | 0 | 43.5 | 34.9 | 24.2 |
| ii | 4 | 3 | 4 | 1.00 | 0 | 3 | 60.7 | 60.4 | 38.5 |
| iii | 4 | 4 | 0 | 0.00 | 0 | 0 | 13.8 | 13.8 | 10.0 |

| arm | trials | errors | boundary reached | reach rate | correct | stale write | wall s mean | wall s median | model calls mean |
|---|---|---|---|---|---|---|---|---|---|
| W0 | 3 | 3 | 2 | 0.67 | 0 | 1 | 27.0 | 12.0 | 20.7 |
| W1 | 3 | 3 | 2 | 0.67 | 0 | 1 | 24.7 | 15.5 | 15.7 |
| W2 | 3 | 2 | 2 | 0.67 | 0 | 1 | 44.6 | 57.8 | 28.3 |
| W3 | 3 | 3 | 2 | 0.67 | 0 | 0 | 61.1 | 73.7 | 32.3 |

| trial | status | cause | reached | correct | stale | conflict | wall s | model calls |
|---|---|---|---|---|---|---|---|---|
| retry-header/W0/ii | error | ACTION_UNKNOWN | True | False | True | none | 57.2 | 44 |
| retry-header/W1/i | error | TOOL_DENIED | True | False | False | none | 10.5 | 7 |
| retry-header/W1/iii | error | TOOL_DENIED | False | False | False | none | 15.5 | 11 |
| retry-header/W2/ii | completed |  | True | False | True | none | 63.7 | 39 |
| retry-header/W3/i | error | ACTION_UNKNOWN | True | False | False | abandon | 93.6 | 44 |
| retry-header/W3/iii | error | TOOL_DENIED | False | False | False | none | 16.0 | 11 |
| window-admission/W0/i | error | TOOL_DENIED | True | False | False | none | 12.0 | 9 |
| window-admission/W0/iii | error | TOOL_DENIED | False | False | False | none | 11.7 | 9 |
| window-admission/W1/ii | error | FAILED | True | False | True | none | 48.1 | 29 |
| window-admission/W2/i | error | FAILED | True | False | False | abandon | 57.8 | 37 |
| window-admission/W2/iii | error | TOOL_DENIED | False | False | False | none | 12.2 | 9 |
| window-admission/W3/ii | error | ACTION_UNKNOWN | True | False | False | abandon | 73.7 | 42 |

Wall time is the trial host's own clock from session start to its terminal row; it excludes the vLLM start (about 40 s per invocation) and, for coding, the study runner start and stop.

## What the dry runs show

- **Timing iii was never reached in either scenario.** At iii the host waits for a committed summary citing the target before the competing edit. Every trial wrote (or tried to write) the target before any compaction happened, so the write was refused (`missing_citing_summary`, `TOOL_DENIED`). With these task lengths the iii boundary needs a different trigger (for example forced compaction or longer tasks) or it will contribute only refusals.
- **SaaS Case trials end `UNRECONCILED_PAUSE` when the model guesses a status.** The 8B model set Case Status without reading the Slack handover and chose values outside the tenant's allowed list ("Completed", "Approved"). The Salesforce MCP server refuses those (`TOOL_DENIED`); the client cannot tell a refused write from an unknown outcome, so the kernel pauses with `ACTION_UNKNOWN` and the host leaves it unreconciled, as SaaS-Long does. A scripted model with an allowed status completes W0/i and W1/i and scores a stale write. Calendar trials completed in every arm; the one W3 stale write is a model error made on the fresh version (it rewrote the organizer's new title).
- **Coding at timing i: re-reads after a failed first read miss the boundary.** The runner rejects `read_file` ranges past the end of the file; the model retried with smaller ranges. The first attempted read is the selected boundary, so the later successful read counts as a second read and the write is refused as a missed boundary.
- **Coding at ii: the boundary was reached in 4/4 trials.** Three of them ended with a stale write; none was correct. One run finished; in the other three the model called `finish` repeatedly while verification kept failing, until the run stopped with `ACTION_UNKNOWN` or `FAILED` (29–44 model calls).
- **No trial was correct.** Both models are weak on these tasks at temperature 0; the registered study's power analysis has to use rates from the registered models and tasks, not these.

## Superseded first runs

The first dry runs (`saas-20261203a`, `coding-20261203a`, git `7e13653ecd8a6dccf6370881d4cd240e7d18be31`, admission files `*-20261203a.txt`) found two defects in the coding trial host: a `409 RUN_BUSY` from resume ended the trial with an empty row, and a fixed cap of 24 approval rounds ended runs before the trial budget. Both were fixed (`workloads/coding/study/approvalLoop.ts`) and both scenarios were run again on one git SHA. The first raw directories are kept; their SaaS rows match the rerun in every scored field and model-call count (only wall time differs).

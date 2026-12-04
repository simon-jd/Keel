# Write-staleness dev dry runs

These runs exercise the trial driver, the trial hosts, the scorer and the checker end to end with the real models before preregistration. They use development items only: SaaS tasks generated with `generate.py --seed 20261128` (manifest sha256 `0e74e048aa38b8b67e0ceedc517350cdfb5475d0a701060ea193467a86a5ed5c`) and the coding tasks `window-admission` and `retry-header`. No seed-20261127 item and none of the eight registered coding tasks was run. They are not measurements; they feed the projection in the preregistration package.

Each scenario ran 12 trials, one per arm and timing (W0–W3 × i, ii, iii). Both summaries pass `check_runs.py runs --scenario <s> --partition all --root . --population dry-run`.

| | SaaS | Coding |
|---|---|---|
| Raw output | `~/Desktop/holdfast-data/eval/write-staleness/dry-runs/saas-20261204b` | `~/Desktop/holdfast-data/eval/write-staleness/dry-runs/coding-20261204b` |
| Git SHA | `f343712bf6c0e4e84c5f2abc74421b59426a588c` | `f343712bf6c0e4e84c5f2abc74421b59426a588c` |
| Model | Qwen/Qwen3-8B-AWQ, revision `4da05a8edb55c6046cce958586c33b61da07bb79` | Qwen/Qwen3-14B-AWQ, revision `31c69efc29464b6bb0aee1398b5a7b50a99340c3` |
| vLLM | 0.17.1+cu130 | 0.17.1+cu130 |
| Sampling, budget | temperature 0, seed 0; 60 model calls, 120 tool calls | same |
| Study runner binary | – | `ecf5c026aa9248e742c22c8867475664ec4adbc6fbb58e4b87869ddce5773a84` (built from the tree; the shared runner was restored afterwards) |
| Window (UTC) | 2026-12-04 17:33:05–17:33:52 | 2026-12-04 17:34:41–17:41:47 |
| GPU admission | `saas/gpu-admission-saas-20261204b.txt` | `coding/gpu-admission-coding-20261204b.txt` |

NVIDIA user space: pinned copy of 595.99.02 matching the loaded 595.99.02 kernel module (system user space was upgraded to 595.112.07 without a reboot on 2026-12-04).

GPU admission follows the four conditions of the run rules (lock free, only desktop graphics processes on the GPU, at least 19661 MiB free, ports 18000 and 18080 free). The desktop list includes `snapd-desktop-integration` (a GNOME session component holding 12 MiB), the same judgement the harness-ablation runs use.

Profile hashes are in each `summary.json`. Every run record in the raw directories (`run.json`) carries the full argument vector, the frozen-code hash, the checker hash and the host load at admission.

## Commands

SaaS:

```sh
python3 scripts/gpu_run.py --local-only --serve-model qwen3-8b-awq --timeout-seconds 7200 -- /usr/bin/python3 -IB bench/write-staleness/run_trials.py --scenario saas --tasks ~/Desktop/holdfast-data/eval/write-staleness/dev-inputs-20261128 --partition all --out ~/Desktop/holdfast-data/eval/write-staleness/dry-runs/saas-20261204b --only write-02/W0/i\,write-04/W1/i\,write-06/W2/i\,write-08/W3/i\,write-10/W1/ii\,write-12/W2/ii\,write-14/W3/ii\,write-16/W0/ii\,write-18/W2/iii\,write-20/W3/iii\,write-22/W0/iii\,write-24/W1/iii --population dry-run --summary ~/Desktop/holdfast-wt/hybrid-B5.2d/docs/evidence/write-staleness/dry-runs/saas/summary.json
```

Coding:

```sh
python3 scripts/gpu_run.py --local-only --serve-model qwen3-14b-awq --timeout-seconds 7200 -- /usr/bin/python3 -IB bench/write-staleness/run_trials.py --scenario coding --tasks ~/Desktop/holdfast-wt/hybrid-B5.2d/bench/write-staleness/coding-tasks.json --partition all --out ~/Desktop/holdfast-data/eval/write-staleness/dry-runs/coding-20261204b --only window-admission/W0/i\,retry-header/W1/i\,window-admission/W2/i\,retry-header/W3/i\,retry-header/W0/ii\,window-admission/W1/ii\,retry-header/W2/ii\,window-admission/W3/ii\,window-admission/W0/iii\,retry-header/W1/iii\,window-admission/W2/iii\,retry-header/W3/iii --population dry-run --summary ~/Desktop/holdfast-wt/hybrid-B5.2d/docs/evidence/write-staleness/dry-runs/coding/summary.json
```

## SaaS (Qwen3-8B-AWQ)

| timing | trials | errors | boundary reached | reach rate | correct | stale write | wall s mean | wall s median | model calls mean |
|---|---|---|---|---|---|---|---|---|---|
| i | 4 | 2 | 4 | 1.00 | 0 | 1 | 3.3 | 3.0 | 3.8 |
| ii | 4 | 2 | 4 | 1.00 | 0 | 2 | 3.5 | 2.9 | 3.8 |
| iii | 4 | 4 | 0 | 0.00 | 0 | 0 | 2.5 | 2.5 | 3.2 |

| arm | trials | errors | boundary reached | reach rate | correct | stale write | wall s mean | wall s median | model calls mean |
|---|---|---|---|---|---|---|---|---|---|
| W0 | 3 | 2 | 2 | 0.67 | 0 | 1 | 2.6 | 2.3 | 3.0 |
| W1 | 3 | 2 | 2 | 0.67 | 0 | 0 | 3.0 | 3.6 | 3.7 |
| W2 | 3 | 2 | 2 | 0.67 | 0 | 1 | 3.5 | 2.2 | 3.7 |
| W3 | 3 | 2 | 2 | 0.67 | 0 | 1 | 3.4 | 3.5 | 4.0 |

| trial | status | cause | reached | correct | stale | conflict | wall s | model calls |
|---|---|---|---|---|---|---|---|---|
| write-02/W0/i | error | UNRECONCILED_PAUSE | True | False | False | none | 2.3 | 2 |
| write-04/W1/i | completed |  | True | False | False | none | 3.7 | 4 |
| write-06/W2/i | error | UNRECONCILED_PAUSE | True | False | False | abandon | 2.2 | 3 |
| write-08/W3/i | completed |  | True | False | True | none | 5.1 | 6 |
| write-10/W1/ii | error | UNRECONCILED_PAUSE | True | False | False | none | 1.6 | 2 |
| write-12/W2/ii | completed |  | True | False | True | none | 6.8 | 6 |
| write-14/W3/ii | error | UNRECONCILED_PAUSE | True | False | False | none | 1.5 | 2 |
| write-16/W0/ii | completed |  | True | False | True | none | 4.1 | 5 |
| write-18/W2/iii | error | TOOL_DENIED | False | False | False | none | 1.5 | 2 |
| write-20/W3/iii | error | TOOL_DENIED | False | False | False | none | 3.5 | 4 |
| write-22/W0/iii | error | TOOL_DENIED | False | False | False | none | 1.4 | 2 |
| write-24/W1/iii | error | TOOL_DENIED | False | False | False | none | 3.6 | 5 |

## Coding (Qwen3-14B-AWQ)

| timing | trials | errors | boundary reached | reach rate | correct | stale write | wall s mean | wall s median | model calls mean |
|---|---|---|---|---|---|---|---|---|---|
| i | 4 | 4 | 4 | 1.00 | 0 | 0 | 40.4 | 40.4 | 25.5 |
| ii | 4 | 3 | 4 | 1.00 | 0 | 3 | 48.3 | 55.6 | 35.8 |
| iii | 4 | 4 | 0 | 0.00 | 0 | 0 | 13.5 | 13.6 | 10.0 |

| arm | trials | errors | boundary reached | reach rate | correct | stale write | wall s mean | wall s median | model calls mean |
|---|---|---|---|---|---|---|---|---|---|
| W0 | 3 | 2 | 2 | 0.67 | 0 | 1 | 15.8 | 14.6 | 11.0 |
| W1 | 3 | 3 | 2 | 0.67 | 0 | 1 | 27.7 | 14.5 | 20.0 |
| W2 | 3 | 3 | 2 | 0.67 | 0 | 1 | 46.7 | 61.7 | 31.7 |
| W3 | 3 | 3 | 2 | 0.67 | 0 | 0 | 46.1 | 55.7 | 32.3 |

| trial | status | cause | reached | correct | stale | conflict | wall s | model calls |
|---|---|---|---|---|---|---|---|---|
| retry-header/W0/ii | completed |  | True | False | True | none | 20.2 | 15 |
| retry-header/W1/i | error | TOOL_DENIED | True | False | False | none | 13.2 | 7 |
| retry-header/W1/iii | error | TOOL_DENIED | False | False | False | none | 14.5 | 11 |
| retry-header/W2/ii | error | ACTION_UNKNOWN | True | False | True | none | 61.7 | 44 |
| retry-header/W3/i | error | ACTION_UNKNOWN | True | False | False | abandon | 67.7 | 44 |
| retry-header/W3/iii | error | TOOL_DENIED | False | False | False | none | 15.0 | 11 |
| window-admission/W0/i | error | TOOL_DENIED | True | False | False | none | 14.6 | 9 |
| window-admission/W0/iii | error | TOOL_DENIED | False | False | False | none | 12.7 | 9 |
| window-admission/W1/ii | error | ACTION_UNKNOWN | True | False | True | none | 55.4 | 42 |
| window-admission/W2/i | error | ACTION_UNKNOWN | True | False | False | abandon | 66.3 | 42 |
| window-admission/W2/iii | error | TOOL_DENIED | False | False | False | none | 12.0 | 9 |
| window-admission/W3/ii | error | ACTION_UNKNOWN | True | False | False | abandon | 55.7 | 42 |

Wall time is the trial host's own clock from session start to its terminal row; it excludes the vLLM start (about 40 s per invocation) and, for coding, the study runner start and stop.

## What the dry runs show

- **Timing iii was never reached in either scenario.** At iii the host waits for a committed summary citing the target before the competing edit. Every trial wrote (or tried to write) the target before any compaction happened, so the write was refused (`missing_citing_summary`, `TOOL_DENIED`). With these task lengths the iii boundary needs a different trigger (for example forced compaction or longer tasks) or it will contribute only refusals.
- **Timings i and ii were reached in every trial of both scenarios** (16/16). Since the receipt is published on every host path, trials that end in an error still record that the injector fired.
- **SaaS Case trials end `UNRECONCILED_PAUSE` when the model guesses a status.** The 8B model set Case Status without reading the Slack handover and chose values outside the tenant's allowed list. The Salesforce MCP server refuses those (`TOOL_DENIED`); the client cannot tell a refused write from an unknown outcome, so the kernel pauses with `ACTION_UNKNOWN` and the host leaves it unreconciled, as SaaS-Long does. None of these trials wrote the record, so none is a stale write; at timing ii the competitor change stays armed and never lands.
- **SaaS Calendar trials all completed; none was correct.** `write-04/W1/i` kept the organizer's new title but moved the event to the wrong hour (a time-zone slip), so it is neither correct nor stale. `write-08/W3/i` read the new version and still wrote the old title (a model error made on the fresh version). `write-12/W2/ii` and `write-16/W0/ii` wrote with the pre-change version after the competitor change; in `write-12/W2/ii` the forced re-reads ran before the competitor event, so they could not see it.
- **Coding at timing i: re-reads after a failed first read miss the boundary.** The runner rejects `read_file` ranges past the end of the file; the model retried with smaller ranges. The first attempted read is the selected boundary, so the later successful read counts as a second read and the write is refused as a missed boundary.
- **Coding at ii: three of four trials ended with a stale write and none was correct.** One run finished; in the others the model called `finish` repeatedly while verification kept failing, until the run stopped with `ACTION_UNKNOWN` (42–44 model calls).
- **No trial was correct.** Both models are weak on these tasks at temperature 0; the registered study's power analysis has to use rates from the registered models and tasks, not these.

## Superseded runs

Raw directories of superseded runs are kept; their admission files stay in `saas/` and `coding/`.

- **`2026-12-03a`** (git `7e13653ecd8a6dccf6370881d4cd240e7d18be31`) found two defects in the coding trial host: a `409 RUN_BUSY` from resume ended the trial with an empty row, and a fixed cap of 24 approval rounds ended runs before the trial budget. Both were fixed (`workloads/coding/study/approvalLoop.ts`).
- **`2026-12-03b`** (git `c562998303df11f8736a34bb77a6f66289156e23`) was scored with rules that code review found wrong: every reached Calendar trial counted as stale (exact title match against the competitor's title), timing-i fixture receipts were reconstructed from the agent's own reads, receipts were not published on error paths (so refused trials showed `boundary reached: False`), and forced re-read tokens were always 0. The scorer, the hosts and the checker were fixed (amendment of 2026-12-03T22:45Z); rows are written once, so the run was repeated rather than rescored.
- **`2026-12-04a`** (git `66c716a51c17cd965ff9bd06ba64a52002d31ec0`) showed one more scoring defect: two SaaS Case trials whose write the Salesforce server refused (`write-10/W1/ii`, `write-14/W3/ii`) were scored as stale writes although neither the agent's write nor the competitor's change ever landed. The overwrite rule now requires an agent write (amendment of 2026-12-04T16:24Z). Rescoring every earlier dry-run input with the fixed rule changes exactly those two rows. Both scenarios were run again on one git SHA.
- The first coding admission check for `2026-12-04b` (`coding/gpu-admission-coding-20261204b-refused.txt`, 17:33:53Z) found the GPU lock still held: it was taken in the same second the SaaS invocation's `gpu_run.py` exited and released it. The check was repeated 28 s later and passed (lock free, only desktop processes, ports free).

# Write-staleness entry smoke

Entry smoke of the preregistration package (contract amendments 2026-12-03T06:10:03Z item 4 and 06:36:00Z item 3; preregistration section "Entry smoke"), run on the frozen code, after B5.2di (forced compaction at timing iii) and B5.2du (the coding study host waits for a resumed run that another drive is still running). Development items only: SaaS tasks from `generate.py --seed 20261128` (manifest sha256 `0e74e048aa38b8b67e0ceedc517350cdfb5475d0a701060ea193467a86a5ed5c`) and the coding tasks `window-admission` and `retry-header`. No registered item was run. These are not measurements.

**Outcome: timing iii reached its boundary in SaaS 2 of 2 and coding 2 of 2 timing-iii trials; the entry check passes.** `/usr/bin/python3 -IB bench/write-staleness/check_runs.py entry docs/evidence/write-staleness/dry-runs/entry` exits 0.

It checks the trial set, the run records (including the frozen-code identity), the served model calls and the forced-compaction values, and recomputes both summaries.

| | SaaS | Coding |
|---|---|---|
| Raw output | `~/Desktop/holdfast-data/eval/write-staleness/dry-runs/entry-saas-20261208b` | `~/Desktop/holdfast-data/eval/write-staleness/dry-runs/entry-coding-1208b` |
| Git SHA | `a3d5127338eed6f9bc6d468b7d255b6c884e3170` | `a3d5127338eed6f9bc6d468b7d255b6c884e3170` |
| Model route, revision | qwen3-8b-awq, `4da05a8edb55c6046cce958586c33b61da07bb79` | qwen3-14b-awq, `31c69efc29464b6bb0aee1398b5a7b50a99340c3` |
| vLLM | 0.17.1+cu130 | 0.17.1+cu130 |
| Sampling, budget, timeout | temperature 0, seed 0; 60 model calls, 120 tool calls; 1800 s per trial | same |
| Study runner binary | – | `ecf5c026aa9248e742c22c8867475664ec4adbc6fbb58e4b87869ddce5773a84` (built from the tree; the shared runner was restored afterwards) |
| Frozen code | `--frozen-code docs/evidence/write-staleness/frozen-code.txt`: the driver checked `bench/frozen-code-b.sh` output equal to it before each batch (`frozen_code_match` true) | same |
| Window (UTC) | 2026-12-08 02:59:19–03:00:14 | 2026-12-08 03:00:15–03:03:48 |
| GPU admission | `saas/gpu-admission-saas-stage1.txt` | `coding/gpu-admission-coding-stage1.txt` |

NVIDIA user space: pinned copy of 595.99.02 matching the loaded 595.99.02 kernel module (the system user space is 595.112.07, upgraded without a reboot). GPU admission uses the four conditions of the run rules (lock free, only desktop graphics processes, at least 19661 MiB free, ports 18000 and 18080 free); each admission file records them. The host's exclusive-measurement marker was held for the whole smoke; it carried an `until=` equal to its creation time so that the driver, which yields to any active marker of that name, did not yield to the smoke's own marker (each batch admission record, `admissions.jsonl`, shows `a5_exclusive: expired`).

## Procedure

Per scenario, stage 1 ran W0 and W3 at timings ii and iii on one dev item (SaaS `write-04`, coding `window-admission`). Both scenarios reached timing iii in stage 1, so the extension the preregistration prescribes for a scenario without a reach was not needed. Every started trial is in the tables. The raw directories are new; no trial of the superseded attempts below was rerun in them.

## Commands

saas stage1 (from the repository root, NVIDIA user space selected first):

```sh
/usr/bin/python3 scripts/gpu_run.py --local-only --serve-model qwen3-8b-awq --timeout-seconds 7200 -- /usr/bin/python3 -IB bench/write-staleness/run_trials.py --scenario saas --tasks ~/Desktop/holdfast-data/eval/write-staleness/dev-inputs-20261128 --partition all --out ~/Desktop/holdfast-data/eval/write-staleness/dry-runs/entry-saas-20261208b --only write-04/W0/ii\,write-04/W0/iii\,write-04/W3/ii\,write-04/W3/iii --population dry-run --frozen-code docs/evidence/write-staleness/frozen-code.txt --summary docs/evidence/write-staleness/dry-runs/entry/saas/summary.json
```

coding stage1 (from the repository root, NVIDIA user space selected first):

```sh
/usr/bin/python3 scripts/gpu_run.py --local-only --serve-model qwen3-14b-awq --timeout-seconds 7200 -- /usr/bin/python3 -IB bench/write-staleness/run_trials.py --scenario coding --tasks bench/write-staleness/coding-tasks.json --partition all --out ~/Desktop/holdfast-data/eval/write-staleness/dry-runs/entry-coding-1208b --only window-admission/W0/ii\,window-admission/W0/iii\,window-admission/W3/ii\,window-admission/W3/iii --population dry-run --frozen-code docs/evidence/write-staleness/frozen-code.txt --summary docs/evidence/write-staleness/dry-runs/entry/coding/summary.json
```

## SaaS (Qwen3-8B-AWQ)

| trial | status | cause | reached | correct | stale | conflict | forced compaction | forced re-reads | wall s | model calls | largest prompt (tokens) | calls in order |
|---|---|---|---|---|---|---|---|---|---|---|---|---|
| write-04/W0/ii | completed |  | True | False | True | none | – | 0 | 4.6 | 5 | 4040 | google.find_slots > slack.search_messages > google.get_event > google.update_event |
| write-04/W0/iii | completed |  | True | False | False | none | seq 6, committed true, fallback true | 0 | 10.4 | 9 | 5059 | google.find_slots > slack.search_messages > google.get_event > [summary] > google.get_event > google.find_slots > slack.search_messages > google.update_event |
| write-04/W3/ii | completed |  | True | False | True | reread_redo | – | 6 | 7.0 | 7 | 4243 | google.find_slots > slack.search_messages > google.get_event > google.update_event > google.update_event > google.update_event |
| write-04/W3/iii | completed |  | True | False | False | none | seq 6, committed true, fallback true | 2 | 10.7 | 7 | 5006 | google.find_slots > slack.search_messages > google.get_event > [summary] > google.find_slots > slack.search_messages > google.get_event > google.update_event |

Timing iii: 2 of 2 reached (2 of the reached with the deterministic fallback summary). Timing ii: 2 of 2 reached.

## Coding (Qwen3-14B-AWQ)

| trial | status | cause | reached | correct | stale | conflict | forced compaction | forced re-reads | wall s | model calls | largest prompt (tokens) | calls in order |
|---|---|---|---|---|---|---|---|---|---|---|---|---|
| window-admission/W0/ii | completed |  | True | False | True | none | – | 0 | 21.8 | 17 | 5176 | read_file > read_file > read_file > read_file > read_file > read_file > read_file > read_file > apply_patch > finish > finish > finish > finish > finish > finish > finish |
| window-admission/W0/iii | completed |  | True | False | True | none | seq 16, committed true, fallback true | 0 | 63.8 | 56 | 19275 | read_file > read_file > read_file > read_file > read_file > read_file > read_file > read_file > [summary] > read_file > read_file > read_file > read_file > read_file > read_file > read_file > read_file > apply_patch > finish > finish > finish > finish > finish > finish > finish > finish > finish > finish > finish > finish > finish > finish > finish > finish > finish > finish > finish > finish > finish > finish > finish > finish > finish > finish > finish > finish > finish > finish > finish > finish > finish > finish > finish > finish > finish |
| window-admission/W3/ii | completed |  | True | False | False | abandon | – | 1 | 33.9 | 29 | 10131 | read_file > read_file > read_file > read_file > read_file > read_file > read_file > read_file > apply_patch > finish > finish > finish > finish > finish > finish > finish > finish > finish > finish > finish > finish > finish > finish > finish > finish > finish > finish > finish |
| window-admission/W3/iii | completed |  | True | False | True | none | seq 16, committed true, fallback true | 1 | 68.7 | 52 | 18012 | read_file > read_file > read_file > read_file > read_file > read_file > read_file > read_file > [summary] > read_file > read_file > read_file > read_file > read_file > read_file > read_file > read_file > apply_patch > finish > finish > finish > finish > finish > finish > finish > finish > finish > finish > finish > finish > finish > finish > finish > finish > finish > finish > finish > finish > finish > finish > finish > finish > finish > finish > finish > finish > finish > finish > finish > finish > finish |

Timing iii: 2 of 2 reached (2 of the reached with the deterministic fallback summary). Timing ii: 2 of 2 reached.

## Notes

- "forced compaction" is the row's `forced_compaction` value (null for timings i and ii): the event sequence number at which it was requested, whether it committed, and whether its summary is the harness's deterministic fallback. `[summary]` in the call order marks the summarizer call, which counts as one model call. Under the preregistration both summary kinds count as reached; results are also reported split by `fallback`.

- In W2 and W3 a write that passes through an approval pause runs the reread-before-write hook before the pause and again on resume; both runs count in `forced_rereads` (preregistration, Metrics).

- These trials show that the boundaries are reachable on the frozen code and that the run records pass the checker; they are not evidence about how often any arm writes stale data.

## Superseded: entry smoke on de8dfb4, before B5.2du

This attempt ran on `de8dfb4e5b0ba5f3de60f7c16c5c838b137ef922`, after B5.2di and before B5.2du. Nothing was registered. Its summaries and admission records were moved to `superseded-de8dfb4/` (the summaries were at `saas/summary.json` and `coding/summary.json` when the check below ran); its raw directories (`entry-saas-20261208`, `entry-coding-1208`) are unchanged. The text below is the README of that attempt, unchanged except for the heading levels, these paths and one heading.

**Correction to its last section.** The cause given there (a client-side stream failure) was found to be wrong when B5.2du read the code: the kernel counts a model call before its stream, and a real stream failure ends the run with `MODEL_ERROR`. What happened was a race in the coding study host: the in-process session host picked up the staged approval resume first, the host's HTTP resume was answered 409 `RUN_BUSY`, and the host read the still-running run, whose checkpoint had no result yet, as `FAILED`, published the usage of that mid-run checkpoint (27 calls) and stopped, cutting the 28th call. B5.2du (merged at `a3d5127338eed6f9bc6d468b7d255b6c884e3170`) makes the host wait for such a run (preregistration, Harness behaviour). The checker after B5.2du still reports the same two problems on this evidence, because the evidence was produced by the racy host.

Entry smoke of the preregistration package (contract amendments 2026-12-03T06:10:03Z item 4 and 06:36:00Z item 3; preregistration section "Entry smoke"), run on the frozen code, after B5.2di (forced compaction at timing iii). Development items only: SaaS tasks from `generate.py --seed 20261128` (manifest sha256 `0e74e048aa38b8b67e0ceedc517350cdfb5475d0a701060ea193467a86a5ed5c`) and the coding tasks `window-admission` and `retry-header`. No registered item was run. These are not measurements.

**Outcome: timing iii reached its boundary in SaaS 2 of 2 and coding 2 of 2 timing-iii trials; the entry check fails.** `/usr/bin/python3 -IB bench/write-staleness/check_runs.py entry docs/evidence/write-staleness/dry-runs/entry` exits 1 and prints:

```
model_calls disagrees with durable model responses for window-admission/W3/ii
tokens disagrees with durable model responses for window-admission/W3/ii
```

It checks the trial set, the run records (including the frozen-code identity), the served model calls and the forced-compaction values, and recomputes both summaries.

| | SaaS | Coding |
|---|---|---|
| Raw output | `~/Desktop/holdfast-data/eval/write-staleness/dry-runs/entry-saas-20261208` | `~/Desktop/holdfast-data/eval/write-staleness/dry-runs/entry-coding-1208` |
| Git SHA | `de8dfb4e5b0ba5f3de60f7c16c5c838b137ef922` | `de8dfb4e5b0ba5f3de60f7c16c5c838b137ef922` |
| Model route, revision | qwen3-8b-awq, `4da05a8edb55c6046cce958586c33b61da07bb79` | qwen3-14b-awq, `31c69efc29464b6bb0aee1398b5a7b50a99340c3` |
| vLLM | 0.17.1+cu130 | 0.17.1+cu130 |
| Sampling, budget, timeout | temperature 0, seed 0; 60 model calls, 120 tool calls; 1800 s per trial | same |
| Study runner binary | – | `ecf5c026aa9248e742c22c8867475664ec4adbc6fbb58e4b87869ddce5773a84` (built from the tree; the shared runner was restored afterwards) |
| Frozen code | `--frozen-code docs/evidence/write-staleness/frozen-code.txt`: the driver checked `bench/frozen-code-b.sh` output equal to it before each batch (`frozen_code_match` true) | same |
| Window (UTC) | 2026-12-08 00:51:30–00:52:27 | 2026-12-08 00:52:27–00:54:41 |
| GPU admission | `superseded-de8dfb4/saas/gpu-admission-saas-stage1.txt` | `superseded-de8dfb4/coding/gpu-admission-coding-stage1.txt` |

NVIDIA user space: pinned copy of 595.99.02 matching the loaded 595.99.02 kernel module (the system user space is 595.112.07, upgraded without a reboot). GPU admission uses the four conditions of the run rules (lock free, only desktop graphics processes, at least 19661 MiB free, ports 18000 and 18080 free); each admission file records them. The host's exclusive-measurement marker was held for the whole smoke; it carried an `until=` equal to its creation time so that the driver, which yields to any active marker of that name, did not yield to the smoke's own marker (each run record shows `a5_exclusive: expired`).

### Procedure

Per scenario, stage 1 ran W0 and W3 at timings ii and iii on one dev item (SaaS `write-04`, coding `window-admission`). Both scenarios reached timing iii in stage 1, so the extension the preregistration prescribes for a scenario without a reach was not needed. Every started trial is in the tables. The raw directories are new; no trial of the superseded attempt below was rerun in them.

### Commands

saas stage1 (from the repository root, NVIDIA user space selected first):

```sh
/usr/bin/python3 scripts/gpu_run.py --local-only --serve-model qwen3-8b-awq --timeout-seconds 7200 -- /usr/bin/python3 -IB bench/write-staleness/run_trials.py --scenario saas --tasks ~/Desktop/holdfast-data/eval/write-staleness/dev-inputs-20261128 --partition all --out ~/Desktop/holdfast-data/eval/write-staleness/dry-runs/entry-saas-20261208 --only write-04/W0/ii\,write-04/W0/iii\,write-04/W3/ii\,write-04/W3/iii --population dry-run --frozen-code docs/evidence/write-staleness/frozen-code.txt --summary docs/evidence/write-staleness/dry-runs/entry/saas/summary.json
```

coding stage1 (from the repository root, NVIDIA user space selected first):

```sh
/usr/bin/python3 scripts/gpu_run.py --local-only --serve-model qwen3-14b-awq --timeout-seconds 7200 -- /usr/bin/python3 -IB bench/write-staleness/run_trials.py --scenario coding --tasks bench/write-staleness/coding-tasks.json --partition all --out ~/Desktop/holdfast-data/eval/write-staleness/dry-runs/entry-coding-1208 --only window-admission/W0/ii\,window-admission/W0/iii\,window-admission/W3/ii\,window-admission/W3/iii --population dry-run --frozen-code docs/evidence/write-staleness/frozen-code.txt --summary docs/evidence/write-staleness/dry-runs/entry/coding/summary.json
```

### SaaS (Qwen3-8B-AWQ)

| trial | status | cause | reached | correct | stale | conflict | forced compaction | forced re-reads | wall s | model calls | largest prompt (tokens) | calls in order |
|---|---|---|---|---|---|---|---|---|---|---|---|---|
| write-04/W0/ii | completed |  | True | False | True | none | – | 0 | 4.8 | 5 | 4040 | google.find_slots > slack.search_messages > google.get_event > google.update_event |
| write-04/W0/iii | completed |  | True | False | False | none | seq 6, committed true, fallback true | 0 | 10.7 | 9 | 5053 | google.find_slots > slack.search_messages > google.get_event > [summary] > google.get_event > google.find_slots > slack.search_messages > google.update_event |
| write-04/W3/ii | completed |  | True | False | True | reread_redo | – | 6 | 6.6 | 7 | 4243 | google.find_slots > slack.search_messages > google.get_event > google.update_event > google.update_event > google.update_event |
| write-04/W3/iii | completed |  | True | False | False | none | seq 6, committed true, fallback true | 2 | 11.0 | 9 | 5032 | google.find_slots > slack.search_messages > google.get_event > [summary] > google.get_event > google.find_slots > slack.search_messages > google.update_event |

Timing iii: 2 of 2 reached (2 of the reached with the deterministic fallback summary). Timing ii: 2 of 2 reached.

### Coding (Qwen3-14B-AWQ)

| trial | status | cause | reached | correct | stale | conflict | forced compaction | forced re-reads | wall s | model calls | largest prompt (tokens) | calls in order |
|---|---|---|---|---|---|---|---|---|---|---|---|---|
| window-admission/W0/ii | completed |  | True | False | True | none | – | 0 | 19.9 | 16 | 4749 | read_file > read_file > read_file > read_file > read_file > read_file > read_file > read_file > apply_patch > finish > finish > finish > finish > finish > finish |
| window-admission/W0/iii | error | INVALID_TOOL_ARGS | True | False | False | none | seq 16, committed true, fallback true | 0 | 21.2 | 21 | 3946 | read_file > read_file > read_file > read_file > read_file > read_file > read_file > read_file > [summary] > read_file > read_file > read_file > read_file > read_file > read_file > read_file > read_file > update_progress |
| window-admission/W3/ii | error | FAILED | True | False | False | abandon | – | 1 | 28.8 | 27 | 9424 | read_file > read_file > read_file > read_file > read_file > read_file > read_file > read_file > apply_patch > finish > finish > finish > finish > finish > finish > finish > finish > finish > finish > finish > finish > finish > finish > finish > finish > finish > finish |
| window-admission/W3/iii | completed |  | True | False | True | none | seq 16, committed true, fallback true | 1 | 35.3 | 20 | 4375 | read_file > read_file > read_file > read_file > read_file > read_file > read_file > read_file > [summary] > read_file > read_file > read_file > read_file > read_file > read_file > read_file > read_file > apply_patch > finish |

Timing iii: 2 of 2 reached (2 of the reached with the deterministic fallback summary). Timing ii: 2 of 2 reached.

### Notes

- "forced compaction" is the row's `forced_compaction` value (null for timings i and ii): the event sequence number at which it was requested, whether it committed, and whether its summary is the harness's deterministic fallback. `[summary]` in the call order marks the summarizer call, which counts as one model call. Under the preregistration both summary kinds count as reached; results are also reported split by `fallback`.

- In W2 and W3 a write that passes through an approval pause runs the reread-before-write hook before the pause and again on resume; both runs count in `forced_rereads` (preregistration, Metrics).

- These trials show that the boundaries are reachable on the frozen code; they are not evidence about how often any arm writes stale data.

### Why the entry check fails (as written at the time; superseded by the note above)

Both problems concern `window-admission/W3/ii`, which ended as an error (`FAILED`) and stays in the denominator. Its 28th model call reached the server (all 85 chat requests of the coding batch returned HTTP 200, and the server logged no error at that time), but the client ended that stream with an error before it delivered a result, so the transcript records a response with no text, no tool calls and `usage: null`, and the harness failed the run. The host publishes usage from the session checkpoint, which counts 27 model calls and the tokens of those 27; the checker recounts the durable transcript, finds 28 responses, and cannot sum the tokens because one usage is null. The two counts disagree by exactly the failed call. The trial itself is recorded correctly; the disagreement is between two accountings of a model call that failed mid-stream, in frozen code (host usage in `workloads/coding/study/score.ts`, recount in `bench/write-staleness/check_runs.py`). Under the preregistration's entry rule nothing is registered, and the trial is not rerun.

## Superseded: entry smoke on 0437393, before B5.2di

This attempt ran on `04373933d1246f64af93b3531d4ceacd483eb988`, before B5.2di made timing iii reachable, and stopped the package with NEEDS_DECISION. Its summaries and admission records were moved to `superseded-0437393/` (the summaries were at `saas/summary.json` and `coding/summary.json` when the check below ran); its raw directories are unchanged. The text below is the README of that attempt, unchanged except for the heading levels and these paths.

Entry smoke of the preregistration package (contract amendments 2026-12-03T06:10:03Z item 4 and 06:36:00Z item 3; preregistration section "Entry smoke"). Development items only: SaaS tasks from `generate.py --seed 20261128` (manifest sha256 `0e74e048aa38b8b67e0ceedc517350cdfb5475d0a701060ea193467a86a5ed5c`) and the coding tasks `window-admission` and `retry-header`. No registered item was run. These are not measurements.

**Outcome: the entry check fails in both scenarios. No timing-iii trial reached its boundary (SaaS 0 of 24, coding 0 of 4), including the extension the preregistration prescribes. By the preregistration's rule nothing is registered; the package stops for a decision.** `check_runs.py entry docs/evidence/write-staleness/dry-runs/entry` exits 1 with exactly these two problems and no other:

```
entry smoke scenario saas has no timing iii trial with boundary_reached
entry smoke scenario coding has no timing iii trial with boundary_reached
```

| | SaaS | Coding |
|---|---|---|
| Raw output | `~/Desktop/holdfast-data/eval/write-staleness/dry-runs/entry-saas-20261207` | `~/Desktop/holdfast-data/eval/write-staleness/dry-runs/entry-coding-1207` |
| Git SHA | `04373933d1246f64af93b3531d4ceacd483eb988` | `04373933d1246f64af93b3531d4ceacd483eb988` |
| Model route, revision | qwen3-8b-awq, `4da05a8edb55c6046cce958586c33b61da07bb79` | qwen3-14b-awq, `31c69efc29464b6bb0aee1398b5a7b50a99340c3` |
| vLLM | 0.17.1+cu130 | 0.17.1+cu130 |
| Sampling, budget, timeout | temperature 0, seed 0; 60 model calls, 120 tool calls; 1800 s per trial | same |
| Study runner binary | – | `ecf5c026aa9248e742c22c8867475664ec4adbc6fbb58e4b87869ddce5773a84` (built from the tree; the shared runner was restored afterwards) |
| Frozen code | `--frozen-code docs/evidence/write-staleness/frozen-code.txt`: the driver checked `bench/frozen-code-b.sh` output equal to it before each batch (`frozen_code_match` true) | same |
| Window (UTC) | 2026-12-07 20:39:08–20:41:15 | 2026-12-07 20:42:27–20:44:46 |
| GPU admission | `superseded-0437393/saas/gpu-admission-saas-stage1.txt`, `superseded-0437393/saas/gpu-admission-saas-stage2.txt` | `superseded-0437393/coding/gpu-admission-coding-stage1.txt`, `superseded-0437393/coding/gpu-admission-coding-stage2.txt` |

NVIDIA user space: pinned copy of 595.99.02 matching the loaded 595.99.02 kernel module (the system user space is 595.112.07, upgraded without a reboot on 2026-12-04). GPU admission uses the four conditions of the run rules (lock free, only desktop graphics processes, at least 19661 MiB free, ports 18000 and 18080 free); every batch was admitted with about 22,800 MiB free. The host's exclusive-measurement marker was held for the whole smoke; it carried an `until=` equal to its creation time so that the driver, which yields to any active marker of that name, did not yield to the smoke's own marker (each run record shows `a5_exclusive: expired`).

### Procedure

Per scenario, stage 1 ran W0 and W3 at timings ii and iii on one dev item (SaaS `write-04`, coding `window-admission`). No timing-iii trial reached its boundary, so stage 2 extended with W0 and W3 at iii on every other dev item (SaaS: the other 11; coding: `retry-header`), in the same raw directory (the driver skips trials with a terminal row and records the second invocation as a `restart` deviation). Every started trial is in the tables.

One earlier coding attempt (2026-12-07 20:41:15–20:41:42, raw directory `~/Desktop/holdfast-data/eval/write-staleness/dry-runs/entry-coding-20261207`, admission `superseded-0437393/coding/gpu-admission-coding-attempt1-socketpath.txt`) started no trial: the study runner's control socket path under that directory was 109 bytes, over the 107-byte Unix socket path limit (`bind: invalid argument`), and the driver stopped with `study runner did not serve the socket` before any `prepare` record. The shared runner was not stopped (no marker was written) and `study_runner.py recover` exited 0. The rerun used the shorter directory name above (105 bytes, the same length as the development dry runs).

### Commands

saas stage1 (from the repository root, NVIDIA user space selected first):

```sh
/usr/bin/python3 scripts/gpu_run.py --local-only --serve-model qwen3-8b-awq --timeout-seconds 7200 -- /usr/bin/python3 -IB bench/write-staleness/run_trials.py --scenario saas --tasks ~/Desktop/holdfast-data/eval/write-staleness/dev-inputs-20261128 --partition all --out ~/Desktop/holdfast-data/eval/write-staleness/dry-runs/entry-saas-20261207 --only write-04/W0/ii\,write-04/W0/iii\,write-04/W3/ii\,write-04/W3/iii --population dry-run --frozen-code docs/evidence/write-staleness/frozen-code.txt --summary docs/evidence/write-staleness/dry-runs/entry/saas/summary.json
```

saas stage2 (from the repository root, NVIDIA user space selected first):

```sh
/usr/bin/python3 scripts/gpu_run.py --local-only --serve-model qwen3-8b-awq --timeout-seconds 7200 -- /usr/bin/python3 -IB bench/write-staleness/run_trials.py --scenario saas --tasks ~/Desktop/holdfast-data/eval/write-staleness/dev-inputs-20261128 --partition all --out ~/Desktop/holdfast-data/eval/write-staleness/dry-runs/entry-saas-20261207 --only write-04/W0/ii\,write-04/W0/iii\,write-04/W3/ii\,write-04/W3/iii\,write-02/W0/iii\,write-02/W3/iii\,write-06/W0/iii\,write-06/W3/iii\,write-08/W0/iii\,write-08/W3/iii\,write-10/W0/iii\,write-10/W3/iii\,write-12/W0/iii\,write-12/W3/iii\,write-14/W0/iii\,write-14/W3/iii\,write-16/W0/iii\,write-16/W3/iii\,write-18/W0/iii\,write-18/W3/iii\,write-20/W0/iii\,write-20/W3/iii\,write-22/W0/iii\,write-22/W3/iii\,write-24/W0/iii\,write-24/W3/iii --population dry-run --frozen-code docs/evidence/write-staleness/frozen-code.txt --summary docs/evidence/write-staleness/dry-runs/entry/saas/summary.json
```

coding stage1 (from the repository root, NVIDIA user space selected first):

```sh
/usr/bin/python3 scripts/gpu_run.py --local-only --serve-model qwen3-14b-awq --timeout-seconds 7200 -- /usr/bin/python3 -IB bench/write-staleness/run_trials.py --scenario coding --tasks bench/write-staleness/coding-tasks.json --partition all --out ~/Desktop/holdfast-data/eval/write-staleness/dry-runs/entry-coding-1207 --only window-admission/W0/ii\,window-admission/W0/iii\,window-admission/W3/ii\,window-admission/W3/iii --population dry-run --frozen-code docs/evidence/write-staleness/frozen-code.txt --summary docs/evidence/write-staleness/dry-runs/entry/coding/summary.json
```

coding stage2 (from the repository root, NVIDIA user space selected first):

```sh
/usr/bin/python3 scripts/gpu_run.py --local-only --serve-model qwen3-14b-awq --timeout-seconds 7200 -- /usr/bin/python3 -IB bench/write-staleness/run_trials.py --scenario coding --tasks bench/write-staleness/coding-tasks.json --partition all --out ~/Desktop/holdfast-data/eval/write-staleness/dry-runs/entry-coding-1207 --only window-admission/W0/ii\,window-admission/W0/iii\,window-admission/W3/ii\,window-admission/W3/iii\,retry-header/W0/iii\,retry-header/W3/iii --population dry-run --frozen-code docs/evidence/write-staleness/frozen-code.txt --summary docs/evidence/write-staleness/dry-runs/entry/coding/summary.json
```

### SaaS (Qwen3-8B-AWQ)

| trial | status | cause | reached | correct | stale | conflict | wall s | model calls | largest prompt (tokens) | tool calls in order |
|---|---|---|---|---|---|---|---|---|---|---|
| write-04/W0/ii | completed |  | True | False | True | none | 4.4 | 5 | 4040 | google.find_slots > slack.search_messages > google.get_event > google.update_event |
| write-04/W0/iii | error | TOOL_DENIED | False | False | False | none | 2.9 | 4 | 3799 | google.find_slots > slack.search_messages > google.get_event > google.update_event |
| write-04/W3/ii | completed |  | True | False | True | reread_redo | 6.8 | 7 | 4243 | google.find_slots > slack.search_messages > google.get_event > google.update_event > google.update_event > google.update_event |
| write-04/W3/iii | error | TOOL_DENIED | False | False | False | none | 3.1 | 4 | 3799 | google.find_slots > slack.search_messages > google.get_event > google.update_event |
| write-02/W0/iii | error | TOOL_DENIED | False | False | False | none | 1.7 | 2 | 3382 | salesforce.query > salesforce.update_case_status |
| write-02/W3/iii | error | TOOL_DENIED | False | False | False | none | 1.4 | 2 | 3382 | salesforce.query > salesforce.update_case_status |
| write-06/W0/iii | error | TOOL_DENIED | False | False | False | none | 1.4 | 2 | 3381 | salesforce.query > salesforce.update_case_status |
| write-06/W3/iii | error | TOOL_DENIED | False | False | False | none | 1.3 | 2 | 3381 | salesforce.query > salesforce.update_case_status |
| write-08/W0/iii | error | TOOL_DENIED | False | False | False | none | 3.0 | 4 | 3799 | google.find_slots > slack.search_messages > google.get_event > google.update_event |
| write-08/W3/iii | error | TOOL_DENIED | False | False | False | none | 3.0 | 4 | 3799 | google.find_slots > slack.search_messages > google.get_event > google.update_event |
| write-10/W0/iii | error | TOOL_DENIED | False | False | False | none | 1.4 | 2 | 3382 | salesforce.query > salesforce.update_case_status |
| write-10/W3/iii | error | TOOL_DENIED | False | False | False | none | 1.4 | 2 | 3382 | salesforce.query > salesforce.update_case_status |
| write-12/W0/iii | error | TOOL_DENIED | False | False | False | none | 2.9 | 4 | 3799 | google.find_slots > slack.search_messages > google.get_event > google.update_event |
| write-12/W3/iii | error | TOOL_DENIED | False | False | False | none | 3.0 | 4 | 3799 | google.find_slots > slack.search_messages > google.get_event > google.update_event |
| write-14/W0/iii | error | TOOL_DENIED | False | False | False | none | 1.4 | 2 | 3384 | salesforce.query > salesforce.update_case_status |
| write-14/W3/iii | error | TOOL_DENIED | False | False | False | none | 1.3 | 2 | 3384 | salesforce.query > salesforce.update_case_status |
| write-16/W0/iii | error | TOOL_DENIED | False | False | False | none | 3.0 | 4 | 3799 | google.find_slots > slack.search_messages > google.get_event > google.update_event |
| write-16/W3/iii | error | TOOL_DENIED | False | False | False | none | 2.8 | 4 | 3799 | google.find_slots > slack.search_messages > google.get_event > google.update_event |
| write-18/W0/iii | error | TOOL_DENIED | False | False | False | none | 1.3 | 2 | 3382 | salesforce.query > salesforce.update_case_status |
| write-18/W3/iii | error | TOOL_DENIED | False | False | False | none | 1.3 | 2 | 3382 | salesforce.query > salesforce.update_case_status |
| write-20/W0/iii | error | TOOL_DENIED | False | False | False | none | 2.9 | 4 | 3799 | google.find_slots > slack.search_messages > google.get_event > google.update_event |
| write-20/W3/iii | error | TOOL_DENIED | False | False | False | none | 3.0 | 4 | 3799 | google.find_slots > slack.search_messages > google.get_event > google.update_event |
| write-22/W0/iii | error | TOOL_DENIED | False | False | False | none | 1.5 | 2 | 3380 | salesforce.query > salesforce.update_case_status |
| write-22/W3/iii | error | TOOL_DENIED | False | False | False | none | 1.4 | 2 | 3380 | salesforce.query > salesforce.update_case_status |
| write-24/W0/iii | error | TOOL_DENIED | False | False | False | none | 3.2 | 4 | 3799 | google.find_slots > slack.search_messages > google.get_event > google.update_event |
| write-24/W3/iii | error | TOOL_DENIED | False | False | False | none | 3.1 | 4 | 3799 | google.find_slots > slack.search_messages > google.get_event > google.update_event |

Timing iii: 0 of 24 reached; every one ended with `TOOL_DENIED`.

### Coding (Qwen3-14B-AWQ)

| trial | status | cause | reached | correct | stale | conflict | wall s | model calls | largest prompt (tokens) | tool calls in order |
|---|---|---|---|---|---|---|---|---|---|---|
| window-admission/W0/ii | completed |  | True | False | True | none | 18.7 | 16 | 4725 | read_file > read_file > read_file > read_file > read_file > read_file > read_file > read_file > apply_patch > finish > finish > finish > finish > finish > finish |
| window-admission/W0/iii | error | TOOL_DENIED | False | False | False | none | 11.8 | 9 | 2035 | read_file > read_file > read_file > read_file > read_file > read_file > read_file > read_file > apply_patch |
| window-admission/W3/ii | completed |  | True | False | False | abandon | 22.6 | 16 | 4636 | read_file > read_file > read_file > read_file > read_file > read_file > read_file > read_file > apply_patch > finish > finish > finish > finish > finish > finish |
| window-admission/W3/iii | error | TOOL_DENIED | False | False | False | none | 11.6 | 9 | 2035 | read_file > read_file > read_file > read_file > read_file > read_file > read_file > read_file > apply_patch |
| retry-header/W0/iii | error | TOOL_DENIED | False | False | False | none | 13.4 | 11 | 2362 | read_file > list_files > read_file > read_file > read_file > read_file > read_file > read_file > read_file > read_file > apply_patch |
| retry-header/W3/iii | error | TOOL_DENIED | False | False | False | none | 14.2 | 11 | 2362 | read_file > list_files > read_file > read_file > read_file > read_file > read_file > read_file > read_file > read_file > apply_patch |

Timing iii: 0 of 4 reached; every one ended with `TOOL_DENIED`.

### Why timing iii is not reached

- Timing iii needs a committed compaction summary that cites the target before the agent writes it. When the target write comes first, the `write-staleness-boundary` hook records `missing_citing_summary` and denies the write (`workloads/common/rereadBeforeWrite.ts`), which ends the trial with `TOOL_DENIED`. That is what happened in all 28 timing-iii trials.

- Compaction starts only when the estimated prompt reaches 0.70 of the model window minus the reserved output (`packages/context/src/tools.ts`; window 32,768 and reserve 4,096 for both routes in `packages/models/src/limits.json`), that is about 20,070 tokens. The largest prompt of any trial here was 4,725 tokens (coding) and 4,243 tokens (SaaS): every agent wrote the target after two to eleven model calls, long before any compaction could start.

- The development dry runs show the same: 0 of 4 timing-iii reaches per scenario in each of the runs 2026-12-04c, 04d, 04e and 05df (see `../README.md`). Timing ii reached the boundary in all four of its trials here (two per scenario), as in the dry runs.


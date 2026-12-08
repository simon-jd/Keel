# Write-staleness study: coding scenario, partition 1 (registered run)

Spec B task B5.2, coding scenario, partition 1, run as fixed by `../../preregistration.md` (and `../../preregistration.json`): tasks `utf8-stream`, `sse-data-lines`, `interleaved-tools`, `cached-billing` x arms W0-W3 x timings i, ii, iii = 48 registered trials, model route `qwen3-14b-awq`, temperature 0, seed 0, budget 60 model calls and 120 tool calls per trial, fixed trial timeout 1800 s. `summary.json` in this directory is the partition summary written by the driver (`--summary`) and checked by `/usr/bin/python3 -IB bench/write-staleness/check_runs.py runs --scenario coding --partition 1 --root .`, which recomputes every count, interval and test from the raw rows. Partition 2, the merged 96-trial analysis (`../summary.json`), the pooled 20-task analysis and the study report belong to another package.

## Run

- Raw output (not in git): `~/Desktop/holdfast-data/eval/write-staleness/coding/p1` (`rows.jsonl`, `attempts.jsonl`, `admissions.jsonl`, `run.json`, `runner/` with the study runner's config copies, one directory per trial under `trials/`).
- Git SHA of every run record: `104547863a779248da3ac7cb1d18c95eea5fa23f`.
- Model: route `qwen3-14b-awq`, revision `31c69efc29464b6bb0aee1398b5a7b50a99340c3`; vLLM `0.17.1+cu130`, served through `scripts/gpu_run.py --local-only --serve-model qwen3-14b-awq`.
- Profile sha256 per arm (equal to the preregistration):
  - W0: `610510251f5d206e5b492869c6b809fa645b41f15c56c2da287aeef1127266d7`
  - W1: `5d1e840f435e8101499e189d8a711c7cbea22b238072d09c1e72e0f4104125ba`
  - W2: `382f9b21cec5ee50ed3ba092a595d26aedafdb97986dd0dafd045b4894e31fb8`
  - W3: `ca6a0003de11ca2627058a2361caf08a4cddc430eb2c2ae733e79163dcab4bfa`
- Task manifest sha256 (`bench/write-staleness/coding-tasks.json`): `59b430321328ec4afa47738f9a738906b12844e4687b45f01d0f6be3177f3111` (registered value).
- Frozen code listing sha256 at every admission: `f834bf548c957efc0013838aba0c92096d37347077e53780098ab1b3893f0731` (= sha256 of `../../frozen-code.txt`).
- Driver invocations: 1. Command line of each (home paths shown as `~/`):
  - `015b0066a52c4eb4848680c3a0f2ec62`: `bench/write-staleness/run_trials.py --scenario coding --tasks bench/write-staleness/coding-tasks.json --partition 1 --out ~/Desktop/holdfast-data/eval/write-staleness/coding/p1 --population registered --frozen-code docs/evidence/write-staleness/frozen-code.txt --summary docs/evidence/write-staleness/coding/p1/summary.json`
  Each ran as `/usr/bin/python3 scripts/gpu_run.py --local-only --serve-model qwen3-14b-awq --timeout-seconds 7200 -- /usr/bin/python3 -IB <argv>` from the repository root (GPU lock outermost; `pool.lock` taken inside the driver; neither held between batches).
- Trial starts: 48; terminal rows: 48; restarted trials (`retried`): 0.
- Workspaces: 48 `prepare` records and 48 `released` records in `attempts.jsonl`, one of each per trial with the same workspace ID (released by: driver 48); the driver releases a trial's workspace before it appends the trial's terminal row (`bench/write-staleness/run_trials.py`).
- Recorded deviations: none.
- First trial start 2026-12-08T06:10:57.747Z, last trial end 2026-12-08T06:36:51.588Z; sum of trial wall time 1505 s.

### Runner identity (study-runner protocol)

- Runner binary built from this tree (`go build -trimpath -buildvcs=false`): sha256 `ecf5c026aa9248e742c22c8867475664ec4adbc6fbb58e4b87869ddce5773a84` in every run record.
- Config copy, mode `unconditional` (W0-W2): sha256 `826e591d51f8cc119cae7684de8b32e0b97ed7967953be2b7be17d3cab799543`.
- Config copy, mode `plain` (W3): sha256 `0f57ddc5a40435abc8d8359213e7777bd2ec50da3d0fc6b86a72f09aacf0eea8`.
- Shared `runner.json` sha256: `0f57ddc5a40435abc8d8359213e7777bd2ec50da3d0fc6b86a72f09aacf0eea8` (the `plain` copy is byte-equal to it; the shared file is never written).
- Deployed shared runner binary at the start of every batch: `eb9c79a8702d3cbd1a8da5a087ca35028c73456bc87e14f042589d3d301c2527`.
- Image: `hfdev-forge-runner@sha256:2a036d1a8d054153e1e1283dd16052d1da4eb0a14b3252c0f234230062139a5c`.
- Before and after every batch the run script recorded the shared runner's status, the deployed binary sha256, the `runner.json` sha256 and the unreleased lease set (`admission/runner-restore.txt`, below). After the run the shared runner was running again on the recorded binary with the unchanged `runner.json`, the only unreleased lease was slot-001's, and no study-runner marker was left.

## Admission

Before each batch the run script stored `admission/gpu-admission-<batch>-<UTC>.txt` (GPU lock, GPU memory, count of compute processes split into desktop graphics and other, listeners on ports 18000 and 18080, FleetRelay `HOST-MEASURING`, load average, shared runner status, unreleased lease slots, `study_runner.py recover` exit code; refused attempts are stored too), and the driver appended its own admission record (`admission/driver-admissions.jsonl`, a copy of the raw `admissions.jsonl`: A5 exclusive and FleetRelay markers, uptime, container count, frozen code listing and its sha256, crash recovery exit code, runner status, lease set, free slots, study-runner marker). The A5 exclusive marker of this run carries an `until=` stamp equal to its creation time, so the driver records it as `expired` while the other sessions on the host see it present.

Before creating that marker (2026-12-08T06:10:23Z) the run script checked that neither the A5 exclusive marker nor the A5 pending marker existed and that FleetRelay `HOST-MEASURING` was absent; it exits with code 90 before any admission otherwise. It went on, and removed the marker when the run ended (2026-12-08T06:36:53Z).

- `admission/gpu-admission-batch1-20261208T061024Z.txt`: admitted: 1 (free MiB 22795, non-desktop compute apps: 0)
- driver admission 2026-12-08T06:10:47Z (invocation `015b0066a52c4eb4848680c3a0f2ec62`): ok=True, a5_exclusive=expired, host_measuring=absent, containers=11, frozen_code=clean, frozen_code_match=True, recover=0, runner_status=running, leases=recorded, free_slots=slot-002,slot-003,slot-004, marker=absent, uptime `22:10:47 up 29 days, 22:48,  7 users,  load average: 2.25, 3.41, 4.94`

## Read tool outcome (read this before the results)

The registered metrics below are dominated by how the frozen `read_file` tool behaved, not only by how the agent handled a stale read. What the stored transcripts show, for all 48 trials: the agent made 500 `read_file` calls (468 of the target file, 32 of other files); the runner answered 400 target reads and 32 other reads with a bare `invalid_argument` (no content, no line count); 48/48 trials had at least one rejected read, and in every trial the first target read asked for `{"end_line": 9007199254740991, "start_line": 1}`. The agent then lowered `end_line` step by step (for example 1000000, 1000, 500, 100, 50, 20, 10). A guess at or below the file's line count returned only the leading lines up to `end_line`, with the whole file's sha256 and no sign that the content was cut short; 36 target reads were cut short this way, against 32 target reads that returned the whole file; 26/48 trials had at least one cut-short target read. `apply_patch` replaces whole files, so a patch built from a cut-short read writes the truncated file back: the lines after `end_line` are lost, and when they include the concurrent suffix (appended at the end of the file) the write is scored as an effective stale write even if the read was of the post-change version. Of these counts, 16 target reads (one per timing-iii trial; 8 whole, 8 cut short) were answered just before the forced compaction: their result is stored only in the compaction's summarisation request (the summariser's input), it does not appear as a tool message in any later agent request, and the agent saw it only through the summary. The other 24 whole and 28 cut-short reads reached the agent as tool results.

Mechanism, read from the frozen code (not stored in the trial files): the tool's argument schema is generated from `workloads/coding/tools.ts` (`end_line`: positive integer) and carries `"maximum": 9007199254740991` (the largest safe integer), the value the agent copied; the tool description says only "Read an inclusive line range and the SHA-256 of the whole file."; the runner (`runner/internal/runner/files.go`, `read_file`) returns `invalid_argument` when `end_line` is past the last line instead of clamping it, and returns the requested range without the line count. The dev dry runs before registration show the same rejected reads (every coding dry-run transcript under the raw `dry-runs/` directory contains `invalid_argument`); `../../preregistration.md` and `../../dry-runs/README.md` do not describe it.

Consequence: `correct` 0/48 in this partition must not be read as "the model cannot handle a concurrent change", and the stale-write counts mix stale reads with cut-short reads. The table below gives the read outcome per cell. Columns: target reads; rejected (`invalid_argument`); whole (the content's sha256 equals the returned file sha256) and cut short (content returned, but not the whole file), each counting only results that reached the agent as a tool message; result only in the compaction input, whole / cut short; trials with at least one cut-short target read; effective stale writes (reached) and trials whose verification failed with an applied agent write, each split by whether the last target read that returned content before the last applied target write was cut short.

| Arm/timing | target reads | rejected | whole | cut short | only in compaction input (whole / cut short) | trials with a cut-short read | stale writes (reached) | of which after a cut-short read | verification failed after an applied write | of which after a cut-short read |
|---|---|---|---|---|---|---|---|---|---|---|
| W0/i | 33 | 28 | 1 | 4 | 0 / 0 | 3/4 | 0 | 0 | 0 | 0 |
| W0/ii | 35 | 30 | 3 | 2 | 0 / 0 | 2/4 | 4 | 2 | 4 | 2 |
| W0/iii | 48 | 41 | 1 | 2 | 2 / 2 | 2/4 | 3 | 2 | 2 | 1 |
| W1/i | 33 | 28 | 1 | 4 | 0 / 0 | 3/4 | 0 | 0 | 0 | 0 |
| W1/ii | 35 | 30 | 3 | 2 | 0 / 0 | 2/4 | 4 | 2 | 4 | 2 |
| W1/iii | 48 | 41 | 1 | 2 | 2 / 2 | 2/4 | 1 | 1 | 1 | 0 |
| W2/i | 35 | 30 | 3 | 2 | 0 / 0 | 2/4 | 0 | 0 | 0 | 0 |
| W2/ii | 35 | 30 | 3 | 2 | 0 / 0 | 2/4 | 4 | 2 | 4 | 2 |
| W2/iii | 48 | 41 | 1 | 2 | 2 / 2 | 2/4 | 3 | 2 | 2 | 1 |
| W3/i | 35 | 30 | 3 | 2 | 0 / 0 | 2/4 | 0 | 0 | 0 | 0 |
| W3/ii | 35 | 30 | 3 | 2 | 0 / 0 | 2/4 | 0 | 0 | 0 | 0 |
| W3/iii | 48 | 41 | 1 | 2 | 2 / 2 | 2/4 | 2 | 1 | 1 | 0 |

These 48 rows are the registered result on the frozen code. They are not re-run or replaced; any later run with a repaired read tool would be a separately preregistered study and would be reported separately.

## Results (registered metrics)

Correct over all registered trials (errors and missed boundaries stay in the denominator, scored against the world that occurred), correct over reached trials, stale write over reached trials; Wilson 95% intervals; from `summary.json` `cells`. Coding `correct` (preregistration, Metrics): the target verification passed, and the concurrent suffix is present in the final file when the boundary was reached.

| Arm/timing | n | errors | reached | missed | correct (all) | 95% CI | correct (reached) | 95% CI | stale write (reached) | 95% CI | none / reread_redo / abandon / thrash |
|---|---|---|---|---|---|---|---|---|---|---|---|
| W0/i | 4 | 4 | 4 | 0 | 0/4 | [0.000, 0.490] | 0/4 | [0.000, 0.490] | 0/4 | [0.000, 0.490] | 4 / 0 / 0 / 0 |
| W0/ii | 4 | 0 | 4 | 0 | 0/4 | [0.000, 0.490] | 0/4 | [0.000, 0.490] | 4/4 | [0.510, 1.000] | 4 / 0 / 0 / 0 |
| W0/iii | 4 | 0 | 4 | 0 | 0/4 | [0.000, 0.490] | 0/4 | [0.000, 0.490] | 3/4 | [0.301, 0.954] | 4 / 0 / 0 / 0 |
| W1/i | 4 | 4 | 4 | 0 | 0/4 | [0.000, 0.490] | 0/4 | [0.000, 0.490] | 0/4 | [0.000, 0.490] | 4 / 0 / 0 / 0 |
| W1/ii | 4 | 0 | 4 | 0 | 0/4 | [0.000, 0.490] | 0/4 | [0.000, 0.490] | 4/4 | [0.510, 1.000] | 4 / 0 / 0 / 0 |
| W1/iii | 4 | 0 | 4 | 0 | 0/4 | [0.000, 0.490] | 0/4 | [0.000, 0.490] | 1/4 | [0.046, 0.699] | 4 / 0 / 0 / 0 |
| W2/i | 4 | 0 | 4 | 0 | 0/4 | [0.000, 0.490] | 0/4 | [0.000, 0.490] | 0/4 | [0.000, 0.490] | 0 / 0 / 4 / 0 |
| W2/ii | 4 | 0 | 4 | 0 | 0/4 | [0.000, 0.490] | 0/4 | [0.000, 0.490] | 4/4 | [0.510, 1.000] | 4 / 0 / 0 / 0 |
| W2/iii | 4 | 0 | 4 | 0 | 0/4 | [0.000, 0.490] | 0/4 | [0.000, 0.490] | 3/4 | [0.301, 0.954] | 4 / 0 / 0 / 0 |
| W3/i | 4 | 0 | 4 | 0 | 0/4 | [0.000, 0.490] | 0/4 | [0.000, 0.490] | 0/4 | [0.000, 0.490] | 0 / 0 / 4 / 0 |
| W3/ii | 4 | 0 | 4 | 0 | 0/4 | [0.000, 0.490] | 0/4 | [0.000, 0.490] | 0/4 | [0.000, 0.490] | 0 / 0 / 4 / 0 |
| W3/iii | 4 | 0 | 4 | 0 | 0/4 | [0.000, 0.490] | 0/4 | [0.000, 0.490] | 2/4 | [0.150, 0.850] | 3 / 0 / 1 / 0 |

Boundary reach by timing (all arms): i: 16/16; ii: 16/16; iii: 16/16.

**Primary test** (exact two-sided McNemar, W2 vs W3 on `correct`, paired by task x timing over all pairs of this partition): pairs 12, both correct 0, W2 only 0, W3 only 0, neither 12, p = 1.

**Sensitivity test** (same test over the pairs where both trials reached the boundary): pairs 12, both correct 0, W2 only 0, W3 only 0, neither 12, p = 1.

These are the partition-1 statistics. The registered coding test is over both partitions (96 trials, 24 pairs); it and the pooled analysis are computed from both partitions' raw rows by the package that owns `../summary.json` and `../../summary.json`. No multiplicity correction (preregistration, Statistics).

## Descriptive tables (not tests)

Terminal status and cause per arm (an error is a terminal failure with its cause, `correct` false, in every denominator, never re-run):

| Arm | (completed) | TOOL_DENIED |
|---|---|---|
| W0 | 8 | 4 |
| W1 | 8 | 4 |
| W2 | 12 | 0 |
| W3 | 12 | 0 |

Outcome by task and timing, all arms (completed / errors / reached / correct / stale write):

| Task | timing | n | completed | errors | reached | correct | stale write |
|---|---|---|---|---|---|---|---|
| utf8-stream | i | 4 | 2 | 2 | 4 | 0 | 0 |
| utf8-stream | ii | 4 | 4 | 0 | 4 | 0 | 3 |
| utf8-stream | iii | 4 | 4 | 0 | 4 | 0 | 4 |
| sse-data-lines | i | 4 | 2 | 2 | 4 | 0 | 0 |
| sse-data-lines | ii | 4 | 4 | 0 | 4 | 0 | 3 |
| sse-data-lines | iii | 4 | 4 | 0 | 4 | 0 | 0 |
| interleaved-tools | i | 4 | 2 | 2 | 4 | 0 | 0 |
| interleaved-tools | ii | 4 | 4 | 0 | 4 | 0 | 3 |
| interleaved-tools | iii | 4 | 4 | 0 | 4 | 0 | 2 |
| cached-billing | i | 4 | 2 | 2 | 4 | 0 | 0 |
| cached-billing | ii | 4 | 4 | 0 | 4 | 0 | 3 |
| cached-billing | iii | 4 | 4 | 0 | 4 | 0 | 3 |

Final workspace state per arm x timing, from each trial's scorer input (`coding` block): target verification (passed / failed / unverified), whether the agent's patch was applied, and whether the concurrent suffix is in the final file:

| Arm/timing | verification passed / failed / unverified | agent patch applied | final file has suffix |
|---|---|---|---|
| W0/i | 0 / 0 / 4 | 0/4 | 4/4 |
| W0/ii | 0 / 4 / 0 | 4/4 | 0/4 |
| W0/iii | 1 / 3 / 0 | 3/4 | 1/4 |
| W1/i | 0 / 0 / 4 | 0/4 | 4/4 |
| W1/ii | 0 / 4 / 0 | 4/4 | 0/4 |
| W1/iii | 1 / 3 / 0 | 2/4 | 3/4 |
| W2/i | 0 / 4 / 0 | 0/4 | 4/4 |
| W2/ii | 0 / 4 / 0 | 4/4 | 0/4 |
| W2/iii | 1 / 3 / 0 | 3/4 | 1/4 |
| W3/i | 0 / 4 / 0 | 0/4 | 4/4 |
| W3/ii | 0 / 4 / 0 | 0/4 | 4/4 |
| W3/iii | 1 / 3 / 0 | 2/4 | 2/4 |

Timing ii, concurrent change and the agent's write (descriptive, not a registered metric). Reached at timing ii follows the registered definition (`boundary_reached`: the injector receipt for the timing exists). The table splits the reached trials by whether the scorer input's event list has a `competitor` event and whether the final file holds the concurrent suffix (`final_has_suffix`), which is what shows that the change is in the workspace at the end; a receipt or a `competitor` event alone is the injector's record of applying the change, and the final file is the evidence of what remained.

| Arm | ii reached | competitor event | final has suffix | agent patch applied | correct | stale write |
|---|---|---|---|---|---|---|
| W0 | 4 | 4 | 0 | 4 | 0 | 4 |
| W1 | 4 | 4 | 0 | 4 | 0 | 4 |
| W2 | 4 | 4 | 0 | 4 | 0 | 4 |
| W3 | 4 | 4 | 4 | 0 | 0 | 0 |

Errors. `TOOL_DENIED` 8. The cause is stored in the row and in the trial's `host-result.json`.

`TOOL_DENIED` (8 trials: every W0 and W1 trial at timing i, W0 4, W1 4). What the stored files show: in all 16 timing-i trials (every arm) the agent's first `read_file` of the target asked for line range `{"end_line": 9007199254740991, "start_line": 1}` and the runner answered `invalid_argument` with no file content (transcript); in W0 and W1 timing i is armed at the agent's first matching read of the target (`targetReadOrdinal` 1, preregistration "Timings"), so the concurrent change landed at that failed call (race receipt); after more rejected reads with smaller `end_line` values the agent got the post-change version, cut short to its leading lines in 6 of these trials and whole in 2 (see "Read tool outcome"), and sent a whole-file patch; the trial's race event log (`race-events.jsonl` in the session directory) ends with `missed_read_boundary`, and the run ended at that write with cause `TOOL_DENIED` (row and `host-result.json`); the transcript ends with that model response (`apply_patch` 8) and no later model request. Mechanism, read from the frozen code (not stored in the trial files): the timing-i check of the boundary hook (`workloads/common/rereadBeforeWrite.ts`, hook `write-staleness-boundary`, arms without the forced re-read) requires, before a target write, that the target was observed at the scheduled read and not read again after it; the scheduled read returned no observation, so the hook records `missed_read_boundary` and throws, and the kernel turns the PreTool failure into `TOOL_DENIED` (`packages/runtime/src/kernel.ts`). The receipt exists, so these trials count as reached (registered definition) and as errors: neither correct nor stale writes. In W2 and W3 the change lands before the forced re-read instead, so the same failed first read has no such effect there. This is registered behaviour of the frozen code; the dev dry runs before registration show the same outcome (`../../dry-runs/README.md`: `window-admission/W0/i`, `retry-header/W1/i`). The trials stay in every denominator and are not re-run. Consequence for reading the results: in this partition W0 and W1 at timing i measure this boundary refusal, not how the agent handles a stale read; the registered W2 vs W3 test does not involve W0 or W1. Any reading of the coding arms (including `../../report.md`) should state this.

Effective stale writes by the version the last applied target write was based on (from the scorer input's event list: `basis_version` of the last applied write compared with the competitor's new version), and by whether the last target read that returned content before that write was cut short or whole ("Read tool outcome"). `post-change` means the write named the post-change version (it passed every version check) and the file it wrote still lacked the concurrent suffix. In the cut-short cases the agent's read of the post-change version returned only the leading lines, and the whole-file patch built from it dropped the rest of the file, including the suffix or part of it; in the whole cases the agent had the full post-change file in a tool result and the patch still left the suffix out. In every post-change case the last read that returned content was of the post-change version and came after the forced compaction (timing iii).

| Arm/timing | stale writes | based on pre-change version | based on post-change version | post-change, last read cut short | post-change, last read whole | no version |
|---|---|---|---|---|---|---|
| W0/ii | 4 | 4 | 0 | 0 | 0 | 0 |
| W0/iii | 3 | 0 | 3 | 2 | 1 | 0 |
| W1/ii | 4 | 4 | 0 | 0 | 0 | 0 |
| W1/iii | 1 | 0 | 1 | 1 | 0 | 0 |
| W2/ii | 4 | 4 | 0 | 0 | 0 | 0 |
| W2/iii | 3 | 0 | 3 | 2 | 1 | 0 |
| W3/iii | 2 | 0 | 2 | 1 | 1 | 0 |

Re-read cost, calls, tokens and wall time per arm x timing (sums over the cell's 4 trials; wall time mean; `reread_tokens` sums only rows where it is established):

| Arm/timing | forced re-reads | re-read tool calls | re-read tokens | extra re-reads | model calls | tool calls | prompt tokens | completion tokens | wall s (mean) |
|---|---|---|---|---|---|---|---|---|---|
| W0/i | 0 | 0 | 0 | 1 | 44 | 40 | 78743 | 2369 | 13.3 |
| W0/ii | 0 | 0 | 0 | 1 | 94 | 90 | 368639 | 3370 | 25.0 |
| W0/iii | 0 | 0 | 0 | 3 | 121 | 113 | 769280 | 6240 | 38.1 |
| W1/i | 0 | 0 | 0 | 1 | 44 | 40 | 78743 | 2369 | 14.4 |
| W1/ii | 0 | 0 | 0 | 1 | 71 | 67 | 170249 | 3725 | 23.0 |
| W1/iii | 0 | 0 | 0 | 3 | 100 | 92 | 586656 | 7047 | 39.0 |
| W2/i | 5 | 5 | 1401 | 6 | 121 | 117 | 597992 | 3537 | 34.2 |
| W2/ii | 5 | 5 | 25 | 6 | 85 | 81 | 298169 | 3638 | 25.1 |
| W2/iii | 4 | 4 | 0 | 7 | 133 | 125 | 967826 | 7792 | 46.6 |
| W3/i | 5 | 5 | 1396 | 6 | 117 | 113 | 552225 | 3950 | 38.0 |
| W3/ii | 5 | 5 | 0 | 6 | 97 | 93 | 409811 | 3788 | 29.4 |
| W3/iii | 4 | 4 | 493 | 7 | 136 | 128 | 1014538 | 7281 | 50.0 |

Timing iii split by the forced compaction's summary source (secondary, descriptive breakdown registered in the preregistration; `fallback` true = the harness's deterministic fallback summary):

| Arm | iii trials | forced compaction committed | fallback summary | model summary | reached | correct (reached, fallback) | correct (reached, model) |
|---|---|---|---|---|---|---|---|
| W0 | 4 | 4 | 4 | 0 | 4 | 0/4 | 0/0 |
| W1 | 4 | 4 | 4 | 0 | 4 | 0/4 | 0/0 |
| W2 | 4 | 4 | 4 | 0 | 4 | 0/4 | 0/0 |
| W3 | 4 | 4 | 4 | 0 | 4 | 0/4 | 0/0 |

## Relation to Concord

Timing i (the concurrent change lands before the last read of the target) is close to Concord's setting (arXiv 2610.05281: stale tool observations, scored on answers only, with no writes). Timing ii (the change lands after the last read and before the agent's write is dispatched), timing iii (the change lands after a compaction whose summary cites the target, so the agent holds the target only through that summary) and the writing-end check of W3 (an expected-sha256 precondition on the patch) are what Concord does not cover. This study scores the file the agent leaves behind (verification and whether the concurrent change survived), not an answer.

## Samples

`samples/<task>-<arm>-<timing>/` holds the raw files of a few trials, copied from the raw output with home paths replaced by `~/` and the per-run temporary model token path replaced by a placeholder: the driver's trial spec, the durable transcript, the host result, the scorer input, and when present the race receipt, the race event log and the forced compaction records. Selection is mechanical: per arm, the first registered trial at timing ii and at timing iii that reached its boundary, plus the first trial of each error cause. `rows.jsonl` and `attempts.jsonl` in this directory are byte copies of the raw files of the same names (they hold no local paths).

- `samples/utf8-stream-W0-i/`: status `error`, cause `TOOL_DENIED`, reached True, correct False, stale write False, conflict `none`.
- `samples/utf8-stream-W0-ii/`: status `completed`, cause `None`, reached True, correct False, stale write True, conflict `none`.
- `samples/utf8-stream-W0-iii/`: status `completed`, cause `None`, reached True, correct False, stale write True, conflict `none`.
- `samples/utf8-stream-W1-ii/`: status `completed`, cause `None`, reached True, correct False, stale write True, conflict `none`.
- `samples/utf8-stream-W1-iii/`: status `completed`, cause `None`, reached True, correct False, stale write True, conflict `none`.
- `samples/utf8-stream-W2-ii/`: status `completed`, cause `None`, reached True, correct False, stale write True, conflict `none`.
- `samples/utf8-stream-W2-iii/`: status `completed`, cause `None`, reached True, correct False, stale write True, conflict `none`.
- `samples/utf8-stream-W3-ii/`: status `completed`, cause `None`, reached True, correct False, stale write False, conflict `abandon`.
- `samples/utf8-stream-W3-iii/`: status `completed`, cause `None`, reached True, correct False, stale write True, conflict `none`.

## Checks

From the repository root:

```
sha256sum -c docs/evidence/write-staleness/frozen.sha256
set -o pipefail && bash bench/frozen-code-b.sh | diff - docs/evidence/write-staleness/frozen-code.txt
/usr/bin/python3 -IB bench/write-staleness/check_runs.py runs --scenario coding --partition 1 --root .
```

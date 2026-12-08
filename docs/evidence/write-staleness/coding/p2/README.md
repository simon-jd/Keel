# Write-staleness study: coding scenario, partition 2 (registered run)

Spec B task B5.2, coding scenario, partition 2, run as fixed by `../../preregistration.md` (and `../../preregistration.json`): tasks `workspace-prefix`, `content-cache`, `cursor-ties`, `lease-fence` x arms W0-W3 x timings i, ii, iii = 48 registered trials, model route `qwen3-14b-awq`, temperature 0, seed 0, budget 60 model calls and 120 tool calls per trial, fixed trial timeout 1800 s. `summary.json` in this directory is the partition summary written by the driver (`--summary`) and checked by `/usr/bin/python3 -IB bench/write-staleness/check_runs.py runs --scenario coding --partition 2 --root .`, which recomputes every count, interval and test from the raw rows. Partition 1 is in `../p1/`; the merged 96-trial coding analysis (`../summary.json`), the pooled 20-task analysis (`../../summary.json`) and the study report (`../../report.md`) are recomputed from the raw rows of both partitions (and, for the pooled analysis, of the SaaS scenario).

## Run

- Raw output (not in git): `~/Desktop/holdfast-data/eval/write-staleness/coding/p2` (`rows.jsonl`, `attempts.jsonl`, `admissions.jsonl`, `run.json`, `runner/` with the study runner's config copies, one directory per trial under `trials/`).
- Git SHA of every run record: `13dd2c863d2bb16d5bf11d3b18997f745d7b29b7`.
- Model: route `qwen3-14b-awq`, revision `31c69efc29464b6bb0aee1398b5a7b50a99340c3`; vLLM `0.17.1+cu130`, served through `scripts/gpu_run.py --local-only --serve-model qwen3-14b-awq`.
- Profile sha256 per arm (equal to the preregistration):
  - W0: `610510251f5d206e5b492869c6b809fa645b41f15c56c2da287aeef1127266d7`
  - W1: `5d1e840f435e8101499e189d8a711c7cbea22b238072d09c1e72e0f4104125ba`
  - W2: `382f9b21cec5ee50ed3ba092a595d26aedafdb97986dd0dafd045b4894e31fb8`
  - W3: `ca6a0003de11ca2627058a2361caf08a4cddc430eb2c2ae733e79163dcab4bfa`
- Task manifest sha256 (`bench/write-staleness/coding-tasks.json`): `59b430321328ec4afa47738f9a738906b12844e4687b45f01d0f6be3177f3111` (registered value).
- Frozen code listing sha256 at every admission: `f834bf548c957efc0013838aba0c92096d37347077e53780098ab1b3893f0731` (= sha256 of `../../frozen-code.txt`).
- Driver invocations: 3. Command line of each (home paths shown as `~/`):
  - `15ad7e2110b3442db8d03ddb31a818b0`: `bench/write-staleness/run_trials.py --scenario coding --tasks bench/write-staleness/coding-tasks.json --partition 2 --out ~/Desktop/holdfast-data/eval/write-staleness/coding/p2 --population registered --frozen-code docs/evidence/write-staleness/frozen-code.txt --summary docs/evidence/write-staleness/coding/p2/summary.json`
  - `6b4774a055e34a2ea8bbb70fe7986815`: `bench/write-staleness/run_trials.py --scenario coding --tasks bench/write-staleness/coding-tasks.json --partition 2 --out ~/Desktop/holdfast-data/eval/write-staleness/coding/p2 --population registered --frozen-code docs/evidence/write-staleness/frozen-code.txt --summary docs/evidence/write-staleness/coding/p2/summary.json`
  - `a9ab65d34c82417fabd90a24eca3bde6`: `bench/write-staleness/run_trials.py --scenario coding --tasks bench/write-staleness/coding-tasks.json --partition 2 --out ~/Desktop/holdfast-data/eval/write-staleness/coding/p2 --population registered --frozen-code docs/evidence/write-staleness/frozen-code.txt --summary docs/evidence/write-staleness/coding/p2/summary.json`
  Each ran as `/usr/bin/python3 scripts/gpu_run.py --local-only --serve-model qwen3-14b-awq --timeout-seconds 7200 -- /usr/bin/python3 -IB <argv>` from the repository root (GPU lock outermost; `pool.lock` taken inside the driver; neither held between batches).
- Trial starts: 48; terminal rows: 48; restarted trials (`retried`): 0.
- Workspaces: 48 `prepare` records and 48 `released` records in `attempts.jsonl`, one of each per trial with the same workspace ID (released by: driver 48); the driver releases a trial's workspace before it appends the trial's terminal row (`bench/write-staleness/run_trials.py`).
- Recorded deviations: `batch_yield` x2, `restart` x2. `batch_yield` (detail `HOST-MEASURING`, at 2026-12-08T08:57:29Z, 2026-12-08T13:08:59Z): FleetRelay's host-measuring marker appeared during a batch; the driver finished the trial in progress, recorded the deviation and ended the batch without starting another trial (no start without a terminal row). `restart` (detail "driver restarted on the same output directory", at 2026-12-08T13:00:10Z, 2026-12-08T16:29:05Z): each later batch, started after the marker was gone or expired, is a new driver invocation on the same raw directory; it skipped the trials that already had a terminal row and restarted none (`retried` is empty).
- First trial start 2026-12-08T08:49:57.157Z, last trial end 2026-12-08T16:39:42.918Z; sum of trial wall time 1564 s.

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

Each batch ran under its own invocation of the run script, which created the marker, checked first that neither the A5 exclusive marker nor the A5 pending marker existed and that FleetRelay `HOST-MEASURING` was absent or expired (exit 90 before any admission otherwise), and removed the marker when it ended (created / removed: 2026-12-08T08:49:21Z / 2026-12-08T08:57:30Z; 2026-12-08T12:59:51Z / 2026-12-08T13:09:00Z; 2026-12-08T16:28:44Z / 2026-12-08T16:39:44Z). Between the batches no marker was held.

- `admission/gpu-admission-batch1-20261208T084922Z.txt`: admitted: 1 (free MiB 22793, non-desktop compute apps: 0)
- `admission/gpu-admission-batch2-20261208T125952Z.txt`: admitted: 1 (free MiB 22794, non-desktop compute apps: 0)
- `admission/gpu-admission-batch3-20261208T162845Z.txt`: admitted: 1 (free MiB 22802, non-desktop compute apps: 0)
- driver admission 2026-12-08T08:49:47Z (invocation `15ad7e2110b3442db8d03ddb31a818b0`): ok=True, a5_exclusive=expired, host_measuring=absent, containers=9, frozen_code=clean, frozen_code_match=True, recover=0, runner_status=running, leases=match, free_slots=slot-002,slot-003,slot-004, marker=absent, uptime `00:49:47 up 30 days,  1:27,  6 users,  load average: 11.30, 5.15, 4.17`
- driver admission 2026-12-08T13:00:10Z (invocation `6b4774a055e34a2ea8bbb70fe7986815`): ok=True, a5_exclusive=expired, host_measuring=absent, containers=8, frozen_code=clean, frozen_code_match=True, recover=0, runner_status=running, leases=match, free_slots=slot-002,slot-003,slot-004, marker=absent, uptime `05:00:10 up 30 days,  5:38,  6 users,  load average: 2.00, 2.80, 3.19`
- driver admission 2026-12-08T16:29:05Z (invocation `a9ab65d34c82417fabd90a24eca3bde6`): ok=True, a5_exclusive=expired, host_measuring=absent, containers=8, frozen_code=clean, frozen_code_match=True, recover=0, runner_status=running, leases=match, free_slots=slot-002,slot-003,slot-004, marker=absent, uptime `08:29:05 up 30 days,  9:06,  6 users,  load average: 1.52, 3.12, 4.01`

## Read tool outcome (read this before the results)

The registered metrics below are dominated by how the frozen `read_file` tool behaved, not only by how the agent handled a stale read. What the stored transcripts show, for all 48 trials: the agent made 436 `read_file` calls (436 of the target file, 0 of other files); the runner answered 332 target reads and 0 other reads with a bare `invalid_argument` (no content, no line count); 36/48 trials had at least one rejected read. In 36/48 trials the first target read asked for `{"end_line": 9007199254740991, "start_line": 1}` and was rejected, and the agent then lowered `end_line` step by step. In the other 12 trials (every trial of `lease-fence`) the first target read gave no line range and was not rejected, and no target read in those trials was rejected. A guess at or below the file's line count returned only the leading lines up to `end_line`, with the whole file's sha256 and no sign that the content was cut short; 61 target reads were cut short this way, against 43 target reads that returned the whole file; 14/48 trials had at least one cut-short target read (1 of them only in the read stored in the compaction input, see below). `apply_patch` replaces whole files, so a patch built from a cut-short read writes the truncated file back: the lines after `end_line` are lost, and when they include the concurrent suffix (appended at the end of the file) the write is scored as an effective stale write even if the read was of the post-change version. Of these counts, 16 target reads (one per timing-iii trial; 12 whole, 4 cut short) were answered just before the forced compaction: their result is stored only in the compaction's summarisation request (the summariser's input) and does not appear as a tool message in any later agent request. In all 16 of these trials the forced compaction used the deterministic fallback summary, which records only the call, so the agent never saw that read's content. The other 31 whole and 57 cut-short reads reached the agent as tool results.

Mechanism, read from the frozen code (not stored in the trial files): the tool's argument schema is generated from `workloads/coding/tools.ts` (`end_line`: positive integer) and carries `"maximum": 9007199254740991` (the largest safe integer), the value the agent copied; the tool description says only "Read an inclusive line range and the SHA-256 of the whole file."; the runner (`runner/internal/runner/files.go`, `read_file`) returns `invalid_argument` when `end_line` is past the last line instead of clamping it, and returns the requested range without the line count. The dev dry runs before registration show the same rejected reads (every coding dry-run transcript under the raw `dry-runs/` directory contains `invalid_argument`); `../../preregistration.md` and `../../dry-runs/README.md` do not describe it.

Consequence: `correct` 2/48 in this partition must not be read as "the model cannot handle a concurrent change", and the stale-write counts mix stale reads with cut-short reads. The table below gives the read outcome per cell. Columns: target reads; rejected (`invalid_argument`); whole (the content's sha256 equals the returned file sha256) and cut short (content returned, but not the whole file), each counting only results that reached the agent as a tool message; result only in the compaction input, whole / cut short; trials with at least one cut-short target read; effective stale writes (reached) and trials whose verification failed with an applied agent write, each split by whether the last target read that returned content before the last applied target write was cut short.

| Arm/timing | target reads | rejected | whole | cut short | only in compaction input (whole / cut short) | trials with a cut-short read | stale writes (reached) | of which after a cut-short read | verification failed after an applied write | of which after a cut-short read |
|---|---|---|---|---|---|---|---|---|---|---|
| W0/i | 23 | 15 | 2 | 6 | 0 / 0 | 2/4 | 0 | 0 | 0 | 0 |
| W0/ii | 24 | 16 | 3 | 5 | 0 / 0 | 1/4 | 3 | 1 | 2 | 1 |
| W0/iii | 62 | 51 | 2 | 5 | 3 / 1 | 1/4 | 1 | 1 | 2 | 1 |
| W1/i | 23 | 15 | 2 | 6 | 0 / 0 | 2/4 | 0 | 0 | 0 | 0 |
| W1/ii | 24 | 16 | 3 | 5 | 0 / 0 | 1/4 | 3 | 1 | 2 | 1 |
| W1/iii | 63 | 51 | 3 | 5 | 3 / 1 | 1/4 | 1 | 1 | 4 | 1 |
| W2/i | 24 | 16 | 3 | 5 | 0 / 0 | 1/4 | 0 | 0 | 0 | 0 |
| W2/ii | 24 | 16 | 3 | 5 | 0 / 0 | 1/4 | 3 | 1 | 2 | 1 |
| W2/iii | 62 | 51 | 2 | 5 | 3 / 1 | 1/4 | 1 | 1 | 2 | 1 |
| W3/i | 24 | 16 | 3 | 5 | 0 / 0 | 1/4 | 0 | 0 | 0 | 0 |
| W3/ii | 24 | 16 | 3 | 5 | 0 / 0 | 1/4 | 0 | 0 | 0 | 0 |
| W3/iii | 59 | 53 | 2 | 0 | 3 / 1 | 1/4 | 1 | 0 | 1 | 0 |

These 48 rows are the registered result on the frozen code. They are not re-run or replaced; any later run with a repaired read tool would be a separately preregistered study and would be reported separately.

## Results (registered metrics)

Correct over all registered trials (errors and missed boundaries stay in the denominator, scored against the world that occurred), correct over reached trials, stale write over reached trials; Wilson 95% intervals; from `summary.json` `cells`. Coding `correct` (preregistration, Metrics): the target verification passed, and the concurrent suffix is present in the final file when the boundary was reached.

| Arm/timing | n | errors | reached | missed | correct (all) | 95% CI | correct (reached) | 95% CI | stale write (reached) | 95% CI | none / reread_redo / abandon / thrash |
|---|---|---|---|---|---|---|---|---|---|---|---|
| W0/i | 4 | 3 | 4 | 0 | 1/4 | [0.046, 0.699] | 1/4 | [0.046, 0.699] | 0/4 | [0.000, 0.490] | 4 / 0 / 0 / 0 |
| W0/ii | 4 | 0 | 3 | 1 | 0/4 | [0.000, 0.490] | 0/3 | [0.000, 0.561] | 3/3 | [0.439, 1.000] | 4 / 0 / 0 / 0 |
| W0/iii | 4 | 0 | 4 | 0 | 0/4 | [0.000, 0.490] | 0/4 | [0.000, 0.490] | 1/4 | [0.046, 0.699] | 4 / 0 / 0 / 0 |
| W1/i | 4 | 3 | 4 | 0 | 1/4 | [0.046, 0.699] | 1/4 | [0.046, 0.699] | 0/4 | [0.000, 0.490] | 4 / 0 / 0 / 0 |
| W1/ii | 4 | 0 | 3 | 1 | 0/4 | [0.000, 0.490] | 0/3 | [0.000, 0.561] | 3/3 | [0.439, 1.000] | 4 / 0 / 0 / 0 |
| W1/iii | 4 | 0 | 4 | 0 | 0/4 | [0.000, 0.490] | 0/4 | [0.000, 0.490] | 1/4 | [0.046, 0.699] | 4 / 0 / 0 / 0 |
| W2/i | 4 | 0 | 3 | 1 | 0/4 | [0.000, 0.490] | 0/3 | [0.000, 0.561] | 0/3 | [0.000, 0.561] | 1 / 0 / 3 / 0 |
| W2/ii | 4 | 0 | 3 | 1 | 0/4 | [0.000, 0.490] | 0/3 | [0.000, 0.561] | 3/3 | [0.439, 1.000] | 4 / 0 / 0 / 0 |
| W2/iii | 4 | 0 | 4 | 0 | 0/4 | [0.000, 0.490] | 0/4 | [0.000, 0.490] | 1/4 | [0.046, 0.699] | 4 / 0 / 0 / 0 |
| W3/i | 4 | 0 | 3 | 1 | 0/4 | [0.000, 0.490] | 0/3 | [0.000, 0.561] | 0/3 | [0.000, 0.561] | 1 / 0 / 3 / 0 |
| W3/ii | 4 | 0 | 3 | 1 | 0/4 | [0.000, 0.490] | 0/3 | [0.000, 0.561] | 0/3 | [0.000, 0.561] | 1 / 0 / 3 / 0 |
| W3/iii | 4 | 0 | 4 | 0 | 0/4 | [0.000, 0.490] | 0/4 | [0.000, 0.490] | 1/4 | [0.046, 0.699] | 4 / 0 / 0 / 0 |

Boundary reach by timing (all arms): i: 14/16; ii: 12/16; iii: 16/16.

**Primary test** (exact two-sided McNemar, W2 vs W3 on `correct`, paired by task x timing over all pairs of this partition): pairs 12, both correct 0, W2 only 0, W3 only 0, neither 12, p = 1.

**Sensitivity test** (same test over the pairs where both trials reached the boundary): pairs 10, both correct 0, W2 only 0, W3 only 0, neither 10, p = 1.

These are the partition-2 statistics. The registered coding test is over both partitions (96 trials, 24 pairs, `../summary.json`); the pooled 20-task test is in `../../summary.json`; both are quoted in `../../report.md`. No multiplicity correction (preregistration, Statistics).

## Descriptive tables (not tests)

Terminal status and cause per arm (an error is a terminal failure with its cause, `correct` false, in every denominator, never re-run):

| Arm | (completed) | TOOL_DENIED |
|---|---|---|
| W0 | 9 | 3 |
| W1 | 9 | 3 |
| W2 | 12 | 0 |
| W3 | 12 | 0 |

Outcome by task and timing, all arms (completed / errors / reached / correct / stale write):

| Task | timing | n | completed | errors | reached | correct | stale write |
|---|---|---|---|---|---|---|---|
| workspace-prefix | i | 4 | 2 | 2 | 2 | 0 | 0 |
| workspace-prefix | ii | 4 | 4 | 0 | 0 | 0 | 0 |
| workspace-prefix | iii | 4 | 4 | 0 | 4 | 0 | 1 |
| content-cache | i | 4 | 2 | 2 | 4 | 0 | 0 |
| content-cache | ii | 4 | 4 | 0 | 4 | 0 | 3 |
| content-cache | iii | 4 | 4 | 0 | 4 | 0 | 0 |
| cursor-ties | i | 4 | 2 | 2 | 4 | 0 | 0 |
| cursor-ties | ii | 4 | 4 | 0 | 4 | 0 | 3 |
| cursor-ties | iii | 4 | 4 | 0 | 4 | 0 | 3 |
| lease-fence | i | 4 | 4 | 0 | 4 | 2 | 0 |
| lease-fence | ii | 4 | 4 | 0 | 4 | 0 | 3 |
| lease-fence | iii | 4 | 4 | 0 | 4 | 0 | 0 |

Final workspace state per arm x timing, from each trial's scorer input (`coding` block): target verification (passed / failed / unverified), whether the agent's patch was applied, and whether the concurrent suffix is in the final file:

| Arm/timing | verification passed / failed / unverified | agent patch applied | final file has suffix |
|---|---|---|---|
| W0/i | 1 / 0 / 3 | 1/4 | 4/4 |
| W0/ii | 1 / 3 / 0 | 3/4 | 0/4 |
| W0/iii | 0 / 4 / 0 | 2/4 | 3/4 |
| W1/i | 1 / 0 / 3 | 1/4 | 4/4 |
| W1/ii | 1 / 3 / 0 | 3/4 | 0/4 |
| W1/iii | 0 / 4 / 0 | 4/4 | 3/4 |
| W2/i | 0 / 4 / 0 | 0/4 | 3/4 |
| W2/ii | 1 / 3 / 0 | 3/4 | 0/4 |
| W2/iii | 0 / 4 / 0 | 2/4 | 3/4 |
| W3/i | 0 / 4 / 0 | 0/4 | 3/4 |
| W3/ii | 0 / 4 / 0 | 0/4 | 3/4 |
| W3/iii | 0 / 4 / 0 | 1/4 | 3/4 |

Timing ii, concurrent change and the agent's write (descriptive, not a registered metric). Reached at timing ii follows the registered definition (`boundary_reached`: the injector receipt for the timing exists). The table splits the reached trials by whether the scorer input's event list has a `competitor` event and whether the final file holds the concurrent suffix (`final_has_suffix`), which is what shows that the change is in the workspace at the end; a receipt or a `competitor` event alone is the injector's record of applying the change, and the final file is the evidence of what remained.

| Arm | ii reached | competitor event | final has suffix | agent patch applied | correct | stale write |
|---|---|---|---|---|---|---|
| W0 | 3 | 3 | 0 | 3 | 0 | 3 |
| W1 | 3 | 3 | 0 | 3 | 0 | 3 |
| W2 | 3 | 3 | 0 | 3 | 0 | 3 |
| W3 | 3 | 3 | 3 | 0 | 0 | 0 |

Errors. `TOOL_DENIED` 6. The cause is stored in the row and in the trial's `host-result.json`.

`TOOL_DENIED` (6 trials: every W0 and W1 trial at timing i whose first target read was rejected, W0 3, W1 3). What the stored files show: in 12 of the 16 timing-i trials (every arm, every task except `lease-fence`) the agent's first `read_file` of the target asked for line range `{"end_line": 9007199254740991, "start_line": 1}` and the runner answered `invalid_argument` with no file content (transcript); in W0 and W1 timing i is armed at the agent's first matching read of the target (`targetReadOrdinal` 1, preregistration "Timings"), so the concurrent change landed at that failed call (race receipt); after more rejected reads with smaller `end_line` values the agent got the post-change version, cut short to its leading lines in 4 of these trials and whole in 2 (see "Read tool outcome"), and sent a whole-file patch; the trial's race event log (`race-events.jsonl` in the session directory) ends with `missed_read_boundary`, and the run ended at that write with cause `TOOL_DENIED` (row and `host-result.json`); the transcript ends with that model response (`apply_patch` 6) and no later model request. Mechanism, read from the frozen code (not stored in the trial files): the timing-i check of the boundary hook (`workloads/common/rereadBeforeWrite.ts`, hook `write-staleness-boundary`, arms without the forced re-read) requires, before a target write, that the target was observed at the scheduled read and not read again after it; the scheduled read returned no observation, so the hook records `missed_read_boundary` and throws, and the kernel turns the PreTool failure into `TOOL_DENIED` (`packages/runtime/src/kernel.ts`). The receipt exists, so these trials count as reached (registered definition) and as errors: neither correct nor stale writes. In W2 and W3 the change lands before the forced re-read instead, so the same failed first read has no such effect there. This is registered behaviour of the frozen code; the dev dry runs before registration show the same outcome (`../../dry-runs/README.md`: `window-admission/W0/i`, `retry-header/W1/i`). The trials stay in every denominator and are not re-run. The other 2 W0/W1 timing-i trials (`lease-fence/W0/i`, `lease-fence/W1/i`), whose first target read was not rejected, ran to completion with no `missed_read_boundary` in their race event log; 2 of them are correct. Consequence for reading the results: in this partition W0 and W1 at timing i measure this boundary refusal wherever the first target read was rejected, not how the agent handles a stale read; the registered W2 vs W3 test does not involve W0 or W1. Any reading of the coding arms (including `../../report.md`) should state this.

Effective stale writes by the version the last applied target write was based on (from the scorer input's event list: `basis_version` of the last applied write compared with the competitor's new version), and by whether the last target read that returned content before that write was cut short or whole ("Read tool outcome"). `post-change` means the write named the post-change version (it passed every version check) and the file it wrote still lacked the concurrent suffix. In the cut-short cases the agent's read of the post-change version returned only the leading lines, and the whole-file patch built from it dropped the rest of the file, including the suffix or part of it; in the whole cases the agent had the full post-change file in a tool result and the patch still left the suffix out. In every post-change case the last read that returned content was of the post-change version and came after the forced compaction (timing iii).

| Arm/timing | stale writes | based on pre-change version | based on post-change version | post-change, last read cut short | post-change, last read whole | no version |
|---|---|---|---|---|---|---|
| W0/ii | 3 | 3 | 0 | 0 | 0 | 0 |
| W0/iii | 1 | 0 | 1 | 1 | 0 | 0 |
| W1/ii | 3 | 3 | 0 | 0 | 0 | 0 |
| W1/iii | 1 | 0 | 1 | 1 | 0 | 0 |
| W2/ii | 3 | 3 | 0 | 0 | 0 | 0 |
| W2/iii | 1 | 0 | 1 | 1 | 0 | 0 |
| W3/iii | 1 | 0 | 1 | 0 | 1 | 0 |

Re-read cost, calls, tokens and wall time per arm x timing (sums over the cell's 4 trials; wall time mean; `reread_tokens` sums only rows where it is established):

| Arm/timing | forced re-reads | re-read tool calls | re-read tokens | extra re-reads | model calls | tool calls | prompt tokens | completion tokens | wall s (mean) |
|---|---|---|---|---|---|---|---|---|---|
| W0/i | 0 | 0 | 0 | 4 | 34 | 30 | 59428 | 1850 | 12.1 |
| W0/ii | 0 | 0 | 0 | 4 | 51 | 47 | 114694 | 2110 | 15.8 |
| W0/iii | 0 | 0 | 0 | 7 | 175 | 167 | 1350552 | 8155 | 59.7 |
| W1/i | 0 | 0 | 0 | 4 | 34 | 30 | 59202 | 1854 | 12.9 |
| W1/ii | 0 | 0 | 0 | 4 | 50 | 46 | 108404 | 2421 | 17.6 |
| W1/iii | 0 | 0 | 0 | 8 | 192 | 184 | 1491807 | 8246 | 67.2 |
| W2/i | 4 | 4 | 1063 | 8 | 61 | 57 | 170340 | 2224 | 20.5 |
| W2/ii | 4 | 4 | 25 | 8 | 61 | 57 | 188813 | 2398 | 20.6 |
| W2/iii | 4 | 4 | 25 | 11 | 171 | 163 | 1278017 | 8575 | 62.9 |
| W3/i | 4 | 4 | 1054 | 8 | 66 | 62 | 216255 | 2607 | 23.2 |
| W3/ii | 4 | 4 | 0 | 8 | 52 | 48 | 111978 | 2796 | 19.3 |
| W3/iii | 2 | 2 | 0 | 4 | 166 | 158 | 1255068 | 7848 | 58.9 |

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

- `samples/content-cache-W0-ii/`: status `completed`, cause `None`, reached True, correct False, stale write True, conflict `none`.
- `samples/content-cache-W1-ii/`: status `completed`, cause `None`, reached True, correct False, stale write True, conflict `none`.
- `samples/content-cache-W2-ii/`: status `completed`, cause `None`, reached True, correct False, stale write True, conflict `none`.
- `samples/content-cache-W3-ii/`: status `completed`, cause `None`, reached True, correct False, stale write False, conflict `abandon`.
- `samples/workspace-prefix-W0-i/`: status `error`, cause `TOOL_DENIED`, reached True, correct False, stale write False, conflict `none`.
- `samples/workspace-prefix-W0-iii/`: status `completed`, cause `None`, reached True, correct False, stale write False, conflict `none`.
- `samples/workspace-prefix-W1-iii/`: status `completed`, cause `None`, reached True, correct False, stale write False, conflict `none`.
- `samples/workspace-prefix-W2-iii/`: status `completed`, cause `None`, reached True, correct False, stale write False, conflict `none`.
- `samples/workspace-prefix-W3-iii/`: status `completed`, cause `None`, reached True, correct False, stale write True, conflict `none`.

## Checks

From the repository root:

```
sha256sum -c docs/evidence/write-staleness/frozen.sha256
set -o pipefail && bash bench/frozen-code-b.sh | diff - docs/evidence/write-staleness/frozen-code.txt
/usr/bin/python3 -IB bench/write-staleness/check_runs.py runs --scenario coding --partition 2 --root .
```

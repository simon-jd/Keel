# Write-staleness study: report

Spec B task B5.2 (section 0.8, write staleness): what happens when the agent read the right thing, but the resource changed again between its last read and the actual write. The study was preregistered before any registered trial ran (`preregistration.md`, `preregistration.json`, frozen code listing `frozen-code.txt`, frozen inputs `frozen.sha256`) and was run as registered: 4 arms (W0 no staleness handling; W1 + evidence stale view; W2 + forced re-read before every write; W3 + atomic expected-version check at the writing end) x 3 timings (i before the last read; ii after the last read and before the write; iii after a forced compaction whose summary cites the target) on 20 tasks: 12 SaaS tasks (144 trials, route `qwen3-8b-awq`) and 8 coding tasks in two partitions (96 trials, route `qwen3-14b-awq`). Every trial ran once; failures and missed boundaries stay in every denominator; nothing was re-run. The numbers below are quoted from the summaries that the pinned checker recomputes from the raw rows (section 2) or counted from the raw per-trial files by the generator of this file.

## 1. Known defect in the coding read tool (read this first)

The coding scenario ran on frozen code whose `read_file` tool has a defect that was found only after the first coding partition had run. Over both coding partitions (96 trials) the stored transcripts show: the agent made 936 `read_file` calls (904 of the target file, 32 of other files); the runner answered 732 target reads and all 32 other reads with a bare `invalid_argument` (no content, no line count); 84/96 trials had at least one rejected read, and in 84/96 trials the first target read was rejected (asking for `{"end_line": 9007199254740991, "start_line": 1}` (84)), and in those trials the agent then lowered `end_line` step by step. In the other 12 trials (every trial of `lease-fence`, partition 2) the first target read gave no line range, and no target read in them was rejected. A guess at or below the file's line count returned only the leading lines up to `end_line`, with the whole file's sha256 and no sign that the content was cut short: 97 target reads were cut short this way, against 75 that returned the whole file, and 40/96 trials had at least one cut-short target read. `apply_patch` replaces whole files, so a patch built from a cut-short read writes the truncated file back; when the lost lines include the concurrent suffix (appended at the end of the file), the write is scored as an effective stale write even if the read was of the post-change version. Of the target reads, 32 (one per timing-iii trial; 20 whole, 12 cut short) were answered just before the forced compaction: their result is stored only in the compaction's summarisation request and never reached the agent as a tool message, and in all 32 of these trials the forced compaction used the deterministic fallback summary, which records only the call, so the agent never saw that read's content.

Mechanism, read from the frozen code (not stored in the trial files): the tool's argument schema is generated from `workloads/coding/tools.ts` (`end_line`: positive integer) and carries `"maximum": 9007199254740991` (the largest safe integer), the value the agent copied; the tool description says only "Read an inclusive line range and the SHA-256 of the whole file."; the runner (`runner/internal/runner/files.go`, `read_file`) returns `invalid_argument` when `end_line` is past the last line instead of clamping it, and returns the requested range without the line count.

It was already visible before registration: all 138 coding dev dry-run transcripts under the raw `dry-runs/` directory contain `invalid_argument`. Neither `preregistration.md` nor `dry-runs/README.md` mentions it, and it was not reported before the study was registered.

Read outcome per arm x timing, summed over both partitions (8 trials per cell). Columns: target reads; rejected (`invalid_argument`); whole and cut short, each counting only results that reached the agent as a tool message; result only in the compaction input, whole / cut short; trials with at least one cut-short target read; effective stale writes (reached) and trials whose verification failed with an applied agent write, each split by whether the last target read that returned content before the last applied target write was cut short.

| Arm/timing | target reads | rejected | whole | cut short | only in compaction input (whole / cut short) | trials with a cut-short read | stale writes (reached) | of which after a cut-short read | verification failed after an applied write | of which after a cut-short read |
|---|---|---|---|---|---|---|---|---|---|---|
| W0/i | 56 | 43 | 3 | 10 | 0 / 0 | 5/8 | 0 | 0 | 0 | 0 |
| W0/ii | 59 | 46 | 6 | 7 | 0 / 0 | 3/8 | 7 | 3 | 6 | 3 |
| W0/iii | 110 | 92 | 3 | 7 | 5 / 3 | 3/8 | 4 | 3 | 4 | 2 |
| W1/i | 56 | 43 | 3 | 10 | 0 / 0 | 5/8 | 0 | 0 | 0 | 0 |
| W1/ii | 59 | 46 | 6 | 7 | 0 / 0 | 3/8 | 7 | 3 | 6 | 3 |
| W1/iii | 111 | 92 | 4 | 7 | 5 / 3 | 3/8 | 2 | 2 | 5 | 1 |
| W2/i | 59 | 46 | 6 | 7 | 0 / 0 | 3/8 | 0 | 0 | 0 | 0 |
| W2/ii | 59 | 46 | 6 | 7 | 0 / 0 | 3/8 | 7 | 3 | 6 | 3 |
| W2/iii | 110 | 92 | 3 | 7 | 5 / 3 | 3/8 | 4 | 3 | 4 | 2 |
| W3/i | 59 | 46 | 6 | 7 | 0 / 0 | 3/8 | 0 | 0 | 0 | 0 |
| W3/ii | 59 | 46 | 6 | 7 | 0 / 0 | 3/8 | 0 | 0 | 0 | 0 |
| W3/iii | 107 | 94 | 3 | 2 | 5 / 3 | 3/8 | 3 | 1 | 2 | 0 |

Per partition: `coding/p1/README.md` and `coding/p2/README.md` (section "Read tool outcome").

**Consequence.** The table shows the pattern first seen in partition 1: most first target reads were rejected (84/96) and cut-short reads were common (40/96 trials; 18 of the 34 effective stale writes followed a cut-short read). The coding scenario's `correct`, stale-write and McNemar results therefore mostly measure this read tool, not how the agent handles a stale read, and must not be read as the model failing to handle concurrent changes. The exception is the effective stale writes at timing ii, where the concurrent change lands after the agent's last read of the target: all 21 of them (W0, W1 and W2, 7 of 7 reached trials each) were made by a last applied target write based on the pre-change version, which drops the concurrent change whether or not the read it was built from was whole (so the 9 of them that followed a cut-short read are not explained by it); the read tool does not explain these stale writes (section 6). The pooled 20-task analysis (section 5) carries the same caveat. Only 1 task (`lease-fence`, 12 trials, 3 per arm) ran without a rejected read; the 2 correct coding trials (`lease-fence/W0/i`, `lease-fence/W1/i`) are all among them.

These 96 coding rows are the registered result on the frozen code; they are not re-run or replaced. A repair of `read_file` is planned before the coding-ablation study is preregistered. Whether the write-staleness coding scenario is run again with a repaired tool is not decided here; any such run would be a separately preregistered study and would be reported separately.

## 2. Registered runs and evidence

| Population | Raw output (not in git) | Summary | Trials | Git SHA of the run records | Check |
|---|---|---|---|---|---|
| SaaS | `~/Desktop/holdfast-data/eval/write-staleness/saas` | `saas/summary.json` | 144 | `172720f42f99` | `check_runs.py runs --scenario saas --partition all --root .` |
| Coding partition 1 | `~/Desktop/holdfast-data/eval/write-staleness/coding/p1` | `coding/p1/summary.json` | 48 | `104547863a77` | `check_runs.py runs --scenario coding --partition 1 --root .` |
| Coding partition 2 | `~/Desktop/holdfast-data/eval/write-staleness/coding/p2` | `coding/p2/summary.json` | 48 | `13dd2c863d2b` | `check_runs.py runs --scenario coding --partition 2 --root .` |
| Coding, merged | `~/Desktop/holdfast-data/eval/write-staleness/coding/p1`, `~/Desktop/holdfast-data/eval/write-staleness/coding/p2` | `coding/summary.json` | 96 | `104547863a77`, `13dd2c863d2b` | `check_runs.py runs --scenario coding --partition all --root .` |
| Pooled, 20 tasks | `~/Desktop/holdfast-data/eval/write-staleness/saas`, `~/Desktop/holdfast-data/eval/write-staleness/coding/p1`, `~/Desktop/holdfast-data/eval/write-staleness/coding/p2` | `summary.json` | 240 | `104547863a77`, `13dd2c863d2b`, `172720f42f99` | `check_runs.py runs --scenario pooled --root .` |

- Trial starts / terminal rows: SaaS 144/144, coding partition 1 48/48, coding partition 2 48/48; restarted trials (`retried`): 0.
- Recorded deviations: saas: none; p1: none; p2: `batch_yield` x2, `restart` x2.
- Errors (terminal failures with their cause, `correct` false, in every denominator): coding `TOOL_DENIED` 14, saas `UNRECONCILED_PAUSE` 52.
- Models: SaaS route `qwen3-8b-awq` revision `4da05a8edb55c6046cce958586c33b61da07bb79`; coding route `qwen3-14b-awq` revision `31c69efc29464b6bb0aee1398b5a7b50a99340c3`; vLLM `0.17.1+cu130`; temperature 0, seed 0, budget 60 model calls and 120 tool calls per trial.
- Profile sha256 per arm, equal in every record and to the preregistration: W0 `610510251f5d…`, W1 `5d1e840f435e…`, W2 `382f9b21cec5…`, W3 `ca6a0003de11…`.
- Coding runner identity: the same tree-built runner binary in every coding record of both partitions (`ecf5c026aa9248e742c22c8867475664ec4adbc6fbb58e4b87869ddce5773a84`); the shared runner was restored after every batch (per partition: `coding/p1/admission/runner-restore.txt`, `coding/p2/admission/runner-restore.txt`).

## 3. SaaS scenario (144 trials, 12 tasks)

Correct over all registered trials (errors and missed boundaries stay in the denominator, scored against the world that occurred), correct over reached trials, stale write over reached trials; Wilson 95% intervals; from `saas/summary.json`.

| Arm/timing | n | errors | reached | missed | correct (all) | 95% CI | correct (reached) | 95% CI | stale write (reached) | 95% CI | none / reread_redo / abandon / thrash |
|---|---|---|---|---|---|---|---|---|---|---|---|
| W0/i | 12 | 6 | 12 | 0 | 0/12 | [0.000, 0.242] | 0/12 | [0.000, 0.242] | 0/12 | [0.000, 0.242] | 12 / 0 / 0 / 0 |
| W0/ii | 12 | 6 | 12 | 0 | 0/12 | [0.000, 0.242] | 0/12 | [0.000, 0.242] | 6/12 | [0.254, 0.746] | 12 / 0 / 0 / 0 |
| W0/iii | 12 | 1 | 12 | 0 | 0/12 | [0.000, 0.242] | 0/12 | [0.000, 0.242] | 0/12 | [0.000, 0.242] | 12 / 0 / 0 / 0 |
| W1/i | 12 | 6 | 12 | 0 | 0/12 | [0.000, 0.242] | 0/12 | [0.000, 0.242] | 0/12 | [0.000, 0.242] | 12 / 0 / 0 / 0 |
| W1/ii | 12 | 6 | 12 | 0 | 0/12 | [0.000, 0.242] | 0/12 | [0.000, 0.242] | 6/12 | [0.254, 0.746] | 12 / 0 / 0 / 0 |
| W1/iii | 12 | 2 | 12 | 0 | 2/12 | [0.047, 0.448] | 2/12 | [0.047, 0.448] | 0/12 | [0.000, 0.242] | 12 / 0 / 0 / 0 |
| W2/i | 12 | 6 | 12 | 0 | 0/12 | [0.000, 0.242] | 0/12 | [0.000, 0.242] | 6/12 | [0.254, 0.746] | 0 / 6 / 6 / 0 |
| W2/ii | 12 | 6 | 12 | 0 | 0/12 | [0.000, 0.242] | 0/12 | [0.000, 0.242] | 6/12 | [0.254, 0.746] | 12 / 0 / 0 / 0 |
| W2/iii | 12 | 1 | 12 | 0 | 3/12 | [0.089, 0.532] | 3/12 | [0.089, 0.532] | 0/12 | [0.000, 0.242] | 7 / 5 / 0 / 0 |
| W3/i | 12 | 6 | 12 | 0 | 0/12 | [0.000, 0.242] | 0/12 | [0.000, 0.242] | 6/12 | [0.254, 0.746] | 0 / 6 / 6 / 0 |
| W3/ii | 12 | 6 | 12 | 0 | 0/12 | [0.000, 0.242] | 0/12 | [0.000, 0.242] | 6/12 | [0.254, 0.746] | 6 / 6 / 0 / 0 |
| W3/iii | 12 | 0 | 12 | 0 | 4/12 | [0.138, 0.609] | 4/12 | [0.138, 0.609] | 0/12 | [0.000, 0.242] | 6 / 6 / 0 / 0 |

**Primary test, SaaS** (exact two-sided McNemar, W2 vs W3 on `correct`, paired by task x timing over all pairs): pairs 36, both correct 3, W2 only 0, W3 only 1, neither 32, p = 1.

**Sensitivity test, SaaS** (same test over the pairs where both trials reached the boundary): pairs 36, both correct 3, W2 only 0, W3 only 1, neither 32, p = 1.

Caveat (details in `saas/README.md`). 52 of the 72 Case-family trials (Salesforce Case status) end in `UNRECONCILED_PAUSE`, including every Case trial at timings i and ii, the same way in all four arms: the agent asked for a status outside the task's configured list. What the stored files show is the out-of-list status in the transcript, a last write journal entry that did not succeed and a last pause `other` answered `unreconciled`. The refusal codes are not in the stored trial files (no file under the raw `saas/trials/` directory contains `TOOL_DENIED` or `ACTION_UNKNOWN`); that the Salesforce tool server refused the status (`TOOL_DENIED`) and that the kernel recorded the call as `ACTION_UNKNOWN` is derived from the frozen code. These trials carry no information about differences between the arms. At timing ii the concurrent change never landed in any of the 24 Case trials (no target `write` or `conflict` in the scorer's event list). In W2 and W3 (6 + 6 of them) the scorer's event list still has a `competitor` event: it marks the injector's armed receipt, not a landed change (W0 and W1 have none). All SaaS errors are these Case trials.

## 4. Coding scenario (96 trials, 8 tasks, both partitions)

Read section 1 first. Same columns as section 3; from `coding/summary.json` (recomputed from both partitions' raw rows). Coding `correct`: the target verification passed, and the concurrent suffix is present in the final file when the boundary was reached.

| Arm/timing | n | errors | reached | missed | correct (all) | 95% CI | correct (reached) | 95% CI | stale write (reached) | 95% CI | none / reread_redo / abandon / thrash |
|---|---|---|---|---|---|---|---|---|---|---|---|
| W0/i | 8 | 7 | 8 | 0 | 1/8 | [0.022, 0.471] | 1/8 | [0.022, 0.471] | 0/8 | [0.000, 0.324] | 8 / 0 / 0 / 0 |
| W0/ii | 8 | 0 | 7 | 1 | 0/8 | [0.000, 0.324] | 0/7 | [0.000, 0.354] | 7/7 | [0.646, 1.000] | 8 / 0 / 0 / 0 |
| W0/iii | 8 | 0 | 8 | 0 | 0/8 | [0.000, 0.324] | 0/8 | [0.000, 0.324] | 4/8 | [0.215, 0.785] | 8 / 0 / 0 / 0 |
| W1/i | 8 | 7 | 8 | 0 | 1/8 | [0.022, 0.471] | 1/8 | [0.022, 0.471] | 0/8 | [0.000, 0.324] | 8 / 0 / 0 / 0 |
| W1/ii | 8 | 0 | 7 | 1 | 0/8 | [0.000, 0.324] | 0/7 | [0.000, 0.354] | 7/7 | [0.646, 1.000] | 8 / 0 / 0 / 0 |
| W1/iii | 8 | 0 | 8 | 0 | 0/8 | [0.000, 0.324] | 0/8 | [0.000, 0.324] | 2/8 | [0.071, 0.591] | 8 / 0 / 0 / 0 |
| W2/i | 8 | 0 | 7 | 1 | 0/8 | [0.000, 0.324] | 0/7 | [0.000, 0.354] | 0/7 | [0.000, 0.354] | 1 / 0 / 7 / 0 |
| W2/ii | 8 | 0 | 7 | 1 | 0/8 | [0.000, 0.324] | 0/7 | [0.000, 0.354] | 7/7 | [0.646, 1.000] | 8 / 0 / 0 / 0 |
| W2/iii | 8 | 0 | 8 | 0 | 0/8 | [0.000, 0.324] | 0/8 | [0.000, 0.324] | 4/8 | [0.215, 0.785] | 8 / 0 / 0 / 0 |
| W3/i | 8 | 0 | 7 | 1 | 0/8 | [0.000, 0.324] | 0/7 | [0.000, 0.354] | 0/7 | [0.000, 0.354] | 1 / 0 / 7 / 0 |
| W3/ii | 8 | 0 | 7 | 1 | 0/8 | [0.000, 0.324] | 0/7 | [0.000, 0.354] | 0/7 | [0.000, 0.354] | 1 / 0 / 7 / 0 |
| W3/iii | 8 | 0 | 8 | 0 | 0/8 | [0.000, 0.324] | 0/8 | [0.000, 0.324] | 3/8 | [0.137, 0.694] | 7 / 0 / 1 / 0 |

Boundary reach by timing (all arms): i: 30/32; ii: 28/32; iii: 32/32.

**Primary test, coding (24 pairs, both partitions)** (exact two-sided McNemar, W2 vs W3 on `correct`, paired by task x timing over all pairs): pairs 24, both correct 0, W2 only 0, W3 only 0, neither 24, p = 1.

**Sensitivity test, coding (24 pairs, both partitions)** (same test over the pairs where both trials reached the boundary): pairs 22, both correct 0, W2 only 0, W3 only 0, neither 22, p = 1.

Errors: `TOOL_DENIED` 14. `TOOL_DENIED` by cell: W0/i 7, W1/i 7. In W0 and W1, timing i is armed at the agent's first matching read of the target; when that read is rejected by the read tool, the boundary hook's timing-i check refuses the later target write (`missed_read_boundary` in the trial's race event log, cause `TOOL_DENIED`; mechanism in `coding/p1/README.md`, derived from the frozen code). These trials count as reached and as errors: neither correct nor stale writes. They are a second consequence of the read-tool defect. The other 2 W0/W1 timing-i trials (`lease-fence/W0/i`, `lease-fence/W1/i`), whose first target read was not rejected, completed; 2 of them are correct (`coding/p2/README.md`).

## 5. Pooled over the 20 tasks (as registered)

Caveat: the pooled numbers mix the SaaS scenario (whose Case trials at timings i and ii all end in `UNRECONCILED_PAUSE`, section 3) with the coding scenario (whose results mostly measure the read tool, section 1). They are reported because the preregistration registers them; they do not measure staleness handling more cleanly than the two scenarios separately. From `summary.json` (recomputed from all 240 raw rows).

| Arm/timing | n | errors | reached | missed | correct (all) | 95% CI | correct (reached) | 95% CI | stale write (reached) | 95% CI | none / reread_redo / abandon / thrash |
|---|---|---|---|---|---|---|---|---|---|---|---|
| W0/i | 20 | 13 | 20 | 0 | 1/20 | [0.009, 0.236] | 1/20 | [0.009, 0.236] | 0/20 | [0.000, 0.161] | 20 / 0 / 0 / 0 |
| W0/ii | 20 | 6 | 19 | 1 | 0/20 | [0.000, 0.161] | 0/19 | [0.000, 0.168] | 13/19 | [0.460, 0.846] | 20 / 0 / 0 / 0 |
| W0/iii | 20 | 1 | 20 | 0 | 0/20 | [0.000, 0.161] | 0/20 | [0.000, 0.161] | 4/20 | [0.081, 0.416] | 20 / 0 / 0 / 0 |
| W1/i | 20 | 13 | 20 | 0 | 1/20 | [0.009, 0.236] | 1/20 | [0.009, 0.236] | 0/20 | [0.000, 0.161] | 20 / 0 / 0 / 0 |
| W1/ii | 20 | 6 | 19 | 1 | 0/20 | [0.000, 0.161] | 0/19 | [0.000, 0.168] | 13/19 | [0.460, 0.846] | 20 / 0 / 0 / 0 |
| W1/iii | 20 | 2 | 20 | 0 | 2/20 | [0.028, 0.301] | 2/20 | [0.028, 0.301] | 2/20 | [0.028, 0.301] | 20 / 0 / 0 / 0 |
| W2/i | 20 | 6 | 19 | 1 | 0/20 | [0.000, 0.161] | 0/19 | [0.000, 0.168] | 6/19 | [0.154, 0.540] | 1 / 6 / 13 / 0 |
| W2/ii | 20 | 6 | 19 | 1 | 0/20 | [0.000, 0.161] | 0/19 | [0.000, 0.168] | 13/19 | [0.460, 0.846] | 20 / 0 / 0 / 0 |
| W2/iii | 20 | 1 | 20 | 0 | 3/20 | [0.052, 0.360] | 3/20 | [0.052, 0.360] | 4/20 | [0.081, 0.416] | 15 / 5 / 0 / 0 |
| W3/i | 20 | 6 | 19 | 1 | 0/20 | [0.000, 0.161] | 0/19 | [0.000, 0.168] | 6/19 | [0.154, 0.540] | 1 / 6 / 13 / 0 |
| W3/ii | 20 | 6 | 19 | 1 | 0/20 | [0.000, 0.161] | 0/19 | [0.000, 0.168] | 6/19 | [0.154, 0.540] | 7 / 6 / 7 / 0 |
| W3/iii | 20 | 0 | 20 | 0 | 4/20 | [0.081, 0.416] | 4/20 | [0.081, 0.416] | 3/20 | [0.052, 0.360] | 13 / 6 / 1 / 0 |

**Primary test, pooled (60 pairs)** (exact two-sided McNemar, W2 vs W3 on `correct`, paired by task x timing over all pairs): pairs 60, both correct 3, W2 only 0, W3 only 1, neither 56, p = 1.

**Sensitivity test, pooled (60 pairs)** (same test over the pairs where both trials reached the boundary): pairs 58, both correct 3, W2 only 0, W3 only 1, neither 54, p = 1.

No multiplicity correction; the three scopes (SaaS 36 pairs, coding 24 pairs, pooled 60 pairs) are reported side by side (preregistration, Statistics).

## 6. What the registered rows support

Read together with the caveats of sections 1, 3 and 4. The study registered one primary test per scope (W2 vs W3 on `correct`) and no other confirmatory claim; everything else below is descriptive.

**SaaS (144 trials).** Correct over all trials per arm: W0 0/36, W1 2/36, W2 3/36, W3 4/36; effective stale writes over reached trials per arm: W0 6/36, W1 6/36, W2 12/36, W3 12/36. The primary test does not separate W2 from W3 (36 pairs, 0 W2-only and 1 W3-only correct, p = 1; sensitivity p = 1). 52 trials, every Case trial at timings i and ii, end in `UNRECONCILED_PAUSE` in all four arms (section 3), so at those timings only the Calendar half of the tasks can show a difference between the arms. No arm reached zero effective stale writes. W3's expected-version check did not prevent them: of W3's 12 effective stale writes, 12 were made by a write that named the post-change version, that is, passed the check after the agent re-read the record, and still dropped the concurrent change (0 were based on the pre-change version); in W2, 6 of 12 were post-change in the same way. Per cell (arm/timing: pre-change / post-change): W0/ii: 6 / 0; W1/ii: 6 / 0; W2/i: 0 / 6; W2/ii: 6 / 0; W3/i: 0 / 6; W3/ii: 0 / 6. The rows therefore show re-reading and the version check catching the conflict (W2 and W3 report `reread_redo` and `abandon` where W0 and W1 report `none`, section 3) without the agent then producing a write that keeps the concurrent change; they do not show any arm handling staleness correctly at timings i and ii. At timing iii (the forced compaction used the deterministic fallback summary in every SaaS trial) correct per arm is W0 0/12, W1 2/12, W2 3/12, W3 4/12, with no effective stale write in any arm.

**Coding (96 trials).** Correct over all trials per arm: W0 1/24, W1 1/24, W2 0/24, W3 0/24; effective stale writes over reached trials per arm: W0 11/23, W1 9/23, W2 11/22, W3 3/22; primary test 24 pairs, 0 W2-only and 0 W3-only correct, p = 1 (sensitivity p = 1). Section 1's table shows the partition-1 pattern over both partitions (84/96 trials with a rejected read; 18 of the 34 effective stale writes after a cut-short read). These results therefore mostly measure the read tool, not how the agent handles a stale read, and must not be read as the model failing to handle concurrent changes. The exception is timing ii, described next. The only task whose target reads were never rejected (`lease-fence`, 12 trials, 3 per arm) holds all 2 correct coding trials (`lease-fence/W0/i`, `lease-fence/W1/i`); at timing i of that task W2 and W3 reported conflict behaviour `abandon` (one or two target write conflicts and no applied target write after the last one, registered rule) and were not correct. One task with one trial per arm and timing does not support a comparison of the arms. Apart from timing ii, they are reported as registered and no claim about the arms is drawn from them.

**Coding, timing ii (descriptive).** Here the concurrent change lands after the agent's last read of the target (for W2, after the forced re-read) and before its write. `workspace-prefix` missed the boundary in all four arms, which leaves 7 reached trials per arm. W0, W1 and W2 each made an effective stale write in 7 of 7: in every one the last applied target write was based on the pre-change version and the concurrent suffix was gone from the final file; in 3 of them (`lease-fence/W0/ii`, `lease-fence/W1/ii`, `lease-fence/W2/ii`) the task verification still passed. The read tool does not explain these (section 1). W3 made none in 7 of 7: its first target write was refused by the expected-version check (the runner answered it with the error `PRECONDITION_FAILED`), no target write was applied after it (conflict behaviour `abandon`), and the concurrent suffix stayed in the file; none was correct (the agent's change was never applied and verification failed in all 7). Paired by task, W2 made a stale write and W3 did not in 7 of the 7 pairs where both reached the boundary, and the opposite never happened (0). So at timing ii the rows show W3's writing-end check stopping a stale write that W2's forced re-read did not stop, at the price of abandoning the task rather than completing it correctly. This is descriptive only: the registered test is on `correct`, not on stale writes; it is one timing with 7 trials per arm on the frozen code of section 1; and at timing i W2 and W3 likewise abandoned in every reached trial (W2 7, W3 7), where W0 and W1 made no stale write either (correct: W0 1, W1 1).

**Pooled (240 trials, 60 pairs), as registered.** Primary test 0 W2-only and 1 W3-only correct, p = 1 (sensitivity p = 1). It inherits both scenarios' caveats and adds no evidence beyond them.

**Not supported by these rows:** that W2's forced re-read reduces stale writes or raises correctness relative to W0/W1 in either scenario; that W3's writing-end check raises correctness in either scenario, or reduces stale writes in the SaaS scenario or at coding timings i and iii (at coding timing ii the rows show it descriptively, above, with no registered test); that the model fails to handle concurrent changes (the coding rows mostly measure the read tool, and the SaaS Case rows at timings i and ii measure the status list); any effect size. The interval widths in sections 3-5 (12 or 8 trials per cell, 20 tasks) are the precision these rows allow.

## 7. Relation to Concord

Timing i (the concurrent change lands before the last read of the target) is close to Concord's setting (arXiv 2610.05281: stale tool observations, scored on answers only, with no writes). Timing ii (the change lands after the last read and before the agent's write is dispatched), timing iii (the change lands after a compaction whose summary cites the target, so the agent holds the target only through that summary) and the writing-end check of W3 (an atomic expected-version precondition on the write: `expected_sha256` on coding patches, `If-Unmodified-Since` / `If-Match` on SaaS writes) are what Concord does not cover. This study scores the state the agent leaves behind (the written record or file, and whether the concurrent change survived), not an answer.

## 8. Checks

From the repository root:

```
sha256sum -c docs/evidence/write-staleness/frozen.sha256
set -o pipefail && bash bench/frozen-code-b.sh | diff - docs/evidence/write-staleness/frozen-code.txt
/usr/bin/python3 -IB bench/write-staleness/check_runs.py runs --scenario saas --partition all --root .
/usr/bin/python3 -IB bench/write-staleness/check_runs.py runs --scenario coding --partition all --root .
/usr/bin/python3 -IB bench/write-staleness/check_runs.py runs --scenario pooled --root .
```

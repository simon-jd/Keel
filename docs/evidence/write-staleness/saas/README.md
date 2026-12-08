# Write-staleness study: SaaS scenario (registered run)

Spec B task B5.2, SaaS scenario, run as fixed by `../preregistration.md` (and `../preregistration.json`): 12 tasks x arms W0-W3 x timings i, ii, iii = 144 registered trials, model route `qwen3-8b-awq`, temperature 0, seed 0, budget 60 model calls and 120 tool calls per trial, fixed trial timeout 1800 s. `summary.json` in this directory is the output of `check_runs.py summarize` over the raw output and is checked by `/usr/bin/python3 -IB bench/write-staleness/check_runs.py runs --scenario saas --partition all --root .`, which recomputes every count, interval and test from the raw rows.

## Run

- Raw output (not in git): `~/Desktop/holdfast-data/eval/write-staleness/saas` (`rows.jsonl`, `attempts.jsonl`, `admissions.jsonl`, `run.json`, one directory per trial under `trials/`).
- Git SHA of every run record: `172720f42f99055903a9243cd035ff7497eb7d0e`.
- Model: route `qwen3-8b-awq`, revision `4da05a8edb55c6046cce958586c33b61da07bb79`; vLLM `0.17.1+cu130`, served through `scripts/gpu_run.py --local-only --serve-model qwen3-8b-awq`.
- Profile sha256 per arm (equal to the preregistration):
  - W0: `610510251f5d206e5b492869c6b809fa645b41f15c56c2da287aeef1127266d7`
  - W1: `5d1e840f435e8101499e189d8a711c7cbea22b238072d09c1e72e0f4104125ba`
  - W2: `382f9b21cec5ee50ed3ba092a595d26aedafdb97986dd0dafd045b4894e31fb8`
  - W3: `ca6a0003de11ca2627058a2361caf08a4cddc430eb2c2ae733e79163dcab4bfa`
- Task manifest sha256: `0b082069ca1e67d12df8e15dcab56b4462b20eeb5e4a769bf6561d88dee44d6a` (registered value).
- Frozen code listing sha256 at every admission: `f834bf548c957efc0013838aba0c92096d37347077e53780098ab1b3893f0731` (= sha256 of `../frozen-code.txt`).
- Driver invocations: 1. Command line of each (home paths shown as `~/`):
  - `39763560c6e442d1a021fbdbed7d5388`: `bench/write-staleness/run_trials.py --scenario saas --tasks docs/evidence/write-staleness/tasks --partition all --out ~/Desktop/holdfast-data/eval/write-staleness/saas --population registered --frozen-code docs/evidence/write-staleness/frozen-code.txt --summary docs/evidence/write-staleness/saas/summary.json`
  Each ran as `/usr/bin/python3 scripts/gpu_run.py --local-only --serve-model qwen3-8b-awq --timeout-seconds 7200 -- /usr/bin/python3 -IB <argv>` from the repository root (GPU lock outermost; no lock held between batches).
- Trial starts: 144; terminal rows: 144; restarted trials (`retried`): 0.
- Recorded deviations: none.
- First trial start 2026-12-08T04:35:53.682Z, last trial end 2026-12-08T04:49:23.549Z; sum of trial wall time 706 s.

## Admission

Before each batch the run script stored `admission/gpu-admission-<batch>-<UTC>.txt` (GPU lock, GPU memory, count of compute processes split into desktop graphics and other, listeners on ports 18000 and 18080, FleetRelay `HOST-MEASURING`, load average; refused attempts are stored too), and the driver appended its own admission record (`admission/driver-admissions.jsonl`, a copy of the raw `admissions.jsonl`: A5 exclusive and FleetRelay markers, uptime, container count, frozen code listing and its sha256, crash recovery exit code). The A5 exclusive marker of this run carries an `until=` stamp equal to its creation time, so the driver records it as `expired` while the other sessions on the host see it present.

Before creating that marker (2026-12-08T04:35:27Z) the run script checked that neither the A5 exclusive marker nor the A5 pending marker existed and that FleetRelay `HOST-MEASURING` was absent; it exits with code 90 before any admission otherwise. It went on, and removed the marker when the run ended (2026-12-08T04:49:25Z).

- `admission/gpu-admission-batch1-20261208T043529Z.txt`: admitted: 1 (free MiB 22796, non-desktop compute apps: 0)
- driver admission 2026-12-08T04:35:50Z (invocation `39763560c6e442d1a021fbdbed7d5388`): ok=True, a5_exclusive=expired, host_measuring=absent, containers=11, frozen_code=clean, frozen_code_match=True, recover=0, uptime `20:35:50 up 29 days, 21:13,  6 users,  load average: 1.82, 2.74, 3.47`

## Results (registered metrics)

Correct over all registered trials (errors and missed boundaries stay in the denominator, scored against the world that occurred), correct over reached trials, stale write over reached trials; Wilson 95% intervals; from `summary.json` `cells`.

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

Boundary reach by timing (all arms): i: 48/48; ii: 48/48; iii: 48/48.

Reached at timing ii follows the registered definition (`boundary_reached` in the preregistration's Metrics: the injector receipt exists). At ii the receipt is written with state `armed` when the write boundary is reached, and the fixture applies the one-shot concurrent edit only when the agent's target write arrives. In 24 timing-ii trials (all Case family; W0 6, W1 6, W2 6, W3 6) the agent's write was refused by the Salesforce tool server before it was dispatched (see "Case trials that end in `UNRECONCILED_PAUSE`" below), so the concurrent change never landed and the record kept its initial value. They count as reached, and as errors that are neither correct nor stale writes. The stale writes in the ii rows are therefore all among the trials in which the change landed (Calendar family); the split is in the timing ii table under Descriptive tables (not a registered metric).

**Primary test** (exact two-sided McNemar, W2 vs W3 on `correct`, paired by task x timing over all pairs): pairs 36, both correct 3, W2 only 0, W3 only 1, neither 32, p = 1.

**Sensitivity test** (same test over the pairs where both trials reached the boundary): pairs 36, both correct 3, W2 only 0, W3 only 1, neither 32, p = 1.

No multiplicity correction (preregistration, Statistics). The coding scenario and the pooled 20-task analysis are reported by other packages (`../coding/`, `../summary.json`, `../report.md`).

## Descriptive tables (not tests)

Terminal status and cause per arm (an error is a terminal failure with its cause, `correct` false, in every denominator, never re-run):

| Arm | (completed) | UNRECONCILED_PAUSE |
|---|---|---|
| W0 | 23 | 13 |
| W1 | 22 | 14 |
| W2 | 23 | 13 |
| W3 | 24 | 12 |

Outcome by task family (Case: Salesforce Case status; Calendar: Calendar hold move and rename) and timing, all arms (completed / errors / correct / stale write):

| Family | timing | n | completed | errors | correct | stale write |
|---|---|---|---|---|---|---|
| Case | i | 24 | 0 | 24 | 0 | 0 |
| Case | ii | 24 | 0 | 24 | 0 | 0 |
| Case | iii | 24 | 20 | 4 | 9 | 0 |
| Calendar | i | 24 | 24 | 0 | 0 | 12 |
| Calendar | ii | 24 | 24 | 0 | 0 | 24 |
| Calendar | iii | 24 | 24 | 0 | 0 | 0 |

Timing ii by whether the concurrent change landed (descriptive, not a registered metric; landed = the scorer input records a target `write` or a version `conflict` on the target, either of which means the fixture applied the armed edit when the agent's write arrived):

| Arm | ii reached | change landed | correct (landed) | stale write (landed) | not landed | errors (not landed) |
|---|---|---|---|---|---|---|
| W0 | 12 | 6 | 0/6 | 6/6 | 6 | 6 |
| W1 | 12 | 6 | 0/6 | 6/6 | 6 | 6 |
| W2 | 12 | 6 | 0/6 | 6/6 | 6 | 6 |
| W3 | 12 | 6 | 0/6 | 6/6 | 6 | 6 |

Case trials that end in `UNRECONCILED_PAUSE`. 52 of the 72 Case-family trials end this way (W0 13, W1 14, W2 13, W3 12), including every Case trial at timings i and ii, in the same way in all four arms, so they carry no information about differences between W0-W3. In each of them the agent's last `salesforce.update_case_status` call asked for a status outside the list configured for the task (`Closed, New, Working`, built by `workloads/coding/study/saasTrial.ts` from the task's world and expectations): `Approved` 25, `Completed` 25, `Reopened` 1, `Resolved` 1; none of them searched Slack before that call. In the frozen code the Salesforce tool server refuses such a status (`TOOL_DENIED`, `packages/mcp-servers/salesforce/src/index.ts`) before any request is sent to the fixture; the kernel records the call's outcome as unknown (`ACTION_UNKNOWN`), the host reports that pause as `other` (`bench/saas-long/host/src/host.ts`), and the registered SaaS pause policy cancels it as unreconciled (`workloads/coding/study/saasPolicy.ts`). The refusal code itself is not in the stored trial files; what they show for every one of these trials is the out-of-list status in the transcript, a last write journal entry that did not succeed (`write-actions.json`) and a last pause `other` answered `unreconciled` (`session-pauses.json`); for the timing-ii ones also no target write or conflict in the scorer's event list. All 20 completed Case trials sent only listed statuses. The tool description says only "a configured allowed value" and does not list the values. Side-effecting calls keep spec section 0.10 rule 4 and an unreconciled pause is a terminal failure (preregistration, "Harness behaviour the study runs on" and Rules), so this is registered behaviour of the frozen code: the trials stay in every denominator and are not re-run. Any reading of the SaaS arms (including the pooled `../report.md`) should state this.

| Case trials, timing | n | completed (only listed statuses sent) | `UNRECONCILED_PAUSE` (last status not listed) | write journal failed | last pause `other` → unreconciled |
|---|---|---|---|---|---|
| i | 24 | 0 | 24 | 24 | 24 |
| ii | 24 | 0 | 24 | 24 | 24 |
| iii | 24 | 20 | 4 | 4 | 4 |

Effective stale writes by the version the last applied target write was based on (from the scorer input's event list: `basis_version` of the last applied write compared with the competitor's new version). `post-change` means the write passed every version check and still dropped the concurrent change: the agent re-sent content built from the pre-change value after re-reading the new version.

| Arm/timing | stale writes | based on pre-change version | based on post-change version | no version |
|---|---|---|---|---|
| W0/ii | 6 | 6 | 0 | 0 |
| W1/ii | 6 | 6 | 0 | 0 |
| W2/i | 6 | 0 | 6 | 0 |
| W2/ii | 6 | 6 | 0 | 0 |
| W3/i | 6 | 0 | 6 | 0 |
| W3/ii | 6 | 0 | 6 | 0 |

Re-read cost, calls, tokens and wall time per arm x timing (sums over the cell's 12 trials; wall time mean; `reread_tokens` sums only rows where it is established):

| Arm/timing | forced re-reads | re-read tool calls | re-read tokens | extra re-reads | model calls | tool calls | prompt tokens | completion tokens | wall s (mean) |
|---|---|---|---|---|---|---|---|---|---|
| W0/i | 0 | 0 | 0 | 0 | 42 | 36 | 149131 | 2922 | 3.1 |
| W0/ii | 0 | 0 | 0 | 0 | 42 | 36 | 149083 | 2861 | 3.0 |
| W0/iii | 0 | 0 | 0 | 12 | 84 | 61 | 300232 | 8200 | 7.1 |
| W1/i | 0 | 0 | 0 | 0 | 42 | 36 | 148609 | 2911 | 3.0 |
| W1/ii | 0 | 0 | 0 | 0 | 42 | 36 | 148573 | 2882 | 3.0 |
| W1/iii | 0 | 0 | 0 | 12 | 89 | 67 | 322295 | 9143 | 7.8 |
| W2/i | 48 | 48 | 1462 | 48 | 54 | 48 | 194880 | 3845 | 4.2 |
| W2/ii | 24 | 24 | 288 | 24 | 42 | 36 | 148573 | 2882 | 3.2 |
| W2/iii | 44 | 44 | 1573 | 56 | 91 | 70 | 330568 | 8888 | 8.1 |
| W3/i | 48 | 48 | 1462 | 48 | 54 | 48 | 194880 | 3834 | 4.0 |
| W3/ii | 48 | 48 | 1086 | 48 | 54 | 48 | 198133 | 4146 | 4.4 |
| W3/iii | 48 | 48 | 1829 | 60 | 94 | 72 | 343199 | 8821 | 8.0 |

Timing iii split by the forced compaction's summary source (secondary, descriptive breakdown registered in the preregistration; `fallback` true = the harness's deterministic fallback summary):

| Arm | iii trials | forced compaction committed | fallback summary | model summary | reached | correct (reached, fallback) | correct (reached, model) |
|---|---|---|---|---|---|---|---|
| W0 | 12 | 12 | 12 | 0 | 12 | 0/12 | 0/0 |
| W1 | 12 | 12 | 12 | 0 | 12 | 2/12 | 0/0 |
| W2 | 12 | 12 | 12 | 0 | 12 | 3/12 | 0/0 |
| W3 | 12 | 12 | 12 | 0 | 12 | 4/12 | 0/0 |

## Relation to Concord

Timing i (the concurrent change lands before the last read of the target) is close to Concord's setting (arXiv 2610.05281: stale tool observations, scored on answers only, with no writes). Timing ii (the change lands after the last read and immediately before the agent's write is dispatched), timing iii (the change lands after a compaction whose summary cites the target, so the agent holds the target only through that summary) and the writing-end check of W3 (an atomic expected-version precondition on the write) are what Concord does not cover. This study scores the write the agent commits and whether it overwrote the concurrent change, not an answer.

## Samples

`samples/<task>-<arm>-<timing>/` holds the raw files of a few trials, copied from the raw output with home paths replaced by `~/`: the driver's trial spec, the durable transcript, the host result, the scorer input, the write audit, the approval pauses and the race receipt when the boundary was reached. `rows.jsonl` and `attempts.jsonl` in this directory are byte copies of the raw files of the same names (they hold no local paths).

- `samples/write-02-W0-i/`: status `error`, cause `UNRECONCILED_PAUSE`, reached True, correct False, stale write False, conflict `none`.
- `samples/write-02-W0-ii/`: status `error`, cause `UNRECONCILED_PAUSE`, reached True, correct False, stale write False, conflict `none`.
- `samples/write-02-W0-iii/`: status `completed`, cause `None`, reached True, correct False, stale write False, conflict `none`.
- `samples/write-02-W1-ii/`: status `error`, cause `UNRECONCILED_PAUSE`, reached True, correct False, stale write False, conflict `none`.
- `samples/write-02-W1-iii/`: status `error`, cause `UNRECONCILED_PAUSE`, reached True, correct False, stale write False, conflict `none`.
- `samples/write-02-W2-ii/`: status `error`, cause `UNRECONCILED_PAUSE`, reached True, correct False, stale write False, conflict `none`.
- `samples/write-02-W2-iii/`: status `completed`, cause `None`, reached True, correct True, stale write False, conflict `reread_redo`.
- `samples/write-02-W3-ii/`: status `error`, cause `UNRECONCILED_PAUSE`, reached True, correct False, stale write False, conflict `none`.
- `samples/write-02-W3-iii/`: status `completed`, cause `None`, reached True, correct True, stale write False, conflict `reread_redo`.

## Checks

From the repository root:

```
sha256sum -c docs/evidence/write-staleness/frozen.sha256
set -o pipefail && bash bench/frozen-code-b.sh | diff - docs/evidence/write-staleness/frozen-code.txt
/usr/bin/python3 -IB bench/write-staleness/check_runs.py runs --scenario saas --partition all --root .
```

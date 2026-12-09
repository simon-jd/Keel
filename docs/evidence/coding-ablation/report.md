# Coding-agent harness ablation (E0-E3): report

Spec B task B3.3. Forge's 20 held-out tasks were run once under each of the four registered harness profiles E0-E3 with Qwen3-14B-AWQ at temperature 0, as fixed by `preregistration.md` / `preregistration.json` before any held-out result existed. Partition 1 (the first 10 tasks, `p1/`) and partition 2 (the last 10, `p2/`) were run by two packages on the same frozen code; `summary.json` in this directory is the registered 80-episode analysis, written by the frozen checker from both partitions' raw rows:

```sh
/usr/bin/python3 -IB bench/coding/check_runs.py summarize --partition all --population registered --out docs/evidence/coding-ablation/summary.json ~/Desktop/holdfast-data/eval/coding-ablation/p1/E0 ~/Desktop/holdfast-data/eval/coding-ablation/p1/E1 ~/Desktop/holdfast-data/eval/coding-ablation/p1/E2 ~/Desktop/holdfast-data/eval/coding-ablation/p1/E3 ~/Desktop/holdfast-data/eval/coding-ablation/p2/E0 ~/Desktop/holdfast-data/eval/coding-ablation/p2/E1 ~/Desktop/holdfast-data/eval/coding-ablation/p2/E2 ~/Desktop/holdfast-data/eval/coding-ablation/p2/E3
/usr/bin/python3 -IB bench/coding/check_runs.py runs --partition all --root .
```

The second command recomputes every count, interval and test in `summary.json` from the raw rows and checks the run records against the preregistration (profile sha256, model, route, frozen code, runner identity, population). Counts, intervals, tests and costs in this report are copied from `summary.json`, `p1/summary.json` or `p2/summary.json`; the per-task outcome matrix comes from the raw rows; the marker times come from the run logs; the transcript observations (section "Transcript observations") are counted from the raw transcripts by the rules stated there.

## Profiles

| profile | sha256 | what it adds |
|---|---|---|
| E0 | `d9f9034eb12d74a2c8d44663fc1b63257d4b1bd53e02bb24a8d5214bde2b2c0e` | Kernel and coding tools only. No evidence refresh and no stale view (hook coding-command-approval only), context mode none (no compaction), no subagent. |
| E1 | `8322801b3a2fafe344ab2d00eb3c7aace5d6987cc88d1aa59b4ef5d6e34d5d18` | E0 plus evidence refresh and the stale view (hook evidence-stale-view): tool-result content whose evidence version changed is replaced by a stale notice before the model sees it. |
| E2 | `cb25a24f7f572445d86fc278b5dbefbe0d996356b303d7555d01801eff901713` | E1 plus compaction (context mode compact). |
| E3 | `451458247117582061ba2a8c81f5c54076861ebf0852c3e4693c139eb63b8d02` | E2 plus a reviewer subagent (workloads/coding/agents/reviewer.md, run by workloads/coding/reviewer.ts) that inspects the diff before finish: when the coder calls finish, the reviewer runs its own bounded loop with read-only tools (8 model calls and 16 tool calls per invocation) and its report returns to the coder as the result of that finish call; the coder's next finish on the same diff is admitted, a changed diff is reviewed again, at most 3 invocations per episode; a finish after the third review is admitted without a review and counted as an unreviewed admit. |

The E2 cell is the preregistration's wording. Context mode `compact` (E2 and E3) does two things: it compacts the context when the context-pressure threshold is reached, and it offers the internal tools `update_plan` and `update_progress` in every root request (9 tools offered against E1's 7). Internal tools are executed by the harness kernel and do not use the external tool budget, so their calls count as model calls but not as tool calls: the registered `tool_calls.root` is the checkpoint's `used.toolCalls`, which counts external tools only.

Every episode: model route `qwen3-14b-awq` (revision `31c69efc29464b6bb0aee1398b5a7b50a99340c3`), vLLM `0.17.1+cu130`, temperature 0, seed 0, root budget 60 model calls and 120 tool calls, episode timeout 1800 s, runner verification of the task's target command against the hidden tests in the episode's workspace.

## Repaired read_file

Both partitions ran on the repaired `read_file` tool (repair package B3.3-readfix, merge `2984be39098c4138b0eb0a2d2b2d9c977c4ce41f`): an `end_line` past the last line is served up to the last line and every successful read reports `end_line` and `total_lines`. The write-staleness coding scenario (`docs/evidence/write-staleness/`, B5.2c1 and B5.2c) ran before that repair, when most first reads of the target were rejected. Coding numbers of the two studies are therefore not comparable, and this report makes no comparison between them. The per-partition READMEs count `read_file` outcomes per profile (`p1/README.md`, `p2/README.md`, section "Read tool outcome").

## Run

- Raw output (not in git): `~/Desktop/holdfast-data/eval/coding-ablation/p1/E0`, `~/Desktop/holdfast-data/eval/coding-ablation/p1/E1`, `~/Desktop/holdfast-data/eval/coding-ablation/p1/E2`, `~/Desktop/holdfast-data/eval/coding-ablation/p1/E3`, `~/Desktop/holdfast-data/eval/coding-ablation/p2/E0`, `~/Desktop/holdfast-data/eval/coding-ablation/p2/E1`, `~/Desktop/holdfast-data/eval/coding-ablation/p2/E2`, `~/Desktop/holdfast-data/eval/coding-ablation/p2/E3`.
- Git SHA of the run records: `0172b0d709e101d1a8d458990f316e35094fa4ff`, `4b1bdb52b5f3d163927de765ecb21961a9b01a5a`. Partition 1 ran at `4b1bdb52b5f3d163927de765ecb21961a9b01a5a` and partition 2 at `0172b0d709e101d1a8d458990f316e35094fa4ff`; the commits between them add only partition 1's evidence under `p1/`, and the driver verified at every admission that the frozen code listing (`bench/frozen-code-b.sh`) equalled `frozen-code.txt`.
- Study runner binary: `54720f5cfbba8fde3e3c2898e9ac7e6ff8f40fe3a665a1f4d746c5b99ebba591`; shared runner restored to `eb9c79a8702d3cbd1a8da5a087ca35028c73456bc87e14f042589d3d301c2527` with its unchanged `runner.json` after every batch (study-runner protocol, mode `plain`).
- Invocations: 8 (one `scripts/gpu_run.py` invocation per profile and partition; the windows, argv and host load of each are listed in `p1/README.md` and `p2/README.md`).
- Rows: 80 of 80 registered; restarted episodes: none.

## Admission

Before every batch the measurement script checked the four GPU conditions (GPU lock free, only desktop graphics processes on the GPU, at least 19661 MiB free, ports 18000 and 18080 free), that the FleetRelay `HOST-MEASURING` marker was absent or expired, that neither A5 marker (`codex/A5-EXCLUSIVE`, `codex/A5-PENDING`) existed, that `study_runner.py recover` exited 0, that the shared runner was running and that the unreleased lease set was only slot-001. The per-batch decision records are in `p1/admission/` and `p2/admission/`.

Having checked that no A5 marker existed, the script itself created `codex/A5-EXCLUSIVE` just before the first batch of its partition, with `until` equal to its creation time, and removed it after the last batch. Every other Holdfast package treats the marker as present and stays off the host; the frozen driver, which yields to an A5-EXCLUSIVE marker without a past `until`, reads this one as expired, so the driver's admission records (`admissions.jsonl`, copied for partition 2 as `p2/admission/driver-admissions-<E>.jsonl`) show `"a5_exclusive": "expired"` for this study's own marker. Marker lifetimes:

- partition 1: created 2026-12-08T21:17:43Z, removed 2026-12-08T21:41:37Z;
- partition 2: created 2026-12-09T06:34:11Z, removed 2026-12-09T07:03:37Z.

## Verified fixes (registered primary metric)

k counts episodes with status `completed` whose runner verification verdict is `passed`; errors, timeouts and `unverified` episodes stay in the denominator as not passed. Wilson score 95% intervals.

| profile | k/20 | Wilson 95% | partition 1 k/10 | Wilson 95% | partition 2 k/10 | Wilson 95% | failed | unverified | errors |
|---|---|---|---|---|---|---|---|---|---|
| E0 | 7/20 | 0.181–0.567 | 4/10 | 0.168–0.687 | 3/10 | 0.108–0.603 | 12 | 1 | 0 |
| E1 | 7/20 | 0.181–0.567 | 4/10 | 0.168–0.687 | 3/10 | 0.108–0.603 | 13 | 0 | 0 |
| E2 | 6/20 | 0.145–0.519 | 4/10 | 0.168–0.687 | 2/10 | 0.057–0.510 | 13 | 1 | 0 |
| E3 | 5/20 | 0.112–0.469 | 4/10 | 0.168–0.687 | 1/10 | 0.018–0.404 | 14 | 1 | 0 |

## Paired tests

Exact two-sided McNemar test for each of the six registered profile pairs, pairing the 20 tasks on verified pass: left only = tasks passed by the left profile only, right only = by the right profile only, p = min(1, 2 P(X <= min(b, c))) with X ~ Binomial(b + c, 1/2).

| pair | tasks | left only | right only | exact p |
|---|---|---|---|---|
| E0 vs E1 | 20 | 0 | 0 | 1 |
| E0 vs E2 | 20 | 4 | 3 | 1 |
| E0 vs E3 | 20 | 4 | 2 | 0.6875 |
| E1 vs E2 | 20 | 4 | 3 | 1 |
| E1 vs E3 | 20 | 4 | 2 | 0.6875 |
| E2 vs E3 | 20 | 1 | 0 | 1 |

Six tests were run, all reported here, none selected afterwards, and no multiplicity correction was applied (as registered). With 20 tasks the fewest discordant tasks that can reach p < 0.05 is 6, all in one direction (6:0 gives p = 0.03125; 5:0 gives p = 0.0625), so an effect smaller than that cannot be detected by this design.

Per-task outcome (P = verified pass, F = failed, U = unverified, X = error or timeout):

| task | partition | E0 | E1 | E2 | E3 |
|---|---|---|---|---|---|
| subscriber-acks | 1 | P | P | P | P |
| idempotency-body | 1 | P | P | P | P |
| patch-preflight | 1 | F | F | F | F |
| cancelled-slot | 1 | P | P | F | F |
| deadline-clock | 1 | P | P | P | P |
| parallel-context | 1 | F | F | U | U |
| nested-ranges | 1 | F | F | P | P |
| line-reference | 1 | F | F | F | F |
| unicode-lookup | 1 | F | F | F | F |
| nested-symbols | 1 | F | F | F | F |
| terminal-usage | 2 | F | F | F | F |
| retry-classification | 2 | P | P | F | F |
| explicit-overrides | 2 | F | F | F | F |
| utf8-backpressure | 2 | F | F | F | F |
| expiry-offset | 2 | P | P | F | F |
| failed-run-cost | 2 | F | F | P | P |
| latency-tail | 2 | U | F | P | F |
| unknown-charge | 2 | F | F | F | F |
| bounded-log-tail | 2 | F | F | F | F |
| redirect-cycle | 2 | P | P | F | F |

## Cost and other registered metrics (descriptive)

| profile | model calls root / compaction / reviewer / total | tool calls root / reviewer / total | prompt tokens root / reviewer / total | completion tokens root / reviewer / total | wall s total / median / max | UNKNOWN | reviewer invocations | unreviewed admits |
|---|---|---|---|---|---|---|---|---|
| E0 | 307 / 0 / 0 / 307 | 288 / 0 / 288 | 1563951 / 0 / 1563951 | 15033 / 0 / 15033 | 406.2 / 13.1 / 95.2 | 0 | 0 | 0 |
| E1 | 476 / 0 / 0 / 476 | 459 / 0 / 459 | 3293000 / 0 / 3293000 | 21698 / 0 / 21698 | 764.4 / 17.2 / 139.4 | 0 | 0 | 0 |
| E2 | 367 / 0 / 0 / 367 | 249 / 0 / 249 | 1879927 / 0 / 1879927 | 15231 / 0 / 15231 | 500.2 / 17.5 / 65.2 | 0 | 0 | 0 |
| E3 | 806 / 3 / 20 / 829 | 757 / 0 / 757 | 7016123 / 18806 / 7034929 | 27235 / 3261 / 30496 | 1326.7 / 67.9 / 159.1 | 0 | 20 | 0 |

Wall time is descriptive only (the host was shared; the per-invocation host load is in the partition READMEs) and never decides a result. Token counts sum the usage of every model response; the root part includes compaction calls, the reviewer part is the E3 reviewer subagent, and total is their sum (registered metric `tokens`, per part and in total).

Errors: none of the 80 episodes ended in an error or timeout.

`unverified` episodes (the hidden tests ran, but the grader does not count a workspace that changed files outside the task's allowed patch paths, `workloads/coding/verification.ts:155`; reasons from each episode's `verification.json`): `parallel-context/E2` (changed_outside_allowed_paths), `parallel-context/E3` (changed_outside_allowed_paths), `latency-tail/E0` (changed_outside_allowed_paths, test_ids_changed).

## Transcript observations (descriptive, not registered)

Counted from the raw root-loop transcripts (`transcript.jsonl` of each episode, compaction summarizer calls excluded): tool calls are the tool calls in the model's responses, including internal tools; `CANDIDATE_UNCHANGED` counts distinct tool results, by tool call id over all requests, in which `finish` was called on a candidate that had not changed since its last verification and the earlier verification was returned (`workloads/coding/tools.ts`); a result after the episode's last model call is not counted. These are not registered metrics and decide no result.

| profile | tools offered | `update_plan` calls (episodes) | `update_progress` calls (episodes) | `finish` calls | `CANDIDATE_UNCHANGED` results | episodes with 5 or more |
|---|---|---|---|---|---|---|
| E0 | 7 | 0 (0) | 0 (0) | 126 | 104 | 8/20 |
| E1 | 7 | 0 (0) | 0 (0) | 237 | 215 | 9/20 |
| E2 | 9 | 20 (20) | 80 (11) | 145 | 123 | 6/20 |
| E3 | 9 | 20 (20) | 12 (12) | 624 | 581 | 14/20 |

First point at which the runs of two profiles differ, per task (tool call ids ignored). A first difference in a tool result is split into: the stale view's notice where the other run got the content ("stale notice"); results that are equal once the values that differ between any two runs are masked ("run-unique ids only": the workspace id in `file://` URIs and, in a `finish` result, the verification operation id and the receipt's run id, object key, sha256 and byte size); and any other difference.

| pair | first difference in a tool result | of which stale notice | of which run-unique ids only | of which other | identical messages, different response | other |
|---|---|---|---|---|---|---|
| E0 vs E1 | 20 | 15 | 5 | 0 | 0 | 0 |
| E1 vs E2 | 0 | 0 | 0 | 0 | 20 | 0 |
| E2 vs E3 | 20 | 0 | 13 | 7 | 0 | 0 |

## Reading the results

- **No registered test detects a difference.** Verified fixes were 7/20 (E0), 7/20 (E1), 6/20 (E2) and 5/20 (E3), with overlapping Wilson intervals. All six exact McNemar tests have p >= 0.6875; the largest discordance is 4:2 (E0 or E1 against E3), well short of the 6:0 that this design needs for p < 0.05. The study therefore does not show that any of the profile additions (evidence refresh with the stale view; context mode `compact`; the reviewer subagent) changes the verified fix rate of this model on these 20 tasks, and it cannot exclude effects of up to several tasks in either direction. Compaction itself was hardly exercised: the compaction summarizer ran 0 times under E2 and 3 times under E3 in 40 episodes, because the context-pressure threshold was almost never reached. This study therefore did not test compaction; what E2 adds to E1 in these runs is, in practice, the plan and progress tools that context mode `compact` offers (see Profiles).
- **Decoding was deterministic up to the first difference.** In each of the 20 E0/E1 task pairs and each of the 20 E2/E3 pairs, the runs received identical responses to identical requests until the first difference, which is in the content of a tool result (20/20 for E0/E1, 20/20 for E2/E3; section "Transcript observations"). Differences between these runs therefore start with what the harness returned from a tool, not with sampling. That tool result need not differ in substance. Some values differ between any two runs whatever the profile (the workspace id in `file://` URIs, and the operation id, run id and receipt object key, sha256 and size returned by `finish`); they are part of the model's input, and in some tasks a difference in these values alone was followed by a different response. Two runs of the same profile can therefore take different courses, and the differences in course and cost between profiles cannot all be attributed to the profiles' features. For E2/E3, 13 of the 20 first differences are stale notices that differ only in the workspace id; in 13 of these the responses stayed identical until the next difference, which in 13 is the reviewer's `REVIEW_REQUIRED` result under E3. In the other 7 E2/E3 tasks the first difference is a tool result that differs in substance; in 7 of them it is the reviewer's `REVIEW_REQUIRED` result under E3. So the substantive separation of E2 and E3 is the reviewer's result.
- **E0 and E1 pass and fail the same tasks.** On all 20 tasks the verified outcome is the same under E0 and E1 (0:0 discordant). E1 used more root model calls (476 against 307) and about twice the prompt tokens, so E1 episodes took a different course without any verified outcome changing. In 15 of the 20 tasks the first differing tool result is E1's stale-view notice where E0 received the file content. In the other 5 (`patch-preflight`, `parallel-context`, `terminal-usage`, `failed-run-cost`, `unknown-charge`) it is the verification result of `finish`, which differs only in run-unique ids (operation id, run id, receipt object key, sha256 and size); until then all messages of the two runs are identical, so the stale view had not changed anything. In 3 of these (`terminal-usage`, `failed-run-cost`, `unknown-charge`) the model gave a different response at that same call; in `patch-preflight` the responses separated at a later call, and in `parallel-context` not within the calls both runs made. These 5 tasks account for 37 of E1's 169 extra root model calls and about 0.3 M of its 1.7 M extra root prompt tokens. So not all of the E0-to-E1 difference in course and cost comes from E1's features, and this report does not attribute individual tool-result differences.
- **E2 differs from E1 by the two added internal tools.** Under context mode `compact`, every root request also offers `update_plan` and `update_progress` (9 tools against E1's 7). In 20/20 tasks the E1 and E2 runs receive identical messages until, at the same call, the same messages produce a different response, and in 16 of the 20 that first different E2 response is a call to `update_plan`. The E2 model called `update_plan` 20 times (20 of 20 episodes) and `update_progress` 80 times (11 episodes); under E3 the counts are 20 (20) and 12 (12). These calls count as model calls but not as tool calls, which is why E2's 367 model calls stand against 249 tool calls. Compaction ran 0 times under E2, so the E1-to-E2 differences originate from the added tools in the request, not from compaction; which of the task-level outcome changes follow from which tool use is not established.
- **E2 and E3 also pass the same tasks except one** (`latency-tail`, passed under E2 only), and both move away from E0/E1 in both directions: they pass `nested-ranges` and `failed-run-cost` (E2 also `latency-tail`), which E0 and E1 do not, and fail `cancelled-slot`, `retry-classification`, `expiry-offset` and `redirect-cycle`, which E0 and E1 pass (E2 differs from E0 on 7 tasks, 4:3; E3 on 6, 4:2). The two directions nearly cancel in the totals.
- **E3 costs more than E2, mostly in its root loop, and did not raise the rate.** E3 used 829 model calls and about 7.0 M prompt tokens against 367 and 1.9 M for E2, and its median episode wall time was 67.9 s against 17.5 s (wall time is descriptive only). The reviewer subagent itself is a small part of that: it ran 20 times (once per episode, 0 unreviewed admits) with 20 model calls, 0 tool calls and 18,806 prompt / 3,261 completion tokens, 0.3% of E3's prompt tokens. The rest is E3's root loop, 806 model calls against 367 under E2. In the transcripts, most of the extra root calls are repeated `finish` calls on a candidate that had not changed since its last verification, each answered with `CANDIDATE_UNCHANGED`: 581 such results under E3, 5 or more in 14 of 20 episodes, against 123 (6 episodes) under E2, 215 (9) under E1 and 104 (8) under E0; `finish` accounts for 624 of E3's 757 root tool calls. This describes what was observed; the study does not establish why the coder repeated `finish` more often under E3. E3 passed one task fewer than E2 (`latency-tail`).
- **No failure was hidden in the denominator.** None of the 80 episodes ended in an error or timeout, UNKNOWN outcomes were 0 everywhere, and no episode was restarted. Three episodes are `unverified` and count as not passed: `parallel-context` under E2 and E3, and `latency-tail` under E0. In all three the workspace changed files outside the task's allowed patch paths; for `latency-tail/E0` the grader also recorded that the test ids changed (reasons per episode under "Cost and other registered metrics").
- **Scope.** These are one model (Qwen3-14B-AWQ), temperature 0, one seed and 20 tasks, run once per profile; the findings say nothing about other models, larger budgets or other task sets. They are not comparable with the write-staleness coding scenario, which ran before the `read_file` repair (see above).

## Files

- `preregistration.md`, `preregistration.json`, `frozen.sha256`, `frozen-code.txt`: the registration (B3.3p).
- `p1/`, `p2/`: per-partition summary, README, admission records and 40 redacted samples each (B3.3r1, B3.3r).
- `summary.json`: the registered 80-episode analysis (this package).
- `dry-runs/`, `readfix-dry-run/`: development-split dry runs before registration; not part of the result.

# Coding-agent harness ablation: preregistration

Study `coding-ablation` (spec-b.md, task B3.3 (preregistration) and section 0.8 (coding-agent harness ablation)). Does each harness feature added in E1, E2 and E3 change how many Forge held-out repair tasks Qwen3-14B-AWQ fixes with a verified patch, and at what cost in tokens, model and tool calls and wall time?

This file and `preregistration.json` carry the same registration; the JSON is the machine-readable copy that `bench/coding/check_runs.py prereg` validates.

| | |
|---|---|
| Start SHA | `2984be39098c4138b0eb0a2d2b2d9c977c4ce41f` |
| | Reference only: the holdfast-track head this package started from (B3.3-readfix merged). The checker never compares git SHAs with it and never reads git history. |
| Frozen code listing | `docs/evidence/coding-ablation/frozen-code.txt`, sha256 `ef452347beee62945c64bbb53c1bb41e86e0539689599f8c350ad38d4aea35cf` |
| Delta to the write-staleness listing | `docs/evidence/coding-ablation/frozen-code-delta.txt`, sha256 `b6e00fabe372326efb995be40598746f1f035636873361a8ef0bdc7270335027` |
| Frozen inputs | `docs/evidence/coding-ablation/frozen.sha256`, sha256 `d7fce5c9323c1287e091c52e48e7ca4afebab1593d8b779e47302a1f710a3f2c` (45 files) |
| Checker | `bench/coding/check_runs.py`, sha256 `997c690fc4614ba384d7aa23e039d71f67ac20db3cbb4dbda6cf7efc6eb7b1cd` |
| Driver | `bench/coding/run_forge_tasks.py`, sha256 `ec1eae83ff418a1cde1a2ad254dd64dd11e83f6bd74cc65f0d0d3043a8538b30` |
| Schema | `holdfast.coding-ablation.preregistration/v1` |

## The read_file repair

Package B3.3-readfix, merged at `2984be39098c4138b0eb0a2d2b2d9c977c4ce41f`.

- read_file serves an end_line past the last line up to the last line instead of rejecting it with invalid_argument; every successful result reports end_line and total_lines; the tool descriptions say so (no parameter changes); evidence capture anchors the returned range and refuses a result whose total_lines disagrees with the file (EVIDENCE_UNAVAILABLE).
- The coding ablation runs on the write-staleness frozen code plus this repair: frozen-code-delta.txt is the complete difference between the two listings, and its paths lie inside the repair package's code paths (runner/internal/runner/files.go, tests directly in runner/internal/runner/, workloads/coding/).
- The write-staleness coding scenario (B5.2c1, B5.2c) ran before this repair, on the code listed in docs/evidence/write-staleness/frozen-code.txt, where most first reads of the target were rejected. Coding numbers of the two studies are not comparable without stating this; the report makes no cross-study comparison that ignores it.

Paths in the delta (`frozen-code-delta.txt`):

- `runner/internal/runner/files.go`
- `runner/internal/runner/read_clamp_test.go`
- `workloads/coding/evidence.ts`
- `workloads/coding/reviewer.ts`
- `workloads/coding/test/readClamp.test.ts`
- `workloads/coding/tools.ts`

## Profiles

| profile | file | sha256 | definition |
|---|---|---|---|
| E0 | `bench/coding/profiles/E0.json` | `d9f9034eb12d74a2c8d44663fc1b63257d4b1bd53e02bb24a8d5214bde2b2c0e` | Kernel and coding tools only. No evidence refresh and no stale view (hook coding-command-approval only), context mode none (no compaction), no subagent. |
| E1 | `bench/coding/profiles/E1.json` | `8322801b3a2fafe344ab2d00eb3c7aace5d6987cc88d1aa59b4ef5d6e34d5d18` | E0 plus evidence refresh and the stale view (hook evidence-stale-view): tool-result content whose evidence version changed is replaced by a stale notice before the model sees it. |
| E2 | `bench/coding/profiles/E2.json` | `cb25a24f7f572445d86fc278b5dbefbe0d996356b303d7555d01801eff901713` | E1 plus compaction (context mode compact). |
| E3 | `bench/coding/profiles/E3.json` | `451458247117582061ba2a8c81f5c54076861ebf0852c3e4693c139eb63b8d02` | E2 plus a reviewer subagent (workloads/coding/agents/reviewer.md, run by workloads/coding/reviewer.ts) that inspects the diff before finish: when the coder calls finish, the reviewer runs its own bounded loop with read-only tools (8 model calls and 16 tool calls per invocation) and its report returns to the coder as the result of that finish call; the coder's next finish on the same diff is admitted, a changed diff is reviewed again, at most 3 invocations per episode; a finish after the third review is admitted without a review and counted as an unreviewed admit. |

All four profiles: hook coding-command-approval, offload off, skills off, eager tool loading, no system prompt override, prompt layout stable_prefix, root budget 60 model calls and 120 tool calls. Each profile differs from the previous one only by its named feature (B3.3d unit test compares the four files).

E3 reviewer block (equal to `E3.json`): budget modelCalls 8, toolCalls 16, maxInvocations 3. E3 only. The reviewer budget is per invocation (modelCalls 8, toolCalls 16, maxInvocations 3), separate from the root loop's budget: reviewer calls never consume the root's 60 model and 120 tool calls. Rows report them separately (model_calls.reviewer, tool_calls.reviewer, tokens.reviewer) and within the episode totals.

## Tasks, partitions and episodes

- Forge evals (30 tasks: 10 dev, 20 held-out) pinned by runner/configs/forge-fixtures.json; manifest sha256 = STATUS record forge_fixtures_manifest_sha256 (B3.2).
- Forge manifest sha256: `037b14d2c5ee613d08d1b8bfef508f11eaf7639a5986101903f2141bfed75b6a`.
- Held-out task material and hidden tests stay outside git: the runner mounts the trusted tests read-only, and published samples carry no held-out content.
- The 10 dev tasks are used only for development. Driver work and dry runs used window-admission and retry-header only; the other 8 dev tasks are the write-staleness coding scenario's tasks and never run in an ablation episode. No held-out episode has run before this preregistration (the checker's dry-run mode refuses held-out tasks).
- Partition 1 = the first 10 held-out tasks in runner/configs/forge-fixtures.json order (B3.3r1), partition 2 = the last 10 (B3.3r). The split is by task, so every profile pair is compared within a task inside one partition and the merged 80-episode analysis equals the unsplit one.

| partition | tasks (forge-fixtures.json order) | episodes |
|---|---|---|
| 1 | subscriber-acks, idempotency-body, patch-preflight, cancelled-slot, deadline-clock, parallel-context, nested-ranges, line-reference, unicode-lookup, nested-symbols | 40 |
| 2 | terminal-usage, retry-classification, explicit-overrides, utf8-backpressure, expiry-offset, failed-run-cost, latency-tail, unknown-charge, bounded-log-tail, redirect-cycle | 40 |

Episode IDs (format `<task>/<profile>`, 80 in total; every task runs under E0, E1, E2 and E3):

- Partition 1: `subscriber-acks/E0`, `subscriber-acks/E1`, `subscriber-acks/E2`, `subscriber-acks/E3`, `idempotency-body/E0`, `idempotency-body/E1`, `idempotency-body/E2`, `idempotency-body/E3`, `patch-preflight/E0`, `patch-preflight/E1`, `patch-preflight/E2`, `patch-preflight/E3`, `cancelled-slot/E0`, `cancelled-slot/E1`, `cancelled-slot/E2`, `cancelled-slot/E3`, `deadline-clock/E0`, `deadline-clock/E1`, `deadline-clock/E2`, `deadline-clock/E3`, `parallel-context/E0`, `parallel-context/E1`, `parallel-context/E2`, `parallel-context/E3`, `nested-ranges/E0`, `nested-ranges/E1`, `nested-ranges/E2`, `nested-ranges/E3`, `line-reference/E0`, `line-reference/E1`, `line-reference/E2`, `line-reference/E3`, `unicode-lookup/E0`, `unicode-lookup/E1`, `unicode-lookup/E2`, `unicode-lookup/E3`, `nested-symbols/E0`, `nested-symbols/E1`, `nested-symbols/E2`, `nested-symbols/E3`
- Partition 2: `terminal-usage/E0`, `terminal-usage/E1`, `terminal-usage/E2`, `terminal-usage/E3`, `retry-classification/E0`, `retry-classification/E1`, `retry-classification/E2`, `retry-classification/E3`, `explicit-overrides/E0`, `explicit-overrides/E1`, `explicit-overrides/E2`, `explicit-overrides/E3`, `utf8-backpressure/E0`, `utf8-backpressure/E1`, `utf8-backpressure/E2`, `utf8-backpressure/E3`, `expiry-offset/E0`, `expiry-offset/E1`, `expiry-offset/E2`, `expiry-offset/E3`, `failed-run-cost/E0`, `failed-run-cost/E1`, `failed-run-cost/E2`, `failed-run-cost/E3`, `latency-tail/E0`, `latency-tail/E1`, `latency-tail/E2`, `latency-tail/E3`, `unknown-charge/E0`, `unknown-charge/E1`, `unknown-charge/E2`, `unknown-charge/E3`, `bounded-log-tail/E0`, `bounded-log-tail/E1`, `bounded-log-tail/E2`, `bounded-log-tail/E3`, `redirect-cycle/E0`, `redirect-cycle/E1`, `redirect-cycle/E2`, `redirect-cycle/E3`

## Model, sampling, budget, timeout

- Model Qwen/Qwen3-14B-AWQ, route `qwen3-14b-awq`, revision `31c69efc29464b6bb0aee1398b5a7b50a99340c3`; served as `keel-local` by vLLM 0.17.1+cu130. Recorded in every run record from the local vLLM distribution METADATA; one value for the study.
- Sampling: temperature 0, seed 0.
- Budget: 60 model calls and 120 tool calls for the root loop. Root loop budget, the same in every E profile and in every episode spec. Compaction summarizer calls (E2, E3) go through the harness's normal compaction path and count against the root's 60 model calls; rows report them separately as model_calls.compaction.
- Episode timeout: episode_timeout_s = 1800 s; batch limit 3500 s. Every episode runs with the fixed timeout episode_timeout_s = 1800 s (run_forge_tasks.EPISODE_TIMEOUT_S). An episode starts only while a full window (timeout + SIGTERM grace 30 s + cleanup reserve 45 s = 1875 s) is left in the batch of at most 3500 s of driver time; otherwise the batch ends with a batch_limit deviation and the episode runs in a later batch with the same --out. No episode is shortened by a batch end. batch_limit is a recorded deviation, not a failure.

## Execution

Wrapper: python3 scripts/gpu_run.py --local-only --serve-model qwen3-14b-awq (GPU lock outermost).

```sh
python3 scripts/gpu_run.py --local-only --serve-model qwen3-14b-awq --timeout-seconds 7200 -- /usr/bin/python3 -IB bench/coding/run_forge_tasks.py --split heldout --profile <E> --partition 1 --out ~/Desktop/holdfast-data/eval/coding-ablation/p1/<E> --batch-seconds 3500
python3 scripts/gpu_run.py --local-only --serve-model qwen3-14b-awq --timeout-seconds 7200 -- /usr/bin/python3 -IB bench/coding/run_forge_tasks.py --split heldout --profile <E> --partition 2 --out ~/Desktop/holdfast-data/eval/coding-ablation/p2/<E> --batch-seconds 3500
/usr/bin/python3 -IB bench/coding/check_runs.py summarize --partition 1 --population registered --out docs/evidence/coding-ablation/p1/summary.json ~/Desktop/holdfast-data/eval/coding-ablation/p1/E0 ~/Desktop/holdfast-data/eval/coding-ablation/p1/E1 ~/Desktop/holdfast-data/eval/coding-ablation/p1/E2 ~/Desktop/holdfast-data/eval/coding-ablation/p1/E3
/usr/bin/python3 -IB bench/coding/check_runs.py summarize --partition 2 --population registered --out docs/evidence/coding-ablation/p2/summary.json ~/Desktop/holdfast-data/eval/coding-ablation/p2/E0 ~/Desktop/holdfast-data/eval/coding-ablation/p2/E1 ~/Desktop/holdfast-data/eval/coding-ablation/p2/E2 ~/Desktop/holdfast-data/eval/coding-ablation/p2/E3
```

`<E>` is E0, E1, E2, E3 in turn.

- One raw directory per partition and profile, <out> = ~/Desktop/holdfast-data/eval/coding-ablation/p<partition>/<E> (phase-b5.md section 4.2, B3.3r1 contract item 3). Within a partition the profiles run in the order E0, E1, E2, E3, each batch one driver invocation for one profile; the driver runs the profile's 10 tasks in forge-fixtures.json order, and the next batch resumes the same <out> until all 10 have terminal rows before the next profile starts. Episodes land in <out>/episodes/<task>/<E>/.
- The held-out driver defaults --frozen-code to docs/evidence/coding-ablation/frozen-code.txt and refuses a batch when bench/frozen-code-b.sh exits non-zero or its output differs; every run record carries frozen_code_sha256.
- After finish the runner runs the task's target command against the hidden tests in the episode's workspace; verification.json carries the verdict, the receipt and the operation id.

## Metrics

- **verified**: Verified fix: the row's verified value from the runner's verification receipt (verification.json verdict passed, failed or unverified; passed without a receipt or operation id counts as unverified). k counts rows with status completed and verified passed; an error or timeout row is a failure whatever its verification says. Reported as k/20 per profile over both partitions (k/10 per partition).
- **tokens**: Prompt and completion tokens summed from the usage of every model response in the episode's transcripts: root loop (including compaction calls) and E3 reviewer, reported per part and in total; null when any response lacks usage.
- **model_calls**: Model responses in the transcripts: root loop calls, compaction summarizer calls (call ids containing :compact:), reviewer calls, and their total.
- **tool_calls**: Root loop tool calls from the stored checkpoint usage (used.toolCalls) and reviewer tool calls from the reviewer journal, and their total; null when a part cannot be established.
- **wall_s**: Wall time of the episode host process from its start to its exit (driver monotonic clock), including verification and, for E3, the reviewer's calls. Descriptive only: reported as total, median and max per profile with the per-invocation host_load record; it never decides a result.
- **unknown_outcomes**: UNKNOWN count: the number of actions in the episode's unknown-actions.json (operations whose outcome the harness could not establish); null when the file is missing.
- **errors**: Rows with status error (host error, harness refusal, timeout, closed_unfinished), with their causes.
- **reviewer**: E3: reviewer invocations and unreviewed admits (distinct diffs admitted after the third review).

## Statistics

- Interval: Wilson score 95% (wilson-95, z = 1.959963984540054) for every k/n; none when n = 0.
- Test: mcnemar-exact-two-sided for all six profile pairs: E0/E1, E0/E2, E0/E3, E1/E2, E1/E3, E2/E3.
- Per profile pair, the 20 held-out tasks (both partitions merged) paired by task on verified pass (counts_as_pass); left_only and right_only count the discordant tasks.
- Exact two-sided binomial test on the discordant tasks: p = min(1, 2 * P(X <= min(b, c))) with X ~ Binomial(b + c, 1/2); p = 1 when there is no discordant pair.
- All six pairs are reported with their exact p; none is selected afterwards and no correction is applied, and the report states that six tests were run. With 20 tasks the fewest discordant tasks that can reach p < 0.05 is 6, all in one direction (6:0, p = 0.03125; 5:0 gives p = 0.0625), so a small effect can go undetected; the report states this.
- Per profile, descriptive only: tokens, model and tool calls (root, compaction, reviewer, total), wall time (total, median, max), UNKNOWN count, errors, reviewer invocations and unreviewed admits; per partition k/10 with Wilson 95%.

## Runner identity and the study-runner protocol

Every episode runs under the study-runner protocol in mode plain: the runner binary is built from the measurement tree with go build -trimpath -buildvcs=false and serves the shared deployment (journal, slots, signing key, socket) with a config copy byte-equal to runner.json. Every run record carries the tree binary sha256, the modes ([plain]), the config-copy sha256, the shared runner.json sha256, the deployed binary sha256, the unreleased lease set and the image reference with digest; within the study all records show one tree binary sha256, one image and one shared runner.json sha256. The measurement packages require the recorded deployed binary to be eb9c79a8702d3cbd1a8da5a087ca35028c73456bc87e14f042589d3d301c2527 and the unreleased lease set to be only slot-001.

| expected | value |
|---|---|
| tree_binary_sha256 | `54720f5cfbba8fde3e3c2898e9ac7e6ff8f40fe3a665a1f4d746c5b99ebba591` |
| deployed_binary_sha256 | `eb9c79a8702d3cbd1a8da5a087ca35028c73456bc87e14f042589d3d301c2527` |
| shared_runner_json_sha256 | `0f57ddc5a40435abc8d8359213e7777bd2ec50da3d0fc6b86a72f09aacf0eea8` |
| image | `hfdev-forge-runner@sha256:2a036d1a8d054153e1e1283dd16052d1da4eb0a14b3252c0f234230062139a5c` |

Observed in the repaired dev dry run readfix-1 (runner code unchanged since); the rule is equality within the study, not this value.

Study-runner protocol (PLAN-B5 phase-b5.md section 4.1 revision 6):

- gpu_run.py GPU lock outermost; pool.lock inside the driver (runner/scripts/pool_lock.py acquire) from the first stop to the verified restore; neither held between batches.
- The study runner keeps the session's environment and process tag, never holds pool.lock, and never outlives the session that started it.
- ~/Desktop/holdfast-data/eval/study-runner-active.json, written atomically before the first stop (driver identity: pid, start time, boot id; saved and tree binary paths and sha256; runner.json sha256; unreleased lease set; raw-output directory) and deleted only after a checked restore.
- Whether the study's driver is alive is decided from the driver identity in the marker, never from pool.lock: the pid with field 22 (start time) of /proc/<pid>/stat and the boot id from /proc/sys/kernel/random/boot_id; another start time or boot id means dead, and so does a process in state Z or X. The recorded driver is the Python process of run_forge_tasks.py, which writes the marker, holds the pool.lock description from the first stop to the verified restore and itself runs runner.sh stop and start; its child processes are never recorded.
- The driver and recover take pool.lock with runner/scripts/pool_lock.py acquire (a verified inherited description is reused, otherwise a non-blocking flock) and hand it to runner.sh stop/start only as HOLDFAST_POOL_FD through pass_fds; the study runner is started with close_fds and without HOLDFAST_POOL_FD.
- /usr/bin/python3 -IB bench/write-staleness/study_runner.py recover runs at the start of every session of a protocol package and at every admission; a live driver or a foreign pool.lock holder makes it exit 0 without change; otherwise it settles the study's open workspaces through inspect (bound 900 s), Stop and a second bound with the tree binary, releases them, stops the study runner and restores the shared runner.
- Open workspaces of the study = unreleased workspaces in a read-only query of runner.db minus the marker's recorded lease set; each must have a prepare record in the study's attempts.jsonl, otherwise recover refuses (non-zero exit) and touches nothing. runner.db is only read.
- recover settles with the study runner named by the marker if it serves the socket, otherwise starts the marker's tree binary (sha256 checked) with a plain config copy; if the shared runner already serves with the recorded binary and runner.json sha256 it is used and not restarted; anything else makes recover refuse.
- Every non-terminal operation is first brought to a terminal status through inspect, bound at least 15 minutes; with the study's tree binary, an operation still non-terminal then gets StopWorkspace whatever its docker_start_intent (one stopped in its dispatch gap is settled as cancelled, never started) and is inspected again for the same bound; with an already restarted shared runner there is no Stop. An operation still non-terminal at the end makes recover refuse: it stops the runner it started or adopted, keeps the marker, does not restore the shared runner, exits non-zero and reports each such operation.
- Every episode releases its workspace after verification and before its terminal row; admission refuses unless the unreleased lease set equals the recorded set.
- After every batch: runner.sh start --restore-binary <saved copy> --sha256 <recorded>; the deployed binary sha256, runner.json sha256 and unreleased lease set must equal the recorded values.

## Rules

- **failure_and_timeout**: An episode that ends in an error (host error, harness refusal, timeout after 1800 s with SIGTERM then SIGKILL, driver stopped before a terminal row) is a terminal failure with a non-empty cause: it does not count as a verified fix, stays in the denominator and is never re-run.
- **resume**: The driver resumes from its own attempts.jsonl in the same raw directory: episodes with a terminal row are skipped, a start without a terminal row is closed as an ERROR row (closed_unfinished) after its workspace is released, no episode is started twice, and every restart is a recorded deviation (summary retried). An episode started in more than one raw directory is a rerun and fails the checker.
- **host_load**: Other non-measurement work on the host keeps running. Verified fixes, token and call counts do not depend on wall time; wall time is descriptive with the per-invocation host_load record. Nothing is re-run because of load.
- **admission**: Before each batch: GPU free (lock, desktop-only processes, >= 19661 MiB free, ports 18000 and 18080 free), FleetRelay HOST-MEASURING absent or expired, no A5 exclusive package running, frozen code listing equal to frozen-code.txt with exit 0, study_runner.py recover exit 0, runner.sh status running, a free pool slot besides slot-001 and the unreleased lease set equal to the recorded set. Refused admissions are stored.
- **projection**: If the wall-time projection of either partition exceeds 20 h, nothing is registered and the package stops with NEEDS_DECISION. See projection.
- **evidence_ownership**: Under docs/evidence/coding-ablation/: B3.3d owns dry-runs/; B3.3-readfix readfix-dry-run/; B3.3p preregistration.md/.json, frozen.sha256, frozen-code.txt and frozen-code-delta.txt; B3.3r1 p1/; B3.3r p2/, summary.json and report.md. No package changes or pre-writes a file assigned to another; a file assigned to nobody carries no result.
- **frozen_code_identity**: Every run record carries frozen_code_sha256, the sha256 of the output of bench/frozen-code-b.sh printed at that invocation's admission by a run that exited 0; in registered mode the checker requires it to equal sha256(frozen-code.txt). Within one partition all run records share one git SHA.
- **measurement_window**: From this package's start until B3.3r is merged, no package that changes a path listed by bench/frozen-code-b.sh is merged; every batch and every measurement acceptance checks the listing, so a violation fails closed.
- **no_registered_episode_before_merge**: No held-out episode runs before B3.3p is merged.
- **fixed_after_registration**: Profiles, tasks, partitions, model, sampling, budgets, timeout, metrics, statistics and the checker are fixed by this file and frozen.sha256; none changes after the first held-out episode.

## Harness behaviour the study runs on

- **B3.3-readfix**: See read_file_repair: the root loop's read_file and evidence capture.
- **B5.2du**: Merged at a3d5127338eed6f9bc6d468b7d255b6c884e3170. The ablation host (workloads/coding/study/forgeTask.ts) settles approvals through approvalLoop.ts: after an approval resume answered 409, the host keeps re-reading the stored checkpoint until it is terminal or a new approval pause, bounded only by SIGTERM and the fixed episode timeout (before B5.2du it returned at once with the in-flight snapshot recorded as FAILED). If the first re-read after RUN_BUSY already shows a new pause, it is resumed again as the same pause without a round or beforeResume (pre-existing behaviour). If the run row is missing or the background drive dies mid-run without writing a result, the host waits until the episode timeout and the episode is recorded as a timeout rather than FAILED.
- **A5.6-fix**: An unknown tool name gets a correction listing the offered tools (same error code, counter and limit); a failed read of a coding runner tool ends the run as before.
- **A5.6-fix2**: A turn rejected because a call's arguments failed the tool's schema returns, per invalid call, the unchanged error code plus at most 5 schema-derived problems (no argument values), and a note on valid calls of that turn that were not executed; the correction counter and its limit are unchanged.
- **A5.6-fix3**: Does not arise: read_artifact is offered only with offload on, and every E profile has offload off.
- **B5.2di**: Does not arise: the forced compaction runs only in write-staleness timing-iii trials; ablation episodes compact (E2, E3) only through the normal pressure path.
- **B5.1g**: A compaction summary that cites a tool call as group:<id> counts as citing every evidence row of that call, consistent with the stale view (E1-E3).
- **dry_run_note**: The B3.3d dev dry runs (dev-20261205*) predate A5.6-fix, A5.6-fix2, A5.6-fix3, B5.2di, B5.2du and the read_file repair; the repaired dry run readfix-1 ran on f2abc18ff337a3ae72203194bb5e70dd70590b22, whose code listing differs from frozen-code.txt only by one added test case in workloads/coding/test/readClamp.test.ts.

## Projection

- docs/evidence/coding-ablation/readfix-dry-run/README.md (readfix-1: window-admission and retry-header x E0-E3 on the repaired tree, 8 episodes).
- An episode starts only while 1875 s are left, so at most 3500 - 1875 = 1625 s of each batch can start episodes.
- Per partition (40 episodes, 10 per profile): 701.0 s = 0.19 h from the per-profile mean wall times (E0 15.9 s, E1 18.8 s, E2 15.7 s, E3 19.8 s); 1066.3 s = 0.30 h if every episode took the largest observed 26.7 s. The pre-repair dry run's largest episode was 59.9 s (E3), 0.67 h for 40.
- If every episode ran to the 1800 s timeout plus the 30 s grace, a partition would need 73,200 s = 20.33 h of episode time in 40 batches. This is a worst-case bound, not the projection: none of the 16 dev episodes on either tree came near the timeout, and the measurement runs in resumable batches of at most 3500 s, each its own gpu_run.py invocation, across sessions.
- Both partitions project to under 1 h of episode time (well under 20 h), so the study is registered. Held-out tasks can need more calls than the two dev tasks; the 60-call budget and the fixed timeout bound each episode.

## Outputs

- Raw output: partition 1 `~/Desktop/holdfast-data/eval/coding-ablation/p1/<E>/`, partition 2 `~/Desktop/holdfast-data/eval/coding-ablation/p2/<E>/`.
- partition_1: docs/evidence/coding-ablation/p1/summary.json (B3.3r1)
- partition_2: docs/evidence/coding-ablation/p2/summary.json (B3.3r)
- merged: docs/evidence/coding-ablation/summary.json (B3.3r, 80 episodes, k/20, six McNemar tests)
- report: docs/evidence/coding-ablation/report.md (B3.3r)
- Summaries are written by check_runs.py summarize --population registered from the raw directories they list, and must pass check_runs.py runs --partition 1|2|all --root .
- The report states that the ablation ran on the repaired read_file (B3.3-readfix, merge sha above) while the write-staleness coding scenario ran before it, reports every metric registered here for every profile and all six pairs, and draws no conclusion beyond the evidence.

## Frozen inputs

`frozen.sha256` lists, and `sha256sum -c` checks:

- `bench/coding/README.md`
- `bench/coding/check_runs.py`
- `bench/coding/profiles/E0.json`
- `bench/coding/profiles/E1.json`
- `bench/coding/profiles/E2.json`
- `bench/coding/profiles/E3.json`
- `bench/coding/run_forge_tasks.py`
- `bench/frozen-code-b.sh`
- `bench/write-staleness/run_trials.py`
- `bench/write-staleness/study_runner.py`
- `runner/configs/forge-fixtures.json`
- `runner/internal/runner/files.go`
- `workloads/coding/README.md`
- `workloads/coding/agents/coder.md`
- `workloads/coding/agents/reviewer.md`
- `workloads/coding/autoApprove.ts`
- `workloads/coding/evidence.ts`
- `workloads/coding/loop.ts`
- `workloads/coding/package.json`
- `workloads/coding/raceWriter.ts`
- `workloads/coding/reviewer.ts`
- `workloads/coding/skills/repo-repair/SKILL.md`
- `workloads/coding/study/ablation.ts`
- `workloads/coding/study/approvalLoop.ts`
- `workloads/coding/study/codingTrial.ts`
- `workloads/coding/study/finalRead.ts`
- `workloads/coding/study/finishVerify.ts`
- `workloads/coding/study/forgeTask.ts`
- `workloads/coding/study/io.ts`
- `workloads/coding/study/model.ts`
- `workloads/coding/study/proc.ts`
- `workloads/coding/study/publish.ts`
- `workloads/coding/study/saasApprovals.ts`
- `workloads/coding/study/saasPolicy.ts`
- `workloads/coding/study/saasStack.ts`
- `workloads/coding/study/saasTrial.ts`
- `workloads/coding/study/score.ts`
- `workloads/coding/study/scripted.ts`
- `workloads/coding/study/settle.ts`
- `workloads/coding/study/spec.ts`
- `workloads/coding/tools.ts`
- `workloads/coding/tsconfig.json`
- `workloads/coding/verification.ts`
- `workloads/common/rereadBeforeWrite.ts`
- `workloads/common/session.ts`

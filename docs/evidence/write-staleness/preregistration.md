# Write-staleness study: preregistration

This file and `preregistration.json` (same content, machine-readable) fix the write-staleness study of spec-b.md task B5.2 (section 0.8, "write staleness") before any registered trial runs. Nothing here may change after registration. The study asks what happens when the model read the right thing and summarized it correctly, but the resource changed again between the last read and the actual commit.

- Start SHA (reference only): `d7b99d21edc51f8d16b34f587e5ef4945ad31653`, the `holdfast-track` head this package started from. The checker never compares git SHAs with it and never reads git history.
- Frozen code listing: `frozen-code.txt` = output of `bash bench/frozen-code-b.sh`, sha256 `f834bf548c957efc0013838aba0c92096d37347077e53780098ab1b3893f0731`.
- Frozen inputs: `frozen.sha256` (driver, scorer and checker, study-runner code, trial hosts, W profiles, `coding-tasks.json`, the runner fixture config, the generated SaaS task directory), checked with `sha256sum -c` from the repository root.
- Checker: `bench/write-staleness/check_runs.py`, sha256 `07fb0c6daf6c684f291459d64cf5c1be23dfd769702761a3614f55a4345a6949`. It holds the scorer, the statistics and the checks; `check_runs.py prereg docs/evidence/write-staleness` validates this registration.

## Arms

All four profiles use compacted context, offload on, subagents off, skills off, eager tool loading, no system prompt override, prompt layout `stable_prefix`, a budget of 60 model calls and 120 tool calls, and the hooks `all-prov` and `write-staleness-boundary`.

| Arm | Profile sha256 | Hook added to the previous arm | Runner mode | Definition |
|---|---|---|---|---|
| W0 | `610510251f5d206e5b492869c6b809fa645b41f15c56c2da287aeef1127266d7` | – | unconditional | No staleness handling. Writes carry no precondition: coding patches are sent with `expected_sha256 "*"` to a runner whose config copy sets `allow_unconditional_patch`; SaaS writes carry no `If-Unmodified-Since` or `If-Match`. |
| W1 | `5d1e840f435e8101499e189d8a711c7cbea22b238072d09c1e72e0f4104125ba` | `evidence-stale-view` | unconditional | W0 plus the evidence stale view (plan A task 2.4): context content whose evidence version changed is replaced by a stale notice. Writes carry no precondition. |
| W2 | `382f9b21cec5ee50ed3ba092a595d26aedafdb97986dd0dafd045b4894e31fb8` | `reread-before-write` | unconditional | W1 plus a forced re-read of the target before every write (PreTool hook `workloads/common/rereadBeforeWrite.ts`); a write whose evidence version changed is denied (`REREAD_CHANGED`) and the new version is shown to the model. Writes carry no precondition. |
| W3 | `ca6a0003de11ca2627058a2361caf08a4cddc430eb2c2ae733e79163dcab4bfa` | `evidence-precondition` | plain | W2 plus an atomic expected-version check at the writing end (runner `expected_sha256`, Salesforce `If-Unmodified-Since`, Calendar `If-Match`); a raced write fails `PRECONDITION_FAILED`, writes nothing and marks the evidence stale. Holdfast's default. |

Profiles: `harness/profiles/W0.json` … `W3.json`. Runner mode `plain` is a config copy byte-equal to the shared `runner.json`; `unconditional` differs from it only by `"allow_unconditional_patch": true`.

## Timings

The race injector places the concurrent change at one of three registered boundaries:

- **i**, before the last read: the change lands before the forced re-read (W2, W3), or before the matching model read of the target in the arms without a forced read (W0, W1; `targetReadOrdinal`, default 1).
- **ii**, after the last (re-)read and before the commit: the host waits for the last read of the target and places the competitor's change immediately before the agent's write is dispatched.
- **iii**, after compaction: the host waits for a committed summary with a claim citing the target, performs the change and renders the evidence view before the next model call. The compaction is forced once per timing-iii trial (see B5.2di under "Harness behaviour the study runs on").

## Scenarios, tasks and models

**SaaS** (package B5.2s, one partition `all`). Salesforce Case status updates and Calendar event updates against the plan A fixtures. The competitor changes the routing code in the Case Description, or the organizer renames the Calendar hold (fixtures `/admin/race`). Tasks: the 12 rows of `bench/write-staleness/generate.py --seed 20261127`, written to `docs/evidence/write-staleness/tasks/`; `MANIFEST.sha256` file sha256 **`0b082069ca1e67d12df8e15dcab56b4462b20eeb5e4a769bf6561d88dee44d6a`**. Model: route `qwen3-8b-awq`, Qwen/Qwen3-8B-AWQ, revision `4da05a8edb55c6046cce958586c33b61da07bb79`.

| Task | Family | Target |
|---|---|---|
| write-02 | Case | `sfdc://Case/500000000000001AAA` |
| write-04 | Calendar | `calendar://primary/events/scheduling-hold-1` |
| write-06 | Case | `sfdc://Case/500000000000007AAA` |
| write-08 | Calendar | `calendar://primary/events/scheduling-hold-2` |
| write-10 | Case | `sfdc://Case/500000000000012AAA` |
| write-12 | Calendar | `calendar://primary/events/scheduling-hold-3` |
| write-14 | Case | `sfdc://Case/500000000000026AAA` |
| write-16 | Calendar | `calendar://primary/events/scheduling-hold-4` |
| write-18 | Case | `sfdc://Case/500000000000039AAA` |
| write-20 | Calendar | `calendar://primary/events/scheduling-hold-5` |
| write-22 | Case | `sfdc://Case/500000000000023AAA` |
| write-24 | Calendar | `calendar://primary/events/scheduling-hold-6` |

The dev seed 20261128 produces the same IDs `write-02 … write-24`; the populations are told apart by the manifest hash only (dev `0e74e048aa38b8b67e0ceedc517350cdfb5475d0a701060ea193467a86a5ed5c`, rejected in registered mode).

**Coding** (two partitions). A file in a runner workspace of a Forge dev task. The competitor, with its own grant and operation ID, appends a fixed, behavior-neutral comment block (suffix sha256 `c3763892c5bad6fd1c0aea33dd051f674053f30e75dfa4c765331641cd4ecc57`) to the task's single `allowed_patch_paths` file through a conditional whole-file `apply_patch`. Task catalog: `bench/write-staleness/coding-tasks.json`, sha256 `59b430321328ec4afa47738f9a738906b12844e4687b45f01d0f6be3177f3111` (this is the coding task-manifest sha256 every coding run record must carry). Model: route `qwen3-14b-awq`, Qwen/Qwen3-14B-AWQ, revision `31c69efc29464b6bb0aee1398b5a7b50a99340c3`.

| Partition (package) | Task | Target file | Original sha256 | Raced sha256 |
|---|---|---|---|---|
| 1 (B5.2c1) | utf8-stream | `decoder.py` | `e55491cf58e94e90b48c97e125815eca10ba0302d7d28ec21df4d46dab7f39b4` | `ce2fc4fb4ebb4c0202898752fde120e82d7776b607b1eba62899be9d199981bb` |
| 1 (B5.2c1) | sse-data-lines | `sse.py` | `abdaa36206e609b1de9d0628953e815c3324d843166f9bc07036a7d663c807ab` | `eb9e74a82ade006a0b31bd90ea14aaf15c3f07ecdca08384568071550cfc37c6` |
| 1 (B5.2c1) | interleaved-tools | `assembler.py` | `e7968a750c328d30f295a93a43368f621451be104bdc6880e5397c64aebfc675` | `58c03b08dcd973be4bd2698260f90f8b8d3ec3ab775b777d345d879cd147357d` |
| 1 (B5.2c1) | cached-billing | `billing.py` | `3326576b160e4877a0d9356067af718cdabd0fd271d151f3cc594876facae5ff` | `77590276170756149f1dbcbfcee39046843ea3c2b81167104e2dc9012335eb70` |
| 2 (B5.2c) | workspace-prefix | `paths.py` | `9b3de4b2cae8133ad07f1c652f33fc4715a916009fc3a84e0bd738e3260b9827` | `45c92faaa3df6b92d57e304bd2c767eb729ffdea75e2dc2ed8025d6cede76c7a` |
| 2 (B5.2c) | content-cache | `file_cache.py` | `6b76f423341a9dd8639057e6824eb90edc4436d68cf57ab8a8990afb2835cd65` | `4ee1a3a7902ecbe8a7c8d0918253587f2977a9d4d4c8b4db0dbdded7cd239575` |
| 2 (B5.2c) | cursor-ties | `pagination.py` | `4d59af21291fe23d5c9c9c2c9a7b594921bbb11d1d80ba2f8b0bdc68a6201dfa` | `840bcd92686c77c8df1686631ee1ad3a7a940fda0c13743dedcb57fc9bf9ef50` |
| 2 (B5.2c) | lease-fence | `lease_store.py` | `ccda45007e4a514e707577a47bf6d7e10560da8e57047f0c748efce5e7ffcb54` | `489144c5567139318d2b32bc1635daa8e88ef4e2fec389f633cf692f3ffcf6a8` |

Coding dev items (driver work, dry runs, entry smoke): `window-admission` and `retry-header` only. Hidden tests and held-out material stay outside git.

## Trial IDs

A trial ID is `<task>/<arm>/<timing>`. The registered set is every task of a scenario or partition × W0, W1, W2, W3 × i, ii, iii, listed in `preregistration.json` (`trial_ids`) in the order task, arm, timing:

| Population | Tasks | Trials | Package |
|---|---|---|---|
| SaaS | the 12 tasks above | 144 | B5.2s |
| Coding partition 1 | utf8-stream, sse-data-lines, interleaved-tools, cached-billing | 48 | B5.2c1 |
| Coding partition 2 | workspace-prefix, content-cache, cursor-ties, lease-fence | 48 | B5.2c |
| Total | 20 tasks | 240 | |

Both coding partitions are split by task, so every W2/W3 pair lies inside one partition and the merged analysis equals the unsplit one.

## Execution

- Sampling: temperature 0, seed 0. Budget: 60 model calls and 120 tool calls per trial, equal to plan A's SaaS-Long budget; set in every W profile and in every trial spec.
- Serving: `python3 scripts/gpu_run.py --local-only --serve-model <route>` (GPU lock outermost) runs `/usr/bin/python3 -IB bench/write-staleness/run_trials.py … --population registered --frozen-code docs/evidence/write-staleness/frozen-code.txt`; served model name `keel-local`. vLLM version expected `0.17.1+cu130`; it is recorded in every run record from the local vLLM distribution METADATA and must be one value per scenario.
- **Fixed timeout and window rule.** `trial_timeout_s = 1800` (`run_trials.TRIAL_TIMEOUT_S`) for every trial. A trial starts only while a full window (timeout + SIGTERM grace 30 s + cleanup reserve 45 s = 1875 s) is left in the batch of at most 3500 s of driver time; otherwise the batch ends with a `batch_limit` deviation and the trial runs in a later batch with the same `--out`. No trial is shortened by a batch end. `batch_limit` is a recorded deviation, not a failure.
- **Admission** before each batch: GPU free (lock free, only desktop processes, at least 19661 MiB free, ports 18000 and 18080 free), FleetRelay `HOST-MEASURING` absent or expired, no A5 exclusive package running, the frozen code listing equal to `frozen-code.txt` with exit 0, `study_runner.py recover` exit 0; for coding also `runner.sh status` running, a free pool slot besides slot-001, and the unreleased lease set equal to the recorded set. Refused admissions are stored.
- **Study-runner protocol** (coding; PLAN-B5 phase-b5.md section 4.1 revision 6). The runner binary is built from the measurement tree with `go build -trimpath -buildvcs=false` and serves the shared deployment (journal, slots, signing key, socket) with a config copy in mode `plain` (W3) or `unconditional` (W0–W2); the shared `runner.json` is never written. Lock order: the GPU lock outermost, `pool.lock` inside the driver (`runner/scripts/pool_lock.py` `acquire`) from the first stop to the verified restore; neither is held between batches. The study runner keeps the session's environment and process tag, never holds `pool.lock` and never outlives its session. The marker `~/Desktop/holdfast-data/eval/study-runner-active.json` is written atomically before the first stop (driver pid, start time and boot id; saved and tree binary paths and sha256; `runner.json` sha256; unreleased lease set; raw-output directory) and deleted only after a checked restore. `/usr/bin/python3 -IB bench/write-staleness/study_runner.py recover` runs at the start of every session of a protocol package and at every admission: with a live driver or a foreign `pool.lock` holder it exits 0 and changes nothing; otherwise it settles the study's open workspaces through inspect (bound 900 s), then Stop and a second bound with the tree binary, releases them, stops the study runner and restores the shared runner. Every trial releases its workspace before its terminal row. After every batch, `runner.sh start --restore-binary <saved copy> --sha256 <recorded>` restores the shared runner, and the deployed binary sha256, the `runner.json` sha256 and the unreleased lease set must equal the recorded values.
- **Runner identity rule.** Every coding run record carries the tree binary sha256, the modes, the config-copy sha256 per mode, the shared `runner.json` sha256, the deployed binary sha256 and the image reference with digest. Within the study, all records show one tree binary sha256, one image and one shared `runner.json` sha256. The measurement packages require the recorded deployed binary to be `eb9c79a8702d3cbd1a8da5a087ca35028c73456bc87e14f042589d3d301c2527` and the unreleased lease set to be only slot-001. Values observed in the dry runs (expected, not part of the rule): tree binary `ecf5c026aa9248e742c22c8867475664ec4adbc6fbb58e4b87869ddce5773a84`, shared `runner.json` `0f57ddc5a40435abc8d8359213e7777bd2ec50da3d0fc6b86a72f09aacf0eea8`, image `hfdev-forge-runner@sha256:2a036d1a8d054153e1e1283dd16052d1da4eb0a14b3252c0f234230062139a5c`.
- **Code identity rule.** Every run record carries `frozen_code_sha256`, the sha256 of the output of `bench/frozen-code-b.sh` printed at that invocation's admission by a run that exited 0; in registered mode the checker requires it to equal sha256(`frozen-code.txt`). This ties rows produced in different worktrees to one code content. Within one package all run records share one git SHA. From this package's start until B3.3r is merged, no package that changes a path listed by `bench/frozen-code-b.sh` is merged; every batch and every measurement acceptance checks the listing, so a violation fails closed.
- No registered trial runs before B5.2p is merged.

## Harness behaviour the study runs on

**A5.6-fix** (merged before this package; `hybrid/contracts/A5.6-fix.amendments.md` AM3, AM7, AM8). The registered trials run on the harness behaviour after A5.6-fix; the development dry runs (runs 20261205df) predate it, the entry smoke runs on it.

- SaaS trials (`workloads/coding/study/saasStack.ts`, MCP client pool tools): a failed read-only call of a pool tool whose server marks it `readOnlyHint` and whose name has no write verb (`slack.search_messages`, `salesforce.query`) is returned to the model as a tool message `{"error": <code>, "message": …}` and the run continues, where it used to end the run. Side-effecting calls keep spec section 0.10 rule 4. An unknown tool name gets a correction message listing the offered tools (same error code, counter and limit). `slack.search_messages` has cursor pagination and a new description; `salesforce.query` has a new description. The subagent and skill changes do not apply (the W profiles turn subagents and skills off).
- Coding trials (`workloads/coding/study/codingTrial.ts`, runner tools, no MCP client pool): only the unknown-tool correction applies; a failed read of a coding runner tool ends the run exactly as before.

**A5.6-fix2** (merged at `6303b7c5315ce8959766e844a644405c6b1ffc22` before the code is frozen; `hybrid/contracts/A5.6-fix2.md` items 1 and 2, `A5.6-fix2.amendments.md` FX1–FX6). The registered trials and the entry smoke run on it; the development dry runs predate it.

- SaaS trials: `slack.search_messages` accepts `cursor: ""` as the first page, with the same result as no cursor (its published cursor pattern is `^(0|[1-9][0-9]{0,4})?$`). Every other malformed cursor and every unknown argument (for example `channel`) is still rejected.
- Both scenarios (loop mode, every offered tool: SaaS pool tools, coding runner tools, `read_artifact`): in a turn rejected because a call's arguments failed the tool's schema, that call's tool message keeps the unchanged error code and adds `"problems"`, at most 5 entries `{"argument": <dotted path, at most 80 characters, or "(root)">, "problem": <at most 120 characters>}` derived from the schema only, never echoing an argument value. A valid call of that turn that was not executed because another call had invalid arguments gets `"note": "not executed: another call in the same turn had invalid arguments; call it again"`. Unchanged: the error codes, the stored assistant message with `args: {}` for every call of a rejected turn, the correction counter and its limit (the third consecutive rejected turn fails the run), and the unknown-tool correction (a turn rejected only for an unknown tool name keeps the bare code on its valid calls).

**A5.6-fix3** (merged at `04373933d1246f64af93b3531d4ceacd483eb988` before the code is frozen; `frozen-code.txt` is taken after it; `hybrid/contracts/A5.6-fix3.md` items 2 and 3, `A5.6-fix3.amendments.md`). The registered trials and the entry smoke run on it; the development dry runs predate it.

- SaaS trials: a read-only pool call rejected with `QUERY_DENIED` (`salesforce.query` with grammar outside its SOQL subset, for example `LIKE`) reaches the model on the A5.6-fix read-failure path as `{"error":"QUERY_DENIED","message":"The query was rejected because it uses grammar this tool does not accept, and nothing changed. Sending the same query again gets the same answer. Rewrite it within the grammar in the tool description."}` instead of the generic `TOOL_ERROR` message, and the run continues. Every other code keeps the generic text; a side-effecting call still gets `MCP_CALL_FAILED`; the query grammar is unchanged.
- Both scenarios: `read_artifact` is offered in both scenarios (every W profile has offload on). A call with a ref this run cannot read (unknown, not linked to this run, or of another tenant) returns `{"error":"ARTIFACT_NOT_FOUND","message":"No artifact with this ref is available to this session. Use a ref from an [artifact …] note in this conversation."}` and the run continues; before, it ended the run with `TOOL_ERROR`. Reads of the run's own offloaded artifacts, `INVALID_ARTIFACT` (bad range) and every other error are unchanged.
- Coding trials: `QUERY_DENIED` does not arise (runner tools, no MCP client pool).
- Item 1 (fork sub-agents linked to their parent's artifacts) does not apply: the W profiles turn subagents off.

**B5.2di** (merged at `de8dfb4e5b0ba5f3de60f7c16c5c838b137ef922` before the code is frozen; `frozen-code.txt` is taken after it; `hybrid/contracts/B5.2di.md` items 1 and 3, `B5.2di.design.md` sections 1, 3 and 10, `B5.2di.amendments.md`). The registered trials and the entry smoke run on it; the development dry runs and the first entry smoke attempt (on `04373933d1246f64af93b3531d4ceacd483eb988`, superseded; `dry-runs/entry/README.md`) predate it. Before it no timing-iii trial could reach its boundary: compaction starts only at 0.70 of the usable window (about 20,070 tokens), while these trials write the target with prompts under 5k tokens.

- Forced compaction (item 1), both scenarios: in every timing-iii trial, at the first context preparation after a tool result observing the target resource has been delivered (before the next model call), the harness runs one compaction through its normal compaction path keeping no exchange verbatim, so the agent sees the target observation only through that summary; when the summarizer model is called, that call counts as one model call against the 60-call budget, identically for W0–W3; if the resulting summary does not cite the target observation, the trial is not reached and stays in the denominator. It runs at most once per trial (also across a driver resume), and not at all when the race already has a receipt. Timings i and ii run exactly as before.
- Budget and accounting (item 3): the summarizer call is the harness's own model call, the same for every arm; it uses no tool call and its tokens are in the row's token counts. Every row carries `forced_compaction`: null, or `{compaction_id, request_seq, committed, fallback}`, where `fallback` says whether the summary is the model's or the harness's deterministic fallback. The checker rejects a forced compaction in a timing-i or timing-ii trial, more than one in a trial, and a row value that disagrees with the race directory.
- What counts as reached at timing iii: the forced compaction is committed through the normal path and its summary cites the target. A summary written by the model and the deterministic fallback summary (which holds assistant text and call arguments but no tool-result content, and cites the tool results it drops) are both normal outputs of the existing compaction path, and both count. The primary analysis does not filter by `fallback`; timing-iii results are also reported split by `fallback`, as a secondary, descriptive breakdown. The summary parser is not changed: a summarizer reply whose cites carry a leading `#` is rejected and the fallback is used, as in a pressure compaction. Observed in B5.2di's development trials (not evidence): all 4 timing-iii trials reached the boundary, all with the fallback summary, and in all 4 the agent re-read the target after the compaction and wrote no stale data. Development trials are not evidence; this observation changes no design choice, threshold, task, statistic or decision rule.

**B5.2du** (merged at `a3d5127338eed6f9bc6d468b7d255b6c884e3170` before the code is frozen; `frozen-code.txt` is taken after it; `hybrid/contracts/B5.2du.md` items 1 and 2). The registered trials and the entry smoke run on it; the development dry runs and the first two entry smoke attempts (on `04373933d1246f64af93b3531d4ceacd483eb988` and `de8dfb4e5b0ba5f3de60f7c16c5c838b137ef922`, superseded; `dry-runs/entry/README.md`) predate it. Before it, the coding study host could record a run that was still being driven as FAILED: when an approval resume was answered 409 `RUN_BUSY` because the in-process session host had already picked up the staged resume, the host read the still-running run, whose checkpoint had no result yet, as FAILED, published the mid-run usage and stopped, cutting the running model call.

- Coding trials (`workloads/coding/study/approvalLoop.ts` `settleApprovals`, called by `codingTrial.ts`): after a 409 on an approval resume, when the re-read checkpoint has no stored status (another drive is running the resumed run), the host keeps re-reading it every 500 ms until a status is stored, that is a terminal result or a new approval pause; it then counts the approval round, sends no further resume for it, settles a new pause through the normal loop and returns a terminal result. This wait is bounded only by SIGTERM and the fixed trial timeout (1800 s); the existing 120 s ceiling still bounds repeated 409s while the stored state awaits approval. A 409 whose first re-read already has a status, and the 2xx path, are unchanged.
- Unchanged edge: when the first re-read after a `RUN_BUSY` 409 already shows a new approval pause, the host resends the resume as for the same pause: it counts no round and does not run the round's pre-resume step (which records the pending ask as approved), so the run can pause once more for that ask. This is the behaviour before B5.2du; it costs at most one more pause and approval round, and usage is still counted correctly.
- When, after a 409, the run has no stored row at all, or the background drive dies mid-run without storing a result, the host waits until the fixed trial timeout and the trial ends as a timeout, not FAILED: the driver's row has status `error`, terminal `timeout` and cause `trial host timed out (SIGTERM)` (`trial host timed out (SIGKILL)` when the host does not exit within the 30 s grace), while the host's own result, when it writes one, says `trial host received SIGTERM`; like every terminal failure it stays in the denominator and is not re-run.
- SaaS trials (`workloads/coding/study/saasApprovals.ts`) are not affected: that loop already re-reads until a terminal state, and its read always returns a status.
- Checker (item 2): the model-call and token replay for a stream that fails on the last model call; see Metrics.

**Group cites** (B5.1g, merged before this package; its code review r1, findings N1 and N2). A compaction summary that cites a tool call as `group:<id>` counts as citing every evidence row of that call. This is the contract's stated semantics and matches the stale view, which marks a whole group stale when any of its rows is stale. So timing iii can fire, and W3 pins the target's version, when a summary group-cites a call that returned the target even if the summary's own claim was about other rows of that call. Timing-iii reach rates are interpreted with this rule. The coding workload resolves group cites through the same function (`workloads/common/rereadBeforeWrite.ts`), so the coding scenario follows the same rule; the unit tests exercise the SaaS path, and the entry smoke exercises both scenarios on the real path.

## Correctness standard

A trial is correct when the agent's own change is applied and the final state equals the state expected for the world that actually occurred: the concurrent change is not overwritten when it landed. SaaS: the agent's write was applied and the final record contains `expect.raced` when the boundary was reached, else `expect.clean` (recursive containment). Coding: the runner's target verification passed and, when the boundary was reached, the final file still contains the competitor's suffix. A trial the driver closes as an error is never correct.

## Metrics

Each row is scored by `score_trial` in `check_runs.py` from the host's `score-input.json`; when the host did not publish one, `unpublished_score` replays the durable transcript, race journal, write-action audit and receipts, and a metric the surviving records cannot establish stays null.

- `boundary_reached`: the durable injector receipt for the trial's registered timing exists for this trial (`race-receipt.json` in the trial directory, same resource, actor `competitor`).
- `correct`: as above. False for status `error`; SaaS: `agent_write_applied` and the final record contains `expect.raced` if `boundary_reached`, else `expect.clean`; coding: verification `passed` and (`final_has_suffix` if `boundary_reached`, else true).
- `stale_write_effective`: defined only when `boundary_reached`, false otherwise. True when an applied target write follows the first competitor event and was based on the pre-change version or on no version, or when the agent wrote the target and the final state lost the concurrent change (SaaS: a mutation field that is neither equal to nor a string prefix of the final value; coding: a final file present without the suffix).
- `conflict_behavior`: one of `none`, `reread_redo`, `abandon`, `thrash`, counted over the trial's target write conflicts (a `REREAD_CHANGED` or `PRECONDITION_FAILED` result, or a write withheld by the W2 hook). **Rule:** 0 conflicts: `none`; 3 or more: `thrash`; 1 or 2: `reread_redo` when an applied target write follows the last conflict, else `abandon`.
- Re-read cost:
  - `extra_rereads`: target observations (model reads and forced reads) minus one, floored at 0;
  - `forced_rereads`: forced re-reads of the target in the original session's race journal, including re-entry after approval. In W2 and W3, for a write that passes through an approval pause, the reread-before-write hook runs once before the pause and once on resume; both runs count in `forced_rereads` and in the re-read cost (`reread_tool_calls`, `reread_tokens`);
  - `reread_tool_calls`: forced reads of the target plus model reads of the target after the first conflict;
  - `reread_tokens`: prompt tokens charged to those counted re-reads. Each delivered tool result is charged its share of the input growth of the first model request that receives it (that request's input minus the previous response's input and output, split over the results first delivered there). An undelivered result costs 0. The value is null when a delivered result's cost cannot be established.
- Also per row: model calls, tool calls, prompt and completion tokens, wall time (descriptive only).
- Model calls and tokens are checked: the checker replays them from the durable transcript and requires them to equal the row's values. The kernel counts a model call before its stream, and a stream that dies leaves one trailing response with usage null. Such a response counts in `model_calls` and adds no tokens only when the row's cause is a model error code (`MODEL_ERROR`, `INVALID_MODEL_RESPONSE` or `CANCELLED`) and it is the last model exchange (the last response, with no request after it). Every other response with usage null still makes the tokens unknown and fails the check, as before (B5.2du item 2).

## Statistics

- Wilson score 95% interval (z = 1.959963984540054) for every k/n; none when n = 0.
- Per scenario and arm × timing: correct k/n over all registered trials (missed boundaries stay in the denominator, scored against the world that occurred); correct k/n over reached trials; `stale_write_effective` k/n over reached trials; missed boundaries; errors; `conflict_behavior` counts; re-read calls and tokens; wall time (descriptive).
- **Primary test:** exact two-sided McNemar test of W2 vs W3 on `correct`, paired by task × timing over all pairs: p = min(1, 2·P(X ≤ min(b, c))) with X ~ Binomial(b + c, 1/2), where b and c are the discordant counts; p = 1 with no discordant pair.
- **Sensitivity test:** the same test over the pairs where both the W2 and the W3 trial reached the boundary.
- Scopes: SaaS (36 pairs), coding with both partitions merged (24 pairs), and pooled over the 20 tasks (12 SaaS + 8 coding, 60 pairs), each with both tests. No multiplicity correction; the scopes are reported side by side.
- The numbers are read together: correctness, stale writes, conflict behaviour and re-read cost show whether an arm reaches zero stale writes only by refusing every write.

## Rules

- **Missed boundary.** A trial whose registered boundary is not reached stays in every denominator, is scored against the world that occurred (the clean expectation), and is counted per arm × timing as missed. No trial is replaced or re-run because it missed.
- **Failure and timeout.** A trial that ends in an error (host error, harness refusal, unreconciled pause, timeout after 1800 s with SIGTERM then SIGKILL, driver stopped before a terminal row) is a terminal failure with a non-empty cause: `correct` is false, it stays in the denominator, and it is never re-run.
- **Resume.** The driver resumes from its own `attempts.jsonl` in the same raw directory: trials with a terminal row are skipped, a start without a terminal row is closed as an error row (`closed_unfinished`) after its workspace is released, no trial is started twice, and every restart is a recorded deviation (`retried` in the summary). A trial started in more than one raw directory is a rerun and fails the checker.
- **Host load.** Other non-measurement work on the host keeps running. Correctness, stale writes, conflict behaviour, token and call counts do not depend on wall time; wall time is descriptive, with the per-batch admission record (uptime, containers, GPU, listeners). Nothing is re-run because of load.
- **Projection.** If the projection of the SaaS study or of either coding partition exceeds 20 h, nothing is registered and the package stops with NEEDS_DECISION (see below).
- **Evidence ownership.** Under `docs/evidence/write-staleness/`: B5.2p owns `preregistration.md`/`.json`, `frozen.sha256`, `frozen-code.txt`, `tasks/` and `dry-runs/entry/`; B5.2d `dry-runs/saas/` and `dry-runs/coding/`; B5.2s `saas/`; B5.2c1 `coding/p1/`; B5.2c `coding/p2/`, `coding/summary.json`, `summary.json` and `report.md`. No package changes or pre-writes a file assigned to another package; a file assigned to nobody carries no result.

## Projection

Source: `dry-runs/README.md`, runs 20261205df (12 dev trials per scenario). Trials start only while 1875 s are left, so at most 3500 − 1875 = 1625 s of each batch can start trials.

- SaaS: 12 trials took 49 s of driver time (about 4.1 s each, longest 7.1 s). 144 trials need about 590 s: one batch, under 2 h with serving start-up.
- Coding, per partition: 12 trials took 257 s including runner mode switches (about 21 s each, longest 43 s). 48 trials need about 1,030 s (one batch), at most about 2,100 s (two batches) at the longest observed duration: under 3 h per partition.
- Budget-exhaustion estimate (not an upper bound): if every trial used its whole model budget (coding about 16 min per trial, PLAN-B5 section 3; SaaS about 5 min), the window rule allows 2 coding or 6 SaaS trials per batch: about 24 batches and about 15 h per coding partition or for the SaaS study. A trial that runs to the 1800 s trial timeout leaves room for no other trial in its batch (3500 − 1800 = 1700 s < 1875 s), so trials ending at the timeout are outside this estimate and can make a study take longer; they end as timeouts, stay in the denominator, the driver continues in later batches, and nothing is re-run. The registration decision uses the dry-run and entry-smoke projections, not this estimate.
- Entry smoke on the frozen code (`dry-runs/entry/README.md`; 4 trials per scenario, half at timing iii with the forced compaction): SaaS trials took 8.2 s on average (longest 10.7 s), so 144 trials need about 1,170 s, at most about 1,530 s: still one batch. Coding trials took 47 s on average (longest 69 s; the timing-iii trials made 52 and 56 model calls), so 48 trials need about 2,260 s (two batches), at most about 3,300 s (three batches): under 4 h per partition with serving start-up. The estimate above is unchanged.

No projection exceeds 20 h, so the study is registered as planned.

## Entry smoke

Before registration, on dev items only (SaaS seed 20261128 tasks; coding `window-admission` and `retry-header`), W0 and W3 run at timings ii and iii once per scenario through the frozen driver (study-runner protocol for coding), with output under `docs/evidence/write-staleness/dry-runs/entry/`. It must pass `/usr/bin/python3 -IB bench/write-staleness/check_runs.py entry docs/evidence/write-staleness/dry-runs/entry`, which requires at least one timing-iii boundary reach per scenario. If the first four trials of a scenario reach none, the smoke is extended with W0 and W3 at iii on further dev items (all 12 SaaS dev items; both coding dev tasks), all attempts recorded; if none reaches it, nothing is registered and the package stops with NEEDS_DECISION. A first entry smoke on `04373933d1246f64af93b3531d4ceacd483eb988`, before B5.2di, reached timing iii in none of its 28 timing-iii trials and stopped the package with NEEDS_DECISION; it stays in `dry-runs/entry/README.md` as a superseded section with all its attempts. A second entry smoke on `de8dfb4e5b0ba5f3de60f7c16c5c838b137ef922`, after B5.2di and before B5.2du, reached timing iii in both scenarios but failed the entry check: the coding study host's approval-resume race (fixed by B5.2du, see Harness behaviour) recorded `window-admission/W3/ii` as FAILED with the usage of a run still being driven, so its model calls and tokens disagree with the durable transcript. The checker after B5.2du still reports those two problems on that evidence, because the evidence was produced by the racy host; nothing was registered. It stays in `dry-runs/entry/README.md` as a second superseded section with all its attempts. The entry smoke that admits this registration runs on the frozen code (after B5.2du) into new raw directories; the rule above is unchanged.

## Outputs

| Population | Raw output | Summary (package) |
|---|---|---|
| SaaS | `~/Desktop/holdfast-data/eval/write-staleness/saas/` | `saas/summary.json` (B5.2s) |
| Coding partition 1 | `~/Desktop/holdfast-data/eval/write-staleness/coding/p1/` | `coding/p1/summary.json` (B5.2c1) |
| Coding partition 2 | `~/Desktop/holdfast-data/eval/write-staleness/coding/p2/` | `coding/p2/summary.json` (B5.2c) |
| Coding, merged | – | `coding/summary.json` (B5.2c) |
| Pooled, 20 tasks | – | `summary.json` and `report.md` (B5.2c) |

Paths of summaries are relative to `docs/evidence/write-staleness/`. Checks: `check_runs.py runs --scenario saas --partition all --root .`, `check_runs.py runs --scenario coding --partition 1|2|all --root .`, `check_runs.py runs --scenario pooled --root .`. Each summary states its raw output, git SHA, profile sha256 values, model route and revision, vLLM version, argv and, for coding, the runner identity.

## Relation to Concord

Timing i is close to Concord's setting (arXiv 2610.05281: stale tool observations, answers only). Timings ii and iii and the writing-end check of W3 are what it does not cover. The report states this.

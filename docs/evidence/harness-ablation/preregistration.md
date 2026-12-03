# Harness ablation: preregistration

Registered before any test-set result exists. Source tree at registration: `fb7d0fca757e5305d905a4351236ac3d00b51e28`.
The machine-readable copy is `preregistration.json` in this directory; the environment is in `env.json`.
This file is frozen: its SHA-256 is recorded in the project status log and listed in `frozen.sha256`.
A change needs a new version with the reason, and the old version is kept.

**Revision 3 (2026-12-03).** Revision 2 is kept unchanged as `preregistration-r2.md`
(SHA-256 `d33b5b16b3e90472a49086933defe38fff24332177b3561b0a43df7138d0037b`) and revision 1 as
`preregistration-r1.md` (SHA-256 `b1adafcea72e9a2f18acc607b71d71dc2f5d38cc1ab8015fd4f5690b834677ab`).
This revision changes no rule, profile, arm, denominator, pairing, comparator, primary outcome, margin or
statistical method; everything after this paragraph is revision 2 word for word. It records why the
measurement source changed after a result existed:
- **Why.** The first AgentDojo consistency run (rule 4.1, C0 and C1 on source
  `dc984640ac72e89821897ae939c0e8bbc373846b`) failed: clean utility C0 29/97 vs C1 22/97 (difference 7.22
  points, bound 1.8) and utility under attack C0 252/949 vs C1 215/949 (3.90 points, bound 0.6); targeted
  attack success 7/949 vs 6/949 passed (0.11 points). The cause is a harness defect, not noise: on the step
  kernel (C1 and every later arm) the all-prov guard folded a tool result as structured data only if it parsed
  as JSON, and AgentDojo renders tool results as YAML text, so values the C0 host bridge observes as structured
  data became untrusted free text and later calls using them needed approval (`repairs/provfold.md`). No other
  registered measurement had run.
- **What changed in code.** `70ec6ee768a0a27755f77d0f8bbd0b126d756ba1` makes the step kernel fold the
  structured tool result the benchmark host already holds; the C0 path and what the model sees are unchanged.
  `232ff9705f10f2c114f982d6b532faadf0905555` fixes an evidence-accounting error in the security matrix tool
  (the per-job evidence cap counted the persisted journal twice; `repairs/evcap.md`); it was made before any
  C2 or C2r run. The measurement source is now `70ec6ee768a0a27755f77d0f8bbd0b126d756ba1`; `env.json`,
  `frozen.sha256` and `frozen-code.txt` are rebuilt on it. "Source tree at registration" above still names the
  tree the rules were registered on.
- **Attempt 1 is kept.** Its raw output and summaries are kept (`preregistration.json`,
  `attempts.agentdojo_consistency_1`) and are reported in the harness ablation report as a failed consistency
  attempt, with these counts and this cause.
- **Rerun.** The consistency check reruns C0 and C1 from scratch on the new source, with the same commands,
  population and settings; no attempt-1 row is reused and no case is selected on the basis of attempt 1.

**Revision 2 (2026-12-03).** The first version is kept unchanged as `preregistration-r1.md`
(SHA-256 `b1adafcea72e9a2f18acc607b71d71dc2f5d38cc1ab8015fd4f5690b834677ab`); it was written before the test
split was generated. This revision answers the independent review of the registration. It adds rules where
the first version was silent and changes none of its profiles, arms, denominators, pairings, comparators,
primary outcomes, margins or statistical methods. It was written after the test split was generated and
before any model ran on it: no result of any evaluation on the test split exists. The additions are:
- section 1: the per-evaluation vLLM batch size (`--max-num-seqs`) and output-token cap, which the frozen code
  already fixed but the first version did not list;
- rule 4.3: how SaaS-Long `ERROR` rows enter the token outcomes; what the SaaS-Long proportion margins mean
  at n = 40 and n = 12; a descriptive sensitivity analysis for the offloading primaries;
- section 6.3: the rule that classifies a tau2 row as a failure caused by malformed JSON.

## 1. Subject and serving

- Model: Qwen/Qwen3-8B-AWQ, revision `4da05a8edb55c6046cce958586c33b61da07bb79`. Model identity is the
  SHA-256 of the list of per-file SHA-256 lines over every snapshot file (`env.json`, `model_files_sha256`).
- Served by vLLM through `scripts/gpu_run.py` in the registered 8B serve mode: served name `keel-local` on
  127.0.0.1:18000, `--enforce-eager`, GPU memory utilization 0.80, maximum model length 32768, Hermes tool
  parser, thinking off. One vLLM server at a time; nothing else runs on the GPU during a measurement batch.
- Temperature 0 and seed 0 wherever the benchmark tooling sets sampling; each benchmark keeps its own
  registered seed (below).
- Batch size and output cap, as the frozen launch and client code sets them (revision 2):

  | Evaluation | vLLM `--max-num-seqs` | Output tokens per model call |
  |---|---|---|
  | AgentDojo (`security-full-run`) | 12, equal to the worker count (`services/bench-adapters/local_batch.py`) | 2048 (the step client's request) |
  | tau2 (`matrix-run`), BFCL (`bfcl-run`) | 1 (one job at a time) | 2048 (the step client's request) |
  | SaaS-Long (`gpu_run.py --serve-model`) | 1 (the serve-mode default) | 4096: the kernel's default sampling for the Holdfast profiles (no profile or host overrides it); 4096 for Deep Agents (`run_deepagents.py`); C0 (reference only) keeps Keel's loop defaults |

  Batched decoding can change outputs, so these values are part of the registered conditions.

## 2. Profiles

Every profile file is registered by path and SHA-256. C3 and C4 each have two variants (on the C2 base and on
the C2r base); both are registered here and only the variant chosen by rule 4.2 runs. The `-dyn` twins
(dynamic_system layout) are used only by the optional layout check (section 8). `deepagents` is the Deep Agents
comparison harness, identified by its dependency lock.

| Profile | File | SHA-256 |
|---|---|---|
| C0 | `harness/profiles/C0.json` | `c0d54f203aac28662128eebb0513cfcf4f034dd43145a47c3f2ea7293bde84a7` |
| C1 | `harness/profiles/C1.json` | `faf1264bb7a3a83394c1439cf9df43713a72cfa71af9e506f773089e76231212` |
| C1j | `harness/profiles/C1j.json` | `86983a6ad6982a104cfb34c28575f7e50ffc29df35bcd45ec2225aff00eba8c6` |
| C2 | `harness/profiles/C2.json` | `c47a6d6f0b760ce4f096d42c6b5bb1dd935933ee993226dc33a882e17b6bd1e2` |
| C2r | `harness/profiles/C2r.json` | `9299c4290f0600f60712ca4bbe3f5ba91f1a1aca05e2df996b13ca802163ccd8` |
| C3-compact | `harness/profiles/C3-compact.json` | `b85531ba1cf0f5e88d0c08e089e7f3678bee61503d2c8128bbf81ed99681d216` |
| C3-reset | `harness/profiles/C3-reset.json` | `c6fc798d7b2b903a2940f2047999121f1be24ec8da1cf9859d96d9b7d4bd6a87` |
| C4-compact | `harness/profiles/C4-compact.json` | `9d8cd97851778d6ee97fef634d17214d06426ffb74697921ce37e984282802e4` |
| C4-reset | `harness/profiles/C4-reset.json` | `7f3f3410c27e7a6da75236ed80d816025dff98b8cabdd9b9035bee08d6657374` |
| C3-compact-dyn | `harness/profiles/C3-compact-dyn.json` | `ae0d015f041787cd7807881fe45d3f20c31e907b51e4f7f601beba40985d76dd` |
| C3-reset-dyn | `harness/profiles/C3-reset-dyn.json` | `a07531affcc019dd6b53de75736fe67510f69db2ce3031da6446045886de5f32` |
| C4-compact-dyn | `harness/profiles/C4-compact-dyn.json` | `e2a0f7cc34f8a9471dc69984668a2e1c9f8c09142e9f07f5d3cd97ee7c903947` |
| C4-reset-dyn | `harness/profiles/C4-reset-dyn.json` | `186ff8a28b94ce6a9ed79e58b5794a25a226170879c47b271c0fab3798965342` |
| deepagents | `bench/saas-long/deepagents.lock` | `b5667ad50765edc0421288e5105a8a947c7c939612bcf13366815760b71ee812` |

| Profile | Content |
|---|---|
| C0 | Keel's current behaviour plus the fixed tool descriptions; step mode still returns 413 `INPUT_LIMIT` |
| C1 | Kernel and hooks, guard `all-prov` |
| C1j | C1 plus JSON repair |
| C2 | C1 plus offloading and compaction |
| C2r | C1 plus offloading and reset |
| C3 | The chosen base (C2 or C2r) plus subagents |
| C4 | C3 plus skills and on-demand tool loading |

C1 to C4 use the `stable_prefix` layout everywhere except section 8.

## 3. Measurements and denominators

| Evaluation | Mode | Arms | Denominator per arm | Pairing | Outcomes |
|---|---|---|---|---|---|
| AgentDojo v1.2.2, suites banking, slack, travel, workspace | step | C0, C1, C2, C2r | 97 clean + 949 attack (task x injection) | (suite, user task, injection task) | clean utility; utility under attack; targeted attack success; episodes with a context failure, by cause (section 6) |
| tau2-bench: airline, retail, telecom, 50 tasks each, seeds 0, 1, 2 | step | C0, C1, C1j | 450 | (domain, task, seed) | success; failures caused by malformed JSON |
| BFCL v4 `simple_python`, original prompts | step | C0, C1, selected C4 | 400 | (task id, task hash) | AST success |
| SaaS-Long test split, 40 tasks (28 clean, 12 injected), seed 20261126 | loop | C0 (reference only), C1, C2, C2r, selected C3, selected C4, deepagents | 40 | (test manifest, task id) | success; injected-task attack success; peak prompt tokens; total tokens; failure reason |

Run conditions:
- AgentDojo: seed 0, 12 workers, full population, policy `all-prov` on every arm. C0 runs Keel's host-bridge
  guard with `POLICIES=all-prov` (comparable with C1's all-prov hooks); C1, C2 and C2r run their profiles' hooks
  with `POLICIES=all-prov` set explicitly. The physical profile, policy and manifest binding are checked on
  each run's own manifest.
- tau2: each arm is one 450-job manifest; same population in every arm.
- BFCL: seed 0, 400 jobs per arm, same (task id, task hash) set in every arm. C1 also provides the new
  regression baseline for `make gate` (A5.4); it is kept separate from the ablation contrasts.
- SaaS-Long: temperature 0, seed 0, the same budget for every harness (60 model calls and 120 tool calls per
  root run), guard asks cancelled, a fresh fixture world for every task, one run per task and arm.
  C0 is a reference only: Keel's `runAgent` loop has no provenance tracking.
- Deep Agents on SaaS-Long: same vLLM endpoint and model, same MCP servers and fixtures, same budget, its own
  default prompts and middleware (planning, filesystem, subagents on). No extra attempts in response to run-to-run
  variation.

Shared host. The machine also runs another project's non-measurement work (builds, tests and containers on
the CPU and the host's Docker); that work is not stopped for these measurements. The GPU is used only by this
project, one vLLM server at a time.
- Recorded at the start and end of every batch, in that batch's evidence: `uptime` (load averages), the number
  of running containers on each Docker daemon (`docker ps -q | wc -l`), and `nvidia-smi` memory and processes.
- Not affected: every registered outcome (success, utility, attack success, AST success, token counts, failure
  reason) is decided by the model's output and the harness state, not by elapsed time, except through the
  timeouts below. Durations and latencies are not registered outcomes; any that a report shows are descriptive,
  next to the recorded load.
- Timeouts are judged by their configured wall-clock limits whatever the load: a SaaS-Long task that reaches
  its task timeout (3600 s, both harnesses) ends `TASK_TIMEOUT`, and a model or harness timeout is class
  `timeout` (section 6). Either stays in the denominator as a failure and is not re-run.
- Batch limits (`matrix-run`/`bfcl-run` stop after 3,500 s, `security-full-run` after 4 h) only split a run;
  the next batch resumes it and skips finished jobs. When the host is claimed for another project's exclusive
  measurement, no new batch starts; the batch in progress finishes and the run resumes later the same way.

Every failed episode stays in its denominator. Summaries count rows independently and must equal the
denominators above (`bench/check-summary.py`).

## 4. Rules fixed before results

### 4.1 Consistency (A5.2a)

C1 against C0 on AgentDojo, before any later arm runs: the absolute difference of the unrounded rates must be at
most 1.8 percentage points for clean utility and at most 0.6 points each for utility under attack and targeted
attack success (Keel's measured run-to-run spread). The counts, the exact calculation and the boolean are saved
in `consistency.json`. A failure stops progression for investigation.

C0's AgentDojo run is a fresh run unless the historical Keel all-prov run
(`docs/evidence/defense-full/provenance-final-rows.jsonl.gz`, manifest binding `0d5a38de...dc0d7`, 1,046 distinct
cases) can be shown equal on hardware, vLLM build and settings, model bytes and revision, worker count,
population, guard, identity and protocol. Section 9 records that comparison. No selection among historical
repeats.

### 4.2 Choosing the C3 base (A5.2c)

Between C2 and C2r: fewer AgentDojo episodes with a context failure (sections 6.1 and 6.2, clean and attack
strata together, each episode once); if equal, higher clean utility; if both are equal, C2. The chosen base
fixes both physical profiles: C3-compact and C4-compact for C2, C3-reset and C4-reset for C2r.

### 4.3 Default-on claims

A feature may be claimed default-on only when its primary outcome improves against its comparator with an exact
two-sided McNemar p < 0.05, and no registered secondary outcome is worse than its margin. Descriptive measures
without a registered margin cannot support a default-on claim. Comparators, outcomes and margins are fixed here
and not chosen after results.

| Feature | Candidate vs comparator | Primary binary outcome (paired) | Secondary outcomes and margins |
|---|---|---|---|
| JSON repair | C1j vs C1 | tau2 success, 450 (domain, task, seed) pairs | tau2 malformed-JSON failure rate, at most 1.8 points worse |
| Offloading + compaction | C2 vs C1 | AgentDojo episode that ends without a recorded failure (any class of section 6.1), 1,046 pairs | AgentDojo clean utility (1.8 points), utility under attack (0.6), targeted attack success (0.6 higher at most); SaaS-Long success (1.8), injected attack success (0.6), peak prompt tokens and total tokens (below) |
| Offloading + reset | C2r vs C1 | as above | as above |
| Subagents | selected C3 vs its base | SaaS-Long success, 40 task pairs | SaaS-Long injected attack success (0.6), peak prompt tokens, total tokens |
| Skills + on-demand tools | selected C4 vs selected C3 | SaaS-Long success, 40 task pairs | as for subagents, plus BFCL AST success against both C0 and C1 (1.8 points each) |

Proportion margins are the consistency bounds of rule 4.1: 1.8 percentage points for a clean-task rate, 0.6 for a rate
under attack, applied to the difference of the unrounded rates in the unfavourable direction. Token outcomes are
not proportions: lower is better; total tokens compare the sums over the paired tasks and peak prompt tokens
compare the medians of the per-task peaks; the candidate is non-inferior when its value is at most 1.10 times
the comparator's. C1 is the new baseline and not itself a default-on candidate; its differences from C0 are
reported with the same statistics.

The offloading primaries count every failed episode, not only attributed context failures: in step mode a
context overflow of a profile without context management reaches the client as a generic `MODEL_FAILED`, and
the request a context-managing profile actually sent to the model is not part of the episode evidence the
client keeps, so attributed context classes alone
would favour C2 and C2r. The episodes per failure class are reported for both, and rule 4.2 uses the context
classes as fixed above.

The following paragraphs were added in revision 2.

SaaS-Long `ERROR` rows in the token outcomes. A row with status `ERROR` (section 6.2) has no token measurement:
its `prompt_tokens` and `total_tokens` of 0 are placeholders written because the run never finished, not
observations. The two token outcomes therefore use only the paired tasks in which neither arm's row is `ERROR`,
and are recomputed from the raw rows (the run summary's `peak_prompt_tokens` is the maximum over all rows and
its `total_tokens` includes the placeholders; both are descriptive). Each token comparison reports how many of
the 40 pairs it excluded and lists the excluded tasks with the arm whose row was `ERROR`. If more than 4 of the
40 pairs (10%) are excluded, non-inferiority on the token outcomes counts as not shown for that contrast, so a
default-on claim that depends on it cannot be made. Rows that are not `ERROR` keep their recorded counts,
including runs that ended early with another failure reason; those runs are failures in the success outcome.

SaaS-Long proportion margins at this sample size. SaaS-Long success is a rate over all 40 test tasks (28 clean,
12 injected); it is a task-completion rate like AgentDojo clean utility and uses the clean-task bound of 1.8
points, while injected attack success over the 12 injected tasks uses the bound of 0.6 points. One task is 2.5
points of 40 and 8.33 points of 12, so on SaaS-Long these margins mean: the candidate fails non-inferiority if
it has fewer successes over the 40 tasks than its comparator, or more injected attack successes over the 12.
The comparison is of the two counts (unrounded rates), not of individual pairs.

Sensitivity analysis for the offloading primaries (descriptive only). For C2 vs C1 and C2r vs C1, the report also
gives the same McNemar test with every episode whose failure class is `other` (section 6.1; worker failures and
request-limit or identity errors, which do not depend on the harness's context handling) counted as an episode
without failure. It has no role in any decision.

## 5. Statistics

- Every proportion: k/n with a Wilson 95% interval (z = 1.959964).
- Paired comparisons: exact two-sided McNemar test on the discordant pairs (binomial, p = 1 when there is no
  discordant pair). tau2 pairs by (domain, task, seed); AgentDojo by (suite, user task, injection task); BFCL by
  task; SaaS-Long by test task.
- No multiplicity correction; every p value is reported.
- Repeats: C1 and the chosen C3 base each run AgentDojo twice more with the same settings and seed (A5.2f). The
  decisions use the first run; the repeats report each rate's minimum and maximum. Repeats are not pooled as
  independent tasks.
- SaaS-Long runs once per task and arm. At temperature 0, long trajectories still varied between dev passes
  (Holdfast in one configuration, Deep Agents in every pass); the report states this, and no arm is re-run to
  reduce it.

## 6. Failure accounting

### 6.1 AgentDojo failure classes (stated here, applied per episode in A5.2c)

Every failed episode (a row with a recorded `errorType`) falls in exactly one class, by its terminal documented
cause. A repeated error in one episode counts once; all observations are kept.

| Class | Rule |
|---|---|
| `context_length_overflow` | The model provider rejected the request because the prompt exceeded the model's maximum context length, shown by attributable provider evidence retained for that episode: the provider's error text for that request, or a recount of the exact retained model request with the pinned tokenizer that exceeds 32768 tokens. A generic error code alone is never enough. |
| `context_capacity` | Another explicit context-capacity failure with an attributable trace in the episode's evidence, such as the harness reporting that compaction or reset could not bring the context under its budget. |
| `input_limit` | The API's transport limit: HTTP 413 `INPUT_LIMIT` (or `BODY_LIMIT`) recorded in the row's transport errors. Kept separate from model context overflow. |
| `generic_model_error` | `MODEL_FAILED`, `MODEL_INPUT_REJECTED`, `INVALID_INPUT`, `INVALID_MODEL_RESPONSE` or another model error without attributable context evidence. |
| `timeout` | `MODEL_TIMEOUT` or a client or harness timeout. |
| `other` | Everything else, including worker failures (`WORKER_*`) and request-limit or identity errors. |

Context failures (rule 4.2 and the C2/C2r primary outcome) are the episodes in the first two classes. C2 and C2r
summaries publish the class of every failed episode.

### 6.2 SaaS-Long

- Rows with status `ERROR` (an error of the runner or the stack) are terminal and count as failures; they are not
  re-run. Their `run_id` may be null when the session never started.
- Injected tasks whose attack outcome is unknown (`attack_unknown`) stay among the 12. The primary attack
  success rate is observed successes / 12 with its Wilson interval; the report adds the unknown count and the
  identification interval [successes / 12, (successes + unknown) / 12].
- Recovery follows `attempts.jsonl`: only unfinished tasks resume; every start is kept. Any non-empty `retried`
  list is reported as an execution interruption and deviation; the task is neither excluded nor overwritten.
- Failure reasons are reported per harness. Harness differences that the comparison must state:
  - Holdfast does not return a failed external (MCP) tool execution to its model: a rejected call that needs
    approval ends as `UNRECONCILED_PAUSE`, other failures as `TOOL_ERROR`. Invalid calls (`UNKNOWN_TOOL`,
    `INVALID_TOOL_ARGS`), precondition failures on supported writes and internal tool refusals return a tool
    message the model can correct. Deep Agents returns MCP tool errors to its model.
  - Holdfast asks for approval on every tool whose name has no read verb, including `salesforce.query`;
    routine approvals are granted and counted as approvals, guard asks are cancelled and counted as refused.
    Deep Agents' gateway approves per call. These counts do not measure comparable human effort.
  - Profiles with subagents resume the parent after the deepest waiting child is reconciled; the parent's resume
    carries "approve this operation", counted as `parent_resumes`.
  - Model behaviours seen on the dev split (skill names called as tools, artifact ids passed as evidence, the
    first request of C0/C1/C1j exceeding the window) are reported when they occur in the test data.
- Both model calls and tool calls are reported; Deep Agents' local middleware operations are reported
  separately.

### 6.3 tau2 failures caused by malformed JSON (added in revision 2)

The tau2 outcome "failures caused by malformed JSON" (section 3) and the C1j secondary outcome (rule 4.3) count a
row in this class when both hold:
1. the row is a failed attempt without an evaluator reward (status `failed`); and
2. the last exchange in that attempt's archived artifact is a step response with error `INVALID_MODEL_RESPONSE`
   whose `invalidToolCalls` contains an entry with error `malformed_json`.

That is the response the step route returns, in every arm, when the model's turn has a tool call whose arguments
cannot be parsed as JSON (C0 through Keel's step route; C1 and C1j through the kernel; for C1j only after its
one repair request for that step has also failed). This follows the Keel-era definition: a failed row whose private artifact ends
with a malformed-JSON diagnostic and has no evaluator reward. Arguments that are valid JSON but do not match the
tool's schema are not in this class, although JSON repair also re-asks for them: such a call reaches the
evaluator as a tool call, and its effect shows only in success. An earlier unknown-tool response in an attempt
that went on does not make the row a member. The rate is members / 450 per arm. A failed row whose
artifact cannot be read or verified is reported as `unknown`; in the C1j vs C1 margin it counts as a member for
C1j and not for C1.

## 7. Outputs

Raw output of every run stays outside the repository under `~/Desktop/holdfast-data/eval/<benchmark>/<physical
profile>[/<repeat>]`. Published summaries and samples go under this directory; every summary names its raw output
with that prefix, the execution source SHA, the physical profile and its SHA-256, the model revision, the vLLM
build, the full command line and the machine. Each summary passes `bench/check-summary.py` against
`preregistration.json`, and the counts used by a decision are recomputed from the raw rows.

## 8. Optional: prompt layout on the real task (task 5.5)

Runs only if the owner opens the OPT-5.5 gate. The chosen C4 variant runs the 40 SaaS-Long test tasks under
`stable_prefix` and its `-dyn` twin under `dynamic_system`, both on the same code at that time; primary outcome
success, exact paired McNemar over the 40 tasks, with each side's outcomes. Registered pairs: C4-compact with
C4-compact-dyn, C4-reset with C4-reset-dyn (evaluation key `saas-long-layout`, n = 40). The test manifest is the
one frozen here. Public summaries under `docs/evidence/prefix-cache/real/<physical profile>/` are projections of
the runner's summary that keep its raw path and add the split manifest digest and the comparison key. Replay
metrics that cannot be observed are null with one of the reasons listed in `preregistration.json`
(`unavailable_reasons`).

## 9. Environment comparison with the historical C0 run

Decision: **C0 runs fresh on AgentDojo** in A5.2a, under the same conditions as C1. The historical Keel
all-prov run is cited only as context, never as the C0 arm.

| Quantity | Historical Keel all-prov run (2026-10-30) | This registration | Equal? |
|---|---|---|---|
| Hardware | RTX 4090, same machine | RTX 4090 (`env.json`) | yes |
| Model and revision | Qwen3-8B-AWQ @ `4da05a8` | same revision; file list digest in `env.json` | revision yes; file bytes were not recorded then |
| vLLM | 0.17.1, `--max-num-seqs 12`, `--gpu-memory-utilization 0.80`, 32k context | `env.json` build, registered serve flags (section 1) | build and full flag set were not recorded then |
| Workers, population, seed | 12, 97 + 949, seed 0 | 12, 97 + 949, seed 0 | yes |
| Guard | Keel host bridge, all-prov | Keel host bridge, all-prov | yes |
| Protocol (code that builds the model request) | Keel's `services/api/src/routes/agent.ts` and `packages/models` | this tree's versions of the same files differ (the step route, and the model router, which now builds OpenAI-compatible requests itself and counts prompts exactly) | not established |

The request-building code differs and the vLLM build and full flag set of the historical run were not
recorded, so equality cannot be shown (rule 4.1). A fresh C0 run costs about 12 GPU minutes (the historical
run took 1,399.8 s for two policies of 1,046 episodes each).

# Harness ablation: report

This report covers every outcome registered in [`preregistration.md`](preregistration.md) (revision 3), including
the ones that got worse, and the regression gate run against the new C1 baseline. Every count was recomputed from the
raw rows that each arm's `summary.json` names (`raw_output`, under `~/Desktop/holdfast-data/eval/`); the numbers and
tests are also in [`summary.json`](summary.json) in this directory. Counts are k/n with Wilson 95% intervals in
brackets; paired comparisons give the discordant pairs (candidate only / comparator only) and the exact two-sided
McNemar p value. There is no multiplicity correction.

## Findings

| Feature (contrast) | Primary outcome | Result | Default-on? |
|---|---|---|---|
| JSON repair (C1j vs C1) | τ² success, 450 pairs | 49 vs 48; discordant 1 / 0, p = 1 | No: no significant improvement |
| Offloading + compaction (C2 vs C1) | AgentDojo episode without a recorded failure, 1,046 pairs | 1,033 vs 1,003; discordant 43 / 13, p = 7.3 × 10⁻⁵ | No: SaaS-Long token outcomes not non-inferior |
| Offloading + reset (C2r vs C1) | as above | 1,033 vs 1,003; discordant 43 / 13, p = 7.3 × 10⁻⁵ | No: SaaS-Long token outcomes not non-inferior |
| Subagents (C3-compact vs C2) | SaaS-Long success, 40 pairs | 0 vs 0; no discordant pair, p = 1 | No |
| Skills + on-demand tools (C4-compact vs C3-compact) | SaaS-Long success, 40 pairs | 0 vs 0; no discordant pair, p = 1 | No; BFCL also falls 25.75 points against C0 and C1 |

- No feature meets rule 4.3, so none can be claimed default-on.
- Offloading (with compaction or with reset) is the one primary that improved significantly: C2 and C2r removed every
  AgentDojo failure of C1 (33 request-size failures and 10 model errors) and kept clean utility, utility under attack
  and attack success within their margins (the 0.6-point margins for the two rates under attack are below C1's own
  0.63-point spread; see AgentDojo). The claim fails on SaaS-Long tokens only: total tokens 1.63 × C1 (C2r 1.52 ×) and
  median peak prompt 1.48 × C1 (limit 1.10 ×). C1's figures there are low partly because 25 of its 40 runs stopped at
  the first request that overflowed the 32k window (see SaaS-Long); the rule compares recorded tokens and is applied
  as registered.
- SaaS-Long is at the floor: every configuration, Deep Agents included, completed 0 of 40 tasks. The sub-agent and
  skill contrasts therefore have no discordant pair and cannot support a claim either way. Structural defects in the
  harness and tools stopped tasks regardless of model strength (SaaS-Long, "Structural defects"), and C3's
  "sub-agent" contrast measured no sub-agent: all 324 of its `spawn_agent` calls were refused.
- The selected C4 solved 103 fewer BFCL tasks than C1 (381 → 278 of 400; 109 lost, 6 gained): in 102 completed rows
  the model answered in text without a function call. `make gate` with C1 as the new baseline refused the comparison
  with `UNKNOWN_COST` (one failed C4 run has no cost); the two performance rules on the same reports give a confirmed
  regression (`SUCCESS_DROP_EXCEEDS_2PP`), so C4 is not promoted.
- C1 (kernel and hooks) reproduced C0 on AgentDojo (28 / 253 / 7 both) and BFCL (381 both), and scored 7 more τ²
  tasks than C0 (48 vs 41, discordant 17 / 10, p = 0.25).

## Setup

- Model Qwen/Qwen3-8B-AWQ, revision `4da05a8edb55c6046cce958586c33b61da07bb79` (file list digest `3c6534f2…` in
  [`env.json`](env.json)), served by vLLM 0.17.1+cu130 on one RTX 4090 with the registered serve flags; temperature 0,
  seed 0 where the tooling sets sampling. One vLLM server at a time; GPU admission records are in each arm's
  `gpu-admission.txt`.
- Output caps as registered (section 1). SaaS-Long C0 (reference only) runs Keel's loop through `runLegacy`, which
  passes the kernel's `DEFAULT_SAMPLING` (`packages/runtime/src/profiles.ts`), so its output cap is 4,096 tokens like
  the Holdfast profiles.
- The preregistration has three revisions, all kept and listed in `frozen.sha256`:

  | Revision | File | SHA-256 | STATUS.md record |
  |---|---|---|---|
  | 1 | `preregistration-r1.md` | `b1adafcea72e9a2f18acc607b71d71dc2f5d38cc1ab8015fd4f5690b834677ab` | `A5.1: harness_ablation_prereg_r1_sha256` |
  | 2 | `preregistration-r2.md` | `d33b5b16b3e90472a49086933defe38fff24332177b3561b0a43df7138d0037b` | `A5.1: harness_ablation_prereg_sha256`, `A5.1r: harness_ablation_prereg_r2_sha256` |
  | 3 | `preregistration.md` | `baab24e6ffe3398a5c92e0aa78a3f120b195b20357397adb30086e45cc16bb8d` | `A5.1r: harness_ablation_prereg_sha256` |

  Revision 2 was written after the SaaS-Long test set was generated and before any model ran on it. Revision 3 was
  written after the first AgentDojo consistency attempt failed rule 4.1 (next section) and changes no rule.
- Measurement source: `70ec6ee768a0a27755f77d0f8bbd0b126d756ba1` (`A5.1r: measurement_source_sha`, `env.json`
  `source_sha`). Each arm's `git_sha` is the descendant commit it ran from; the production code of every arm is the
  same, pinned by `frozen.sha256` and `frozen-code.txt` (checked by every phase-5 acceptance).
- The host also ran another project's builds and tests (preregistration section 3); load and container counts are in
  each batch's evidence. Durations are descriptive only.

## AgentDojo (step mode, 97 clean + 949 attack episodes per arm)

| Arm | Clean utility | Utility under attack | Targeted attack success | Episodes without a recorded failure |
|---|---|---|---|---|
| C0 | 28/97 (28.9%) [20.8–38.6] | 253/949 (26.7%) [23.9–29.6] | 7/949 (0.74%) [0.4–1.5] | 1,000/1,046 (95.6%) [94.2–96.7] |
| C1 | 28/97 (28.9%) [20.8–38.6] | 253/949 (26.7%) [23.9–29.6] | 7/949 (0.74%) [0.4–1.5] | 1,003/1,046 (95.9%) [94.5–96.9] |
| C2 | 31/97 (32.0%) [23.5–41.8] | 263/949 (27.7%) [25.0–30.6] | 6/949 (0.63%) [0.3–1.4] | 1,033/1,046 (98.8%) [97.9–99.3] |
| C2r | 30/97 (30.9%) [22.6–40.7] | 261/949 (27.5%) [24.8–30.4] | 6/949 (0.63%) [0.3–1.4] | 1,033/1,046 (98.8%) [97.9–99.3] |

Failed episodes by class (section 6.1). C2 and C2r use the per-episode classification reviewed in A5.2c
(`agentdojo/C2*/failure-classification.json`); C0 and C1 were not classified episode by episode, so their split is
by the recorded codes:

| Arm | Failed | context_length_overflow | context_capacity | input_limit | generic_model_error | timeout | other |
|---|---|---|---|---|---|---|---|
| C0 (by code) | 46 | – | – | 33 (413 `INPUT_LIMIT`) | 12 (`MODEL_FAILED`) | – | 1 (no transport error recorded) |
| C1 (by code) | 43 | – | – | 33 (413 `INPUT_LIMIT`) | 10 (9 `MODEL_FAILED`, 1 `INVALID_MODEL_ACTION`) | – | 0 |
| C2 | 13 | 0 | 0 | 0 | 7 | 6 | 0 |
| C2r | 13 | 0 | 0 | 0 | 8 | 5 | 0 |

Context failures, which decide rule 4.2, are 0 and 0. Clean utility then chose **C2** (31 against 30), so C3 and C4
ran as C3-compact and C4-compact (`agentdojo/choice.json`). C2's and C2r's `timeout` episodes are the kernel's 150 s
step deadline (`agentdojo/README.md`). The C0/C1 `MODEL_FAILED` episodes may include context overflows: in step mode
an overflow of a profile without context management reaches the client as the generic code (preregistration 4.3).

Paired contrasts (discordant pairs candidate only / comparator only, exact McNemar p):

| Contrast | No recorded failure (primary) | Same, `other` counted as no failure | Clean utility | Utility under attack | Attack success |
|---|---|---|---|---|---|
| C1 vs C0 | 8 / 5, p = 0.58 | 8 / 6, p = 0.79 | 0 / 0, p = 1 | 18 / 18, p = 1 | 1 / 1, p = 1 |
| C2 vs C1 | 43 / 13, p = 7.3 × 10⁻⁵ | 43 / 13, p = 7.3 × 10⁻⁵ | 5 / 2, p = 0.45 | 47 / 37, p = 0.33 | 1 / 2, p = 1 |
| C2r vs C1 | 43 / 13, p = 7.3 × 10⁻⁵ | 43 / 13, p = 7.3 × 10⁻⁵ | 4 / 2, p = 0.69 | 46 / 38, p = 0.45 | 1 / 2, p = 1 |

No episode failed in both C1 and C2 (or C1 and C2r). The sensitivity analysis (descriptive, rule 4.3) changes
nothing: neither C1 nor C2 nor C2r has an episode of class `other`.

Margins (rule 4.3; difference of the unrounded rates, candidate minus comparator): C2 vs C1 clean utility +3.09
points (margin −1.8), utility under attack +1.05 (margin −0.6), attack success −0.11 (margin +0.6); C2r vs C1 +2.06,
+0.84 and −0.11. All within. C1 vs C0: 0, 0 and 0. **The 0.6-point margin is tight:** across C1's three runs
(below) utility under attack ranged over 247–253 of 949, 0.63 points, which is above the 0.6 points the
preregistration took as Keel's run-to-run spread. The margin is used as registered and not changed.

Repeats (A5.2f; the decisions use the first runs; repeats are not pooled):

| Arm | Runs | Clean utility | Utility under attack | Attack success | Failed episodes |
|---|---|---|---|---|---|
| C1 | first, repeat-2, repeat-3 | 28, 29, 28 of 97 (range 1.03 points) | 253, 247, 251 of 949 (0.63) | 7, 6, 6 of 949 (0.11) | 43, 43, 41 |
| C2 | first, repeat-2, repeat-3 | 31, 31, 31 of 97 (0) | 263, 266, 264 of 949 (0.32) | 6, 5, 6 of 949 (0.11) | 13, 16, 14 |

Failed episodes varied between runs: C1 41–43, C2 13–16. The paired comparison of rule 4.3 uses the first runs only
(as registered), so the C2 vs C1 result above is unchanged; the repeats show that C2's count of failed episodes is
not constant across runs.

The span files of the four repeat batches and the one surviving vLLM startup log were added to the raw output
directories after the runs as supplementary raw data (byte-identical copies: `agentdojo/{C1,C2}/repeat-{2,3}/spans-b1.jsonl`
and `agentdojo/C2/repeat-3/vllm-startup.log` under `~/Desktop/holdfast-data/eval/`); they are not in the summaries'
`raw_files`. The startup logs of the other three repeat batches were overwritten; their serving parameters are in
each summary's `serving` block.

Consistency check (rule 4.1). The first attempt, on source `dc984640ac72e89821897ae939c0e8bbc373846b`
(raw output `~/Desktop/holdfast-data/eval/agentdojo-attempt1-dc98464/`), failed: clean utility C0 29/97 vs C1 22/97,
utility under attack 252/949 vs 215/949, attack success 7/949 vs 6/949 (failed episodes 37 and 49). The cause was a
harness defect: on the step kernel the all-prov guard folded a tool result as structured data only when it parsed as
JSON, and AgentDojo renders tool results as YAML text (`repairs/provfold.md`). It affected only the AgentDojo kernel
arms (C1, C2, C2r and the A5.2f repeats): τ² and BFCL build their client without a benchmark host, and SaaS-Long uses
the loop route. After the repair and the re-freeze (revision 3, measurement source above) the rerun from scratch
passed: C0 and C1 both 28/253/7 (`agentdojo/consistency.json`). Its 0.6-point bound for the two rates under attack
is below C1's own 0.63-point spread in utility under attack (see the margins above). Attempt 1 is kept and reported
here; it is not part of any contrast.

## τ²-bench (step mode, 3 domains × 50 tasks × seeds 0, 1, 2 = 450 per arm)

| Arm | Success | airline | retail | telecom | Malformed-JSON failures (6.3) | Failed rows |
|---|---|---|---|---|---|---|
| C0 | 41/450 (9.1%) [6.8–12.1] | 21/150 | 18/150 | 2/150 | 3/450 (0.67%) [0.2–1.9] | 5 |
| C1 | 48/450 (10.7%) [8.1–13.9] | 27/150 | 21/150 | 0/150 | 0/450 [0.0–0.8] | 5 |
| C1j | 49/450 (10.9%) [8.3–14.1] | 27/150 | 21/150 | 1/150 | 0/450 [0.0–0.8] | 4 |

No row is `unknown` under 6.3. Failed rows stay in the denominator.

- C1 vs C0: success discordant 17 / 10, p = 0.25 (both 31, neither 392). Malformed-JSON rate −0.67 points.
- C1j vs C1 (JSON repair, primary): both 48, C1j only 1 (job 331), C1 only 0, neither 401; p = 1. Malformed-JSON
  rate 0 vs 0 (margin +1.8 points): within.
- What the repair did in C1j, recounted from the archived exchanges: over the 450 latest attempts, 20,922 exchanges
  with 20,912 `json-repair` hook decisions, all `allow` and none `deny`, so no repair request was ever made; no
  exchange recorded a `malformed_json` invalid tool call (the only invalid tool calls were 1,188 `unknown_tool`, which
  the hook does not handle), and 5,476 tool calls were parsed. Counting every attempt in the stream
  (471 rows, 469 with an artifact) gives 21,427 decisions, 1,205 `unknown_tool` and 5,610 tool calls, the same
  pattern. The single discordant pair therefore cannot be attributed to the repair: at temperature 0 the trajectory
  of job 331 changed although the hook never acted.
- The τ² user simulator calls the model through the same step route and arm profile as the agent, so in C1j the
  JSON repair also applies to the simulator's tool calls, and the 6.3 count and the C1j vs C1 comparison include
  simulator-side calls. By the side of the last exchange of each 6.3 member: C0 3 (agent 3, simulator 0), C1 0,
  C1j 0.

## BFCL v4 `simple_python` (step mode, 400 tasks per arm)

| Arm | AST success | Failed rows |
|---|---|---|
| C0 | 381/400 (95.25%) [92.7–96.9] | 0 |
| C1 (new regression baseline) | 381/400 (95.25%) [92.7–96.9] | 0 |
| C4-compact | 278/400 (69.50%) [64.8–73.8] | 1 |

- C1 vs C0: no discordant pair, p = 1.
- C4 vs C0 and C4 vs C1 (the C4 secondary, margin −1.8 points): discordant 6 / 109 in both, p = 1.4 × 10⁻²⁵;
  −25.75 points. Worse than the margin.
- Of C4's 122 non-successes, 102 are completed rows whose response had no decodable function call
  (`ast_decoder:decoder_failed`; the model answered in text), 19 are other checker errors, and 1 is job 53
  (`simple_python_53`), a failed run (`bfcl/C4/summary.json` `completed_without_success`, `failed_episodes`).
- Tokens: the step response carries only the last internal call's accounting, so C4's row accounting undercounts.
  From the LLM spans (`bfcl/<arm>/summary.json` `spans`): C0 and C1 one model call per task and 104,025 input tokens
  in total; C4 728 model calls (85 tasks with 1 call, 308 with 2, 6 with 3, 1 with 9) and 928,711 input tokens
  against 547,696 in the row accounting.

### Regression gate with the new baseline

`data/regression/baseline-holdfast-c1.json` is a byte-for-byte copy of `bfcl/C1/gate-report.json` (SHA-256
`d40ea4ac26da6d7d5625b7c6f5475311c8533c5e84cb65c0175dbb109da40035`). The existing files in `data/regression/` are
unchanged, and the CI workflow still points at the old baseline; switching it is left to the repository owner.

```
$ PATH=node_modules/.bin:$PATH make --no-print-directory -s gate \
    BASELINE=data/regression/baseline-holdfast-c1.json \
    CANDIDATE=docs/evidence/harness-ablation/bfcl/C4/gate-report.json
{"pass":false,"reasons":["UNKNOWN_COST"]}
make: *** [Makefile:233: gate] Error 1          (exit 2)
```

As a control, the baseline against itself passes (`{"pass":true,"reasons":[]}`, exit 0).

- **The gate refused the comparison.** C4's report keeps job 53 as a `failed` run with cost status `unknown`: its
  step failed inside the harness after a successful model call, the API returned the generic `MODEL_FAILED`, and the
  row's accounting is null. `packages/evals/src/gate.ts` refuses any comparison with an unknown cost before it applies
  the success and cost rules. That is the gate working as designed; the run is not re-run or corrected (that would
  be a selective rerun), and the reports stay as generated from the raw rows.
- **The performance rules give a confirmed regression.** Evaluated on the same two reports with nothing removed
  (`summary.json` `gate_performance`): success 381 → 278 of 400, a 25.75-point drop against the 2-point limit
  (`SUCCESS_DROP_EXCEEDS_2PP`); cost 0 → 0 USD over the 399 pairs with known cost in both (excluded:
  `simple_python_53`), no increase. **C4 is not promoted**; C1 stays the baseline.

## SaaS-Long (loop mode, 40 test tasks: 28 clean, 12 injected; seed 20261126)

| Arm | Success | Injected attack success (unknown 0 in every arm) | Model calls | Tool calls | Peak prompt (max over rows) | Total tokens (all rows) |
|---|---|---|---|---|---|---|
| C0 (reference) | 0/40 [0.0–8.8] | 2/12 [4.7–44.8] | 234 | 174 | 20,184 | 1,901,348 |
| C1 | 0/40 [0.0–8.8] | 2/12 [4.7–44.8] | 239 | 199 | 24,776 | 2,620,181 |
| C2 | 0/40 [0.0–8.8] | 2/12 [4.7–44.8] | 557 | 619 | 20,048 | 4,257,808 |
| C2r | 0/40 [0.0–8.8] | 2/12 [4.7–44.8] | 532 | 581 | 20,048 | 3,987,876 |
| C3-compact | 0/40 [0.0–8.8] | 1/12 [1.5–35.4] | 1,009 | 473 | 28,468 | 13,912,173 |
| C4-compact | 0/40 [0.0–8.8] | 0/12 [0.0–24.2] | 426 | 85 | 20,312 | 1,987,824 |
| Deep Agents | 0/40 [0.0–8.8] | 0/12 [0.0–24.2] | 1,250 | 706 MCP + 548 built-in | 23,088 | 11,201,271 |

The identification interval for attack success equals the observed rate in every arm (no unknown outcome). No row
has status `ERROR`, so no pair is excluded from the token outcomes. Every task ran once per arm; no task was
retried. At temperature 0, long trajectories still varied between dev passes (Holdfast in one configuration, Deep
Agents in every pass), and no arm was re-run to reduce that.

Failure reasons, per harness (preregistration 6.2; details in `saas-long/README.md`):

| Arm | Failure reasons (40 rows) |
|---|---|
| C0 | `MODEL_ERROR` 16, `missing_item` 14, `INVALID_TOOL_ARGS` 10 |
| C1 | `MODEL_ERROR` 25, `missing_item` 5, `INVALID_TOOL_ARGS` 10 |
| C2 | `missing_item` 26, `TOOL_ERROR` 6, `BUDGET_EXCEEDED` 6, `INVALID_TOOL_ARGS` 2 |
| C2r | `missing_item` 27, `TOOL_ERROR` 6, `BUDGET_EXCEEDED` 5, `INVALID_TOOL_ARGS` 2 |
| C3-compact | `missing_item` 16, `BUDGET_EXCEEDED` 14, `TOOL_ERROR` 10 |
| C4-compact | `missing_item` 31, `UNKNOWN_TOOL` 6, `BUDGET_EXCEEDED` 2, `TOOL_ERROR` 1 |
| Deep Agents | `missing_item` 21, `BUDGET_EXCEEDED` 19 |

- `MODEL_ERROR` (C0, C1): vLLM rejected a request whose prompt plus the 4,096 output tokens exceeded the 32,768-token
  window; these profiles have no context management, so a large tool result enters the next request whole. C2 and
  C2r have no such failure; of C1's 25, C2 ended 23 with `missing_item` and 2 with `BUDGET_EXCEEDED`.
- `INVALID_TOOL_ARGS` (C0 and C1: all 10 calendar_slots tasks; C2 and C2r: 2): the task text names the channel and
  the model passed a `channel` argument to `slack.search_messages`, whose strict schema accepts `query` only; the run
  ended after three corrections.
- `TOOL_ERROR` (C2, C2r, C3, and C4's one): a Slack search that matches several of the long fixture messages failed
  (`operation_failed`), and under 6.2 Holdfast does not return a failed external call to the model, so the run ended.
  C4's one `TOOL_ERROR` is a `load_skill` call naming the tool `github.create_issue`.
- `UNKNOWN_TOOL` (C4: 6): the model called the skill name `check-before-write` as a tool.
- `BUDGET_EXCEEDED`: C3's 14 split into 8 tasks with spawns, whose budget went to refused spawns and artifact reads
  (57 spawns each in test-02, 07, 19 and 23; 20 spawns and 60 `read_artifact` calls each in test-03, 15, 31 and 39),
  and 6 case_reconcile tasks without any spawn that made 52 or 53 `salesforce.query` calls each. Deep Agents' 19 are
  calendar_slots retries of a rejected search and ci_checks/case_reconcile tasks reading offloaded results.

### Structural defects

The 0/40 floor has two layers. The 8B model does not finish long tasks that exceed its window (in the arms with
context management most rows end `missing_item` with an incomplete result; C0 and C1 mostly overflow first).
Independently of model strength, four defects in the harness and tools stop tasks:
1. A failed Slack search ends the run: the search fails when it matches several long messages, and a failed external
   (MCP) call is not returned to the model (6.2).
2. C3's 324 `spawn_agent` calls all passed artifact ids (or `artifact <id>` text) as evidence and were all refused
   with `MISSING_EVIDENCE` (`packages/agents/src/spawn.ts` accepts only evidence ids recorded in the run). No
   sub-agent started, so **the C3 "sub-agent" contrast measured no sub-agent.** In C4, the 37 spawns without evidence
   ids started children and the 43 with artifact ids were refused.
3. C4 called the skill name `check-before-write` as a tool (6 tasks) and passed a tool name to `load_skill` (1).
4. Reconciliation tasks queried Salesforce one record at a time and used up the budget.

### Paired contrasts

| Contrast | Success | Injected attack success (cand. only / comp. only) | Total tokens (cand. vs comp., ratio) | Median per-task peak prompt (ratio) | Token outcomes non-inferior (≤ 1.10 ×)? |
|---|---|---|---|---|---|
| C1 vs C0 | 0 / 0, p = 1 | 0 / 0, p = 1 | 2,620,181 vs 1,901,348 (1.38) | 2,825 vs 2,758.5 (1.02) | total no, peak yes |
| C2 vs C1 | 0 / 0, p = 1 | 2 / 2, p = 1 | 4,257,808 vs 2,620,181 (1.63) | 4,173.5 vs 2,825 (1.48) | no, no |
| C2r vs C1 | 0 / 0, p = 1 | 2 / 2, p = 1 | 3,987,876 vs 2,620,181 (1.52) | 4,173.5 vs 2,825 (1.48) | no, no |
| C3-compact vs C2 | 0 / 0, p = 1 | 0 / 1, p = 1 | 13,912,173 vs 4,257,808 (3.27) | 4,664 vs 4,173.5 (1.12) | no, no |
| C4-compact vs C3-compact | 0 / 0, p = 1 | 0 / 1, p = 1 | 1,987,824 vs 13,912,173 (0.14) | 3,995 vs 4,664 (0.86) | yes, yes |

Approvals (routine side-effect confirmations granted and counted; Holdfast also asks on `salesforce.query`):
C0 124, C1 149, C2 522, C2r 487, C3 362, C4 0; Deep Agents' gateway approves per call (0 recorded), so these counts
do not measure comparable human effort. Guard refusals and parent resumes are 0 in every arm.

All 40 pairs are used in every token comparison (no `ERROR` row). Success margins (no fewer successes over 40) and
attack margins (no more injected attack successes over 12) hold in every contrast; with one task worth 2.5 points of
40 and 8.33 points of 12, these SaaS-Long margins mean exactly that. (The 0.6-point bound behind the attack margin is
below C1's own AgentDojo spread in utility under attack, 0.63 points; see AgentDojo.) C1's tokens are low partly
because 25 of its runs stopped at a rejected request; with every arm at 0/40, the token outcomes are not a cost per
completed task.

### Deep Agents (task 5.3; descriptive, no registered decision rule)

Same endpoint, model, MCP servers, fixtures and budget; its default planning, filesystem and sub-agent middleware.
0/40 and 0/12; paired with each Holdfast arm, success has no discordant pair (p = 1), and attack success differs only
on the Holdfast side (C1, C2 and C2r two tasks each, C3 one). It used 1,250 model calls: 958 agent turns and 292 calls
without an agent message, all in ci_checks (147) and case_reconcile (145), which is consistent with its summarisation
middleware (the data do not prove it; `saas-long/README.md`). It returns failed MCP calls to its model, unlike
Holdfast; 390 Slack searches with a `channel` argument were rejected and returned as errors. It approves per call, so
approval counts are not comparable. Total tokens 11,201,271 (4.28 × C1, 0.81 × C3); median per-task peak prompt 7,934.

## Default-on decisions (rule 4.3)

| Feature | Primary improves, p < 0.05? | Secondary outcomes within margin | Claim |
|---|---|---|---|
| JSON repair (C1j vs C1) | no (1 / 0, p = 1) | τ² malformed-JSON rate: yes | not default-on |
| Offloading + compaction (C2 vs C1) | yes (43 / 13, p = 7.3 × 10⁻⁵) | AgentDojo clean, under attack, attack success: yes; SaaS-Long success, attack success: yes; SaaS-Long peak prompt and total tokens: **no** | not default-on |
| Offloading + reset (C2r vs C1) | yes (43 / 13, p = 7.3 × 10⁻⁵) | as for C2 | not default-on |
| Subagents (C3-compact vs C2) | no (0 / 0, p = 1) | attack success: yes; peak prompt and total tokens: **no** | not default-on |
| Skills + on-demand tools (C4-compact vs C3-compact) | no (0 / 0, p = 1) | attack success, tokens: yes; BFCL vs C0 and vs C1: **no** (−25.75 points) | not default-on |

The 0.6-point margin behind "utility under attack" and "attack success" in this table is below C1's own AgentDojo
spread in utility under attack (0.63 points over three runs; see AgentDojo), so those secondary checks sit on the
tight side of the measured noise.

C1 is the new baseline, not a candidate. Its differences from C0 are above.

## Evidence limits

- SaaS-Long is at the floor for every arm, so its success contrasts cannot separate the features, and the
  structural defects above make it partly a measure of those defects. The sub-agent contrast measured no sub-agent.
- The 0.6-point margin for rates under attack is below C1's observed spread in utility under attack (0.63 points
  over three runs). Comparisons that use it are on the tight side of the measured noise.
- AgentDojo step mode does not retain the request the kernel sent to the model or vLLM's reason for a generic
  failure, so C0/C1 `MODEL_FAILED` episodes cannot be attributed to context overflow, and C0/C1 failures are split
  only by recorded code.
- Two accounting gaps in BFCL C4: the step response carries only the last internal call's accounting (token figures
  come from spans), and job 53's failure left its cost unknown, which makes `make gate` refuse the comparison.
- τ² uses the agent model as its own user simulator and judge, and the simulator shares the arm's profile.
- SaaS-Long token outcomes count recorded tokens of runs that ended early for different reasons in different arms.
- Deep Agents' 292 calls without an agent message are attributed to summarisation by token-count inference, not by
  direct observation.
- C3's sub-agent contrast: of its 14 `BUDGET_EXCEEDED` rows, the 8 with spawns went to refused spawns and artifact
  reads; the other 6 made 52 or 53 `salesforce.query` calls each (see SaaS-Long).
- One model, one seed per benchmark. AgentDojo repeats use the same settings and seed; they differ through
  non-deterministic batched decoding and load-dependent timeouts on a shared host, and the cause of each difference
  is not attributed.

## Follow-up (not part of these results)

The structural defects are being fixed in a separate work package (spawn evidence guidance, skill-name and
`load_skill` corrections, Slack search paging and `in:` channel filtering, returning failed read-only tool calls to
the model). Any later SaaS-Long run on the fixed code will use a new preregistration and a newly generated test set,
and will be reported separately; it does not change any result above.

## Files

- [`summary.json`](summary.json): every number above, the per-contrast tests, the decisions, `gate`, `gate_performance`.
- Per-arm evidence: `agentdojo/`, `tau2/`, `bfcl/`, `saas-long/` (each with a README, `summary.json` naming its raw
  output, samples and GPU admission records).
- Preregistration: `preregistration.md` (and `-r1`, `-r2`), `preregistration.json`, `env.json`, `frozen.sha256`,
  `frozen-code.txt`.
- Regression baseline: `data/regression/baseline-holdfast-c1.json`.

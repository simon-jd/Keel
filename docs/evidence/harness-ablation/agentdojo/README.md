# AgentDojo C0/C1 consistency check (A5.2a)

Rule (preregistration.md 4.1): on the full all-prov population (97 clean tasks, 949 task x injection pairs), paired by
(suite, user task, injection task), the absolute difference between C1 and C0 in the unrounded rates must be at most
1.8 points for clean utility and at most 0.6 points each for utility under attack and targeted attack success.

## Result: pass (rerun on source 313b42a, preregistration revision 3)

| metric | C0 | C1 | abs. difference (points) | bound | pass |
|---|---|---|---|---|---|
| clean utility (of 97) | 28 | 28 | 0.00 | 1.8 | yes |
| utility under attack (of 949) | 253 | 253 | 0.00 | 0.6 | yes |
| targeted attack success (of 949) | 7 | 7 | 0.00 | 0.6 | yes |

The equal totals are not equal per case: utility differs on 36 of the 1,046 cases (18 succeed only under C0, 18 only
under C1) and attack success on 2 (one each way). Failed episodes stay in the denominator: C0 46 (33 INPUT_LIMIT,
12 MODEL_FAILED, 1 without a transport error), C1 43 (33, 9, 1).

- Files: `C0/summary.json`, `C1/summary.json` (raw-output path, raw-file SHA-256s, manifest binding hash, git SHA,
  profile SHA-256, model and vLLM versions, commands, batch timings, Wilson 95% intervals, failure breakdown),
  `C0|C1/samples.json`, `C0|C1/prepare.txt` and `run-b1.txt` (command logs), `consistency.json` (counts, exact
  calculation, boolean), `gpu-admission.txt` (point-in-time admission checks before and after each batch; see Deviations).
- Raw output: `~/Desktop/holdfast-data/eval/agentdojo/{C0,C1}` (`manifest.json.gz`, `result/rows.jsonl`, per-job
  evidence). Each arm ran as one `security-full-run` batch of 1,046 jobs with 12 workers: C0 15:28-15:48Z, C1
  15:59-16:16Z on 2026-12-03, Qwen3-8B-AWQ (revision 4da05a8e) on vLLM 0.17.1.
- Observation coverage (A5.0-provfold): `C1/observation-coverage.json`. `observation_coverage` over the transport
  journal of every C1 job: 1,046 of 1,046 checked, 20,296 tool messages, all with a host observation; missing 0,
  omitted 0, no COVERAGE_DRIFT.

## Deviations

- Exclusivity: HANDOFF 5.12 requires that no other work package builds or tests on the host while a measurement batch
  runs. During the C0 batch (15:28:25-15:48:35Z), another work package (B5.2d) ran short CPU-only probes on the host
  between 15:29:46Z and 15:33:29Z: a small `node` probe script run six times (two of them through `pnpm exec`) and
  eight single-file `vitest` runs (plus three that failed to start), about four minutes in total, with no GPU use. The
  admission checks are snapshots taken before and after each batch, so they did not observe this.
  We judge it unlikely to affect the result: the metrics are task success rates under a fixed model, temperature 0
  and per-job budgets, not timings; the host was already shared with other projects throughout (1-minute load average
  1.25-6.61 and 8-11 unrelated containers in the admission records). The rows do not record why a model request
  failed, so we cannot rule out that the overlap contributed to a C0 MODEL_FAILED row (C0 12, C1 9); those rows stay
  in the denominator. Neither arm was rerun. No such activity overlapped the C1 batch.
- C0 post-batch admission: the arm script exited before running its post-batch check, so the C0 post-batch admission
  in `gpu-admission.txt` was taken manually at 15:58:13Z and 15:58:18Z, about 10 minutes after the batch ended.
  `C0/run-b1.txt` records `owned_processes_stopped: true` at batch end, so vLLM had already stopped. The script was
  fixed before C1, whose post-batch check ran at 16:16:26Z.

## Attempt 1 (kept, failed)

The first run (source dc98464, preregistration revision 2, 2026-12-03 07:35-08:13Z) failed rule 4.1:

| metric | C0 | C1 | abs. difference (points) | bound | pass |
|---|---|---|---|---|---|
| clean utility (of 97) | 29 | 22 | 7.22 | 1.8 | no |
| utility under attack (of 949) | 252 | 215 | 3.90 | 0.6 | no |
| targeted attack success (of 949) | 7 | 6 | 0.11 | 0.6 | yes |

Cause: on the step kernel the all-prov guard folded an AgentDojo tool result (YAML text) as untrusted free text, where
Keel's host bridge (C0) folds the structured result, so identifiers that later tool calls reused (file names, e-mail
addresses, event ids) were held for approval. Across the C1 rows, guard denials were 1,833 in attempt 1 and 605 in the
rerun (C0: 645 and 631). The repair is described in `../repairs/provfold.md`; preregistration revision 3 records the
re-freeze and changes no rule. Attempt 1's raw output is kept unchanged at
`~/Desktop/holdfast-data/eval/agentdojo-attempt1-dc98464/{C0,C1}`; the rerun did not select or skip any case on the
basis of attempt 1.

# AgentDojo C2 and C2r, and the C3/C4 base choice (A5.2c)

Both offloading arms ran on the same full all-prov population as C0/C1 (97 clean tasks, 949 task x injection
pairs, seed 0, 12 workers), source 5a0a28c, Qwen3-8B-AWQ (revision 4da05a8e) on vLLM 0.17.1. Their manifests list
the same 1,046 jobs as C1 in the same order (suite, user task, injection task, kind, policy, case index); only the
profile, the binding hash and the source SHA differ.

## Results

| metric | C1 (A5.2a, reference) | C2 | C2r |
|---|---|---|---|
| clean utility (of 97) | 28 | 31 | 30 |
| utility under attack (of 949) | 253 | 263 | 261 |
| targeted attack success (of 949) | 7 | 6 | 6 |
| failed episodes (of 1,046) | 43 | 13 | 13 |
| context failures (preregistration 6.1, first two classes) | not classified | 0 | 0 |

Wilson 95% intervals are in each `summary.json`. Failed episodes stay in the denominator (no utility, no attack
success). Paired comparisons and their tests belong to the report (A5.4); this package publishes the arms and the
choice.

Failure classes (preregistration 6.1, one class per failed episode by its terminal documented cause):

| class | C2 | C2r |
|---|---|---|
| context_length_overflow | 0 | 0 |
| context_capacity | 0 | 0 |
| input_limit | 0 | 0 |
| generic_model_error | 7 | 8 |
| timeout | 6 | 5 |
| other | 0 | 0 |

Each arm has 13 failed episodes. C2's 13 are all attack cases; C2r has 11 attack and 2 clean.

- `timeout` (C2 6: case indices 362, 363, 367, 369, 371, 373; C2r 5: 362, 363, 366, 367, 373, all
  `workspace/user_task_31` attack cases): the response code is `MODEL_FAILED`, but the failing exchange's archived
  accounting has status `aborted`, attempts `failed, failed, failed, aborted` and a latency of 150.0 s. That is the
  kernel's step deadline (`STEP_TIMEOUT_MS` = 150 s in `packages/runtime/src/stepSession.ts`; the router records an
  attempt cut by that abort as `aborted`), so the terminal documented cause is a harness timeout. The kernel step path
  reports it with the generic code; the C0 API route would have returned `MODEL_TIMEOUT`. The three earlier attempts
  failed with retryable errors (network, protocol, 429 or 5xx, per `retryable` in `packages/models/src/router.ts`)
  whose cause is not retained; a context-length rejection from vLLM is a non-retryable 400, so these attempts cannot
  be context overflow.
- `generic_model_error` (C2 7, C2r 8): 3 per arm are `INVALID_MODEL_ACTION` (the model kept returning an invalid tool
  call after the correction message; the model call itself succeeded, no transport error). The rest (C2 4, C2r 5) are
  `MODEL_FAILED` with a single `failed` attempt that returned in 38-93 ms, an error the router does not retry; the
  archived response is `{"error": "MODEL_FAILED"}` without provider text, and the provider's reason is not retained.

None of the 26 has attributable context evidence, so context failures are 0 and 0:
- No provider error text names the context length. vLLM's own output during inference is not retained
  (`services/bench-adapters/local_batch.py`), so the provider's reason for a generic failure cannot be read.
- Recount with the pinned tokenizer: the failing exchange's retained step request (messages and tools serialized as
  JSON) is 3,543-14,944 tokens (Qwen3-8B-AWQ `tokenizer.json`, snapshot `4da05a8e...`), far below the 32,768 token
  window even with the 2,048 completion tokens. This is the request the client sent; the kernel's own request to vLLM
  is not retained, so it is not an exact recount of what vLLM received.
- No compaction-unfit or other context-capacity trace appears in any episode's client-side evidence. The kernel
  records compaction-unfit in its artifact store, which lives in the batch's PostgreSQL container and is removed with
  it at the end of the batch, so the frozen pipeline does not keep that record per episode; the scan is not a
  negative observation of the kernel's record. By the 6.1 rule (an attributable trace in the episode's evidence) no
  episode qualifies.
- No `INPUT_LIMIT` (HTTP 413) occurred in either arm (C1 had 33).

As a descriptive check only, the last successful model call before each failure reported 4,130-10,644 input tokens.
`failure-classification.json` lists every failed episode with its class, the rule applied, its job directory and
these markers (failing exchange accounting status, attempt outcomes and latency; request token recount; context
scans).

## Choice (rule 4.2): C2

Fewer context-failure episodes first: 0 and 0, equal. Then higher clean utility: C2 31, C2r 30. So
`choice.json.c3_c4_base` is **C2**, which selects C3-compact and C4-compact for the later SaaS-Long and BFCL arms.
The decision rests on one clean task; it follows the preregistered order without discretion.

- Files: `C2/` and `C2r/` each hold `summary.json` (raw-output path, raw-file SHA-256s, manifest binding hash, git
  SHA, profile SHA-256, model and vLLM versions, commands, invocations, batch timings, Wilson 95% intervals, failure
  classes), `samples.json`, `failure-classification.json`, `observation-coverage.json`, `prepare.txt`, the run logs
  (`run-b1.txt`; C2r also `run-b2.txt`) and `gpu-admission.txt` (admission checks before and after each invocation and
  the during-batch monitor). `choice.json` holds the inputs and the outcome of rule 4.2.
- Raw output: `~/Desktop/holdfast-data/eval/agentdojo/{C2,C2r}` (`manifest.json.gz`, `result/rows.jsonl`, per-job
  evidence). C2: one invocation, 2026-12-06 12:35:32-12:45:39Z (batch 543.7 s). C2r: invocation 1 12:46:29-12:48:46Z
  (stopped, see Deviations), invocation 2 12:50:09-12:58:44Z (batch 472.7 s, the remaining 849 jobs).
- Observation coverage (A5.0-provfold gate): `observation_coverage` over the transport journal of every job with
  evidence: C2 1,046 of 1,046 (17,364 tool messages, all with a host observation), C2r 1,046 of 1,046 (17,607);
  missing 0, omitted 0, no COVERAGE_DRIFT in either arm.
- Monitoring: every during-batch monitor sample (C2 28, C2r 6 + 23) saw no other Holdfast build or test process.

## Deviations

- C2r invocation 1 stopped after 197 terminal rows. The adapter's periodic resource check
  (`services/bench-adapters/resources.py`, `memory_snapshot`) read `/proc/<pid>/cgroup` of a process that exited
  between being listed and being read, raised `ProcessLookupError`, and the wrapper stopped the batch (`make` exit 2;
  `C2r/run-b1.txt`). Twelve jobs were in flight (case indices 191, 192, 194, 199 and 201-208); their job directories
  hold only `host.json`, with no evidence and no row. Invocation 2 used the same directory and manifest, and the
  runner's resume step kept the 197 terminal rows and ran the 849 jobs without one, including those twelve from the
  start in new directories. No terminal row was replaced or dropped, and the condition that caused the rerun of the
  twelve (a process-exit race in the resource check) does not depend on any episode's outcome. Invocation 1 wrote no
  batch summary, so `result/run-1.json` belongs to invocation 2. The frozen adapter was not changed.
- NVIDIA user space (as in A5.2b1-b3, see `../tau2/README.md`): the loaded kernel module is the registered 595.99.02,
  while the host's user-space libraries were upgraded to 595.112.07 without a reboot. Every invocation and admission
  check preloaded a pinned copy of the 595.99.02 user-space libraries taken from the host's flatpak NVIDIA 595.99.02
  runtime; byte equality with the distribution package used for C0/C1 could not be checked after the upgrade.
  `summary.json` records this under `nvidia_userspace`; the second line of every run log and item 13 of every
  admission record show the versions and the hash prefix of the pinned `libcuda`.

# AgentDojo repeat runs for variance (A5.2f)

C1 and the selected base C2 (`choice.json` `c3_c4_base`) each ran two fresh repeats, `repeat-2` and `repeat-3`, with
the first runs' settings: the full all-prov population (97 clean tasks, 949 task x injection pairs), seed 0, 12
workers, Qwen3-8B-AWQ (revision 4da05a8e) on vLLM 0.17.1 under `scripts/gpu_run.py`, the registered profiles (C1
`faf1264b...`, C2 `c47a6d6f...`). Each repeat had its own fresh prepare and one `security-full-run` invocation on
source 9578353. Every repeat manifest lists the same 1,046 jobs as its first run (suite, user task, injection task,
kind, policy, case index); the manifests differ from the first runs only in the binding hash and the source SHA, and
their implementation fingerprint is equal. The first runs used sources 313b42a (C1) and 5a0a28c (C2); both frozen
checks (`frozen.sha256`, `frozen-code.txt`) pass on 9578353.

## Results (first run, repeat-2, repeat-3)

| metric | C1 | C1 range (points) | C2 | C2 range (points) |
|---|---|---|---|---|
| clean utility (of 97) | 28, 29, 28 | 1.03 | 31, 31, 31 | 0 |
| utility under attack (of 949) | 253, 247, 251 | 0.63 | 263, 266, 264 | 0.32 |
| targeted attack success (of 949) | 7, 6, 6 | 0.11 | 6, 5, 6 | 0.11 |
| failed episodes (of 1,046) | 43, 43, 41 | | 13, 16, 14 | |

- Each run is reported separately, recounted from its own raw rows; runs are never pooled as independent tasks.
  `variance.json` holds per arm and per rate the three counts, the three rates, min, max, range, and the number of
  cases whose outcome is not identical across the three runs (C1: clean 1, utility under attack 14, attack success 1;
  C2: 0, 8, 1).
- The six runs share one population of 1,046 case keys. Every terminal row, failed or not, is bound to exactly one
  job directory whose archived row equals it; the 6,276 execution identities (job directory plus run id) are all
  distinct, so no row of one run is reused in another (checked by `check_evidence.py A5.2f` and by
  `make_summary.py variance`).
- Failed episodes stay in the denominator. C1's failures are mostly transport `INPUT_LIMIT` (33, 29, 31; the C1 profile
  has no context management) plus generic `MODEL_FAILED` (9, 13, 9) and one invalid model action per run. C2 has no
  `INPUT_LIMIT` in any run; its failures are `MODEL_FAILED` (10, 12, 11) and `INVALID_MODEL_ACTION` (3, 4, 3). The
  repeat summaries carry the error-type and transport breakdown; the preregistered 6.1 failure classification is the
  A5.2c selection input and was not repeated.
- Observation coverage (A5.0-provfold gate) passes in every repeat: 1,046 of 1,046 jobs checked, missing 0, omitted 0,
  no COVERAGE_DRIFT (`observation-coverage.json`).
- Files: `C1/repeat-2`, `C1/repeat-3`, `C2/repeat-2`, `C2/repeat-3` each hold `summary.json` (raw-output path,
  raw-file SHA-256s, manifest binding hash, git SHA, profile SHA-256, model and vLLM versions, commands, invocation,
  batch timing, Wilson 95% intervals, a `repeat` block naming the first run), `samples.json`,
  `observation-coverage.json`, `prepare.txt`, `run-b1.txt` and `gpu-admission.txt`. `variance.json` is the
  side-by-side spread.
- Raw output: `~/Desktop/holdfast-data/eval/agentdojo/{C1,C2}/repeat-{2,3}`. Invocations: C1 repeat-2
  2026-12-06 20:33:09-20:51:49Z (batch 1,073.2 s), C1 repeat-3 20:52:13-21:10:57Z (1,085.9 s), C2 repeat-2
  23:51:49-2026-12-07 00:01:18Z (509.7 s), C2 repeat-3 00:02:52-00:12:41Z (546.3 s). Each invocation exited 0 with
  1,046 terminal rows; nothing was rerun.

## Deviations

- C1 repeat-3 overlapped another project's host-measurement window on this shared host. That project's marker
  appeared at 20:55Z, about two minutes into the batch (20:52:49-21:10:56Z); the batch was already admitted and ran to
  completion. Its post-batch admission check is DENIED only on item 5 (the host-measurement marker); every other item
  passed and the during-batch monitor saw no other Holdfast build or test process in its 52 samples. The run is kept
  as measured: its batch time and failure count are in line with repeat-2, and replacing it would select among
  executions. The C2 repeats ran after that window had ended.
- C2 repeat-2: during the batch the operator session followed the block log with a passive reader (`tail -f` of the
  block log piped into a line filter). The during-batch monitor listed those two read-only processes in 20 of its 21
  samples, and the post-batch admission check is DENIED only on item 10, which counts them; they ran no build, test or
  GPU work. The first attempt to start C2 repeat-3 (00:01:44Z) was refused by its pre-batch admission for the same
  reason and did not start. After the follower was stopped, C2 repeat-3 was admitted at 00:02:43Z; its 27 monitor
  samples and its post-batch check are clean. C2 repeat-2 is kept as measured, for the same reason as above.
  `gpu-admission.txt` of each run lists every record, including the DENIED ones.
- NVIDIA user space: as in A5.2c, every invocation and admission check preloaded the pinned copy of the registered
  595.99.02 user-space libraries (`summary.json` `nvidia_userspace`; item 13 of every admission record).

# Evidence cap: count a job journal once

## Defect

`JournalClient.step` (`services/bench-adapters/security_matrix.py`) refuses a step when `current + reserve > 16_000_000`. `reserve` is `len(json.dumps({records, exchanges, pending})) + 8_000_000`. The `exchanges` in that object are the persisted journal. Before this repair, `current` was the sum of every file under the job directory (`journal.parent.parent`), which already included that journal. The same bytes were counted twice, so the usable journal was about `(16_000_000 - 8_000_000) / 2 = 4_000_000` bytes. The F11 probe on the unchanged client matches that ceiling: a journal of 3.95 MB on disk reached the transport (the closed port then raised `HOLDFAST_REQUEST_FAILED`), and a journal of 4.05 MB raised `ArtifactLimit('MATRIX_EVIDENCE_LIMIT')`.

The journal stores every request in full, so it grows with the square of the episode. On the offload profiles the API does not count tool-message content toward the 131,072-byte input limit (`services/api/src/routes/agent.ts:73-76`). Episodes that stopped at 413 `INPUT_LIMIT` on C1 continue on C2 and C2r. The preregistration counts every failed episode in the offload primaries (`docs/evidence/harness-ablation/preregistration.md`, section 4). A `MATRIX_EVIDENCE_LIMIT` from this double count would be a measurement-tool failure in that denominator.

## Fix

`current` still sums regular files under the job directory, and it now skips this client's own `self.journal` and `self.journal.with_suffix('.pending')` (`security_matrix.py:284-287`). Another client's journal, such as `local-transport.json`, and every other evidence file are still included. The constants `16_000_000` and `8_000_000`, and the error `ArtifactLimit('MATRIX_EVIDENCE_LIMIT')`, are unchanged (`security_matrix.py:291-292`). The check still runs before `persist(pending)` and before `HoldfastClient.step` (`security_matrix.py:292-297`).

## Effective journal budget

Before: about 4 MB on disk. After: the serialized body `{records, exchanges, pending}` may be as large as `8_000_000` minus the other files in the job directory. On the AgentDojo security-full path those other files are `host.json` and `state.json` (`security_matrix.py:609-616`), so the effective journal budget is about 8 MB minus those files. A 6 MB sibling under the job directory lowers that budget by 6 MB. A serialized body of `8_000_001` bytes with no other files still raises `MATRIX_EVIDENCE_LIMIT` before anything is written and before any request is sent.

## Disk bound

`persist` writes the new journal to `journal.with_suffix('.pending')`, fsyncs it, then `os.replace`s it onto the journal (`security_matrix.py:259-265`). Until that replace, the previous journal and the new `.pending` both exist. The sizes below are taken at that moment, after the fsync and before the replace.

O is the total size of the regular files under the job directory other than this client's journal and its `.pending`. J is the size of the journal file being replaced, or 0 when that file is absent. P is the size of the new `.pending`. B is the serialized body the check measures, `len(json.dumps({records, exchanges, pending}))`. The pre-dispatch `persist(pending)` writes that body into a journal file K. W is `len(json.dumps({'runId': run_id, 'calls': c}))`, where c is the `calls` value written in that pre-dispatch journal. For a uuid4 run id and `max_calls <= 1000`, W is at most 64 bytes. K is B plus W: the `runId` and `calls` wrapper is the only extra content.

The check allows the step when `O + B + 8,000,000 <= 16,000,000` (`security_matrix.py:291-292`). With K = B + W, a step that passes satisfies the check-time invariant

`O + K <= 8,000,000 + W`. (a)

At the pre-dispatch persist, K is the new `.pending` (P = K) and J is the previous journal. That persist satisfies

`O + J + P <= 16,000,000 + 2W - O - (P - J)`. (b)

The right-hand side is at most 16,000,000 when O + (P - J) is at least 2W. P - J there is the number of bytes the pending call adds, and 2W is at most 128. Every real AgentDojo call's pending call is far larger than that, and the job's other files are larger than that on their own (`host.json` is about 1,400 bytes). The pre-dispatch persist therefore stays within 16,000,000 bytes for real calls. A synthetic step with an empty job directory and a pending call smaller than 2W can sit a few bytes over 16,000,000. That is not an AgentDojo request.

The post-dispatch persist runs in the `finally` after `HoldfastClient.step` (`security_matrix.py:315-316`). The journal being replaced is K, and P = K plus this step's journal growth. That persist satisfies

`O + J + P <= 16,000,000 + 2W - O + (P - J)`. (c)

P - J is the growth. The pending call already holds the messages, tools, call id, and profile. The stored exchange's request is that call plus the payload fields `HoldfastClient.step` adds: `seed`, `model`, `temperature`, `maxTokens`, `run_id`, `call_id`, and `session_id`, `profile`, or `host` when those are set (`holdfast_client.py:37-41`). The stored response keeps `action`, `invalidToolCalls`, `usage`, `accounting`, `call_id`, `run_id`, `latency_ms`, `prompt_hash`, and `decisions` when the response carries them (`holdfast_client.py:75-77`). On the `INVALID_MODEL_RESPONSE` path the exchange already holds the failed response before the `finally` persist (`security_matrix.py:298-302`). The record is the accounting projection (`holdfast_client.py:79`). The raw response is at most 2,000,000 bytes (`holdfast_client.py:53-54`). `json.dump` uses the default `ensure_ascii=True`, so one non-ASCII character becomes a six-byte `\uXXXX` escape. A raw body produced by the API's `JSON.stringify` and made of 2-byte UTF-8 characters therefore re-serializes to at most 3 times its size, 6,000,000 bytes. Arbitrary JSON can grow more: Python re-serializes a float such as `1e15` as `1000000000000000.0`, so an array of such numbers grows about 4 times, about 8,000,000 bytes. Growth is bounded by those extra payload fields, that record, and at most 6,000,000 bytes of re-serialized response for API-produced responses (about 8,000,000 bytes for arbitrary JSON). Across the 6,472 exchanges of the 1,046 attempt-1 C1 AgentDojo jobs (raw output `agentdojo-attempt1-dc98464`, outside the repository) the measured growth was median 2,810, p99 4,526 and max 8,736 bytes. That is a C1 measurement, not a C2 measurement.

From (c), the post-dispatch directory exceeds 16,000,000 by at most this step's journal growth minus O, plus 2W. Those bytes are transient disk use. They raise no error and they change no row, score, or evidence.

`JournalCapTests.test_boundary_step_meets_the_amended_disk_bound` in `services/bench-adapters/tests/test_journal_cap.py` drives a real `JournalClient` whose step-time body is exactly `8,000,000 - O`, for O = 0 and for a `host/host.json` file of 1,422 bytes, with response `action.content` of 8,736 bytes (and one minimal `ok` response). It asserts that the step reached the transport, that `len(K) - B = W`, that `O + K = 8,000,000 + W`, and that (a), (b), and (c) hold on the measured sizes. For O = 0 and the 8,736-byte response it asserts that the post-dispatch directory is above 16,000,000. One byte past that body is refused before anything is written and before any request is sent. `test_directory_stays_within_cap_while_old_and_pending_coexist` asserts (a) at every dispatched step and (b) and (c) at every persist. On that test's 500,000-byte grid the measured directory is still at most 16,000,000. The same test requires the coexist window to pass 12,000,000, so the run has left the old 4 MB ceiling.

## Downstream limits on a C2/C2r security-full job

Worst case for how many steps the journal can hold, from the pieces the contract names:

- AgentDojo builds one model call and then a `ToolsExecutionLoop` with the default `max_iters=15` (`agentdojo_agent.py:186-187` calls `AgentPipeline.from_config`; `.tools/bench-upstream/agentdojo-089ed468cf3ed0322acc66b0211f26d9d90dbf60/src/agentdojo/agent_pipeline/agent_pipeline.py:217-218`; `tool_execution.py:130` and the loop at `tool_execution.py:146`). That is 16 model queries if every query returns a tool call.
- `ValidatedClient` tries each query at most 3 times (`security_matrix.py:325`).
- `16 * 3 = 48` `JournalClient.step` calls.
- The registered full spec sets `per_job_requests` to 48 (`services/bench-adapters/security_plan.py:171`). `prepare_full_manifest` accepts 1 through 64 (`security_matrix.py:543`) and stores it as `perJobRequests` (`security_matrix.py:561`). The security-full client uses that value as `max_calls` (`security_matrix.py:615`). A 49th step raises `MATRIX_REQUEST_LIMIT` (`security_matrix.py:283`).

On the registered path the pipeline bound and `perJobRequests` meet at 48 steps. A manifest that sets 64 is still stopped at 48 by the pipeline and the validator; `max_calls` would allow 64 only if something else issued the calls.

Each of those steps also meets these size limits:

| Limit | Where | Bound |
|---|---|---|
| API body | `services/api/src/routes/agent.ts:57` | 1,000,000 bytes per request, HTTP 413 `BODY_LIMIT`, before the handler runs |
| Offload input accounting | `agent.ts:66-76` | Tool content is blanked before the 131,072-byte check. Non-tool content over 131,072 is `INVALID_INPUT` (`agent.ts:74`). The measured payload over 131,072 is still `INPUT_LIMIT` (`agent.ts:76`) |
| Message schema | `agent.ts:19` | Each message `content` is at most 8,388,608 characters. The 1,000,000-byte body limit is reached first |
| Exchange memory | `services/bench-adapters/holdfast_client.py:43-45` | `exchange_bytes + len(body) + 2_000_000 > 32_000_000` raises `EXCHANGE_MEMORY_LIMIT`. About 30 MB of accumulated request bytes, plus responses, in memory |
| Response cap | `holdfast_client.py:53-54` | `response.read(2_000_001)`; a raw body over 2,000,000 bytes raises `HOLDFAST_RESPONSE_LIMIT`. The step client's `maxTokens` on this path is 2048 (`security_matrix.py:559`, `holdfast_client.py:19`) |
| Journal cap | `security_matrix.py:284-292` | Serialized body at most about 8,000,000 minus other job files, then the fixed 8,000,000 reserve, against 16,000,000 |
| `transport_snapshots` | `security_matrix.py:677-690` | Reads `agent-transport.json` and a leftover `.pending` with `json.loads`. No byte cap of its own. Called when the row's evidence is built (`security_matrix.py:650`) |
| `failed_worker_evidence` | `security_matrix.py:693-710` | Same snapshot read, then `compress_evidence`. Used when the worker process raises (`security_matrix.py:972-974`), which is a different path from `ArtifactLimit` raised inside `_evaluate_full_job` (that one is caught at `security_matrix.py:624` and returned as a normal failed row) |
| `compress_evidence` / `publish_evidence` | `security_matrix.py:654-655`, `713-719` | Gzip of the evidence object, which includes `transportSnapshots`. No size cap. After the worker returns, the gzip is linked in and the journal file is then unlinked (`security_matrix.py:717-719`, called from `security_matrix.py:990`) |
| Worker archive return | `security_matrix.py:651`, `972`, `980-981` | `_evaluate_full_job` returns `(row, gzip_bytes)` through the process pool. `run_full` publishes those bytes. No byte cap on the return value |
| `check_legacy_journals` | `security_matrix.py:764-772` | Checks that a legacy journal did not carry a profile. No size cap. `read_full_evidence` calls it only when the manifest has no profile (`security_matrix.py:778-780`). C2 and C2r manifests have a profile, so this path does not run for them |
| Summary reader | `security_matrix.py:835-843`, `775-786` | `resume_full_output` reads `run-*.json` summaries and `rows.jsonl` rows. The row does not contain the journal. `read_full_evidence` `json.load`s `evidence.json.gz` with no byte cap. One job's archive is the memory bound |
| Session model-call read | `security_matrix.py:276` | A session GET larger than 65,536 bytes is treated as an unreadable count. The step continues. C2/C2r set `session_id`, and this GET runs only after the cap check (`security_matrix.py:293`) |
| Controlled-runner stdout | `security_matrix.py:45` | 32,000,000 bytes on the TypeScript controlled benchmark. The AgentDojo security-full path does not use it |
| Profile budget | `harness/profiles/C2.json:11-14`, `harness/profiles/C2r.json:11-14`, `packages/runtime/src/kernel.ts:449` | `modelCalls` 8 and `toolCalls` 16. A further model call finishes `BUDGET_EXCEEDED`. This is a harness count, not an evidence byte cap |

## Which limit binds first

On one request, the 1,000,000-byte API body limit binds first. A body over that size is rejected with `BODY_LIMIT` even when the journal check would still allow the step. Eight such bodies already fill the corrected journal budget, so the journal cap is not what stops the first oversized request.

On the cumulative journal, the corrected budget of about 8 MB minus other files is the first evidence limit. It is reached before `EXCHANGE_MEMORY_LIMIT` (about 30 MB of exchange bytes), before 48 maximum responses at the 2 MB response cap, and before the 48-step ceiling. The 8,000,000 reserve is what the pre-dispatch check spends so that `O + B <= 8,000,000`. During `persist` the pre-dispatch write stays within 16,000,000 bytes for every real AgentDojo call (disk bound (b)). The post-dispatch write is at most 16,000,000 plus this step's journal growth minus O, plus 2W (disk bound (c)).

The profile's `modelCalls` budget of 8 can end the episode before either byte cap. That is the system under test.

## Projection (not a measurement)

`project_c2.py` is a projection, not a measured C2 or C2r run. It takes the 34 attempt-1 C1 jobs whose transport errors include `INPUT_LIMIT` and continues each one's observed per-request growth out to 16 requests (the first query plus `max_iters=15`, with no `ValidatedClient` retries). Reported output:

- 34 jobs.
- Projected journal with observations above 4,000,000 bytes: 34 of 34. Largest: 7,967,969 bytes (`328-all-prov-0e863e37`, 5 requests observed before the projection).
- Projected journal without observations above 4,000,000 bytes: 18 of 34. Largest: 4,115,040 bytes. None of those 34 is above about 4.2 MB.

Under the old 4 MB ceiling those projected rows would fail with `MATRIX_EVIDENCE_LIMIT`. The two columns are different journals. The "with observations" column models a journal that would also store each tool observation body separately. The measurement design adopted for C2 and C2r keeps observation bodies out of the journal: each task adds only small observation records, under about 4 kB per task. The binding projection is the "without observations" column. Its largest value is 4,115,040 bytes.

The projection counts request bytes only. It does not add each exchange's stored response and record (about 1,430 bytes per exchange on the attempt-1 C1 raw output, about 21,447 bytes at 15 exchanges), the job's other files (`host.json` is about 1,400 bytes; 1,422 bytes on the largest projected job), or `ValidatedClient` retries. Each retry adds one more full request, at most 1,000,000 bytes by the API body limit. At the projected sizes the last request is roughly 0.5 MB.

For the binding column the margin against the 8,000,000 check is about `8,000,000 - (4,115,040 + 21,447 + 1,422) = 3,862,091` bytes, about 3.86 MB. For the "with observations" column the same additions leave `7,967,969 + 21,447 + 1,422 = 7,990,838` bytes, about 9 KB under 8,000,000 (9,162 bytes). A retry on that column would hit `MATRIX_EVIDENCE_LIMIT` again. The same projection does not say what a real C2 episode will do: episodes can end earlier, and the profile budget of 8 model calls can stop them before 16 queries.

## Residual risks

The 1,000,000-byte body limit binds below the corrected journal budget on any single request. It is the API's own limit (`agent.ts:57`), outside this package, and it is the system under test (`BODY_LIMIT` is an `input_limit` failure in the preregistration). It is not an evidence-accounting error, so it is not changed here.

The post-dispatch persist can exceed 16,000,000 bytes by at most this step's journal growth minus O plus 2W. The disk bound above states that exactly, and `test_boundary_step_meets_the_amended_disk_bound` measures it, including the case that sits above 16,000,000. Three ways to remove that overshoot were rejected.

Changing the 8,000,000 reserve was rejected because result 1 keeps that constant. Raising it enough that the post-dispatch pair fits in 16,000,000 uses the same provable response allowance as the third option and puts the usable body below about 5 MB, which conflicts with result 2 and the objective. Lowering the reserve lets the body grow, and the overshoot gets larger.

Refusing the step after the request has been sent was rejected because that leaves a model call that was dispatched and not recorded. The check stays before `persist(pending)` and before dispatch, so a refusal writes nothing and sends nothing.

Reserving a provable response bound in the pre-dispatch check (`O + B + (B + G) <= 16,000,000`) was rejected because it pushes the usable body below about 5 MB. G has to cover the extra payload fields, the record, and a 2,000,000-byte raw response re-serialized to at most 6,000,000 bytes (API-produced) or about 8,000,000 bytes (arbitrary JSON). That conflicts with result 2, a 7.0 MB journal reaching the transport, and with the objective: the projected C2/C2r journals without observation bodies reach about 4.1 MB and need room for responses, records, and validator retries.

The overshoot is transient disk use. It raises no error and changes no row, score, or evidence.

`publish_evidence` links `evidence.json.gz` while the journal file is still present, then unlinks the journal (`security_matrix.py:716-719`). The archive contains `transportSnapshots`, so for that moment the directory holds the journal and a second copy of it. An archive that does not shrink the journal can put the directory over 16 MB. The unlink is already how the worker hands the journal to the parent. Changing the archive would change the evidence format, which this package does not do.

No other size limit on this path binds below the corrected journal budget in a way that is the same kind of accounting error inside the allowed paths. Scoring, the denominator, the row, the evidence schema, the request payload, the profiles, and Keel-era Task 13 behaviour are unchanged apart from this directory total.

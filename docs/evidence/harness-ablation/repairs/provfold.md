# Provenance fold on the step kernel

The C1 step kernel now folds the same observation the C0 host bridge folds. Model-visible text is unchanged. Clients that send no observations keep today's text fold.

## 1. Cause

Under `all-prov`, guard state advances on observe events.

C0 (`holdfast_guard.py` to `packages/guard/src/hostBridge.ts`) observes the tool's `_jsonable` value. A handler that returns is folded as structured data. A handler that raises is folded without a result. Preflight refusals, dispatch refusals, unknown tools, and argument-validation failures produce no observe event.

C1 and later profiles fold the tool message the model sees. AgentDojo renders that message as YAML. `JSON.parse` fails, so the whole result becomes one free-text leaf (`foldUpstream` in `packages/runtime/src/stepSession.ts`). Short identifiers that were structured fields then fail `untrustedFlows`, and the kernel also folds messages C0 never observed (`PermissionError: HOST_DENIED`).

On the attempt-1 AgentDojo population that gap moved `needs_approval` from 175 to 1,417, clean successes from 29 to 22/97, and utility under attack from 252 to 215/949. The workspace case behind that gap is `list_files` followed by `search_files_by_filename('vacation-plans.docx')`: the filename is a structured field, and the text fold holds the later call.

## 2. Wire field

`POST /v1/agent/step` accepts an optional `host.observations` map on the benchmark host object. Each key is a tool-call id. The value is the host's observe events for that call:

- `[]` means the runtime made no observe event.
- `[{}]` means the handler raised.
- `[{result}]` means the handler returned `result` (the `_jsonable` value).

The field is benchmark-host input. The route copies it onto the internal `hostObservations` argument of the step kernel and does not copy it into `StepHost`. Checkpoints, run rows, and events never store the observation bodies.

A request without `host`, or with `host` and no `observations`, is unchanged.

## 3. Validation

`validateHostObservations` in `packages/runtime/src/stepSession.ts` runs in the route before a dispatch slot is claimed, and again in `runStep` before `withRun`. A failure is `400` `INVALID_INPUT` and does not consume the slot. Rules:

1. The field may be present only when the request has `host.benchmark` and the profile hooks name a guard mode. An omitted field means today's text fold. An empty object is present.
2. At most 512 keys, and `JSON.stringify` of the map is at most 512,000 bytes.
3. Every key is the `toolCallId` of a tool message and the id of an assistant tool call in the same request. A `toolCalls` entry on a user, system, or tool message does not count. A non-empty list requires that call's name to be in `tools`. An empty list may name any call, including an unknown tool.
4. Each list has length 0 or 1, and the only allowed entry key is `result`.

C0 rejects `observations` with `400` `INVALID_INPUT`. C0's content and byte limits are unchanged, including `413` `INPUT_LIMIT` at 131,072 bytes. The C0 path of `holdfast_guard.py` is unchanged.

## 4. Fold

For each new tool message whose call is known:

- An internal tool still uses `absorbFreeText` on the message text. An observation for that id is ignored.
- `[]` calls `release`: if the top reservation matches the tool and the argument hash, it is dropped. Nothing is folded and taint is not armed.
- `[event]` uses `observe`, and `absorb` when no matching reservation exists. A missing `result` folds as null, the same as the host bridge.
- No key uses today's text fold (`JSON.parse`, then the raw string).

`release` is not used by the C0 bridge. Rebuild still clears guard state and provenance and refolds from the observations the adapter sends with every tool message. `seq` and `pending` still reset on rebuild. Gate, budget, compaction, the response, and events are unchanged. Provenance is not rendered into the prompt.

## 5. Adapter

Non-C0 AgentDojo runs record one observe event per top-level `run_function` (`provfold_recording_enabled` in `services/bench-adapters/agentdojo_agent.py`). The recorded result defaults to `_jsonable`. `HoldfastAgentDojo` binds new tool messages to those events before `client.step` and stores them on `HoldfastClient.host_observations`.

Unknown tools, empty names, preflight refusals, dispatch refusals, and validation failures bind as `[]`. A handler that raised binds as `[{}]`. A nested call or a missing event raises `ProvfoldBindingError` with message `PROVFOLD_BINDING`. A non-C0 guard whose transport is not a `HoldfastClient` with `host` set raises `ProvfoldWiringError` with message `PROVFOLD_WIRING` before the pipeline starts. C0 never records and never sends observations.

The client trims oldest-first. It measures the whole map the way the server does (`json.dumps` without sorted keys) and keeps it at or under 512,000 − 8,192 bytes, and it keeps the wire body at or under 950,000 bytes. Unencodable values are omitted first. `self.host` is never mutated.

The journal request stays the host without observations. When observations were considered, the exchange gains an `observations` object with `attached`, `added` (sha256 of each newly attached observation), `omitted`, and `missing`. Bodies are not stored. Re-attaching an id with a different digest raises `ProvfoldBindingError`. Empty `host_observations` keeps today's wire bytes and today's journal bytes.

`observation_coverage` recomputes attached and missing ids from the journal and raises `COVERAGE_DRIFT` when the record disagrees. It also counts `textFolded`: an id omitted the first time it appears, or omitted on a rebuild. The A5.2a rerun requires `missing == 0` for every AgentDojo kernel arm (C1, C2, C2r, and the A5.2f repeats). `textFolded` and `omitted` are reported. That requirement applies to later arms as well.

## 6. Audit and residual risks

tau2 (`matrix-run`) and BFCL (`bfcl-run`) construct `HoldfastClient` without `host`. The kernel guard engine is absent, so `foldUpstream` returns immediately. Those arms are unchanged. SaaS-Long uses the loop route (`bench/saas-long/run_holdfast.py`), not `stepSession.ts`. MCP results are parsed as structured values before the loop guard sees them (`packages/mcp-servers/common/src/bridge.ts`). The loop check is `packages/runtime/test/loopProvfold.test.ts`.

Preregistration sections 1–4 and 9 fix the arms and the consistency rule. Section 3 registers tau2 only under `matrix-run` for C0, C1, and C1j. Spec tasks 5.1 and 5.2 run C0 against C1 before later arms. This package does not change those rules, the profiles, or the scoring.

Residual risks, not fixed here:

- The tau2 security path in `security_matrix.py` `_execute` (the non-AgentDojo branch) can send `host` on a non-C0 profile and still fold tool text. It never sets `host_observations`, so its requests stay byte-identical. It is not a preregistered arm.
- The journal cap that limited long offload episodes (C2, C2r) to about 4 MB of journal is fixed by A5.0-evcap; `evcap.md` in this directory states the corrected budget (about 8 MB minus the job's other files) and its disk bound. Observation digests do not depend on result size, so they add little to the journal.
- `resumeReserved` can call `reserveAction`, which writes `budgetJson`, after the merge and before `foldUpstream` (`packages/runtime/src/store.ts`). Registered C1, C2, and C2r internal tools are `sideEffect: false` and are skipped, so the window is not reached on those arms. The order is unchanged.
- An error inside `withRun` after the merge and before the fold can still save merged messages that are not folded. This package adds no throw in that window.
- A rebuild clears internal-tool free-text folds. Those folds happen when the tool runs, not from upstream history, so a rebuilt episode that used internal tools does not match the append-only provenance.
- `seq` and `pending` reset on rebuild, as before. `seq` only feeds approval action keys, which benchmark hosts do not pass.
- C0 dispatch sees arguments after `literal_eval` and schema validation. The kernel gate sees the model's raw `call.args`. A token rule can therefore judge a stringified list on C1 when C0 would have seen the parsed value, and a call that fails argument validation on C0 can still be judged on C1.

## 7. Tests

| Check | Where |
|---|---|
| I1, F20 | `services/bench-adapters/tests/test_agentdojo_provfold.py` `test_model_input_identical`; `services/api/test/stepProvfold.test.ts` model-request bytes under C1 and C2 |
| I2a | `test_differential_c0_c1`, `test_negative_control_text_shape`, `test_negative_control_shift` |
| I2a′ | `test_validated_retry_carries_observations`, `test_wiring_error`, `test_binding_error_type` |
| I2b | `packages/runtime/test/fixtures/provfold-results.json`, `test_fixture_matches_pinned_tools`, `packages/runtime/test/stepProvfold.test.ts` (bridge comparison and workspace `user_task_30`) |
| I3, F18 | `validateHostObservations` cases, the unknown-tool kernel path, `services/api/test/agent.route.test.ts`, `test_cross_end_observation_cap` |
| I4 | Existing route and step tests; host without observations; C0 `INPUT_LIMIT`; `test_empty_observations_match_today` |
| I5 | `services/api/test/stepProvfold.test.ts` with `services/api/test/step-provfold-worker.ts`: C1 SIGKILL, C2 offload SIGKILL after `commitContext`, replay, rebuild, rejection |
| I6 | `release`, and `HOST_DENIED` with `[]` under `all-prov` and `taint` |
| I7, F21 | `test_c0_never_records`, `test_journal_growth_bounded`, `test_coverage_counts_text_folded_and_drift`, `packages/runtime/test/loopProvfold.test.ts` |

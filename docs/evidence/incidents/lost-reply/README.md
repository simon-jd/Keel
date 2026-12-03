# Lost-reply incident: one command answers "did the refresh run?"

Generated between 2026-12-02T23:22:09.197Z and 2026-12-02T23:23:20.153Z with this command.

    HOLDFAST_WRITE_INCIDENT_EVIDENCE=1 bench/incidents/lost-reply/run.sh --runs 5 --reason 'Persist each attempt and report the observed job and release outcome after review round 3.'

Every number below is read from `summary.json`, `runs/run-<n>.json` and `explain/run-<n>.json` in this directory; `summary.json` carries the provenance: the Holdfast commit checked out when the evidence was generated (`provenance.holdfast.head`; this package's own changes were not committed yet), a digest of every file under workloads/data, the sha256 of the explain and incident files outside it (`producer_files`), LakeBridge's commit and file hashes, node and Python versions, and the command line with path placeholders.

## The incident

An on-call human approves a data refresh. Bridge creates the job, but the reply never reaches Holdfast, and the Holdfast control process dies right then. The next person must find out, with one command, whether the refresh ran and whether anything is left to do.

The procedure below uses a fresh consumer and session for each attempt. The recorded outcome for each run follows it.

1. The data agent (Holdfast kernel, `workloads/data`, scripted model) compares releases and creates a refresh plan. The approval hook asks; the session is WAITING_APPROVAL with `plan_id` and `plan_hash` in its events. The first control process exits at that point.
2. The on-call human approves the plan in Bridge with their own token (`POST /refresh-plans/{id}/approvals`).
3. A control process resumes the session with `approval_id=<id> plan_hash=<hash>`. The harness commits its submit record and calls `execute_refresh` with the harness-owned intent key. The ops MCP server's `POST /refresh-jobs` goes through `hold_proxy.py`: Bridge commits the job and answers 202, and the proxy withholds that reply.
4. The run script confirms the job row in `<namespace>_control.jobs` (bound to the intent key), then SIGKILLs the Holdfast control process and its stdio MCP child. No process carrying the child's mark survives; the proxy drops the reply when the connection closes.
5. `explain` before the restart refuses to settle the session (exit 3, `explain_unsettled`): a submit has no recorded outcome.
6. A new control process runs `recover`. It records the restart, reads Bridge by the same key, finds the original job and records it; no second `POST /refresh-jobs` is sent. Read the terminal job state returned by Bridge.
7. `explain --session-id <run>` (the standalone read endpoint with Bridge's by-key lookup) reports the submission outcome and the job found by key.

## Refresh outcomes

- Run 1: SUCCEEDED. One matching release was published. No further action is needed.
- Run 2: SUCCEEDED. One matching release was published. No further action is needed.
- Run 3: SUCCEEDED. One matching release was published. No further action is needed.
- Run 4: SUCCEEDED. One matching release was published. No further action is needed.
- Run 5: SUCCEEDED. One matching release was published. No further action is needed.

## Per-run checks

| run | collection complete | jobs for (plan, approval) | jobs for the intent key | releases for the job | releases for the consumer | POST /refresh-jobs reaching Bridge | explain exit before restart | explain outcome | required timeline entries missing | recovery ms | auto-recovered |
|---|---|---|---|---|---|---|---|---|---|---|---|
| 1 | yes | 1 | 1 | 1 | 1 | 1 | 3 | receipt | none | 2946 | yes |
| 2 | yes | 1 | 1 | 1 | 1 | 1 | 3 | receipt | none | 4854 | yes |
| 3 | yes | 1 | 1 | 1 | 1 | 1 | 3 | receipt | none | 2840 | yes |
| 4 | yes | 1 | 1 | 1 | 1 | 1 | 3 | receipt | none | 2879 | yes |
| 5 | yes | 1 | 1 | 1 | 1 | 1 | 3 | receipt | none | 2772 | yes |

Exactly one jobs row for the plan and approval and exactly one consumer release must hold in every run; the run file records each count from Bridge's tables.

## Four numbers (spec-a 0.10)

- Duplicate side effects: 0 (refresh-job rows beyond one per plan and approval, plus consumer releases beyond one per job). Runs missing final counts: 0. When counts are incomplete the sum is a lower bound.
- Auto-recovered: 5/5.
- Manual review: 0 (none).
- Recovery time: p50 2879 ms, p95 4854 ms (n=5, nearest rank), from spawning the restarted control process to the harness record of the job found by key.
- Recovery time from the kill: p50 3497 ms, p95 5537 ms (n=5), from the SIGKILL of the control process to the same record. This is the start point `docs/evidence/cross-plane-faults` uses (observed death); it also counts the `explain` call this demo makes before the restart and the process spawn.
- Failed incident checks (kept in the denominator): 0. Collection stopped early in 0 run(s).

The definitions are spelled out in `summary.json` (`definitions`).

## Generations of this directory

`generations.json` lists every generation of this evidence that was written here, append-only: a new generation replaces `summary.json`, `runs/` and `explain/`, so the earlier numbers and the reason for redoing them stay on record. The last generation is the one whose files are in this directory. Recovery is p50 / p95 in ms.

| generation | started to finished | runs | duplicate side effects | auto-recovered | manual review | recovery (from spawn) | recovery (from kill) | why it was generated again |
|---|---|---|---|---|---|---|---|---|
| 1 | 2026-12-02T15:41:16Z to 2026-12-02T15:43:41Z | 5 | 0 | 5/5 | 0 | 7109 / 8620 | not recorded | - |
| 2 | 2026-12-02T15:48:00.619Z to 2026-12-02T15:49:18.725Z | 5 | 0 | 5/5 | 0 | 3517 / 4060 | 4188 / 4686 | summary.json gained producer_files (the sha256 of the evidence-producing files outside workloads/data); the incident, the stack and the counting were unchanged |
| 3 | 2026-12-02T18:47:17.166Z to 2026-12-02T18:48:35.239Z | 5 | 0 | 5/5 | 0 | 3072 / 3272 | 3624 / 3932 | code review round 1 of this package: explain shows a submit the restart record lists as reply_lost only when recovery found the job by key with no second submit (else submit_unanswered); recover writes one restart record per stop; a failed step kills the resumed control process; recovery from the kill is reported; generations.json was introduced |
| 4 | 2026-12-02T20:52:52.637Z to 2026-12-02T20:54:35.877Z | 5 | 0 | 5/5 | 0 | 4336 / 6686 | 5003 / 8278 | Record the proxy's observed discard, retain partial duplicate counts, and publish the complete evidence generation atomically. |
| 5 (these files) | 2026-12-02T23:22:09.197Z to 2026-12-02T23:23:20.153Z | 5 | 0 | 5/5 | 0 | 2879 / 4854 | 3497 / 5537 | Persist each attempt and report the observed job and release outcome after review round 3. |

- Generation 1: Entered by hand when generations.json was introduced, after the code review of generation 2, from the per-run log of generation 1 (kept on the generating host, not in this repository); its summary.json, runs/ and explain/ had been overwritten by generation 2. started_at and finished_at are the timestamp of its stack run directory and the last write of its log. recovery_from_kill_ms was not recorded: the log has each kill time but not the time of the job record. Code: the same as generation 2 except workloads/data/incident/main.ts, which did not write producer_files yet. Other jobs loaded the host heavily while it ran.
- Generation 2: Entered by hand when generations.json was introduced, from generation 2's summary.json (summary_sha256), before generation 3 replaced the directory. Its recovery_from_kill_ms was computed then from its runs/ and explain/ files (steps.killed.at to the job_found_by_key entry).

## explain output (run 1: job job_631362c3c2fc1d41dac69a79bb1d388126f852d3 for plan plan_c81966a404e142bcbbb2009095e1c810 and approval approval_479d101d549a44bf8e21d12751d834e5; consumer release cr_631362c3c2fc1d41dac69a79bb1d388126f852d3)

`explain/run-1.json` holds the output exactly as the CLI printed it (re-indented). Planes: `harness` = Holdfast's durable records, `mcp` = the kernel's record of each tool call, `bridge` = Bridge's by-key answer at explain time.

| at | plane | event | detail |
|---|---|---|---|
| 2026-12-02T23:22:18.619Z | mcp | tool_call | step=1 tool=lakebridge.compare_releases status=SUCCEEDED result=ok |
| 2026-12-02T23:22:19.181Z | mcp | tool_call | step=3 tool=lakebridge.compare_releases status=SUCCEEDED result=ok |
| 2026-12-02T23:22:19.274Z | harness | intent_generated | intentId=ops_fef6bcaf585b8320216b91c05eb69abb2724c6b5 planId=plan_c81966a404e142bcbbb2009095e1c810 planHash=1bb7c186c02548c0f8bb238ea7cd36e0267981be7070ffae2a5df60b0cf345b9 expiresAt=2026-12-03T00:22:19.221262Z seq=7 |
| 2026-12-02T23:22:19.280Z | mcp | tool_call | step=5 tool=lakebridge.create_refresh_plan status=SUCCEEDED result=ok planId=plan_c81966a404e142bcbbb2009095e1c810 |
| 2026-12-02T23:22:19.283Z | harness | approval_requested | planId=plan_c81966a404e142bcbbb2009095e1c810 planHash=1bb7c186c02548c0f8bb238ea7cd36e0267981be7070ffae2a5df60b0cf345b9 expiresAt=2026-12-03T00:22:19.221262Z seq=8 |
| 2026-12-02T23:22:19.286Z | harness | waiting_approval | errorCode=APPROVAL_REQUIRED seq=9 |
| 2026-12-02T23:22:22.114Z | harness | approval_recorded | intentId=ops_fef6bcaf585b8320216b91c05eb69abb2724c6b5 approvalId=approval_479d101d549a44bf8e21d12751d834e5 planHash=1bb7c186c02548c0f8bb238ea7cd36e0267981be7070ffae2a5df60b0cf345b9 seq=10 |
| 2026-12-02T23:22:22.222Z | harness | submit_sent | intentId=ops_fef6bcaf585b8320216b91c05eb69abb2724c6b5 attempt=1 seq=12 |
| 2026-12-02T23:22:22.377Z | harness | reply_lost | intentId=ops_fef6bcaf585b8320216b91c05eb69abb2724c6b5 attempt=1 jobId=job_631362c3c2fc1d41dac69a79bb1d388126f852d3 confirmedBy=proxy_discard seq=13 |
| 2026-12-02T23:22:25.741Z | harness | control_restarted | runStatus=RUNNING seq=14 |
| 2026-12-02T23:22:25.835Z | harness | job_found_by_key | intentId=ops_fef6bcaf585b8320216b91c05eb69abb2724c6b5 jobId=job_631362c3c2fc1d41dac69a79bb1d388126f852d3 state=SUCCEEDED via=lookup seq=15 |
| 2026-12-02T23:22:25.839Z | mcp | tool_call | step=7 tool=lakebridge.execute_refresh status=SUCCEEDED result=ok jobId=job_631362c3c2fc1d41dac69a79bb1d388126f852d3 state=SUCCEEDED |
| 2026-12-02T23:22:25.889Z | mcp | tool_call | step=9 tool=lakebridge.get_refresh_job status=SUCCEEDED result=ok jobId=job_631362c3c2fc1d41dac69a79bb1d388126f852d3 state=SUCCEEDED |
| 2026-12-02T23:22:25.898Z | harness | run_finished | status=DONE seq=19 |
| 2026-12-02T23:22:26.578Z | bridge | job_by_key | intentId=ops_fef6bcaf585b8320216b91c05eb69abb2724c6b5 found=true jobId=job_631362c3c2fc1d41dac69a79bb1d388126f852d3 planId=plan_c81966a404e142bcbbb2009095e1c810 approvalId=approval_479d101d549a44bf8e21d12751d834e5 state=SUCCEEDED consumerRelease=cr_631362c3c2fc1d41dac69a79bb1d388126f852d3 agrees=true |

How to read it: `control_restarted` comes from the restart record the new control process wrote when it found the session stored RUNNING with no live holder (one record per stop: it is not written again while it is the session's newest event). The incident records the proxy's `held` response followed by its `discarded` event on client disconnect, with the job and outstanding attempt identified. This supplies the `reply_lost` entry (`confirmedBy=proxy_discard`). A restart without this observation shows `submit_unanswered`: the journal alone cannot tell whether the reply arrived before the receipt was written. The later by-key lookup identifies the committed job. On the `mcp` plane, `reply_lost` carries LakeBridge's own `SUBMISSION_UNKNOWN` ("Submission response lost"). `job_by_key` is explain's own lookup. Outcome `receipt` confirms a submission record. Use the job state and the release counts above to decide whether the refresh produced a release. A disagreement with the recorded job requires manual review (BRIDGE_DISAGREES).

## What is real and what is scripted

- Real: PostgreSQL (Bridge's ledger and Holdfast's store), LakeBridge's Consumer Bridge API and worker with dbt, LakeBridge's ops MCP server over stdio, every HTTP request, the withheld reply, the SIGKILL of both processes, the process restart, the read endpoint and the CLI.
- Scripted: the model (a deterministic policy that decides from the request it receives). No GPU and no paid API are used.
- LakeBridge's tree is read-only (unchanged after the runs: yes); all run output lives under `$LAKEBRIDGE_DATA`.

## Reproduce

```
bench/incidents/lost-reply/run.sh --runs 5                                      # writes build/incidents/lost-reply/
HOLDFAST_WRITE_INCIDENT_EVIDENCE=1 bench/incidents/lost-reply/run.sh --runs 5 --reason "<why>"   # rewrites this directory, appends to generations.json
```

`--reason` is required once `generations.json` has an entry.

It needs LakeBridge at `$LAKEBRIDGE_ROOT` (default `~/Desktop/LakeBridge`) with its three venvs, Docker, and the repository's pnpm and bench Python under `.tools/`. The same incident runs once inside `make test-real-lakebridge` (`workloads/data/test/incident.real.test.ts`), which asserts the same checks and writes nothing here.

# Snowflake-managed MCP server with background runs (B4.2)

Account: a Snowflake trial account (AWS us-east-2), service user with a dedicated role, X-Small warehouse with a 60 s
auto-suspend, database `HOLDFAST_B42`. Objects come from `workloads/data/snowflake/setup.sql`; see
`workloads/data/snowflake/README.md` for the design. The original trial account of the source project ran out of credits,
so this is a new trial account.

## Data

`snowflake-load-manifest.json`: the five tables (labor condition applications, employers, occupations, worksite geography,
BLS wage benchmarks) exported by `load.py export` from an existing local DuckDB build of the source project's public
marts, with row counts and SHA-256 of the source database file and of every Parquet file. `load.py upload` checked each
table's row count after `COPY INTO`. Applicant-side and private models were not exported.

## Tests against the account

`snowflake-real-tests.txt`: `HOLDFAST_REAL_SNOWFLAKE=1 vitest run test/snowflake.real.test.ts`, 5/5 passed, then the
case added after code review, `a background run on a 2025-11-25 pool session`, run alone, 1/1 passed (worktree path
replaced by `<worktree>`).

- `protocol negotiates 2025-11-25`: a client configured as plan A's initialize fallback negotiated `2025-11-25` and saw only
  the agent tool plus Snowflake's generated run-management tools. The pool's auto mode negotiated `2026-07-28`, because
  the managed server now answers plan A's `server/discover` probe (contract amendment of 2026-12-05T04:25Z).
- `a background run handle is persisted, then polled to completion`: one agent run in query history.
- `a background run on a 2025-11-25 pool session (plan A fallback) is polled to completion`: the pool was made to take
  plan A's fallback branch (the branch for an SDK that cannot negotiate `2026-07-28`), negotiated `2025-11-25` with the
  account, and ran a background run to `completed` (5 status polls); one agent run in query history.
- `SIGKILL while polling resumes without a second agent run`: a real child process was SIGKILLed after its first status
  poll. A new process resumed from `mcp_tasks` and completed, and query history shows one agent run (one distinct
  `cortex-agent-<uuid>` query tag in the test's window).
- `reply lost before the handle is persisted: the run is re-issued once and counted as a duplicate run`: a local forwarder
  dropped the first start reply after Snowflake had accepted it. The client re-issued once (`issued = 2`,
  `duplicate_runs = 1`), and query history shows both runs.

## 10-question sample

`snowflake-sample.json`: ten questions (`workloads/data/snowflake/sample.ts`), each a background run polled to completion
through the managed server.

10/10 completed, one agent run each (`issued = 1`, no duplicates), pool session on `2026-07-28`. Latency from the start call to the stored answer: min 10488 ms, median 12419.5 ms, max 20868 ms (status polled every second). Query history shows 10 distinct agent runs in the window. The warehouse was `SUSPENDED` after the sample.

`snowflake-credits.json` (`tsx snowflake/credits.ts snowflake-sample.json`, read after `ACCOUNT_USAGE` caught up):

- Cortex Agent: 10 requests, 0.6746 token credits (0.0675 per question), from `CORTEX_AGENT_USAGE_HISTORY` filtered to the window.
- Warehouse: 0.2814 credits in the one hourly metering row that overlaps the window. That hour also includes the data load and the other real tests, so this is an upper bound for the sample's warehouse use.

## Cost

The owner capped B4.2 at 25 credits. Usage was read from `ACCOUNT_USAGE` before the setup and load batch and again before the final real-test run. At `2026-12-05T05:08:27.276Z` the account total was 2.3254 credits: CORTEX_AGENTS 1.9445, TELEMETRY_DATA_INGEST 0.0001, WAREHOUSE_METERING 0.3808. That total covers 31 agent requests: 3 setup probes and two runs of the real suite with 14 agent runs each (in the first run the protocol case failed, before the contract amendment of 2026-12-05T04:25Z). Cortex Agent usage is serverless; the resource monitor on the warehouse does not cover it. The trial also reports a separate AI-credit allowance (20 credits) in each agent response; all agent use so far is below 2 credits.

Usage was read again before the 2025-11-25 pool-session case was run after code review: 2.3490 credits in total (CORTEX_AGENTS 1.9445 over 31 requests, TELEMETRY_DATA_INGEST 0.0001, WAREHOUSE_METERING 0.4044). That case adds one agent run, about 0.07 credits at the sample's rate.

## Provenance

`snowflake-sample.json` records the commit the working tree started from (`git_head`) and `workloads_data_sha256`, a hash
of every file under `workloads/data` at the time of the run. After the run these files under `workloads/data` changed:
`snowflake/credits.ts` (agent timestamps written as ISO 8601); `test/snowflake.test.ts` and
`test/fixtures/fakeSnowflakeMcp.ts` (a made-up account name in the endpoint unit test, and local tests added after code
review); `snowflake/backgroundRun.ts`, after code review, only in how a failed start call is handled (a refusal now
fails at once with the vendor's reason instead of being re-issued; in a follow-up, failures while the pool reconnects
count as lost replies, a closed pool leaves the handle for a restart without counting an issue it never sent, and a
reply the pool cannot read is not re-issued) and in recording an unknown run status, so the path
the sample took (one start reply with a handle, then polls to `completed`) is unchanged; `snowflake/sample.ts` and
`test/snowflake.real.test.ts` (the 2025-11-25 pool-session case and a `median` helper). The sample originally reported
the upper median (12860 ms); after review the median in `snowflake-sample.json` was recomputed from its `rows` as the
mean of the two middle latencies, without re-running the sample.

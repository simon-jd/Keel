# Snowflake-managed MCP server with background runs (B4.2)

The data agent reaches a Cortex Agent through a Snowflake-managed MCP server (protocol revision `2025-11-25`,
negotiated by the shared client pool). The server exposes that agent as its only tool. It does not expose SQL
execution, because a caller that can run SQL bypasses the agent's semantic view and instructions.

## Objects (`setup.sql`)

| Object | Purpose |
|---|---|
| `LCA_CASE`, `EMPLOYER`, `OCCUPATION`, `GEOGRAPHY`, `WAGE_BENCHMARK` | Column subsets of the public SponsorAtlas marts: labor condition applications (FY2024–FY2025 disclosure files), resolved employers, SOC occupations, worksite geography and BLS OEWS wage benchmarks |
| `LCA_WAGES` | Semantic view over those tables (case counts, certification rate, positions, offered and benchmark wages) |
| `LCA_AGENT` | Cortex Agent with one Cortex Analyst tool over `LCA_WAGES`, running on the X-Small warehouse |
| `HOLDFAST_LCA_MCP` | Managed MCP server with one `CORTEX_AGENT_RUN` tool (`lca_agent`), annotated read-only |

Setup order: run `setup.sql` (the semantic view can be created over empty tables), then `load.py export` on a local
DuckDB build of the marts and `load.py upload` (`load.py setup` runs `setup.sql`). The original SponsorAtlas trial
account is out of credits, so B4.2 uses a new trial account. The tables were exported from an existing local DuckDB build
of the same public marts (FY2024 last quarter and FY2025 disclosure files; `load.py export` writes a manifest with
row counts and SHA-256 of the source and every Parquet file) and loaded there. Applicant-side and private models are not
loaded.

## Background runs (`backgroundRun.ts`)

The managed server supports the tools capability only, without MCP Tasks. A `tools/call` of the agent tool with
`background: true` returns a `run_id`. The client polls it with `ASYNC_AGENT_RUN_STATUS` and reads the answer with
`AGENT_RUN_RESULT` (`ASYNC_AGENT_RUN_CANCEL` cancels). Snowflake generates these run-management tools for the agent
and lists them after it; no tool runs SQL.

Plan A's version negotiation is used unchanged. Its initialize fallback offers `2025-11-25`, which the managed server
accepts. The pool first probes `server/discover` for `2026-07-28`, and since Snowflake answered that probe when B4.2 was
run (2026-12-05), pool sessions to the account use `2026-07-28`. The real protocol test checks both: the
`2025-11-25` initialize path directly, and that the pool lands on one of plan A's two revisions.

The handle is stored in `mcp_tasks` (`kind = 'vendor_handle'`, keyed by Holdfast run and tool call):

1. Before the agent call the row is `issuing`, and the call is counted in `result_json.issued`.
2. The returned `run_id` is written (`running`) before the first status poll. A process that restarts after a crash
   polls the stored handle and never calls the agent again.
3. If the reply is lost before step 2, the run cannot be found again: Snowflake has no lookup by a caller key. The agent
   only reads, so the call is re-issued once and `result_json.duplicate_runs` records the extra run. A second lost reply
   is not re-issued, and the call fails with `HANDLE_LOST`. An `issuing` row left by a crash right before the call also
   counts as a possible duplicate. The count is an upper bound.
4. A start call that gets an answer is not a lost reply. If Snowflake refuses it (a tool error or a JSON-RPC error), the
   row fails at once with `VENDOR_REJECTED: <reason>`: nothing is re-issued and no duplicate is counted. A reply without a `run_id` fails with
   `VENDOR_REPLY_INVALID`. Only failures where no answer arrived (timeouts, closed or reset connections, connect
   failures) take the re-issue path. The shared pool rethrows HTTP error responses without their status code, so an HTTP
   error on the start call cannot be told apart from a gateway failure and is treated as a lost reply. Every failed start
   keeps its error text (bearer values and token-like strings removed) in `result_json.last_error`.

Snowflake's documentation lists five run states for `ASYNC_AGENT_RUN_STATUS`: `in_progress`, `input_required`,
`completed`, `cancelled` and `failed`; only `in_progress` and `completed` were seen on the account. Any other value is
stored as `result_json.unknown_status`, the row stays `running`, and the call fails with `VENDOR_STATUS_UNKNOWN`.

One process drives a call at a time. This is enforced by a Postgres session advisory lock, which is released when the
process dies. A second process gets `HANDLE_BUSY`. A stored handle is bound to its question: another text under the
same call id gets `HANDLE_MISMATCH`.

## Tests

- `test/snowflake.test.ts` runs in `make test` against a local stand-in for the managed server
  (`test/fixtures/fakeSnowflakeMcp.ts`), which uses the same wire format (SSE replies to `tools/call`, background
  handles). It covers: protocol negotiation; handle persisted before the first poll, then polled to completion;
  SIGKILL of a real child process while polling, then resume without a second agent run; a lost reply re-issued once and
  counted; no third issue after a second lost reply; a refused start (tool error and JSON-RPC error) failing at once with
  the vendor's reason; the question binding; and the single-driver lock.
- `test/snowflake.real.test.ts` runs the same cases against the account, plus a background run on a `2025-11-25` pool
  session (the pool's fallback branch) and the 10-question sample. It counts agent
  runs from Snowflake's query history, where every agent run tags its queries `cortex-agent-<uuid>`. The lost reply is
  produced by a local forwarder that drops the first start reply after Snowflake accepted it. To run it:

  ```bash
  HOLDFAST_REAL_SNOWFLAKE=1 HOLDFAST_SNOWFLAKE_ACCOUNT=<org-account> HOLDFAST_SNOWFLAKE_PAT_FILE=<token file> \
    .tools/pnpm/node_modules/.bin/pnpm --filter data exec vitest run --reporter=verbose test/snowflake.real.test.ts
  ```

  With `HOLDFAST_WRITE_DATA_EVIDENCE=1`, the sample is written to `docs/evidence/data-agent/snowflake-sample.json`.
  `tsx snowflake/credits.ts <that file>` adds `snowflake-credits.json` once `ACCOUNT_USAGE` has caught up.

## Cost controls

The warehouse is X-Small with a 60 s auto-suspend and is suspended explicitly after every load, test and sample. A
resource monitor caps warehouse compute, but Cortex Agent usage is serverless and the monitor does not cover it, so
total credits are read from `ACCOUNT_USAGE` before each batch.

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
   row fails at once with `VENDOR_REJECTED: <reason>`: nothing is re-issued and no duplicate is counted. A reply without
   a `run_id` fails with `VENDOR_REPLY_INVALID`. Failures where no answer arrived take the re-issue path: timeouts,
   closed or reset connections, and connect failures, including the ones raised while the pool reconnects before
   sending. Every reconnect opens with a `server/discover` probe, so a probe that fails on the network, times out, gets
   an unusable reply or an HTTP 5xx, or loses its transport is a lost reply too; a 401 or 403 on the probe is
   Snowflake's answer and fails as `VENDOR_REJECTED`. `classifyStartError` recognises transport failures by how node,
   undici and the MCP client library start their messages, so a refusal that merely mentions a timeout stays a refusal.
   The shared pool rethrows HTTP error responses to calls without their status code, so an HTTP error on the start call
   cannot be told apart from a gateway failure and is treated as a lost reply.
   The pool raises a bare `MCP_CALL_FAILED` both when its slot is gone (the pool was closed) and when a reply arrived
   that it cannot read (a tool error without text, or a result without text content). The two are told apart with an
   MCP `ping` through the pool: the pool fails it with a bare `MCP_CALL_FAILED` (before sending anything) only when the
   slot is gone, and with `POOL_CLOSED` only while shutting down. A ping that the server refuses or that is lost on the
   network still means the slot was there. An unreadable reply fails as `VENDOR_REJECTED: MCP_CALL_FAILED` and is not
   re-issued; a run it may have started is not polled.
   If the pool has been closed, nothing was sent: the issue counted before the call is taken back, the error text is
   kept in `result_json.closed_error`, the row stays `issuing` and the error is rethrown, so the next process makes
   that issue itself (a re-issue only if an earlier issue may have been sent, as in item 3). Every other failed start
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
  the vendor's reason; how start failures are classified, a start that fails while the pool reconnects, a reconnect
  whose `server/discover` probe gets HTTP 503, a start answered with an empty tool error or without text content (also
  when the server does not list the agent tool, and when the slot probe is lost on the network), and a pool closed
  before or during the start leaving the handle for a restart; a reply without a `run_id`; an unknown run state kept on
  a row that stays `running`; the question binding; and the single-driver lock.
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

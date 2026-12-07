# ADR 0004: MCP Tasks with durable handles

- Status: accepted
- Scope: `packages/mcp-servers/common/src` (`clientPool.ts`, `negotiate.ts`, `tasks/`, the action journal),
  `packages/db/migrations` (`mcp_tasks`, `mcp_task_server`), `packages/mcp-servers/github`

## Context

Some tool calls take longer than one request: waiting for CI checks, re-running them, or (in plan B) a data
refresh. A long call held open over HTTP is lost on any disconnect or process restart, and the obvious
recovery, calling the tool again, repeats a side effect such as re-running a CI job. The MCP 2026-07-28
revision moved Tasks out of the core protocol, and the MCP TypeScript SDK 2.4.0 used here has no Tasks
runtime. Some servers Holdfast has to talk to (Snowflake's managed MCP server) speak only 2025-11-25.

## Decision

**Connection pool.** `McpClientPool` keeps one long-lived client per server over Streamable HTTP or stdio,
discovers tools with `tools/list` (keeping their descriptions and the `readOnlyHint` annotation), reconnects
after connection errors, and retries a call after reconnecting only when the tool is read-only. Calls time out
after 12 s. The client prefers protocol 2026-07-28 and falls back to 2025-11-25; with SDK 2.4.0, which cannot
negotiate, it offers only 2025-11-25.

**Tasks implemented locally**, in `mcp-common/src/tasks/`, to the specification's shape (statuses
`working`, `input_required`, `completed`, `failed`, `cancelled`), so it can be replaced when the SDK ships its
own runtime.

**Durable handle, before the first poll.** A task tool call works as follows:

1. The kernel reserves the call in `actions` with an action key derived from run id, step sequence, tool name
   and arguments, in the same transaction as the checkpoint (ADR 0006). The key reaches the server inside the
   approval proof and never appears in model-visible text.
2. The client takes an advisory lock on `(run, call)`. If `mcp_tasks` already has a handle for this call, it
   returns the stored result or resumes polling that task; it does not call the tool again.
3. Otherwise it calls the tool, receives a task handle, and inserts it into `mcp_tasks` before the first
   `tasks/get`. Polling starts at 0.5 s and doubles up to 5 s; the server's advertised interval raises the
   delay, still capped at 5 s. `tasks/update` supplies input to an `input_required` task; cancelling a session
   sends `tasks/cancel` for its open tasks.

**Server side deduplication.** A side-effecting task tool goes through the server's action journal: a second
arrival of the same action key returns the task created by the first one. The server also fences the
effect itself (`pending`, `claimed`, `calling`, `posted`, `done`); a side-effecting task that was cut off while
`calling` is reported as `EFFECT_UNKNOWN` rather than retried.

**Lost reply.** If the server created the task but the reply was lost before the handle was stored, the
kernel's lookup finds nothing for the call and it resends with the same action key; the server's journal
returns the original task and polling continues on it.

GitHub's MCP server provides the two example long tools: read-only `wait_for_checks` and side-effecting
`rerun_checks`.

## Consequences

- A restart while polling continues the same task; a lost reply recovers the original task. In the fault
  tests, eight cases, both are recovered with no second CI re-run; the two cases cut off inside the side effect
  end as `EFFECT_UNKNOWN` for manual review (0 duplicate side effects, 6 of 8 recovered automatically;
  [faults](../evidence/mcp-tasks/faults.md)).
- A read-only task resent after a lost reply runs twice; the evidence counts that as a duplicate run, which is
  allowed for reads.
- The handle table makes recovery independent of the server remembering the client: the client never needs
  to list tasks.
- Holdfast carries its own Tasks implementation until the SDK provides one.

## Known gaps

- With SDK 2.4.0 the 2026-07-28 path is never exercised; its test skips itself.
- No session host in this repository offers task tools, and none calls `bindTaskClient` (only tests do). An
  embedder that gives a session a task-capable MCP server without calling it gets `STORE_ERROR` from every task
  tool call. Tasks are exercised by the `mcp-common` tests and their fault evidence, not by the measured
  sessions.
- The fault evidence was recorded from a working tree with uncommitted changes (`gitDirty: true` in the file).

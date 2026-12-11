// Background runs of a Cortex Agent through a Snowflake-managed MCP server (spec-b 0.6, task B4.2).
//
// The managed server has no MCP Tasks: `tools/call` with `background: true` returns a handle (`run_id`) that is polled
// with ASYNC_AGENT_RUN_STATUS and read with AGENT_RUN_RESULT. The handle lives in `mcp_tasks` (kind `vendor_handle`):
//   1. Before the agent call, the row says `issuing` and counts the issue (`issued`). A row that is still `issuing`
//      when a process finds it means an earlier call may have started a run whose reply never arrived.
//   2. The reply's run_id is written (`running`) before the first status poll. A restarted process polls that handle and
//      never calls the agent again.
//   3. A reply lost before step 2 cannot be recovered: Snowflake cannot find a run by our key. The Cortex Agent only
//      reads, so the call is re-issued once (plan A 0.10) and recorded as a duplicate run. A second lost reply is not
//      re-issued: the call fails with HANDLE_LOST.
//   4. A reply that did arrive and refuses the call (tool error, JSON-RPC error) or carries no run_id is not a lost
//      reply: the row fails at once with the vendor's reason, nothing is re-issued and no duplicate is counted.
//   5. A closed pool sends nothing: the issue counted in step 1 is taken back, the row stays `issuing` and the error is
//      rethrown, so the next process makes the issue (or the one re-issue) itself.
// One process drives a call at a time: a session advisory lock, which Postgres drops when the process dies.
import { createHash } from 'node:crypto';
import { Client } from 'pg';
import { z } from 'zod';
import type { McpClientPool } from 'mcp-common/clientPool';
import { storableText } from 'runtime/storableText';

export const STATUS_TOOL = 'ASYNC_AGENT_RUN_STATUS';
export const RESULT_TOOL = 'AGENT_RUN_RESULT';
export const CANCEL_TOOL = 'ASYNC_AGENT_RUN_CANCEL';
export type HandleStatus = 'issuing' | 'running' | 'completed' | 'failed' | 'cancelled';

export interface BackgroundRunInput {
  /** Holdfast Postgres. */
  url: string;
  /** A pool connected to `server`. */
  pool: McpClientPool;
  server: string;
  /** Holdfast run (row in `runs`) and the tool call inside it; together they key the handle. */
  runId: string;
  callId: string;
  /** MCP name of the Cortex Agent tool. */
  agentTool: string;
  text: string;
  signal: AbortSignal;
  pollMs?: number;
  /** Polls per invocation before POLL_LIMIT (the handle stays `running` and can be resumed). */
  maxPolls?: number;
  onPoll?: (status: string, polls: number) => void;
}

export interface BackgroundRunResult {
  vendorRunId: string | null;
  status: 'completed' | 'failed' | 'cancelled';
  answer: unknown;
  error: string | null;
  /** Agent calls issued for this tool call (1, or 2 after a lost reply). */
  issued: number;
  /** Runs that may have started without a stored handle (counted, never polled). */
  duplicateRuns: number;
  /** True when this invocation found state left by an earlier one. */
  resumed: boolean;
  /** Status polls made by this invocation. */
  polls: number;
}

interface Row { kind: string; server: string; tool: string; task_id: string; status: HandleStatus; result_json: Record<string, unknown> }

const TERMINAL: ReadonlySet<HandleStatus> = new Set(['completed', 'failed', 'cancelled']);

function askDigest(server: string, tool: string, text: string): string {
  return createHash('sha256').update(JSON.stringify([server, tool, text])).digest('hex');
}

function body(out: { text: string; structured: unknown }): Record<string, unknown> {
  if (out.structured !== null && typeof out.structured === 'object' && !Array.isArray(out.structured)) return out.structured as Record<string, unknown>;
  const parsed: unknown = JSON.parse(out.text);
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('VENDOR_REPLY_INVALID');
  return parsed as Record<string, unknown>;
}

// How a failed start call ended. The shared pool reports failures as plain messages:
// - `MCP_CALL_FAILED: <text>` for a failed call, where <text> is either a transport or client-library message or the
//   message of a JSON-RPC error that Snowflake returned;
// - <text> alone for a tool error (`isError`), and for a failure while the pool (re)connects before sending, which
//   happens outside the pool's prefixing;
// - `MCP_CONNECT_FAILED` or `POOL_CLOSED`;
// - a bare `MCP_CALL_FAILED`, both when the pool's slot is gone after close (nothing was sent) and when a reply arrived
//   that the pool could not read (a tool error without text, or a result without text content).
// A text is a transport failure when it starts the way node, undici or the MCP client library start theirs; anything
// else came from Snowflake. Every (re)connect opens with a server/discover probe, so the client library's probe
// failures (network error, timeout, unusable reply, HTTP 5xx, transport closed) are transport failures too; a 401 or 403
// on the probe is Snowflake's answer. The pool drops HTTP status codes of calls, so an HTTP error response ("Error
// POSTing to endpoint") cannot be told apart from a gateway failure and is treated as lost.
const TRANSPORT = /^(?:(?:connect|read|write|getaddrinfo) )?(?:fetch failed|ECONN\w*|EPIPE|ETIMEDOUT|EAI_AGAIN|ENOTFOUND|UND_ERR\w*|socket hang up|other side closed|terminated|connection closed|not connected|session not found|request timed out|(?:the|this) operation was aborted|Error POSTing to endpoint|Failed to open SSE stream|SSE stream disconnected|Unexpected content type|Version negotiation probe |Version negotiation failed: (?:the server answered the probe with HTTP 5\d\d|the transport was closed|the connection closed))/i;
const CALL_PREFIX = 'MCP_CALL_FAILED: ';

/**
 * `lost`: no reply arrived, so a run may or may not have started. `closed`: the pool is shut down and nothing was sent.
 * `refused`: Snowflake answered with an error, so no run was started. `unclear`: a bare `MCP_CALL_FAILED`, which is
 * `closed` when the pool's slot is gone and an unreadable reply (treated as `refused`) otherwise.
 */
export function classifyStartError(text: string): 'lost' | 'closed' | 'refused' | 'unclear' {
  if (text === 'MCP_CALL_FAILED') return 'unclear';
  if (/^POOL_CLOSED\b/.test(text)) return 'closed';
  if (/^MCP_CONNECT_FAILED\b/.test(text)) return 'lost';
  return TRANSPORT.test(text.startsWith(CALL_PREFIX) ? text.slice(CALL_PREFIX.length) : text) ? 'lost' : 'refused';
}

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

const SLOT_PROBE_MS = 12_000;

/**
 * Whether the pool still holds `server`, asked with an MCP `ping`. rpc() raises a bare MCP_CALL_FAILED only when it
 * cannot find the slot, before sending anything, and POOL_CLOSED only when the pool is shutting down; a server that
 * answers the ping with an error, or a ping lost on the network, fails with a prefixed message, so any other outcome
 * means the slot was there. (describe() is not used: it also raises a bare MCP_CALL_FAILED when tools/list does not
 * show the tool, which would make an unreadable reply look like a closed pool.)
 */
async function slotGone(pool: McpClientPool, server: string): Promise<boolean> {
  try {
    await pool.rpc(server, 'ping', {}, z.object({}).passthrough(), AbortSignal.timeout(SLOT_PROBE_MS));
    return false;
  } catch (error) {
    const text = message(error);
    return text === 'MCP_CALL_FAILED' || /^POOL_CLOSED\b/.test(text);
  }
}

/** Vendor text for mcp_tasks and logs: bearer values and token-like runs removed, length capped. */
export function redact(text: string): string {
  return text
    .replace(/Bearer\s+\S+/gi, 'Bearer [redacted]')
    .replace(/eyJ[\w-]+\.[\w-]+(\.[\w-]*)?/g, '[redacted]')
    .replace(/[A-Za-z0-9+/_=-]{40,}/g, '[redacted]')
    .slice(0, 500);
}

function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) { reject(signal.reason as Error); return; }
    const timer = setTimeout(() => { signal.removeEventListener('abort', onAbort); resolve(); }, ms);
    const onAbort = () => { clearTimeout(timer); reject(signal.reason as Error); };
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

export async function runInBackground(input: BackgroundRunInput): Promise<BackgroundRunResult> {
  const pollMs = input.pollMs ?? 2000;
  const maxPolls = input.maxPolls ?? 10_800;
  const db = new Client({ connectionString: input.url });
  await db.connect();
  try {
    const lock = await db.query<{ ok: boolean }>('SELECT pg_try_advisory_lock(hashtextextended($1, 0)) AS ok', [`vendor_handle:${input.runId}:${input.callId}`]);
    if (!lock.rows[0]?.ok) throw new Error('HANDLE_BUSY');
    const ask = askDigest(input.server, input.agentTool, input.text);
    await db.query(
      `INSERT INTO mcp_tasks (run_id, call_id, kind, server, tool, task_id, status, result_json)
       VALUES ($1, $2, 'vendor_handle', $3, $4, '', 'issuing', $5::jsonb) ON CONFLICT (run_id, call_id) DO NOTHING`,
      [input.runId, input.callId, input.server, input.agentTool, JSON.stringify({ ask, issued: 0, duplicate_runs: 0 })],
    );
    const load = async (): Promise<Row> => {
      const rows = await db.query<Row>('SELECT kind, server, tool, task_id, status, result_json FROM mcp_tasks WHERE run_id = $1 AND call_id = $2', [input.runId, input.callId]);
      const row = rows.rows[0];
      if (!row) throw new Error('HANDLE_MISSING');
      return row;
    };
    const merge = async (status: HandleStatus, from: HandleStatus[], patch: Record<string, unknown>, taskId?: string): Promise<void> => {
      await db.query(
        `UPDATE mcp_tasks SET status = $3, result_json = result_json || $4::jsonb, task_id = COALESCE($5, task_id), updated_at = now()
         WHERE run_id = $1 AND call_id = $2 AND status = ANY($6::text[])`,
        [input.runId, input.callId, status, JSON.stringify(storableText(patch)), taskId ?? null, from],
      );
    };

    let row = await load();
    if (row.kind !== 'vendor_handle' || row.server !== input.server || row.tool !== input.agentTool || row.result_json['ask'] !== ask) throw new Error('HANDLE_MISMATCH');
    const resumed = row.status !== 'issuing' || Number(row.result_json['issued'] ?? 0) > 0;

    while (row.status === 'issuing') {
      const issued = Number(row.result_json['issued'] ?? 0);
      if (issued >= 2) {
        await merge('failed', ['issuing'], { error: 'HANDLE_LOST' });
      } else {
        // Count the issue before the call. An earlier issue without a stored handle may have started a run.
        await merge('issuing', ['issuing'], { issued: issued + 1, duplicate_runs: issued >= 1 ? 1 : 0 });
        let out: { text: string; structured: unknown } | undefined;
        try {
          out = await input.pool.invoke(input.server, input.agentTool, { text: input.text, background: true }, undefined, input.signal, false);
        } catch (error) {
          if (input.signal.aborted) throw error;
          const reason = redact(message(error));
          let failure = classifyStartError(message(error));
          if (failure === 'unclear') failure = await slotGone(input.pool, input.server) ? 'closed' : 'refused';
          if (failure === 'closed') {
            // Shutting down, and nothing was sent: take back the issue counted above and leave the row `issuing`, so
            // the next process makes this issue itself instead of this one spending it on a pool that cannot send.
            // An earlier lost reply's last_error stays on the row.
            await merge('issuing', ['issuing'], { issued, duplicate_runs: Number(row.result_json['duplicate_runs'] ?? 0), closed_error: reason });
            throw error;
          } else if (failure === 'lost') {
            // No reply: the row stays `issuing` and the next pass decides between one re-issue and HANDLE_LOST.
            await merge('issuing', ['issuing'], { last_error: reason });
          } else {
            // Snowflake answered and refused: no run was started, so there is nothing to re-issue or count.
            await merge('failed', ['issuing'], { error: `VENDOR_REJECTED: ${reason}`, last_error: reason });
          }
        }
        if (out) {
          let handle: unknown;
          let reply: Record<string, unknown> = {};
          try { reply = body(out); handle = reply['run_id']; } catch { handle = undefined; }
          if (typeof handle === 'string' && handle !== '') {
            await merge('running', ['issuing'], { thread_id: reply['thread_id'] ?? null }, handle);
          } else {
            // A reply arrived without a handle. Re-issuing would not make the next reply readable.
            await merge('failed', ['issuing'], { error: 'VENDOR_REPLY_INVALID', last_error: redact(out.text) });
          }
        }
      }
      row = await load();
    }

    let polls = 0;
    while (row.status === 'running') {
      input.signal.throwIfAborted();
      const state = body(await input.pool.invoke(input.server, STATUS_TOOL, { run_id: row.task_id }, undefined, input.signal, true));
      polls += 1;
      const status = String(state['status'] ?? '');
      input.onPoll?.(status, polls);
      if (status === 'completed') {
        const answer = body(await input.pool.invoke(input.server, RESULT_TOOL, { run_id: row.task_id }, undefined, input.signal, true));
        await merge('completed', ['running'], { answer });
      } else if (status === 'failed' || status === 'cancelled') {
        await merge(status, ['running'], { error: `RUN_${status.toUpperCase()}` });
      } else if (status === 'input_required') {
        // The agent only reads; a permission request is not answered here. Cancel the run and record why.
        await input.pool.invoke(input.server, CANCEL_TOOL, { run_id: row.task_id }, undefined, input.signal, false);
        await merge('cancelled', ['running'], { error: 'INPUT_REQUIRED' });
      } else if (status !== 'in_progress') {
        // Snowflake's managed MCP documentation lists in_progress, input_required, completed, cancelled and failed.
        // An unknown value is kept on the row (still `running`, so a later invocation can poll again) for diagnosis.
        await merge('running', ['running'], { unknown_status: redact(status) });
        throw new Error(`VENDOR_STATUS_UNKNOWN: ${redact(status)}`);
      } else if (polls >= maxPolls) {
        throw new Error('POLL_LIMIT');
      } else {
        await sleep(pollMs, input.signal);
      }
      row = await load();
    }

    if (!TERMINAL.has(row.status)) throw new Error('HANDLE_STATE_INVALID');
    return {
      vendorRunId: row.task_id === '' ? null : row.task_id,
      status: row.status as BackgroundRunResult['status'],
      answer: row.result_json['answer'] ?? null,
      error: typeof row.result_json['error'] === 'string' ? row.result_json['error'] : null,
      issued: Number(row.result_json['issued'] ?? 0),
      duplicateRuns: Number(row.result_json['duplicate_runs'] ?? 0),
      resumed,
      polls,
    };
  } finally {
    await db.end().catch(() => undefined);
  }
}

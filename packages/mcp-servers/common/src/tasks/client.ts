import { Client, type Pool, type PoolClient } from 'pg';
import { canonical, hash } from 'runtime/actions';
import { storableText } from 'runtime/storableText';
import type { ToolContext } from 'runtime/tools';
import type { Approval } from 'runtime/types';
import type { McpClientPool } from '../clientPool.js';
import { emptyResultSchema, taskHandleSchema } from './protocol.js';
import { taskMarker } from './server.js';

export interface TaskClock {
  now(): number;
  sleep(ms: number, signal: AbortSignal): Promise<void>;
}

let bound: { pool: Pool } | undefined;
let clock: TaskClock = { now: () => Date.now(), sleep: defaultSleep };
let wire: { text: string; structured: unknown } | undefined;

export function bindTaskClient(binding: { pool: Pool }): void {
  bound = binding;
}

export function setTaskClock(next: TaskClock): void {
  clock = next;
}

export function lastTaskWire(): { text: string; structured: unknown } | undefined {
  return wire;
}

export function callToolAsTask(pool: McpClientPool, runId: string, callId: string, tool: string, args: unknown, signal: AbortSignal): Promise<unknown> {
  return runToolAsTask(pool, undefined, runId, callId, tool, args, signal);
}

export async function runToolAsTask(
  pool: McpClientPool, ctx: ToolContext | undefined, runId: string, callId: string, tool: string, args: unknown, signal: AbortSignal,
): Promise<unknown> {
  try {
    return await runLocked(pool, ctx, runId, callId, tool, args, signal);
  } catch (error) {
    throw unwrap(error);
  }
}

async function runLocked(
  pool: McpClientPool, ctx: ToolContext | undefined, runId: string, callId: string, tool: string, args: unknown, signal: AbortSignal,
): Promise<unknown> {
  const dot = tool.indexOf('.');
  if (dot <= 0) throw new Error('MCP_CALL_FAILED');
  const serverName = tool.slice(0, dot);
  const mcpName = tool.slice(dot + 1);
  const db = bound?.pool;
  if (!db) throw new Error('STORE_ERROR');
  const info = await pool.describe(serverName, mcpName);
  const approval = info.approval;
  const sideEffect = info.sideEffect;
  if (sideEffect && !approval) throw new Error('APPROVAL_REQUIRED');
  const tenantId = ctx?.tenantId ?? approval?.tenantId;
  if (!tenantId) throw new Error('TOOL_DENIED');
  const parsed = args && typeof args === 'object' && !Array.isArray(args) ? args as Record<string, unknown> : {};
  const argsHash = hash(parsed);
  if (ctx && (ctx.tenantId !== tenantId || ctx.tool !== tool || ctx.argsHash !== argsHash)) throw new Error('BINDING_MISMATCH');
  if (approval && ctx && ctx.tenantId !== approval.tenantId) throw new Error('BINDING_MISMATCH');
  const actionKey = sideEffect ? await resolveActionKey(db, ctx, runId, callId, tool, argsHash) : undefined;
  const skipLookup = process.env['HOLDFAST_TASK_TEST'] === '1' && process.env['HOLDFAST_MUTATION'] === 'skip_task_lookup';
  const client = await db.connect();
  let locked = false;
  const lockKey = `${runId}:${callId}`;
  let taskId: string | undefined;
  let pollIntervalMs = 500;
  try {
    await client.query('SET statement_timeout = 3000');
    await client.query('SELECT pg_advisory_lock(hashtextextended($1::text, 0))', [lockKey]);
    locked = true;
    if (!skipLookup) {
      const existing = await client.query<{ task_id: string; status: string; result_json: unknown }>(
        `SELECT task_id, status, result_json FROM mcp_tasks WHERE run_id = $1 AND call_id = $2`,
        [runId, callId],
      );
      const row = existing.rows[0];
      if (row?.status === 'completed' && row.result_json !== null && row.result_json !== undefined) return row.result_json;
      if (row) taskId = row.task_id;
    }
    if (!taskId) {
      let proof: string | undefined;
      if (sideEffect && approval && actionKey) {
        const binding: Approval = { tenantId, runId, tool, actionKey, argsHash };
        proof = await approval.authority.issue(binding, parsed, approval.approvals(), approval.guard, ctx?.policyAuthorization);
      }
      const invoked = await pool.invoke(serverName, mcpName, parsed, proof ? { 'holdfast/approval': proof } : undefined, signal, false);
      wire = { text: invoked.text, structured: invoked.structured };
      if (canonical(invoked.structured) !== invoked.text) throw new Error('MCP_CALL_FAILED');
      const handle = taskHandleSchema.parse(invoked.structured);
      pollIntervalMs = handle.pollIntervalMs;
      taskId = handle.taskId;
      await client.query(
        `INSERT INTO mcp_tasks (run_id, call_id, kind, server, tool, task_id, status)
         VALUES ($1,$2,'mcp_task',$3,$4,$5,$6)
         ON CONFLICT (run_id, call_id) DO NOTHING`,
        [runId, callId, serverName, mcpName, handle.taskId, handle.status],
      );
      if (process.env['HOLDFAST_TASK_TEST'] === '1' && process.env['HOLDFAST_FAILPOINT'] === 'after_handle_insert') {
        await unlock(client, lockKey);
        locked = false;
        taskMarker('after_handle_insert');
        process.kill(process.pid, 'SIGKILL');
        await new Promise<void>(() => {});
      }
    }
  } finally {
    if (locked) await unlock(client, lockKey).catch(() => undefined);
    await client.query('RESET statement_timeout').catch(() => undefined);
    client.release();
  }
  if (!taskId) throw new Error('STORE_ERROR');
  return poll(pool, db, serverName, runId, callId, taskId, signal, pollIntervalMs);
}

async function poll(
  pool: McpClientPool, db: Pool, serverName: string, runId: string, callId: string, taskId: string, signal: AbortSignal, initialInterval: number,
): Promise<unknown> {
  let pollIntervalMs = initialInterval;
  for (let n = 0; ; n += 1) {
    const delay = Math.min(5000, Math.max(500 * 2 ** n, pollIntervalMs));
    try {
      await clock.sleep(delay, signal);
    } catch (error) {
      if (signal.aborted) {
        await pool.rpc(serverName, 'tasks/cancel', { taskId }, emptyResultSchema, AbortSignal.timeout(5000)).catch(() => undefined);
        throw new Error('TASK_CANCELLED');
      }
      throw error;
    }
    if (n === 0 && process.env['HOLDFAST_TASK_TEST'] === '1' && process.env['HOLDFAST_FAILPOINT'] === 'while_polling') {
      taskMarker('while_polling');
      process.kill(process.pid, 'SIGKILL');
      await new Promise<void>(() => {});
    }
    const handle = await pool.rpc(serverName, 'tasks/get', { taskId }, taskHandleSchema, signal);
    pollIntervalMs = handle.pollIntervalMs;
    if (handle.statusMessage === 'EFFECT_UNKNOWN') throw new Error('TASK_EFFECT_UNKNOWN');
    if (handle.status === 'completed') {
      const result = storableText(handle.result);
      await db.query(
        `UPDATE mcp_tasks SET status = 'completed', result_json = $3::jsonb, updated_at = now() WHERE run_id = $1 AND call_id = $2`,
        [runId, callId, JSON.stringify(result ?? null)],
      );
      return result;
    }
    if (handle.status === 'failed') throw new Error(handle.error?.code ? `TASK_FAILED:${handle.error.code}` : 'TASK_FAILED');
    if (handle.status === 'cancelled') throw new Error('TASK_CANCELLED');
  }
}

export async function updateTask(
  pool: McpClientPool, runId: string, callId: string, inputResponses: Record<string, unknown>, signal: AbortSignal,
): Promise<Record<string, never>> {
  const located = await locate(runId, callId);
  return pool.rpc(located.server, 'tasks/update', { taskId: located.taskId, inputResponses }, emptyResultSchema, signal);
}

export async function cancelRunTasks(pool: McpClientPool, runId: string, signal: AbortSignal): Promise<void> {
  const db = bound?.pool;
  if (!db) throw new Error('STORE_ERROR');
  const rows = await db.query<{ server: string; task_id: string }>(
    `SELECT server, task_id FROM mcp_tasks WHERE run_id = $1 AND status IN ('working','input_required')`,
    [runId],
  );
  for (const row of rows.rows) {
    await pool.rpc(row.server, 'tasks/cancel', { taskId: row.task_id }, emptyResultSchema, signal);
  }
}

/** Session cancel uses its own connection so it does not depend on the process-wide task binding. */
export async function cancelSessionTasks(connectionString: string, pool: McpClientPool, runId: string, signal: AbortSignal): Promise<void> {
  const client = new Client({ connectionString });
  await client.connect();
  try {
    const rows = await client.query<{ server: string; task_id: string }>(
      `SELECT server, task_id FROM mcp_tasks WHERE run_id = $1 AND status IN ('working','input_required')`,
      [runId],
    );
    for (const row of rows.rows) {
      await pool.rpc(row.server, 'tasks/cancel', { taskId: row.task_id }, emptyResultSchema, signal);
    }
  } finally {
    await client.end().catch(() => undefined);
  }
}

async function locate(runId: string, callId: string): Promise<{ server: string; taskId: string }> {
  const db = bound?.pool;
  if (!db) throw new Error('STORE_ERROR');
  const found = await db.query<{ server: string; task_id: string }>(
    `SELECT server, task_id FROM mcp_tasks WHERE run_id = $1 AND call_id = $2`,
    [runId, callId],
  );
  const row = found.rows[0];
  if (!row) throw new Error('TASK_NOT_FOUND');
  return { server: row.server, taskId: row.task_id };
}

async function resolveActionKey(
  db: Pool, ctx: ToolContext | undefined, runId: string, callId: string, tool: string, argsHash: string,
): Promise<string> {
  if (ctx) return ctx.actionKey;
  if (/^[a-f0-9]{64}$/.test(callId)) {
    const found = await db.query(
      `SELECT action_key FROM actions WHERE action_key = $1 AND run_id = $2 AND tool = $3`,
      [callId, runId, tool],
    );
    if (found.rowCount !== 1) throw new Error('TASK_ACTION_MISSING');
    return callId;
  }
  const found = await db.query<{ action_key: string }>(
    `SELECT action_key FROM actions WHERE run_id = $1 AND tool = $2 AND args_hash = $3`,
    [runId, tool, argsHash],
  );
  if (found.rows.length === 0) throw new Error('TASK_ACTION_MISSING');
  if (found.rows.length > 1) throw new Error('TASK_ACTION_AMBIGUOUS');
  return found.rows[0]!.action_key;
}

async function unlock(client: PoolClient, key: string): Promise<void> {
  await client.query('SELECT pg_advisory_unlock(hashtextextended($1::text, 0))', [key]);
}

function unwrap(error: unknown): Error {
  if (error instanceof Error) {
    const wrapped = /^MCP_CALL_FAILED: ([\s\S]*)$/.exec(error.message);
    if (wrapped?.[1]) return new Error(wrapped[1]);
    return error;
  }
  return new Error('MCP_CALL_FAILED');
}

function defaultSleep(ms: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.reject(new Error('CANCELLED'));
  return new Promise((resolve, reject) => {
    const timer = setTimeout(resolve, ms);
    signal.addEventListener('abort', () => {
      clearTimeout(timer);
      reject(new Error('CANCELLED'));
    }, { once: true });
  });
}

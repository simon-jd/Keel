import type { Pool, PoolClient } from 'pg';
import type { TokenCipher } from 'oauth';
import { canonical } from 'runtime/actions';
import type { TaskStatus } from './protocol.js';

export interface TaskPayload {
  args: Record<string, unknown>;
  inputRequests: Record<string, unknown>;
  inputResponses: Record<string, unknown>;
  pollIntervalMs: number;
  posted?: unknown;
}

export interface TaskRow {
  task_id: string;
  tenant_id: string;
  server_name: string;
  tool: string;
  action_key: string | null;
  args_hash: string;
  status: TaskStatus;
  effect: 'pending' | 'claimed' | 'calling' | 'posted' | 'done';
  payload: Buffer;
  result: Buffer | null;
  created_at: Date;
  updated_at: Date;
  ttl_ms: string | number;
  owner: string | null;
}

/** Production waits out a 10s provider call plus one second. Tests use one second so a stopped lease is visible quickly. */
export function effectUnknownMs(): number {
  return process.env['HOLDFAST_TASK_TEST'] === '1' ? 1000 : 11000;
}

/** The owner predicate is dropped only for the named test mutation. Every other process keeps the fence. */
export function ownerFenceOn(): boolean {
  return !(process.env['HOLDFAST_TASK_TEST'] === '1' && process.env['HOLDFAST_MUTATION'] === 'no_owner_fence');
}

export function leaseDisabled(): boolean {
  return process.env['HOLDFAST_TASK_TEST'] === '1' && process.env['HOLDFAST_MUTATION'] === 'disable_lease';
}

export function reclaimSideEffect(): boolean {
  return process.env['HOLDFAST_TASK_TEST'] === '1' && process.env['HOLDFAST_MUTATION'] === 'reclaim_stale_side_effect';
}

const ACTIVE = `status IN ('working','input_required')`;

export class TaskStore {
  constructor(private readonly pool: Pool, private readonly cipher: TokenCipher) {}

  encode(tenantId: string, taskId: string, payload: TaskPayload): Buffer {
    const body: Record<string, unknown> = {
      args: payload.args,
      inputRequests: payload.inputRequests,
      inputResponses: payload.inputResponses,
      pollIntervalMs: payload.pollIntervalMs,
    };
    if (Object.prototype.hasOwnProperty.call(payload, 'posted')) body['posted'] = payload.posted;
    return this.cipher.encrypt(canonical(body), ['mcp-task', tenantId, taskId, 'payload']);
  }

  decode(tenantId: string, taskId: string, payload: Buffer): TaskPayload {
    const parsed = JSON.parse(this.cipher.decrypt(payload, ['mcp-task', tenantId, taskId, 'payload'])) as Partial<TaskPayload>;
    const body: TaskPayload = {
      args: parsed.args ?? {},
      inputRequests: parsed.inputRequests ?? {},
      inputResponses: parsed.inputResponses ?? {},
      pollIntervalMs: typeof parsed.pollIntervalMs === 'number' ? parsed.pollIntervalMs : 500,
    };
    if (Object.prototype.hasOwnProperty.call(parsed, 'posted') && parsed.posted !== undefined) body.posted = parsed.posted;
    return body;
  }

  encodeResult(tenantId: string, taskId: string, value: unknown): Buffer {
    return this.cipher.encrypt(canonical(value), ['mcp-task', tenantId, taskId, 'result']);
  }

  decodeResult(tenantId: string, taskId: string, value: Buffer): unknown {
    return JSON.parse(this.cipher.decrypt(value, ['mcp-task', tenantId, taskId, 'result'])) as unknown;
  }

  async insert(row: {
    taskId: string; tenantId: string; serverName: string; tool: string; actionKey: string | null;
    argsHash: string; payload: Buffer; ttlMs: number;
  }): Promise<string | undefined> {
    const inserted = await this.pool.query<{ task_id: string }>(
      `INSERT INTO mcp_task_server
        (task_id, tenant_id, server_name, tool, action_key, args_hash, status, effect, payload, ttl_ms)
       VALUES ($1,$2,$3,$4,$5,$6,'working','pending',$7,$8)
       ON CONFLICT DO NOTHING RETURNING task_id`,
      [row.taskId, row.tenantId, row.serverName, row.tool, row.actionKey, row.argsHash, row.payload, row.ttlMs],
    );
    return inserted.rows[0]?.task_id;
  }

  async byAction(tenantId: string, actionKey: string): Promise<string | undefined> {
    const found = await this.pool.query<{ task_id: string }>(
      `SELECT task_id FROM mcp_task_server WHERE tenant_id = $1 AND action_key = $2`,
      [tenantId, actionKey],
    );
    return found.rows[0]?.task_id;
  }

  async read(taskId: string): Promise<TaskRow | undefined> {
    const result = await this.pool.query<TaskRow>(`SELECT * FROM mcp_task_server WHERE task_id = $1`, [taskId]);
    return result.rows[0];
  }

  async readTenant(tenantId: string, taskId: string): Promise<(TaskRow & { lease_expired: boolean }) | undefined> {
    const result = await this.pool.query<TaskRow & { lease_expired: boolean }>(
      `SELECT *, (updated_at < now() - ($3::bigint * interval '1 millisecond')) AS lease_expired
       FROM mcp_task_server WHERE task_id = $1 AND tenant_id = $2`,
      [taskId, tenantId, effectUnknownMs()],
    );
    return result.rows[0];
  }

  async cancel(taskId: string, tenantId: string): Promise<number> {
    const result = await this.pool.query(
      `UPDATE mcp_task_server SET status = 'cancelled', updated_at = now()
       WHERE task_id = $1 AND tenant_id = $2 AND status IN ('working','input_required')`,
      [taskId, tenantId],
    );
    return result.rowCount ?? 0;
  }

  async claim(taskId: string, owner: string): Promise<boolean> {
    const result = await this.pool.query(
      `UPDATE mcp_task_server SET effect = 'claimed', owner = $2, updated_at = now()
       WHERE task_id = $1 AND effect = 'pending' AND status = 'working'
       RETURNING task_id`,
      [taskId, owner],
    );
    return (result.rowCount ?? 0) > 0;
  }

  async renew(taskId: string, owner: string): Promise<number> {
    const result = await this.pool.query(
      `UPDATE mcp_task_server SET updated_at = now()
       WHERE task_id = $1 AND effect IN ('claimed','calling','posted') AND ${ACTIVE}
         AND ($2::boolean IS FALSE OR owner = $3)`,
      [taskId, ownerFenceOn(), owner],
    );
    return result.rowCount ?? 0;
  }

  async writeInput(taskId: string, owner: string, payload: Buffer): Promise<number> {
    const result = await this.pool.query(
      `UPDATE mcp_task_server SET status = 'input_required', payload = $2, updated_at = now()
       WHERE task_id = $1 AND effect = 'claimed' AND ${ACTIVE}
         AND ($3::boolean IS FALSE OR owner = $4)`,
      [taskId, payload, ownerFenceOn(), owner],
    );
    return result.rowCount ?? 0;
  }

  async beginCall(taskId: string, owner: string): Promise<number> {
    const result = await this.pool.query(
      `UPDATE mcp_task_server SET effect = 'calling', updated_at = now()
       WHERE task_id = $1 AND effect = 'claimed' AND ${ACTIVE}
         AND ($2::boolean IS FALSE OR owner = $3)
       RETURNING task_id`,
      [taskId, ownerFenceOn(), owner],
    );
    return result.rowCount ?? 0;
  }

  /** No status guard: a cancel during the POST leaves status cancelled and still keeps the receipt. */
  async commitPosted(taskId: string, owner: string, payload: Buffer): Promise<number> {
    const result = await this.pool.query(
      `UPDATE mcp_task_server SET effect = 'posted', payload = $2, updated_at = now()
       WHERE task_id = $1 AND effect = 'calling' AND ($3::boolean IS FALSE OR owner = $4)`,
      [taskId, payload, ownerFenceOn(), owner],
    );
    return result.rowCount ?? 0;
  }

  async complete(taskId: string, owner: string, resultBytes: Buffer): Promise<number> {
    const result = await this.pool.query(
      `UPDATE mcp_task_server SET status = 'completed', effect = 'done', result = $2, updated_at = now()
       WHERE task_id = $1 AND ${ACTIVE} AND ($3::boolean IS FALSE OR owner = $4)`,
      [taskId, resultBytes, ownerFenceOn(), owner],
    );
    return result.rowCount ?? 0;
  }

  async fail(taskId: string, owner: string, payload: Buffer, resultBytes: Buffer): Promise<number> {
    const result = await this.pool.query(
      `UPDATE mcp_task_server SET status = 'failed', effect = 'done', payload = $2, result = $3, updated_at = now()
       WHERE task_id = $1 AND ${ACTIVE} AND ($4::boolean IS FALSE OR owner = $5)`,
      [taskId, payload, resultBytes, ownerFenceOn(), owner],
    );
    return result.rowCount ?? 0;
  }

  async takeover(taskId: string, tenantId: string, owner: string): Promise<{ effect: TaskRow['effect'] } | undefined> {
    const result = await this.pool.query<{ effect: TaskRow['effect'] }>(
      `UPDATE mcp_task_server SET updated_at = now(), owner = $3
       WHERE task_id = $1 AND tenant_id = $2 AND effect IN ('claimed','posted') AND ${ACTIVE}
         AND updated_at < now() - ($4::bigint * interval '1 millisecond')
       RETURNING effect`,
      [taskId, tenantId, owner, effectUnknownMs()],
    );
    return result.rows[0];
  }

  /** One statement: an expired read-only calling row becomes claimed under the new owner. */
  async reclaimReadonly(taskId: string, tenantId: string, owner: string): Promise<boolean> {
    const result = await this.pool.query(
      `UPDATE mcp_task_server SET effect = 'claimed', owner = $3, updated_at = now()
       WHERE task_id = $1 AND tenant_id = $2 AND action_key IS NULL AND effect = 'calling' AND ${ACTIVE}
         AND updated_at < now() - ($4::bigint * interval '1 millisecond')
       RETURNING task_id`,
      [taskId, tenantId, owner, effectUnknownMs()],
    );
    return (result.rowCount ?? 0) > 0;
  }

  async reclaimSide(taskId: string, tenantId: string, owner: string): Promise<boolean> {
    const result = await this.pool.query(
      `UPDATE mcp_task_server SET effect = 'claimed', owner = $3, updated_at = now()
       WHERE task_id = $1 AND tenant_id = $2 AND action_key IS NOT NULL AND effect = 'calling' AND ${ACTIVE}
         AND updated_at < now() - ($4::bigint * interval '1 millisecond')
       RETURNING task_id`,
      [taskId, tenantId, owner, effectUnknownMs()],
    );
    return (result.rowCount ?? 0) > 0;
  }

  async ttlCandidates(): Promise<{ task_id: string; tenant_id: string }[]> {
    const result = await this.pool.query<{ task_id: string; tenant_id: string }>(
      `SELECT task_id, tenant_id FROM mcp_task_server
       WHERE effect IN ('pending','claimed') AND ${ACTIVE}
         AND created_at + (ttl_ms * interval '1 millisecond') < now()`,
    );
    return result.rows;
  }

  async expire(taskId: string, resultBytes: Buffer): Promise<void> {
    await this.pool.query(
      `UPDATE mcp_task_server SET status = 'failed', effect = 'done', result = $2, updated_at = now()
       WHERE task_id = $1 AND effect IN ('pending','claimed') AND ${ACTIVE}
         AND created_at + (ttl_ms * interval '1 millisecond') < now()`,
      [taskId, resultBytes],
    );
  }

  async withLockedRow<T>(tenantId: string, taskId: string, body: (client: PoolClient, row: TaskRow | undefined) => Promise<T>): Promise<T> {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      const selected = await client.query<TaskRow>(
        `SELECT * FROM mcp_task_server WHERE task_id = $1 AND tenant_id = $2 FOR UPDATE`,
        [taskId, tenantId],
      );
      const value = await body(client, selected.rows[0]);
      await client.query('COMMIT');
      return value;
    } catch (error) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw error;
    } finally {
      client.release();
    }
  }
}



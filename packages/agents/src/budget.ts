import type { Client } from 'pg';
import { failpoint } from 'runtime/failpoints';
import { insertRunEvents, type EventInput } from 'runtime/store';
import type { Budget } from 'runtime/types';
import type { SpawnResult } from './spawn.js';

export const reserveStrategy = {
  async lock(client: Client, parentRunId: string): Promise<void> {
    await client.query('SELECT run_id FROM run_budgets WHERE run_id = $1 FOR UPDATE', [parentRunId]);
  },
  async reserve(client: Client, parentRunId: string, grant: Budget): Promise<boolean> {
    const updated = await client.query(
      `UPDATE run_budgets SET reserved_json = jsonb_build_object(
         'modelCalls', (reserved_json->>'modelCalls')::int + $2,
         'toolCalls', (reserved_json->>'toolCalls')::int + $3)
       WHERE run_id = $1
         AND (used_json->>'modelCalls')::int + (reserved_json->>'modelCalls')::int + $2 <= (limit_json->>'modelCalls')::int
         AND (used_json->>'toolCalls')::int + (reserved_json->>'toolCalls')::int + $3 <= (limit_json->>'toolCalls')::int
       RETURNING reserved_json`,
      [parentRunId, grant.modelCalls, grant.toolCalls],
    );
    return updated.rows.length > 0;
  },
};

type SettleSpec = {
  parentRunId: string;
  childRunId: string;
  spawnKey: string;
  grant: Budget;
  force: boolean;
  result: SpawnResult;
  stop: EventInput[];
};

const TERMINAL = new Set(['DONE', 'FAILED', 'BUDGET_EXCEEDED']);

function counters(value: Partial<Budget> | undefined): Budget {
  return { modelCalls: Number(value?.modelCalls ?? 0), toolCalls: Number(value?.toolCalls ?? 0) };
}

function taintedOf(checkpoint: { session?: { provenanceIndex?: { freeText?: unknown[]; freeIds?: unknown[] } }; security?: { observed?: boolean } }): boolean {
  const index = checkpoint.session?.provenanceIndex;
  return checkpoint.security?.observed === true || (index?.freeText?.length ?? 0) > 0 || (index?.freeIds?.length ?? 0) > 0;
}

export async function settleChild(client: Client, spec: SettleSpec): Promise<SpawnResult | 'not_terminal' | 'needs_approval'> {
  failpoint('before_settle');
  await client.query('BEGIN');
  try {
    await client.query('SELECT run_id FROM run_budgets WHERE run_id = $1 FOR UPDATE', [spec.parentRunId]);
    const existing = await client.query<{ payload_json: { result: SpawnResult } }>(
      `SELECT payload_json FROM run_events WHERE run_id = $1 AND type = 'subagent_settled' AND payload_json->>'spawnKey' = $2`,
      [spec.parentRunId, spec.spawnKey],
    );
    const stored = existing.rows[0];
    if (stored) {
      await client.query('ROLLBACK');
      return stored.payload_json.result;
    }
    const child = await client.query<{ status: string; budget_json: { used?: Budget; session?: { provenanceIndex?: { freeText?: unknown[]; freeIds?: unknown[] } }; security?: { observed?: boolean } } }>(
      'SELECT status, budget_json FROM runs WHERE id = $1',
      [spec.childRunId],
    );
    const status = child.rows[0]?.status ?? '';
    const checkpoint = child.rows[0]?.budget_json ?? {};
    const terminal = TERMINAL.has(status);
    if (!terminal && !spec.force) {
      await client.query('ROLLBACK');
      return status === 'NEEDS_APPROVAL' ? 'needs_approval' : 'not_terminal';
    }
    const tainted = taintedOf(checkpoint);
    if (spec.force && !terminal) {
      const descendants = await client.query<{ id: string }>(
        `WITH RECURSIVE tree AS (
           SELECT id, status FROM runs WHERE id = $1
           UNION ALL
           SELECT r.id, r.status FROM runs r JOIN tree ON r.parent_run_id = tree.id
         )
         SELECT id FROM tree WHERE status NOT IN ('DONE', 'FAILED', 'BUDGET_EXCEEDED')`,
        [spec.childRunId],
      );
      for (const row of descendants.rows) {
        await client.query(
          `UPDATE runs SET status = 'FAILED',
             budget_json = jsonb_set(budget_json, '{result}', jsonb_build_object(
               'status', 'FAILED', 'errorCode', 'CANCELLED', 'budget', COALESCE(budget_json->'used', '{"modelCalls":0,"toolCalls":0}'::jsonb)
             ), true)
           WHERE id = $1 AND status NOT IN ('DONE', 'FAILED', 'BUDGET_EXCEEDED')`,
          [row.id],
        );
      }
    }
    const budgets = await client.query<{ used_json: Budget; reserved_json: Budget }>('SELECT used_json, reserved_json FROM run_budgets WHERE run_id = $1', [spec.childRunId]);
    const used = counters(budgets.rows[0]?.used_json);
    const reserved = counters(budgets.rows[0]?.reserved_json);
    const actual = {
      modelCalls: Math.min(used.modelCalls + reserved.modelCalls, spec.grant.modelCalls),
      toolCalls: Math.min(used.toolCalls + reserved.toolCalls, spec.grant.toolCalls),
    };
    const charged = await client.query(
      `UPDATE run_budgets SET
         used_json = jsonb_build_object('modelCalls', (used_json->>'modelCalls')::int + $2, 'toolCalls', (used_json->>'toolCalls')::int + $3),
         reserved_json = jsonb_build_object('modelCalls', (reserved_json->>'modelCalls')::int - $4, 'toolCalls', (reserved_json->>'toolCalls')::int - $5)
       WHERE run_id = $1 RETURNING run_id`,
      [spec.parentRunId, actual.modelCalls, actual.toolCalls, spec.grant.modelCalls, spec.grant.toolCalls],
    );
    if (charged.rows.length === 0) throw new Error('BUDGET_ROW_REFUSED');
    await insertRunEvents(client, spec.parentRunId, [
      { type: 'subagent_settled', payload: { spawnKey: spec.spawnKey, childRunId: spec.childRunId, grant: spec.grant, charged: actual, tainted, result: spec.result } },
      ...spec.stop,
    ]);
    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    throw error;
  }
  failpoint('after_settle');
  return spec.result;
}

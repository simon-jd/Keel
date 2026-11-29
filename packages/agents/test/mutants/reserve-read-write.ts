import type { Client } from 'pg';
import type { Budget } from 'runtime/types';
import { reserveStrategy } from '../../src/budget.js';

function counters(value: Budget): Budget {
  return { modelCalls: Number(value.modelCalls), toolCalls: Number(value.toolCalls) };
}

/** Lost-update reserve: no row lock, limit checked on a stale read, absolute write. */
reserveStrategy.lock = async () => {};
reserveStrategy.reserve = async (client: Client, parentRunId: string, grant: Budget): Promise<boolean> => {
  const found = await client.query<{ used_json: Budget; reserved_json: Budget; limit_json: Budget }>(
    'SELECT used_json, reserved_json, limit_json FROM run_budgets WHERE run_id=$1',
    [parentRunId],
  );
  const row = found.rows[0];
  if (!row) return false;
  const used = counters(row.used_json);
  const reserved = counters(row.reserved_json);
  const limit = counters(row.limit_json);
  if (used.modelCalls + reserved.modelCalls + grant.modelCalls > limit.modelCalls) return false;
  if (used.toolCalls + reserved.toolCalls + grant.toolCalls > limit.toolCalls) return false;
  await client.query(
    `UPDATE run_budgets SET reserved_json = jsonb_build_object('modelCalls', $2::int, 'toolCalls', $3::int) WHERE run_id=$1`,
    [parentRunId, reserved.modelCalls + grant.modelCalls, reserved.toolCalls + grant.toolCalls],
  );
  return true;
};

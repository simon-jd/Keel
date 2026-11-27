import { readdir, readFile } from 'node:fs/promises';
import { Client } from 'pg';
import { postgres } from './postgres.js';
import { PostgresStore } from '../src/store.js';

/** 0001–0005 plus effect_counter. Legacy database() stays on 0001. */
export async function harnessDatabase(purpose: string) {
  const container = await postgres(purpose);
  const url = container.getConnectionUri();
  const client = new Client({ connectionString: url });
  await client.connect();
  const dir = new URL('../../db/migrations/', import.meta.url);
  const names = (await readdir(dir)).filter(name => /^\d{4}_.*\.up\.sql$/.test(name)).sort();
  for (const name of names) {
    if (name >= '0006') continue;
    await client.query(await readFile(new URL(name, dir), 'utf8'));
  }
  await client.query('CREATE TABLE effect_counter (action_key text PRIMARY KEY, n integer NOT NULL)');
  const events = async (runId: string) => (await client.query<{ seq: string; type: string; payload_json: Record<string, unknown> }>('SELECT seq, type, payload_json FROM run_events WHERE run_id=$1 ORDER BY seq', [runId])).rows
    .map(row => ({ seq: Number(row.seq), type: row.type, payload: row.payload_json }));
  const hookRows = async (runId: string, event?: string) => (await events(runId)).filter(row => row.type === 'hook' && (event === undefined || row.payload.event === event));
  const actionRows = async (runId: string) => (await client.query('SELECT * FROM actions WHERE run_id=$1', [runId])).rows as { action_key: string; status: string; result_json: unknown; args_hash: string; tool: string }[];
  const checkpointOf = async (runId: string) => (await client.query<{ budget_json: Record<string, unknown> }>('SELECT budget_json FROM runs WHERE id=$1', [runId])).rows[0]?.budget_json;
  const budgetOf = async (runId: string) => (await client.query('SELECT limit_json, used_json, reserved_json FROM run_budgets WHERE run_id=$1', [runId])).rows[0] as { limit_json: { modelCalls: number; toolCalls: number }; used_json: { modelCalls: number; toolCalls: number }; reserved_json: { modelCalls: number; toolCalls: number } } | undefined;
  const effectSum = async (runId: string) => Number((await client.query<{ n: string }>('SELECT COALESCE(SUM(n),0)::text AS n FROM effect_counter WHERE action_key LIKE $1', [`${runId}:%`])).rows[0]!.n);
  const runRow = async (runId: string) => (await client.query('SELECT mode, profile, profile_sha256, status FROM runs WHERE id=$1', [runId])).rows[0] as { mode: string; profile: string | null; profile_sha256: string | null; status: string } | undefined;
  return { container, client, url, store: new PostgresStore(url), events, hookRows, actionRows, checkpointOf, budgetOf, effectSum, runRow };
}

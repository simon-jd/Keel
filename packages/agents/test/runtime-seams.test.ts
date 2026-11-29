import { randomUUID } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Client } from 'pg';
import { afterAll, beforeAll, expect, test } from 'vitest';
import { z } from 'zod';
import { createHarness } from 'runtime/kernel';
import { cancelFrame, toolFrame } from 'runtime/frames';
import { insertRunEvents } from 'runtime/store';
import { defineTool } from 'runtime/tools';
import type { Profile } from 'runtime/profiles';
import { harnessDatabase } from '../../runtime/test/harnessDb.js';
import { profile, TENANT } from './support.js';

let db: Awaited<ReturnType<typeof harnessDatabase>>;
const seen: { runId: string; seq: number; toolCallId: string }[] = [];

beforeAll(async () => { db = await harnessDatabase('agents-seams'); });
afterAll(async () => { await db?.client.end(); await db?.container.stop(); });

function harness(model: ConstructorParameters<typeof Object>[0], tools: ReturnType<typeof defineTool>[] = [], extensions: { name: string; internalTools: () => ReturnType<typeof defineTool>[] }[] = [], budget?: Profile['budget']) {
  return createHarness({
    profile: profile({ ...(budget ? { budget } : {}) }),
    store: db.store,
    model: model as import('models/types').ModelClient,
    tools,
    extensions,
  });
}

test('reserved equal to the remaining budget refuses the next model call', async () => {
  const runId = randomUUID();
  const log = join(tmpdir(), `seam-a-${runId}`);
  await writeFile(log, '');
  const model = { async *stream(_req: unknown, opts: { run_id?: string; call_id?: string }) { const { appendFileSync } = await import('node:fs'); appendFileSync(log, `${opts.run_id} ${opts.call_id}\n`); yield { text: 'done' }; } };
  const first = await harness(model).run(runId, { tenantId: TENANT, input: 'go', model: 'stub-model', capabilities: [] });
  expect(first.status).toBe('DONE');
  const before = await readFile(log, 'utf8');
  await db.client.query(`UPDATE runs SET status='RUNNING', budget_json = budget_json - 'result' WHERE id=$1`, [runId]);
  await db.client.query(`UPDATE run_budgets SET reserved_json = jsonb_build_object('modelCalls', (limit_json->>'modelCalls')::int - (used_json->>'modelCalls')::int, 'toolCalls', 0) WHERE run_id=$1`, [runId]);
  const second = await harness(model).resume(runId);
  expect(second).toMatchObject({ status: 'BUDGET_EXCEEDED', errorCode: 'BUDGET_EXCEEDED' });
  expect(await readFile(log, 'utf8')).toBe(before);
});

test('reserved equal to the limit makes the next save return STORE_ERROR', async () => {
  const runId = randomUUID();
  let snapshot: { used_json: unknown; reserved_json: unknown } | undefined;
  const poke = defineTool({
    name: 'poke', description: 'poke', schema: z.object({}).strict(), sideEffect: false,
    async run() {
      await db.client.query(`UPDATE run_budgets SET reserved_json = limit_json WHERE run_id=$1`, [runId]);
      snapshot = (await db.client.query('SELECT used_json, reserved_json FROM run_budgets WHERE run_id=$1', [runId])).rows[0];
      return { poked: true };
    },
  });
  const model = {
    async *stream() {
      yield { toolCalls: [{ id: 'p', name: 'poke', args: {} }] };
    },
  };
  const result = await createHarness({
    profile: profile(), store: db.store, model, tools: [],
    extensions: [{ name: 'poke', internalTools: () => [poke] }],
  }).run(runId, { tenantId: TENANT, input: 'go', model: 'stub-model', capabilities: [] });
  expect(result).toMatchObject({ status: 'FAILED', errorCode: 'STORE_ERROR' });
  const after = (await db.client.query('SELECT used_json, reserved_json FROM run_budgets WHERE run_id=$1', [runId])).rows[0];
  expect(after).toEqual(snapshot);
});

test('internal tools see the tool frame on both paths', async () => {
  seen.length = 0;
  const capture = (name: string, sideEffect: boolean) => defineTool({
    name, description: name, schema: z.object({}).strict(), sideEffect,
    async run() { const frame = toolFrame.getStore(); if (frame) seen.push(frame); return { ok: true }; },
  });
  const model = { calls: 0, async *stream() { this.calls += 1; if (this.calls === 1) yield { toolCalls: [{ id: 'c-reserve', name: 'mark', args: {} }, { id: 'c-free', name: 'peek', args: {} }] }; else yield { text: 'done' }; } };
  const runId = randomUUID();
  const result = await createHarness({
    profile: profile(), store: db.store, model, tools: [],
    extensions: [{ name: 'frames', internalTools: () => [capture('mark', true), capture('peek', false)] }],
  }).run(runId, { tenantId: TENANT, input: 'go', model: 'stub-model', capabilities: [] });
  expect(result.status).toBe('DONE');
  expect(seen).toEqual([{ runId, seq: 1, toolCallId: 'c-reserve' }, { runId, seq: 2, toolCallId: 'c-free' }]);
});

test('cancelFrame aborts a running harness', async () => {
  const runId = randomUUID();
  const ctrl = new AbortController();
  const model = { async *stream(_req: unknown, opts: { signal: AbortSignal }) { await new Promise((_resolve, reject) => { const timer = setTimeout(() => reject(new Error('hung')), 5_000); opts.signal.addEventListener('abort', () => { clearTimeout(timer); reject(new Error('aborted')); }); }); } };
  const pending = cancelFrame.run(ctrl.signal, () => createHarness({ profile: profile(), store: db.store, model, tools: [] }).run(runId, { tenantId: TENANT, input: 'go', model: 'stub-model', capabilities: [] }));
  setTimeout(() => ctrl.abort(), 50);
  const started = Date.now();
  const result = await pending;
  expect(Date.now() - started).toBeLessThan(2_000);
  expect(result).toMatchObject({ status: 'FAILED', errorCode: 'CANCELLED' });
});

test('spawn and settle event inserts wait for the per-run event lock the evidence store holds', async () => {
  const runId = randomUUID();
  await db.client.query(`INSERT INTO runs (id, tenant_id, status, budget_json, mode) VALUES ($1, $2, 'RUNNING', '{}'::jsonb, 'loop')`, [runId, TENANT]);
  const holder = new Client({ connectionString: db.url });
  const writer = new Client({ connectionString: db.url });
  await holder.connect();
  await writer.connect();
  try {
    const pid = (await writer.query<{ pid: number }>('SELECT pg_backend_pid() AS pid')).rows[0]!.pid;
    await holder.query('BEGIN');
    await holder.query("SELECT pg_advisory_xact_lock(hashtext('holdfast-run-events'), hashtext($1))", [runId]);
    await holder.query(`INSERT INTO run_events (run_id, seq, type, payload_json) VALUES ($1, 1, 'evidence', '{}'::jsonb)`, [runId]);
    await writer.query('BEGIN');
    let settled = false;
    const inserting = insertRunEvents(writer, runId, [{ type: 'subagent_settled', payload: {} }]).finally(() => { settled = true; });
    inserting.catch(() => {});
    let waitEvent: string | undefined;
    for (let i = 0; i < 100 && waitEvent !== 'advisory'; i++) {
      await new Promise(resolve => setTimeout(resolve, 20));
      waitEvent = (await db.client.query<{ wait_event: string | null }>("SELECT wait_event FROM pg_stat_activity WHERE pid = $1 AND wait_event_type = 'Lock'", [pid])).rows[0]?.wait_event ?? undefined;
    }
    // Without the lock the insert computes seq 1 from the committed rows and waits on the holder's row instead.
    expect(waitEvent).toBe('advisory');
    expect(settled).toBe(false);
    await holder.query('COMMIT');
    expect(await inserting).toBe(2);
    await writer.query('COMMIT');
    expect((await db.events(runId)).map(row => [row.seq, row.type])).toEqual([[1, 'evidence'], [2, 'subagent_settled']]);
  } finally {
    await holder.query('ROLLBACK').catch(() => {});
    await writer.query('ROLLBACK').catch(() => {});
    await holder.end();
    await writer.end();
  }
});

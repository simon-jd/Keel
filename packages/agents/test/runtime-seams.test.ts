import { randomUUID } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, expect, test } from 'vitest';
import { z } from 'zod';
import { createHarness } from 'runtime/kernel';
import { cancelFrame, toolFrame } from 'runtime/frames';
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

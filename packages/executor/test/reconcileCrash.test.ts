import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, expect, test } from 'vitest';
import { hash } from 'runtime/actions';
import { Client } from 'pg';
import { claimSendPermit, readClaim } from '../src/claims.js';
import { registerDirectRun, type SubmitRequest } from '../src/reconcile.js';
import { assigned, database, RunnerDouble } from './runnerDouble.js';

let fixture: Awaited<ReturnType<typeof database>>;
beforeAll(async () => {
  fixture = await database();
}, 120_000);
afterAll(async () => {
  await fixture?.close();
});

test.each([
  'after_pending_commit', 'after_attempt_reserved', 'before_manual_commit', 'after_reply_before_succeeded',
  'synchronized-permit'
])('a worker killed at %s preserves both independently observable ledgers', async scenario => {
  const cut = scenario === 'synchronized-permit' ? 'after_pending_commit' : scenario;
  const runId = randomUUID(), key = hash(runId), tenant = 'worker';
  const { owner, publication } = await assigned(fixture.db, tenant, 'wire-' + runId);
  const checkpoint = { version: 1, used: { modelCalls: 0, toolCalls: 0 }, pending: [], messages: [] };
  await fixture.db.query(
    "INSERT INTO runs(id,tenant_id,status,budget_json) VALUES($1,$2,'RUNNING',$3)",
    [runId, tenant, checkpoint]);
  await registerDirectRun(fixture.db, runId, owner);
  const request: SubmitRequest = {
    runId,
    actionKey: key,
    binding: owner.binding,
    expectedRevision: 1,
    timeoutMs: 60_000,
    toolKind: 'run_command',
    args: { fixture: key }
  };
  const folder = await mkdtemp(join(tmpdir(), 'hf-worker-')), state = join(folder, 'runner.json'),
    input = join(folder, 'request.json');
  const observe = () => new RunnerDouble(state);
  const events = async () =>
    (await fixture.db.query(
      'SELECT seq,type,payload_json FROM run_events WHERE run_id=$1 ORDER BY seq', [runId]))
      .rows;
  const run = async () =>
    (await fixture.db.query('SELECT status,budget_json FROM runs WHERE id=$1', [runId])).rows[0];
  const child = (mode: 'submit' | 'recover') => new Promise<
    { code: number | null; signal: string | null; out: string; err: string; pid: number | undefined }>(
      (resolve, reject) => {
        const env = { ...process.env, HF_TEST_DB: fixture.url, HOLDFAST_FAILPOINT: mode === 'submit' ? cut : '' };
        const p = spawn(
          process.execPath, ['--import', 'tsx', 'test/reconcileWorker.ts', input, mode],
          { cwd: fileURLToPath(new URL('../', import.meta.url)), env, stdio: ['ignore', 'pipe', 'pipe'] });
        let out = '', err = '';
        p.stdout.on('data', c => out += c);
        p.stderr.on('data', c => err += c);
        p.once('error', reject);
        p.once('close', (code, signal) => resolve({ code, signal, out, err, pid: p.pid }));
      });
  try {
    await writeFile(input, JSON.stringify({ request, publication, cut, state }), { mode: 0o600 });
    const killed = await child('submit');
    expect(killed, killed.err).toMatchObject({ code: null, signal: 'SIGKILL' });
    expect(JSON.parse(killed.out)).toMatchObject({ pid: killed.pid, failpoint: cut });
    const saved = (await readClaim(fixture.db, key))!, initial = observe();
    expect(saved.result_json.outcome).not.toBe('manual');
    expect(await run()).toEqual({ status: 'RUNNING', budget_json: checkpoint });
    expect(await events()).toEqual([]);
    const chain = saved.result_json.attempts, last = chain.at(-1)!;
    if (cut === 'after_pending_commit') {
      expect(last).toMatchObject({ operationId: key, phase: 'reserved', sends: 0 });
      expect(initial.starts).toHaveLength(0);
    } else if (cut === 'after_attempt_reserved') {
      expect(chain).toHaveLength(2);
      expect(chain[0]).toMatchObject(
        { proof: 'never_started', terminal: { status: 'CANCELLED', result: { never_started: true } } });
      expect(last).toMatchObject({ operationId: key + '-a2', phase: 'reserved', sends: 0 });
      expect(initial.starts.map(s => s.operationId)).toEqual([key]);
    } else {
      expect(last).toMatchObject({ operationId: key, phase: 'calling', sends: 1 });
      expect(initial.operations.get(key)?.status)
        .toBe(cut === 'before_manual_commit' ? 'UNKNOWN' : 'SUCCEEDED');
    }
    if (scenario === 'synchronized-permit') {
      const clients =
        [new Client({ connectionString: fixture.url }), new Client({ connectionString: fixture.url })];
      await Promise.all(clients.map(c => c.connect()));
      try {
        let ready = 0, release!: () => void;
        const barrier = new Promise<void>(resolve => {
          release = resolve;
        });
        const entries: number[] = [];
        const results = await Promise.allSettled(clients.map(async (db, i) => {
          const observed = (await readClaim(db, key))!;
          expect(observed).toEqual(saved);
          await claimSendPermit(
            db, observed,
            async () => {
              if (++ready === 2) release();
              await barrier;
            },
            { epoch: owner.binding.epoch, time: new Date(), renewWindow: false, replay: true, live: false });
          entries.push(i);
        }));
        expect(entries).toHaveLength(1);
        expect(results.filter(r => r.status === 'rejected')).toMatchObject([
          { reason: { message: 'reconcile_raced' } }
        ]);
        const current = (await readClaim(fixture.db, key))!.result_json;
        expect(current.rev).toBe(saved.result_json.rev + 1);
        expect(current.attempts[0]).toMatchObject({ phase: 'calling', sends: 1 });
        expect(observe().starts).toEqual([]);
      } finally {
        await Promise.all(clients.map(c => c.end()));
      }
    }
    const recovered = await child('recover');
    expect(recovered, recovered.err).toMatchObject({ code: 0, signal: null });
    const final = (await readClaim(fixture.db, key))!;
    expect(final.result_json.attempts.map(a => a.operationId)).toEqual(chain.map(a => a.operationId));
    expect(final.result_json.attempts.at(-1)!.phase).toBe('settled');
    const manual = cut === 'before_manual_commit';
    expect(final.result_json.outcome)
      .toBe(
        manual ? 'manual' :
          cut === 'after_reply_before_succeeded' ? 'receipt' :
            'resent');
    expect((await events()).map(e => e.type)).toEqual(manual ? ['reconciliation', 'waiting_approval'] : []);
    expect((await run()).status).toBe(manual ? 'NEEDS_APPROVAL' : 'RUNNING');
    const beforeReplay = observe(), stream = await events();
    expect(beforeReplay.effects).toEqual(manual ? [] : [last.operationId]);
    expect(beforeReplay.starts.map(s => s.operationId)).toEqual(chain.map(a => a.operationId));
    expect((await child('recover')).code).toBe(0);
    expect(await readClaim(fixture.db, key)).toEqual(final);
    expect(await events()).toEqual(stream);
    expect(observe().starts).toEqual(beforeReplay.starts);
  } finally {
    await rm(folder, { recursive: true, force: true });
  }
}, 45_000);

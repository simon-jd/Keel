import { spawn, execFile, type ChildProcess } from 'node:child_process';
import { promisify } from 'node:util';
import { randomUUID } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client } from 'pg';
import { setTimeout as sleep } from 'node:timers/promises';
import { appendRunEvent } from 'runtime/store';
import { afterAll, beforeAll, expect, test } from 'vitest';
import { actionKey } from 'runtime/actions';
import { AssignmentCoordinator, AssignmentReceiver, type WorkspaceOwner } from '../src/assignment.js';
import { readClaim } from '../src/claims.js';
import { scopedExplainReader, explain } from '../src/explain.js';
import { assigned, database, RunnerDouble } from './runnerDouble.js';
import { buildSession, fixtureArgs, fixtureInput, fixtureToken, toolName, type SessionFixture } from './sessionFixture.js';

let db: Awaited<ReturnType<typeof database>>;
beforeAll(async () => {
  db = await database();
}, 120_000);
afterAll(async () => {
  await db?.close();
});

async function setup(
  profile: 'C0' | 'C1', policy = false, manual = false, extra: Pick<SessionFixture,
    'transform' | 'secondCall' | 'nullResult'> = {}) {
  const directory = await mkdtemp(join(tmpdir(), 'hf-session-'));
  const tenant = 'kernel-' + randomUUID();
  const { publication } = await assigned(db.db, tenant, 'wire-' + randomUUID());
  const config: SessionFixture = { directory, publication, profile, policy, manual, ...extra };
  const file = join(directory, 'fixture.json');
  await writeFile(file, JSON.stringify(config), { mode: 0o600 });
  const worker = (mode: string, id = '', cut = '', url = db.url, started?: (child: ChildProcess) => void) =>
    new Promise<
      { signal: string | null; code: number | null; out: string; err: string; pid: number | undefined }>(
        (resolve, reject) => {
          const proc = spawn(process.execPath, ['--import', 'tsx', 'test/sessionWorker.ts', file, mode, id], {
            cwd: fileURLToPath(new URL('../', import.meta.url)),
            stdio: ['ignore', 'pipe', 'pipe'],
            env: { ...process.env, HOLDFAST_FAILPOINT: cut, HF_TEST_DB: url }
          });
          started?.(proc);
          let out = '', err = '';
          proc.stdout.on('data', c => out += c);
          proc.stderr.on('data', c => err += c);
          proc.once('error', reject);
          proc.once('close', (code, signal) => resolve({ code, signal, out, err, pid: proc.pid }));
        });
  const run = async () =>
    (await db.db.query('SELECT id,status,budget_json FROM runs WHERE tenant_id=$1', [tenant])).rows[0]!;
  const models = async () =>
    (await readFile(join(directory, 'models.jsonl'), 'utf8')).trim().split('\n').map(v => JSON.parse(v) as {
      role: string;
      content: string
    }[]);
  const events = async (id: string) =>
    (await db.db.query(
      'SELECT seq::int,type,payload_json FROM run_events WHERE run_id=$1 ORDER BY seq', [id]))
      .rows;
  const done = async (mode: string, id = '', url = db.url) => {
    const result = await worker(mode, id, '', url);
    expect(result, result.err).toMatchObject({ code: 0, signal: null });
    if (mode === 'cold') return;
    const reply = JSON.parse(result.out);
    expect(reply, JSON.stringify(reply)).toMatchObject({ status: 200 });
    return reply.body;
  };
  const killed = async (mode: string, id: string, cut: string, url = db.url) => {
    const result = await worker(mode, id, cut, url);
    expect(result, result.err + result.out).toMatchObject({ code: null, signal: 'SIGKILL' });
    expect(JSON.parse(result.out)).toMatchObject({ pid: result.pid, failpoint: cut });
  };
  return {
    config,
    tenant,
    worker,
    killed,
    done,
    run,
    models,
    events,
    runner: () => new RunnerDouble(join(directory, 'runner.json')),
    close: () => rm(directory, { recursive: true, force: true })
  };
}

test.each(
  [['C0', false], ['C1', false], ['C0', true]] as
  const)('%s cold startup finds the already consumed step, policy-only=%s', async (profile, policy) => {
    const f = await setup(profile, policy);
    try {
      let id = '';
      if (!policy) id = (await f.done('start')).runId;
      await f.killed(policy ? 'start' : 'resume', id, 'after_tool_step_commit');
      const before = await f.run();
      id = before.id;
      const key = actionKey(id, 1, toolName, fixtureArgs);
      expect(before.status).toBe('RUNNING');
      expect(before.budget_json.used).toMatchObject({ modelCalls: 1, toolCalls: 1 });
      expect(before.budget_json.pending).toEqual([]);
      const paid =
        (await db.db.query(
          "SELECT s.status,s.payload_json AS step,a.result_json AS result FROM steps s JOIN actions a ON a.run_id=s.run_id AND a.action_key=$2 WHERE s.run_id=$1 AND s.kind='tool'",
          [id, key]))
          .rows;
      expect(paid).toHaveLength(1);
      expect(paid[0].status).toBe('SUCCEEDED');
      expect(paid[0].step.result).toEqual(paid[0].result);
      expect((await readClaim(db.db, key))?.result_json.outcome).toBe('receipt');
      expect(await f.models()).toHaveLength(1);
      expect(f.runner().effects).toEqual([key]);
      await f.done('cold');
      const after = await f.run(), models = await f.models();
      expect(after).toMatchObject({ status: 'DONE', budget_json: { used: { modelCalls: 2, toolCalls: 1 } } });
      expect(models).toHaveLength(2);
      const final = models.at(-1)!;
      expect(final.filter(m => m.role === 'tool').map(m => JSON.parse(m.content))).toEqual([paid[0].result]);
      expect(final.filter(m => m.role === 'user' && m.content === 'approved once')).toHaveLength(policy ? 0 : 1);
      await f.done('cold');
      expect(await f.run()).toEqual(after);
      expect(await f.models()).toEqual(models);
      expect(f.runner().effects).toEqual([key]);
    } finally {
      await f.close();
    }
  }, 90_000);

test.each([true, false])('cold discovery of a null tool result requires its step field (present=%s)', async present => {
  const f = await setup('C0', true, false, { nullResult: true });
  try {
    await f.killed('start', '', 'after_tool_step_commit');
    const before = await f.run(), key = actionKey(before.id, 1, toolName, fixtureArgs);
    const stored = await db.db.query(
      "SELECT a.result_json IS NULL AS sql_null, s.payload_json AS step FROM actions a JOIN steps s ON s.run_id=a.run_id " +
      "WHERE a.action_key=$1 AND s.kind='tool'", [key]);
    expect(stored.rows).toMatchObject([{ sql_null: true, step: { result: null } }]);
    if (!present) await db.db.query("UPDATE steps SET payload_json=payload_json-'result' WHERE run_id=$1 AND kind='tool'", [before.id]);
    const service = await buildSession(db.url, f.config);
    try {
      await service.host.start();
      if (present) await expect.poll(async () => (await f.run()).status).toBe('DONE');
      await service.host.sweep(new AbortController().signal);
    } finally {
      await service.close();
    }
    const after = await f.run();
    expect(after.status).toBe(present ? 'DONE' : 'RUNNING');
    expect(after.budget_json.used).toEqual({ toolCalls: 1, modelCalls: present ? 2 : 1 });
    const models = await f.models();
    expect(models).toHaveLength(present ? 2 : 1);
    if (present) expect(models[1]!.filter(m => m.role === 'tool').map(m => JSON.parse(m.content))).toEqual([null]);
    expect(f.runner().effects).toEqual([key]);
  } finally {
    await f.close();
  }
}, 30_000);

test.each(['C0', 'C1'] as const)(
  '%s publishes staging and each visible manual pause atomically to an independent SSE reader',
  async profile => {
    const f = await setup(profile, false, true), api = await buildSession(db.url, f.config),
      reader = await buildSession(db.url, f.config);
    const blocker = new Client({ connectionString: db.url });
    await blocker.connect();
    const gate = 1_567_891;
    let id = '', replay: Promise<Response> | undefined;
    try {
      id = (await f.done('start')).runId;
      await f.done('resume', id);
      const original = await f.events(id), old = original.at(-1)!;
      expect(old.type).toBe('waiting_approval');
      expect(original.filter(e => e.type === 'reconciliation')).toHaveLength(1);
      // The test-only trigger waits inside the real RunSession.save transaction.
      await blocker.query(
        "CREATE OR REPLACE FUNCTION public.fixture_hold_pause() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF NEW.run_id='" +
        id + "' AND NEW.type='waiting_approval' THEN PERFORM pg_advisory_xact_lock(" + gate +
        "); END IF; RETURN NEW; END; $$");
      await blocker.query(
        'CREATE TRIGGER fixture_hold_pause BEFORE INSERT ON public.run_events FOR EACH ROW EXECUTE FUNCTION public.fixture_hold_pause()');
      await blocker.query('SELECT pg_advisory_lock($1)', [gate]);
      replay = api.request('/' + id + '/resume', 'POST', { input: 'approved once' });
      const until = Date.now() + 6000;
      while (!(await blocker.query(
        "SELECT 1 FROM pg_locks WHERE locktype='advisory' AND NOT granted AND objid=$1", [gate]))
        .rowCount) {
        if (Date.now() > until) throw Error('real pause insert did not reach barrier');
        await sleep(10);
      }
      const stage = await f.run(), partial = await f.events(id);
      expect(stage.status).toBe('NEEDS_APPROVAL');
      expect(stage.budget_json.result).toBeUndefined();
      expect(partial.at(-1)).toMatchObject({
        type: 'resume_accepted',
        payload_json: { requestId: stage.budget_json.executorStage }
      });
      const staged = partial.at(-1)!;
      const events = async (cursor: number) =>
        (await reader.request('/' + id + '/events', 'GET', undefined, { 'last-event-id': String(cursor) }));
      const stream = (await events(old.seq)).body!.getReader(), decode = new TextDecoder();
      let buffer = '';
      while (!buffer.includes('event: resume_accepted')) {
        const chunk = await stream.read();
        expect(chunk.done).toBe(false);
        buffer += decode.decode(chunk.value);
      }
      let ended = false;
      const rest = (async () => {
        for (; ;) {
          const chunk = await stream.read();
          if (chunk.done) {
            ended = true;
            return;
          }
          buffer += decode.decode(chunk.value);
        }
      })();
      await sleep(70);
      expect(ended).toBe(false);
      await blocker.query('SELECT pg_advisory_unlock($1)', [gate]);
      expect((await replay).status).toBe(200);
      await rest;
      const all = await f.events(id), last = all.at(-1)!;
      expect(last).toMatchObject({ type: 'waiting_approval', payload_json: { errorCode: 'ACTION_UNKNOWN' } });
      expect(last.payload_json.generation).not.toBe(old.payload_json.generation);
      expect((await f.run()).budget_json.executorPauseGeneration).toBe(last.payload_json.generation);
      expect(all.filter(e => e.type === 'reconciliation')).toHaveLength(1);
      expect([...buffer.matchAll(/^id: (\d+)$/gm)].map(x => Number(x[1])))
        .toEqual(all.filter(e => e.seq > old.seq).map(e => e.seq));
      expect(await (await events(staged.seq)).text()).toContain('id: ' + last.seq);
      expect(await (await events(last.seq)).text()).toBe('');
      const cancel = await reader.request('/' + id + '/cancel', 'POST');
      expect(await cancel.json()).toMatchObject({ status: 'CANCELLED' });
      const terminal = await f.run();
      await appendRunEvent(
        api.host.store.connectionString, id, 'waiting_approval', { generation: old.payload_json.generation });
      await f.done('cold');
      await f.done('cold');
      expect(await f.run()).toEqual(terminal);
      expect(await f.events(id)).toEqual(all);
      expect(await (await reader.request('/' + id)).json()).toMatchObject({ status: 'CANCELLED' });
      expect(await (await events(last.seq)).text()).toBe('');
    } finally {
      await blocker.query('SELECT pg_advisory_unlock_all()');
      await replay?.catch(() => { });
      await blocker.query('DROP TRIGGER IF EXISTS fixture_hold_pause ON public.run_events');
      await blocker.query('DROP FUNCTION IF EXISTS public.fixture_hold_pause()');
      await blocker.end();
      await api.close();
      await reader.close();
      await f.close();
    }
  },
  90_000);

test('a delayed C1 compensation cannot restore the pause over a later cancellation', async () => {
  const f = await setup('C1', false, true);
  const a = await buildSession(db.url, f.config), b = await buildSession(db.url, f.config);
  let allow!: () => void;
  const allowRestore = new Promise<void>(resolve => {
    allow = resolve;
  });
  try {
    const { runId: id } = await f.done('start');
    await f.done('resume', id);
    const original = a.host.store.withRun.bind(a.host.store);
    let visits = 0, held!: () => void;
    const compensating = new Promise<void>(resolve => {
      held = resolve;
    });
    a.host.store.withRun = async (runId, work) => {
      if (runId === id) {
        visits++;
        if (visits === 2) return undefined;  // Competing kernel owns the normal run lock.
        if (visits === 3) {
          held();
          await allowRestore;
        }
      }
      return original(runId, work);
    };
    const retry = a.request('/' + id + '/resume', 'POST', { input: 'first retry' });
    await compensating;
    const cancelled = await b.request('/' + id + '/cancel', 'POST');
    expect(await cancelled.json()).toMatchObject({ status: 'CANCELLED' });
    const snapshot = await f.run(), events = await f.events(id);
    allow();
    expect((await retry).status).toBe(409);
    expect(await f.run()).toEqual(snapshot);
    expect(await f.events(id)).toEqual(events);
    expect(await (await a.request('/' + id)).json()).toMatchObject({ status: 'CANCELLED' });
  } finally {
    allow();
    await a.close();
    await b.close();
    await f.close();
  }
}, 50_000);

// Fork the actual cancelled database under identical run, action and step IDs.
test.each(
  ['C0', 'C1'] as
  const)('%s rolls back a killed pause writer and cold-drives only the committed stage', async profile => {
    const f = await setup(profile, false, true);
    const blocker = new Client({ connectionString: db.url });
    await blocker.connect();
    const gate = 7463636;
    let child: ChildProcess | undefined;
    let replay: ReturnType<typeof f.worker> | undefined;
    try {
      const id = (await f.done('start')).runId;
      await f.done('resume', id);
      const original = await f.events(id);
      expect(original.at(-1)?.type).toBe('waiting_approval');
      await blocker.query(
        "CREATE FUNCTION fixture_kill_pause() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF NEW.run_id='" + id +
        "' AND NEW.type='waiting_approval' THEN PERFORM pg_advisory_xact_lock(" + gate +
        "); END IF; RETURN NEW; END; $$");
      await blocker.query(
        'CREATE TRIGGER fixture_kill_pause BEFORE INSERT ON public.run_events FOR EACH ROW EXECUTE FUNCTION fixture_kill_pause()');
      await blocker.query('SELECT pg_advisory_lock($1)', [gate]);
      replay = f.worker('resume', id, '', db.url, proc => {
        child = proc;
      });
      const waiting = async () =>
        (await blocker.query(
          "SELECT 1 FROM pg_locks WHERE locktype='advisory' AND NOT granted AND objid=$1", [gate]))
          .rowCount;
      const end = Date.now() + 10_000;
      while (!await waiting()) {
        if (Date.now() > end) throw Error('pause writer missed its transactional barrier');
        await sleep(15);
      }
      const stage = await f.run(), stagedEvents = await f.events(id);
      expect(stage.budget_json.result).toBeUndefined();
      expect(stagedEvents.at(-1))
        .toMatchObject({ type: 'resume_accepted', payload_json: { requestId: stage.budget_json.executorStage } });
      // The OS kills the entire API worker while the independent PostgreSQL backend
      // is still inside the waiting event INSERT. It cannot run route compensation.
      child!.kill('SIGKILL');
      expect(await replay).toMatchObject({ signal: 'SIGKILL', code: null });
      await blocker.query('SELECT pg_advisory_unlock($1)', [gate]);
      await blocker.query('DROP TRIGGER fixture_kill_pause ON public.run_events');
      expect(await f.run()).toEqual(stage);
      expect(await f.events(id)).toEqual(stagedEvents);
      await f.done('cold');
      const closed = await f.run(), all = await f.events(id);
      expect(closed.status).toBe('NEEDS_APPROVAL');
      expect(closed.budget_json.result).toMatchObject({ errorCode: 'ACTION_UNKNOWN' });
      expect(all.slice(0, stagedEvents.length)).toEqual(stagedEvents);
      expect(all.slice(stagedEvents.length).filter(e => e.type === 'waiting_approval')).toHaveLength(1);
      expect(all.at(-1)).toMatchObject({
        type: 'waiting_approval',
        payload_json: { generation: closed.budget_json.executorPauseGeneration }
      });
      expect(all.filter(e => e.type === 'reconciliation')).toHaveLength(1);
      await f.done('cold');
      expect(await f.run()).toEqual(closed);
      expect(await f.events(id)).toEqual(all);
    } finally {
      child?.kill('SIGKILL');
      await blocker.query('SELECT pg_advisory_unlock_all()');
      await replay?.catch(() => { });
      await blocker.query('DROP TRIGGER IF EXISTS fixture_kill_pause ON public.run_events');
      await blocker.query('DROP FUNCTION IF EXISTS fixture_kill_pause()');
      await blocker.end();
      await f.close();
    }
  }, 90_000);

// pg_dump streams one consistent snapshot into a second private fixture DB.
async function forkDatabase(directory: string) {
  const name = 'hf_fork_' + randomUUID().replaceAll('-', ''), url = new URL(db.url);
  const exec = promisify(execFile), dump = join(directory, 'cancelled.dump');
  const env = {
    ...process.env,
    PGHOST: url.hostname,
    PGPORT: url.port,
    PGUSER: decodeURIComponent(url.username),
    PGPASSWORD: decodeURIComponent(url.password)
  };
  await exec(
    'pg_dump',
    ['--format=custom', '--no-owner', '--no-acl', '--file', dump, '--dbname', url.pathname.slice(1)], { env });
  await db.db.query('CREATE DATABASE ' + name);
  const drop = () => db.db.query('DROP DATABASE ' + name + ' WITH (FORCE)');
  try {
    await exec('pg_restore', ['--exit-on-error', '--no-owner', '--no-acl', '--dbname', name, dump], { env });
    url.pathname = '/' + name;
    const client = new Client({ connectionString: url.toString() });
    await client.connect();
    return {
      client,
      url: url.toString(),
      async close() {
        try {
          await client.end();
        } finally {
          await drop();
        }
      }
    };
  } catch (error) {
    await drop();
    throw error;
  }
}

test.each(['C0', 'C1'] as const)(
  '%s cancelled before its first claim survives process death inside the local decision', async profile => {
    const f = await setup(profile), api = await buildSession(db.url, f.config);
    try {
      const { runId: id } = await f.done('start');
      await f.killed('resume', id, 'after_paid_reservation');
      const key = actionKey(id, 1, toolName, fixtureArgs);
      expect(await readClaim(db.db, key)).toBeUndefined();
      const get = () => explain({ operationId: key }, { reader: scopedExplainReader(db.url, f.tenant) });
      await expect(get()).rejects.toMatchObject({ code: 'explain_unsettled' });
      const response = await api.request('/' + id + '/cancel', 'POST');
      expect(await response.json()).toMatchObject({ status: 'CANCELLED' });
      const closed = await f.run();
      expect(closed.budget_json.used.toolCalls).toBe(1);
      const original = await f.events(id);
      const legacy = await forkDatabase(f.config.directory);
      try {
        expect(
          (await legacy.client.query(
            "UPDATE run_events SET payload_json=payload_json-'protocol' WHERE run_id=$1 AND type='executor_reservation' AND payload_json->>'actionKey'=$2",
            [id, key]))
            .rowCount)
          .toBe(1);
        await f.killed('cold', '', 'before_paid_close_commit', legacy.url);
        const bare = async () =>
          (await legacy.client.query('SELECT status,result_json FROM actions WHERE action_key=$1', [key]))
            .rows[0];
        const incidents = async () =>
          (await legacy.client.query(
            "SELECT payload_json FROM run_events WHERE run_id=$1 AND type='reconciliation'", [id]))
            .rows;
        expect(await bare()).toEqual({ status: 'PENDING', result_json: null });
        expect(await incidents()).toEqual([]);
        await f.done('cold', '', legacy.url);
        const saved = await bare(), events = await incidents();
        expect(saved).toMatchObject({ status: 'UNKNOWN', result_json: { reason: 'send_history_unverifiable' } });
        expect(events).toHaveLength(1);
        for (const query of [{ operationId: key }, { sessionId: id }])
          expect(await explain(query, { reader: scopedExplainReader(legacy.url, f.tenant) }))
            .toMatchObject({ outcome: 'manual', reason: 'send_history_unverifiable' });
        await f.done('cold', '', legacy.url);
        expect(await bare()).toEqual(saved);
        expect(await incidents()).toEqual(events);
        expect(
          (await legacy.client.query('SELECT id,status,budget_json FROM runs WHERE id=$1', [id])).rows[0])
          .toEqual(closed);
        expect(
          (await legacy.client.query("SELECT status FROM steps WHERE run_id=$1 AND kind='tool'", [id])).rows)
          .toEqual([{ status: 'PENDING' }]);
      } finally {
        await legacy.close();
      }
      await f.killed('cold', '', 'before_paid_close_commit');
      expect((await db.db.query('SELECT status,result_json FROM actions WHERE action_key=$1', [key])).rows[0])
        .toEqual({ status: 'PENDING', result_json: null });
      expect(await f.events(id)).toEqual(original);
      expect(await f.run()).toEqual(closed);
      await f.done('cold');
      await f.done('cold');
      expect(await get()).toMatchObject({ outcome: 'receipt', reason: 'session_closed_before_send' });
      expect((await db.db.query("SELECT status FROM steps WHERE run_id=$1 AND kind='tool'", [id])).rows)
        .toEqual([{ status: 'FAILED' }]);
      expect(await f.run()).toEqual(closed);
      expect(f.runner().starts).toEqual([]);
      expect(f.runner().inspections).toEqual([]);
      expect(await f.models()).toHaveLength(1);
    } finally {
      await api.close();
      await f.close();
    }
  }, 70_000);

test('an orphaned event cannot settle a paid reservation without its original durable decision', async () => {
  const f = await setup('C0');
  try {
    const { runId: id } = await f.done('start');
    await f.killed('resume', id, 'after_paid_reservation');
    const key = actionKey(id, 1, toolName, fixtureArgs);
    for (const type of ['reconciliation', 'executor_local_close']) {
      await appendRunEvent(db.url, id, type, { actionKey: key, operationId: key, reason: 'fixture' });
      await expect(explain({ operationId: key }, { reader: scopedExplainReader(db.url, f.tenant) }))
        .rejects.toMatchObject({ code: 'explain_invalid_state' });
      await db.db.query('DELETE FROM run_events WHERE run_id=$1 AND type=$2', [id, type]);
    }
  } finally {
    await f.close();
  }
}, 30_000);

test.each(['C0', 'C1'] as const)(
  '%s independently resumes the paid handoff after the original and recovery processes die', async profile => {
    const f = await setup(profile);
    try {
      const { runId: id } = await f.done('start');
      await f.killed('resume', id, 'after_paid_reservation');
      await f.killed('cold', '', 'after_paid_handoff');
      const key = actionKey(id, 1, toolName, fixtureArgs);
      const bare =
        (await db.db.query('SELECT status,result_json FROM actions WHERE action_key=$1', [key])).rows[0];
      expect(bare.status).toBe('SUCCEEDED');
      expect((await f.run()).budget_json.pending[0].id).toBe('write-one');
      const calls = f.runner().starts;
      await f.done('cold');
      await f.done('cold');
      expect((await f.run()).status).toBe('DONE');
      expect((await f.models()).at(-1)!.filter(m => m.role === 'tool').map(m => JSON.parse(m.content)))
        .toEqual([bare.result_json]);
      expect(f.runner().effects).toEqual([key]);
      expect(f.runner().starts).toEqual(calls);
      expect((await f.events(id)).filter(e => e.type === 'executor_reservation')).toHaveLength(1);
    } finally {
      await f.close();
    }
  }, 60_000);

test.each(
  ['cancel', 'busy', 'incompatible'] as
  const)('a consumed step respects %s at cold kernel entry', async mode => {
    const f = await setup('C0', true), a = await buildSession(db.url, f.config),
      b = await buildSession(db.url, f.config);
    const locker = new Client({ connectionString: db.url });
    await locker.connect();
    try {
      await f.killed('start', '', 'after_tool_step_commit');
      const before = await f.run(), id = before.id;
      if (mode === 'busy') {
        await locker.query('SELECT pg_advisory_lock(hashtextextended($1,0))', [id]);
        try {
          await a.host.sweep(new AbortController().signal);
        } finally {
          await locker.query('SELECT pg_advisory_unlock_all()');
        }
        expect(await f.run()).toEqual(before);
        expect(await f.models()).toHaveLength(1);
        await f.done('cold');
        expect((await f.run()).status).toBe('DONE');
      } else if (mode === 'cancel') {
        const recipe = a.host.config.recipes.get('C0')!, drive = recipe.drive.bind(recipe);
        let entered = 0;
        recipe.drive = async (...args) => {
          entered++;
          expect(await (await b.request('/' + id + '/cancel', 'POST')).json()).toMatchObject({
            status: 'CANCELLED'
          });
          return drive(...args);
        };
        await a.host.sweep(new AbortController().signal);
        expect(entered).toBe(1);
        expect(await f.models()).toHaveLength(1);
        expect((await f.run()).budget_json.result.errorCode).toBe('CANCELLED');
      } else {
        await db.db.query(
          "UPDATE runs SET budget_json=jsonb_set(budget_json,'{fingerprint}',to_jsonb('incompatible'::text)) WHERE id=$1",
          [id]);
        await a.host.sweep(new AbortController().signal);
        await f.done('cold');
        expect(await f.models()).toHaveLength(1);
        expect((await f.run()).budget_json.result.errorCode).toBe('RUN_INPUT_MISMATCH');
        expect((await f.events(id)).filter(e => e.type === 'executor_diagnostic')).toHaveLength(1);
      }
      expect(f.runner().effects).toHaveLength(1);
    } finally {
      await locker.end();
      await a.close();
      await b.close();
      await f.close();
    }
  }, 60_000);

test.each(['recipeDigest', 'adapterVersion', 'request', 'protocol', 'source', 'unregistered-recipe'] as const)(
  'a cold paid reservation with a damaged %s gets one bound diagnostic without entering the model',
  async field => {
    const f = await setup('C0');
    try {
      const id = (await f.done('start')).runId;
      await f.killed('resume', id, 'after_paid_reservation');
      const before = await f.run();
      const key = actionKey(id, 1, toolName, fixtureArgs);
      if (field === 'unregistered-recipe') {
        await db.db.query("UPDATE executor_enrollments SET recipe='unavailable' WHERE run_id=$1", [id]);
        await db.db.query(
          "UPDATE run_events SET payload_json=jsonb_set(payload_json,'{recipe}',to_jsonb('unavailable'::text)) WHERE run_id=$1 AND type='executor_reservation'",
          [id]);
      } else {
        await db.db.query(
          "UPDATE run_events SET payload_json=payload_json-$2::text WHERE run_id=$1 AND type='executor_reservation'",
          [id, field]);
      }
      const budgets = before.budget_json.used;
      const pin = async () =>
        (await db.db.query(
          "SELECT payload_json FROM run_events WHERE run_id=$1 AND type='executor_reservation'", [id]))
          .rows;
      const damaged = await pin();
      await f.done('cold');
      const held = await f.run();
      expect(held.status).toBe('NEEDS_APPROVAL');
      expect(held.budget_json.result)
        .toMatchObject(
          { errorCode: 'ACTION_UNKNOWN', approval: { actionKey: key, tool: toolName }, budget: budgets });
      expect(held.budget_json.pending).toEqual(before.budget_json.pending);
      const stream = await f.events(id);
      expect(stream.slice(-2).map(e => e.type)).toEqual(['executor_diagnostic', 'waiting_approval']);
      expect(stream.at(-2)!.payload_json).toMatchObject({
        actionKey: key,
        reason: field === 'unregistered-recipe' ? 'recipe_unavailable' : 'invalid_paid_binding'
      });
      await f.done('cold');
      expect(await f.run()).toEqual(held);
      expect(await f.events(id)).toEqual(stream);
      expect(await pin()).toEqual(damaged);
      expect(await f.models()).toHaveLength(1);
      expect(f.runner().starts).toHaveLength(0);
      expect(await readClaim(db.db, key)).toBeUndefined();
    } finally {
      await f.close();
    }
  },
  60_000);

test('C1 preserves the PostTool transcript and later pending calls after consumption', async () => {
  const f = await setup('C1', false, false, { transform: true, secondCall: true });
  try {
    const { runId: id } = await f.done('start');
    await f.killed('resume', id, 'after_tool_step_commit');
    const before = await f.run(), delivered = { display: 'transformed by the registered hook' };
    expect(before.budget_json.pending.map((p: { id: string }) => p.id)).toEqual(['write-two']);
    const messages = () => before.budget_json.messages.filter((m: { role: string }) => m.role === 'tool');
    expect(messages().map((m: { content: string }) => JSON.parse(m.content))).toEqual([delivered]);
    const first = actionKey(id, 1, toolName, fixtureArgs);
    expect(
      (await db.db.query('SELECT result_json FROM actions WHERE action_key=$1', [first])).rows[0].result_json)
      .not.toEqual(delivered);
    await f.done('cold');
    const held = await f.run();
    expect(
      held.status,
      await readFile(join(f.config.directory, 'drives.jsonl'), 'utf8').catch(() => 'no cold drive'))
      .toBe('NEEDS_APPROVAL');
    expect(held.budget_json.used.toolCalls).toBe(1);
    expect(held.budget_json.pending[0].id).toBe('write-two');
    expect(f.runner().starts).toHaveLength(1);
    expect(await f.models()).toHaveLength(1);
  } finally {
    await f.close();
  }
}, 60_000);

test.each(
  ['C0', 'C1'] as
  const)('%s reports a changed kernel fingerprint through the mounted resume route', async profile => {
    const f = await setup(profile, false, true), service = await buildSession(db.url, f.config);
    try {
      const { runId: id } = await f.done('start');
      await f.done('resume', id);
      await db.db.query(
        "UPDATE runs SET budget_json=jsonb_set(budget_json,'{fingerprint}',to_jsonb('changed'::text)) WHERE id=$1",
        [id]);
      const response = await service.request('/' + id + '/resume', 'POST', { input: 'retry' });
      expect(response.status).toBe(409);
      const saved = await f.run();
      expect(saved.status).toBe('NEEDS_APPROVAL');
      expect(saved.budget_json.executorStage).toBeUndefined();
      expect((await f.events(id)).at(-1)).toMatchObject({ type: 'waiting_approval' });
      expect((await f.events(id)).filter(e => e.type === 'executor_diagnostic').at(-1)).toMatchObject({
        payload_json: { reason: 'RUN_INPUT_MISMATCH' }
      });
      expect(await f.models()).toHaveLength(1);
      expect(f.runner().starts).toHaveLength(1);
    } finally {
      await service.close();
      await f.close();
    }
  }, 60_000);

test('a temporarily unavailable consumed recipe remains eligible for the original kernel', async () => {
  const f = await setup('C0', true), service = await buildSession(db.url, f.config);
  const registry = new Map(service.host.config.recipes);
  const recipes = service.host.config.recipes as typeof registry;
  try {
    await f.killed('start', '', 'after_tool_step_commit');
    const before = await f.run(), stream = await f.events(before.id);
    recipes.delete('C0');
    await service.host.sweep(new AbortController().signal);
    expect(await f.run()).toEqual(before);
    expect(await f.events(before.id)).toEqual(stream);
    recipes.set('C0', registry.get('C0')!);
    await service.host.sweep(new AbortController().signal);
    expect(await f.run()).toMatchObject({ status: 'DONE', budget_json: { used: { toolCalls: 1 } } });
  } finally {
    await service.close();
    await f.close();
  }
});

test('startup serves other sessions while a cold kernel is blocked and joins it on close', async () => {
  const f = await setup('C0', true), service = await buildSession(db.url, f.config);
  const recipe = service.host.config.recipes.get('C0')!, drive = recipe.drive.bind(recipe);
  let entered!: () => void, release!: () => void;
  const blocked = new Promise<void>(resolve => { entered = resolve; });
  const gate = new Promise<void>(resolve => { release = resolve; });
  try {
    await f.killed('start', '', 'after_tool_step_commit');
    const cold = await f.run();
    let aborted = false;
    recipe.drive = async (...args) => {
      if (args[0] === cold.id) {
        entered();
        args[3].addEventListener('abort', () => { aborted = true; release(); }, { once: true });
        await gate;
      }
      return drive(...args);
    };
    const ready = service.host.start();
    await blocked;
    expect(await Promise.race([ready.then(() => 'ready'), sleep(500).then(() => 'blocked')])).toBe('ready');
    const response = await service.request('', 'POST', { agent: 'unit', profile: 'C0', input: 'Write one record' });
    expect(response.status).toBe(200);
    const { runId: other } = await response.json() as { runId: string };
    expect((await db.db.query('SELECT status FROM runs WHERE id=$1', [other])).rows[0]?.status).toBe('DONE');
    await service.host.close();
    expect(aborted).toBe(true);
  } finally {
    release();
    await service.close();
    await f.close();
  }
}, 30_000);

async function publishSuccessor(config: SessionFixture, assignmentId: string = randomUUID()) {
  const original = config.publication.assignment;
  const req = { ...original, assignmentId, receiverId: randomUUID(), expectedPriorEpoch: 1,
    binding: { ...original.binding, epoch: 2 } };
  const sha = 'c'.repeat(64), workspace = { ...config.publication.receipt.workspace, epoch: 2 };
  const receipt = { tenantId: original.binding.tenantId, runId: req.binding.runId, kind: 'workspace_stop', sha256: sha,
    objectKey: [original.binding.tenantId, req.binding.runId, sha].join('/'), byteSize: 64 };
  const result = { workspace, noActiveOperations: true, receipt };
  const coordinator = new AssignmentCoordinator(db.db, { async prepareWorkspace() { throw Error('unexpected prepare'); },
    async adoptWorkspace() { return result; } }, { async issue() { return { ...req.binding, capabilityGrant: 'fixture' }; },
    async completedOrdinary() { return { kind: 'adopted', ...result }; } }, 'fixture-successor');
  await coordinator.schedule(req, 'adopt');
  const receiver = new AssignmentReceiver(req, 'adopt');
  const publication = await coordinator.publish(req);
  await coordinator.deliver(req, async p => receiver.install(p));
  return { publication, owner: receiver.install(publication) };
}

test.each(['original', 'successor', 'uppercase-successor', 'different-uuid', 'wrong-epoch', 'wrong-workspace', 'unproven', 'changed-journal'])(
  'bare paid recovery validates the %s reconstruction against published ownership', async mode => {
    const f = await setup('C0', true), service = await buildSession(db.url, f.config);
    try {
      await f.killed('start', '', 'after_paid_reservation');
      const before = await f.run(), key = actionKey(before.id, 1, toolName, fixtureArgs);
      const original = f.config.publication.assignment;
      const uppercase = mode === 'uppercase-successor' || mode === 'different-uuid';
      const { publication, owner } = await publishSuccessor(f.config, uppercase ? randomUUID().toUpperCase() : randomUUID());
      const req = publication.assignment, adapter = service.host.adapters.get(toolName)!;
      (adapter.deps.owners as Map<string, WorkspaceOwner>).set(req.binding.workspaceId, owner);
      if (uppercase) {
        const row = await db.db.query("SELECT request, acknowledged_at FROM executor_assignments a JOIN executor_assignment_outbox o ON o.assignment_id=a.id WHERE a.id=$1", [req.assignmentId]);
        expect(row.rows[0].request.assignmentId).toBe(req.assignmentId.toUpperCase());
        expect(row.rows[0].acknowledged_at).toBeTruthy();
      }
      if (mode === 'different-uuid') await db.db.query(
        "UPDATE executor_assignments SET request=jsonb_set(request,'{assignmentId}',to_jsonb($2::text)) WHERE id=$1",
        [req.assignmentId, randomUUID()]);
      if (mode === 'unproven') await db.db.query('DELETE FROM executor_assignment_outbox WHERE assignment_id=$1', [req.assignmentId]);
      if (mode === 'changed-journal') {
        // The installed target is genuine. The claimed origin belongs to another journal.
        await db.db.query("UPDATE executor_assignments SET request=jsonb_set(request,'{journalId}',to_jsonb($2::text)) WHERE id=$1",
          [original.assignmentId, 'd'.repeat(64)]);
      }
      const reconstruct = adapter.fromPending.bind(adapter);
      adapter.fromPending = async (...args) => {
        const intent = await reconstruct(...args);
        if (mode !== 'original') intent.binding = { ...req.binding };
        if (mode === 'wrong-epoch') intent.binding.epoch++;
        if (mode === 'wrong-workspace') intent.binding.workspaceId = randomUUID();
        return intent;
      };
      await service.host.sweep(new AbortController().signal);
      const good = ['original', 'successor', 'uppercase-successor'].includes(mode);
      const runner = f.runner();
      expect((await f.run()).status).toBe(good ? 'DONE' : 'NEEDS_APPROVAL');
      expect(runner.effects).toEqual(good ? [key] : []);
      if (good) {
        expect(runner.starts).toHaveLength(1);
        expect(runner.starts[0]).toMatchObject({ operationId: key, binding: req.binding });
        expect(runner.inspections).toContain(key);
        expect((await readClaim(db.db, key))?.result_json.binding.initialAssignmentId).toBe(original.assignmentId);
        expect((await f.run()).budget_json.used.toolCalls).toBe(1);
        expect((await explain({ operationId: key }, { reader: scopedExplainReader(db.url, f.tenant) })).outcome).toBe('resent');
      } else expect(await readClaim(db.db, key)).toBeUndefined();
    } finally {
      await service.close();
      await f.close();
    }
  }, 30_000);

test('the standalone explain service serves its deployment scope after the writer exits', async () => {
  const f = await setup('C0', true);
  const directory = await mkdtemp(join(tmpdir(), 'hf-reader-')), socket = join(directory, 'reader.sock');
  const token = fixtureToken, tokenFile = join(directory, 'operator-token');
  const clientRoot = fileURLToPath(new URL('../', import.meta.url));
  const cliEnv = { PATH: process.env.PATH, HOLDFAST_EXPLAIN_SOCKET: socket, HOLDFAST_EXPLAIN_TOKEN: token };
  const readUrl = new URL(db.url);
  readUrl.searchParams.set('options', '-c default_transaction_read_only=on');
  try {
    // Each request ran in a separate writer process that has already exited.
    const a = await f.done('start'), other = await f.done('start');
    await writeFile(tokenFile, token, { mode: 0o600 });
    const reader = spawn(process.execPath, ['--import', 'tsx', 'src/cli/serveExplain.ts'], {
      cwd: clientRoot, env: { PATH: process.env.PATH, HOLDFAST_EXPLAIN_SOCKET: socket, HOLDFAST_TOKEN_FILE: tokenFile,
        HOLDFAST_EXPLAIN_TENANT: f.tenant, HOLDFAST_EXPLAIN_RUN: a.runId, HOLDFAST_DATABASE_URL: readUrl.toString() },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const ended = new Promise(resolve => reader.once('close', resolve));
    const cli = (id: string) => promisify(execFile)(process.execPath, ['--import', 'tsx', 'src/cli/explain.ts', '--session-id', id],
      { cwd: clientRoot, env: cliEnv });
    try {
      await new Promise<void>((resolve, reject) => {
        reader.stdout.once('data', chunk => String(chunk).trim() === 'ready' ? resolve() : reject(Error('invalid readiness')));
        reader.once('error', reject);
        reader.once('exit', code => reject(Error('reader exited ' + code)));
      });
      const { stdout } = await cli(a.runId);
      expect(JSON.parse(stdout)).toMatchObject({ outcome: 'receipt' });
      await expect(cli(other.runId)).rejects.toMatchObject({ code: 2 });
    } finally {
      reader.kill('SIGTERM');
      await ended;
    }
  } finally {
    await rm(directory, { recursive: true, force: true });
    await f.close();
  }
}, 30_000);

test.each(['live', 'restart', 'cancel', 'unrelated', 'manual'] as const)(
  'a second human approval after takeover retains both paid assignments (%s)', async mode => {
    const f = await setup('C0', false, false, { secondCall: true });
    try {
      const { runId: id } = await f.done('start');
      await f.killed('resume', id, 'after_paid_reservation');
      const original = f.config.publication.assignment;
      const { publication } = await publishSuccessor(f.config);
      await writeFile(join(f.config.directory, 'fixture.json'), JSON.stringify({ ...f.config, publication }));
      await f.done('cold');
      const first = actionKey(id, 1, toolName, fixtureArgs), before = await f.run();
      const next = before.budget_json.pending[0];
      expect(next.id).toBe('write-two');
      const second = actionKey(id, next.seq, next.name, next.args);
      expect(before.budget_json.result.errorCode).toBe('APPROVAL_REQUIRED');
      expect(f.runner().effects).toEqual([first]);
      const fixture = join(f.config.directory, 'fixture.json');
      if (mode === 'unrelated') {
        const foreign = await assigned(db.db, f.tenant, original.binding.runId);
        await writeFile(fixture, JSON.stringify({ ...f.config, publication: foreign.publication }));
        const reply = await f.worker('resume', id);
        expect(JSON.parse(reply.out).status).toBe(409);
        expect((await f.run()).budget_json.used.toolCalls).toBe(1);
        expect((await f.events(id)).filter(e => e.type === 'executor_reservation')).toHaveLength(1);
        expect(f.runner().effects).toEqual([first]);
        expect(await readClaim(db.db, second)).toBeUndefined();
        return;
      }
      if (mode === 'manual') {
        await writeFile(fixture, JSON.stringify({ ...f.config, publication, manual: true }));
      }
      if (mode === 'live' || mode === 'manual') await f.done('resume', id);
      else {
        await f.killed('resume', id, 'after_paid_reservation');
        if (mode === 'cancel') await f.done('cancel', id);
        await f.done('cold');
      }
      await f.done('cold');
      const events = await f.events(id), pins = events.filter(e => e.type === 'executor_reservation').map(e => e.payload_json);
      const ids = [original.assignmentId, publication.assignment.assignmentId];
      expect(pins.map(p => p.assignmentId)).toEqual(ids);
      expect(pins.map(p => p.request.binding.epoch)).toEqual([1, 2]);
      expect(pins.map(p => p.actionKey)).toEqual([first, second]);
      expect(pins.map(p => p.source.decisionId)).toEqual(events.filter(e => e.type === 'resume_accepted').map(e => e.payload_json.requestId));
      expect(new Set(pins.map(p => p.source.decisionId)).size).toBe(2);
      const effects = mode === 'cancel' || mode === 'manual' ? [first] : [first, second];
      expect(f.runner().effects).toEqual(effects);
      expect(f.runner().starts.map(s => s.binding.epoch)).toEqual(mode === 'cancel' ? [2] : [2, 2]);
      const final = await f.run();
      expect(final.budget_json.used.toolCalls).toBe(2);
      expect(mode === 'cancel' ? final.budget_json.result.errorCode : final.status).toBe(mode === 'cancel' ? 'CANCELLED' : mode === 'manual' ? 'NEEDS_APPROVAL' : 'DONE');
      const reader = scopedExplainReader(db.url, f.tenant);
      expect((await explain({ operationId: first }, { reader })).outcome).toBe('resent');
      const report = await explain({ operationId: second }, { reader });
      expect(report.outcome).toBe(mode === 'restart' ? 'resent' : mode === 'manual' ? 'manual' : 'receipt');
      if (mode === 'manual') expect(final.budget_json.result.approval.actionKey).toBe(second);
      if (mode === 'cancel') expect(report.reason).toBe('session_closed_before_send');
      else expect((await readClaim(db.db, second))?.result_json.binding.initialAssignmentId).toBe(ids[1]);
    } finally { await f.close(); }
  }, 45_000);

test('ordinary discovery skips completed history on its first page', async () => {
  const f = await setup('C0', true), service = await buildSession(db.url, f.config);
  try {
    const task = { input: fixtureInput, model: 'local', tenantId: f.tenant, capabilities: [toolName] };
    await f.killed('start', '', 'after_paid_reservation');
    const target = (await f.run()).id;
    for (let i = 1; i <= 24; i++) {
      const id = '00000000-0000-4000-a000-' + i.toString().padStart(12, '0');
      expect((await service.host.startScheduled(id, task, 'C0', new AbortController().signal)).status).toBe('DONE');
    }
    await service.host.start();
    await expect.poll(async () => (await db.db.query('SELECT status FROM runs WHERE id=$1', [target])).rows[0].status,
      { interval: 40, timeout: 3000 }).toBe('DONE');
  } finally { await service.close(); await f.close(); }
}, 45_000);

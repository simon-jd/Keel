import { randomBytes, randomUUID } from 'node:crypto';
import { Client, Pool } from 'pg';
import { AssignmentCoordinator } from '../src/assignment.js';
import { spawn } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { serveExplain } from '../src/explainHost.js';
import { beforeAll, afterAll, test, expect } from 'vitest';
import { hash } from 'runtime/actions';
import { openExecutorHost, registerDirectRun, submitOperation, recoverRun, decide, type ReconcileDeps, type SubmitRequest } from '../src/reconcile.js';
import { attempt, readClaim, validClaim, writeClaim } from '../src/claims.js';
import { ExecutorError } from '../src/fake.js';
import { createInspectOperation, explain, scopedExplainReader } from '../src/explain.js';
import { RunnerDouble, database, assigned } from './runnerDouble.js';

let fixture: Awaited<ReturnType<typeof database>>;
beforeAll(async () => {
  fixture = await database();
}, 120_000);
afterAll(async () => {
  await fixture?.close();
});

async function scenario(tenant = 'test', runId: string = randomUUID()) {
  const runner = new RunnerDouble();
  const { owner, owners, request: assignment } = await assigned(fixture.db, tenant, 'wire-' + runId);
  const cp = { version: 1, used: { modelCalls: 0, toolCalls: 0 }, pending: [], messages: [] };
  await fixture.db.query(
    "INSERT INTO runs(id,tenant_id,status,budget_json) VALUES($1,$2,'RUNNING',$3)", [runId, tenant, cp]);
  await registerDirectRun(fixture.db, runId, owner);
  const deps: ReconcileDeps = { db: fixture.db, executor: runner, owners, policyVersion: 'one' };
  const req: SubmitRequest = {
    actionKey: hash(runId),
    runId,
    binding: owner.binding,
    toolKind: 'run_command',
    args: { command: ['unit', 'ORIGINAL_ID'] },
    operationIdToken: 'ORIGINAL_ID',
    expectedRevision: 1,
    timeoutMs: 60_000
  };
  return { runId, runner, deps, req, assignment };
}

function startDirectHost(tenantId: string, deps: ReconcileDeps) {
  return openExecutorHost({
    connectionString: fixture.url, tenantId, sessionToken: 'fixture',
    recipes: new Map([['unused', { digest: 'none', async drive() { throw Error('unexpected kernel'); } }]]),
    adapters: [], direct: deps, coordinator: { async acquire() { throw Error('unexpected acquire'); },
      facts: { async inspect() { return { kind: 'unavailable' }; } } }
  });
}

test.each(['lost-request', 'lost-reply'])(
  '%s recovers without changing the original wire intent', async cut => {
    const { runId, runner, deps, req } = await scenario();
    const fail = () => {
      throw new ExecutorError('runner_start_uncertain', 'unknown');
    };
    if (cut === 'lost-request')
      runner.beforeStart = fail;
    else
      runner.afterStart = fail;
    expect(await submitOperation(req, deps)).toMatchObject({ outcome: 'pending', reason: 'start_uncertain' });
    expect(runner.operations.size).toBe(cut === 'lost-request' ? 0 : 1);
    delete runner.beforeStart;
    delete runner.afterStart;
    const [out] = await recoverRun(runId, deps);
    expect(out).toMatchObject({
      outcome: cut === 'lost-request' ? 'resent' : 'receipt',
      operationId: req.actionKey,
      status: 'SUCCEEDED'
    });
    expect(runner.starts).toHaveLength(cut === 'lost-request' ? 2 : 1);
    if (cut === 'lost-request') expect(runner.starts[1]).toEqual(runner.starts[0]);
    expect(runner.operations.size).toBe(1);
    const before = runner.inspections.length;
    expect(await recoverRun(runId, deps)).toEqual([out]);
    expect(runner.inspections.length).toBe(before);
    const observe = scopedExplainReader(fixture.url, req.binding.tenantId);
    expect(await explain(
      { operationId: req.actionKey },
      { reader: observe, inspectOperation: runner.inspectOperation.bind(runner) }))
      .toMatchObject({ outcome: out!.outcome });
    await expect(explain({ operationId: req.actionKey }, { reader: scopedExplainReader(fixture.url, 'foreign') }))
      .rejects.toMatchObject({ code: 'not_found' });
  });

test('a never-started receipt is the only route to an incremented attempt', async () => {
  const { runId, runner, deps, req } = await scenario();
  runner.afterStart = op => {
    runner.operations.set(
      op.operationId,
      { ...op, status: 'UNKNOWN', error: { code: 'runner', message: 'sandbox_job_not_found' } });
    throw new ExecutorError('runner_start_uncertain', 'unknown');
  };
  await submitOperation(req, deps);
  delete runner.afterStart;
  runner.cancel = id => ({
    operationId: id,
    status: 'CANCELLED',
    afterRevision: 3,
    receiptRef: 'original',
    result: { never_started: true }
  });
  const [out] = await recoverRun(runId, deps), next = req.actionKey + '-a2';
  expect(out).toMatchObject({ outcome: 'resent', attempts: [req.actionKey, next] });
  expect(runner.cancels).toEqual([req.actionKey]);
  expect(runner.starts[1])
    .toMatchObject({ operationId: next, expectedRevision: 3, args: { command: ['unit', next] } });
  const claim = await readClaim(fixture.db, req.actionKey);
  expect(claim?.result_json.attempts[0])
    .toMatchObject({ proof: 'never_started', terminal: { receiptRef: 'original' } });
});

test('an unproven runner UNKNOWN publishes one manual incident and a visible pause', async () => {
  const { runId, runner, deps, req } = await scenario();
  runner.afterStart = () => {
    throw new ExecutorError('runner_start_uncertain', 'unknown');
  };
  await submitOperation(req, deps);
  runner.inspect = id =>
    ({ operationId: id, status: 'UNKNOWN', error: { code: 'runner', message: 'log_capture_incomplete' } });
  const [out] = await recoverRun(runId, deps);
  expect(out).toMatchObject({ outcome: 'manual', status: 'UNKNOWN', reason: 'log_capture_incomplete' });
  await recoverRun(runId, deps);
  const events =
    await fixture.db.query('SELECT type,payload_json FROM run_events WHERE run_id=$1 ORDER BY seq', [runId]);
  expect(events.rows.map(v => v.type)).toEqual(['reconciliation', 'waiting_approval']);
  expect(events.rows[0]?.payload_json.reason).toBe('log_capture_incomplete');
  expect(runner.starts.length).toBe(1);
  expect(runner.cancels).toHaveLength(0);
  expect(await explain({ sessionId: runId }, { reader: scopedExplainReader(fixture.url, 'test') }))
    .toMatchObject({ outcome: 'manual', reason: 'log_capture_incomplete' });
});

test('changed tenant, operation or run cannot replay another settled result', async () => {
  const { runner, deps, req } = await scenario();
  await submitOperation(req, deps);
  for (const change of [{ binding: { ...req.binding, tenantId: 'foreign' } }, { args: { command: ['else'] } }, {
    toolKind: 'verify' as const
  }]) {
    expect(await submitOperation({ ...req, ...change }, deps))
      .toMatchObject({ outcome: 'pending', reason: 'request_mismatch', operation: null });
  }
  expect(runner.starts).toHaveLength(1);
  expect(runner.inspections).toHaveLength(0);
});

test('the deadline margin includes both endpoints and only absence can open another window', () => {
  const key = hash('key'), a = attempt(key, 1, 1, 1, 1000, new Date(0));
  expect([999, 1000, 31_000, 31_001].map(t => decide(null, t, a).kind)).toEqual([
    'resend-same', 'wait', 'wait', 'renew-window-same'
  ]);
  expect(decide(null, 32_000, { ...a, runnerStatus: 'PREPARED' }))
    .toEqual({ kind: 'manual', reason: 'runner_record_lost' });
  for (const status of ['RUNNING', 'PREPARED'] as const) {
    expect(decide({ operationId: key, status }, 31000, a).kind).toBe('poll');
    expect(decide({ operationId: key, status }, 31001, a))
      .toEqual({ kind: 'manual', reason: 'deadline_exceeded' });
  }
  expect(decide({ operationId: key, status: 'CANCELLED', result: { operator_closed: true } }, 32_000, a).kind)
    .toBe('receipt');
});


const transientReasons = [
  'lease_fenced', 'capacity_exhausted', 'reconciliation_required', 'forbidden', 'untrusted_evidence',
  'sandbox_unavailable', 'not_found', 'internal', 'runner_unavailable', 'cancelled', 'deadline_exceeded',
  'future_runner_reason', 'raw_error', 'pg_error'
] as const;

function failedAtTransport(code: string): never {
  if (code === 'raw_error') throw Error('unexpected transport');
  if (code === 'pg_error') throw Object.assign(Error('private sql detail'), { code: '08006' });
  throw new ExecutorError(code, 'bounded detail');
}

test.each(transientReasons)(
  'start failure %s leaves a permitted but unresolved attempt, and recovers once', async code => {
    const { req, runner, deps, runId } = await scenario();
    runner.beforeStart = () => failedAtTransport(code);
    const expected = code === 'raw_error' || code === 'pg_error' ? 'unclassified' : code;
    expect(await submitOperation(req, deps))
      .toMatchObject({ outcome: 'pending', reason: expected, status: 'UNKNOWN', operation: null });
    const saved = await readClaim(fixture.db, req.actionKey);
    expect(saved?.result_json.attempts).toEqual([expect.objectContaining({ phase: 'calling', sends: 1 })]);
    expect((await fixture.db.query('SELECT 1 FROM run_events WHERE run_id=$1', [runId])).rows).toEqual([]);
    delete runner.beforeStart;
    expect(await recoverRun(runId, deps)).toMatchObject([{ outcome: 'resent', status: 'SUCCEEDED' }]);
    expect(runner.starts).toHaveLength(2);
    expect(runner.operations.size).toBe(1);
    expect(runner.inspections).toEqual([req.actionKey]);
  });

test('invalid_argument and a negative lookup only settle the first definitive refusal', async () => {
  for (const lost of [false, true]) {
    const { runId, req, runner, deps } = await scenario();
    if (lost) {
      runner.beforeStart = () => {
        throw new ExecutorError('runner_start_uncertain', 'lost');
      };
      await submitOperation(req, deps);
    }
    runner.beforeStart = () => {
      throw new ExecutorError('invalid_argument', 'rejected');
    };
    const out = lost ? (await recoverRun(runId, deps))[0] : await submitOperation(req, deps);
    expect(out).toMatchObject(
      lost ? { outcome: 'pending', reason: 'start_uncertain', status: 'UNKNOWN' } :
        { outcome: 'receipt', reason: 'invalid_argument', status: 'FAILED', operation: null });
    expect(runner.inspections).toEqual(lost ? [req.actionKey, req.actionKey] : [req.actionKey]);
    expect(runner.operations.size).toBe(0);
  }
});

test('an absence observed across the deadline horizon must be repeated before a same-ID renewal', async () => {
  const { runId, req, runner, deps } = await scenario();
  let time = Date.now(), phase = 0;
  deps.now = () => new Date(time);
  req.timeoutMs = 1000;
  runner.beforeStart = () => {
    throw new ExecutorError('runner_start_uncertain', 'request lost');
  };
  await submitOperation(req, deps);
  delete runner.beforeStart;
  const first = runner.starts[0]!, d = first.deadlineMs;
  time = d;
  expect((await recoverRun(runId, deps))[0]?.reason).toBe('deadline_margin');
  time = d + 30_000;
  runner.inspect = () => {
    if (++phase === 1) time = d + 30_001;
    return null;
  };
  expect(await recoverRun(runId, deps)).toMatchObject([{ outcome: 'resent', attempts: [req.actionKey] }]);
  expect(phase).toBe(2);
  expect(runner.starts).toEqual([first, { ...first, deadlineMs: time + 1000 }]);
  expect((await readClaim(fixture.db, req.actionKey))
    ?.result_json.attempts[0]
    ?.windows.map(w => [w.deadlineMs, w.sends]))
    .toEqual([[d, 1], [time + 1000, 1]]);
});

test('a closed run with zero permits is settled locally even after the sender is gone', async () => {
  const { runId, req, runner, deps } = await scenario();
  runner.beforeStart = () => {
    throw new ExecutorError('runner_start_uncertain', 'drop');
  };
  await submitOperation(req, deps);
  const saved = (await readClaim(fixture.db, req.actionKey))!;
  const a = saved.result_json.attempts[0]!;
  a.phase = 'reserved';
  a.sends = 0;
  a.windows[0]!.sends = 0;
  a.windows[0]!.senderEpochs = [];
  delete saved.result_json.reason;
  delete saved.result_json.outcome;
  await fixture.db.query(
    "UPDATE actions SET status='PENDING',result_json=$2 WHERE action_key=$1",
    [saved.action_key, saved.result_json]);
  await fixture.db.query("UPDATE runs SET status='CANCELLED' WHERE id=$1", [runId]);
  const physical = async () =>
    (await fixture.db.query('SELECT status,budget_json FROM runs WHERE id=$1', [runId])).rows[0];
  const before = await physical();
  for (let i = 0; i < 2; i++)
    expect(await recoverRun(runId, { ...deps, owners: new Map() })).toMatchObject([{
      status: 'FAILED',
      outcome: 'receipt',
      reason: 'session_closed_before_send',
      operation: null,
      attempts: [req.actionKey]
    }]);
  expect(runner.inspections).toEqual([]);
  for (const query of [{ sessionId: runId }, { operationId: req.actionKey }]) {
    expect(await explain(query, {
      reader: scopedExplainReader(fixture.url, req.binding.tenantId),
      inspectOperation: runner.inspectOperation.bind(runner)
    }))
      .toMatchObject({ outcome: 'receipt' });
  }
  expect(runner.inspections).toEqual([]);
  expect(await physical()).toEqual(before);
  expect((await fixture.db.query('SELECT 1 FROM run_events WHERE run_id=$1', [runId])).rowCount).toBe(0);
});

test('replays reject inconsistent persisted operation identity, disposal, and prior proof', async () => {
  const { req, deps } = await scenario();
  await submitOperation(req, deps);
  const claim = (await readClaim(fixture.db, req.actionKey))!;
  const changes = [
    (r: typeof claim) => {
      r.result_json.operation!.operationId = hash('foreign');
    },
    (r: typeof claim) => {
      r.result_json.attempts[0]!.terminal!.status = 'FAILED';
    },
    (r: typeof claim) => {
      r.status = 'FAILED';
    },
    (r: typeof claim) => {
      r.result_json.outcome = 'resent';
    },
    (r: typeof claim) => {
      r.result_json.attempts[0]!.runnerStatus = 'UNKNOWN';
    },
    (r: typeof claim) => {
      r.result_json.binding.journalId = 'x';
    },
    (r: typeof claim) => {
      r.result_json.original.operationIdToken = 100 as unknown as string;
    },
    (r: typeof claim) => {
      delete r.result_json.operation!.receiptRef;
      delete r.result_json.attempts[0]!.terminal!.receiptRef;
    },
  ];
  for (const change of changes) {
    const copy = structuredClone(claim);
    change(copy);
    expect(() => validClaim(copy)).toThrow();
  }
});


test(
  'CLI reports only its tenant and permitted run, including direct claims and recorded attempt suffixes',
  async () => {
    const a = await scenario('viewer-a'), other = await scenario('viewer-a'), b = await scenario('viewer-b');
    a.runner.afterStart = () => {
      throw new ExecutorError('runner_start_uncertain', 'lost');
    };
    await submitOperation(a.req, a.deps);
    delete a.runner.afterStart;
    a.runner.operations.set(a.req.actionKey, {
      operationId: a.req.actionKey,
      status: 'CANCELLED',
      afterRevision: 2,
      receiptRef: 'cancelled',
      result: { never_started: true }
    });
    await recoverRun(a.runId, a.deps);
    await submitOperation(other.req, other.deps);
    await submitOperation(b.req, b.deps);
    const folder = await mkdtemp(join(tmpdir(), 'hf-exp-')), socket = join(folder, 'read');
    const tokenA = randomUUID(), tokenB = randomUUID(), observer = randomUUID();
    let count = 0;
    const reader = scopedExplainReader(fixture.url, 'viewer-a', a.runId);
    const deps = {
      reader,
      now: () => new Date('2100-01-01T00:00:00Z'),
      inspectOperation: async (binding: typeof a.req.binding, id: string) => {
        count++;
        return a.runner.inspectOperation(binding, id);
      }
    };
    const stop = await serveExplain(socket, [
      { token: tokenA, deps }, { token: tokenB, deps: { reader: scopedExplainReader(fixture.url, 'viewer-b') } },
      { token: observer, deps: { reader: scopedExplainReader(fixture.url, 'viewer-a') } }
    ]);
    const cli = (token: string, flag: string, value: string) =>
      new Promise<{ exit: number | null; out: string; err: string }>((resolve, reject) => {
        const c = spawn(
          process.execPath,
          ['--import', 'tsx', fileURLToPath(new URL('../src/cli/explain.ts', import.meta.url)), flag, value],
          {
            cwd: fileURLToPath(new URL('../', import.meta.url)),
            env: { PATH: process.env.PATH, HOLDFAST_EXPLAIN_SOCKET: socket, HOLDFAST_EXPLAIN_TOKEN: token },
            stdio: ['ignore', 'pipe', 'pipe']
          });
        let out = '', err = '';
        c.stdout.on('data', chunk => out += chunk);
        c.stderr.on('data', chunk => err += chunk);
        c.once('error', reject);
        c.once('close', exit => resolve({ exit, out, err }));
      });
    try {
      const expected = await explain({ sessionId: a.runId }, deps);
      expect(expected.outcome).toBe('resent');
      for (const [flag, id] of [
        ['--session-id', a.runId], ['--operation-id', a.req.actionKey],
        ['--operation-id', a.req.actionKey + '-a2']] as const) {
        const answer = await cli(tokenA, flag, id);
        expect(answer.exit).toBe(0);
        expect(answer.err).toBe('');
        expect(JSON.parse(answer.out)).toEqual(expected);
      }
      const baseline = count;
      const missing = { exit: 2, out: '', err: JSON.stringify({ code: 'not_found' }) + '\n' };
      for (const [flag, id] of [
        ['--operation-id', hash('absent')], ['--session-id', b.runId], ['--session-id', other.runId],
        ['--operation-id', other.req.actionKey], ['--operation-id', a.req.actionKey + '-a3']] as const)
        expect(await cli(tokenA, flag, id)).toEqual(missing);
      expect(await cli(tokenB, '--operation-id', a.req.actionKey)).toEqual(missing);
      const noGrant = await cli(observer, '--operation-id', other.req.actionKey);
      expect(noGrant.exit).toBe(0);
      expect(JSON.parse(noGrant.out).timeline.at(-1).event).toBe('inspect_error');
      expect((await cli('', '--session-id', a.runId)).exit).toBe(1);
      expect(count).toBe(baseline);
      await fixture.db.query(
        "UPDATE actions SET result_json=jsonb_set(result_json,'{attempts}','{}') WHERE action_key=$1",
        ['rc:' + b.req.actionKey]);
      expect(await cli(tokenA, '--operation-id', b.req.actionKey)).toEqual(missing);
      expect(await cli(tokenB, '--operation-id', b.req.actionKey))
        .toEqual({ exit: 1, out: '', err: '{"code":"explain_invalid_state"}\n' });
      const pending = { ...a.req, actionKey: hash('pending-' + a.runId) };
      a.runner.beforeStart = () => {
        throw new ExecutorError('runner_start_uncertain', 'drop');
      };
      await submitOperation(pending, a.deps);
      const mixed = await cli(tokenA, '--session-id', a.runId);
      expect(mixed.exit).toBe(3);
      expect(mixed.out).toBe('');
      expect(JSON.parse(mixed.err)).toMatchObject({
        code: 'explain_unsettled',
        actions: expect.arrayContaining([
          expect.objectContaining({ key: pending.actionKey, outcome: 'pending' }),
          expect.objectContaining({ key: a.req.actionKey, outcome: 'resent' })
        ])
      });
      expect(count).toBe(baseline);
    } finally {
      await stop();
      await rm(folder, { force: true, recursive: true });
    }
  },
  60_000);


test(
  'an assigned workspace cannot submit for another scheduler run or an unenrolled run of the same tenant',
  async () => {
    const a = await scenario('scheduler'), b = await scenario('scheduler'), fresh = randomUUID();
    await fixture.db.query(
      "INSERT INTO runs(id,tenant_id,status,budget_json) VALUES($1,'scheduler','RUNNING',$2)",
      [fresh, { pending: [], used: {} }]);
    for (const runId of [b.runId, fresh]) {
      const request = { ...a.req, runId, actionKey: hash('unassigned-' + runId) };
      expect(await submitOperation(request, a.deps))
        .toMatchObject({ outcome: 'pending', reason: 'scheduler binding mismatch' });
      expect(await readClaim(fixture.db, request.actionKey)).toBeUndefined();
    }
    expect(a.runner.starts).toEqual([]);
  });


test(
  'a live manual commit can be published after worker death and cannot replace a later approval or staging state',
  async () => {
    for (const state of ['compatible', 'different-prompt', 'staged', 'different-call', 'closed']) {
      const { req, deps, runner, runId } = await scenario('manual-repair');
      runner.beforeStart = () => {
        throw new ExecutorError('runner_start_uncertain', 'lost');
      };
      await submitOperation(req, deps);
      const row = (await readClaim(fixture.db, req.actionKey))!;
      const next = structuredClone(row.result_json), a = next.attempts[0]!;
      a.phase = 'settled';
      a.runnerStatus = 'UNKNOWN';
      a.terminal = {
        operationId: req.actionKey,
        status: 'UNKNOWN',
        error: { code: 'runner', message: 'log_capture_incomplete' }
      };
      next.operation = a.terminal;
      next.outcome = 'manual';
      next.reason = next.runnerError = 'log_capture_incomplete';
      await writeClaim(fixture.db, row, next, 'UNKNOWN', async () => { }, true);
      const status = state === 'closed' ? 'CANCELLED' :
        state === 'different-prompt' || state === 'staged' ? 'NEEDS_APPROVAL' :
          'RUNNING';
      const cp = {
        version: 1,
        used: { toolCalls: 1, modelCalls: 1 },
        messages: [],
        pending: state === 'different-call' ? [{ id: 'other', seq: 2, name: 'other', args: {} }] : [],
        ...(
          state === 'different-prompt' ? {
            result: {
              status: 'NEEDS_APPROVAL',
              errorCode: 'APPROVAL_REQUIRED',
              approval: { actionKey: hash('other') }
            }
          } :
            {}),
        ...(state === 'staged' ? { executorStage: randomUUID(), queuedInput: ['one approval'] } : {}),
      };
      await fixture.db.query('UPDATE runs SET status=$2,budget_json=$3 WHERE id=$1', [runId, status, cp]);
      const snapshot = async () => ({
        run: (await fixture.db.query('SELECT status,budget_json FROM runs WHERE id=$1', [runId])).rows[0],
        events: (await fixture.db.query(
          'SELECT seq,type,payload_json FROM run_events WHERE run_id=$1 ORDER BY seq', [runId]))
          .rows
      });
      const before = await snapshot();
      expect(before.events.map(e => e.type)).toEqual(['reconciliation']);
      const host = await startDirectHost(req.binding.tenantId, { ...deps, owners: new Map() });
      try { await host.sweep(new AbortController().signal); } finally { await host.close(); }
      if (state === 'compatible') expect((await snapshot()).events.at(-1)?.type).toBe('waiting_approval');
      else expect(await snapshot()).toEqual(before);
      expect(await recoverRun(runId, { ...deps, owners: new Map() })).toMatchObject([
        { outcome: 'manual', reason: 'log_capture_incomplete' }
      ]);
      const after = await snapshot();
      if (state === 'compatible') {
        expect(after.events.map(e => e.type)).toEqual(['reconciliation', 'waiting_approval']);
        expect(after.run).toMatchObject(
          { status: 'NEEDS_APPROVAL', budget_json: { ...cp, result: { errorCode: 'ACTION_UNKNOWN' } } });
      } else
        expect(after).toEqual(before);
      await recoverRun(runId, deps);
      expect(await snapshot()).toEqual(after);
      expect(runner.inspections).toEqual([]);
    }
  });

test('aborting a real poll wait reports cancellation without cancelling the admitted operation', async () => {
  const { req, runner, deps } = await scenario();
  const controller = new AbortController();
  deps.signal = controller.signal;
  runner.admit = r => ({ operationId: r.operationId, status: 'RUNNING' });
  const job = submitOperation(req, deps);
  const observer = new Client({ connectionString: fixture.url });
  await observer.connect();
  try {
    const until = Date.now() + 5000;
    while ((await readClaim(observer, req.actionKey))?.result_json.attempts[0]?.runnerStatus !== 'RUNNING') {
      if (Date.now() > until) throw Error('poll did not record running');
      await new Promise(done => setTimeout(done, 5));
    }
    const count = runner.inspections.length;
    controller.abort();
    await expect(job).rejects.toMatchObject({ code: 'cancelled' });
    expect(runner.inspections).toHaveLength(count);
    expect(runner.starts).toHaveLength(1);
    expect(runner.cancels).toEqual([]);
  } finally {
    controller.abort();
    await job.catch(() => { });
    await observer.end();
  }
});

test(
  'a takeover between admission and its received terminal reply fences the old CAS and its next scan',
  async () => {
    const { req, runner, deps, runId, assignment } = await scenario();
    const other = new Client({ connectionString: fixture.url });
    await other.connect();
    const target = {
      ...assignment,
      receiverId: randomUUID(),
      assignmentId: randomUUID(),
      expectedPriorEpoch: 1,
      binding: { ...assignment.binding, epoch: 2 }
    };
    let wake!: () => void;
    const entered = new Promise<void>(resolve => {
      wake = resolve;
    });
    let release!: () => void;
    const gate = new Promise<void>(resolve => {
      release = resolve;
    });
    const start = runner.startOperation.bind(runner);
    runner.startOperation = async req => {
      const result = await start(req);
      wake();
      await gate;
      return result;
    };
    const old = submitOperation(req, deps);
    try {
      await entered;
      const pre = await readClaim(other, req.actionKey);
      const unexpected = async (): Promise<never> => {
        throw Error('unexpected transport');
      };
      const c = new AssignmentCoordinator(
        other, { prepareWorkspace: unexpected, adoptWorkspace: unexpected },
        { issue: unexpected, completedOrdinary: unexpected }, 'successor');
      await c.schedule(target, 'adopt');
      release();
      expect((await old).outcome).toBe('pending');
      const writes = runner.starts.length, reads = runner.inspections.length;
      expect(await recoverRun(runId, deps)).toMatchObject([{ outcome: 'pending' }]);
      expect(await readClaim(other, req.actionKey)).toEqual(pre);
      expect(runner.starts).toHaveLength(writes);
      expect(runner.inspections).toHaveLength(reads);
      expect(runner.effects).toEqual([req.actionKey]);
      expect((await other.query('SELECT 1 FROM run_events WHERE run_id=$1', [runId])).rowCount).toBe(0);
    } finally {
      release();
      await old.catch(() => { });
      await other.end();
    }
  });

test('transactional, failed and pooled database sessions cannot acquire a send permit', async () => {
  const { req, runner, deps } = await scenario();
  const pool = new Pool({ connectionString: fixture.url });
  const borrowed = await pool.connect();
  const direct = new Client({ connectionString: fixture.url });
  await direct.connect();
  try {
    await expect(submitOperation(req, { ...deps, db: borrowed as unknown as Client }))
      .rejects.toThrow(/dedicated idle/);
    await direct.query('BEGIN');
    await expect(submitOperation(req, { ...deps, db: direct })).rejects.toThrow(/dedicated idle/);
    await direct.query('SELECT 1/0').catch(() => { });
    await expect(submitOperation(req, { ...deps, db: direct })).rejects.toThrow(/dedicated idle/);
    expect(await readClaim(fixture.db, req.actionKey)).toBeUndefined();
    expect(runner.starts).toEqual([]);
  } finally {
    borrowed.release();
    await pool.end();
    await direct.end();
  }
});

test('scoped explain verifies the original assignment before inspecting a known claim', async () => {
  const a = await scenario('same-tenant'), b = await scenario('same-tenant');
  await submitOperation(a.req, a.deps);
  const claim = (await readClaim(fixture.db, a.req.actionKey))!;
  let reads = 0;
  const deps = {
    reader: scopedExplainReader(fixture.url, 'same-tenant'),
    async inspectOperation() {
      reads++;
      return null;
    }
  };
  for (const change
    of [{ workspaceId: b.req.binding.workspaceId }, { initialAssignmentId: b.assignment.assignmentId }, {
      journalId: 'e'.repeat(64)
    }]) {
    const body = { ...claim.result_json, binding: { ...claim.result_json.binding, ...change } };
    await fixture.db.query('UPDATE actions SET result_json=$2 WHERE action_key=$1', [claim.action_key, body]);
    await expect(explain({ operationId: a.req.actionKey }, deps)).rejects.toMatchObject({
      code: 'explain_invalid_state'
    });
    await expect(explain({ sessionId: a.runId }, deps)).rejects.toMatchObject({ code: 'explain_invalid_state' });
  }
  expect(reads).toBe(0);
});

test('competing submit clients and a held intent never grant a second transport entry', async () => {
  const { runId, runner, deps, req } = await scenario();
  const second = new Client({ connectionString: fixture.url });
  await second.connect();
  let release!: () => void, entered!: () => void;
  const send = new Promise<void>(resolve => {
    release = resolve;
  });
  const firstEntry = new Promise<void>(resolve => {
    entered = resolve;
  });
  let first: ReturnType<typeof submitOperation> | undefined;
  try {
    const intent = 'holdfast-reconcile:' + req.actionKey;
    await second.query('SELECT pg_advisory_lock(hashtextextended($1,0))', [intent]);
    expect(await submitOperation(req, deps)).toMatchObject({ outcome: 'pending', reason: 'busy' });
    expect(await readClaim(fixture.db, req.actionKey)).toBeUndefined();
    expect(runner.starts).toEqual([]);
    await second.query('SELECT pg_advisory_unlock(hashtextextended($1,0))', [intent]);
    let entries = 0;
    const original = runner.startOperation.bind(runner);
    runner.startOperation = async request => {
      entries++;
      entered();
      await send;
      return original(request);
    };
    first = submitOperation(req, deps);
    await firstEntry;
    expect(await submitOperation(req, { ...deps, db: second }))
      .toMatchObject({ outcome: 'pending', reason: 'busy' });
    expect(await recoverRun(runId, { ...deps, db: second })).toEqual([]);
    await expect(submitOperation(req, deps)).rejects.toThrow(/dedicated idle/);
    expect(entries).toBe(1);
    release();
    const done = await first;
    expect(done).toMatchObject({ status: 'SUCCEEDED', outcome: 'receipt' });
    expect(await submitOperation(req, { ...deps, db: second })).toEqual(done);
    expect(entries).toBe(1);
    expect(runner.effects).toEqual([req.actionKey]);
  } finally {
    release();
    await first?.catch(() => { });
    await second.end();
  }
});

test(
  'the explain observer signs inspect alone at the registered epoch and never renews the lease', async () => {
    const { req, runner, deps } = await scenario();
    await submitOperation(req, deps);
    const owner = deps.owners.get(req.binding.workspaceId)!;
    const readLease = async () =>
      (await fixture.db.query(
        'SELECT epoch,lease_until FROM workspace_leases WHERE workspace_id=$1', [req.binding.workspaceId]))
        .rows[0]!;
    const original = await readLease(), key = randomBytes(32),
      issued = new Date(original.lease_until.getTime() - 12_000);
    const calls: {
      wire: typeof req.binding; claims: { permissions: string[]; issued_at: string; expires_at: string };
      id: string
    }[] = [];
    const observer = createInspectOperation({
      owner,
      signingKey: key,
      now: () => issued,
      client: {
        async inspectOperation(wire, id) {
          calls.push({
            wire,
            claims: JSON.parse(Buffer.from(wire.capabilityGrant.split('.')[0]!, 'base64url').toString('utf8')),
            id
          });
          throw Error('transport unavailable');
        }
      }
    });
    const reader = scopedExplainReader(fixture.url, req.binding.tenantId, req.runId);
    const snaps =
      await explain({ operationId: req.actionKey }, { reader, inspectOperation: observer, now: () => issued });
    expect(snaps.outcome).toBe('receipt');
    expect(snaps.timeline.filter(e => e.event === 'inspect_error')).toHaveLength(1);
    expect(calls).toHaveLength(1);
    const [{ claims, id }] = calls as [typeof calls[number]];
    expect(id).toBe(req.actionKey);
    expect(claims.permissions).toEqual(['inspect']);
    expect(Date.parse(claims.issued_at)).toBe(issued.getTime());
    expect(Date.parse(claims.expires_at)).toBe(original.lease_until.getTime() - 1000);
    await expect(observer({ ...req.binding, epoch: req.binding.epoch + 1 }, id, original.lease_until))
      .rejects.toThrow('forbidden');
    await expect(observer(req.binding, id, new Date(issued.getTime() + 1000))).rejects.toThrow('forbidden');
    expect(calls).toHaveLength(1);
    expect(await readLease()).toEqual(original);
    expect(runner.effects).toEqual([req.actionKey]);
  });

test.each(
  ['replay', 'recovery-inspect', 'poll', 'cancel', 'rejection-inspect'] as
  const)('a failure at %s preserves the original attempt and proof requirements', async site => {
    for (const code of transientReasons) {
      const { req, runner, deps, runId } = await scenario();
      const fail = () => failedAtTransport(code);
      const reason = ['pg_error', 'raw_error'].includes(code) ? 'unclassified' : code;
      const id = req.actionKey;
      const old = () => readClaim(fixture.db, id);
      const events = async () =>
        (await fixture.db.query('SELECT type FROM run_events WHERE run_id=$1 ORDER BY seq', [runId]))
          .rows.map(r => r.type);
      if (site === 'rejection-inspect') {
        runner.beforeStart = () => {
          throw new ExecutorError('invalid_argument', 'definitive rejection');
        };
        runner.inspect = fail;
        expect(await submitOperation(req, deps)).toMatchObject({ outcome: 'pending', reason });
      } else if (site === 'poll') {
        runner.admit = r => ({ operationId: r.operationId, status: 'PREPARED' });
        runner.inspect = fail;
        expect(await submitOperation(req, { ...deps, sleep: async () => { } }))
          .toMatchObject({ outcome: 'pending', reason });
        expect((await old())!.result_json.attempts[0]!.runnerStatus).toBe('PREPARED');
      } else {
        runner.beforeStart = () => {
          throw new ExecutorError('runner_start_uncertain', 'lost before arrival');
        };
        await submitOperation(req, deps);
        const before = await old();
        delete runner.beforeStart;
        if (site === 'replay') runner.beforeStart = fail;
        if (site === 'recovery-inspect') runner.inspect = fail;
        if (site === 'cancel') {
          runner.inspect = () => (
            { operationId: id, status: 'UNKNOWN', error: { code: 'runner', message: 'sandbox_job_not_found' } });
          runner.cancel = fail;
        }
        const [outcome] = await recoverRun(runId, deps);
        const manual = site === 'cancel' && code === 'reconciliation_required';
        expect(outcome).toMatchObject({ outcome: manual ? 'manual' : 'pending', reason });
        expect((await old())!.result_json.attempts[0]!.sends).toBe(site === 'replay' ? 2 : 1);
        if (site === 'recovery-inspect') expect(await old()).toEqual(before);
        if (manual) {
          expect(await events()).toEqual(['reconciliation', 'waiting_approval']);
          expect(await recoverRun(runId, deps)).toEqual([outcome]);
          expect(runner.cancels).toEqual([id]);
          expect(runner.starts).toHaveLength(1);
          continue;
        }
      }
      const claim = await old();
      expect(claim!.result_json.attempts.map(a => a.operationId)).toEqual([id]);
      expect(await events()).toEqual([]);
      expect(runner.starts).toHaveLength(site === 'replay' ? 2 : 1);
      expect(runner.inspections).toEqual([id]);
      expect(runner.cancels).toEqual(site === 'cancel' ? [id] : []);
      if (site === 'cancel' || site === 'poll') {
        const observed = await old();
        expect(await recoverRun(runId, deps)).toMatchObject([{ outcome: 'pending', reason }]);
        expect(await old()).toEqual(observed);
      }
    }
  }, 60_000);

test.each(['absent', 'retired'])('direct recovery honors an earlier pause with a second %s claim', async mode => {
  const { req, deps, runner, runId } = await scenario();
  const keys = [hash(runId + '/1'), hash(runId + '/2')].sort();
  runner.beforeStart = () => { throw new ExecutorError('runner_start_uncertain', 'request lost'); };
  for (const key of keys) expect((await submitOperation({ ...req, actionKey: key }, deps)).outcome).toBe('pending');
  delete runner.beforeStart;
  runner.inspect = id => {
    if (mode === 'retired') throw new ExecutorError('workspace_retired', 'retired');
    return id === keys[0] ? { operationId: id, status: 'UNKNOWN', error: { code: 'runner', message: 'log_capture_incomplete' } } : null;
  };
  const snapshot = async () => ({
    run: (await fixture.db.query('SELECT status,budget_json FROM runs WHERE id=$1', [runId])).rows[0],
    stream: (await fixture.db.query('SELECT type,payload_json FROM run_events WHERE run_id=$1 ORDER BY seq', [runId])).rows,
  });
  const outcomes = (await recoverRun(runId, deps)).map(row => row.outcome);
  expect(outcomes).toEqual(['manual', mode === 'retired' ? 'manual' : 'pending']);
  const first = await snapshot();
  expect(first.run.status).toBe('NEEDS_APPROVAL');
  expect(first.stream.filter(e => e.type === 'waiting_approval').map(e => e.payload_json.actionKey))
    .toEqual(mode === 'retired' ? keys : keys.slice(0, 1));
  for (let scan = 0; scan < 2; scan++) {
    expect((await recoverRun(runId, deps)).map(row => row.outcome)).toEqual(outcomes);
    expect(await snapshot()).toEqual(first);
  }
  expect(runner.starts.map(r => r.operationId)).toEqual(keys);
  expect(runner.effects).toEqual([]);
});

test('the direct send permit checks the run again after an absent inspection', async () => {
  const { req, deps, runner, runId } = await scenario();
  runner.beforeStart = () => { throw new ExecutorError('runner_start_uncertain', 'request lost'); };
  await submitOperation(req, deps);
  delete runner.beforeStart;
  const scheduler = new Client({ connectionString: fixture.url });
  await scheduler.connect();
  try {
    runner.inspectOperation = async () => {
      await scheduler.query("UPDATE runs SET status='NEEDS_APPROVAL' WHERE id=$1", [runId]);
      return null;
    };
    expect(await recoverRun(runId, deps)).toMatchObject([{ outcome: 'pending', reason: 'dispatch_not_authorized' }]);
    expect((await readClaim(fixture.db, req.actionKey))?.result_json.attempts[0]?.sends).toBe(1);
    expect(runner.starts).toHaveLength(1);
    expect(runner.effects).toEqual([]);
  } finally {
    await scheduler.end();
  }
});

test.each(['00000000-0000-0000-0000-000000000000', '00000000-0000-0000-0000-000000000001'])(
  'ordinary discovery includes direct run %s at the UUID boundary', async id => {
    const { runner, req, deps } = await scenario('boundary-' + id, id);
    runner.beforeStart = () => { throw new ExecutorError('runner_start_uncertain', 'request lost'); };
    expect((await submitOperation(req, deps)).outcome).toBe('pending');
    delete runner.beforeStart;
    const host = await startDirectHost(req.binding.tenantId, deps);
    try {
      await expect.poll(async () => (await readClaim(fixture.db, req.actionKey))?.status, { timeout: 2000 }).toBe('SUCCEEDED');
      expect(runner.inspections).toContain(req.actionKey);
      await host.sweep(new AbortController().signal);
      expect(runner.effects).toEqual([req.actionKey]);
    } finally { await host.close(); }
  });

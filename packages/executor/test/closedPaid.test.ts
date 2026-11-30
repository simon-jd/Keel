import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, expect, test } from 'vitest';
import { actionKey, hash } from 'runtime/actions';
import { PostgresStore, insertRunEvents } from 'runtime/store';
import { closePaidReservations } from '../src/closedPaid.js';
import { explain, scopedExplainReader } from '../src/explain.js';
import { recoverRun, type SubmitRequest } from '../src/reconcile.js';
import type { Enrollment, PaidBinding } from '../src/reconcileContext.js';
import { assigned, database, RunnerDouble } from './runnerDouble.js';

let fixture: Awaited<ReturnType<typeof database>>;
beforeAll(async () => {
  fixture = await database();
}, 120_000);
afterAll(async () => {
  await fixture?.close();
});

test.each([
  'supported', 'legacy', 'unknown_version', 'contradictory'
])('a closed kernel run retains a verifiable disposition for a %s paid row without a runner claim', async mode => {
  const db = fixture.db, id = randomUUID(), tenant = 'closed', tool = 'write', args = { value: 'example' },
    seq = 1, key = actionKey(id, seq, tool, args);
  const { owner } = await assigned(db, tenant, 'wire-' + id);
  const n: Enrollment = {
    run_id: id,
    tenant_id: tenant,
    recipe: 'fixture',
    digest: hash('recipe'),
    assignment_id: owner.assignmentId,
    task: { input: 'record', tenantId: tenant, model: 'fixture', capabilities: [tool] }
  };
  const cp = {
    version: 1,
    used: { toolCalls: 1, modelCalls: 1 },
    pending: [],
    messages: [{ role: 'user', content: 'record' }],
    result: { status: 'FAILED', errorCode: 'CANCELLED', budget: { toolCalls: 1, modelCalls: 1 } }
  };
  await db.query(
    'INSERT INTO executor_enrollments(run_id,tenant_id,recipe,digest,task,assignment_id) VALUES($1,$2,$3,$4,$5,$6)',
    [id, tenant, n.recipe, n.digest, n.task, n.assignment_id]);
  await db.query(
    "INSERT INTO runs(id,tenant_id,status,budget_json) VALUES($1,$2,'FAILED',$3)", [id, tenant, cp]);
  const step = { id: 'call', name: tool, args };
  await db.query("INSERT INTO steps VALUES($1,$2,'tool',$3,'PENDING')", [id, seq, step]);
  await db.query(
    "INSERT INTO actions(action_key,run_id,tool,args_hash,status) VALUES($1,$2,$3,$4,'UNKNOWN')",
    [key, id, tool, hash(args)]);
  const binding = { tool, argsHash: hash(args), adapterVersion: '1' };
  const request: SubmitRequest = {
    runId: id,
    actionKey: key,
    binding: owner.binding,
    toolKind: 'run_command',
    args: { command: ['fixture'] },
    expectedRevision: 1,
    timeoutMs: 10000,
    toolBinding: binding
  };
  const pin: PaidBinding = {
    ...binding,
    actionKey: key,
    runId: id,
    tenantId: tenant,
    seq,
    callId: step.id,
    recipe: n.recipe,
    recipeDigest: n.digest,
    assignmentId: n.assignment_id,
    protocol: 'claim-before-send/v1',
    request,
    source: { kind: 'policy', version: 'one' }
  };
  if (mode !== 'legacy')
    await insertRunEvents(db, id, [{
      type: 'executor_reservation',
      payload: {
        ...pin,
        ...(mode === 'unknown_version' ? { protocol: 'older-v0' } : {}),
        ...(mode === 'contradictory' ? { argsHash: hash('different') } : {})
      }
    }]);
  const runner = new RunnerDouble(),
    closed = () =>
      new PostgresStore(fixture.url)
        .withRun(id, () => closePaidReservations(db, n, new Map([[tool, { adapterVersion: '1' }]])));
  const events = async () =>
    (await db.query('SELECT seq,type,payload_json FROM run_events WHERE run_id=$1 ORDER BY seq', [id])).rows;
  const before = await events();
  if (mode === 'contradictory') {
    await expect(closed()).rejects.toThrow(/identity/);
    expect((await db.query('SELECT status,result_json FROM actions WHERE action_key=$1', [key])).rows)
      .toEqual([{ status: 'UNKNOWN', result_json: null }]);
    expect(await events()).toEqual(before);
    return;
  }
  await closed();
  const local = mode === 'supported',
    reason = local ? 'session_closed_before_send' : 'send_history_unverifiable';
  const after = await events();
  expect(after.slice(before.length).map(e => e.type)).toEqual(local ? [] : ['reconciliation']);
  const scope = scopedExplainReader(fixture.url, tenant, id);
  const deps = { db, executor: runner, owners: new Map(), policyVersion: 'one' };
  for (let pass = 0; pass < 2; pass++) {
    expect(await recoverRun(id, deps)).toEqual([{
      actionKey: key,
      operationId: key,
      attempts: [],
      operation: null,
      status: local ? 'FAILED' : 'UNKNOWN',
      outcome: local ? 'receipt' : 'manual',
      reason
    }]);
    const doc = await explain({ operationId: key }, {
      reader: scope,
      inspectOperation: async () => {
        throw Error('unexpected inspector');
      }
    });
    expect(doc).toMatchObject({ outcome: local ? 'receipt' : 'manual', reason });
    expect(doc.timeline.some(e => e.plane === 'runner')).toBe(false);
    expect(await explain({ sessionId: id }, { reader: scope })).toEqual(doc);
    await closed();
  }
  expect((await db.query('SELECT status,budget_json FROM runs WHERE id=$1', [id])).rows[0])
    .toEqual({ status: 'FAILED', budget_json: cp });
  expect((await db.query('SELECT status,payload_json FROM steps WHERE run_id=$1', [id])).rows[0])
    .toEqual({ status: local ? 'FAILED' : 'PENDING', payload_json: step });
  expect((await db.query('SELECT 1 FROM actions WHERE action_key=$1', ['rc:' + key])).rowCount).toBe(0);
  expect(await events()).toEqual(after);
  expect(runner.starts).toEqual([]);
  expect(runner.inspections).toEqual([]);
});

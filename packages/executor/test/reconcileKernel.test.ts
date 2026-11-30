import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { beforeAll, afterAll, expect, test } from 'vitest';
import { actionKey, canonical, hash } from 'runtime/actions';
import { runAgent } from 'runtime/loop';
import { createHarness } from 'runtime/kernel';
import { defineTool } from 'runtime/tools';
import { appendRunEvent } from 'runtime/store';
import type { Approval, Task } from 'runtime/types';
import type { ModelClient } from 'models/types';
import { lookupReconcile, submitFromTool, type ToolRecovery } from '../src/reconcile.js';
import { readClaim } from '../src/claims.js';
import { ReconcileStore, activeEntry, type KernelEntry } from '../src/reconcileStore.js';
import { scopedExplainReader, explain } from '../src/explain.js';
import { ExecutorError } from '../src/fake.js';
import { RunnerDouble, assigned, database } from './runnerDouble.js';

let fixture: Awaited<ReturnType<typeof database>>;
beforeAll(async () => {
  fixture = await database();
}, 120_000);
afterAll(async () => {
  await fixture?.close();
});

test.each([
  ['C0', 'request'], ['C1', 'request'], ['C0', 'reply'], ['C1', 'reply'], ['C0', 'poll'],
  ['C1', 'poll']
] as const)(
  '%s waits for current approval and consumes one paid result after losing the %s',
  async (profileName, cut) => {
    const id = randomUUID(), decisionId = randomUUID(), name = 'write_record';
    const task:
      Task = { tenantId: 'kernel', input: 'write one record', model: 'local', capabilities: [name] };
    const { owners, owner } = await assigned(fixture.db, task.tenantId, 'runner-' + id);
    const runner = new RunnerDouble();
    const budget = { modelCalls: 2, toolCalls: 1 }, args = { value: 'x' };
    const digest = hash([profileName, name, budget]);
    await fixture.db.query(
      'INSERT INTO executor_enrollments(run_id,tenant_id,recipe,digest,task,assignment_id) VALUES($1,$2,$3,$4,$5,$6)',
      [id, task.tenantId, profileName, digest, task, owner.assignmentId]);
    const request = async (runId: string, key: string, effective: unknown) => ({
      runId,
      actionKey: key,
      binding: owner.binding,
      toolKind: 'run_command' as const,
      expectedRevision: 1,
      timeoutMs: 10000,
      args: { command: ['write', effective] },
      toolBinding: { tool: name, argsHash: hash(effective), adapterVersion: '1' }
    });
    const recovery: ToolRecovery = {
      tool: name,
      adapterVersion: '1',
      deps: { db: fixture.db, executor: runner, owners, policyVersion: 'one' },
      pinIntent: request,
      fromPending: request,
      render: async o => ({ result: o.operation?.result ?? null })
    };
    const store = new ReconcileStore(fixture.url, new Map([[name, recovery]]));
    let approvals: Approval[] = [], lookups = 0, runs = 0, modelSaw: unknown;
    const tool = defineTool({
      name,
      description: 'write one fixture record',
      schema: z.object({ value: z.string() }),
      sideEffect: true,
      async run(effective, ctx) {
        runs++;
        const o = await submitFromTool(await request(ctx.runId, ctx.actionKey, effective), recovery.deps);
        if (o.outcome === 'pending' || o.outcome === 'manual') throw new Error('ACTION_UNKNOWN');
        return recovery.render(o);
      },
      async lookup(key) {
        lookups++;
        return lookupReconcile(key, recovery);
      }
    });
    const model: ModelClient = {
      async *
        stream(req) {
        const result = req.messages.find(m => m.role === 'tool');
        if (result) {
          modelSaw = JSON.parse(result.content as string);
          yield { text: 'done' };
        } else
          yield { toolCalls: [{ id: 'record', name, args }] };
      }
    };
    const signal = new AbortController().signal;
    const entry: KernelEntry = {
      runId: id,
      tenantId: task.tenantId,
      recipe: profileName,
      digest,
      signal,
      async enter() { },
      async authorization(binding) {
        return approvals.some(a => canonical(a) === canonical(binding)) ? { kind: 'human', decisionId } : null;
      }
    };
    const config = {
      name: profileName,
      hooks: [],
      context: 'none' as const,
      offload: false,
      subagents: false,
      skills: false,
      toolLoading: 'eager' as const,
      systemPrompt: false,
      promptLayout: 'stable_prefix' as const,
      budget
    };
    const harness =
      createHarness({ store, model, tools: [tool], profile: config, approvals: () => approvals });
    const drive = (start = false) => activeEntry.run(
      entry,
      () => profileName === 'C0' ?
        runAgent(id, task, { store, model, tools: [tool], budget, approvals, signal }) :
        start ? harness.run(id, task) :
          harness.resume(id));
    const initial = await drive(true);
    expect(initial.errorCode).toBe('APPROVAL_REQUIRED');
    approvals = [initial.approval!];
    const lostTransport = () => {
      throw new ExecutorError('runner_start_uncertain', 'lost ' + cut);
    };
    if (cut === 'request')
      runner.beforeStart = lostTransport;
    else if (cut === 'reply')
      runner.afterStart = lostTransport;
    else {
      runner.admit = r => ({ operationId: r.operationId, status: 'PREPARED' });
      runner.inspect = lostTransport;
    }
    const lost = await drive();
    expect(lost).toMatchObject(
      { status: 'NEEDS_APPROVAL', errorCode: 'ACTION_UNKNOWN', budget: { toolCalls: 1 } });
    const key = actionKey(id, 1, name, args);
    if (cut === 'poll') {
      expect(runner.operations.get(key)?.status).toBe('PREPARED');
      expect(runner.inspections).toEqual([key]);
      expect((await readClaim(fixture.db, key))?.result_json.attempts[0])
        .toMatchObject({ runnerStatus: 'PREPARED', sends: 1 });
      expect(runner.effects).toEqual([]);
      // The admitted job completes between hosts, before the lookup is reauthorized.
      runner.operations.set(key, {
        operationId: key,
        status: 'SUCCEEDED',
        afterRevision: 2,
        receiptRef: 'receipt/' + key,
        result: { exitCode: 0, output: 'original paid operation' }
      });
      runner.effects.push(key);
      delete runner.inspect;
    }
    const events = async () =>
      (await fixture.db.query('SELECT type,payload_json FROM run_events WHERE run_id=$1 ORDER BY seq', [id]))
        .rows;
    expect((await events()).filter(e => e.type === 'executor_reservation')).toEqual([expect.objectContaining({
      payload_json: expect.objectContaining(
        { protocol: 'claim-before-send/v1', actionKey: key, source: { kind: 'human', decisionId } })
    })]);
    const snapshot = await events();
    expect(snapshot.at(-1)?.type).toBe('waiting_approval');
    await appendRunEvent(store.connectionString, id, 'waiting_approval', { errorCode: 'late' });
    expect(await events()).toEqual(snapshot);
    await expect(explain({ operationId: key }, { reader: scopedExplainReader(fixture.url, 'kernel') }))
      .rejects.toMatchObject({ code: 'explain_unsettled' });
    delete runner.afterStart;
    delete runner.beforeStart;
    approvals = [];
    const before = { lookups, runs, starts: runner.starts.length, reads: runner.inspections.length };
    expect((await drive()).status).toBe('NEEDS_APPROVAL');
    expect({ lookups, runs, starts: runner.starts.length, reads: runner.inspections.length }).toEqual(before);
    approvals = [initial.approval!];
    const result = await drive();
    expect(result).toMatchObject({ status: 'DONE', budget: { toolCalls: 1, modelCalls: 2 } });
    expect(lookups).toBe(1);
    expect(runs).toBe(1);
    expect(runner.starts).toHaveLength(cut === 'request' ? 2 : 1);
    expect(runner.effects).toEqual([key]);
    const rendered = await recovery.render({
      status: 'SUCCEEDED',
      actionKey: key,
      operationId: key,
      attempts: [key],
      outcome: 'receipt',
      operation: runner.operations.get(key)!
    });
    expect(modelSaw).toEqual(rendered);
    const { rows } =
      await fixture.db.query('SELECT status,result_json FROM actions WHERE action_key=$1', [key]);
    expect(rows).toEqual([{ status: 'SUCCEEDED', result_json: rendered }]);
    expect((await events()).filter(e => e.type === 'executor_reservation')).toHaveLength(1);
    await expect(lookupReconcile(key, recovery)).rejects.toThrow(/unbound/);
  });

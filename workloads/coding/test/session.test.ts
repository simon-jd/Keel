import { createHash, randomUUID } from 'node:crypto';
import type { OperationRequest } from 'executor/types';
import { afterAll, beforeAll, expect, test } from 'vitest';
import { createEvidenceRegistry } from 'context/evidence';
import { ExecutorError, FakeExecutor } from 'executor/fake';
import type { ChatRequest, ModelClient } from 'models/types';
import { SessionHost } from '../../../packages/executor/src/reconcileHost.js';
import { composeSessions } from '../../../packages/executor/src/sessions.js';
import { createSessionsApp } from '../../../services/api/src/routes/sessions.js';
import { createCodingLoop } from '../loop.js';
import { assign, binding, call, database } from './support.js';

let db: Awaited<ReturnType<typeof database>>;
beforeAll(async () => { db = await database(); }, 120000);
afterAll(async () => { await db?.close(); });

test.each([false, true])('the public resume route drives the original recipe, PostTool confirmation = %s', async askAfter => {
  const b = binding(), sessionId = randomUUID(), { owner, request } = await assign(db, b);
  const effects: string[] = [];
  const executor = new FakeExecutor({ execute(req) { effects.push(req.operationId); return { exit_code: 0 }; } });
  const task = { input: 'Check the fixture.', model: 'local', tenantId: b.tenantId, capabilities: [] };
  const model: ModelClient = { async *stream(req) {
    if (req.messages.some(m => m.toolCallId === 'cmd')) yield { text: 'confirmed command completed' };
    else yield { toolCalls: [call('cmd', 'run_command', { command: ['true'] })] };
  } };
  const { recipe, adapters } = createCodingLoop({
    assignment: request, binding: b, sessionId, task, profileId: request.profileId, sourceId: request.sourceId,
    recipeVersion: 'http-confirm', mode: 'interactive', registry: createEvidenceRegistry(db.pool),
    reconciliation: { executor, db: db.client, owners: new Map([[b.workspaceId, owner]]), policyVersion: 'fixture' },
    profile: { name: 'C1', context: 'none', offload: false, hooks: ['coding-command-approval', ...(askAfter ? ['confirm-display'] : [])], subagents: false,
      skills: false, toolLoading: 'eager', systemPrompt: false, promptLayout: 'stable_prefix', budget: { modelCalls: 2, toolCalls: 1 } },
    model, extensions: askAfter ? [{ name: 'confirm', hooks: [{ name: 'confirm-display', events: ['PostTool'],
      async run() { return { kind: 'ask', reason: 'acknowledge command result' }; } }] }] : [],
  });
  const token = randomUUID();
  const host = new SessionHost({ connectionString: db.url, tenantId: b.tenantId, sessionToken: token,
    adapters, recipes: new Map([['coding', recipe]]),
    coordinator: { async acquire() { return owner; }, facts: { async inspect() { return { kind: 'unavailable' }; } } } });
  const { app } = composeSessions(host, (store, tools) => createSessionsApp({ store, tools, token, tenantId: b.tenantId, model }));
  const resume = () => app.fetch(new Request('http://localhost/v1/sessions/' + sessionId + '/resume', {
    method: 'POST', headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' },
    body: JSON.stringify({ input: 'Approved' }),
  }));
  try {
    await host.start();
    expect(await host.startScheduled(sessionId, task, 'coding', new AbortController().signal)).toMatchObject({
      status: 'NEEDS_APPROVAL', errorCode: 'APPROVAL_REQUIRED',
    });
    expect(effects).toEqual([]);
    expect((await resume()).status).toBe(200);
    if (askAfter) {
      const paused = await db.pool.query('SELECT status FROM runs WHERE id=$1', [sessionId]);
      expect(paused.rows[0]!.status).toBe('NEEDS_APPROVAL');
      expect((await resume()).status).toBe(200);
    }
    expect((await resume()).status).toBe(409);
    const events = await db.pool.query("SELECT type,payload_json p FROM run_events WHERE run_id=$1 AND type IN ('resume_accepted','executor_reservation') ORDER BY seq", [sessionId]);
    expect(events.rows.map(r => r.type)).toEqual(['resume_accepted', 'executor_reservation', ...(askAfter ? ['resume_accepted'] : [])]);
    const [decision, reservation] = events.rows.map(r => r.p);
    expect(reservation.source).toEqual({ kind: 'human', decisionId: decision.requestId });
    expect(effects).toEqual([decision.approval.actionKey]);
    const run = (await db.pool.query('SELECT status,budget_json FROM runs WHERE id=$1', [sessionId])).rows[0]!;
    expect(run.status).toBe('DONE');
    expect(run.budget_json.used).toMatchObject({ modelCalls: 2, toolCalls: 1 });
    expect(run.budget_json.result.output).toBe('confirmed command completed');
  } finally { await host.close(); }
});

test.each(['lost hash reply', 'lost primary reply', 'failed delivery transaction', 'changed file during recovery', 'public cancellation'])('delivery after %s', async mode => {
  const b = binding(), sessionId = randomUUID(), token = randomUUID();
  const { owner, request } = await assign(db, b);
  const paths = ['a.txt', 'b.txt', 'c.txt'], text = 'needle';
  const sha256 = createHash('sha256').update(text).digest('hex');
  const sent: OperationRequest[] = [], afterCancel: string[] = [], seen: ChatRequest[] = [];
  let reached!: () => void, release!: () => void, cancelled = false, lost = false, current = text;
  const entered = new Promise<void>(resolve => { reached = resolve; });
  const gate = new Promise<void>(resolve => { release = resolve; });
  class Interrupted extends FakeExecutor {
    override async startOperation(req: OperationRequest) {
      sent.push(req);
      if (cancelled) afterCancel.push(req.toolKind);
      if (mode === 'public cancellation' && req.toolKind === 'read_file') {
        reached();
        await gate;
      }
      const op = await super.startOperation(req);
      const lostKind = mode === 'lost primary reply' ? 'read_file' : 'hash_files';
      if (mode !== 'public cancellation' && req.toolKind === lostKind && !lost) {
        lost = true;
        throw new ExecutorError('runner_start_uncertain', 'operation reply lost');
      }
      return op;
    }
  }
  const executor = new Interrupted({ execute(req) {
    if (req.toolKind === 'search_code') return { matches: paths.map(path => ({ path, line: 1, text })), truncated: false };
    if (req.toolKind === 'hash_files') return { files: (req.args as {paths: string[]}).paths.map(path => ({ path, sha256: createHash('sha256').update(current).digest('hex') })) };
    return { path: (req.args as {path: string}).path, start_line: 1, content: text, sha256 };
  } });
  const task = { tenantId: b.tenantId, input: 'Find the source.', model: 'local', capabilities: [] };
  const model: ModelClient = { async *stream(req) {
    seen.push(structuredClone(req));
    if (req.messages.some(m => m.toolCallId === 'source')) yield { text: 'done' };
    else yield { toolCalls: [mode === 'public cancellation' ? call('source', 'search_code', { query: text })
      : call('source', 'read_file', { path: paths[0] })] };
  } };
  function open() {
    const { recipe, adapters } = createCodingLoop({ assignment: request, sessionId, binding: b, task,
      profileId: request.profileId, sourceId: request.sourceId, recipeVersion: 'delivery', mode: 'interactive',
      reconciliation: { db: db.client, executor, owners: new Map([[b.workspaceId, owner]]), policyVersion: 'fixture' },
      registry: createEvidenceRegistry(db.pool), model,
      profile: { name: 'C1', context: 'none', offload: false, hooks: ['coding-command-approval'], subagents: false,
        skills: false, toolLoading: 'eager', systemPrompt: false, promptLayout: 'stable_prefix', budget: { modelCalls: 2, toolCalls: 1 } } });
    return new SessionHost({ connectionString: db.url, tenantId: b.tenantId, sessionToken: token, recipes: new Map([['coding', recipe]]),
      adapters, coordinator: { async acquire() { return owner; }, facts: { async inspect() { return { kind: 'unavailable' }; } } } });
  }
  let host = open();
  try {
    await host.start();
    const live = host.startScheduled(sessionId, task, 'coding', new AbortController().signal);
    if (mode === 'public cancellation') {
      const { app } = composeSessions(host, (store, tools) => createSessionsApp({ store, tools, tenantId: b.tenantId, token, model }));
      await Promise.race([entered, live.then(() => { throw Error('missing supplemental read'); })]);
      const abort = host.abort.bind(host);
      host.abort = id => {
        const done = abort(id);
        cancelled = true;
        release();
        return done;
      };
      const response = await app.fetch(new Request('http://localhost/v1/sessions/' + sessionId + '/cancel',
        { method: 'POST', headers: { authorization: 'Bearer ' + token } }));
      expect(response.status).toBe(200);
      expect(afterCancel).toEqual([]);
      expect(await live).toMatchObject({ errorCode: 'CANCELLED' });
      expect(seen).toHaveLength(1);
    } else {
      expect(await live).toMatchObject({ status: 'NEEDS_APPROVAL', errorCode: 'ACTION_UNKNOWN' });
      expect(lost).toBe(true);
      expect(seen).toHaveLength(1);
      await host.close();
      if (mode === 'changed file during recovery') current = 'updated';
      if (mode === 'failed delivery transaction') {
        // A sequence increment survives the rollback and proves exactly where the fault fired.
        await db.pool.query(`CREATE SEQUENCE handoff_fault;
          CREATE FUNCTION fail_first_handoff() RETURNS trigger LANGUAGE plpgsql AS $$
          BEGIN
            IF NEW.tool='read_file' AND NEW.status='SUCCEEDED' AND nextval('handoff_fault')=1 THEN
              RAISE EXCEPTION 'once at receipt handoff' USING ERRCODE='40001';
            END IF;
            RETURN NEW;
          END $$;
          CREATE TRIGGER handoff_test BEFORE UPDATE ON actions FOR EACH ROW EXECUTE FUNCTION fail_first_handoff()`);
      }
      host = open();
      await host.start();
      await host.sweep(new AbortController().signal);
      if (mode === 'failed delivery transaction') {
        expect((await db.pool.query('SELECT is_called FROM handoff_fault')).rows[0]?.is_called).toBe(true);
        await db.pool.query('DROP TRIGGER handoff_test ON actions');
      }
      await host.close();
      host = open();
      await host.start();
      await host.sweep(new AbortController().signal);
      const run = (await db.pool.query('SELECT status,budget_json cp FROM runs WHERE id=$1', [sessionId])).rows[0]!;
      expect(run.status).toBe('DONE');
      expect(run.cp.used).toEqual({ modelCalls: 2, toolCalls: 1 });
      const results = (await db.pool.query('SELECT tool,status,action_key,result_json r FROM actions WHERE run_id=$1', [sessionId])).rows;
      const paid = results.find(row => row.tool === 'read_file')!;
      const claim = results.find(row => row.tool === 'reconcile')!.r;
      expect(paid.status).toBe('SUCCEEDED');
      expect(claim.attempts).toHaveLength(1);
      expect(claim.attempts[0].sends).toBe(1);
      expect(sent.filter(req => req.operationId === paid.action_key)).toHaveLength(1);
      const receipt = await executor.inspectOperation(b, paid.action_key);
      expect(receipt?.receiptRef).toBeTruthy();
      expect(claim.operation.receiptRef).toBe(receipt!.receiptRef);
      expect(paid.r).toEqual(receipt!.result);
      const shown = seen[1]!.messages.find(m => m.toolCallId === 'source')!.content;
      if (current === text) expect(JSON.parse(shown)).toEqual(receipt!.result);
      else { expect(shown).toContain('[stale:'); expect(shown).not.toContain(text); }
      expect(await createEvidenceRegistry(db.pool).rows(sessionId)).toMatchObject([{ toolCallId: 'source', stale: current !== text }]);
    }
  } finally { release(); await host.close(); }
}, 30000);

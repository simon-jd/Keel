import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { McpClientPool } from 'mcp-common/clientPool';
import { canonical } from 'runtime/actions';
import { EVENT } from '../idempotency.js';
import { presentLakebridgeTools } from '../tools.js';
import { dataServer } from '../servers.js';
import { stackConfig } from '../stack.js';
import { T, isUnknown, type Policy } from './fixtures/scriptedModel.js';
import { REAL, environOf, realKit, survivors } from './realKit.js';
import { TENANT, approvalText, events, intents, runRow, scriptedServer } from './support.js';

const r = realKit();
const NAMES = ['compare_releases', 'create_refresh_plan', 'execute_refresh', 'get_refresh_job', 'get_release', 'get_run', 'search_runbook'];
const listSchema = z.object({ tools: z.array(z.object({ name: z.string() }).passthrough()) }).passthrough();
const firstRefresh = (consumer: string) => `refresh consumer ${consumer} from null to rel_demo_1`;
const posts = () => r.proxy.count('POST /refresh-jobs');
const byKey = () => r.proxy.received['GET /refresh-jobs/by-key'] ?? 0;

describe.skipIf(!REAL)('B4.1a spec tests against the real light stack', () => {
  it('T1 tools/list returns the seven tools; the model sees the seven lakebridge.* names', async () => {
    const pool = new McpClientPool();
    await pool.connect(dataServer(stackConfig().root, r.lbEnv()));
    try {
      const listed = await pool.rpc('lakebridge', 'tools/list', {}, listSchema, AbortSignal.timeout(15_000));
      expect(listed.tools.map(t => t.name).sort()).toEqual(NAMES);
      const presented = presentLakebridgeTools(pool, await pool.tools(), { connectionString: r.url, tenantId: TENANT, now: () => new Date() });
      expect(presented.map(t => t.name).sort()).toEqual(NAMES.map(T));
    } finally { await pool.close(); }
  });

  it('T-F the scripted MCP server publishes exactly the real tools/list (names, descriptions, annotations, schemas)', async () => {
    const list = async (config: Parameters<McpClientPool['connect']>[0]) => {
      const pool = new McpClientPool();
      await pool.connect(config);
      try { return (await pool.rpc('lakebridge', 'tools/list', {}, listSchema, AbortSignal.timeout(15_000))).tools; } finally { await pool.close(); }
    };
    const real = await list(dataServer(stackConfig().root, r.lbEnv()));
    const scripted = await list(scriptedServer({ url: r.proxy.url, agentToken: r.stack.agentToken, datasetId: r.stack.datasetId }));
    const norm = (tools: Record<string, unknown>[]) => canonical(tools.map(t => ({ name: t['name'], description: t['description'], annotations: t['annotations'], inputSchema: t['inputSchema'], outputSchema: t['outputSchema'] })).sort((a, b) => String(a.name).localeCompare(String(b.name))));
    expect(norm(scripted)).toBe(norm(real));
  });

  it('T-ENV the real MCP child gets only the LakeBridge variables and never the human token or the DSN password', async () => {
    const mark = randomUUID();
    const pool = new McpClientPool();
    await pool.connect(dataServer(stackConfig().root, r.lbEnv(), { mark }));
    try {
      const env = environOf(mark);
      expect(env).toBeDefined();
      const allowed = new Set(['LB_BRIDGE_URL', 'LB_DATASET_ID', 'LB_AGENT_TOKEN', 'PYTHONDONTWRITEBYTECODE', 'HOME', 'LOGNAME', 'PATH', 'SHELL', 'TERM', 'USER', 'HOLDFAST_PROC_TAG', 'HOLDFAST_LB_MCP_MARK']);
      expect(Object.keys(env!).filter(key => !allowed.has(key))).toEqual([]);
      for (const value of Object.values(env!)) for (const secret of r.stack.forbidden) expect(value.includes(secret)).toBe(false);
    } finally { await pool.close(); }
  });

  it('T2 the intent is persisted before WAITING_APPROVAL; the pause event carries plan_id and plan_hash', async () => {
    const consumer = await r.consumer();
    const h = await r.harness(r.policy());
    expect(await h.s.start(h.runId, firstRefresh(consumer))).toMatchObject({ status: 'NEEDS_APPROVAL', errorCode: 'APPROVAL_REQUIRED' });
    const all = await events(r.url, h.runId);
    const intent = all.find(e => e.type === EVENT.intent)!;
    const plan = intent.payload as { planId: string; planHash: string };
    const ask = all.find(e => e.type === 'hook' && (e.payload as { event: string; decision: string }).event === 'PostTool' && (e.payload as { decision: string }).decision === 'ask')!;
    const waiting = all.find(e => e.type === 'waiting_approval')!;
    expect(intent.seq).toBeLessThan(ask.seq);
    expect(ask.seq).toBeLessThanOrEqual(waiting.seq);
    expect((ask.payload as { reason: string }).reason).toContain(`plan_hash=${plan.planHash}`);
    const stored = await r.stack.bridgeSql<{ plan_hash: string }>('SELECT plan_hash FROM {control}.plans WHERE plan_id=$1', [plan.planId]);
    expect(stored[0]!.plan_hash).toBe(plan.planHash);
  });

  it('T3/T4 no idempotency_key reaches the model; the harness submits the stored key; one resume runs execute once', async () => {
    const consumer = await r.consumer();
    const h = await r.harness(r.policy());
    r.proxy.reset();
    const { intent, approvalId } = await r.pausedAndApproved(h, firstRefresh(consumer));
    const done = await h.s.resume(h.runId, approvalText(approvalId, intent.planHash));
    expect(done.status).toBe('DONE');
    for (const req of h.model.requests) expect(JSON.stringify(req.tools)).not.toContain('idempotency_key');
    expect(JSON.stringify(h.model.requests)).not.toContain(intent.intentId);
    expect(JSON.stringify(h.model.requests.map(q => q.messages))).not.toContain('idempotency_key');
    const submitted = r.proxy.records.filter(x => x.route === 'POST /refresh-jobs').map(x => (x.body as { idempotency_key: string }).idempotency_key);
    expect(submitted).toEqual([intent.intentId]);
    for (const x of r.proxy.records.filter(x => x.route === 'GET /refresh-jobs/by-key')) expect(x.path).toBe(`/refresh-jobs/by-key/${intent.intentId}`);
    expect(await r.jobRows(intent.planId, approvalId)).toBe(1);
    const keys = await r.stack.bridgeSql<{ idempotency_key: string }>('SELECT idempotency_key FROM {control}.jobs WHERE plan_id=$1', [intent.planId]);
    expect(keys.map(k => k.idempotency_key)).toEqual([intent.intentId]);
  });

  it('T5 an approval for a different plan_hash stops before Bridge; another plan\'s id with this hash is refused by Bridge', async () => {
    const consumer = await r.consumer();
    const a = await r.harness(r.policy());
    await a.s.start(a.runId, firstRefresh(consumer));
    const b = await r.harness(r.policy());
    await b.s.start(b.runId, firstRefresh(consumer));
    const [ia] = await intents(r.url, a.runId);
    const [ib] = await intents(r.url, b.runId);
    const approvalB = await r.approve(ib!.planId, ib!.planHash);
    r.proxy.reset();
    const calls = a.model.requests.length;
    const stopped = await a.s.resume(a.runId, approvalText(approvalB, ib!.planHash));
    expect(stopped).toMatchObject({ status: 'FAILED', reason: 'PLAN_HASH_MISMATCH' });
    expect((await intents(r.url, a.runId))[0]!.terminal).toEqual({ code: 'PLAN_HASH_MISMATCH', source: 'harness' });
    expect(byKey() + posts()).toBe(0);
    expect(a.model.requests.length).toBe(calls);
    const v = await r.harness(r.policy());
    await v.s.start(v.runId, firstRefresh(consumer));
    const [iv] = await intents(r.url, v.runId);
    expect((await v.s.resume(v.runId, approvalText(approvalB, iv!.planHash))).status).toBe('DONE');
    expect((await intents(r.url, v.runId))[0]!.terminal).toEqual({ code: 'APPROVAL_REQUIRED', source: 'bridge' });
    expect(await r.jobRows(iv!.planId, approvalB)).toBe(0);
    expect(ia).toBeDefined();
  });

  it('T6 lost reply, a new model round and a restarted control process: exactly one jobs row for the plan and approval', async () => {
    const consumer = await r.consumer();
    const h = await r.harness(r.policy());
    const { intent, approvalId } = await r.pausedAndApproved(h, firstRefresh(consumer));
    r.proxy.reset();
    r.proxy.faults.replyWindow = { gets: 2 };
    const killed = await r.worker({ action: 'resume', runId: h.runId, input: approvalText(approvalId, intent.planHash), policy: 'kill-next-round', failpoint: 'lb_model_round' });
    expect(killed.signal, killed.stderr).toBe('SIGKILL');
    expect(killed.stdout.trim().split('\n').at(-1)).toBe('FAILPOINT lb_model_round');
    expect(await survivors(killed.mark)).toEqual([]);
    expect(await r.jobRows(intent.planId, approvalId)).toBe(1);
    expect((await intents(r.url, h.runId))[0]!.job).toBeUndefined();
    expect((await runRow(r.url, h.runId))!.status).toBe('RUNNING');
    const recovered = await r.worker({ action: 'recover', runId: h.runId, policy: 'kill-next-round' });
    expect(recovered.code, recovered.stderr).toBe(0);
    expect(recovered.result!.status).toBe('DONE');
    expect(await r.jobRows(intent.planId, approvalId)).toBe(1);
    expect(posts()).toBe(1);
    const view = (await intents(r.url, h.runId))[0]!;
    const job = await r.stack.bridgeSql<{ job_id: string }>('SELECT job_id FROM {control}.jobs WHERE plan_id=$1 AND approval_id=$2', [intent.planId, approvalId]);
    expect(view.job?.jobId).toBe(job[0]!.job_id);
    expect(view.terminal).toBeUndefined();
    expect(view.unresolved).toBeUndefined();
  });

  it('T7 two user-initiated rebuilds with identical parameters get two keys and two jobs; so does a second identical run', async () => {
    const consumer = await r.consumer();
    await r.stack.refreshTo(consumer, null, 'rel_demo_1');
    await r.stack.refreshTo(consumer, 'rel_demo_1', 'rel_demo_2');
    const task = `rebuild consumer ${consumer} at rel_demo_2`;
    const h = await r.harness(r.rebuildTwice(consumer));
    await h.s.start(h.runId, task);
    const [i1] = await intents(r.url, h.runId);
    const a1 = await r.approve(i1!.planId, i1!.planHash);
    expect((await h.s.resume(h.runId, approvalText(a1, i1!.planHash))).status).toBe('NEEDS_APPROVAL');
    const i2 = (await intents(r.url, h.runId))[1]!;
    const a2 = await r.approve(i2.planId, i2.planHash);
    const done = await h.s.resume(h.runId, approvalText(a2, i2.planHash));
    expect(done.status).toBe('DONE');
    expect(done.budget.toolCalls).toBe(10);
    const compares = h.model.requests.flatMap(q => q.messages).flatMap(m => m.toolCalls ?? []).filter(c => c.name === T('compare_releases'));
    expect(new Set(compares.map(c => canonical(c.args))).size).toBe(1);
    const views = await intents(r.url, h.runId);
    expect(new Set(views.map(v => v.intentId)).size).toBe(2);
    expect(await r.jobRows(i1!.planId, a1)).toBe(1);
    expect(await r.jobRows(i2.planId, a2)).toBe(1);
    const second = await r.harness(r.policy());
    await second.s.start(second.runId, task);
    const [i3] = await intents(r.url, second.runId);
    const a3 = await r.approve(i3!.planId, i3!.planHash);
    const out = await second.s.resume(second.runId, approvalText(a3, i3!.planHash));
    expect(out.status).toBe('DONE');
    expect(out.budget.toolCalls).toBe(5);
    expect(i3!.intentId).not.toBe(i1!.intentId);
    expect(await r.jobRows(i3!.planId, a3)).toBe(1);
  });

  it('T8 STALE_PLAN after a competing publication is surfaced and not retried', async () => {
    const consumer = await r.consumer();
    const policy: Policy = view => {
      const executes = view.results.filter(x => x.name === T('execute_refresh'));
      if (executes.length === 1 && executes[0]!.result?.['ok'] === false && !isUnknown(executes[0])) return { calls: [{ name: T('execute_refresh'), args: executes[0]!.args }] };
      return r.policy()(view);
    };
    const h = await r.harness(policy);
    const { intent, approvalId } = await r.pausedAndApproved(h, firstRefresh(consumer));
    await r.stack.refreshTo(consumer, null, 'rel_demo_1');
    r.proxy.reset();
    expect((await h.s.resume(h.runId, approvalText(approvalId, intent.planHash))).status).toBe('DONE');
    expect((await intents(r.url, h.runId))[0]!.terminal).toEqual({ code: 'STALE_PLAN', source: 'bridge' });
    expect(posts()).toBe(1);
    const results = h.model.requests.at(-1)!.messages.filter(m => m.role === 'tool').map(m => JSON.parse(m.content) as { error?: { code: string } });
    expect(results.slice(-2).map(x => x.error?.code)).toEqual(['STALE_PLAN', 'STALE_PLAN']);
    expect(await r.jobRows(intent.planId, approvalId)).toBe(0);
  });

  it('T-ORPHAN the real MCP child exits when its harness process is SIGKILLed', async () => {
    const consumer = await r.consumer();
    const h = await r.harness(r.policy());
    const { intent, approvalId } = await r.pausedAndApproved(h, firstRefresh(consumer));
    const killed = await r.worker({ action: 'resume', runId: h.runId, input: approvalText(approvalId, intent.planHash), failpoint: 'lb_before_lookup' });
    expect(killed.signal).toBe('SIGKILL');
    expect(await survivors(killed.mark)).toEqual([]);
    const recovered = await r.worker({ action: 'recover', runId: h.runId });
    expect(recovered.result?.status).toBe('DONE');
    expect(await r.jobRows(intent.planId, approvalId)).toBe(1);
  });
});

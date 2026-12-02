import { randomUUID } from 'node:crypto';
import { afterAll, afterEach, beforeAll, beforeEach, expect } from 'vitest';
import type { DataSession } from '../session.js';
import { ScriptedBridge } from './fixtures/scriptedBridge.js';
import { T, operator, scriptedModel, type Policy, type ScriptedModel } from './fixtures/scriptedModel.js';
import { database, intents, scriptedServer, session, sql } from './support.js';

export const TASK = 'refresh consumer c1 from rel_demo_1 to rel_demo_2';

/** Per-file Postgres, per-test scripted Bridge with consumer c1, and helpers shared by the scripted session suites. */
export function kit() {
  const state: { db?: Awaited<ReturnType<typeof database>>; bridge?: ScriptedBridge } = {};
  const open: DataSession[] = [];
  beforeAll(async () => { state.db = await database(); });
  afterAll(async () => { await state.db?.close(); });
  beforeEach(async () => { state.bridge = new ScriptedBridge(); await state.bridge.start(); state.bridge.register('c1'); });
  afterEach(async () => { await Promise.all(open.splice(0).map(s => s.close().catch(() => {}))); await state.bridge?.stop(); });
  const k = {
    get url() { return state.db!.url; },
    get bridge() { return state.bridge!; },
    async harness(policy: Policy = operator(), now?: () => Date): Promise<{ s: DataSession; model: ScriptedModel; runId: string }> {
      const model = scriptedModel(policy);
      const s = await session(state.db!.url, scriptedServer(state.bridge!), model, now);
      open.push(s);
      return { s, model, runId: randomUUID() };
    },
    async another(policy: Policy, runId: string): Promise<{ s: DataSession; model: ScriptedModel; runId: string }> {
      const h = await k.harness(policy);
      return { ...h, runId };
    },
    async humanApprove(planId: string, planHash: string, token?: string): Promise<{ status: number; body: { approval_id?: string; error?: { code: string } } }> {
      const res = await fetch(`${state.bridge!.url}/refresh-plans/${planId}/approvals`, { method: 'POST', headers: { Authorization: `Bearer ${token ?? state.bridge!.humanToken}`, 'content-type': 'application/json' }, body: JSON.stringify({ plan_hash: planHash, decision: 'approved' }) });
      return { status: res.status, body: await res.json() as { approval_id?: string } };
    },
    async pausedAndApproved(h: { s: DataSession; runId: string }, task = TASK) {
      const paused = await h.s.start(h.runId, task);
      expect(paused).toMatchObject({ status: 'NEEDS_APPROVAL', errorCode: 'APPROVAL_REQUIRED' });
      const [intent] = await intents(state.db!.url, h.runId);
      const approval = await k.humanApprove(intent!.planId, intent!.planHash);
      expect(approval.status).toBe(201);
      return { intent: intent!, approvalId: approval.body.approval_id! };
    },
    byKey: () => state.bridge!.received['GET /refresh-jobs/by-key'] ?? 0,
    posts: () => state.bridge!.count('POST /refresh-jobs'),
    toolSteps: (runId: string, name: string) => sql<{ seq: number }>(state.db!.url, "SELECT seq FROM steps WHERE run_id=$1 AND kind='tool' AND payload_json->>'name'=$2 ORDER BY seq", [runId, T(name)]),
    toolResults: (model: ScriptedModel) => model.requests.at(-1)!.messages.filter(m => m.role === 'tool').map(m => JSON.parse(m.content) as { ok?: boolean; error?: { code: string }; holdfast?: { final?: boolean; outcome?: string }; data?: { job_id?: string } }),
  };
  return k;
}

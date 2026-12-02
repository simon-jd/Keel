import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { readdirSync, readFileSync, utimesSync, writeFileSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, expect } from 'vitest';
import type { ChatRequest } from 'models/types';
import { dataServer } from '../servers.js';
import type { DataOutcome, DataSession } from '../session.js';
import { startStack, stackConfig, type Stack } from '../stack.js';
import { BridgeProxy } from './fixtures/bridgeProxy.js';
import { T, approvalIn, realOperator, scriptedModel, type Policy, type ScriptedModel } from './fixtures/scriptedModel.js';
import { database, intents, session, sleep } from './support.js';

export const REAL = process.env['HOLDFAST_REAL_LAKEBRIDGE'] === '1';
const WORKER = fileURLToPath(new URL('./crashWorker.ts', import.meta.url));
const CWD = fileURLToPath(new URL('..', import.meta.url));
export type Child = { code: number | null; signal: NodeJS.Signals | null; stdout: string; stderr: string; result?: DataOutcome; requests?: ChatRequest[]; mark: string };

/** One Holdfast store, one real light stack and one proxy per file; LakeBridge's tree must be untouched at the end. */
export function realKit() {
  const state: { db?: Awaited<ReturnType<typeof database>>; stack?: Stack; proxy?: BridgeProxy; stamp?: string } = {};
  const state_ = state;
  const open: DataSession[] = [];
  let consumers = 0;
  beforeAll(async () => {
    if (!REAL) return;
    const dir = mkdtempSync(join(tmpdir(), 'hf-lb-stamp-'));
    state.stamp = join(dir, 'stamp');
    writeFileSync(state.stamp, '');
    const past = new Date(Date.now() - 2000);
    utimesSync(state.stamp, past, past);
    state.db = await database();
    state.stack = await startStack();
    state.proxy = new BridgeProxy(state.stack.url);
    await state.proxy.start();
  }, 600_000);
  afterAll(async () => {
    if (!REAL) return;
    await Promise.all(open.splice(0).map(s => s.close().catch(() => {})));
    await state.proxy?.stop();
    await state.stack?.stop();
    await state.db?.close();
    const changed = spawnSync('find', [stackConfig().root, '-newer', state.stamp!, '-not', '-path', '*/.venv*', '-print'], { encoding: 'utf8' }).stdout.trim();
    expect(changed, 'LakeBridge tree was written').toBe('');
  }, 120_000);
  const r = {
    get url() { return state.db!.url; },
    get stack() { return state.stack!; },
    get proxy() { return state.proxy!; },
    lbEnv() { return { LB_BRIDGE_URL: state.proxy!.url, LB_DATASET_ID: state.stack!.datasetId, LB_AGENT_TOKEN: state.stack!.agentToken }; },
    async consumer(): Promise<string> { const id = `c${++consumers}_${randomUUID().slice(0, 8)}`; await state.stack!.register(id); return id; },
    policy(options: Parameters<typeof realOperator>[1] = {}): Policy { return realOperator({ waitComparison: id => state.stack!.waitComparison(id), waitJob: id => state.stack!.waitJob(id) }, options); },
    async harness(policy: Policy, mark?: string): Promise<{ s: DataSession; model: ScriptedModel; runId: string }> {
      const model = scriptedModel(policy);
      const s = await session(state.db!.url, dataServer(stackConfig().root, r.lbEnv(), mark ? { mark } : undefined), model);
      open.push(s);
      return { s, model, runId: randomUUID() };
    },
    async approve(planId: string, planHash: string): Promise<string> {
      const res = await state.stack!.human('POST', `/refresh-plans/${planId}/approvals`, { plan_hash: planHash, decision: 'approved' });
      expect(res.status).toBe(201);
      return String(res.body['approval_id']);
    },
    async pausedAndApproved(h: { s: DataSession; runId: string }, task: string) {
      const paused = await h.s.start(h.runId, task);
      expect(paused).toMatchObject({ status: 'NEEDS_APPROVAL', errorCode: 'APPROVAL_REQUIRED' });
      const [intent] = await intents(state.db!.url, h.runId);
      return { intent: intent!, approvalId: await r.approve(intent!.planId, intent!.planHash) };
    },
    /** T7: one run rebuilds `consumer` at rel_demo_2 twice with identical parameters (5 tool calls each). */
    rebuildTwice(consumer: string): Policy {
      const base = r.policy();
      return view => {
        const reads = view.results.filter(x => x.name === T('get_refresh_job'));
        const creates = view.results.filter(x => x.name === T('create_refresh_plan'));
        if (reads.length === 1 && creates.length === 1) {
          const firstCompare = view.results.find(x => x.name === T('compare_releases'))!;
          const last = view.results.filter(x => x.name === T('compare_releases')).at(-1)!;
          const state = last.result?.['data'] as { state?: string; comparison_id?: string } | undefined;
          if (last.round < reads[0]!.round) return { calls: [{ name: T('compare_releases'), args: firstCompare.args }] };
          if (state?.state !== 'COMPLETE') return { calls: [{ name: T('compare_releases'), args: firstCompare.args }], waitFor: () => state?.comparison_id ? state_.stack!.waitComparison(state.comparison_id) : Promise.resolve() };
          return { calls: [{ name: T('create_refresh_plan'), args: { request: { comparison_id: state.comparison_id, consumer_id: consumer, rebuild: true } } }] };
        }
        if (creates.length === 2) {
          const executes = view.results.filter(x => x.name === T('execute_refresh'));
          if (executes.length === 1) {
            const approval = approvalIn(view.lastUser);
            if (!approval) return { text: 'waiting' };
            return { calls: [{ name: T('execute_refresh'), args: { request: { plan_id: (creates[1]!.result!['data'] as { plan_id: string }).plan_id, approval_id: approval.approvalId } } }] };
          }
          const exec = executes.at(-1)!;
          if (reads.length === 1 && exec.result?.['ok'] === true) {
            const jobId = (exec.result['data'] as { job_id: string }).job_id;
            return { calls: [{ name: T('get_refresh_job'), args: { request: { job_id: jobId } } }], waitFor: () => state_.stack!.waitJob(jobId) };
          }
          return { text: 'both rebuilds finished' };
        }
        return base(view);
      };
    },
    jobRows: async (planId: string, approvalId: string) => Number((await state.stack!.bridgeSql<{ n: string }>('SELECT count(*) AS n FROM {control}.jobs WHERE plan_id=$1 AND approval_id=$2', [planId, approvalId]))[0]!.n),
    /** One DataSession entry in a child with the real ops MCP server (crash runner of §8). */
    worker(opts: { action: 'start' | 'resume' | 'recover'; runId: string; input?: string; policy?: string; failpoint?: string; env?: Record<string, string> }): Promise<Child> {
      const mark = randomUUID();
      const env: NodeJS.ProcessEnv = {
        ...process.env, CRASH_DB: state.db!.url, CRASH_RUN: opts.runId, CRASH_ACTION: opts.action, CRASH_INPUT: opts.input ?? '', CRASH_POLICY: opts.policy ?? 'operator', CRASH_MARK: mark,
        CRASH_SERVER: 'real', LAKEBRIDGE_ROOT: stackConfig().root, CRASH_BRIDGE: JSON.stringify({ url: state.proxy!.url, agentToken: state.stack!.agentToken, datasetId: state.stack!.datasetId }), ...(opts.env ?? {}),
      };
      if (opts.failpoint) env['HOLDFAST_FAILPOINT'] = opts.failpoint; else delete env['HOLDFAST_FAILPOINT'];
      return new Promise(resolve => {
        const child = spawn(process.execPath, ['--import', 'tsx', WORKER], { cwd: CWD, env, stdio: ['ignore', 'pipe', 'pipe'] });
        let stdout = ''; let stderr = '';
        child.stdout.on('data', (d: Buffer) => { stdout += d.toString(); });
        child.stderr.on('data', (d: Buffer) => { stderr += d.toString(); });
        const timer = setTimeout(() => child.kill('SIGKILL'), 180_000);
        child.on('close', (code, signal) => {
          clearTimeout(timer);
          const line = (prefix: string) => stdout.split('\n').find(l => l.startsWith(prefix + ' '))?.slice(prefix.length + 1);
          const result = line('RESULT'); const requests = line('REQUESTS');
          resolve({ code, signal, stdout, stderr, mark, ...(result ? { result: JSON.parse(result) as DataOutcome } : {}), ...(requests ? { requests: JSON.parse(requests) as ChatRequest[] } : {}) });
        });
      });
    },
  };
  return r;
}

/** Processes still carrying an MCP child mark after up to `ms`; survivors are killed (T-ORPHAN). */
export async function survivors(mark: string, ms = 5000): Promise<number[]> {
  const deadline = Date.now() + ms;
  let found: number[] = [];
  do {
    found = [];
    for (const entry of readdirSync('/proc')) {
      if (!/^\d+$/.test(entry)) continue;
      try { if (readFileSync(`/proc/${entry}/environ`, 'latin1').split('\0').includes(`HOLDFAST_LB_MCP_MARK=${mark}`)) found.push(Number(entry)); } catch { /* gone */ }
    }
    if (!found.length) return [];
    await sleep(100);
  } while (Date.now() < deadline);
  for (const pid of found) { try { process.kill(pid, 'SIGKILL'); } catch { /* gone */ } }
  return found;
}
/** Environment of the live process carrying `mark` (the real MCP child), as key → value. */
export function environOf(mark: string): Record<string, string> | undefined {
  for (const entry of readdirSync('/proc')) {
    if (!/^\d+$/.test(entry)) continue;
    try {
      const vars = readFileSync(`/proc/${entry}/environ`, 'latin1').split('\0').filter(Boolean);
      if (vars.includes(`HOLDFAST_LB_MCP_MARK=${mark}`)) return Object.fromEntries(vars.map(v => [v.slice(0, v.indexOf('=')), v.slice(v.indexOf('=') + 1)]));
    } catch { /* gone */ }
  }
  return undefined;
}

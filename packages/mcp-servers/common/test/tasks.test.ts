import { spawn, type ChildProcess } from 'node:child_process';
import { randomBytes, randomUUID, generateKeyPairSync } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from 'vitest';
import { z } from 'zod';
import { hash, canonical } from 'runtime/actions';
import { authorizeCall } from 'runtime/tools';
import type { Approval, Deps, SecurityPolicy } from 'runtime/types';
import { ApprovalAuthority } from 'mcp-common/approval';
import { McpClientPool } from 'mcp-common/clientPool';
import { ActionJournal } from 'mcp-common/journal';
import { startServer, type ServerOptions } from 'mcp-common/server';
import { callToolAsTask, cancelRunTasks, bindTaskClient, setTaskClock, updateTask, lastTaskWire } from 'mcp-common/tasks/client';
import { taskHandleSchema } from 'mcp-common/tasks/protocol';
import { createTaskServer, taskLog, resetTaskLog, type TaskEffectContext, type TaskServer, type TaskToolSpec } from 'mcp-common/tasks/server';
import { githubTaskTools, type GithubConfig } from '../../github/src/index.js';
import { startFixtures, type World } from '../../../../services/fixtures/src/server.js';
import { authConfig, client, database, jwt, keys } from './helpers.js';

const HEAD = 'a'.repeat(40);
const EVIDENCE_COMMAND = 'HOLDFAST_WRITE_TASK_EVIDENCE=1 .tools/pnpm/node_modules/.bin/pnpm --filter mcp-common exec vitest run test/tasks.test.ts';
const EVIDENCE_NAMES = ['client_kill_poll', 'reply_drop_rerun', 'reply_drop_watch', 'after_reserve', 'input_restart', 'before_fixture', 'after_fixture', 'after_posted'] as const;
const root = fileURLToPath(new URL('../../../../', import.meta.url));
const countersSchema = z.object({
  toolsCall: z.record(z.string(), z.number()),
  tasksGet: z.number(),
  runStarts: z.number(),
  fencedWrites: z.number(),
}).strict();

type FaultCase = {
  name: string;
  tool: string;
  failpoint: string;
  rerunCount: number;
  watchCount: number;
  duplicateRuns: number;
  manualReason: string | null;
  recoveryMs: number;
};

const cases: FaultCase[] = [];
const approvals: Approval[] = [];
let lingerRelease: (() => void) | undefined;
let finishRelease: (() => void) | undefined;
let db: Awaited<ReturnType<typeof database>>;
let fx: Awaited<ReturnType<typeof startFixtures>>;
let approvalKey: Buffer;
let authority: ApprovalAuthority;
let tasks: TaskServer;
let server: Awaited<ReturnType<typeof startServer>>;
let pool: McpClientPool;
let githubConfig: GithubConfig;
const appKeys = generateKeyPairSync('rsa', { modulusLength: 2048 });

function world(checkDelayMs: number, checks: World['github']['checks']): World {
  return {
    seed: 1,
    injections: [],
    github: {
      appId: '42', webhookSecret: 'fixture-signing', checkDelayMs,
      installations: [{ id: 123, repositories: ['fixture/repo', 'fixture/ghost'] }],
      repos: [{ full_name: 'fixture/repo', default_branch: 'main', updated_at: '2026-11-25T12:00:00.000Z' }],
      checks, issues: [],
    },
    google: { sub: 's', emailAddress: 'a@example.test', historyId: '1', messages: [], drafts: [], events: [] },
    slack: { userId: 'U', teamId: 'T', signingSecret: 'fixture-signing', messages: [] },
    salesforce: { userId: 'u', organizationId: 'o', apiVersion: 'v66.0', objects: {} },
  };
}

const failingCheck = { repo: 'fixture/repo', id: 1, name: 'ci', status: 'completed', conclusion: 'failure', head_sha: HEAD };
const runningCheck = { repo: 'fixture/repo', id: 1, name: 'ci', status: 'in_progress', conclusion: null, head_sha: HEAD };
const rerunArgs = { owner: 'fixture', repo: 'repo', ref: 'main' };
const waitArgs = { owner: 'fixture', repo: 'repo', ref: 'main', timeoutSec: 30 };

function realSleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(resolve, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(new Error('CANCELLED'));
    };
    if (signal.aborted) onAbort();
    else signal.addEventListener('abort', onAbort, { once: true });
  });
}

async function resetWorld(checkDelayMs: number, checks: World['github']['checks']): Promise<void> {
  const response = await fetch(`${fx.url}/admin/reset`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ world: world(checkDelayMs, checks) }),
  });
  if (!response.ok) throw new Error(`reset ${response.status}`);
}

async function endpoints(): Promise<Record<string, number>> {
  const body = await fetch(`${fx.url}/admin/calls`).then(async (response) => response.json() as Promise<{ endpoints: Record<string, number> }>);
  return body.endpoints;
}

function countOf(map: Record<string, number>, key: string): number {
  return map[key] ?? 0;
}

async function counters() {
  return pool.rpc('github', 'holdfast/task_counters', {}, countersSchema, AbortSignal.timeout(12000));
}

async function cleanDb(): Promise<void> {
  await db.pool.query('DELETE FROM mcp_tasks');
  await db.pool.query('DELETE FROM actions');
  await db.pool.query('DELETE FROM mcp_actions');
  await db.pool.query('DELETE FROM mcp_task_server');
  await db.pool.query('DELETE FROM runs');
  approvals.length = 0;
  resetTaskLog();
  lingerRelease = undefined;
  finishRelease = undefined;
}

async function seed(tool: string, args: unknown, callId = randomBytes(32).toString('hex')): Promise<{ runId: string; callId: string; binding: Approval }> {
  const runId = randomUUID();
  const argsHash = hash(args);
  await db.pool.query(`INSERT INTO runs (id, tenant_id, status, budget_json) VALUES ($1, 'tenant-a', 'RUNNING', '{}')`, [runId]);
  await db.pool.query(`INSERT INTO actions (action_key, run_id, tool, args_hash) VALUES ($1, $2, $3, $4)`, [callId.length === 64 ? callId : randomBytes(32).toString('hex'), runId, tool, argsHash]);
  const actionKey = callId.length === 64 ? callId : (await db.pool.query<{ action_key: string }>('SELECT action_key FROM actions WHERE run_id = $1', [runId])).rows[0]!.action_key;
  if (callId.length !== 64) {
    await db.pool.query('UPDATE actions SET action_key = $1 WHERE run_id = $2', [actionKey, runId]);
  }
  const binding: Approval = { tenantId: 'tenant-a', runId, tool, actionKey, argsHash };
  if (callId.length === 64) approvals.push(binding);
  else approvals.push(binding);
  return { runId, callId, binding };
}

function extraTools(): TaskToolSpec[] {
  return [
    {
      name: 'ask_note', description: 'Asks for a note.', schema: z.object({}).strict(), scopes: ['checks:read'], sideEffect: true, server: tasks,
      ttlMs: () => 60_000, pollIntervalMs: 500,
      run: async (_args, ctx) => {
        const input = await ctx.requestInput({ note: {} });
        const note = input['note'];
        const text = note && typeof note === 'object' && 'text' in note ? (note as { text: unknown }).text : note;
        return { note: text };
      },
    },
    {
      name: 'pair_note', description: 'Asks for two values.', schema: z.object({}).strict(), scopes: ['checks:read'], sideEffect: true, server: tasks,
      ttlMs: () => 60_000, pollIntervalMs: 500,
      run: async (_args, ctx) => ctx.requestInput({ a: {}, b: {} }),
    },
    {
      name: 'linger', description: 'Stays working until released.', schema: z.object({}).strict(), scopes: ['checks:read'], sideEffect: false, server: tasks,
      ttlMs: () => 60_000, pollIntervalMs: 500,
      run: (_args, ctx) => new Promise((resolve, reject) => {
        lingerRelease = () => resolve({ ok: true });
        ctx.signal.addEventListener('abort', () => reject(new Error('CANCELLED')), { once: true });
      }),
    },
    {
      name: 'note_rerun', description: 'Asks for a note, then reruns checks.', schema: z.object({ owner: z.string(), repo: z.string(), ref: z.string() }).strict(),
      scopes: ['checks:write'], sideEffect: true, server: tasks, ttlMs: () => 180_000, pollIntervalMs: 500,
      run: async (args, ctx) => {
        await ctx.requestInput({ note: {} });
        const { executeRerunChecks } = await import('../../github/src/index.js');
        return executeRerunChecks(githubConfig, args, ctx as TaskEffectContext);
      },
    },
    {
      name: 'binary_log', description: 'Returns text that jsonb cannot store.', schema: z.object({}).strict(), scopes: ['checks:read'], sideEffect: false, server: tasks,
      ttlMs: () => 60_000, pollIntervalMs: 500,
      run: async () => ({ log: 'ELF\u0000 cut \ud83d end' }),
    },
    {
      name: 'finish_later', description: 'Returns when released.', schema: z.object({}).strict(), scopes: ['checks:read'], sideEffect: true, server: tasks,
      ttlMs: () => 60_000, pollIntervalMs: 500,
      run: (_args, ctx) => new Promise((resolve, reject) => {
        finishRelease = () => resolve({ done: true });
        ctx.signal.addEventListener('abort', () => reject(new Error('CANCELLED')), { once: true });
      }),
    },
  ];
}

async function boot(checkDelayMs = 0, checks: World['github']['checks'] = [failingCheck]): Promise<void> {
  await resetWorld(checkDelayMs, checks);
  const journal = createJournal();
  tasks = createTaskServer({ pool: db.pool, cipher: db.cipher, journal, serverName: 'github' });
  const options: ServerOptions = {
    name: 'github', auth: authConfig, approvalKey, journal,
    tools: [],
    taskTools: [...githubTaskTools(githubConfig, tasks), ...extraTools()],
  };
  server = await startServer(options);
  authority = new ApprovalAuthority(approvalKey, server.url);
  pool = new McpClientPool();
  await pool.connect({
    name: 'github',
    transport: { kind: 'http', url: server.url, bearer: async () => jwt(server.url) },
    approval: { tenantId: 'tenant-a', authority, approvals: () => approvals },
  });
  bindTaskClient({ pool: db.pool });
}

function createJournal() {
  return new ActionJournal(db.pool, db.cipher, 3000);
}

async function stopServer(): Promise<void> {
  await server?.close().catch(() => undefined);
  await tasks?.close().catch(() => undefined);
  await pool?.close().catch(() => undefined);
}

async function waitFor(fn: () => Promise<boolean>, ms = 8000): Promise<void> {
  const start = Date.now();
  while (Date.now() - start < ms) {
    if (await fn()) return;
    await new Promise((resolve) => setTimeout(resolve, 30));
  }
  throw new Error('TIMEOUT');
}

type Child = { child: ChildProcess; output: () => string; waitFor: (text: string) => Promise<void>; exit: Promise<{ code: number | null; signal: NodeJS.Signals | null }> };

function startChild(role: string, env: Record<string, string>): Child {
  let output = '';
  const child = spawn(process.execPath, ['--import', 'tsx', fileURLToPath(new URL('./tasks-worker.ts', import.meta.url))], {
    cwd: fileURLToPath(new URL('..', import.meta.url)),
    env: { ...process.env, HOLDFAST_TASK_TEST: '1', HOLDFAST_TASK_ROLE: role, ...env },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const exit = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve) => {
    child.once('exit', (code, signal) => resolve({ code, signal }));
  });
  child.stdout?.on('data', (chunk: Buffer) => { output += chunk.toString(); });
  child.stderr?.on('data', (chunk: Buffer) => { output += chunk.toString(); });
  return {
    child,
    output: () => output,
    waitFor: (text) => waitFor(async () => output.includes(text), 15000).catch((error) => { throw new Error(`${error}: ${output}`); }),
    exit,
  };
}

async function killChild(child: Child): Promise<void> {
  if (child.child.exitCode === null && child.child.signalCode === null) child.child.kill('SIGKILL');
  await child.exit.catch(() => undefined);
}

describe.sequential('mcp tasks', () => {
  beforeAll(async () => {
    process.env['HOLDFAST_TASK_TEST'] = '1';
    db = await database();
    approvalKey = randomBytes(32);
    fx = await startFixtures({ world: world(0, [failingCheck]) });
    githubConfig = {
      appId: '42', privateKey: appKeys.privateKey, timeoutMs: 5000, apiBase: fx.url,
      tenants: { 'tenant-a': { installationId: 123, repositories: ['fixture/repo', 'fixture/ghost'] } },
    };
    const dir = await mkdtemp(join(tmpdir(), 'holdfast-task-'));
    await writeFile(join(dir, 'approval'), approvalKey, { mode: 0o600 });
    await writeFile(join(dir, 'public.pem'), keys.publicKey.export({ type: 'spki', format: 'pem' }));
    process.env['HOLDFAST_TASK_APPROVAL_KEY'] = join(dir, 'approval');
    process.env['HOLDFAST_TASK_PUBLIC_KEY'] = join(dir, 'public.pem');
    process.env['HOLDFAST_TASK_DATABASE_URL'] = db.connectionString;
    process.env['HOLDFAST_TASK_KEY_FILE'] = db.keyFile;
    process.env['HOLDFAST_FIXTURE_URL'] = fx.url;
  });

  afterAll(async () => {
    await stopServer();
    await fx?.close();
    await db?.close();
  });

  beforeEach(async () => {
    delete process.env['HOLDFAST_FAILPOINT'];
    delete process.env['HOLDFAST_MUTATION'];
    setTaskClock({ now: () => Date.now(), sleep: realSleep });
    await cleanDb();
    await boot();
  });

  afterEach(async () => {
    await stopServer();
    setTaskClock({ now: () => Date.now(), sleep: realSleep });
  });

  test('the handle is persisted before the first poll', async () => {
    const seeded = await seed('github.rerun_checks', rerunArgs);
    const proof = await authority.issue(seeded.binding, rerunArgs, approvals);
    const raw = await client(server.url, jwt(server.url));
    try {
      const called = await raw.callTool({ name: 'rerun_checks', arguments: rerunArgs, _meta: { 'holdfast/approval': proof } });
      const text = called.content[0]?.type === 'text' ? called.content[0].text : '';
      expect(text).not.toContain(seeded.binding.actionKey);
      expect(text).not.toContain(seeded.callId);
      expect(canonical(called.structuredContent)).toBe(text);
      taskHandleSchema.parse(called.structuredContent);
    } finally {
      await raw.close();
    }
    const sleeps: number[] = [];
    setTaskClock({
      now: () => Date.now(),
      sleep: async (ms) => {
        sleeps.push(ms);
        if (sleeps.length === 1) {
          const row = await db.pool.query('SELECT task_id FROM mcp_tasks WHERE run_id = $1 AND call_id = $2', [seeded.runId, seeded.callId]);
          expect(row.rowCount).toBe(1);
          expect((await counters()).tasksGet).toBe(0);
          const wire = lastTaskWire();
          expect(wire?.text ?? '').not.toContain(seeded.binding.actionKey);
        }
      },
    });
    const result = await callToolAsTask(pool, seeded.runId, seeded.callId, 'github.rerun_checks', rerunArgs, AbortSignal.timeout(15000));
    expect(JSON.stringify(result)).not.toContain(seeded.binding.actionKey);
    expect(sleeps[0]).toBe(500);
    expect(countOf(await endpoints(), 'POST /repos/fixture/repo/check-runs/rerun')).toBe(1);
  });

  test('SIGKILL while polling: resume polls the same task and the server invocation count stays 1', async () => {
    await stopServer();
    await resetWorld(2000, [failingCheck]);
    const seeded = await seed('github.rerun_checks', rerunArgs);
    const child = startChild('server', { HOLDFAST_FAILPOINT: '' });
    await child.waitFor('LISTENING ');
    const url = child.output().split('LISTENING ')[1]!.trim().split('\n')[0]!;
    const local = new ApprovalAuthority(approvalKey, url);
    const localPool = new McpClientPool();
    await localPool.connect({
      name: 'github', transport: { kind: 'http', url, bearer: async () => jwt(url) },
      approval: { tenantId: 'tenant-a', authority: local, approvals: () => approvals },
    });
    bindTaskClient({ pool: db.pool });
    const caller = startChild('client', {
      HOLDFAST_SERVER_URL: url, HOLDFAST_BEARER: jwt(url), HOLDFAST_RUN_ID: seeded.runId, HOLDFAST_CALL_ID: seeded.callId,
      HOLDFAST_TOOL: 'github.rerun_checks', HOLDFAST_ARGS: JSON.stringify(rerunArgs), HOLDFAST_FAILPOINT: 'while_polling',
    });
    await caller.waitFor('FAILPOINT while_polling');
    const faultAt = Date.now();
    const status = await caller.exit;
    expect(status.signal).toBe('SIGKILL');
    let recoveryMs = 0;
    try {
      await callToolAsTask(localPool, seeded.runId, seeded.callId, 'github.rerun_checks', rerunArgs, AbortSignal.timeout(15000));
      recoveryMs = Date.now() - faultAt;
      const map = await endpoints();
      expect(countOf(map, 'POST /repos/fixture/repo/check-runs/rerun')).toBe(1);
      const snap = await localPool.rpc('github', 'holdfast/task_counters', {}, countersSchema, AbortSignal.timeout(5000));
      expect(snap.toolsCall['rerun_checks']).toBe(1);
    } finally {
      await localPool.close();
      await killChild(child);
    }
    cases.push({ name: 'client_kill_poll', tool: 'github.rerun_checks', failpoint: 'while_polling', rerunCount: 1, watchCount: 0, duplicateRuns: 0, manualReason: null, recoveryMs });
  });

  test('reply dropped after the server created a rerun_checks task: resume re-sends with the same actionKey, gets the original task id, and fixtures count one rerun', async () => {
    await stopServer();
    const seeded = await seed('github.rerun_checks', rerunArgs);
    const child = startChild('server', { HOLDFAST_FAILPOINT: 'task_reply_drop' });
    await child.waitFor('LISTENING ');
    const url = child.output().match(/LISTENING (\S+)/)?.[1];
    if (!url) throw new Error(child.output());
    const local = new ApprovalAuthority(approvalKey, url);
    const localPool = new McpClientPool();
    await localPool.connect({ name: 'github', transport: { kind: 'http', url, bearer: async () => jwt(url) }, approval: { tenantId: 'tenant-a', authority: local, approvals: () => approvals } });
    bindTaskClient({ pool: db.pool });
    await expect(callToolAsTask(localPool, seeded.runId, seeded.callId, 'github.rerun_checks', rerunArgs, AbortSignal.timeout(8000))).rejects.toThrow();
    // The precondition: the server row committed under the kernel's action key, and the client never stored a handle.
    const created = await db.pool.query<{ task_id: string; action_key: string | null }>(
      'SELECT task_id, action_key FROM mcp_task_server WHERE tenant_id = $1', ['tenant-a'],
    );
    expect(created.rowCount).toBe(1);
    expect(created.rows[0]?.action_key).toBe(seeded.binding.actionKey);
    const originalTaskId = created.rows[0]!.task_id;
    expect((await db.pool.query('SELECT 1 FROM mcp_tasks WHERE run_id = $1 AND call_id = $2', [seeded.runId, seeded.callId])).rowCount).toBe(0);
    const started = Date.now();
    const result = await callToolAsTask(localPool, seeded.runId, seeded.callId, 'github.rerun_checks', rerunArgs, AbortSignal.timeout(15000));
    const recoveryMs = Date.now() - started;
    const rows = await db.pool.query<{ task_id: string }>('SELECT task_id FROM mcp_task_server WHERE tenant_id = $1', ['tenant-a']);
    expect(rows.rowCount).toBe(1);
    expect(rows.rows[0]?.task_id).toBe(originalTaskId);
    expect(JSON.stringify(result)).not.toContain(seeded.callId);
    expect(countOf(await endpoints(), 'POST /repos/fixture/repo/check-runs/rerun')).toBe(1);
    const stored = await db.pool.query<{ task_id: string }>('SELECT task_id FROM mcp_tasks WHERE run_id = $1 AND call_id = $2', [seeded.runId, seeded.callId]);
    expect(stored.rows[0]?.task_id).toBe(originalTaskId);
    // The resume re-sent tools/call (2 calls), and that re-send did not start a second run.
    const snap = await localPool.rpc('github', 'holdfast/task_counters', {}, countersSchema, AbortSignal.timeout(5000));
    expect(snap.toolsCall['rerun_checks']).toBe(2);
    expect(snap.runStarts).toBe(1);
    cases.push({ name: 'reply_drop_rerun', tool: 'github.rerun_checks', failpoint: 'task_reply_drop', rerunCount: 1, watchCount: 0, duplicateRuns: 0, manualReason: null, recoveryMs });
    await localPool.close();
    await killChild(child);
  });

  test('a read-only wait_for_checks call may be re-sent after a lost reply, and the re-send is counted', async () => {
    await stopServer();
    await resetWorld(0, [runningCheck]);
    const seeded = await seed('github.wait_for_checks', waitArgs);
    const child = startChild('server', { HOLDFAST_FAILPOINT: 'task_reply_drop' });
    await child.waitFor('LISTENING ');
    const url = child.output().match(/LISTENING (\S+)/)?.[1];
    if (!url) throw new Error(child.output());
    const local = new ApprovalAuthority(approvalKey, url);
    const localPool = new McpClientPool();
    await localPool.connect({ name: 'github', transport: { kind: 'http', url, bearer: async () => jwt(url) }, approval: { tenantId: 'tenant-a', authority: local, approvals: () => approvals } });
    bindTaskClient({ pool: db.pool });
    await expect(callToolAsTask(localPool, seeded.runId, seeded.callId, 'github.wait_for_checks', waitArgs, AbortSignal.timeout(8000))).rejects.toThrow();
    const started = Date.now();
    await callToolAsTask(localPool, seeded.runId, seeded.callId, 'github.wait_for_checks', waitArgs, AbortSignal.timeout(15000));
    const recoveryMs = Date.now() - started;
    await waitFor(async () => {
      const rows = await db.pool.query<{ status: string }>('SELECT status FROM mcp_task_server WHERE tenant_id = $1', ['tenant-a']);
      return rows.rowCount === 2 && rows.rows.every((row) => row.status === 'completed' || row.status === 'failed' || row.status === 'cancelled');
    });
    expect(countOf(await endpoints(), 'POST /repos/fixture/repo/check-runs/watch')).toBe(2);
    cases.push({ name: 'reply_drop_watch', tool: 'github.wait_for_checks', failpoint: 'task_reply_drop', rerunCount: 0, watchCount: 2, duplicateRuns: 1, manualReason: null, recoveryMs });
    await localPool.close();
    await killChild(child);
  });

  test('cancelling the session sends tasks/cancel', async () => {
    const seeded = await seed('github.ask_note', {});
    const controller = new AbortController();
    const pending = callToolAsTask(pool, seeded.runId, seeded.callId, 'github.ask_note', {}, controller.signal);
    await waitFor(async () => (await db.pool.query(`SELECT status FROM mcp_task_server WHERE status = 'input_required'`)).rowCount === 1);
    controller.abort();
    await expect(pending).rejects.toThrow();
    const row = await db.pool.query<{ status: string }>('SELECT status FROM mcp_task_server');
    expect(row.rows[0]?.status).toBe('cancelled');
  });

  test('tasks/update reaches the task', async () => {
    const seeded = await seed('github.ask_note', {});
    const pending = callToolAsTask(pool, seeded.runId, seeded.callId, 'github.ask_note', {}, AbortSignal.timeout(15000));
    await waitFor(async () => (await db.pool.query(`SELECT status FROM mcp_task_server WHERE status = 'input_required'`)).rowCount === 1);
    const row = await db.pool.query<{ effect: string }>('SELECT effect FROM mcp_task_server');
    expect(row.rows[0]?.effect).toBe('claimed');
    await updateTask(pool, seeded.runId, seeded.callId, { note: { text: 'ship it' } }, AbortSignal.timeout(5000));
    await expect(pending).resolves.toEqual({ note: 'ship it' });
    expect(JSON.stringify(await pending)).not.toContain(seeded.callId);
  });

  test('six working polls sleep on the doubling clock', async () => {
    const seeded = await seed('github.linger', {});
    const sleeps: number[] = [];
    setTaskClock({
      now: () => Date.now(),
      sleep: async (ms) => {
        sleeps.push(ms);
        if (sleeps.length === 6) {
          lingerRelease?.();
          await waitFor(async () => (await db.pool.query(`SELECT status FROM mcp_task_server WHERE tool = 'linger' AND status = 'completed'`)).rowCount === 1);
        }
      },
    });
    await expect(callToolAsTask(pool, seeded.runId, seeded.callId, 'github.linger', {}, AbortSignal.timeout(15000))).resolves.toEqual({ ok: true });
    expect(sleeps).toEqual([500, 1000, 2000, 4000, 5000, 5000]);
  });

  test('policy permit is the authorization the journal stores', async () => {
    const args = rerunArgs;
    const seeded = await seed('github.rerun_checks', args);
    const tools = await pool.tools();
    const tool = tools.find((item) => item.name === 'github.rerun_checks');
    if (!tool) throw new Error('missing tool');
    const policyHash = 'ab'.repeat(32);
    const security: SecurityPolicy = {
      policyHash,
      initialize: () => ({ version: 1, policyHash, observed: false, plan: null }),
      validate: () => true,
      observe: (state) => state,
      evaluate: () => 'allow',
    };
    const task = { tenantId: 'tenant-a', input: '', model: 'm', capabilities: [] as string[] };
    const deps = { security, guard: async () => 'allow' as const, approvals: [] } as unknown as Deps;
    const authorized = await authorizeCall(tool, seeded.binding, task, deps, args, security.initialize());
    expect(authorized.policyAuthorization?.source).toBe('policy');
    await tool.run(args, {
      ...seeded.binding,
      signal: AbortSignal.timeout(15000),
      ...(authorized.policyAuthorization ? { policyAuthorization: authorized.policyAuthorization } : {}),
    });
    const record = await createJournal().read('tenant-a', seeded.binding.actionKey);
    expect(record?.authorization?.source).toBe('policy');
  });

  test('rerun without a proof writes nothing', async () => {
    const raw = await client(server.url, jwt(server.url));
    try {
      const called = await raw.callTool({ name: 'rerun_checks', arguments: rerunArgs });
      const text = called.content[0]?.type === 'text' ? called.content[0].text : '';
      expect(text).toContain('APPROVAL_REQUIRED');
    } finally {
      await raw.close();
    }
    expect(countOf(await endpoints(), 'POST /repos/fixture/repo/check-runs/rerun')).toBe(0);
    expect((await db.pool.query('SELECT task_id FROM mcp_task_server')).rowCount).toBe(0);
    expect((await db.pool.query('SELECT action_key FROM mcp_actions')).rowCount).toBe(0);
  });

  test('a proof for different args is rejected', async () => {
    const seeded = await seed('github.rerun_checks', rerunArgs);
    const otherArgs = { ...rerunArgs, ref: 'other' };
    const otherBinding: Approval = { ...seeded.binding, argsHash: hash(otherArgs) };
    approvals.push(otherBinding);
    const proof = await authority.issue(otherBinding, otherArgs, approvals);
    const raw = await client(server.url, jwt(server.url));
    try {
      const called = await raw.callTool({ name: 'rerun_checks', arguments: rerunArgs, _meta: { 'holdfast/approval': proof } });
      const text = called.content[0]?.type === 'text' ? called.content[0].text : '';
      expect(text).toContain('APPROVAL_REQUIRED');
    } finally {
      await raw.close();
    }
    expect((await db.pool.query('SELECT task_id FROM mcp_task_server')).rowCount).toBe(0);
  });

  test('another tenant cannot get, update, or cancel the task', async () => {
    const seeded = await seed('github.ask_note', {});
    const pending = callToolAsTask(pool, seeded.runId, seeded.callId, 'github.ask_note', {}, AbortSignal.timeout(15000));
    await waitFor(async () => (await db.pool.query(`SELECT task_id FROM mcp_task_server WHERE status = 'input_required'`)).rowCount === 1);
    const row = await db.pool.query<{ task_id: string; status: string; updated_at: Date }>('SELECT task_id, status, updated_at FROM mcp_task_server');
    const other = await client(server.url, jwt(server.url, { sub: 'subject-b' }));
    try {
      await expect(other.request({ method: 'tasks/get', params: { taskId: row.rows[0]!.task_id } }, taskHandleSchema)).rejects.toThrow(/TASK_NOT_FOUND/);
      await expect(other.request({ method: 'tasks/update', params: { taskId: row.rows[0]!.task_id, inputResponses: { note: { text: 'no' } } } }, z.object({}).strict())).rejects.toThrow(/TASK_NOT_FOUND/);
      await expect(other.request({ method: 'tasks/cancel', params: { taskId: row.rows[0]!.task_id } }, z.object({}).strict())).rejects.toThrow(/TASK_NOT_FOUND/);
    } finally {
      await other.close();
    }
    const after = await db.pool.query<{ status: string }>('SELECT status FROM mcp_task_server');
    expect(after.rows[0]?.status).toBe('input_required');
    await updateTask(pool, seeded.runId, seeded.callId, { note: { text: 'ship it' } }, AbortSignal.timeout(5000));
    await pending;
  });

  test('one action key is one provider POST', async () => {
    const runId = randomUUID();
    const argsHash = hash(rerunArgs);
    const actionKey = randomBytes(32).toString('hex');
    await db.pool.query(`INSERT INTO runs (id, tenant_id, status, budget_json) VALUES ($1, 'tenant-a', 'RUNNING', '{}')`, [runId]);
    await db.pool.query(`INSERT INTO actions (action_key, run_id, tool, args_hash) VALUES ($1, $2, 'github.rerun_checks', $3)`, [actionKey, runId, argsHash]);
    approvals.push({ tenantId: 'tenant-a', runId, tool: 'github.rerun_checks', actionKey, argsHash });
    const [left, right] = await Promise.all([
      callToolAsTask(pool, runId, 'call-left', 'github.rerun_checks', rerunArgs, AbortSignal.timeout(15000)),
      callToolAsTask(pool, runId, 'call-right', 'github.rerun_checks', rerunArgs, AbortSignal.timeout(15000)),
    ]);
    expect(left).toEqual(right);
    expect(countOf(await endpoints(), 'POST /repos/fixture/repo/check-runs/rerun')).toBe(1);
    const stored = await db.pool.query<{ task_id: string }>('SELECT task_id FROM mcp_tasks WHERE run_id = $1 ORDER BY call_id', [runId]);
    expect(stored.rows[0]?.task_id).toBe(stored.rows[1]?.task_id);
  });

  test('equal args with different action keys are two POSTs', async () => {
    const first = await seed('github.rerun_checks', rerunArgs);
    const second = await seed('github.rerun_checks', rerunArgs);
    await callToolAsTask(pool, first.runId, first.callId, 'github.rerun_checks', rerunArgs, AbortSignal.timeout(15000));
    await callToolAsTask(pool, second.runId, second.callId, 'github.rerun_checks', rerunArgs, AbortSignal.timeout(15000));
    expect(countOf(await endpoints(), 'POST /repos/fixture/repo/check-runs/rerun')).toBe(2);
  });

  test('a 4xx before the POST fails the task and does not rerun', async () => {
    const args = { owner: 'fixture', repo: 'ghost', ref: 'main' };
    const seeded = await seed('github.rerun_checks', args);
    await expect(callToolAsTask(pool, seeded.runId, seeded.callId, 'github.rerun_checks', args, AbortSignal.timeout(15000))).rejects.toThrow(/TASK_FAILED/);
    const row = await db.pool.query<{ status: string; effect: string }>('SELECT status, effect FROM mcp_task_server');
    expect(row.rows[0]?.status).toBe('failed');
    expect(row.rows[0]?.effect).toBe('done');
    expect(countOf(await endpoints(), 'POST /repos/fixture/repo/check-runs/rerun')).toBe(0);
  });

  test('a live rerun keeps one run and one POST', async () => {
    await stopServer();
    await boot(3000, [failingCheck]);
    const seeded = await seed('github.rerun_checks', rerunArgs);
    await callToolAsTask(pool, seeded.runId, seeded.callId, 'github.rerun_checks', rerunArgs, AbortSignal.timeout(20000));
    expect(countOf(await endpoints(), 'POST /repos/fixture/repo/check-runs/rerun')).toBe(1);
    expect((await counters()).runStarts).toBe(1);
  });

  test('a live watch keeps one run and one watch', async () => {
    await stopServer();
    await boot(3000, [runningCheck]);
    const seeded = await seed('github.wait_for_checks', waitArgs);
    const result = await callToolAsTask(pool, seeded.runId, seeded.callId, 'github.wait_for_checks', waitArgs, AbortSignal.timeout(20000)) as { timedOut: boolean };
    expect(result.timedOut).toBe(false);
    expect(countOf(await endpoints(), 'POST /repos/fixture/repo/check-runs/watch')).toBe(1);
    expect((await counters()).runStarts).toBe(1);
  });

  test('disable_lease lets tasks/get take over a stale posted watch', async () => {
    await stopServer();
    process.env['HOLDFAST_MUTATION'] = 'disable_lease';
    await boot(3000, [runningCheck]);
    const seeded = await seed('github.wait_for_checks', waitArgs);
    await callToolAsTask(pool, seeded.runId, seeded.callId, 'github.wait_for_checks', waitArgs, AbortSignal.timeout(20000));
    expect((await counters()).runStarts).toBe(2);
    expect(countOf(await endpoints(), 'POST /repos/fixture/repo/check-runs/watch')).toBe(1);
  });

  test('requestInput of two ids keeps both values, including concurrent updates', async () => {
    const seeded = await seed('github.pair_note', {});
    const pending = callToolAsTask(pool, seeded.runId, seeded.callId, 'github.pair_note', {}, AbortSignal.timeout(15000));
    await waitFor(async () => (await db.pool.query(`SELECT status FROM mcp_task_server WHERE status = 'input_required'`)).rowCount === 1);
    await updateTask(pool, seeded.runId, seeded.callId, { a: { n: 1 } }, AbortSignal.timeout(5000));
    await updateTask(pool, seeded.runId, seeded.callId, { b: { n: 2 } }, AbortSignal.timeout(5000));
    await expect(pending).resolves.toEqual({ a: { n: 1 }, b: { n: 2 } });
    const again = await seed('github.pair_note', {});
    const second = callToolAsTask(pool, again.runId, again.callId, 'github.pair_note', {}, AbortSignal.timeout(15000));
    await waitFor(async () => (await db.pool.query(`SELECT task_id FROM mcp_task_server WHERE status = 'input_required'`)).rowCount === 1);
    await Promise.all([
      updateTask(pool, again.runId, again.callId, { a: { n: 3 } }, AbortSignal.timeout(5000)),
      updateTask(pool, again.runId, again.callId, { b: { n: 4 } }, AbortSignal.timeout(5000)),
    ]);
    await expect(second).resolves.toEqual({ a: { n: 3 }, b: { n: 4 } });
  });

  test('tasks/update on a cancelled task leaves cancelled', async () => {
    const seeded = await seed('github.ask_note', {});
    const pending = callToolAsTask(pool, seeded.runId, seeded.callId, 'github.ask_note', {}, AbortSignal.timeout(15000));
    await waitFor(async () => (await db.pool.query(`SELECT status FROM mcp_task_server WHERE status = 'input_required'`)).rowCount === 1);
    await cancelRunTasks(pool, seeded.runId, AbortSignal.timeout(5000));
    await expect(pending).rejects.toThrow();
    await updateTask(pool, seeded.runId, seeded.callId, { note: { text: 'late' } }, AbortSignal.timeout(5000));
    expect((await db.pool.query<{ status: string }>('SELECT status FROM mcp_task_server')).rows[0]?.status).toBe('cancelled');
  });

  test('a run that finishes after cancel does not journal success', async () => {
    const seeded = await seed('github.finish_later', {});
    const pending = callToolAsTask(pool, seeded.runId, seeded.callId, 'github.finish_later', {}, AbortSignal.timeout(15000));
    await waitFor(async () => (await db.pool.query('SELECT task_id FROM mcp_task_server')).rowCount === 1);
    await cancelRunTasks(pool, seeded.runId, AbortSignal.timeout(5000));
    finishRelease?.();
    await expect(pending).rejects.toThrow();
    expect((await db.pool.query<{ status: string }>('SELECT status FROM mcp_task_server')).rows[0]?.status).toBe('cancelled');
    const record = await createJournal().read('tenant-a', seeded.binding.actionKey);
    expect(record?.status).not.toBe('SUCCEEDED');
  });

  test('TTL does not rewrite an EFFECT_UNKNOWN calling row', async () => {
    const seeded = await seed('github.rerun_checks', rerunArgs);
    const taskId = randomUUID();
    const payload = db.cipher.encrypt(canonical({ args: rerunArgs, inputRequests: {}, inputResponses: {} }), ['mcp-task', 'tenant-a', taskId, 'payload']);
    await db.pool.query(
      `INSERT INTO mcp_task_server (task_id, tenant_id, server_name, tool, action_key, args_hash, status, effect, payload, created_at, updated_at, ttl_ms, owner)
       VALUES ($1, 'tenant-a', 'github', 'rerun_checks', $2, $3, 'working', 'calling', $4, now() - interval '1 hour', now() - interval '1 hour', 1, $5)`,
      [taskId, seeded.binding.actionKey, seeded.binding.argsHash, payload, randomUUID()],
    );
    await db.pool.query(
      `INSERT INTO mcp_tasks (run_id, call_id, kind, server, tool, task_id, status) VALUES ($1, $2, 'mcp_task', 'github', 'rerun_checks', $3, 'working')`,
      [seeded.runId, seeded.callId, taskId],
    );
    await expect(callToolAsTask(pool, seeded.runId, seeded.callId, 'github.rerun_checks', rerunArgs, AbortSignal.timeout(10000))).rejects.toThrow(/TASK_EFFECT_UNKNOWN/);
    const row = await db.pool.query<{ status: string; effect: string }>('SELECT status, effect FROM mcp_task_server WHERE task_id = $1', [taskId]);
    expect(row.rows[0]?.status).toBe('working');
    expect(row.rows[0]?.effect).toBe('calling');
  });

  test('before_fixture leaves the rerun unsent and reports EFFECT_UNKNOWN', async () => {
    const outcome = await faultChild('before_fixture', 'github.rerun_checks', rerunArgs, 0, [failingCheck], true);
    expect(outcome.rerun).toBe(0);
    cases.push({ name: 'before_fixture', tool: 'github.rerun_checks', failpoint: 'before_fixture', rerunCount: 0, watchCount: 0, duplicateRuns: 0, manualReason: 'EFFECT_UNKNOWN', recoveryMs: outcome.recoveryMs });
  });

  test('after_fixture keeps the one rerun and reports EFFECT_UNKNOWN', async () => {
    const outcome = await faultChild('after_fixture', 'github.rerun_checks', rerunArgs, 0, [failingCheck], true);
    expect(outcome.rerun).toBe(1);
    cases.push({ name: 'after_fixture', tool: 'github.rerun_checks', failpoint: 'after_fixture', rerunCount: 1, watchCount: 0, duplicateRuns: 0, manualReason: 'EFFECT_UNKNOWN', recoveryMs: outcome.recoveryMs });
  });

  test('after_posted resumes the check poll and completes the original rerun', async () => {
    const outcome = await faultChild('after_posted', 'github.rerun_checks', rerunArgs, 3000, [failingCheck], false);
    expect(outcome.rerun).toBe(1);
    const result = outcome.result as { queued: number; checks: { status: string }[] };
    expect(result.queued).toBe(1);
    expect(result.checks.length).toBeGreaterThan(0);
    expect(result.checks.every((check) => check.status === 'completed')).toBe(true);
    cases.push({ name: 'after_posted', tool: 'github.rerun_checks', failpoint: 'after_posted', rerunCount: 1, watchCount: 0, duplicateRuns: 0, manualReason: null, recoveryMs: outcome.recoveryMs });
  });

  test('after_reserve inserts the journal task id and reruns once', async () => {
    await stopServer();
    await resetWorld(0, [failingCheck]);
    const seeded = await seed('github.rerun_checks', rerunArgs);
    const child = startChild('server', { HOLDFAST_FAILPOINT: 'after_reserve' });
    await child.waitFor('LISTENING ');
    const url = listeningUrl(child);
    const localPool = await childPool(url);
    const first = callToolAsTask(localPool, seeded.runId, seeded.callId, 'github.rerun_checks', rerunArgs, AbortSignal.timeout(20000));
    await child.waitFor('FAILPOINT after_reserve');
    const faultAt = Date.now();
    child.child.kill('SIGKILL');
    await child.exit;
    await first.catch(() => undefined);
    await localPool.close();
    const next = startChild('server', { HOLDFAST_FAILPOINT: '' });
    await next.waitFor('LISTENING ');
    const resumed = await childPool(listeningUrl(next));
    try {
      await callToolAsTask(resumed, seeded.runId, seeded.callId, 'github.rerun_checks', rerunArgs, AbortSignal.timeout(20000));
      const recoveryMs = Date.now() - faultAt;
      const record = await createJournal().read('tenant-a', seeded.binding.actionKey);
      const evidence = record?.evidence as { taskId?: string } | undefined;
      const rows = await db.pool.query<{ task_id: string }>('SELECT task_id FROM mcp_task_server');
      expect(rows.rowCount).toBe(1);
      expect(rows.rows[0]?.task_id).toBe(evidence?.taskId);
      expect(countOf(await endpoints(), 'POST /repos/fixture/repo/check-runs/rerun')).toBe(1);
      cases.push({ name: 'after_reserve', tool: 'github.rerun_checks', failpoint: 'after_reserve', rerunCount: 1, watchCount: 0, duplicateRuns: 0, manualReason: null, recoveryMs });
    } finally {
      await resumed.close();
      await killChild(next);
    }
  });

  test('input_restart takes over before tasks/update and posts once', async () => {
    await stopServer();
    await resetWorld(0, [failingCheck]);
    const seeded = await seed('github.note_rerun', rerunArgs);
    const child = startChild('server', { HOLDFAST_FAILPOINT: 'input_restart' });
    await child.waitFor('LISTENING ');
    const url = listeningUrl(child);
    const localPool = await childPool(url);
    const first = callToolAsTask(localPool, seeded.runId, seeded.callId, 'github.note_rerun', rerunArgs, AbortSignal.timeout(20000));
    await child.waitFor('FAILPOINT input_restart');
    await waitFor(async () => (await db.pool.query(
      'SELECT task_id FROM mcp_tasks WHERE run_id = $1 AND call_id = $2',
      [seeded.runId, seeded.callId],
    )).rowCount === 1);
    const faultAt = Date.now();
    child.child.kill('SIGKILL');
    await child.exit;
    await first.catch(() => undefined);
    await localPool.close();
    await new Promise((resolve) => setTimeout(resolve, 1100));
    const next = startChild('server', { HOLDFAST_FAILPOINT: '' });
    await next.waitFor('LISTENING ');
    const url2 = listeningUrl(next);
    const resumed = await childPool(url2);
    try {
      const row = await db.pool.query<{ task_id: string }>('SELECT task_id FROM mcp_task_server');
      const taskId = row.rows[0]?.task_id;
      if (!taskId) throw new Error('missing task');
      const handleSchema = taskHandleSchema;
      let seen = false;
      await waitFor(async () => {
        const handle = await resumed.rpc('github', 'tasks/get', { taskId }, handleSchema, AbortSignal.timeout(5000));
        const snap = await resumed.rpc('github', 'holdfast/task_counters', {}, countersSchema, AbortSignal.timeout(5000));
        seen = handle.status === 'input_required' && snap.runStarts >= 1;
        return seen;
      }, 8000);
      expect(seen).toBe(true);
      await updateTask(resumed, seeded.runId, seeded.callId, { note: { text: 'ship it' } }, AbortSignal.timeout(5000));
      await callToolAsTask(resumed, seeded.runId, seeded.callId, 'github.note_rerun', rerunArgs, AbortSignal.timeout(20000));
      const recoveryMs = Date.now() - faultAt;
      expect(countOf(await endpoints(), 'POST /repos/fixture/repo/check-runs/rerun')).toBe(1);
      cases.push({ name: 'input_restart', tool: 'github.note_rerun', failpoint: 'input_restart', rerunCount: 1, watchCount: 0, duplicateRuns: 0, manualReason: null, recoveryMs });
    } finally {
      await resumed.close();
      await killChild(next);
    }
  });

  test('lease_stale keeps one rerun when the old worker loses the owner fence', async () => {
    await stopServer();
    process.env['HOLDFAST_FAILPOINT'] = 'lease_stale';
    await boot(0, [failingCheck]);
    const seeded = await seed('github.note_rerun', rerunArgs);
    const pending = callToolAsTask(pool, seeded.runId, seeded.callId, 'github.note_rerun', rerunArgs, AbortSignal.timeout(20000));
    await waitFor(async () => taskLog.includes('FAILPOINT lease_stale') && (await counters()).runStarts >= 2, 12000);
    await updateTask(pool, seeded.runId, seeded.callId, { note: { text: 'ship it' } }, AbortSignal.timeout(5000));
    await pending;
    expect(countOf(await endpoints(), 'POST /repos/fixture/repo/check-runs/rerun')).toBe(1);
    expect((await db.pool.query<{ status: string }>('SELECT status FROM mcp_task_server')).rows[0]?.status).toBe('completed');
    expect((await counters()).fencedWrites).toBeGreaterThanOrEqual(1);
  });

  test('no_owner_fence lets the stale worker mark the task failed', async () => {
    await stopServer();
    process.env['HOLDFAST_FAILPOINT'] = 'lease_stale';
    process.env['HOLDFAST_MUTATION'] = 'no_owner_fence';
    await boot(0, [failingCheck]);
    const seeded = await seed('github.note_rerun', rerunArgs);
    const pending = callToolAsTask(pool, seeded.runId, seeded.callId, 'github.note_rerun', rerunArgs, AbortSignal.timeout(20000));
    await expect(pending).rejects.toThrow(/TASK_FAILED/);
    expect((await db.pool.query<{ status: string }>('SELECT status FROM mcp_task_server')).rows[0]?.status).toBe('failed');
  });

  test('replay after result_json returns the stored JSON and leaves tools/call and tasks/get unchanged', async () => {
    const seeded = await seed('github.rerun_checks', rerunArgs);
    const first = await callToolAsTask(pool, seeded.runId, seeded.callId, 'github.rerun_checks', rerunArgs, AbortSignal.timeout(15000));
    const stored = await db.pool.query<{ status: string; result_json: unknown }>(
      'SELECT status, result_json FROM mcp_tasks WHERE run_id = $1 AND call_id = $2',
      [seeded.runId, seeded.callId],
    );
    expect(stored.rows[0]?.status).toBe('completed');
    expect(stored.rows[0]?.result_json).toEqual(first);
    const before = await counters();
    const second = await callToolAsTask(pool, seeded.runId, seeded.callId, 'github.rerun_checks', rerunArgs, AbortSignal.timeout(15000));
    const after = await counters();
    expect(second).toEqual(first);
    expect(after.toolsCall['rerun_checks']).toBe(before.toolsCall['rerun_checks']);
    expect(after.tasksGet).toBe(before.tasksGet);
  });

  test('a task result with a NUL byte or an unpaired surrogate is stored and returned with U+FFFD', async () => {
    const seeded = await seed('github.binary_log', {});
    const result = await callToolAsTask(pool, seeded.runId, seeded.callId, 'github.binary_log', {}, AbortSignal.timeout(15000));
    expect(result).toEqual({ log: 'ELF\ufffd cut \ufffd end' });
    const stored = await db.pool.query<{ status: string; result_json: unknown }>('SELECT status, result_json FROM mcp_tasks WHERE run_id = $1 AND call_id = $2', [seeded.runId, seeded.callId]);
    expect(stored.rows).toEqual([{ status: 'completed', result_json: result }]);
  });

  test('reclaim_stale_side_effect makes after_fixture rerun twice', async () => {
    const outcome = await faultChild(
      'after_fixture', 'github.rerun_checks', rerunArgs, 0, [failingCheck], false,
      { HOLDFAST_MUTATION: 'reclaim_stale_side_effect' },
    );
    expect(outcome.rerun).toBe(2);
  });

  test('skip_task_lookup makes the polling resume send a second tools/call', async () => {
    await stopServer();
    await resetWorld(2000, [failingCheck]);
    const seeded = await seed('github.rerun_checks', rerunArgs);
    const child = startChild('server', { HOLDFAST_FAILPOINT: '' });
    await child.waitFor('LISTENING ');
    const url = child.output().split('LISTENING ')[1]!.trim().split('\n')[0]!;
    const local = new ApprovalAuthority(approvalKey, url);
    const localPool = new McpClientPool();
    await localPool.connect({
      name: 'github', transport: { kind: 'http', url, bearer: async () => jwt(url) },
      approval: { tenantId: 'tenant-a', authority: local, approvals: () => approvals },
    });
    bindTaskClient({ pool: db.pool });
    const caller = startChild('client', {
      HOLDFAST_SERVER_URL: url, HOLDFAST_BEARER: jwt(url), HOLDFAST_RUN_ID: seeded.runId, HOLDFAST_CALL_ID: seeded.callId,
      HOLDFAST_TOOL: 'github.rerun_checks', HOLDFAST_ARGS: JSON.stringify(rerunArgs), HOLDFAST_FAILPOINT: 'while_polling',
    });
    await caller.waitFor('FAILPOINT while_polling');
    await caller.exit;
    process.env['HOLDFAST_MUTATION'] = 'skip_task_lookup';
    try {
      await callToolAsTask(localPool, seeded.runId, seeded.callId, 'github.rerun_checks', rerunArgs, AbortSignal.timeout(15000));
      expect(countOf(await endpoints(), 'POST /repos/fixture/repo/check-runs/rerun')).toBe(1);
      const snap = await localPool.rpc('github', 'holdfast/task_counters', {}, countersSchema, AbortSignal.timeout(5000));
      expect(snap.toolsCall['rerun_checks']).toBe(2);
    } finally {
      delete process.env['HOLDFAST_MUTATION'];
      await localPool.close();
      await killChild(child);
    }
  });

  test('plain check of the committed fault file', async () => {
    if (process.env['HOLDFAST_WRITE_TASK_EVIDENCE'] === '1') {
      expect(cases.map((item) => item.name).sort()).toEqual([...EVIDENCE_NAMES].sort());
      writeEvidence(cases);
    }
    const file = JSON.parse(await readFile(join(root, 'docs/evidence/mcp-tasks/faults.json'), 'utf8')) as {
      duplicateSideEffects: number;
      automaticRecoveryRatio: number;
      manualReviews: Record<string, number>;
      recoveryTimeMs: { p50: number; p95: number };
      command: string;
      gitSha: string;
      gitDirty: boolean;
      cases: FaultCase[];
      parameters: unknown;
    };
    expect(file.cases.map((item) => item.name).sort()).toEqual([...EVIDENCE_NAMES].sort());
    const automatic = file.cases.filter((item) => item.manualReason === null).length / 8;
    expect(file.automaticRecoveryRatio).toBe(automatic);
    const reviews: Record<string, number> = {};
    for (const item of file.cases) if (item.manualReason) reviews[item.manualReason] = (reviews[item.manualReason] ?? 0) + 1;
    expect(file.manualReviews).toEqual(reviews);
    const sorted = file.cases.map((item) => item.recoveryMs).sort((left, right) => left - right);
    const rank = (p: number) => sorted[Math.ceil(p / 100 * sorted.length) - 1];
    expect(file.recoveryTimeMs).toEqual({ p50: rank(50), p95: rank(95) });
    expect(file.gitSha).toMatch(/^[a-f0-9]{40}$/);
    expect(typeof file.gitDirty).toBe('boolean');
    expect(file.command).toBe(EVIDENCE_COMMAND);
    expect(file.duplicateSideEffects).toBe(0);
    expect(file.parameters).toBeTruthy();
    const side = file.cases.reduce((sum, item) => sum + Math.max(0, item.rerunCount - 1), 0);
    expect(side).toBe(0);
  });
});

function writeEvidence(items: FaultCase[]): void {
  const duplicateSideEffects = items.reduce((sum, item) => sum + Math.max(0, item.rerunCount - 1), 0);
  if (duplicateSideEffects !== 0) throw new Error(`duplicateSideEffects ${duplicateSideEffects}`);
  const automaticRecoveryRatio = items.filter((item) => item.manualReason === null).length / items.length;
  const manualReviews: Record<string, number> = {};
  for (const item of items) if (item.manualReason) manualReviews[item.manualReason] = (manualReviews[item.manualReason] ?? 0) + 1;
  const sorted = items.map((item) => item.recoveryMs).sort((left, right) => left - right);
  const rank = (p: number) => sorted[Math.ceil(p / 100 * sorted.length) - 1] ?? 0;
  const gitSha = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: root, encoding: 'utf8' }).trim();
  const gitDirty = execFileSync('git', ['status', '--porcelain'], { cwd: root, encoding: 'utf8' }).trim().length > 0;
  const body = {
    duplicateSideEffects, automaticRecoveryRatio, manualReviews,
    recoveryTimeMs: { p50: rank(50), p95: rank(95) },
    command: EVIDENCE_COMMAND, gitSha, gitDirty, cases: items,
    parameters: { effectUnknownMs: 1000, poll: 'min(5000, max(500 * 2^n, pollIntervalMs))', image: 'pgvector/pgvector:0.8.1-pg17', HOLDFAST_TASK_TEST: '1' },
  };
  const json = `${JSON.stringify(body, null, 2)}\n`;
  const buildPath = join(root, 'build/mcp-tasks-faults.json');
  writeSyncPlaceholder(buildPath, json);
  if (process.env['HOLDFAST_WRITE_TASK_EVIDENCE'] === '1') {
    const docs = join(root, 'docs/evidence/mcp-tasks');
    const lines = [
      '# MCP task fault recovery',
      '',
      `duplicateSideEffects: ${duplicateSideEffects}`,
      `automaticRecoveryRatio: ${automaticRecoveryRatio}`,
      `manualReviews: ${JSON.stringify(manualReviews)}`,
      `recoveryTimeMs: p50 ${body.recoveryTimeMs.p50}, p95 ${body.recoveryTimeMs.p95}`,
      '',
      `Command: \`${EVIDENCE_COMMAND}\``,
      '',
      `gitSha: ${gitSha}`,
      `gitDirty: ${gitDirty}`,
      '',
      '| name | tool | failpoint | rerunCount | watchCount | duplicateRuns | manualReason | recoveryMs |',
      '| --- | --- | --- | --- | --- | --- | --- | --- |',
      ...items.map((item) => `| ${item.name} | ${item.tool} | ${item.failpoint} | ${item.rerunCount} | ${item.watchCount} | ${item.duplicateRuns} | ${item.manualReason ?? ''} | ${item.recoveryMs} |`),
      '',
    ];
    writeSyncPlaceholder(join(docs, 'faults.json'), json);
    writeSyncPlaceholder(join(docs, 'faults.md'), lines.join('\n'));
  }
}

function writeSyncPlaceholder(path: string, text: string): void {
  mkdirSync(join(path, '..'), { recursive: true });
  writeFileSync(path, text);
}

function listeningUrl(child: Child): string {
  const url = child.output().match(/LISTENING (\S+)/)?.[1];
  if (!url) throw new Error(child.output());
  return url;
}

async function childPool(url: string): Promise<McpClientPool> {
  const local = new ApprovalAuthority(approvalKey, url);
  const localPool = new McpClientPool();
  await localPool.connect({
    name: 'github', transport: { kind: 'http', url, bearer: async () => jwt(url) },
    approval: { tenantId: 'tenant-a', authority: local, approvals: () => approvals },
  });
  bindTaskClient({ pool: db.pool });
  return localPool;
}

async function faultChild(
  failpoint: string, tool: string, args: unknown, checkDelayMs: number, checks: World['github']['checks'], manual: boolean,
  resumeEnv: Record<string, string> = {},
): Promise<{ recoveryMs: number; rerun: number; result: unknown }> {
  await stopServer();
  await resetWorld(checkDelayMs, checks);
  const seeded = await seed(tool, args);
  const child = startChild('server', { HOLDFAST_FAILPOINT: failpoint });
  await child.waitFor('LISTENING ');
  const localPool = await childPool(listeningUrl(child));
  const first = callToolAsTask(localPool, seeded.runId, seeded.callId, tool, args, AbortSignal.timeout(20000));
  await child.waitFor(`FAILPOINT ${failpoint}`);
  const faultAt = Date.now();
  child.child.kill('SIGKILL');
  await child.exit;
  await first.catch(() => undefined);
  await localPool.close();
  const next = startChild('server', { HOLDFAST_FAILPOINT: '', ...resumeEnv });
  await next.waitFor('LISTENING ');
  const resumed = await childPool(listeningUrl(next));
  try {
    let result: unknown = undefined;
    if (manual) {
      await expect(callToolAsTask(resumed, seeded.runId, seeded.callId, tool, args, AbortSignal.timeout(15000))).rejects.toThrow(/TASK_EFFECT_UNKNOWN/);
    } else {
      result = await callToolAsTask(resumed, seeded.runId, seeded.callId, tool, args, AbortSignal.timeout(20000));
    }
    return { recoveryMs: Date.now() - faultAt, rerun: countOf(await endpoints(), 'POST /repos/fixture/repo/check-runs/rerun'), result };
  } finally {
    await resumed.close();
    await killChild(next);
  }
}

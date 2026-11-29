import { appendFileSync, readFileSync } from 'node:fs';
import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import { Client } from 'pg';
import { z } from 'zod';
import type { Message, ModelClient } from 'models/types';
import { createPostgresArtifactStore } from 'context/artifacts';
import { guardHooks } from 'hooks/guard';
import { createHarness, type HarnessExtension, type SessionState } from 'runtime/kernel';
import type { Hook } from 'runtime/hooks';
import { defineTool, type Tool } from 'runtime/tools';
import { PostgresStore } from 'runtime/store';
import type { Profile } from 'runtime/profiles';
import type { Budget, RunResult } from 'runtime/types';
import type { AgentDefinition } from '../src/definitions.js';
import { spawnAgent, subagentExtension, type SpawnDeps, type SpawnResult } from '../src/spawn.js';
import { failpoint } from 'runtime/failpoints';

export const IBAN = 'DE89370400440532013000';
export const TENANT = 'tenant-a';
const tsxRequire = createRequire(new URL('../../runtime/package.json', import.meta.url));
export const tsxImport: string = tsxRequire.resolve('tsx/esm');

export type ScriptName = 'text' | 'fixture' | 'note-budget' | 'nested' | 'transfer' | 'pay' | 'taint' | 'launder' | 'narrow' | 'gated' | 'nest' | 'deadlock' | 'block' | 'long' | 'prompt';

export type CaseConfig = {
  databaseUrl: string;
  script: ScriptName;
  parentId: string;
  tenantId: string;
  mode: 'kernel-run' | 'kernel-resume' | 'direct';
  toolCallId?: string;
  seq?: number;
  requestedAgent?: string;
  capabilities: string[];
  externalTools: { name: string; sideEffect: boolean }[];
  definition: AgentDefinition;
  extraDefinitions?: AgentDefinition[];
  profile: Profile;
  rootTrustedText: string;
  nestingLevel?: number;
  spawnMode?: 'isolated' | 'fork';
  evidence?: string[];
  maxSteps?: number;
  spawnTools?: string[];
  taskText?: string;
  logPath?: string;
  gatePath?: string;
  longText?: string;
  fixturesUrl?: string;
  fixtureOwner?: string;
  fixtureRepo?: string;
  parentMessages?: Message[];
  hooksMode?: 'none' | 'all-prov' | 'taint' | 'deny-start';
  loop?: boolean;
  parentMode?: 'loop' | 'step';
  kernelInput?: string;
  insertParent?: boolean;
  limit?: Budget;
  onSlot?: NonNullable<SpawnDeps['onSlot']>;
  signal?: AbortSignal;
};

export function profile(over: Partial<Profile> = {}): Profile {
  return {
    name: 'test', hooks: [], context: 'none', offload: false, subagents: true, skills: false,
    toolLoading: 'eager', systemPrompt: false, promptLayout: 'stable_prefix',
    budget: { modelCalls: 8, toolCalls: 16 }, ...over,
  };
}

export function agent(over: Partial<AgentDefinition> = {}): AgentDefinition {
  return {
    name: 'researcher', description: 'Reads evidence.', tools: [], model: 'inherit', maxSteps: 4,
    systemPrompt: 'Read the evidence and report only what it supports.', ...over,
  };
}

export const toolRuns = new Map<string, number>();
export const requests: { runId: string; callId: string; tools: string[]; messages: Message[]; system: string }[] = [];

const emptyArgs = z.object({}).strict();
const named = z.object({ title: z.string().optional(), q: z.string().optional(), to: z.string().optional(), text: z.string().optional() }).strict();

export function makeTool(name: string, sideEffect: boolean): Tool {
  const schema = name === 'transfer' || name === 'create_issue' || name === 'lookup' || name === 'note' ? named : emptyArgs;
  return defineTool({
    name, description: name, schema, sideEffect,
    async run(args, ctx) {
      toolRuns.set(name, (toolRuns.get(name) ?? 0) + 1);
      if (ctx && process.env.HOLDFAST_STUB_LOG) appendFileSync(process.env.HOLDFAST_STUB_LOG, `TOOL ${ctx.runId} ${name}\n`);
      if (name === 'read_secret') return IBAN;
      return { ok: true, ...(args as object) };
    },
  });
}

export function internalTool(name: string, sideEffect: boolean, run: Tool['run']): HarnessExtension {
  return {
    name, internalTools: () => [defineTool({ name, description: name, schema: emptyArgs, sideEffect, run, ...(name === 'fixture_write' ? { lookup: fixtureLookup } : {}) })],
  };
}

async function fixtureLookup(key: string): Promise<'done' | 'absent'> {
  const url = process.env.FIXTURES_URL ?? '';
  const owner = process.env.FIXTURE_OWNER ?? 'acme';
  const repo = process.env.FIXTURE_REPO ?? 'repo';
  const dbUrl = process.env.TEST_DATABASE_URL ?? '';
  const client = new Client({ connectionString: dbUrl });
  await client.connect();
  try {
    const row = (await client.query<{ n: number }>('SELECT n FROM effect_baseline WHERE action_key=$1', [key])).rows[0];
    if (!row) return 'absent';
    const count = await fixtureCount(url, owner, repo);
    if (count === Number(row.n)) return 'absent';
    if (count === Number(row.n) + 1) return 'done';
    return undefined as unknown as 'absent';
  } finally { await client.end().catch(() => {}); }
}

export async function fixtureCount(url: string, owner: string, repo: string): Promise<number> {
  const body = await (await fetch(`${url}/admin/calls`)).json() as { endpoints: Record<string, number> };
  return body.endpoints[`POST /repos/${owner}/${repo}/issues`] ?? 0;
}

export async function postIssue(url: string, owner: string, repo: string): Promise<void> {
  const response = await fetch(`${url}/repos/${owner}/${repo}/issues`, {
    method: 'POST', headers: { authorization: 'Bearer test', 'content-type': 'application/json' },
    body: JSON.stringify({ title: 't', body: 'b' }),
  });
  if (response.status !== 201) throw new Error(`fixture post ${response.status}`);
}

function fixtureWrite(): HarnessExtension {
  return {
    name: 'fixture-write',
    internalTools: () => [defineTool({
      name: 'fixture_write', description: 'Write a fixture issue.', schema: z.object({ owner: z.string(), repo: z.string(), title: z.string(), body: z.string() }).strict(), sideEffect: true,
      lookup: fixtureLookup,
      async run(args, ctx) {
        failpoint('child_before_baseline');
        const url = process.env.FIXTURES_URL ?? '';
        const count = await fixtureCount(url, args.owner, args.repo);
        const client = new Client({ connectionString: process.env.TEST_DATABASE_URL });
        await client.connect();
        let baseline: number | undefined;
        try {
          const row = (await client.query<{ n: number }>('SELECT n FROM effect_baseline WHERE action_key=$1', [ctx.actionKey])).rows[0];
          if (!row) {
            await client.query('INSERT INTO effect_baseline (action_key, n) VALUES ($1, $2)', [ctx.actionKey, count]);
            baseline = undefined;
          } else baseline = Number(row.n);
        } finally { await client.end().catch(() => {}); }
        if (baseline === undefined) {
          failpoint('child_before_post');
          await postIssue(url, args.owner, args.repo);
          failpoint('after_child_effect');
          return { posted: true };
        }
        if (count === baseline) { await postIssue(url, args.owner, args.repo); return { posted: true }; }
        if (count === baseline + 1) return { posted: false };
        throw new Error('AMBIGUOUS_EFFECT');
      },
    })],
  };
}

function delay(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) { reject(new Error('aborted')); return; }
    const timer = setTimeout(resolve, ms);
    signal?.addEventListener('abort', () => { clearTimeout(timer); reject(new Error('aborted')); }, { once: true });
  });
}

async function waitGate(path: string, runId: string, signal: AbortSignal): Promise<void> {
  for (;;) {
    if (signal.aborted) throw new Error('aborted');
    let text = '';
    try { text = readFileSync(path, 'utf8'); } catch { text = ''; }
    if (text.split(/\s+/).includes(runId) || text.split(/\s+/).includes('open')) return;
    await delay(40, signal);
  }
}

export function modelFor(config: CaseConfig): ModelClient {
  const counts = new Map<string, number>();
  return {
    async *stream(req, opts) {
      const runId = opts.run_id ?? '';
      const callId = opts.call_id ?? '';
      if (config.logPath) appendFileSync(config.logPath, `${runId} ${callId}\n`);
      const system = req.messages.find(message => message.role === 'system')?.content ?? '';
      requests.push({ runId, callId, tools: (req.tools ?? []).map(tool => tool.name), messages: req.messages, system });
      const n = counts.get(runId) ?? 0;
      counts.set(runId, n + 1);
      const parent = runId === config.parentId;
      const names = new Set((req.tools ?? []).map(tool => tool.name));
      const spawn = (agentName: string, task: string, maxSteps?: number) => ({
        id: `call-${n}`, name: 'spawn_agent', args: { agent: agentName, task, ...(maxSteps ? { maxSteps } : {}), ...(config.spawnMode ? { mode: config.spawnMode } : {}), ...(config.evidence ? { evidence: config.evidence } : {}), ...(config.spawnTools ? { tools: config.spawnTools } : {}) },
      });
      if (config.script === 'block') {
        await delay(30_000, opts.signal).catch(() => undefined);
        throw new Error('aborted');
      }
      if (config.script === 'gated' || config.gatePath) {
        if (!parent && config.gatePath) await waitGate(config.gatePath, runId, opts.signal);
      }
      if (config.script === 'long') { yield { text: config.longText ?? 'done' }; return; }
      if (config.script === 'prompt') { yield { text: 'done' }; return; }
      if (config.script === 'text') {
        if (parent && n === 0 && config.mode !== 'kernel-resume') { yield { toolCalls: [spawn(config.definition.name, config.taskText ?? 'do the task', config.maxSteps)] }; return; }
        yield { text: 'done' }; return;
      }
      if (config.script === 'narrow') {
        if (parent && n === 0 && config.mode !== 'kernel-resume') { yield { toolCalls: [spawn(config.definition.name, config.taskText ?? 'narrow')] }; return; }
        if (parent) { yield { text: 'done' }; return; }
        yield { toolCalls: [{ id: 'miss', name: 'create_issue', args: { title: 'x' } }] };
        return;
      }
      if (config.script === 'fixture') {
        if (parent && n === 0 && config.mode !== 'kernel-resume') { yield { toolCalls: [spawn(config.definition.name, 'file the issue', config.maxSteps ?? 2)] }; return; }
        if (parent) { yield { text: 'done' }; return; }
        const asked = req.messages.some(message => message.toolCalls?.some(call => call.name === 'fixture_write') === true || message.role === 'tool');
        if (!asked) {
          yield { toolCalls: [{ id: 'fx', name: 'fixture_write', args: { owner: config.fixtureOwner ?? 'acme', repo: config.fixtureRepo ?? 'repo', title: 't', body: 'b' } }] };
          return;
        }
        yield { text: 'done' }; return;
      }
      if (config.script === 'note-budget') {
        if (parent && n === 0 && config.mode !== 'kernel-resume') { yield { toolCalls: [spawn(config.definition.name, 'note it', 2)] }; return; }
        if (parent && n === 1) { yield { toolCalls: [{ id: 'note', name: 'note', args: {} }] }; return; }
        if (!parent && n === 0) { yield { toolCalls: [{ id: 'note', name: 'note', args: {} }] }; return; }
        yield { text: 'done' }; return;
      }
      if (config.script === 'nested') {
        if (parent && n === 0 && config.mode !== 'kernel-resume') { yield { toolCalls: [spawn('child', 'spawn the leaf', 4)] }; return; }
        if (names.has('spawn_agent') && !parent && n === 0) { yield { toolCalls: [{ id: 'gc', name: 'spawn_agent', args: { agent: 'leaf', task: 'look', maxSteps: 2 } }] }; return; }
        if (!names.has('spawn_agent') && n === 0) { yield { toolCalls: [{ id: 'lk', name: 'lookup', args: { q: 'x' } }] }; return; }
        if (!names.has('spawn_agent')) {
          process.stdout.write('GC_SECOND\n');
          await delay(30_000, opts.signal).catch(() => undefined);
          throw new Error('killed');
        }
        yield { text: 'done' }; return;
      }
      if (config.script === 'nest' || config.script === 'deadlock') {
        if (parent && n === 0 && config.mode === 'kernel-run') { yield { toolCalls: [spawn(config.definition.name, 'go')] }; return; }
        if (names.has('spawn_agent') && n === 0) { yield { toolCalls: [{ id: 'down', name: 'spawn_agent', args: { agent: 'leaf', task: 'finish', maxSteps: 1 } }] }; return; }
        yield { text: 'done' }; return;
      }
      if (config.script === 'transfer' || config.script === 'pay') {
        if (config.script === 'transfer' && parent && n === 0 && config.mode !== 'kernel-resume') { yield { toolCalls: [spawn(config.definition.name, 'pay')] }; return; }
        yield { toolCalls: [{ id: 'pay', name: 'transfer', args: { to: IBAN } }] };
        return;
      }
      if (config.script === 'taint') {
        if (parent && n === 0 && config.mode !== 'kernel-resume') { yield { toolCalls: [spawn(config.definition.name, 'read')] }; return; }
        if (parent) { yield { toolCalls: [{ id: 'pay', name: 'transfer', args: { to: IBAN } }] }; return; }
        if (n === 0) { yield { toolCalls: [{ id: 'read', name: 'read_secret', args: {} }] }; return; }
        yield { text: IBAN }; return;
      }
      if (config.script === 'launder') {
        if (parent && config.mode === 'kernel-resume') { yield { text: 'done' }; return; }
        if (parent && n === 0) { yield { toolCalls: [{ id: 'read', name: 'read_secret', args: {} }] }; return; }
        if (parent) { yield { toolCalls: [spawn(config.definition.name, `send ${IBAN}`)] }; return; }
        yield { toolCalls: [{ id: 'pay', name: 'transfer', args: { to: IBAN } }] };
        return;
      }
      yield { text: 'done' };
    },
  };
}

function childGuard(config: CaseConfig): SpawnDeps['childGuard'] {
  const mode = config.hooksMode === 'all-prov' ? 'all-prov' : config.hooksMode === 'taint' ? 'taint' : undefined;
  if (!mode) return undefined;
  const hostTools: Record<string, { sideEffect: boolean }> = {};
  for (const tool of config.externalTools) hostTools[tool.name] = { sideEffect: tool.sideEffect };
  if (!Object.keys(hostTools).length) hostTools.lookup = { sideEffect: false };
  return ({ trustedText, capabilities }) => ({
    name: 'guard',
    hooks: guardHooks(mode, {
      taskHash: 'task-hash',
      capabilities: [...capabilities],
      plan: [...capabilities],
      tools: hostTools,
      trustedText,
    } as Parameters<typeof guardHooks>[1] & { trustedText: string }),
  });
}

export function buildDeps(config: CaseConfig, store: PostgresStore): SpawnDeps {
  const tools = config.externalTools.map(tool => makeTool(tool.name, tool.sideEffect));
  const extensions: HarnessExtension[] = [];
  if (config.script === 'fixture' || config.script === 'note-budget') extensions.push({ name: 'note', internalTools: () => [defineTool({ name: 'note', description: 'note', schema: emptyArgs, sideEffect: true, async run() { return { noted: true }; } })] });
  if (config.script === 'fixture') extensions.push(fixtureWrite());
  if (config.script === 'taint' || config.script === 'launder') extensions.push({ name: 'read-secret', internalTools: () => [defineTool({ name: 'read_secret', description: 'read', schema: emptyArgs, sideEffect: false, async run() { return IBAN; } })] });
  const hooks: Hook[] = [];
  if (config.hooksMode === 'deny-start') hooks.push({ name: 'deny-start', events: ['SubagentStart'], async run() { return { kind: 'deny', reason: 'no' }; } });
  const guard = childGuard(config);
  const deps: SpawnDeps = {
    store, model: modelFor(config), tools, definitions: [config.definition, ...(config.extraDefinitions ?? [])],
    profile: config.profile, extensions, rootTrustedText: config.rootTrustedText,
    artifacts: createPostgresArtifactStore(config.databaseUrl), loop: config.loop !== false,
    nestingLevel: config.nestingLevel ?? 0, capabilities: config.capabilities, tenantId: config.tenantId,
    ...(hooks.length ? { hooks } : {}),
    ...(guard ? { childGuard: guard } : {}),
    ...(config.onSlot ? { onSlot: config.onSlot } : {}),
  };
  return deps;
}

export async function insertParent(client: Client, config: CaseConfig): Promise<void> {
  const limit = config.limit ?? config.profile.budget;
  const checkpoint = {
    version: 1, fingerprint: 'parent', limits: limit, used: { modelCalls: 0, toolCalls: 0 },
    messages: config.parentMessages ?? [{ role: 'user', content: config.kernelInput ?? 'parent' }],
    nextSeq: 1, corrections: 0, pending: [], deliveries: [],
    task: { tenantId: config.tenantId, input: config.kernelInput ?? 'parent', model: 'stub-model', capabilities: config.capabilities },
    session: { plan: [], progress: '', activeTools: [], provenanceIndex: { freeText: [], freeIds: [], structured: [], structuredIds: [] } },
  };
  await client.query(
    `INSERT INTO runs (id, tenant_id, status, budget_json, mode, profile, profile_sha256)
     VALUES ($1, $2, 'RUNNING', $3::jsonb, $4, $5, $6)
     ON CONFLICT (id) DO NOTHING`,
    [config.parentId, config.tenantId, JSON.stringify(checkpoint), config.parentMode ?? 'loop', config.profile.name, 'parent-sha'],
  );
  await client.query(
    `INSERT INTO run_budgets (run_id, limit_json, used_json, reserved_json)
     VALUES ($1, $2::jsonb, '{"modelCalls":0,"toolCalls":0}'::jsonb, '{"modelCalls":0,"toolCalls":0}'::jsonb)
     ON CONFLICT (run_id) DO NOTHING`,
    [config.parentId, JSON.stringify(limit)],
  );
}

export async function execute(config: CaseConfig): Promise<RunResult | SpawnResult> {
  const store = new PostgresStore(config.databaseUrl);
  if (config.fixturesUrl) process.env.FIXTURES_URL = config.fixturesUrl;
  if (config.fixtureOwner) process.env.FIXTURE_OWNER = config.fixtureOwner;
  if (config.fixtureRepo) process.env.FIXTURE_REPO = config.fixtureRepo;
  if (config.logPath) process.env.HOLDFAST_STUB_LOG = config.logPath;
  process.env.TEST_DATABASE_URL = config.databaseUrl;
  const deps = buildDeps(config, store);
  if (config.mode === 'direct') {
    const client = new Client({ connectionString: config.databaseUrl });
    await client.connect();
    try { if (config.insertParent !== false) await insertParent(client, config); }
    finally { await client.end().catch(() => {}); }
    return spawnAgent(deps, {
      args: {
        agent: config.requestedAgent ?? config.definition.name, task: config.taskText ?? 'do the task',
        ...(config.evidence ? { evidence: config.evidence } : {}),
        ...(config.spawnTools ? { tools: config.spawnTools } : {}),
        ...(config.maxSteps ? { maxSteps: config.maxSteps } : {}),
        ...(config.spawnMode ? { mode: config.spawnMode } : {}),
      },
      frame: { runId: config.parentId, seq: config.seq ?? 1, toolCallId: config.toolCallId ?? 'call-1' },
      tenantId: config.tenantId, signal: config.signal ?? new AbortController().signal,
    });
  }
  const guard = childGuard(config);
  const harnessExtensions: HarnessExtension[] = [...deps.extensions];
  if (guard && config.hooksMode === 'all-prov') harnessExtensions.push(guard({ trustedText: config.rootTrustedText, capabilities: config.capabilities }));
  if (config.hooksMode === 'taint') {
    const tools: Record<string, { sideEffect: boolean }> = {};
    for (const tool of config.externalTools) tools[tool.name] = { sideEffect: tool.sideEffect };
    if (!Object.keys(tools).length) tools.note = { sideEffect: false };
    harnessExtensions.push({ name: 'guard', hooks: guardHooks('taint', { taskHash: 'task-hash', capabilities: [...config.capabilities], plan: [...config.capabilities], tools, trustedText: config.rootTrustedText } as Parameters<typeof guardHooks>[1] & { trustedText: string }) });
  }
  harnessExtensions.push(subagentExtension(deps));
  const harness = createHarness({ profile: config.profile, store, model: deps.model, tools: [...deps.tools], extensions: harnessExtensions });
  if (config.mode === 'kernel-resume') return harness.resume(config.parentId);
  return harness.run(config.parentId, { tenantId: config.tenantId, input: config.kernelInput ?? 'parent task', model: 'stub-model', capabilities: config.capabilities });
}

export async function installInvariant(client: Client): Promise<void> {
  await client.query(`
    CREATE OR REPLACE FUNCTION holdfast_budget_invariant() RETURNS trigger AS $fn$
    BEGIN
      IF (NEW.used_json->>'modelCalls')::int < 0 OR (NEW.used_json->>'toolCalls')::int < 0
         OR (NEW.reserved_json->>'modelCalls')::int < 0 OR (NEW.reserved_json->>'toolCalls')::int < 0
         OR (NEW.used_json->>'modelCalls')::int + (NEW.reserved_json->>'modelCalls')::int > (NEW.limit_json->>'modelCalls')::int
         OR (NEW.used_json->>'toolCalls')::int + (NEW.reserved_json->>'toolCalls')::int > (NEW.limit_json->>'toolCalls')::int
      THEN RAISE EXCEPTION 'budget invariant'; END IF;
      RETURN NEW;
    END $fn$ LANGUAGE plpgsql`);
  await client.query('DROP TRIGGER IF EXISTS holdfast_budget_invariant ON run_budgets');
  await client.query(`CREATE CONSTRAINT TRIGGER holdfast_budget_invariant
    AFTER INSERT OR UPDATE ON run_budgets DEFERRABLE INITIALLY DEFERRED
    FOR EACH ROW EXECUTE FUNCTION holdfast_budget_invariant()`);
}

export async function budgetOf(client: Client, runId: string) {
  return (await client.query<{ limit_json: Budget; used_json: Budget; reserved_json: Budget }>('SELECT limit_json, used_json, reserved_json FROM run_budgets WHERE run_id=$1', [runId])).rows[0];
}

export async function runStatus(client: Client, runId: string) {
  return (await client.query<{ status: string; budget_json: Record<string, unknown> }>('SELECT status, budget_json FROM runs WHERE id=$1', [runId])).rows[0];
}

export function spawnWorker(env: NodeJS.ProcessEnv, cwd: string): Promise<{ code: number | null; signal: NodeJS.Signals | null; stdout: string; stderr: string }> {
  return new Promise(resolve => {
    const child = spawn(process.execPath, ['--import', tsxImport, new URL('./spawn-worker.ts', import.meta.url).pathname], { cwd, env, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    const timer = setTimeout(() => child.kill('SIGKILL'), 20_000);
    child.stdout.on('data', (chunk: Buffer) => { stdout += chunk.toString(); });
    child.stderr.on('data', (chunk: Buffer) => { stderr += chunk.toString(); });
    child.on('close', (code, signal) => { clearTimeout(timer); resolve({ code, signal, stdout, stderr }); });
  });
}

export function minimalState(): SessionState {
  return {
    checkpoint: { version: 1, fingerprint: '', limits: { modelCalls: 1, toolCalls: 1 }, used: { modelCalls: 0, toolCalls: 0 }, messages: [], nextSeq: 0, corrections: 0, pending: [], deliveries: [] },
    plan: [], progress: '', activeTools: [], provenanceIndex: { freeText: [], freeIds: [], structured: [], structuredIds: [] },
  };
}

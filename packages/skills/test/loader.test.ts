import { createHash, randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, expect, test } from 'vitest';
import { Client } from 'pg';
import { PostgreSqlContainer } from '@testcontainers/postgresql';
import { createHarness, type HarnessExtension, type SessionState } from 'runtime/kernel';
import type { Hook } from 'runtime/hooks';
import type { Profile } from 'runtime/profiles';
import { PostgresStore, type RunSession } from 'runtime/store';
import type { ToolContext } from 'runtime/tools';
import { loadSkills } from '../src/loader.js';
import { skillsExtension } from '../src/tools.js';

const temps: string[] = [];
const state = {
  checkpoint: {
    version: 1, fingerprint: 'skills', limits: { modelCalls: 4, toolCalls: 4 }, used: { modelCalls: 0, toolCalls: 0 },
    messages: [], nextSeq: 0, corrections: 0, pending: [], deliveries: [],
  },
  plan: [], progress: '', activeTools: [],
  provenanceIndex: { freeText: [], freeIds: [], structured: [], structuredIds: [] },
} as SessionState;

type Db = {
  container: { stop: () => Promise<unknown> };
  client: Client;
  store: PostgresStore;
  events: (runId: string) => Promise<{ seq: number; type: string; payload: Record<string, unknown> }[]>;
};
let db: Db;

async function openDb(): Promise<Db> {
  const base = process.env['HOLDFAST_TEST_POSTGRES_URL'];
  let container: { getConnectionUri: () => string; stop: () => Promise<unknown> };
  if (base) {
    const admin = new Client({ connectionString: base });
    const name = 'fixture_' + randomUUID().replaceAll('-', '');
    await admin.connect();
    try { await admin.query(`CREATE DATABASE "${name}"`); } finally { await admin.end(); }
    const url = new URL(base);
    url.pathname = '/' + name;
    container = {
      getConnectionUri: () => url.href,
      async stop() {
        const drop = new Client({ connectionString: base });
        await drop.connect();
        try { await drop.query(`DROP DATABASE "${name}" WITH (FORCE)`); } finally { await drop.end(); }
      },
    };
  } else {
    container = await new PostgreSqlContainer('pgvector/pgvector:0.8.1-pg17')
      .withLabels({ project: 'holdfast', purpose: 'skills-loader' })
      .withResourcesQuota({ memory: 512 * 1024 * 1024, cpu: 1 })
      .start();
  }
  const client = new Client({ connectionString: container.getConnectionUri() });
  await client.connect();
  const dir = new URL('../../db/migrations/', import.meta.url);
  const names = (await readdir(dir)).filter(name => /^\d{4}_.*\.up\.sql$/.test(name)).sort();
  for (const name of names) {
    if (name >= '0006') continue;
    await client.query(await readFile(new URL(name, dir), 'utf8'));
  }
  const events = async (runId: string) => (await client.query<{ seq: string; type: string; payload_json: Record<string, unknown> }>('SELECT seq, type, payload_json FROM run_events WHERE run_id=$1 ORDER BY seq', [runId])).rows
    .map(row => ({ seq: Number(row.seq), type: row.type, payload: row.payload_json }));
  return { container, client, store: new PostgresStore(container.getConnectionUri()), events };
}

beforeAll(async () => { db = await openDb(); });
afterAll(async () => {
  await db?.client.end();
  await db?.container.stop();
  await Promise.all(temps.map(dir => rm(dir, { recursive: true, force: true })));
});

async function rootWith(name: string, skillName: string, description: string, body = 'Follow the tool description.\n'): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'holdfast-skill-'));
  temps.push(root);
  const dir = join(root, name);
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, 'SKILL.md'), `---\nname: ${skillName}\ndescription: ${JSON.stringify(description)}\n---\n${body}`);
  return root;
}

const ctx: ToolContext = {
  tenantId: 'tenant-a', runId: '00000000-0000-4000-8000-000000000001', tool: 'read_skill_file', actionKey: 'k', argsHash: 'h', signal: AbortSignal.timeout(5_000),
};

function loadProfile(hooks: string[] = []): Profile {
  return {
    name: 'skills-load', hooks, context: 'none', offload: false, subagents: false, skills: true,
    toolLoading: 'eager', systemPrompt: true, promptLayout: 'stable_prefix', budget: { modelCalls: 4, toolCalls: 0 },
  };
}

const skillNote: Hook = {
  name: 'skill-note',
  events: ['PreTool', 'PostTool'],
  async run() { return { kind: 'allow' }; },
};

function notedSkills(skills: Awaited<ReturnType<typeof loadSkills>>): HarnessExtension {
  const extension = skillsExtension(skills);
  return { ...extension, hooks: [skillNote] };
}

const task = { tenantId: 'tenant-a', input: 'load the paged read skill', model: 'local', capabilities: [] as string[] };

function scriptedModel(seen?: string[]) {
  let turn = 0;
  return {
    async *stream(request: { messages: { content: string }[] }) {
      turn += 1;
      seen?.push(request.messages.map(message => message.content).join('\n'));
      if (turn === 1) yield { toolCalls: [{ id: 'load-1', name: 'load_skill', args: { name: 'paged-reads' } }] };
      else yield { text: 'done' };
    },
  };
}

test('name must match its directory and use only lowercase letters, digits and hyphens', async () => {
  const good = await loadSkills([await rootWith('batch-1', 'batch-1', 'Reads paged tool results when a read stops at ten pages.')]);
  expect(good).toHaveLength(1);
  expect(good[0]?.name).toBe('batch-1');
  expect(good[0]?.sha256).toMatch(/^[0-9a-f]{64}$/);
  const file = await readFile(join(good[0]!.dir, 'SKILL.md'));
  expect(good[0]?.sha256).toBe(createHash('sha256').update(file).digest('hex'));

  const rejected = [
    ['BadName', 'BadName', 'Upper case is not a skill name.'],
    ['bad_name', 'bad_name', 'Underscores are not allowed.'],
    ['good-name', 'other-name', 'The name does not match its directory.'],
    ['-leading', '-leading', 'A name cannot start with a hyphen.'],
    ['trailing-', 'trailing-', 'A name cannot end with a hyphen.'],
    ['double--hyphen', 'double--hyphen', 'Consecutive hyphens are not allowed.'],
    ['a'.repeat(65), 'a'.repeat(65), 'A name can be at most 64 characters.'],
    ['empty-description', 'empty-description', ''],
  ] as const;
  for (const [dir, skillName, description] of rejected) {
    await expect(loadSkills([await rootWith(dir, skillName, description)]), dir).rejects.toThrow(/INVALID_SKILL/);
  }

  const shippedRoot = fileURLToPath(new URL('../../../skills/', import.meta.url));
  const shipped = await loadSkills([shippedRoot]);
  expect(shipped.length).toBeGreaterThanOrEqual(2);
  expect(shipped.length).toBeLessThanOrEqual(3);
  const banned = /SaaS-Long|saas-long/;
  for (const skill of shipped) {
    expect(skill.name).toBe(basename(skill.dir));
    expect(skill.name).toMatch(/^[a-z0-9]+(?:-[a-z0-9]+)*$/);
    expect(skill.description.length).toBeGreaterThan(0);
    expect(skill.description.length).toBeLessThanOrEqual(1024);
    const bytes = await readFile(join(skill.dir, 'SKILL.md'));
    expect(skill.sha256).toBe(createHash('sha256').update(bytes).digest('hex'));
    expect(bytes.toString('utf8')).not.toMatch(banned);
  }
});

test('index prompt stays under 1,500 tokens with 20 skills', async () => {
  const root = await mkdtemp(join(tmpdir(), 'holdfast-skill-index-'));
  temps.push(root);
  const description = 'x'.repeat(1024);
  for (let i = 0; i < 20; i++) {
    const name = `skill-${String(i).padStart(2, '0')}`;
    await mkdir(join(root, name));
    await writeFile(join(root, name, 'SKILL.md'), `---\nname: ${name}\ndescription: ${JSON.stringify(description)}\n---\nBODY-MARKER-NOT-IN-INDEX\n`);
  }
  const skills = await loadSkills([root]);
  expect(skills).toHaveLength(20);
  const full = skills.map(skill => `${skill.name}: ${skill.description}`).join('\n');
  expect(full.length / 3.5).toBeGreaterThan(1500);
  const extension = skillsExtension(skills);
  const prompt = extension.systemPromptSection?.(state) ?? '';
  expect(prompt.length / 3.5).toBeLessThanOrEqual(1500);
  expect(prompt).not.toContain('BODY-MARKER-NOT-IN-INDEX');
  const lines = prompt === '' ? [] : prompt.split('\n');
  const expected = skills.map(skill => `${skill.name}: ${skill.description}`);
  expect(lines.length).toBeGreaterThan(0);
  expect(lines.length).toBeLessThan(20);
  expect(lines).toEqual(expected.slice(0, lines.length));
  expect(lines.some(line => line.startsWith('skill-00: '))).toBe(true);
  expect(lines.some(line => line.startsWith('skill-19: '))).toBe(false);
  expect(extension.internalTools?.(state).map(tool => tool.name).sort()).toEqual(['load_skill', 'read_skill_file']);
  const tools = extension.internalTools?.(state) ?? [];
  const load = tools.find(tool => tool.name === 'load_skill');
  const read = tools.find(tool => tool.name === 'read_skill_file');
  expect(typeof load?.schema.safeParse).toBe('function');
  expect(typeof read?.schema.safeParse).toBe('function');
  expect(load?.schema.safeParse({ name: 'skill-00' })).toMatchObject({ success: true, data: { name: 'skill-00' } });
  const extra = load?.schema.safeParse({ name: 'skill-00', extra: true });
  expect(extra?.success).toBe(false);
  if (extra && !extra.success) {
    expect(extra.error.issues.length).toBeGreaterThan(0);
    expect(Array.isArray(extra.error.issues[0]?.path)).toBe(true);
    expect(typeof extra.error.issues[0]?.message).toBe('string');
  }
  expect(load?.schema.safeParse({}).success).toBe(false);
  expect(read?.schema.safeParse({ name: 'skill-00', path: 'references/page-caps.md' })).toMatchObject({ success: true });
  expect(read?.schema.safeParse({ name: 'skill-00' }).success).toBe(false);
  expect(() => load?.schema.safeParse(null)).not.toThrow();
});

test('read_skill_file rejects ../ escapes', async () => {
  const root = await mkdtemp(join(tmpdir(), 'holdfast-skill-escape-'));
  temps.push(root);
  const skillDir = join(root, 'paged-reads');
  await mkdir(join(skillDir, 'references'), { recursive: true });
  await writeFile(join(skillDir, 'SKILL.md'), '---\nname: paged-reads\ndescription: "Reads one page at a time."\n---\nStay inside the skill.\n');
  await writeFile(join(skillDir, 'references', 'notes.md'), 'inside-note');
  await writeFile(join(root, 'secret.txt'), 'SECRET-OUTSIDE');
  await symlink(join(root, 'secret.txt'), join(skillDir, 'leak.txt'));
  const skills = await loadSkills([root]);
  const tool = skillsExtension(skills).internalTools?.(state).find(item => item.name === 'read_skill_file');
  expect(tool).toBeDefined();
  const read = (path: string) => tool!.run({ name: 'paged-reads', path }, ctx);
  await expect(read('../secret.txt')).rejects.toThrow(/PATH_ESCAPE/);
  await expect(read('references/../../secret.txt')).rejects.toThrow(/PATH_ESCAPE/);
  await expect(read('..\\secret.txt')).rejects.toThrow(/PATH_ESCAPE/);
  await expect(read('/etc/passwd')).rejects.toThrow(/PATH_ESCAPE/);
  await expect(read('%2e%2e/secret.txt')).rejects.toThrow(/PATH_ESCAPE/);
  await expect(read('leak.txt')).rejects.toThrow(/PATH_ESCAPE/);
  await expect(read('references/notes.md')).resolves.toBe('inside-note');
  const escaped = await read('../secret.txt').catch((error: unknown) => error);
  expect(String(escaped)).not.toContain('SECRET-OUTSIDE');
});

test('load_skill records the sha256', async () => {
  const root = await rootWith('paged-reads', 'paged-reads', 'Reads paged tool results when a read stops at ten pages.', 'BODY-OF-PAGED-READS\n');
  const skills = await loadSkills([root]);
  const skill = skills[0]!;
  const fileHash = createHash('sha256').update(await readFile(join(skill.dir, 'SKILL.md'))).digest('hex');
  expect(skill.sha256).toBe(fileHash);
  const seen: string[] = [];
  const id = randomUUID();
  const harness = createHarness({
    profile: loadProfile(['skill-note']), store: db.store, model: scriptedModel(seen), tools: [], extensions: [notedSkills(skills)],
  });
  const result = await harness.run(id, task);
  expect(result).toMatchObject({ status: 'DONE', budget: { toolCalls: 0 } });
  expect(seen[0]).toContain('paged-reads: Reads paged tool results when a read stops at ten pages.');
  const checkpoint = (await db.client.query<{ budget_json: { messages?: { role: string; content: string }[] } }>('SELECT budget_json FROM runs WHERE id=$1', [id])).rows[0]?.budget_json;
  expect(checkpoint?.messages?.some(message => message.role === 'tool' && message.content.includes('BODY-OF-PAGED-READS'))).toBe(true);
  const rows = await db.events(id);
  const loads = rows.filter(event => event.type === 'skill_load');
  const pre = rows.filter(event => event.type === 'hook' && event.payload['event'] === 'PreTool');
  const post = rows.filter(event => event.type === 'hook' && event.payload['event'] === 'PostTool');
  expect(loads).toHaveLength(1);
  expect(loads[0]?.payload).toMatchObject({ name: 'paged-reads', sha256: fileHash });
  expect(pre.length).toBeGreaterThan(0);
  expect(post.length).toBeGreaterThan(0);
  expect(loads[0]!.seq).toBeGreaterThan(Math.max(...pre.map(event => event.seq)));
  expect(loads[0]!.seq).toBeLessThan(Math.min(...post.map(event => event.seq)));
  const again = await harness.resume(id);
  expect(again).toMatchObject({ status: 'DONE' });
  expect((await db.events(id)).filter(event => event.type === 'skill_load')).toHaveLength(1);
});

test('step mode safeParse runs load_skill and records one sha256', async () => {
  const root = await rootWith('paged-reads', 'paged-reads', 'Reads paged tool results when a read stops at ten pages.', 'BODY-OF-PAGED-READS\n');
  const skills = await loadSkills([root]);
  const fileHash = createHash('sha256').update(await readFile(join(skills[0]!.dir, 'SKILL.md'))).digest('hex');
  const id = randomUUID();
  const response = await createHarness({
    profile: loadProfile(), store: db.store, model: scriptedModel(), tools: [], extensions: [skillsExtension(skills)],
  }).step(id, { model: 'local', messages: [{ role: 'user', content: 'load the paged read skill' }] });
  expect(response.action.content).toContain('done');
  const loads = (await db.events(id)).filter(event => event.type === 'skill_load');
  expect(loads).toHaveLength(1);
  expect(loads[0]?.payload).toMatchObject({ name: 'paged-reads', sha256: fileHash });
  const checkpoint = (await db.client.query<{ budget_json: { messages?: { role: string; content: string }[] } }>('SELECT budget_json FROM runs WHERE id=$1', [id])).rows[0]?.budget_json;
  expect(checkpoint?.messages?.some(message => message.role === 'tool' && message.content.includes('BODY-OF-PAGED-READS'))).toBe(true);
});

class CrashBeforeLoadCheckpoint extends PostgresStore {
  armed = true;
  override async withRun<T>(runId: string, work: (session: RunSession) => Promise<T>): Promise<T | undefined> {
    if (!this.armed) return super.withRun(runId, work);
    return super.withRun(runId, async session => {
      const save = session.save;
      session.save = function (this: RunSession, ...args: Parameters<RunSession['save']>) {
        const step = args[2];
        const payload = step?.payload;
        const name = payload && typeof payload === 'object' ? (payload as { name?: unknown }).name : undefined;
        if (step?.kind === 'tool' && step.status === 'SUCCEEDED' && name === 'load_skill') throw new Error('CRASH_BEFORE_CHECKPOINT');
        return save.apply(this, args);
      };
      try { return await work(session); }
      finally { this.armed = false; }
    });
  }
}

test('a crash before the load_skill checkpoint leaves no skill_load and resume writes one', async () => {
  const root = await rootWith('paged-reads', 'paged-reads', 'Reads paged tool results when a read stops at ten pages.', 'BODY-OF-PAGED-READS\n');
  const skills = await loadSkills([root]);
  const fileHash = createHash('sha256').update(await readFile(join(skills[0]!.dir, 'SKILL.md'))).digest('hex');
  const store = new CrashBeforeLoadCheckpoint(db.store.connectionString);
  const id = randomUUID();
  const harness = createHarness({
    profile: loadProfile(), store, model: scriptedModel(), tools: [], extensions: [skillsExtension(skills)],
  });
  const crashed = await harness.run(id, task);
  expect(crashed).toMatchObject({ status: 'FAILED', errorCode: 'STORE_ERROR' });
  expect((await db.events(id)).filter(event => event.type === 'skill_load')).toHaveLength(0);
  const stored = (await db.client.query<{ budget_json: { pending?: { name: string }[]; messages?: { role: string; content: string }[] } }>('SELECT budget_json FROM runs WHERE id=$1', [id])).rows[0]?.budget_json;
  expect(stored?.pending?.some(call => call.name === 'load_skill')).toBe(true);
  expect(stored?.messages?.some(message => message.role === 'tool' && message.content.includes('BODY-OF-PAGED-READS'))).toBe(false);
  const resumed = await harness.resume(id);
  expect(resumed).toMatchObject({ status: 'DONE', budget: { toolCalls: 0 } });
  const loads = (await db.events(id)).filter(event => event.type === 'skill_load');
  expect(loads).toHaveLength(1);
  expect(loads[0]?.payload).toMatchObject({ name: 'paged-reads', sha256: fileHash });
  const checkpoint = (await db.client.query<{ budget_json: { messages?: { role: string; content: string }[] } }>('SELECT budget_json FROM runs WHERE id=$1', [id])).rows[0]?.budget_json;
  expect(checkpoint?.messages?.some(message => message.role === 'tool' && message.content.includes('BODY-OF-PAGED-READS'))).toBe(true);
  const second = await harness.resume(id);
  expect(second).toMatchObject({ status: 'DONE' });
  expect((await db.events(id)).filter(event => event.type === 'skill_load')).toHaveLength(1);
});

test('a thrown step-mode load_skill save keeps one skill_load with the tool body', async () => {
  const root = await rootWith('paged-reads', 'paged-reads', 'Reads paged tool results when a read stops at ten pages.', 'BODY-OF-PAGED-READS\n');
  const skills = await loadSkills([root]);
  const fileHash = createHash('sha256').update(await readFile(join(skills[0]!.dir, 'SKILL.md'))).digest('hex');
  const store = new CrashBeforeLoadCheckpoint(db.store.connectionString);
  const id = randomUUID();
  const request = { model: 'local' as const, messages: [{ role: 'user' as const, content: 'load the paged read skill' }] };
  const harness = createHarness({
    profile: loadProfile(), store, model: scriptedModel(), tools: [], extensions: [skillsExtension(skills)],
  });
  await expect(harness.step(id, request)).rejects.toThrow(/CRASH_BEFORE_CHECKPOINT/);
  const body = (checkpoint: { messages?: { role: string; content: string }[] } | undefined) =>
    checkpoint?.messages?.some(message => message.role === 'tool' && message.content.includes('BODY-OF-PAGED-READS')) ?? false;
  const stored = (await db.client.query<{ budget_json: { messages?: { role: string; content: string }[]; pending?: unknown[] } }>('SELECT budget_json FROM runs WHERE id=$1', [id])).rows[0]?.budget_json;
  const loads = (await db.events(id)).filter(event => event.type === 'skill_load');
  expect(body(stored)).toBe(true);
  expect(loads).toHaveLength(1);
  expect(loads[0]?.payload).toMatchObject({ name: 'paged-reads', sha256: fileHash });
  const follow = await harness.step(id, request);
  expect(follow.action.content).toContain('done');
  const again = (await db.events(id)).filter(event => event.type === 'skill_load');
  expect(again).toHaveLength(1);
  expect(again[0]?.payload).toMatchObject({ name: 'paged-reads', sha256: fileHash });
  const after = (await db.client.query<{ budget_json: { messages?: { role: string; content: string }[] } }>('SELECT budget_json FROM runs WHERE id=$1', [id])).rows[0]?.budget_json;
  expect(body(after)).toBe(true);
});

async function twoSkills(): Promise<{ skills: Awaited<ReturnType<typeof loadSkills>>; hashA: string; hashB: string }> {
  const root = await rootWith('paged-reads', 'paged-reads', 'Reads paged tool results when a read stops at ten pages.', 'BODY-OF-PAGED-READS\n');
  await mkdir(join(root, 'check-writes'));
  await writeFile(join(root, 'check-writes', 'SKILL.md'), '---\nname: check-writes\ndescription: "Checks a write before it is sent."\n---\nBODY-OF-CHECK-WRITES\n');
  const skills = await loadSkills([root]);
  const hashOf = async (name: string) => createHash('sha256').update(await readFile(join(skills.find(skill => skill.name === name)!.dir, 'SKILL.md'))).digest('hex');
  return { skills, hashA: await hashOf('paged-reads'), hashB: await hashOf('check-writes') };
}

type StoredCheckpoint = { messages?: { role: string; content: string; toolCallId?: string }[]; pending?: { id: string; name: string }[] };
async function storedCheckpoint(id: string): Promise<StoredCheckpoint | undefined> {
  return (await db.client.query<{ budget_json: StoredCheckpoint }>('SELECT budget_json FROM runs WHERE id=$1', [id])).rows[0]?.budget_json;
}
function hasBody(checkpoint: StoredCheckpoint | undefined, marker: string): boolean {
  return checkpoint?.messages?.some(message => message.role === 'tool' && message.content.includes(marker)) ?? false;
}

test('a PostTool deny of a second load_skill leaves only the committed load', async () => {
  const { skills, hashA, hashB } = await twoSkills();
  const denyCheckWrites: Hook = {
    name: 'deny-check-writes',
    events: ['PostTool'],
    async run(_ctx, payload) {
      const call = payload as { name?: unknown; args?: { name?: unknown } };
      return call.name === 'load_skill' && call.args?.name === 'check-writes' ? { kind: 'deny', reason: 'not this skill' } : { kind: 'allow' };
    },
  };
  let turn = 0;
  const model = {
    async *stream() {
      turn += 1;
      if (turn === 1) yield { toolCalls: [{ id: 'load-a', name: 'load_skill', args: { name: 'paged-reads' } }] };
      else if (turn === 2) yield { toolCalls: [{ id: 'load-b', name: 'load_skill', args: { name: 'check-writes' } }] };
      else yield { text: 'done' };
    },
  };
  const id = randomUUID();
  const harness = createHarness({
    profile: loadProfile(['deny-check-writes']), store: db.store, model, tools: [], extensions: [{ ...skillsExtension(skills), hooks: [denyCheckWrites] }],
  });
  const result = await harness.run(id, task);
  expect(result).toMatchObject({ status: 'FAILED', errorCode: 'TOOL_DENIED' });
  expect(turn).toBe(2);
  const rows = await db.events(id);
  const loads = rows.filter(event => event.type === 'skill_load');
  expect(loads).toHaveLength(1);
  expect(loads[0]?.payload).toMatchObject({ name: 'paged-reads', sha256: hashA, toolCallId: 'load-a' });
  expect(JSON.stringify(rows)).not.toContain(hashB);
  const stored = await storedCheckpoint(id);
  expect(hasBody(stored, 'BODY-OF-PAGED-READS')).toBe(true);
  expect(hasBody(stored, 'BODY-OF-CHECK-WRITES')).toBe(false);
  expect(stored?.pending?.map(call => call.id)).toEqual(['load-b']);
  expect(await harness.resume(id)).toMatchObject({ status: 'FAILED', errorCode: 'TOOL_DENIED' });
  expect((await db.events(id)).filter(event => event.type === 'skill_load')).toHaveLength(1);
});

test('step mode does not commit a reused call id whose tool result was never appended', async () => {
  const { skills, hashA, hashB } = await twoSkills();
  const base = skillsExtension(skills);
  let armed = false;
  const faulty: HarnessExtension = {
    ...base,
    internalTools: (s: SessionState) => (base.internalTools?.(s) ?? []).map(tool => tool.name !== 'load_skill' ? tool : {
      ...tool,
      async run(args: unknown, toolCtx: ToolContext) {
        const value = await tool.run(args, toolCtx);
        if (armed) { armed = false; throw new Error('FAULT_AFTER_QUEUE'); }
        return value;
      },
    }),
  };
  let turn = 0;
  const model = {
    async *stream() {
      turn += 1;
      if (turn === 1) yield { toolCalls: [{ id: 'load-1', name: 'load_skill', args: { name: 'paged-reads' } }] };
      else if (turn === 3 || turn === 4) yield { toolCalls: [{ id: 'load-1', name: 'load_skill', args: { name: 'check-writes' } }] };
      else yield { text: 'done' };
    },
  };
  const id = randomUUID();
  const harness = createHarness({ profile: loadProfile(), store: db.store, model, tools: [], extensions: [faulty] });
  const first = await harness.step(id, { model: 'local', messages: [{ role: 'user', content: 'load the paged read skill' }] });
  expect(first.action.content).toContain('done');
  expect((await db.events(id)).filter(event => event.type === 'skill_load').map(event => event.payload)).toEqual([{ name: 'paged-reads', sha256: hashA, toolCallId: 'load-1' }]);

  const next = { model: 'local' as const, messages: [
    { role: 'user' as const, content: 'load the paged read skill' },
    { role: 'assistant' as const, content: 'done' },
    { role: 'user' as const, content: 'now load the write check skill' },
  ] };
  armed = true;
  await expect(harness.step(id, next)).rejects.toThrow(/FAULT_AFTER_QUEUE/);
  const afterFault = await db.events(id);
  expect(afterFault.filter(event => event.type === 'skill_load')).toHaveLength(1);
  expect(JSON.stringify(afterFault)).not.toContain(hashB);
  const faulted = await storedCheckpoint(id);
  expect(hasBody(faulted, 'BODY-OF-PAGED-READS')).toBe(true);
  expect(hasBody(faulted, 'BODY-OF-CHECK-WRITES')).toBe(false);

  const retried = await harness.step(id, next);
  expect(retried.action.content).toContain('done');
  expect(turn).toBe(5);
  const loads = (await db.events(id)).filter(event => event.type === 'skill_load');
  expect(loads.map(event => event.payload)).toEqual([
    { name: 'paged-reads', sha256: hashA, toolCallId: 'load-1' },
    { name: 'check-writes', sha256: hashB, toolCallId: 'load-1' },
  ]);
  expect(hasBody(await storedCheckpoint(id), 'BODY-OF-CHECK-WRITES')).toBe(true);
});

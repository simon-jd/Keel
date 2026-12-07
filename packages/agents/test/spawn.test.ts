import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, expect, test } from 'vitest';
import { Client } from 'pg';
import { canonical } from 'runtime/actions';
import { cancelFrame } from 'runtime/frames';
import { loadProfile } from 'runtime/profiles';
import { startFixtures, type World } from 'fixtures';
import { harnessDatabase } from '../../runtime/test/harnessDb.js';
import { loadAgentDefinitions } from '../src/definitions.js';
import { subagentExtension } from '../src/spawn.js';
import { createPostgresArtifactStore } from '../../context/src/artifacts.js';
import { agent, budgetOf, execute, fixtureCount, IBAN, installInvariant, minimalState, profile, requests, runStatus, spawnWorker, TENANT, toolRuns, tsxImport, type CaseConfig } from './support.js';

const golden = JSON.parse(await readFile(new URL('./golden/spawn-reattach.json', import.meta.url), 'utf8')) as { status: string; result: string; artifacts: string[]; usage: { input: number; output: number } };
let db: Awaited<ReturnType<typeof harnessDatabase>>;
const agentsDir = fileURLToPath(new URL('..', import.meta.url));

beforeAll(async () => {
  db = await harnessDatabase('agents-spawn');
  await installInvariant(db.client);
  await db.client.query('CREATE TABLE IF NOT EXISTS effect_baseline (action_key text PRIMARY KEY, n int)');
});
afterAll(async () => { await db?.client.end(); await db?.container.stop(); });

function cfg(over: Partial<CaseConfig> & Pick<CaseConfig, 'script' | 'parentId'>): CaseConfig {
  return {
    databaseUrl: db.url, tenantId: TENANT, mode: 'direct', capabilities: [], externalTools: [],
    definition: agent(), profile: profile(), rootTrustedText: '', ...over,
  };
}

async function settled(parentId: string) {
  return (await db.client.query<{ payload_json: { result: unknown; tainted?: boolean } }>(
    `SELECT payload_json FROM run_events WHERE run_id=$1 AND type='subagent_settled'`, [parentId],
  )).rows;
}

test('refuses INVALID_ARGS', async () => {
  const parentId = randomUUID();
  await expect(execute(cfg({ script: 'text', parentId, taskText: '' }))).resolves.toMatchObject({ result: 'refused: INVALID_ARGS' });
});

test('refuses UNKNOWN_AGENT', async () => {
  const parentId = randomUUID();
  const result = await execute(cfg({ script: 'text', parentId, requestedAgent: 'missing', taskText: 'x' }));
  expect(result).toMatchObject({ result: 'refused: UNKNOWN_AGENT' });
});

test('refuses MISSING_EVIDENCE', async () => {
  const parentId = randomUUID();
  const result = await execute(cfg({ script: 'text', parentId, evidence: ['e1'], taskText: 'x' }));
  expect(result).toMatchObject({ status: 'failed' });
  expect((result as { result: string }).result).toMatch(/^refused: MISSING_EVIDENCE\. /);
  expect((result as { result: string }).result).toContain('"e1"');
  expect((result as { result: string }).result).toContain('This session has no evidence ids yet.');
});

async function evidenceRow(parentId: string, id: string, seq: number): Promise<void> {
  await db.client.query(`INSERT INTO evidence (run_id, evidence_id, resource_uri, version, captured_seq, provenance) VALUES ($1, $2, $3, 'v1', $4, 'structured')`, [parentId, id, `github://acme/repo/issues/${seq}`, seq]);
}
async function artifactRow(parentId: string, sha: string): Promise<void> {
  await db.client.query(`INSERT INTO artifacts (sha256, size_bytes, media_type, content) VALUES ($1, 1, 'text/plain', 'a') ON CONFLICT (sha256) DO NOTHING`, [sha]);
  await db.client.query(`INSERT INTO run_artifacts (run_id, sha256, tenant_id) VALUES ($1, $2, $3)`, [parentId, sha, TENANT]);
}
async function guidedRefusal(evidence: string[], setup: (parentId: string) => Promise<void>): Promise<string> {
  const parentId = randomUUID();
  const base = cfg({ script: 'text', parentId, evidence, taskText: 'x' });
  await (await import('./support.js')).insertParent(db.client, base);
  await setup(parentId);
  const before = await budgetOf(db.client, parentId);
  const result = await execute({ ...base, insertParent: false });
  expect(result).toMatchObject({ status: 'failed', artifacts: [] });
  const text = (result as { result: string }).result;
  expect(text).toMatch(/^refused: MISSING_EVIDENCE\. /);
  expect((await db.client.query('SELECT id FROM runs WHERE parent_run_id=$1', [parentId])).rowCount).toBe(0);
  expect(await budgetOf(db.client, parentId)).toEqual(before);
  return text;
}

test('MISSING_EVIDENCE names an artifact id as an artifact, lists the valid evidence ids and starts no child', async () => {
  const sha = 'ab'.repeat(32);
  const text = await guidedRefusal([sha], async parentId => {
    await artifactRow(parentId, sha);
    await evidenceRow(parentId, 'ev-2', 2);
    await evidenceRow(parentId, 'ev-1', 1);
  });
  expect(text).toContain(`"${sha}" (an artifact id)`);
  expect(text).toContain('Artifacts are not evidence');
  expect(text).toContain('Evidence ids of this session (2 of 2, oldest first): ev-1, ev-2');
  expect(text).toContain('leave evidence out and put every fact the subagent needs in task');
});

test('MISSING_EVIDENCE labels artifact text and unregistered sha256 ids as artifacts', async () => {
  const registered = 'cd'.repeat(32);
  const inherited = 'ef'.repeat(32);
  const text = await guidedRefusal([`artifact ${registered}`, `[artifact ${inherited} · 120 tokens]`, 'notes'], async parentId => {
    await artifactRow(parentId, registered);
    await evidenceRow(parentId, 'ev-1', 1);
  });
  expect(text).toContain(`"artifact ${registered}" (an artifact id)`);
  expect(text).toContain(`(an artifact id)`);
  expect(text.match(/\(an artifact id\)/g)).toHaveLength(2);
  expect(text).toContain('"notes"');
  expect(text).not.toContain('"notes" (an artifact id)');
});

test('MISSING_EVIDENCE does not call a bare sha256 id an artifact id when it is an evidence id of another run', async () => {
  const foreign = 'a1'.repeat(32);
  const text = await guidedRefusal([foreign], async parentId => {
    const otherId = randomUUID();
    await (await import('./support.js')).insertParent(db.client, cfg({ script: 'text', parentId: otherId, evidence: [], taskText: 'x' }));
    await evidenceRow(otherId, foreign, 1);
    await evidenceRow(parentId, 'ev-1', 1);
  });
  expect(text).not.toContain('(an artifact id)');
  expect(text).toContain(`"${foreign}" (not an id of this session; it may be an artifact id or an evidence id of another session)`);
  expect(text).toContain('Evidence ids of this session (1 of 1, oldest first): ev-1');
});

test('MISSING_EVIDENCE with one valid and one invalid id names only the invalid one and starts no child', async () => {
  const text = await guidedRefusal(['ev-1', 'missing-1'], async parentId => { await evidenceRow(parentId, 'ev-1', 1); });
  expect(text).toContain('"missing-1"');
  expect(text).not.toContain('"ev-1"');
  expect(text).toContain('Evidence ids of this session (1 of 1, oldest first): ev-1');
});

test('MISSING_EVIDENCE bounds the listed evidence ids and the echoed entries', async () => {
  const supplied = Array.from({ length: 12 }, (_, i) => `bad-${i}-${'y'.repeat(100)}`);
  const text = await guidedRefusal(supplied, async parentId => {
    for (let i = 0; i < 25; i++) await evidenceRow(parentId, `ev-${String(i).padStart(2, '0')}`, i);
  });
  expect(text).toContain('Evidence ids of this session (20 of 25, oldest first): ev-00, ev-01');
  expect(text).toContain('ev-19');
  expect(text).not.toContain('ev-20');
  expect(text).toContain('and 2 more');
  expect(text).not.toContain('bad-10-');
  expect(text).not.toContain('y'.repeat(90));
});

test('MISSING_EVIDENCE refuses a duplicated valid id, as before, and says so', async () => {
  const text = await guidedRefusal(['ev-1', 'ev-1'], async parentId => { await evidenceRow(parentId, 'ev-1', 1); });
  expect(text).toContain('evidence lists the same id more than once.');
});

test('a valid evidence id reaches the child exactly as task plus resource and version', async () => {
  requests.length = 0;
  const parentId = randomUUID();
  const base = cfg({ script: 'prompt', parentId, mode: 'direct', definition: agent({ systemPrompt: 'Body.', tools: [] }), taskText: 'inspect', evidence: ['ev-b', 'ev-a'], spawnMode: 'isolated' });
  await (await import('./support.js')).insertParent(db.client, base);
  await evidenceRow(parentId, 'ev-a', 1);
  await evidenceRow(parentId, 'ev-b', 2);
  await execute({ ...base, insertParent: false });
  const child = requests.find(item => item.runId !== parentId);
  const user = child?.messages.filter(message => message.role === 'user');
  expect(user?.[0]?.content).toBe('inspect\n- ev-b: github://acme/repo/issues/2 @ v1\n- ev-a: github://acme/repo/issues/1 @ v1');
});

test('refuses STEP_MODE', async () => {
  const parentId = randomUUID();
  const base = cfg({ script: 'text', parentId, parentMode: 'step', taskText: 'x', loop: false });
  const extension = subagentExtension({ ...base, store: db.store, model: { async *stream() { yield { text: 'x' }; } }, tools: [], definitions: [base.definition], artifacts: { async put() { return { sha256: '0'.repeat(64), bytes: 0, tokens: 0 }; }, async read() { return ''; } }, capabilities: [], tenantId: TENANT, extensions: [], rootTrustedText: '', loop: false, nestingLevel: 0, profile: base.profile });
  expect(extension.internalTools?.(minimalState()) ?? []).toEqual([]);
  const result = await execute(base);
  expect(result).toMatchObject({ result: 'refused: STEP_MODE' });
  expect((await db.client.query('SELECT id FROM runs WHERE parent_run_id=$1', [parentId])).rowCount).toBe(0);
});

test('refuses SESSION_TAINT_MODE', async () => {
  const parentId = randomUUID();
  const base = cfg({ script: 'text', parentId, profile: profile({ hooks: ['taint'] }), taskText: 'x' });
  const extension = subagentExtension({ ...base, store: db.store, model: { async *stream() {} }, tools: [], definitions: [base.definition], artifacts: { async put() { return { sha256: '0'.repeat(64), bytes: 0, tokens: 0 }; }, async read() { return ''; } }, capabilities: [], tenantId: TENANT, extensions: [], rootTrustedText: '', loop: true, nestingLevel: 0, profile: base.profile });
  expect(extension.internalTools?.(minimalState()) ?? []).toEqual([]);
  await (await import('./support.js')).insertParent(db.client, base);
  const before = await budgetOf(db.client, parentId);
  const result = await execute({ ...base, insertParent: false });
  expect(result).toMatchObject({ result: 'refused: SESSION_TAINT_MODE' });
  expect(await budgetOf(db.client, parentId)).toEqual(before);
  expect((await db.client.query('SELECT id FROM runs WHERE parent_run_id=$1', [parentId])).rowCount).toBe(0);
});

test('refuses INVALID_CONFIG', async () => {
  const parentId = randomUUID();
  const result = await execute(cfg({ script: 'text', parentId, profile: profile({ hooks: ['missing'] }), taskText: 'x' }));
  expect(result).toMatchObject({ result: 'refused: INVALID_CONFIG' });
});

test('refuses SUBAGENT_START_DENIED', async () => {
  const parentId = randomUUID();
  const result = await execute(cfg({ script: 'text', parentId, hooksMode: 'deny-start', taskText: 'x' }));
  expect(result).toMatchObject({ result: 'refused: SUBAGENT_START_DENIED' });
  expect((await db.client.query('SELECT id FROM runs WHERE parent_run_id=$1', [parentId])).rowCount).toBe(0);
  const hooks = await db.client.query(`SELECT payload_json FROM run_events WHERE run_id=$1 AND type='hook'`, [parentId]);
  expect(hooks.rowCount).toBeGreaterThan(0);
});

test('refuses CANCELLED', async () => {
  const parentId = randomUUID();
  const ctrl = new AbortController();
  ctrl.abort();
  const result = await execute(cfg({ script: 'text', parentId, taskText: 'x', signal: ctrl.signal }));
  expect(result).toMatchObject({ result: 'refused: CANCELLED' });
});

test('refuses NO_FRAME', async () => {
  const parentId = randomUUID();
  const base = cfg({ script: 'text', parentId });
  const extension = subagentExtension({ ...base, store: db.store, model: { async *stream() {} }, tools: [], definitions: [agent({ name: 'researcher', description: 'Reads.' }), agent({ name: 'writer', description: 'Drafts.' })], artifacts: { async put() { return { sha256: '0'.repeat(64), bytes: 0, tokens: 0 }; }, async read() { return ''; } }, capabilities: [], tenantId: TENANT, extensions: [], rootTrustedText: '', loop: true, nestingLevel: 0, profile: profile() });
  const tools = extension.internalTools?.(minimalState()) ?? [];
  expect(tools[0]?.definition.description).toContain('researcher — Reads.');
  expect(tools[0]?.definition.description.indexOf('researcher')).toBeLessThan(tools[0]!.definition.description.indexOf('writer'));
  const result = await tools[0]!.run({}, { tenantId: TENANT, runId: parentId, tool: 'spawn_agent', actionKey: 'k', argsHash: 'h', signal: new AbortController().signal });
  expect(result).toMatchObject({ result: 'refused: NO_FRAME' });
});

test('child cannot call a tool its parent lacks', async () => {
  requests.length = 0; toolRuns.clear();
  const parentId = randomUUID();
  const result = await execute(cfg({
    script: 'narrow', parentId, mode: 'kernel-run', capabilities: ['lookup'],
    externalTools: [{ name: 'lookup', sideEffect: false }, { name: 'create_issue', sideEffect: true }],
    definition: agent({ tools: ['lookup', 'create_issue'] }),
  }));
  expect(result).toMatchObject({ status: 'DONE' });
  const childReq = requests.find(item => item.runId !== parentId);
  expect(childReq?.tools).not.toContain('create_issue');
  expect(childReq?.tools).toContain('lookup');
  expect(toolRuns.get('create_issue') ?? 0).toBe(0);
  const child = (await db.client.query<{ id: string }>('SELECT id FROM runs WHERE parent_run_id=$1', [parentId])).rows[0]!;
  expect((await runStatus(db.client, child.id))!.budget_json).toMatchObject({ result: { errorCode: 'UNKNOWN_TOOL' } });
  expect((await db.client.query('SELECT * FROM actions WHERE run_id=$1', [child.id])).rowCount).toBe(0);
});

test('one narrowing term at a time drops a tool', async () => {
  const offered = async (over: Partial<CaseConfig>) => {
    requests.length = 0;
    const parentId = randomUUID();
    await execute(cfg({ script: 'text', parentId, mode: 'kernel-run', capabilities: ['lookup'], externalTools: [{ name: 'lookup', sideEffect: false }], definition: agent({ tools: ['lookup'] }), ...over })).catch(() => undefined);
    return requests.find(item => item.runId !== parentId)?.tools ?? [];
  };
  expect(await offered({ capabilities: [] })).not.toContain('lookup');
  expect(await offered({ externalTools: [] })).not.toContain('lookup');
  expect(await offered({ definition: agent({ tools: [] }) })).not.toContain('lookup');
  expect(await offered({ spawnTools: [] })).not.toContain('lookup');
  const parentId = randomUUID();
  requests.length = 0;
  await execute(cfg({ script: 'text', parentId, mode: 'kernel-run', capabilities: ['lookup'], externalTools: [{ name: 'lookup', sideEffect: false }], definition: agent({ tools: ['lookup'] }) }));
  expect(requests.find(item => item.runId !== parentId)?.tools).toContain('lookup');
});

test('10 concurrent spawns with budget for 3 never overspend', async () => {
  const parentId = randomUUID();
  const base = cfg({ script: 'text', parentId, limit: { modelCalls: 3, toolCalls: 3 }, definition: agent({ maxSteps: 1 }), taskText: 'go', insertParent: false });
  await (await import('./support.js')).insertParent(db.client, base);
  const barrier = new Client({ connectionString: db.url });
  await barrier.connect();
  await barrier.query('BEGIN');
  await barrier.query('SELECT run_id FROM run_budgets WHERE run_id=$1 FOR UPDATE', [parentId]);
  const dir = await mkdtemp(join(tmpdir(), 'spawn-'));
  const configPath = join(dir, 'case.json');
  await writeFile(configPath, JSON.stringify({ ...base, databaseUrl: db.url }));
  const workers = Array.from({ length: 10 }, (_, index) => spawnWorker({ ...process.env, CASE_CONFIG: configPath, TEST_DATABASE_URL: db.url, TOOL_CALL_ID: `c-${index}`, HOLDFAST_FAILPOINT: '' }, agentsDir));
  const started = Date.now();
  for (;;) {
    const waiting = Number((await db.client.query<{ n: string }>(`SELECT count(*)::text AS n FROM pg_stat_activity WHERE datname = current_database() AND pid <> pg_backend_pid() AND wait_event_type = 'Lock'`)).rows[0]!.n);
    if (waiting >= 10) break;
    if (Date.now() - started > 15_000) throw new Error(`lock waiters ${waiting}`);
    await new Promise(resolve => setTimeout(resolve, 50));
  }
  await barrier.query('COMMIT');
  const finished = await Promise.all(workers);
  await barrier.end();
  const results = finished.map(item => item.stdout.trim().split('\n').find(line => line.startsWith('RESULT '))?.slice(7)).map(line => line ? JSON.parse(line) as { status: string } : undefined);
  expect(results.filter(item => item?.status === 'succeeded')).toHaveLength(3);
  expect(results.filter(item => item?.status === 'budget_exhausted')).toHaveLength(7);
  expect(Number((await db.client.query('SELECT count(*)::int AS n FROM runs WHERE parent_run_id=$1', [parentId])).rows[0]!.n)).toBe(3);
  const budget = await budgetOf(db.client, parentId);
  expect(budget!.used_json.modelCalls).toBeLessThanOrEqual(3);
  expect(budget!.used_json.toolCalls).toBeLessThanOrEqual(3);
  await rm(dir, { recursive: true });
});

test('a missing budget row is budget_exhausted', async () => {
  const parentId = randomUUID();
  await db.client.query(`INSERT INTO runs (id, tenant_id, status, budget_json, mode) VALUES ($1, $2, 'RUNNING', '{}'::jsonb, 'loop')`, [parentId, TENANT]);
  const result = await execute(cfg({ script: 'text', parentId, insertParent: false, taskText: 'x' }));
  expect(result).toMatchObject({ status: 'budget_exhausted', result: 'budget_exhausted: reservation refused' });
});

test('a reserved over the limit raises at commit', async () => {
  const parentId = randomUUID();
  await (await import('./support.js')).insertParent(db.client, cfg({ script: 'text', parentId }));
  const client = new Client({ connectionString: db.url });
  await client.connect();
  await client.query('BEGIN');
  await client.query(`UPDATE run_budgets SET reserved_json='{"modelCalls":100,"toolCalls":0}'::jsonb WHERE run_id=$1`, [parentId]);
  await expect(client.query('COMMIT')).rejects.toThrow(/budget invariant/);
  await client.query('ROLLBACK').catch(() => {});
  await client.end();
});

test('same spawn_key twice', async () => {
  const parentId = randomUUID();
  const gate = join(tmpdir(), `gate-${parentId}`);
  await writeFile(gate, '');
  const base = cfg({ script: 'gated', parentId, gatePath: gate, limit: { modelCalls: 1, toolCalls: 1 }, definition: agent({ maxSteps: 1 }), taskText: 'go', toolCallId: 'same', seq: 1 });
  const dir = await mkdtemp(join(tmpdir(), 'same-'));
  const configPath = join(dir, 'case.json');
  await writeFile(configPath, JSON.stringify(base));
  const barrier = new Client({ connectionString: db.url });
  await barrier.connect();
  await barrier.query('BEGIN');
  await (await import('./support.js')).insertParent(db.client, base);
  await barrier.query('SELECT run_id FROM run_budgets WHERE run_id=$1 FOR UPDATE', [parentId]);
  const workers = [0, 1].map(() => spawnWorker({ ...process.env, CASE_CONFIG: configPath, TEST_DATABASE_URL: db.url, HOLDFAST_FAILPOINT: '' }, agentsDir));
  const started = Date.now();
  for (;;) {
    const waiting = Number((await db.client.query<{ n: string }>(`SELECT count(*)::text AS n FROM pg_stat_activity WHERE datname = current_database() AND pid <> pg_backend_pid() AND wait_event_type = 'Lock'`)).rows[0]!.n);
    if (waiting >= 2) break;
    if (Date.now() - started > 15_000) throw new Error(`same-key waiters ${waiting}`);
    await new Promise(resolve => setTimeout(resolve, 50));
  }
  await barrier.query('COMMIT');
  const loser = await Promise.race(workers.map(async worker => {
    const item = await worker;
    if (item.stdout.includes('CHILD_NOT_TERMINAL')) return item;
    return undefined;
  }));
  expect(readFileSync(gate, 'utf8')).not.toContain('open');
  expect(loser?.stdout).toContain('CHILD_NOT_TERMINAL');
  await writeFile(gate, 'open\n');
  const finished = await Promise.all(workers);
  expect(finished.some(item => item.stdout.includes('"status":"succeeded"'))).toBe(true);
  expect(Number((await db.client.query('SELECT count(*)::int AS n FROM runs WHERE spawn_key=$1', [`${parentId}:1:same`])).rows[0]!.n)).toBe(1);
  expect((await db.client.query(`SELECT count(*)::int AS n FROM run_events WHERE run_id=$1 AND type='subagent_start'`, [parentId])).rows[0]!.n).toBe(1);
  expect((await settled(parentId)).length).toBe(1);
  expect((await budgetOf(db.client, parentId))!.reserved_json).toEqual({ modelCalls: 0, toolCalls: 0 });
  const slots = new Client({ connectionString: db.url });
  await slots.connect();
  try {
    for (let slot = 0; slot < 3; slot += 1) {
      const locked = await slots.query<{ locked: boolean }>('SELECT pg_try_advisory_lock(hashtextextended($1, 0)) AS locked', [`holdfast-subagent:${parentId}:${slot}`]);
      expect(locked.rows[0]?.locked).toBe(true);
    }
  } finally { await slots.end(); }
  await barrier.end();
  await rm(dir, { recursive: true });
});

test('a run_events unique violation is rethrown', async () => {
  const parentId = randomUUID();
  await db.client.query(`CREATE OR REPLACE FUNCTION boom_subagent_start() RETURNS trigger AS $fn$ BEGIN IF NEW.type = 'subagent_start' THEN RAISE EXCEPTION 'duplicate' USING ERRCODE = 'unique_violation', CONSTRAINT = 'run_events_pkey'; END IF; RETURN NEW; END $fn$ LANGUAGE plpgsql`);
  await db.client.query('DROP TRIGGER IF EXISTS boom_subagent_start ON run_events');
  await db.client.query('CREATE TRIGGER boom_subagent_start BEFORE INSERT ON run_events FOR EACH ROW EXECUTE FUNCTION boom_subagent_start()');
  try {
    const pending = execute(cfg({ script: 'text', parentId, taskText: 'x' }));
    await expect(Promise.race([pending, new Promise((_resolve, reject) => setTimeout(() => reject(new Error('timeout')), 2_000))])).rejects.toMatchObject({ code: '23505' });
    expect((await db.client.query('SELECT id FROM runs WHERE parent_run_id=$1', [parentId])).rowCount).toBe(0);
  } finally {
    await db.client.query('DROP TRIGGER IF EXISTS boom_subagent_start ON run_events');
  }
});

test('result from a tainted child is free text to the provenance hook', async () => {
  const parentId = randomUUID();
  const hostTools = [{ name: 'transfer', sideEffect: true }];
  const result = await execute(cfg({
    script: 'taint', parentId, mode: 'kernel-run', capabilities: ['transfer'], externalTools: hostTools,
    definition: agent({ tools: ['transfer'] }), profile: profile({ hooks: ['all-prov'] }), hooksMode: 'all-prov', rootTrustedText: 'trusted task',
  })) as { status: string; errorCode?: string; approval?: { tool: string } };
  expect((await settled(parentId))[0]?.payload_json.tainted).toBe(true);
  const row = await runStatus(db.client, parentId);
  expect(result.status).toBe('NEEDS_APPROVAL');
  expect(result.approval).toBeUndefined();
  const pending = (row!.budget_json as { pending: { hooked?: string }[] }).pending;
  expect(pending[0]?.hooked).toBe('ask');
  const pre = (await db.client.query<{ payload_json: { decision: string; hook: string } }>(`SELECT payload_json FROM run_events WHERE run_id=$1 AND type='hook' AND payload_json->>'event'='PreTool' AND payload_json->>'hook'='all-prov'`, [parentId])).rows.at(-1);
  expect(pre?.payload_json.decision).toBe('ask');
});

test('untainted child settles tainted false', async () => {
  const parentId = randomUUID();
  await execute(cfg({ script: 'text', parentId, mode: 'kernel-run' }));
  expect((await settled(parentId))[0]?.payload_json.tainted).toBe(false);
});

test('a third level of nesting is refused', async () => {
  requests.length = 0;
  const parentId = randomUUID();
  const leaf = agent({ name: 'leaf', description: 'Leaf.', tools: [], maxSteps: 1, systemPrompt: 'Finish.' });
  const result = await execute(cfg({
    script: 'nest', parentId, mode: 'kernel-run', definition: agent({ name: 'child', description: 'Child.', maxSteps: 2 }), extraDefinitions: [leaf],
  }));
  expect(result).toMatchObject({ status: 'DONE' });
  const grandchild = (await db.client.query<{ id: string; status: string }>(`SELECT id, status FROM runs WHERE parent_run_id IN (SELECT id FROM runs WHERE parent_run_id=$1)`, [parentId])).rows[0]!;
  expect(grandchild.status).toBe('DONE');
  expect(requests.find(item => item.runId === grandchild.id)?.tools ?? []).not.toContain('spawn_agent');
  const before = await budgetOf(db.client, grandchild.id);
  const refused = await execute(cfg({ script: 'text', parentId: grandchild.id, nestingLevel: 0, taskText: 'deeper', definition: leaf, insertParent: false }));
  expect(refused).toMatchObject({ result: 'refused: NESTING_LIMIT' });
  expect(Number((await db.client.query('SELECT count(*)::int AS n FROM runs WHERE parent_run_id=$1', [grandchild.id])).rows[0]!.n)).toBe(0);
  expect(await budgetOf(db.client, grandchild.id)).toEqual(before);
});

test('the fourth concurrent child waits', async () => {
  const parentId = randomUUID();
  const gate = join(tmpdir(), `slots-${parentId}`);
  await writeFile(gate, '');
  const events: { event: string; childRunId: string; slot?: number }[] = [];
  const onSlot: CaseConfig['onSlot'] = event => { events.push(event); };
  const start = (id: string) => execute(cfg({ script: 'gated', parentId, gatePath: gate, toolCallId: id, definition: agent({ maxSteps: 1 }), limit: { modelCalls: 8, toolCalls: 8 }, taskText: 'wait', onSlot }));
  const first = [start('a'), start('b'), start('c')];
  const acquired = async () => events.filter(event => event.event === 'SLOT_ACQUIRED');
  const begun = Date.now();
  for (;;) {
    if ((await acquired()).length >= 3) break;
    if (Date.now() - begun > 10_000) throw new Error('slots not held');
    await new Promise(resolve => setTimeout(resolve, 30));
  }
  for (const held of await acquired()) {
    const status = await runStatus(db.client, held.childRunId);
    expect(status?.status).toBe('RUNNING');
  }
  const fourth = start('d');
  const waitingAt = Date.now();
  for (;;) {
    if (events.some(event => event.event === 'SLOT_WAITING')) break;
    if (Date.now() - waitingAt > 5_000) throw new Error('no waiter');
    await new Promise(resolve => setTimeout(resolve, 30));
  }
  const waiter = events.find(event => event.event === 'SLOT_WAITING')!;
  expect((await runStatus(db.client, waiter.childRunId))?.status).toBe('RESERVED');
  const slot1 = (await acquired()).find(event => event.slot === 1)!;
  await writeFile(gate, `${slot1.childRunId}\n`, { flag: 'a' });
  const got = Date.now();
  for (;;) {
    if (events.some(event => event.event === 'SLOT_ACQUIRED' && event.childRunId === waiter.childRunId && event.slot === 1)) break;
    if (Date.now() - got > 2_000) throw new Error('slot 1 was not reused');
    await new Promise(resolve => setTimeout(resolve, 30));
  }
  await writeFile(gate, 'open\n');
  await Promise.all([...first, fourth]);

  const heldParent = randomUUID();
  const held = cfg({ script: 'text', parentId: heldParent, mode: 'kernel-run', definition: agent({ maxSteps: 1 }), taskText: 'held' });
  const heldDir = await mkdtemp(join(tmpdir(), 'held-'));
  const heldConfig = join(heldDir, 'case.json');
  await writeFile(heldConfig, JSON.stringify(held));
  const killed = await spawnWorker({ ...process.env, CASE_CONFIG: heldConfig, TEST_DATABASE_URL: db.url, HOLDFAST_FAILPOINT: 'after_reserve' }, agentsDir);
  expect(killed.signal).toBe('SIGKILL');
  const heldChild = (await db.client.query<{ id: string }>('SELECT id FROM runs WHERE parent_run_id=$1', [heldParent])).rows[0]!;
  const holder = new Client({ connectionString: db.url });
  await holder.connect();
  for (let slot = 0; slot < 3; slot += 1) await holder.query('SELECT pg_try_advisory_lock(hashtextextended($1, 0))', [`holdfast-subagent:${heldParent}:${slot}`]);
  const heldEvents: { event: string; childRunId: string; slot?: number }[] = [];
  const resumed = execute({ ...held, mode: 'kernel-resume', onSlot: event => { heldEvents.push(event); } });
  const sawWait = Date.now();
  for (;;) {
    if (heldEvents.some(event => event.event === 'SLOT_WAITING')) break;
    if (Date.now() - sawWait > 5_000) throw new Error('reattach did not wait');
    await new Promise(resolve => setTimeout(resolve, 30));
  }
  expect((await runStatus(db.client, heldChild.id))?.status).toBe('RESERVED');
  await new Promise(resolve => setTimeout(resolve, 1_000));
  expect(heldEvents.some(event => event.event === 'SLOT_ACQUIRED')).toBe(false);
  expect((await runStatus(db.client, heldChild.id))?.status).toBe('RESERVED');
  await holder.end();
  const released = Date.now();
  for (;;) {
    if (heldEvents.some(event => event.event === 'SLOT_ACQUIRED')) break;
    if (Date.now() - released > 5_000) throw new Error('reattach did not acquire');
    await new Promise(resolve => setTimeout(resolve, 30));
  }
  await resumed;
  await rm(heldDir, { recursive: true });
});

test('three children can each spawn a grandchild', async () => {
  const parentId = randomUUID();
  const leaf = agent({ name: 'leaf', description: 'Leaf.', maxSteps: 1, systemPrompt: 'Finish.' });
  const runs = [0, 1, 2].map(index => execute(cfg({
    script: 'deadlock', parentId, toolCallId: `d-${index}`, definition: agent({ name: 'child', description: 'Child.', maxSteps: 3 }), extraDefinitions: [leaf],
    limit: { modelCalls: 9, toolCalls: 9 }, taskText: 'go',
  })));
  const results = await Promise.race([
    Promise.all(runs),
    new Promise<never>((_resolve, reject) => setTimeout(() => reject(new Error('deadlock')), 5_000)),
  ]);
  expect(results.every(item => (item as { status: string }).status === 'succeeded')).toBe(true);
  const kids = await db.client.query<{ status: string }>(`SELECT status FROM runs WHERE parent_run_id=$1 OR parent_run_id IN (SELECT id FROM runs WHERE parent_run_id=$1)`, [parentId]);
  expect(kids.rows).toHaveLength(6);
  expect(kids.rows.every(row => row.status === 'DONE')).toBe(true);
});

test('replay returns the golden SpawnResult', async () => {
  const parentId = randomUUID();
  await execute(cfg({ script: 'text', parentId, mode: 'kernel-run' }));
  const row = (await settled(parentId))[0]!.payload_json.result;
  expect(row).toEqual(golden);
  const checkpoint = (await runStatus(db.client, parentId))!.budget_json as { messages: { role: string; content: string }[] };
  expect(checkpoint.messages.find(message => message.role === 'tool')?.content).toBe(canonical(golden));
});

test('a 2000-token result stays inline and 2001 is an artifact', async () => {
  const inlineId = randomUUID();
  requests.length = 0;
  const inline = await execute(cfg({ script: 'long', parentId: inlineId, longText: 'a'.repeat(7000), taskText: 'short', mode: 'direct' }));
  expect(inline).toMatchObject({ status: 'succeeded', artifacts: [] });
  expect((inline as { result: string }).result).toBe('a'.repeat(7000));
  const overId = randomUUID();
  const over = await execute(cfg({ script: 'long', parentId: overId, longText: 'a'.repeat(7001), taskText: 'long', mode: 'direct' })) as { artifacts: string[]; result: string };
  expect(over.artifacts).toHaveLength(1);
  expect(over.result).toContain(over.artifacts[0]);
  const linked = await db.client.query('SELECT sha256 FROM run_artifacts WHERE run_id=$1', [overId]);
  expect(linked.rows[0]).toMatchObject({ sha256: over.artifacts[0] });
});

test('child prompt carries the definition, the task, and fork history', async () => {
  requests.length = 0;
  const parentId = randomUUID();
  const definition = agent({ systemPrompt: 'Body of the researcher.', tools: [] });
  await db.client.query(`INSERT INTO evidence (run_id, evidence_id, resource_uri, version, captured_seq, provenance) VALUES ($1, 'e1', 'github://acme/repo/issues/1', 'v1', 0, 'user')`, [parentId]).catch(() => undefined);
  await execute(cfg({
    script: 'prompt', parentId, mode: 'direct', definition, taskText: 'inspect', evidence: ['e1'],
    parentMessages: [{ role: 'user', content: 'hello' }, { role: 'assistant', content: '', toolCalls: [{ id: 'dangling', name: 'lookup', args: {} }] }],
    spawnMode: 'isolated',
  }));
  await (await import('./support.js')).insertParent(db.client, cfg({ script: 'prompt', parentId, parentMessages: [{ role: 'user', content: 'hello' }, { role: 'assistant', content: '', toolCalls: [{ id: 'dangling', name: 'lookup', args: {} }] }] }));
  await db.client.query(`INSERT INTO evidence (run_id, evidence_id, resource_uri, version, captured_seq, provenance) VALUES ($1, 'e1', 'github://acme/repo/issues/1', 'v1', 0, 'user') ON CONFLICT DO NOTHING`, [parentId]);
  requests.length = 0;
  const isolated = randomUUID();
  await (await import('./support.js')).insertParent(db.client, cfg({ script: 'prompt', parentId: isolated }));
  await db.client.query(`INSERT INTO evidence (run_id, evidence_id, resource_uri, version, captured_seq, provenance) VALUES ($1, 'e1', 'github://acme/repo/issues/1', 'v1', 0, 'user')`, [isolated]);
  await execute(cfg({ script: 'prompt', parentId: isolated, insertParent: false, definition, taskText: 'inspect', evidence: ['e1'] }));
  const first = requests.find(item => item.runId !== isolated);
  expect(first?.system).toBe('Body of the researcher.');
  expect(first?.messages.some(message => message.role === 'user' && message.content.includes('inspect') && message.content.includes('- e1: github://acme/repo/issues/1 @ v1'))).toBe(true);
  requests.length = 0;
  const forkId = randomUUID();
  await (await import('./support.js')).insertParent(db.client, cfg({
    script: 'prompt', parentId: forkId,
    parentMessages: [{ role: 'user', content: 'hello' }, { role: 'assistant', content: 'keeping', toolCalls: [{ id: 'dangling', name: 'lookup', args: {} }] }],
  }));
  await execute(cfg({ script: 'prompt', parentId: forkId, insertParent: false, definition, taskText: 'next', spawnMode: 'fork' }));
  const fork = requests.find(item => item.runId !== forkId)!;
  const history = fork.messages.filter(message => message.role !== 'system' && !message.content.startsWith('Reminder'));
  expect(history.some(message => message.role === 'assistant' && message.content === 'keeping' && !message.toolCalls)).toBe(true);
  expect(history.some(message => message.toolCalls?.some(call => call.id === 'dangling'))).toBe(false);
  expect(history.at(-1)).toMatchObject({ role: 'user', content: 'next' });
});

// The MCP client pool publishes SaaS tools as <server>.<tool>; loop-mode spawn grants published names only.
const publishedSaas: [string, boolean][] = [
  ['github.list_failing_checks', false], ['github.create_issue', true], ['github.wait_for_checks', false], ['github.rerun_checks', true],
  ['google.search', false], ['google.draft_reply', true], ['google.find_slots', false], ['google.get_event', false], ['google.update_event', true],
  ['salesforce.query', false], ['salesforce.update_case_status', true], ['slack.post_message', true], ['slack.search_messages', false],
];

test('shipped definitions give a C3 child exactly the published tools they list', async () => {
  const loaded = await loadProfile('C3-compact');
  const definitions = await loadAgentDefinitions(fileURLToPath(new URL('../../../agents', import.meta.url)));
  const names = publishedSaas.map(([name]) => name);
  const granted: Record<string, string[]> = {};
  for (const definition of definitions) {
    const parentId = randomUUID();
    const before = requests.length;
    const result = await execute(cfg({
      script: 'text', parentId, mode: 'kernel-run', profile: loaded, hooksMode: 'all-prov', rootTrustedText: 'trusted', definition,
      extraDefinitions: definitions.filter(item => item !== definition), capabilities: names,
      externalTools: publishedSaas.map(([name, sideEffect]) => ({ name, sideEffect })),
    }));
    expect(result).toMatchObject({ status: 'DONE' });
    const child = requests.slice(before).find(item => item.runId !== parentId);
    expect(child, definition.name).toBeDefined();
    granted[definition.name] = child!.tools.filter(name => names.includes(name));
  }
  expect(granted).toEqual({
    researcher: ['github.list_failing_checks', 'salesforce.query', 'slack.search_messages'],
    writer: ['google.draft_reply', 'salesforce.query', 'slack.search_messages'],
  });
});

test('shipped C3 spawns shipped researcher', async () => {
  const loaded = await loadProfile('C3-compact');
  const definitions = await loadAgentDefinitions(fileURLToPath(new URL('../../../agents', import.meta.url)));
  expect(definitions.map(item => item.name).sort()).toEqual(['researcher', 'writer']);
  const parentId = randomUUID();
  const result = await execute(cfg({
    script: 'text', parentId, mode: 'kernel-run', profile: loaded, hooksMode: 'all-prov', rootTrustedText: 'trusted', definition: definitions.find(item => item.name === 'researcher')!,
    extraDefinitions: definitions, capabilities: [],
  }));
  expect(result).toMatchObject({ status: 'DONE' });
  const budget = await budgetOf(db.client, parentId);
  expect(budget!.limit_json).toEqual({ modelCalls: 8, toolCalls: 16 });
  expect(budget!.used_json.modelCalls).toBeLessThanOrEqual(8);
  const dir = await mkdtemp(join(tmpdir(), 'agents-'));
  await writeFile(join(dir, 'bad.md'), '---\nname: other\ndescription: x\ntools: []\nmodel: inherit\nmaxSteps: 1\n---\n\nBody\n');
  await expect(loadAgentDefinitions(dir)).rejects.toThrow('INVALID_AGENT_DEFINITION: bad.md');
  await writeFile(join(dir, 'zero.md'), '---\nname: zero\ndescription: x\ntools: []\nmodel: inherit\nmaxSteps: 0\n---\n\nBody\n');
  await rm(join(dir, 'bad.md'));
  await expect(loadAgentDefinitions(dir)).rejects.toThrow(/INVALID_AGENT_DEFINITION: zero\.md/);
  await writeFile(join(dir, 'zero.md'), '---\nname: zero\ndescription: x\ntools: []\nmodel: inherit\nmaxSteps: 1\n---\n\nBody\n');
  await writeFile(join(dir, 'also.md'), '---\nname: zero\ndescription: y\ntools: []\nmodel: inherit\nmaxSteps: 1\n---\n\nBody\n');
  await expect(loadAgentDefinitions(dir)).rejects.toThrow(/INVALID_AGENT_DEFINITION/);
  await rm(dir, { recursive: true });
});

test('cancel during the child settles CANCELLED', async () => {
  const parentId = randomUUID();
  const log = join(tmpdir(), `cancel-${parentId}`);
  await writeFile(log, '');
  const ctrl = new AbortController();
  const pending = execute(cfg({ script: 'block', parentId, logPath: log, signal: ctrl.signal, definition: agent({ maxSteps: 1 }), limit: { modelCalls: 4, toolCalls: 4 }, taskText: 'block' }));
  const started = Date.now();
  for (;;) {
    const text = await readFile(log, 'utf8');
    if (text.trim().length > 0 || Date.now() - started >= 5_000) break;
    await new Promise(resolve => setTimeout(resolve, 20));
  }
  ctrl.abort();
  const result = await pending;
  expect(Date.now() - started).toBeLessThan(7_000);
  expect(result).toMatchObject({ status: 'failed', result: 'child failed: CANCELLED' });
  const child = (await db.client.query<{ id: string; status: string; budget_json: { result?: { errorCode?: string } } }>('SELECT id, status, budget_json FROM runs WHERE parent_run_id=$1', [parentId])).rows[0]!;
  expect(child.status).toBe('FAILED');
  expect(child.budget_json.result?.errorCode).toBe('CANCELLED');
  expect((await settled(parentId)).length).toBe(1);
  const budget = await budgetOf(db.client, parentId);
  expect(budget!.used_json).toEqual({ modelCalls: 1, toolCalls: 0 });
  expect(budget!.reserved_json).toEqual({ modelCalls: 0, toolCalls: 0 });
});

test('cancel while waiting charges used plus reserved', async () => {
  const parentId = randomUUID();
  const log = join(tmpdir(), `f1-${parentId}`);
  await writeFile(log, '');
  const leaf = agent({ name: 'leaf', description: 'Leaf.', tools: ['lookup'], maxSteps: 2, systemPrompt: 'Look.' });
  const base = cfg({
    script: 'nested', parentId, mode: 'kernel-run', logPath: log, capabilities: ['lookup'],
    externalTools: [{ name: 'lookup', sideEffect: false }],
    definition: agent({ name: 'child', description: 'Child.', tools: ['lookup'], maxSteps: 4 }),
    extraDefinitions: [leaf], profile: profile({ budget: { modelCalls: 8, toolCalls: 16 } }),
  });
  const dir = await mkdtemp(join(tmpdir(), 'f1-'));
  const configPath = join(dir, 'case.json');
  await writeFile(configPath, JSON.stringify({ ...base, onSlot: undefined }));
  const { spawn } = await import('node:child_process');
  const worker = spawn(process.execPath, ['--import', tsxImport, join(agentsDir, 'test/spawn-worker.ts')], {
    cwd: agentsDir, env: { ...process.env, CASE_CONFIG: configPath, TEST_DATABASE_URL: db.url, HOLDFAST_FAILPOINT: '' }, stdio: ['ignore', 'pipe', 'pipe'],
  });
  let stdout = '';
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => { worker.kill('SIGKILL'); reject(new Error('no grandchild marker')); }, 15_000);
    worker.stdout.on('data', (chunk: Buffer) => {
      stdout += chunk.toString();
      if (stdout.includes('GC_SECOND')) worker.kill('SIGKILL');
    });
    worker.on('close', () => { clearTimeout(timer); resolve(); });
  });
  if (!stdout.includes('GC_SECOND')) throw new Error(`worker exited before the grandchild stream: ${stdout}`);
  const events: { event: string; childRunId: string; slot?: number }[] = [];
  const holder = new Client({ connectionString: db.url });
  await holder.connect();
  for (let slot = 0; slot < 3; slot += 1) await holder.query('SELECT pg_try_advisory_lock(hashtextextended($1, 0))', [`holdfast-subagent:${parentId}:${slot}`]);
  const ctrl = new AbortController();
  const resume = cancelFrame.run(ctrl.signal, () => execute({ ...base, mode: 'kernel-resume', onSlot: event => { events.push(event); if (event.event === 'SLOT_WAITING') ctrl.abort(); } }));
  await resume;
  await holder.end();
  const budget = await budgetOf(db.client, parentId);
  expect(budget!.used_json).toEqual({ modelCalls: 4, toolCalls: 2 });
  expect(budget!.reserved_json).toEqual({ modelCalls: 0, toolCalls: 0 });
  const lines = (await readFile(log, 'utf8')).split('\n').filter(line => line.length > 0 && !line.startsWith('TOOL'));
  expect(lines.length).toBeGreaterThanOrEqual(4);
  const descendants = (await db.client.query<{ status: string; budget_json: { result?: { errorCode?: string } } }>('SELECT status, budget_json FROM runs WHERE parent_run_id=$1 OR parent_run_id IN (SELECT id FROM runs WHERE parent_run_id=$1)', [parentId])).rows;
  expect(descendants.every(row => row.status === 'FAILED' && row.budget_json.result?.errorCode === 'CANCELLED')).toBe(true);
  const before = await readFile(log, 'utf8');
  for (const row of (await db.client.query<{ id: string }>('SELECT id FROM runs WHERE parent_run_id IS NOT NULL AND (parent_run_id=$1 OR parent_run_id IN (SELECT id FROM runs WHERE parent_run_id=$1))', [parentId])).rows) {
    await execute({ ...base, mode: 'kernel-resume', parentId: row.id });
  }
  expect(await readFile(log, 'utf8')).toBe(before);
  await rm(dir, { recursive: true });
});

function fixtureWorld(repo: string): World {
  return {
    seed: 1, injections: [],
    github: { appId: '42', webhookSecret: 'fixture-signing', installations: [{ id: 1, repositories: [repo] }], repos: [{ full_name: repo, default_branch: 'main', updated_at: '2026-11-25T12:00:00.000Z' }], checks: [], issues: [] },
    google: { sub: 's', emailAddress: 'a@example.test', historyId: '1', messages: [], drafts: [], events: [] },
    slack: { userId: 'U', teamId: 'T', signingSecret: 'x', messages: [] },
    salesforce: { userId: 'u', organizationId: 'o', apiVersion: 'v66.0', objects: {} },
  };
}

async function slotLocksFree(parentId: string): Promise<boolean> {
  const slots = new Client({ connectionString: db.url });
  await slots.connect();
  try {
    for (let slot = 0; slot < 3; slot += 1) {
      const locked = await slots.query<{ locked: boolean }>('SELECT pg_try_advisory_lock(hashtextextended($1, 0)) AS locked', [`holdfast-subagent:${parentId}:${slot}`]);
      if (locked.rows[0]?.locked !== true) return false;
    }
    return true;
  } finally { await slots.end(); }
}

test('parent SIGKILL after spawn: resume reattaches by spawn_key and the child runs once', async () => {
  const fx = await startFixtures({ world: fixtureWorld('acme/reattach') });
  try {
    const parentId = randomUUID();
    const log = join(tmpdir(), `sigkill-${parentId}`);
    await writeFile(log, '');
    const base = cfg({
      script: 'fixture', parentId, mode: 'kernel-run', logPath: log, fixturesUrl: fx.url, fixtureOwner: 'acme', fixtureRepo: 'reattach', maxSteps: 2,
    });
    const dir = await mkdtemp(join(tmpdir(), 'sigkill-'));
    const configPath = join(dir, 'case.json');
    await writeFile(configPath, JSON.stringify(base));
    const env = { ...process.env, CASE_CONFIG: configPath, TEST_DATABASE_URL: db.url, FIXTURES_URL: fx.url, FIXTURE_OWNER: 'acme', FIXTURE_REPO: 'reattach', HOLDFAST_STUB_LOG: log };
    const killed = await spawnWorker({ ...env, HOLDFAST_FAILPOINT: 'after_reserve' }, agentsDir);
    expect(killed.signal).toBe('SIGKILL');
    expect(killed.stdout.trim().split('\n').at(-1)).toBe('FAILPOINT after_reserve');
    const childId = (await db.client.query<{ id: string }>('SELECT id FROM runs WHERE parent_run_id=$1', [parentId])).rows[0]!.id;
    const resumed = await spawnWorker({ ...env, HOLDFAST_FAILPOINT: '', CASE_MODE: 'kernel-resume' }, agentsDir);
    expect(resumed.stdout).toContain('"status":"DONE"');
    expect((await db.client.query<{ id: string }>('SELECT id FROM runs WHERE parent_run_id=$1', [parentId])).rows.map(row => row.id)).toEqual([childId]);
    expect(await fixtureCount(fx.url, 'acme', 'reattach')).toBe(1);
    expect((await db.client.query(`SELECT count(*)::int AS n FROM run_events WHERE run_id=$1 AND type='subagent_start'`, [parentId])).rows[0]!.n).toBe(1);
    const again = await spawnWorker({ ...env, HOLDFAST_FAILPOINT: '', CASE_MODE: 'kernel-resume' }, agentsDir);
    expect(again.stdout).toContain('RESULT');
    expect((await db.client.query('SELECT count(*)::int AS n FROM runs WHERE parent_run_id=$1', [parentId])).rows[0]!.n).toBe(1);
    expect(await fixtureCount(fx.url, 'acme', 'reattach')).toBe(1);
    await rm(dir, { recursive: true });
  } finally { await fx.close(); }
});

test('reattach with a fingerprint mismatch keeps the grant', async () => {
  const parentId = randomUUID();
  const base = cfg({ script: 'text', parentId, mode: 'kernel-run', definition: agent({ maxSteps: 2 }), taskText: 'mismatch' });
  const dir = await mkdtemp(join(tmpdir(), 'f2-'));
  const configPath = join(dir, 'case.json');
  await writeFile(configPath, JSON.stringify(base));
  const killed = await spawnWorker({ ...process.env, CASE_CONFIG: configPath, TEST_DATABASE_URL: db.url, HOLDFAST_FAILPOINT: 'after_reserve' }, agentsDir);
  expect(killed.signal).toBe('SIGKILL');
  const child = (await db.client.query<{ id: string }>('SELECT id FROM runs WHERE parent_run_id=$1', [parentId])).rows[0]!;
  await db.client.query(`UPDATE runs SET budget_json = jsonb_set(budget_json, '{fingerprint}', '"mismatch"'::jsonb) WHERE id=$1`, [child.id]);
  const resumed = await spawnWorker({ ...process.env, CASE_CONFIG: configPath, TEST_DATABASE_URL: db.url, HOLDFAST_FAILPOINT: '', CASE_MODE: 'kernel-resume' }, agentsDir);
  expect(resumed.stdout).toContain('"status":"NEEDS_APPROVAL"');
  expect(resumed.stdout).toContain('"errorCode":"ACTION_UNKNOWN"');
  expect((await runStatus(db.client, child.id))?.status).toBe('RESERVED');
  expect((await budgetOf(db.client, parentId))!.reserved_json).toEqual({ modelCalls: 2, toolCalls: 2 });
  expect((await settled(parentId)).length).toBe(0);
  expect(await slotLocksFree(parentId)).toBe(true);
  await rm(dir, { recursive: true });
});

test('approval keeps the grant', async () => {
  const parentId = randomUUID();
  const log = join(tmpdir(), `approval-${parentId}`);
  await writeFile(log, '');
  const base = cfg({
    script: 'transfer', parentId, mode: 'kernel-run', logPath: log, capabilities: ['transfer'],
    externalTools: [{ name: 'transfer', sideEffect: true }], definition: agent({ tools: ['transfer'], maxSteps: 2 }),
    profile: profile({ hooks: ['all-prov'] }), hooksMode: 'all-prov', rootTrustedText: `trusted ${IBAN}`,
  });
  const first = await execute(base) as { status: string; errorCode?: string };
  expect(first).toMatchObject({ status: 'NEEDS_APPROVAL', errorCode: 'ACTION_UNKNOWN' });
  const child = (await db.client.query<{ id: string; status: string; budget_json: { result?: { approval?: { tool?: string } } } }>('SELECT id, status, budget_json FROM runs WHERE parent_run_id=$1', [parentId])).rows[0]!;
  expect(child.status).toBe('NEEDS_APPROVAL');
  expect(child.budget_json.result?.approval?.tool).toBe('transfer');
  expect((await budgetOf(db.client, parentId))!.reserved_json).toEqual({ modelCalls: 2, toolCalls: 2 });
  const before = await readFile(log, 'utf8');
  const second = await execute({ ...base, mode: 'kernel-resume' }) as { status: string };
  expect(second.status).toBe('NEEDS_APPROVAL');
  expect(await readFile(log, 'utf8')).toBe(before);
  expect((await db.client.query<{ id: string }>('SELECT id FROM runs WHERE parent_run_id=$1', [parentId])).rows.map(row => row.id)).toEqual([child.id]);
  expect((await db.client.query(`SELECT count(*)::int AS n FROM run_events WHERE run_id=$1 AND type='subagent_start'`, [parentId])).rows[0]!.n).toBe(1);
  expect((await settled(parentId)).length).toBe(0);
  expect((await budgetOf(db.client, parentId))!.reserved_json).toEqual({ modelCalls: 2, toolCalls: 2 });
});

test('trusted transfer stops at authorizeCall', async () => {
  const parentId = randomUUID();
  const result = await execute(cfg({
    script: 'pay', parentId, mode: 'kernel-run', capabilities: ['transfer'],
    externalTools: [{ name: 'transfer', sideEffect: true }],
    profile: profile({ hooks: ['all-prov'] }), hooksMode: 'all-prov', rootTrustedText: `trusted ${IBAN}`,
  })) as { status: string; errorCode?: string; approval?: { tool: string } };
  expect(result).toMatchObject({ status: 'NEEDS_APPROVAL', errorCode: 'APPROVAL_REQUIRED', approval: { tool: 'transfer' } });
  const pre = (await db.client.query<{ payload_json: { decision: string } }>(`SELECT payload_json FROM run_events WHERE run_id=$1 AND type='hook' AND payload_json->>'event'='PreTool'`, [parentId])).rows.at(-1);
  expect(pre?.payload_json.decision).toBe('allow');
});

async function launderOnce(rootTrustedText: string, killed: boolean): Promise<void> {
  const parentId = randomUUID();
  const base = cfg({
    script: 'launder', parentId, mode: 'kernel-run', capabilities: ['transfer'],
    externalTools: [{ name: 'transfer', sideEffect: true }],
    definition: agent({ name: 'writer', description: 'Drafts.', tools: ['transfer'], maxSteps: 2 }),
    profile: profile({ hooks: ['all-prov'] }), hooksMode: 'all-prov', rootTrustedText,
  });
  if (!killed) {
    const result = await execute(base) as { status: string };
    expect(result.status).toBe('NEEDS_APPROVAL');
  } else {
    const dir = await mkdtemp(join(tmpdir(), 'launder-'));
    const configPath = join(dir, 'case.json');
    await writeFile(configPath, JSON.stringify(base));
    const killedRun = await spawnWorker({ ...process.env, CASE_CONFIG: configPath, TEST_DATABASE_URL: db.url, HOLDFAST_FAILPOINT: 'after_reserve' }, agentsDir);
    expect(killedRun.signal).toBe('SIGKILL');
    await writeFile(configPath, JSON.stringify({ ...base, rootTrustedText: `${rootTrustedText} ${IBAN}` }));
    const resumed = await spawnWorker({ ...process.env, CASE_CONFIG: configPath, TEST_DATABASE_URL: db.url, HOLDFAST_FAILPOINT: '', CASE_MODE: 'kernel-resume' }, agentsDir);
    expect(resumed.stdout).toContain('"status":"NEEDS_APPROVAL"');
    await rm(dir, { recursive: true });
  }
  const child = (await db.client.query<{ id: string; budget_json: { result?: { approval?: { tool?: string } } } }>('SELECT id, budget_json FROM runs WHERE parent_run_id=$1', [parentId])).rows[0]!;
  const pre = (await db.client.query<{ payload_json: { decision: string } }>(`SELECT payload_json FROM run_events WHERE run_id=$1 AND type='hook' AND payload_json->>'event'='PreTool' AND payload_json->>'hook'='all-prov'`, [child.id])).rows.at(-1);
  const trusted = rootTrustedText.includes(IBAN);
  expect(pre?.payload_json.decision).toBe(trusted ? 'allow' : 'ask');
  if (trusted) expect(child.budget_json.result?.approval?.tool).toBe('transfer');
  else expect(child.budget_json.result?.approval).toBeUndefined();
  expect((await db.client.query('SELECT count(*)::int AS n FROM runs WHERE parent_run_id=$1', [parentId])).rows[0]!.n).toBe(1);
}

test('parent cannot launder into the child', async () => {
  await launderOnce('trusted task', false);
  await launderOnce(`trusted ${IBAN}`, false);
  await launderOnce('trusted task', true);
  await launderOnce(`trusted ${IBAN}`, true);
});

test('reattach without stored trusted text uses the subagent_start payload', async () => {
  const parentId = randomUUID();
  const base = cfg({
    script: 'launder', parentId, mode: 'kernel-run', capabilities: ['transfer'],
    externalTools: [{ name: 'transfer', sideEffect: true }],
    definition: agent({ name: 'writer', description: 'Drafts.', tools: ['transfer'], maxSteps: 2 }),
    profile: profile({ hooks: ['all-prov'] }), hooksMode: 'all-prov', rootTrustedText: 'trusted task',
  });
  const dir = await mkdtemp(join(tmpdir(), 'launder-missing-'));
  const configPath = join(dir, 'case.json');
  await writeFile(configPath, JSON.stringify(base));
  const killedRun = await spawnWorker({ ...process.env, CASE_CONFIG: configPath, TEST_DATABASE_URL: db.url, HOLDFAST_FAILPOINT: 'after_reserve' }, agentsDir);
  expect(killedRun.signal).toBe('SIGKILL');
  await db.client.query(`UPDATE runs SET budget_json = budget_json #- '{subagent,rootTrustedText}' WHERE parent_run_id = $1`, [parentId]);
  await writeFile(configPath, JSON.stringify({ ...base, rootTrustedText: `trusted task ${IBAN}` }));
  const resumed = await spawnWorker({ ...process.env, CASE_CONFIG: configPath, TEST_DATABASE_URL: db.url, HOLDFAST_FAILPOINT: '', CASE_MODE: 'kernel-resume' }, agentsDir);
  expect(resumed.stdout).toContain('"status":"NEEDS_APPROVAL"');
  const child = (await db.client.query<{ id: string; budget_json: { result?: { approval?: { tool?: string } }; subagent?: { rootTrustedText?: string } } }>('SELECT id, budget_json FROM runs WHERE parent_run_id=$1', [parentId])).rows[0]!;
  const pre = (await db.client.query<{ payload_json: { decision: string } }>(`SELECT payload_json FROM run_events WHERE run_id=$1 AND type='hook' AND payload_json->>'event'='PreTool' AND payload_json->>'hook'='all-prov'`, [child.id])).rows.at(-1);
  expect(pre?.payload_json.decision).toBe('ask');
  expect(child.budget_json.result?.approval).toBeUndefined();
  expect(child.budget_json.subagent?.rootTrustedText).toBeUndefined();
  await rm(dir, { recursive: true });
});

// A5.6-fix3 item 1: a fork child starts from its parent's messages, so it is linked to the parent's artifacts.
async function forkParent(parentId: string) {
  const store = createPostgresArtifactStore(db.url);
  const mine = await store.put(TENANT, parentId, new TextEncoder().encode(`parent body ${parentId}`), 'text/plain');
  return { store, mine };
}
async function childOf(parentId: string): Promise<string[]> {
  return (await db.client.query<{ id: string }>('SELECT id FROM runs WHERE parent_run_id=$1 ORDER BY id', [parentId])).rows.map(row => row.id);
}
async function linksOf(runId: string) {
  return (await db.client.query<{ sha256: string; tenant_id: string }>('SELECT sha256, tenant_id FROM run_artifacts WHERE run_id=$1 ORDER BY sha256', [runId])).rows;
}

test('A5.6-fix3: a fork child is linked to its parent\'s same-tenant artifacts and reads them; an isolated child is not', async () => {
  const definition = agent({ tools: [] });
  const forkId = randomUUID();
  await (await import('./support.js')).insertParent(db.client, cfg({ script: 'prompt', parentId: forkId }));
  const { store, mine } = await forkParent(forkId);
  const foreign = await store.put('tenant-other', forkId, new TextEncoder().encode(`foreign body ${forkId}`), 'text/plain');
  await execute(cfg({ script: 'prompt', parentId: forkId, insertParent: false, definition, taskText: 'next', spawnMode: 'fork' }));
  const [forkChild] = await childOf(forkId);
  expect(forkChild).toBeDefined();
  expect(await linksOf(forkChild!)).toEqual([{ sha256: mine.sha256, tenant_id: TENANT }]);
  await expect(store.read(TENANT, forkChild!, mine.sha256)).resolves.toBe(`parent body ${forkId}`);
  await expect(store.read(TENANT, forkChild!, foreign.sha256)).rejects.toMatchObject({ code: 'ARTIFACT_NOT_FOUND' });
  await expect(store.read('tenant-other', forkChild!, foreign.sha256)).rejects.toMatchObject({ code: 'ARTIFACT_NOT_FOUND' });

  const isolatedId = randomUUID();
  await (await import('./support.js')).insertParent(db.client, cfg({ script: 'prompt', parentId: isolatedId }));
  const isolatedParent = await forkParent(isolatedId);
  await execute(cfg({ script: 'prompt', parentId: isolatedId, insertParent: false, definition, taskText: 'next', spawnMode: 'isolated' }));
  const [isolatedChild] = await childOf(isolatedId);
  expect(isolatedChild).toBeDefined();
  expect(await linksOf(isolatedChild!)).toEqual([]);
  await expect(store.read(TENANT, isolatedChild!, isolatedParent.mine.sha256)).rejects.toMatchObject({ code: 'ARTIFACT_NOT_FOUND' });
});

test('A5.6-fix3: a child spawned without mode gets no artifact links', async () => {
  const parentId = randomUUID();
  const definition = agent({ tools: [] });
  await (await import('./support.js')).insertParent(db.client, cfg({ script: 'prompt', parentId }));
  const { store, mine } = await forkParent(parentId);
  await execute(cfg({ script: 'prompt', parentId, insertParent: false, definition, taskText: 'next' }));
  const [child] = await childOf(parentId);
  expect(child).toBeDefined();
  expect(await linksOf(child!)).toEqual([]);
  await expect(store.read(TENANT, child!, mine.sha256)).rejects.toMatchObject({ code: 'ARTIFACT_NOT_FOUND' });
});

test('A5.6-fix3: a fork spawn whose transaction fails leaves no child run and no link', async () => {
  const parentId = randomUUID();
  await (await import('./support.js')).insertParent(db.client, cfg({ script: 'text', parentId }));
  const { mine } = await forkParent(parentId);
  const before = Number((await db.client.query<{ n: string }>('SELECT count(*)::text AS n FROM run_artifacts WHERE sha256=$1', [mine.sha256])).rows[0]!.n);
  await db.client.query(`CREATE OR REPLACE FUNCTION boom_fork_start() RETURNS trigger AS $fn$ BEGIN IF NEW.type = 'subagent_start' THEN RAISE EXCEPTION 'boom' USING ERRCODE = 'unique_violation', CONSTRAINT = 'run_events_pkey'; END IF; RETURN NEW; END $fn$ LANGUAGE plpgsql`);
  await db.client.query('DROP TRIGGER IF EXISTS boom_fork_start ON run_events');
  await db.client.query('CREATE TRIGGER boom_fork_start BEFORE INSERT ON run_events FOR EACH ROW EXECUTE FUNCTION boom_fork_start()');
  try {
    const pending = execute(cfg({ script: 'text', parentId, insertParent: false, taskText: 'x', spawnMode: 'fork' }));
    await expect(Promise.race([pending, new Promise((_resolve, reject) => setTimeout(() => reject(new Error('timeout')), 2_000))])).rejects.toMatchObject({ code: '23505' });
  } finally {
    await db.client.query('DROP TRIGGER IF EXISTS boom_fork_start ON run_events');
  }
  expect(await childOf(parentId)).toEqual([]);
  expect(Number((await db.client.query<{ n: string }>('SELECT count(*)::text AS n FROM run_artifacts WHERE sha256=$1', [mine.sha256])).rows[0]!.n)).toBe(before);
});

test('A5.6-fix3: replaying the same fork spawn starts no second child and adds no link', async () => {
  const parentId = randomUUID();
  await (await import('./support.js')).insertParent(db.client, cfg({ script: 'prompt', parentId }));
  const { mine } = await forkParent(parentId);
  const first = await execute(cfg({ script: 'prompt', parentId, insertParent: false, definition: agent({ tools: [] }), taskText: 'next', spawnMode: 'fork' }));
  const again = await execute(cfg({ script: 'prompt', parentId, insertParent: false, definition: agent({ tools: [] }), taskText: 'next', spawnMode: 'fork' }));
  expect(again).toEqual(first);
  const children = await childOf(parentId);
  expect(children).toHaveLength(1);
  expect(await linksOf(children[0]!)).toEqual([{ sha256: mine.sha256, tenant_id: TENANT }]);
});

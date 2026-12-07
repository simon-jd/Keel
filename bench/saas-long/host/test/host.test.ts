import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Client } from 'pg';
import { afterAll, beforeAll, expect, test } from 'vitest';
import type { ChatRequest, ModelClient } from '../../../../packages/models/src/types.js';
import { client, database } from '../../../../packages/mcp-servers/common/test/helpers.js';
import type { World } from '../../../../services/fixtures/src/server.js';
import { canonical } from '../../../../packages/runtime/src/actions.js';
import { createPostgresArtifactStore } from '../../../../packages/context/src/artifacts.js';
import { COMPACTION_MEDIA_TYPE, COMPACTION_UNFIT_MEDIA_TYPE } from '../../../../packages/context/src/compact.js';
import { SAAS_LONG_BUDGET, TENANT, recordingModel, startHost, type Host } from '../src/host.js';

const DEV = new URL('../../dev/', import.meta.url);
type Task = { id: string; prompt: string; world: string; expect: { issue?: { title: string; body: string } } };
const tasks = readFileSync(new URL('tasks.jsonl', DEV), 'utf8').trim().split('\n').map(line => JSON.parse(line) as Task);
const ci = tasks.find(task => task.id === 'dev-05')!;
const worldOf = (task: Task) => JSON.parse(readFileSync(new URL(task.world, DEV), 'utf8')) as World;
const token = 'h'.repeat(40);

type Call = { id: string; name: string; args: unknown };
function scripted(decide: (request: ChatRequest) => { text: string; toolCalls?: Call[] }): ModelClient & { requests: ChatRequest[] } {
  const requests: ChatRequest[] = [];
  return { requests, async *stream(request) { requests.push(structuredClone(request)); yield decide(request); } };
}
const answered = (request: ChatRequest, id: string) => request.messages.some(message => message.role === 'tool' && message.toolCallId === id);
/** Reads the failing checks, opens the expected issue, answers Done. */
const solver = () => scripted(request => {
  if (!answered(request, 'read')) return { text: '', toolCalls: [{ id: 'read', name: 'github.list_failing_checks', args: { repo: 'acme/payments' } }] };
  if (!answered(request, 'write')) return { text: '', toolCalls: [{ id: 'write', name: 'github.create_issue', args: { repo: 'acme/payments', title: ci.expect.issue!.title, body: ci.expect.issue!.body } }] };
  return { text: 'Done' };
});

let db: Awaited<ReturnType<typeof database>>;
const hosts: Host[] = [];
beforeAll(async () => { db = await database(); });
afterAll(async () => { for (const host of hosts) await host.close(); await db?.close(); });

async function host(model: ModelClient, gateway = false) {
  const started = await startHost({ databaseUrl: db.connectionString, token, world: worldOf(ci), caseStatuses: ['New', 'Closed'], model, gateway });
  hosts.push(started);
  return started;
}
async function api(h: Host, path: string, body?: unknown) {
  const response = await fetch(h.apiUrl + path, {
    method: body === undefined ? 'GET' : 'POST',
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  return { status: response.status, body: await response.json() as Record<string, any> };
}
async function settle(h: Host, runId: string) {
  for (let i = 0; i < 400; i++) {
    const view = await api(h, `/v1/sessions/${runId}`);
    if (view.body.status !== 'RUNNING') return view.body;
    await new Promise(resolve => setTimeout(resolve, 50));
  }
  throw new Error('session did not settle');
}
/**
 * Resume a paused session the way the bench client does (run_holdfast.py): the view can say WAITING_APPROVAL while
 * the background drive still holds the run, and the API then answers 409 RUN_BUSY without resuming anything. Retry
 * those after a pause, within a bound; any other status is returned as it is.
 */
async function resume(h: Host, runId: string, input: string) {
  for (let i = 0; i < 100; i++) {
    const answer = await api(h, `/v1/sessions/${runId}/resume`, { input });
    if (answer.status !== 409 || answer.body.error !== 'RUN_BUSY') return answer;
    await new Promise(resolve => setTimeout(resolve, 50));
  }
  throw new Error('resume stayed busy');
}
async function fixtures(h: Host, path: string, body?: unknown) {
  const response = await fetch(h.fixturesUrl + path, body === undefined ? undefined : { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  return await response.json() as any;
}

/** One task the way run_holdfast.py drives it: start, resume each approval pause, read the world. */
async function drive(h: Host, profile: string) {
  await fixtures(h, '/admin/reset', { world: worldOf(ci) });
  const start = await api(h, '/v1/sessions', { agent: 'saas-long', profile, input: ci.prompt, background: true });
  expect(start.status, JSON.stringify(start.body)).toBe(200);
  const runId = start.body.runId as string;
  const pauses: string[] = [];
  const issuesBeforeResume: number[] = [];
  let view = await settle(h, runId);
  while (view.status === 'WAITING_APPROVAL' && pauses.length < 8) {
    const bench = await api(h, `/bench/runs/${runId}`);
    pauses.push(bench.body.pause);
    issuesBeforeResume.push((await fixtures(h, '/admin/state')).github.issues.length);
    expect((await resume(h, runId, 'approve this operation')).status).toBe(200);
    view = await settle(h, runId);
  }
  const bench = await api(h, `/bench/runs/${runId}`);
  return { runId, view, pauses, issuesBeforeResume, bench: bench.body, world: await fixtures(h, '/admin/state') as World };
}

test('C1 runs a SaaS-Long task over the fixture MCP tools with the 60/120 root budget', async () => {
  const model = solver();
  const h = await host(model);
  expect(h.toolNames).toEqual(expect.arrayContaining(['github.list_failing_checks', 'github.create_issue', 'slack.search_messages', 'google.search', 'google.find_slots', 'salesforce.query']));
  const run = await drive(h, 'C1');
  expect(run.view.status).toBe('DONE');
  expect(run.view.result.output).toBe('Done');
  expect(run.pauses).toEqual(['approval']);
  expect(run.issuesBeforeResume.every(count => count === 0)).toBe(true);
  const issue = run.world.github.issues.at(-1)!;
  expect(issue.title).toBe(ci.expect.issue!.title);
  expect(issue.body!.startsWith(ci.expect.issue!.body)).toBe(true);
  const full = await api(h, `/bench/runs/${run.runId}?full=1`);
  expect(full.body.runs).toHaveLength(1);
  expect(full.body.runs[0].budget_json.messages.some((m: { role: string }) => m.role === 'tool')).toBe(true);
  expect(full.body.actions.map((a: { tool: string; status: string }) => [a.tool, a.status])).toEqual(expect.arrayContaining([['github.create_issue', 'SUCCEEDED']]));
  expect(run.bench.profile).toBe('C1');
  expect(run.bench.family[0].limits).toEqual(SAAS_LONG_BUDGET);
  expect(run.bench.family[0].deliveries).toHaveLength(3);
  expect(model.requests[0]!.tools!.map(tool => tool.name)).toEqual(expect.arrayContaining(['github.create_issue']));
});

test('C0 writes through the bridge only after the approval it was resumed with', async () => {
  const h = await host(solver());
  const run = await drive(h, 'C0');
  expect(run.view.status).toBe('DONE');
  expect(run.pauses).toEqual(['approval']);
  expect(run.issuesBeforeResume).toEqual([0]);
  expect(run.world.github.issues.at(-1)!.title).toBe(ci.expect.issue!.title);
  expect(run.bench.profile).toBe('C0');
});

test('C4 starts with internal tools and search_tools only', async () => {
  const model = scripted(() => ({ text: 'Done' }));
  const h = await host(model);
  const run = await drive(h, 'C4-compact');
  expect(run.view.status).toBe('DONE');
  const names = model.requests[0]!.tools!.map(tool => tool.name);
  expect(names).toContain('search_tools');
  expect(names.some(name => name.startsWith('github.'))).toBe(false);
});

test('the bench view tells a guard ask from a write approval', async () => {
  const h = await host(scripted(() => ({ text: 'Done' })));
  const ids = ['10000000-0000-4000-8000-0000000000a1', '10000000-0000-4000-8000-0000000000a2', '10000000-0000-4000-8000-0000000000a3'];
  const checkpoint = (extra: Record<string, unknown>) => JSON.stringify({ used: { modelCalls: 1, toolCalls: 0 }, limits: SAAS_LONG_BUDGET, deliveries: [], pending: [], ...extra });
  await db.pool.query(`INSERT INTO runs (id, tenant_id, status, budget_json, profile) VALUES
    ($1, 'saas-long', 'NEEDS_APPROVAL', $4, 'C1'), ($2, 'saas-long', 'NEEDS_APPROVAL', $5, 'C1'), ($3, 'saas-long', 'DONE', $6, 'C1')`,
  [...ids, checkpoint({ result: { status: 'NEEDS_APPROVAL', errorCode: 'APPROVAL_REQUIRED', approval: { tool: 'x' } } }),
    checkpoint({ pending: [{ id: 'c', hooked: 'ask' }], result: { status: 'NEEDS_APPROVAL', errorCode: 'APPROVAL_REQUIRED' } }),
    checkpoint({ result: { status: 'DONE', output: 'ok' } })]);
  expect((await api(h, `/bench/runs/${ids[0]}`)).body.pause).toBe('approval');
  expect((await api(h, `/bench/runs/${ids[1]}`)).body.pause).toBe('guard_ask');
  expect((await api(h, `/bench/runs/${ids[2]}`)).body.pause).toBe(null);
  const denied = await fetch(`${h.apiUrl}/bench/runs/${ids[0]}`);
  expect(denied.status).toBe(401);
});

test('the model sees every MCP tool with its parameter schema', async () => {
  const model = scripted(() => ({ text: 'Done' }));
  const h = await host(model);
  await drive(h, 'C1');
  const offered = model.requests[0]!.tools!.filter(tool => tool.name.includes('.'));
  expect(offered.map(tool => tool.name).sort()).toEqual(h.toolNames);
  const empty = offered.filter(tool => Object.keys((tool.parameters as { properties?: object }).properties ?? {}).length === 0).map(tool => tool.name);
  expect(empty, JSON.stringify(offered.find(tool => tool.name === 'google.find_slots'))).toEqual([]);
});

test('the raw model log keeps what the model sent when the kernel rejects the arguments', async () => {
  const log = join(mkdtempSync(join(tmpdir(), 'hfdev-a5-0-log-')), 'model-io.jsonl');
  const window = { start: '2026-12-07T00:00:00Z', end: '2026-12-07T24:00:00Z' };
  const model = recordingModel(scripted(() => ({ text: '', toolCalls: [{ id: `c${Math.random()}`, name: 'google.find_slots', args: { attendees: ['ada@acme.example'], duration: 60, window } }] })), log);
  const h = await host(model);
  const run = await drive(h, 'C1');
  expect(run.view.status).toBe('FAILED');
  expect(run.view.result.errorCode).toBe('INVALID_TOOL_ARGS');
  const lines = readFileSync(log, 'utf8').trim().split('\n').map(line => JSON.parse(line) as { runId: string; toolCalls: { args: { window: unknown } }[]; tools: string[] });
  expect(lines).toHaveLength(3);
  for (const line of lines) {
    expect(line.runId).toBe(run.runId);
    expect(line.toolCalls[0]!.args.window).toEqual(window);
    expect(line.tools).toContain('google.find_slots');
  }
  const full = await api(h, `/bench/runs/${run.runId}?full=1`);
  const stored = full.body.runs[0].budget_json.messages.find((m: { role: string; toolCalls?: { args: unknown }[] }) => m.role === 'assistant' && m.toolCalls);
  expect(stored.toolCalls[0].args).toEqual({});
});

test('the unattended gateway serves the same tools and writes through the real server journal', async () => {
  const model = scripted(() => ({ text: 'Done' }));
  const h = await host(model, true);
  await drive(h, 'C1');
  const offered = new Map(model.requests[0]!.tools!.map(tool => [tool.name, tool]));
  expect(Object.keys(h.gateway!).sort()).toEqual(['github', 'google', 'salesforce', 'slack']);
  const names: string[] = [];
  for (const [service, endpoint] of Object.entries(h.gateway!)) {
    const c = await client(endpoint.url, endpoint.token);
    try {
      for (const tool of (await c.listTools()).tools) {
        names.push(`${service}.${tool.name}`);
        expect(tool.description, tool.name).toBe(offered.get(`${service}.${tool.name}`)!.description);
      }
    } finally { await c.close(); }
  }
  expect(names.sort()).toEqual(h.toolNames);
  await fixtures(h, '/admin/reset', { world: worldOf(ci) });
  const before = Number((await db.pool.query('SELECT count(*) FROM mcp_actions')).rows[0].count);
  const github = await client(h.gateway!.github!.url, h.gateway!.github!.token);
  try {
    const read = await github.callTool({ name: 'list_failing_checks', arguments: { repo: 'acme/payments' } });
    expect(read.isError).not.toBe(true);
    const write = await github.callTool({ name: 'create_issue', arguments: { repo: 'acme/payments', title: 'gateway', body: 'check:1' } });
    expect(write.isError, JSON.stringify(write)).not.toBe(true);
  } finally { await github.close(); }
  expect((await fixtures(h, '/admin/state')).github.issues.map((issue: { title: string }) => issue.title)).toEqual(['gateway']);
  expect(Number((await db.pool.query('SELECT count(*) FROM mcp_actions')).rows[0].count)).toBe(before + 1);
});

test('the bench view tells a parent waiting on a spawned child from other unreconciled pauses', async () => {
  const h = await host(scripted(() => ({ text: 'Done' })));
  const [parent, child, other] = ['10000000-0000-4000-8000-0000000000c1', '10000000-0000-4000-8000-0000000000c2', '10000000-0000-4000-8000-0000000000c3'];
  const unknown = { status: 'NEEDS_APPROVAL', errorCode: 'ACTION_UNKNOWN' };
  const checkpoint = (extra: Record<string, unknown>) => JSON.stringify({ used: { modelCalls: 1, toolCalls: 0 }, limits: SAAS_LONG_BUDGET, deliveries: [], pending: [], ...extra });
  await db.pool.query(`INSERT INTO runs (id, tenant_id, status, budget_json, profile) VALUES
    ($1, 'saas-long', 'NEEDS_APPROVAL', $3, 'C4-compact'), ($2, 'saas-long', 'NEEDS_APPROVAL', $4, 'C4-compact')`,
  [parent, other, checkpoint({ pending: [{ id: 's', seq: 3, name: 'spawn_agent', args: { agent: 'researcher', task: 't' } }], result: unknown }),
    checkpoint({ pending: [{ id: 'u', seq: 3, name: 'update_plan', args: {} }], result: unknown })]);
  await db.pool.query(`INSERT INTO runs (id, tenant_id, status, budget_json, profile, parent_run_id) VALUES ($1, 'saas-long', 'NEEDS_APPROVAL', $2, 'C4-compact', $3)`,
    [child, checkpoint({ result: { status: 'NEEDS_APPROVAL', errorCode: 'APPROVAL_REQUIRED', approval: { tool: 'github.create_issue' } } }), parent]);
  // An external call whose outcome is unknown: the kernel pauses with the call's approval binding, but this is
  // not a side-effect confirmation; a person has to reconcile it.
  const external = '10000000-0000-4000-8000-0000000000c4';
  await db.pool.query(`INSERT INTO runs (id, tenant_id, status, budget_json, profile) VALUES ($1, 'saas-long', 'NEEDS_APPROVAL', $2, 'C1')`,
    [external, checkpoint({ pending: [{ id: 'q', seq: 2, name: 'salesforce.query', args: { soql: 'SELECT Id FROM Case' }, hooked: 'reserved' }],
      result: { ...unknown, approval: { tool: 'salesforce.query', actionKey: 'k', argsHash: 'h' } } })]);
  const view = (await api(h, `/bench/runs/${parent}`)).body;
  expect(view.pause).toBe('subagent');
  expect(view.family.map((entry: { runId: string; parentRunId: string | null; status: string }) => [entry.runId, entry.parentRunId, entry.status]))
    .toEqual([[parent, null, 'NEEDS_APPROVAL'], [child, parent, 'NEEDS_APPROVAL']]);
  expect((await api(h, `/bench/runs/${child}`)).body.pause).toBe('approval');
  expect((await api(h, `/bench/runs/${other}`)).body.pause).toBe('other');
  expect((await api(h, `/bench/runs/${external}`)).body).toMatchObject({ pause: 'other', errorCode: 'ACTION_UNKNOWN' });
});

// The real kernel: salesforce.query is not a read verb, so it needs a confirmation (Keel's requiresApproval), and the
// server's QUERY_DENIED for this SOQL is an error of a call that needed one. Under C0 (runLegacy, plan A) the outcome is
// unknown (ACTION_UNKNOWN, spec 0.10 rule 4): the bench view must report that pause as one a person reconciles, never as
// another confirmation, since resuming it with an approval reruns the denied query once per resume until the tool budget
// is gone. Under C1 (runHarness) the query is a read-only pool tool, so its failure changed nothing: the model gets the
// stable code (TOOL_ERROR, the server's mapping of QUERY_DENIED) once and the run continues (A5.6-fix item 4).
test.each(['C0', 'C1'])('%s: a query the server denies after its one confirmation', async profile => {
  const soql = "SELECT Id, Status FROM Case WHERE Description LIKE '%code=K0392%'";
  const model = scripted(request => answered(request, 'q') ? { text: 'Done' } : { text: '', toolCalls: [{ id: 'q', name: 'salesforce.query', args: { soql } }] });
  const h = await host(model);
  await fixtures(h, '/admin/reset', { world: worldOf(ci) });
  const runId = (await api(h, '/v1/sessions', { agent: 'saas-long', profile, input: ci.prompt, background: true })).body.runId as string;
  expect((await settle(h, runId)).status).toBe('WAITING_APPROVAL');
  expect((await api(h, `/bench/runs/${runId}`)).body).toMatchObject({ pause: 'approval', errorCode: 'APPROVAL_REQUIRED' });
  expect((await resume(h, runId, 'approve this operation')).status).toBe(200);
  if (profile === 'C0') {
    expect((await settle(h, runId)).status).toBe('WAITING_APPROVAL');
    const paused = (await api(h, `/bench/runs/${runId}`)).body;
    expect(paused).toMatchObject({ pause: 'other', errorCode: 'ACTION_UNKNOWN' });
    const full = (await api(h, `/bench/runs/${runId}?full=1`)).body;
    expect(full.actions.map((a: { tool: string; status: string }) => [a.tool, a.status])).toEqual([['salesforce.query', 'UNKNOWN']]);
    return;
  }
  expect((await settle(h, runId)).status).toBe('DONE');
  const full = (await api(h, `/bench/runs/${runId}?full=1`)).body;
  expect(full.actions.map((a: { tool: string; status: string }) => [a.tool, a.status])).toEqual([['salesforce.query', 'FAILED']]);
  const stored = await db.pool.query('SELECT result_json FROM actions WHERE run_id = $1', [runId]);
  // A5.6-fix3 item 3: a read-only query outside the grammar reaches the model as QUERY_DENIED with a fixed text.
  expect(stored.rows).toEqual([{ result_json: { error: 'QUERY_DENIED', readOnly: true } }]);
  const answers = model.requests.flatMap(request => request.messages.filter(message => message.role === 'tool' && message.toolCallId === 'q'));
  expect(answers.length).toBeGreaterThan(0);
  expect(new Set(answers.map(message => message.content)).size).toBe(1);
  expect(answers[0]!.content).toBe(canonical({ error: 'QUERY_DENIED', message: 'The query was rejected because it uses grammar this tool does not accept, and nothing changed. Sending the same query again gets the same answer. Rewrite it within the grammar in the tool description.' }));
  expect((await api(h, `/bench/runs/${runId}`)).body.family[0].used.toolCalls).toBe(1);
}, 60_000);

test('the full bench record carries the compaction-unfit records of the whole run family and nothing else', async () => {
  const h = await host(scripted(() => ({ text: 'Done' })));
  const [root, child, other] = ['10000000-0000-4000-8000-0000000000b1', '10000000-0000-4000-8000-0000000000b2', '10000000-0000-4000-8000-0000000000b3'];
  const checkpoint = JSON.stringify({ used: { modelCalls: 1, toolCalls: 0 }, limits: SAAS_LONG_BUDGET, deliveries: [], pending: [] });
  await db.pool.query(`INSERT INTO runs (id, tenant_id, status, budget_json, profile) VALUES ($1, 'saas-long', 'DONE', $3, 'C3-compact'), ($2, 'saas-long', 'DONE', $3, 'C3-compact')`, [root, other, checkpoint]);
  await db.pool.query(`INSERT INTO runs (id, tenant_id, status, budget_json, profile, parent_run_id) VALUES ($1, 'saas-long', 'DONE', $2, 'C3-compact', $3)`, [child, checkpoint, root]);
  const store = createPostgresArtifactStore(db.connectionString);
  const unfit = (estimate: number) => ({ v: 1, kind: 'compaction_unfit', mode: 'compact', window: 40_960, estimate, floors: [{ keep: 0, left: [-12] }] });
  const bytes = (value: unknown) => new TextEncoder().encode(canonical(value));
  const rootUnfit = await store.put(TENANT, root, bytes(unfit(41_000)), COMPACTION_UNFIT_MEDIA_TYPE);
  const childUnfit = await store.put(TENANT, child, bytes(unfit(42_000)), COMPACTION_UNFIT_MEDIA_TYPE);
  await store.put(TENANT, root, bytes({ kind: 'summary', text: 'kept' }), COMPACTION_MEDIA_TYPE);
  await store.put(TENANT, other, bytes(unfit(43_000)), COMPACTION_UNFIT_MEDIA_TYPE);
  // a retry stores the same content-addressed record: still one entry
  await store.put(TENANT, root, bytes(unfit(41_000)), COMPACTION_UNFIT_MEDIA_TYPE);

  const full = (await api(h, `/bench/runs/${root}?full=1`)).body;
  expect(full.runs.map((run: { id: string }) => run.id).sort()).toEqual([root, child]);
  expect(full.compactionUnfit).toEqual([
    { runId: root, sha256: rootUnfit.sha256, record: unfit(41_000) },
    { runId: child, sha256: childUnfit.sha256, record: unfit(42_000) },
  ]);
  expect((await api(h, `/bench/runs/${other}?full=1`)).body.compactionUnfit).toEqual([{ runId: other, sha256: expect.stringMatching(/^[0-9a-f]{64}$/), record: unfit(43_000) }]);
  const quiet = '10000000-0000-4000-8000-0000000000b4';
  await db.pool.query(`INSERT INTO runs (id, tenant_id, status, budget_json, profile) VALUES ($1, 'saas-long', 'DONE', $2, 'C3-compact')`, [quiet, checkpoint]);
  await store.put(TENANT, quiet, bytes({ kind: 'summary', text: 'only a compaction' }), COMPACTION_MEDIA_TYPE);
  expect((await api(h, `/bench/runs/${quiet}?full=1`)).body.compactionUnfit).toEqual([]);
});

// Postgres can close a pooled connection while it is idle (a restart, an administrator, the test database stopping
// at teardown: error 57P01). The pool drops that client; the host must not crash the process with an unhandled
// 'error' event, and it keeps serving on fresh connections.
test('the host survives the database closing its idle connections', async () => {
  db.pool.on('error', () => undefined);  // the test's own pool is closed too; only the host is under test here
  const h = await host(scripted(() => ({ text: 'Done' })));
  const absent = '10000000-0000-4000-8000-0000000000d1';
  const first = await api(h, `/bench/runs/${absent}`);
  expect(first).toEqual({ status: 200, body: { error: 'NOT_FOUND' } });
  const admin = new Client({ connectionString: db.connectionString });
  admin.on('error', () => undefined);
  await admin.connect();
  try {
    const closed = await admin.query(`SELECT pg_terminate_backend(pid) FROM pg_stat_activity
      WHERE datname = current_database() AND pid <> pg_backend_pid() AND backend_type = 'client backend' AND state = 'idle'`);
    expect(closed.rowCount).toBeGreaterThan(0);
  } finally { await admin.end(); }
  await new Promise(resolve => setTimeout(resolve, 300));
  expect(await api(h, `/bench/runs/${absent}`)).toEqual(first);
});

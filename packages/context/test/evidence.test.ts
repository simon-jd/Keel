import { createServer } from 'node:http';
import { once } from 'node:events';
import { spawn } from 'node:child_process';
import { generateKeyPairSync, randomBytes, randomUUID, createHash } from 'node:crypto';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, beforeEach, expect, test } from 'vitest';
import { z } from 'zod';
import { Pool } from 'pg';
import type { ChatRequest, ModelClient } from '../../models/src/types.js';
import { hash } from '../../runtime/src/actions.js';
import type { Hook, HookEvent } from '../../runtime/src/hooks.js';
import { createHarness, type Harness, type SessionState } from '../../runtime/src/kernel.js';
import { loadProfile, type Profile } from '../../runtime/src/profiles.js';
import { defineTool, type Tool } from '../../runtime/src/tools.js';
import type { Approval, RunResult, Task } from '../../runtime/src/types.js';
import { harnessDatabase } from '../../runtime/test/harnessDb.js';
import { TokenCipher, OAuthService, PostgresTokenStore, google as googleProvider, salesforce as salesforceProvider, slack as slackProvider } from '../../oauth/src/index.js';
import { startServer } from '../../mcp-servers/common/src/server.js';
import { ActionJournal } from '../../mcp-servers/common/src/journal.js';
import { ApprovalAuthority } from '../../mcp-servers/common/src/approval.js';
import { McpClientPool } from '../../mcp-servers/common/src/clientPool.js';
import { authConfig, jwt } from '../../mcp-servers/common/test/helpers.js';
import { githubTools } from '../../mcp-servers/github/src/index.js';
import { googleTools } from '../../mcp-servers/google/src/index.js';
import { salesforceTools } from '../../mcp-servers/salesforce/src/index.js';
import { slackEventUri, slackTools, slackWebhook } from '../../mcp-servers/slack/src/index.js';
import { RunSession } from '../../runtime/src/store.js';
import { startFixtures, type World } from '../../../services/fixtures/src/server.js';
import { createPostgresArtifactStore, type ArtifactStore } from '../src/artifacts.js';
import { parseCarriedSummary } from '../src/exchanges.js';
import {
  EVIDENCE_PRECONDITION, EVIDENCE_STALE_VIEW, EVIDENCE_TTL_MS, STALE_CITE, STALE_LINE,
  bindEvidenceSink, createEvidenceRegistry, evidenceSinkBound, isHoldfastRegistry,
  type HoldfastEvidenceRegistry,
} from '../src/evidence.js';
import { httpDate, ifMatch } from '../../mcp-servers/common/src/evidenceMeta.js';
import { openArmGate, runToolCall, takePrecondition, writeTargetFor, type ArmKey } from '../../runtime/src/evidenceChannel.js';
import { contextExtension } from '../src/tools.js';

const STAMP = '2026-11-25T12:00:00.000Z';
const T = Date.parse(STAMP);
const CASE_ID = '500000000000001AAA';
const OTHER_CASE = '500000000000002AAA';
const CASE_URI = `sfdc://Case/${CASE_ID}`;
const CAL_URI = 'calendar://primary/events/evt1';
const SOQL = `SELECT Status FROM Case WHERE Id = '${CASE_ID}'`;
const SOQL_WITH_ID = `SELECT Id, Status FROM Case WHERE Id = '${CASE_ID}'`;
const HEAD = 'a'.repeat(40);
const prefix = 'https://www.googleapis.com/auth/';
const googleScopes = ['gmail.readonly', 'gmail.compose', 'gmail.metadata', 'calendar', 'calendar.freebusy'].map(name => prefix + name).concat('openid', 'email');
const EVENTS: HookEvent[] = ['SessionStart', 'PreModel', 'PostModel', 'PreTool', 'PostTool', 'PreCompact', 'PostCompact', 'SessionEnd'];
const task: Task = { tenantId: 'tenant-a', input: 'update the case', model: 'local', capabilities: ['salesforce'] };
const golden = JSON.parse(readFileSync(new URL('./fixtures/evidence-golden.json', import.meta.url), 'utf8')) as {
  stamp: string; httpDate: string; etag: string; ifMatch: string; ifMatchQuoted: string; ifMatchWeak: string;
};

function sampleWorld(): World {
  return {
    seed: 20261125,
    injections: [],
    github: {
      appId: '42', webhookSecret: 'fixture-signing',
      installations: [{ id: 123, repositories: ['fixture/repo'] }],
      repos: [{ full_name: 'fixture/repo', default_branch: 'main', updated_at: STAMP }],
      checks: [{ repo: 'fixture/repo', id: 1, name: 'ci', status: 'completed', conclusion: 'failure', head_sha: HEAD }],
      issues: [],
    },
    google: {
      sub: 'original-subject', emailAddress: 'writer@example.test', historyId: '100',
      messages: [{
        id: 'm1', threadId: 'abc123', historyId: '100', snippet: 'fixture hit',
        payload: { headers: [
          { name: 'From', value: 'sender@example.test' },
          { name: 'Subject', value: 'Fixture subject' },
          { name: 'Message-ID', value: '<original@example.test>' },
        ] },
      }],
      drafts: [],
      events: [{
        id: 'evt1', calendarId: 'primary', summary: 'Standup', etag: 'etag-1', updated: STAMP,
        start: { dateTime: '2026-11-26T15:00:00Z' }, end: { dateTime: '2026-11-26T15:30:00Z' },
      }],
    },
    slack: { userId: 'U123', teamId: 'T123', signingSecret: 'fixture-signing', messages: [{ channel: 'C123', user: 'U999', text: 'fixture hit', ts: '1.0' }] },
    salesforce: {
      userId: '005000000000001AAA', organizationId: '00D000000000001AAA', apiVersion: 'v66.0',
      objects: { Case: [{ Id: CASE_ID, Status: 'New', Subject: 'Fixture case', SystemModstamp: STAMP }] },
    },
  };
}

type ProxyLog = { method: string; path: string; headers: Record<string, string>; status: number };
let now = T;
const clock = { now: () => now };
const approvals: Approval[] = [];
const allProv: Hook = { name: 'all-prov', events: EVENTS, async run() { return { kind: 'allow' }; } };
let db: Awaited<ReturnType<typeof harnessDatabase>>;
let pool: Pool;
let fx: Awaited<ReturnType<typeof startFixtures>>;
let proxy: { url: string; log: ProxyLog[]; close(): Promise<void> };
let registry: HoldfastEvidenceRegistry;
let artifacts: ArtifactStore;
let mcpTools: Tool[] = [];
let salesforceServer: Awaited<ReturnType<typeof startServer>>;
let slackServer: Awaited<ReturnType<typeof startServer>>;
let googleServer: Awaited<ReturnType<typeof startServer>>;
let githubServer: Awaited<ReturnType<typeof startServer>>;
let salesforceAuth: ApprovalAuthority;
let issueCount = 0;
let keyDir = '';
const servers: { close(): Promise<void> }[] = [];

async function startProxy(target: string, drop?: (path: string, method: string) => boolean) {
  const log: ProxyLog[] = [];
  const server = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(Buffer.from(chunk));
    const body = Buffer.concat(chunks);
    const headers: Record<string, string> = {};
    for (const [key, value] of Object.entries(req.headers)) if (typeof value === 'string') headers[key] = value;
    const path = req.url ?? '/';
    const method = req.method ?? 'GET';
    if (drop?.(path, method)) {
      log.push({ method, path, headers, status: 0 });
      res.destroy();
      return;
    }
    const forwarded = new Headers();
    for (const [key, value] of Object.entries(headers)) {
      if (key === 'host' || key === 'content-length') continue;
      forwarded.set(key, value);
    }
    const init: RequestInit = { method, headers: forwarded };
    if (body.length > 0 && method !== 'GET' && method !== 'HEAD') init.body = body;
    const response = await fetch(target + path, init);
    const payload = Buffer.from(await response.arrayBuffer());
    log.push({ method, path, headers, status: response.status });
    const out: Record<string, string> = {};
    response.headers.forEach((value, key) => { if (key !== 'transfer-encoding' && key !== 'content-encoding') out[key] = value; });
    res.writeHead(response.status, out);
    res.end(payload);
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('LISTEN_FAILED');
  return {
    url: `http://127.0.0.1:${address.port}`, log,
    async close() { server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve())); },
  };
}

async function admin(path: string, body?: unknown) {
  const response = await fetch(fx.url + path, body === undefined ? undefined : { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  const text = await response.text();
  return { status: response.status, body: text ? JSON.parse(text) as Record<string, unknown> : null };
}
async function world(): Promise<World> {
  const result = await admin('/admin/state');
  expect(result.status).toBe(200);
  return result.body as unknown as World;
}
async function calls(): Promise<Record<string, number>> {
  const result = await admin('/admin/calls');
  expect(result.status).toBe(200);
  return result.body?.['endpoints'] as Record<string, number>;
}
function casePatch(): string { return `PATCH /services/data/v66.0/sobjects/Case/${CASE_ID}`; }
function patchCount(): Promise<number> { return calls().then(rows => rows[casePatch()] ?? 0); }
function eventPatch(): string { return 'PATCH /calendar/v3/calendars/primary/events/evt1'; }

function profile(hooks: string[], context: Profile['context'] = 'compact', budget: Profile['budget'] = { modelCalls: 12, toolCalls: 16 }): Profile {
  return { name: 'evidence', hooks, context, offload: true, subagents: false, skills: false, toolLoading: 'eager', systemPrompt: false, promptLayout: 'stable_prefix', budget };
}
function harnessFor(next: Profile, model: ModelClient, tools: Tool[] = mcpTools, extra: Hook[] = []): Harness {
  return createHarness({
    profile: next, store: db.store, model, tools, approvals: () => approvals,
    extensions: [
      { name: 'guard-stub', hooks: [allProv, ...extra] },
      contextExtension({ store: artifacts, mode: next.context, offload: next.offload, evidence: registry }, model),
    ],
  });
}
function scripted(decide: (request: ChatRequest, runId: string | undefined) => Promise<{ text: string; toolCalls?: { id: string; name: string; args: unknown }[] }> | { text: string; toolCalls?: { id: string; name: string; args: unknown }[] }): ModelClient & { requests: ChatRequest[] } {
  const requests: ChatRequest[] = [];
  return {
    requests,
    async *stream(request, opts) {
      requests.push(structuredClone(request));
      yield await decide(request, opts?.run_id);
    },
  };
}
async function drive(harness: Harness, runId: string, onApproval?: (binding: Approval) => Promise<void>, input = task): Promise<RunResult> {
  let result = await harness.run(runId, input);
  for (let guard = 0; guard < 8 && result.status === 'NEEDS_APPROVAL' && result.errorCode === 'APPROVAL_REQUIRED' && result.approval; guard += 1) {
    await onApproval?.(result.approval);
    approvals.push(result.approval);
    result = await harness.resume(runId);
  }
  return result;
}
function requestText(request: ChatRequest): string { return request.messages.map(message => message.content).join('\n'); }
async function staleReason(runId: string, uri: string): Promise<string | undefined> {
  const rows = await db.events(runId);
  const found = rows.filter(row => row.type === 'evidence_stale' && row.payload.resourceUri === uri);
  return found.at(-1)?.payload.reason as string | undefined;
}
async function hookNames(runId: string): Promise<string[]> {
  const rows = await db.hookRows(runId);
  return rows.map(row => String(row.payload.hook));
}
function insertRun(runId: string): Promise<unknown> {
  return db.client.query('INSERT INTO runs (id, tenant_id, status, budget_json) VALUES ($1, $2, $3, $4::jsonb)', [runId, 'tenant-a', 'RUNNING', '{}']);
}

beforeAll(async () => {
  db = await harnessDatabase('a24-evidence');
  fx = await startFixtures({ world: sampleWorld() });
  proxy = await startProxy(fx.url);
  keyDir = await mkdtemp('/tmp/holdfast-a24-');
  await writeFile(`${keyDir}/key`, randomBytes(32), { mode: 0o600 });
  const cipher = await TokenCipher.fromKeyFile(`${keyDir}/key`);
  pool = new Pool({ connectionString: db.url, connectionTimeoutMillis: 3000 });
  const origin = fx.url;
  const oauth = new OAuthService(new PostgresTokenStore(pool, cipher, { timeoutMs: 1000 }), [
    slackProvider({ clientId: 'fixture-slack', redirectUri: 'http://127.0.0.1/callback', timeoutMs: 3000, endpoints: { authorize: origin + '/oauth/slack/authorize', token: origin + '/oauth/slack/token', revoke: origin + '/oauth/slack/revoke' } }),
    googleProvider({ clientId: 'fixture-google', clientType: 'desktop', redirectUri: 'http://127.0.0.1/callback', timeoutMs: 3000, endpoints: { authorize: origin + '/oauth/google/authorize', token: origin + '/oauth/google/token', revoke: origin + '/oauth/google/revoke' } }),
    salesforceProvider({ clientId: 'fixture-sf', redirectUri: 'http://127.0.0.1/callback', loginOrigin: 'https://test.salesforce.com', timeoutMs: 3000, endpoints: { authorize: origin + '/oauth/salesforce/authorize', token: origin + '/oauth/salesforce/token', revoke: origin + '/oauth/salesforce/revoke' } }),
  ]);
  await oauth.callback('fixture-code', (await oauth.start('slack', 'tenant-a', ['chat:write', 'search:read'])).state);
  await oauth.callback('fixture-code', (await oauth.start('google', 'tenant-a', googleScopes)).state);
  await oauth.callback('fixture-code', (await oauth.start('salesforce', 'tenant-a', ['api', 'id'])).state);
  const journal = () => new ActionJournal(pool, cipher);
  const approvalKey = randomBytes(32);
  const appKeys = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const base = proxy.url;
  githubServer = await startServer({ name: 'github', port: 0, auth: authConfig, approvalKey, journal: journal(), tools: githubTools({ appId: '42', privateKey: appKeys.privateKey, tenants: { 'tenant-a': { installationId: 123, repositories: ['fixture/repo'] } }, apiBase: base, timeoutMs: 3000 }) });
  slackServer = await startServer({ name: 'slack', port: 0, auth: authConfig, approvalKey, journal: journal(), tools: slackTools(oauth, { apiBase: base, timeoutMs: 3000 }), ...slackWebhook('fixture-signing', async uri => { await registry.markStaleUri(uri, 'webhook'); }) });
  googleServer = await startServer({ name: 'google', port: 0, auth: authConfig, approvalKey, journal: journal(), tools: googleTools(oauth, { gmailBase: base + '/gmail/v1', calendarBase: base + '/calendar/v3', identityUrl: base + '/google/userinfo', timeoutMs: 3000 }) });
  salesforceServer = await startServer({ name: 'salesforce', port: 0, auth: authConfig, approvalKey, journal: journal(), tools: salesforceTools(oauth, { tenants: { 'tenant-a': { instanceUrl: base, objects: ['Case'], caseStatuses: ['New', 'Closed', 'Working'] } }, apiVersion: 'v66.0', timeoutMs: 3000 }) });
  servers.push(githubServer, slackServer, googleServer, salesforceServer);
  salesforceAuth = new ApprovalAuthority(approvalKey, salesforceServer.url);
  const original = salesforceAuth.issue.bind(salesforceAuth);
  salesforceAuth.issue = async (...args) => { issueCount += 1; return original(...args); };
  registry = createEvidenceRegistry(pool, clock);
  artifacts = createPostgresArtifactStore(db.url);
  const clientPool = new McpClientPool();
  const bearer = (url: string) => async () => jwt(url);
  const slot = (name: string, url: string, authority: ApprovalAuthority) => clientPool.connect({
    name, transport: { kind: 'http', url, bearer: bearer(url) },
    approval: { tenantId: 'tenant-a', authority, approvals: () => approvals },
  });
  await slot('github', githubServer.url, new ApprovalAuthority(approvalKey, githubServer.url));
  await slot('slack', slackServer.url, new ApprovalAuthority(approvalKey, slackServer.url));
  await slot('google', googleServer.url, new ApprovalAuthority(approvalKey, googleServer.url));
  await slot('salesforce', salesforceServer.url, salesforceAuth);
  mcpTools = await clientPool.tools();
}, 300_000);

afterAll(async () => {
  for (const server of servers) await server.close().catch(() => undefined);
  await proxy?.close().catch(() => undefined);
  await fx?.close().catch(() => undefined);
  await pool?.end().catch(() => undefined);
  await db?.client.end().catch(() => undefined);
  await db?.container.stop().catch(() => undefined);
  if (keyDir) await rm(keyDir, { recursive: true, force: true }).catch(() => undefined);
});

beforeEach(async () => {
  now = T;
  approvals.splice(0, approvals.length);
  proxy.log.splice(0, proxy.log.length);
  issueCount = 0;
  expect((await admin('/admin/reset', { world: sampleWorld() })).status).toBe(200);
  await pool.query('DELETE FROM mcp_actions');
});

function updateArgs(status = 'Closed', caseId = CASE_ID) { return { case_id: caseId, status }; }

test('own write marks evidence stale and the context shows the re-read stub', async () => {
  const model = scripted(request => {
    const text = requestText(request);
    if (text.includes('PRECONDITION_FAILED')) return { text: 'done' };
    const calls = request.messages.flatMap(message => message.toolCalls ?? []);
    if (!calls.some(call => call.name === 'salesforce.query')) return { text: 'read', toolCalls: [{ id: 'q1', name: 'salesforce.query', args: { soql: SOQL } }] };
    if (!calls.some(call => call.id === 'u1')) return { text: 'write', toolCalls: [{ id: 'u1', name: 'salesforce.update_case_status', args: updateArgs() }] };
    return { text: 'again', toolCalls: [{ id: 'u2', name: 'salesforce.update_case_status', args: updateArgs() }] };
  });
  const runId = randomUUID();
  const result = await drive(harnessFor(profile(['all-prov', EVIDENCE_STALE_VIEW, EVIDENCE_PRECONDITION]), model), runId);
  expect(result.status).toBe('DONE');
  expect(await patchCount()).toBe(1);
  const rows = await registry.rows(runId);
  const queryRow = rows.find(row => row.resourceUri === CASE_URI && row.toolCallId === 'q1');
  expect(queryRow?.stale).toBe(true);
  expect(await staleReason(runId, CASE_URI)).toBe('own_write');
  expect(rows.some(row => row.resourceUri === CASE_URI && !row.stale)).toBe(false);
  const header = proxy.log.find(entry => entry.method === 'PATCH' && entry.path.includes(CASE_ID))?.headers['if-unmodified-since'];
  expect(header).toBe(httpDate(queryRow!.version));
  expect(header).toBe(golden.httpDate);
  const stub = STALE_LINE(CASE_URI, queryRow!.capturedSeq);
  const raw = model.requests.filter(request => request.messages.some(message => message.role === 'tool' && message.content.includes('"Status"')));
  expect(raw.length).toBeGreaterThan(0);
  const shown = model.requests.filter(request => requestText(request).includes(stub));
  expect(shown.length).toBeGreaterThan(0);
  expect(requestText(shown[0]!)).not.toContain('"Status"');
  expect(model.requests.some(request => requestText(request).includes('PRECONDITION_FAILED'))).toBe(true);
});

test('a verified Slack webhook marks the message stale', async () => {
  let posted = false;
  const model = scripted(async request => {
    const text = requestText(request);
    if (text.includes('slack://C123/1.0')) return { text: 'done' };
    const calls = request.messages.flatMap(message => message.toolCalls ?? []);
    if (!calls.some(call => call.name === 'slack.search_messages')) return { text: 'search', toolCalls: [{ id: 's1', name: 'slack.search_messages', args: { query: 'fixture' } }] };
    if (!posted) {
      const bad = await admin('/admin/webhook', { provider: 'slack', event: { type: 'event_callback', event: { type: 'message', channel: 'C123', ts: '1.0' } } });
      const flipped = Buffer.from(String(bad.body?.['body'])).fill(1, 0, 1);
      const headers = bad.body?.['headers'] as Record<string, string>;
      const denied = await fetch(slackServer.origin + '/webhook', { method: 'POST', headers, body: flipped });
      expect(denied.status).toBe(401);
      const stale = Math.floor(Date.now() / 1000) - 301;
      const signed = createHash('sha256');
      void signed;
      const body = String(bad.body?.['body']);
      const { createHmac } = await import('node:crypto');
      const signature = `v0=${createHmac('sha256', 'fixture-signing').update(`v0:${stale}:${body}`).digest('hex')}`;
      const old = await fetch(slackServer.origin + '/webhook', { method: 'POST', headers: { 'x-slack-request-timestamp': String(stale), 'x-slack-signature': signature }, body });
      expect(old.status).toBe(401);
      const runId = request.messages.length ? undefined : undefined;
      void runId;
      posted = true;
      return { text: 'hold', toolCalls: [{ id: 's2', name: 'slack.search_messages', args: { query: 'fixture' } }] };
    }
    return { text: 'done' };
  });
  const runId = randomUUID();
  const harness = harnessFor(profile(['all-prov', EVIDENCE_STALE_VIEW, EVIDENCE_PRECONDITION]), model);
  let result = await harness.run(runId, task);
  for (let guard = 0; result.status === 'NEEDS_APPROVAL' && result.approval && guard < 4; guard += 1) {
    approvals.push(result.approval);
    result = await harness.resume(runId);
  }
  const before = await registry.rows(runId);
  expect(before.some(row => row.resourceUri === 'slack://C123/1.0' && !row.stale)).toBe(true);
  expect(await staleReason(runId, 'slack://C123/1.0')).toBeUndefined();
  const signed = await admin('/admin/webhook', { provider: 'slack', event: { type: 'event_callback', event: { type: 'message', channel: 'C123', ts: '1.0' } } });
  const headers = signed.body?.['headers'] as Record<string, string>;
  const accepted = await fetch(slackServer.origin + '/webhook', { method: 'POST', headers, body: String(signed.body?.['body']) });
  expect(accepted.status).toBe(200);
  expect(await staleReason(runId, 'slack://C123/1.0')).toBe('webhook');
  const events = (await db.events(runId)).filter(row => row.type === 'evidence_stale' && row.payload.resourceUri === 'slack://C123/1.0');
  const duplicate = await fetch(slackServer.origin + '/webhook', { method: 'POST', headers, body: String(signed.body?.['body']) });
  expect(duplicate.status).toBe(200);
  const after = (await db.events(runId)).filter(row => row.type === 'evidence_stale' && row.payload.resourceUri === 'slack://C123/1.0');
  expect(after).toHaveLength(events.length);
  const state = { checkpoint: (await db.checkpointOf(runId)) as SessionState['checkpoint'], plan: [], progress: '', activeTools: [], provenanceIndex: { freeText: [], freeIds: [], structured: [], structuredIds: [] } };
  (state.checkpoint as { artifactIds?: { tenantId: string; runId: string } }).artifactIds = { tenantId: 'tenant-a', runId };
  const viewed = await registry.applyToContext(state);
  expect(viewed.checkpoint.messages.some(message => message.content.includes(STALE_LINE('slack://C123/1.0', before[0]!.capturedSeq)))).toBe(true);
});

test('a Slack edit or delete webhook marks the searched message stale', async () => {
  const cases = [
    { outer: '1358878755.000001', event: { type: 'event_callback', event: { type: 'message', subtype: 'message_changed', channel: 'C123', ts: '1358878755.000001', message: { type: 'message', ts: '1.0', text: 'edited' } } } },
    { outer: '1358878756.000002', event: { type: 'event_callback', event: { type: 'message', subtype: 'message_deleted', channel: 'C123', ts: '1358878756.000002', deleted_ts: '1.0' } } },
  ];
  for (const item of cases) {
    expect(slackEventUri(item.event)).toBe('slack://C123/1.0');
    expect(slackEventUri(item.event)).not.toBe(`slack://C123/${item.outer}`);
    expect((await admin('/admin/reset', { world: sampleWorld() })).status).toBe(200);
    approvals.splice(0, approvals.length);
    const model = scripted(request => {
      const calls = request.messages.flatMap(message => message.toolCalls ?? []);
      if (!calls.some(call => call.name === 'slack.search_messages')) return { text: 'search', toolCalls: [{ id: 's1', name: 'slack.search_messages', args: { query: 'fixture' } }] };
      return { text: 'done' };
    });
    const runId = randomUUID();
    expect((await drive(harnessFor(profile(['all-prov', EVIDENCE_STALE_VIEW, EVIDENCE_PRECONDITION]), model), runId)).status).toBe('DONE');
    expect((await registry.rows(runId)).some(row => row.resourceUri === 'slack://C123/1.0' && !row.stale)).toBe(true);
    const signed = await admin('/admin/webhook', { provider: 'slack', event: item.event });
    const headers = signed.body?.['headers'] as Record<string, string>;
    const body = String(signed.body?.['body']);
    const accepted = await fetch(slackServer.origin + '/webhook', { method: 'POST', headers, body });
    expect(accepted.status).toBe(200);
    expect(await staleReason(runId, 'slack://C123/1.0')).toBe('webhook');
    expect(await staleReason(runId, `slack://C123/${item.outer}`)).toBeUndefined();
    const events = (await db.events(runId)).filter(row => row.type === 'evidence_stale' && row.payload.resourceUri === 'slack://C123/1.0');
    expect(events.length).toBeGreaterThan(0);
    const duplicate = await fetch(slackServer.origin + '/webhook', { method: 'POST', headers, body });
    expect(duplicate.status).toBe(200);
    const after = (await db.events(runId)).filter(row => row.type === 'evidence_stale' && row.payload.resourceUri === 'slack://C123/1.0');
    expect(after).toHaveLength(events.length);
  }
});

test('a 10-minute TTL marks stale (fake clock)', async () => {
  const model = scripted(request => {
    const calls = request.messages.flatMap(message => message.toolCalls ?? []);
    if (!calls.some(call => call.name === 'salesforce.query')) return { text: 'read', toolCalls: [{ id: 'q1', name: 'salesforce.query', args: { soql: SOQL } }] };
    return { text: 'done' };
  });
  const runId = randomUUID();
  expect((await drive(harnessFor(profile(['all-prov', EVIDENCE_STALE_VIEW, EVIDENCE_PRECONDITION]), model), runId)).status).toBe('DONE');
  const row = (await registry.rows(runId)).find(item => item.resourceUri === CASE_URI);
  expect(row?.stale).toBe(false);
  const state = (): SessionState => {
    const checkpoint = structuredClone((db as { last?: unknown }).last) as SessionState['checkpoint'];
    return { checkpoint, plan: [], progress: '', activeTools: [], provenanceIndex: { freeText: [], freeIds: [], structured: [], structuredIds: [] } };
  };
  const checkpoint = await db.checkpointOf(runId) as SessionState['checkpoint'];
  const base = (): SessionState => ({ checkpoint: structuredClone(checkpoint), plan: [], progress: '', activeTools: [], provenanceIndex: { freeText: [], freeIds: [], structured: [], structuredIds: [] } });
  const fresh = base();
  (fresh.checkpoint as { artifactIds?: { tenantId: string; runId: string } }).artifactIds = { tenantId: 'tenant-a', runId };
  now = T + EVIDENCE_TTL_MS;
  const kept = await registry.applyToContext(fresh);
  expect(kept.checkpoint.messages.some(message => message.content.includes('"Status"'))).toBe(true);
  expect((await registry.rows(runId)).find(item => item.evidenceId === row!.evidenceId)?.stale).toBe(false);
  const expired = base();
  (expired.checkpoint as { artifactIds?: { tenantId: string; runId: string } }).artifactIds = { tenantId: 'tenant-a', runId };
  now = T + EVIDENCE_TTL_MS + 1;
  const marked = await registry.applyToContext(expired);
  expect(marked.checkpoint.messages.some(message => message.content.includes(STALE_LINE(CASE_URI, row!.capturedSeq)))).toBe(true);
  expect(await staleReason(runId, CASE_URI)).toBe('ttl');
  const source = readFileSync(new URL('../src/evidence.ts', import.meta.url), 'utf8');
  const stripped = source.replace(/function readDefaultClock\(\): number \{\n  return Date\.now\(\);\n\}/, '');
  expect(stripped.includes('Date.now')).toBe(false);
  expect(stripped.includes('now()')).toBe(false);
  void state;
});

test('a summary claim citing stale evidence is rendered with a stale marker', async () => {
  const loaded = await loadProfile('C2');
  const { sha256: _sha, ...fields } = loaded;
  void _sha;
  const next = { ...fields, budget: { modelCalls: 40, toolCalls: 40 } };
  const pad = 'p'.repeat(20_000);
  let run = '';
  const model = scripted(async (request, runId) => {
    if ((request.tools ?? []).length === 0) {
      const dropped = request.messages.map(message => message.content).join('\n');
      const match = /\[#([0-9a-f]{64})\] tool\n<untrusted source="tool:[^"]*">[^<]*"Status"/.exec(dropped);
      expect(match?.[1]).toBeTruthy();
      await registry.markStale(runId ?? run, CASE_URI, 'own_write');
      return { text: JSON.stringify({ decisions: [{ text: 'The case status was read.', cites: [match![1]] }], unresolvedItems: [] }) };
    }
    const text = requestText(request);
    if (text.includes('[stale: cites ')) return { text: 'done' };
    const calls = request.messages.flatMap(message => message.toolCalls ?? []);
    if (!calls.some(call => call.name === 'salesforce.query')) return { text: 'read', toolCalls: [{ id: 'q1', name: 'salesforce.query', args: { soql: SOQL } }] };
    const n = calls.filter(call => call.name === 'lookup').length;
    return { text: pad, toolCalls: [{ id: `p${n}`, name: 'lookup', args: {} }] };
  });
  const lookup = defineTool({ name: 'lookup', description: 'Pad', schema: z.object({}).strict(), sideEffect: false, async run() { return { text: pad }; } });
  const runId = randomUUID();
  run = runId;
  const result = await drive(harnessFor(next, model, [...mcpTools, lookup]), runId);
  expect(result.status).toBe('DONE');
  const row = (await registry.rows(runId)).find(item => item.toolCallId === 'q1');
  expect(row).toBeTruthy();
  const marker = STALE_CITE(row!.evidenceId);
  expect(model.requests.filter(request => requestText(request).includes(marker)).length).toBeGreaterThan(0);
  expect(model.requests.filter(request => requestText(request).includes(marker)).every(request => requestText(request).split(marker).length - 1 === 1)).toBe(true);
  const stored = await db.checkpointOf(runId) as { messages: { content: string }[] };
  const summary = stored.messages.find(message => message.content.includes('<holdfast-summary'));
  expect(summary?.content.includes(marker)).toBe(true);
  expect(summary!.content.split(marker).length - 1).toBe(1);
  const parsed = parseCarriedSummary(summary!.content) as { evidenceIds?: string[]; decisions?: { cites?: string[] }[] };
  expect(parsed.evidenceIds).toContain(row!.evidenceId);
  expect(parsed.decisions?.some(item => item.cites?.includes(row!.evidenceId))).toBe(true);
});

test('a compaction after the saved stale stub still cites the captured evidence', async () => {
  const loaded = await loadProfile('C2');
  const { sha256: _sha, ...fields } = loaded;
  void _sha;
  const next = { ...fields, budget: { modelCalls: 40, toolCalls: 40 } };
  const pad = 'p'.repeat(20_000);
  let sawStub = false;
  const model = scripted(async request => {
    const text = requestText(request);
    if ((request.tools ?? []).length === 0) {
      expect(sawStub).toBe(true);
      const dropped = request.messages.map(message => message.content).join('\n');
      const match = /\[#([0-9a-f]{64})\] tool\n<untrusted source="tool:[^"]*">[^<]*\[stale: sfdc:/.exec(dropped);
      expect(match?.[1]).toBeTruthy();
      return { text: JSON.stringify({ decisions: [{ text: 'The case status was read.', cites: [match![1]] }], unresolvedItems: [] }) };
    }
    if (text.includes('[stale: cites ')) return { text: 'done' };
    const calls = request.messages.flatMap(message => message.toolCalls ?? []);
    if (!calls.some(call => call.name === 'salesforce.query')) return { text: 'read', toolCalls: [{ id: 'q1', name: 'salesforce.query', args: { soql: SOQL } }] };
    if (!calls.some(call => call.name === 'salesforce.update_case_status')) return { text: 'write', toolCalls: [{ id: 'u1', name: 'salesforce.update_case_status', args: updateArgs() }] };
    if (text.includes('[stale: sfdc:')) sawStub = true;
    const n = calls.filter(call => call.name === 'lookup').length;
    return { text: pad, toolCalls: [{ id: `p${n}`, name: 'lookup', args: {} }] };
  });
  const lookup = defineTool({ name: 'lookup', description: 'Pad', schema: z.object({}).strict(), sideEffect: false, async run() { return { text: pad }; } });
  const runId = randomUUID();
  const result = await drive(harnessFor(next, model, [...mcpTools, lookup]), runId);
  expect(result.status).toBe('DONE');
  expect(sawStub).toBe(true);
  const row = (await registry.rows(runId)).find(item => item.toolCallId === 'q1');
  expect(row?.stale).toBe(true);
  const stored = await db.checkpointOf(runId) as { messages: { content: string }[] };
  const summary = stored.messages.find(message => message.content.includes('<holdfast-summary'));
  const parsed = parseCarriedSummary(summary!.content) as { evidenceIds?: string[]; decisions?: { cites?: string[] }[] };
  expect(parsed.evidenceIds).toContain(row!.evidenceId);
  expect(parsed.decisions?.some(item => item.cites?.includes(row!.evidenceId))).toBe(true);
});

test('a Salesforce update carries If-Unmodified-Since from the evidence version; a concurrent change returns PRECONDITION_FAILED, writes nothing, and marks the evidence stale', async () => {
  const model = scripted(request => {
    const text = requestText(request);
    if (text.includes('PRECONDITION_FAILED')) return { text: 'done' };
    const calls = request.messages.flatMap(message => message.toolCalls ?? []);
    if (!calls.some(call => call.name === 'salesforce.query')) return { text: 'read', toolCalls: [{ id: 'q1', name: 'salesforce.query', args: { soql: SOQL } }] };
    return { text: 'write', toolCalls: [{ id: 'u1', name: 'salesforce.update_case_status', args: updateArgs() }] };
  });
  const runId = randomUUID();
  const result = await drive(harnessFor(profile(['all-prov', EVIDENCE_STALE_VIEW, EVIDENCE_PRECONDITION]), model), runId, async binding => {
    if (binding.tool !== 'salesforce.update_case_status') return;
    expect((await admin('/admin/race', { resource: CASE_URI, mutation: { Status: 'Working' } })).status).toBe(200);
  });
  expect(result.status).toBe('DONE');
  expect(await patchCount()).toBe(1);
  const stored = await db.checkpointOf(runId) as { messages: { role: string; content: string }[] };
  expect(stored.messages.some(message => message.role === 'tool' && message.content === '{"error":"PRECONDITION_FAILED"}')).toBe(true);
  const actions = await db.actionRows(runId);
  expect(actions.some(row => row.tool === 'salesforce.update_case_status' && row.status === 'FAILED' && (row.result_json as { code?: string }).code === 'PRECONDITION_FAILED')).toBe(true);
  expect((await world()).salesforce.objects['Case']?.find(row => row.Id === CASE_ID)?.Status).toBe('Working');
  expect(await staleReason(runId, CASE_URI)).toBe('precondition_failed');
  const key: ArmKey = { runId: randomUUID(), seq: 3, toolCallId: 'old' };
  openArmGate(key).arm({ resourceUri: CASE_URI, version: '2026-11-25T11:59:59.000Z' });
  const tool = mcpTools.find(item => item.name === 'salesforce.update_case_status');
  expect(tool).toBeTruthy();
  const args = updateArgs();
  const ctx = { tenantId: 'tenant-a', runId: key.runId, tool: tool!.name, actionKey: 'c'.repeat(64), argsHash: hash(args), signal: AbortSignal.timeout(10_000) };
  approvals.push({ tenantId: ctx.tenantId, runId: ctx.runId, tool: ctx.tool, actionKey: ctx.actionKey, argsHash: ctx.argsHash });
  await expect(runToolCall({ ...key, tool: tool!.name, enabledHooks: [EVIDENCE_PRECONDITION] }, () => tool!.run(args, ctx))).rejects.toThrow('PRECONDITION_FAILED');
  expect((await world()).salesforce.objects['Case']?.find(row => row.Id === CASE_ID)?.Status).toBe('Working');
});

test('a thrown precondition commit leaves the pending call and does not fail the action', async () => {
  const original = RunSession.prototype.commitPreconditionFailure;
  RunSession.prototype.commitPreconditionFailure = async () => { throw new Error('STORE_ERROR'); };
  try {
    const model = scripted(request => {
      const calls = request.messages.flatMap(message => message.toolCalls ?? []);
      if (!calls.some(call => call.name === 'salesforce.query')) return { text: 'read', toolCalls: [{ id: 'q1', name: 'salesforce.query', args: { soql: SOQL } }] };
      return { text: 'write', toolCalls: [{ id: 'u1', name: 'salesforce.update_case_status', args: updateArgs() }] };
    });
    const runId = randomUUID();
    const result = await drive(harnessFor(profile(['all-prov', EVIDENCE_PRECONDITION]), model), runId, async binding => {
      if (binding.tool !== 'salesforce.update_case_status') return;
      expect((await admin('/admin/race', { resource: CASE_URI, mutation: { Status: 'Working' } })).status).toBe(200);
    });
    expect(result.status).toBe('NEEDS_APPROVAL');
    expect(result.errorCode).toBe('ACTION_UNKNOWN');
    const stored = await db.checkpointOf(runId) as { messages: { content: string }[]; pending: { name: string }[] };
    expect(stored.messages.some(message => message.content.includes('PRECONDITION_FAILED'))).toBe(false);
    expect(stored.pending.some(call => call.name === 'salesforce.update_case_status')).toBe(true);
    const actions = await db.actionRows(runId);
    expect(actions.find(row => row.tool === 'salesforce.update_case_status')?.status).toBe('PENDING');
  } finally {
    RunSession.prototype.commitPreconditionFailure = original;
  }
});

test('a Calendar update carries If-Match from the event etag', async () => {
  expect(ifMatch(golden.etag)).toBe(golden.ifMatch);
  expect(ifMatch(golden.ifMatchQuoted)).toBe(golden.ifMatchQuoted);
  expect(ifMatch(golden.ifMatchWeak)).toBe(golden.ifMatchWeak);
  const model = scripted(request => {
    const text = requestText(request);
    if (text.includes('PRECONDITION_FAILED') || request.messages.flatMap(message => message.toolCalls ?? []).some(call => call.name === 'google.update_event')) return { text: 'done' };
    const calls = request.messages.flatMap(message => message.toolCalls ?? []);
    if (!calls.some(call => call.name === 'google.get_event')) return { text: 'read', toolCalls: [{ id: 'e1', name: 'google.get_event', args: { calendarId: 'primary', eventId: 'evt1' } }] };
    return { text: 'write', toolCalls: [{ id: 'e2', name: 'google.update_event', args: { calendarId: 'primary', eventId: 'evt1', summary: 'Moved' } }] };
  });
  const hooks = ['all-prov', EVIDENCE_STALE_VIEW, EVIDENCE_PRECONDITION];
  const runId = randomUUID();
  expect((await drive(harnessFor(profile(hooks), model), runId)).status).toBe('DONE');
  const header = proxy.log.find(entry => entry.method === 'PATCH' && entry.path.includes('/events/evt1'))?.headers['if-match'];
  expect(header).toBe('"etag-1"');
  const rows = await registry.rows(runId);
  expect(rows.some(row => row.resourceUri === CAL_URI && row.stale && row.toolCallId === 'e1')).toBe(true);
  expect(rows.some(row => row.resourceUri === CAL_URI && !row.stale && row.version !== 'etag-1')).toBe(true);
  expect((await world()).google.events[0]?.summary).toBe('Moved');
  expect((await admin('/admin/reset', { world: sampleWorld() })).status).toBe(200);
  proxy.log.splice(0, proxy.log.length);
  approvals.splice(0, approvals.length);
  const raced = randomUUID();
  const again = scripted(request => {
    const text = requestText(request);
    if (text.includes('PRECONDITION_FAILED')) return { text: 'done' };
    const calls = request.messages.flatMap(message => message.toolCalls ?? []);
    if (!calls.some(call => call.name === 'google.get_event')) return { text: 'read', toolCalls: [{ id: 'e1', name: 'google.get_event', args: { calendarId: 'primary', eventId: 'evt1' } }] };
    return { text: 'write', toolCalls: [{ id: 'e2', name: 'google.update_event', args: { calendarId: 'primary', eventId: 'evt1', summary: 'Moved' } }] };
  });
  const racedResult = await drive(harnessFor(profile(hooks), again), raced, async binding => {
    if (binding.tool !== 'google.update_event') return;
    expect((await admin('/admin/race', { resource: CAL_URI, mutation: { summary: 'Raced' } })).status).toBe(200);
  });
  expect(racedResult.status).toBe('DONE');
  expect((await calls())[eventPatch()] ?? 0).toBe(1);
  expect((await world()).google.events[0]?.summary).toBe('Raced');
  expect(await staleReason(raced, CAL_URI)).toBe('precondition_failed');
});

test('profiles switch the stale view and the precondition independently', async () => {
  const cases = [
    { hooks: ['all-prov'], header: false, code: 204, reason: 'own_write', stub: false, status: 'Closed' },
    { hooks: ['all-prov', EVIDENCE_STALE_VIEW], header: false, code: 204, reason: 'own_write', stub: true, status: 'Closed' },
    { hooks: ['all-prov', EVIDENCE_PRECONDITION], header: true, code: 412, reason: 'precondition_failed', stub: false, status: 'Working' },
    { hooks: ['all-prov', EVIDENCE_STALE_VIEW, EVIDENCE_PRECONDITION], header: true, code: 412, reason: 'precondition_failed', stub: true, status: 'Working' },
  ];
  for (const item of cases) {
    expect((await admin('/admin/reset', { world: sampleWorld() })).status).toBe(200);
    approvals.splice(0, approvals.length);
    proxy.log.splice(0, proxy.log.length);
    const model = scripted(request => {
      const text = requestText(request);
      if (text.includes('PRECONDITION_FAILED') || request.messages.some(message => message.role === 'tool' && message.toolCallId === 'u1')) return { text: 'done' };
      const calls = request.messages.flatMap(message => message.toolCalls ?? []);
      if (!calls.some(call => call.name === 'salesforce.query')) return { text: 'read', toolCalls: [{ id: 'q1', name: 'salesforce.query', args: { soql: SOQL } }] };
      return { text: 'write', toolCalls: [{ id: 'u1', name: 'salesforce.update_case_status', args: updateArgs() }] };
    });
    const runId = randomUUID();
    const result = await drive(harnessFor(profile(item.hooks), model), runId, async binding => {
      if (binding.tool !== 'salesforce.update_case_status') return;
      expect((await admin('/admin/race', { resource: CASE_URI, mutation: { Status: 'Working' } })).status).toBe(200);
    });
    expect(result.status).toBe('DONE');
    expect(result.errorCode).not.toBe('INVALID_INPUT');
    const names = await hookNames(runId);
    expect(names.every(name => item.hooks.includes(name))).toBe(true);
    expect(new Set(names)).toEqual(new Set(item.hooks));
    expect(await staleReason(runId, CASE_URI)).toBe(item.reason);
    const header = proxy.log.find(entry => entry.method === 'PATCH' && entry.path.includes(CASE_ID));
    expect(header?.status).toBe(item.code);
    expect(Boolean(header?.headers['if-unmodified-since'])).toBe(item.header);
    expect((await world()).salesforce.objects['Case']?.find(row => row.Id === CASE_ID)?.Status).toBe(item.status);
    const row = (await registry.rows(runId)).find(entry => entry.toolCallId === 'q1');
    const stub = STALE_LINE(CASE_URI, row!.capturedSeq);
    const last = model.requests.at(-1)!;
    expect(requestText(last).includes(stub)).toBe(item.stub);
    expect(requestText(last).includes('"Status"')).toBe(!item.stub);
  }
});

test('arms, scope and refusal', async () => {
  const model = scripted(request => {
    if (requestText(request).includes('PRECONDITION_FAILED')) return { text: 'done' };
    return { text: 'write', toolCalls: [{ id: 'u1', name: 'salesforce.update_case_status', args: updateArgs() }] };
  });
  const runId = randomUUID();
  const before = issueCount;
  const result = await drive(harnessFor(profile(['all-prov', EVIDENCE_PRECONDITION]), model), runId);
  expect(result.status).toBe('DONE');
  expect(await patchCount()).toBe(0);
  expect(issueCount).toBe(before);
  const key = { runId, seq: 1, toolCallId: 'u1' };
  expect(takePrecondition(key)).toBeUndefined();

  const read = scripted(request => {
    const calls = request.messages.flatMap(message => message.toolCalls ?? []);
    if (!calls.some(call => call.name === 'salesforce.query')) return { text: 'read', toolCalls: [{ id: 'q1', name: 'salesforce.query', args: { soql: SOQL } }] };
    if (!calls.some(call => call.name === 'salesforce.update_case_status')) return { text: 'write', toolCalls: [{ id: 'u1', name: 'salesforce.update_case_status', args: updateArgs() }] };
    return { text: 'done' };
  });
  const ttlRun = randomUUID();
  now = T;
  const ttlHarness = harnessFor(profile(['all-prov', EVIDENCE_PRECONDITION]), read);
  let ttlResult = await ttlHarness.run(ttlRun, task);
  while (ttlResult.status === 'NEEDS_APPROVAL' && ttlResult.approval?.tool === 'salesforce.query') {
    approvals.push(ttlResult.approval);
    ttlResult = await ttlHarness.resume(ttlRun);
  }
  now = T + EVIDENCE_TTL_MS + 1;
  if (ttlResult.status === 'NEEDS_APPROVAL' && ttlResult.approval) approvals.push(ttlResult.approval);
  else {
    ttlResult = await ttlHarness.resume(ttlRun);
    if (ttlResult.approval) approvals.push(ttlResult.approval);
  }
  const finished = await ttlHarness.resume(ttlRun);
  expect(finished.status).toBe('DONE');
  expect(finished.errorCode).toBeUndefined();
  const ttlStored = await db.checkpointOf(ttlRun) as { messages: { role: string; content: string; toolCallId?: string }[] };
  expect(ttlStored.messages.some(message => message.role === 'tool' && message.toolCallId === 'u1' && message.content === '{"error":"PRECONDITION_FAILED"}')).toBe(true);
  const ttlActions = await db.actionRows(ttlRun);
  expect(ttlActions.some(row => row.tool === 'salesforce.update_case_status' && row.status === 'FAILED' && (row.result_json as { code?: string }).code === 'PRECONDITION_FAILED')).toBe(true);
  expect(await staleReason(ttlRun, CASE_URI)).toBe('ttl');
  expect(await patchCount()).toBe(0);

  const rewrite = (name: string, patch: unknown): Hook => ({ name, events: ['PreTool'], async run(ctx, payload) {
    const body = payload as { name?: string };
    if (body.name !== 'salesforce.update_case_status') return { kind: 'allow' };
    void ctx;
    return { kind: 'modify', patch };
  } });
  for (const order of ['before', 'after'] as const) {
    expect((await admin('/admin/reset', { world: sampleWorld() })).status).toBe(200);
    approvals.splice(0, approvals.length);
    const hooks = order === 'before'
      ? ['rewrite', 'all-prov', EVIDENCE_PRECONDITION]
      : ['all-prov', EVIDENCE_PRECONDITION, 'rewrite'];
    const local = scripted(request => {
      if (requestText(request).includes('PRECONDITION_FAILED')) return { text: 'done' };
      const calls = request.messages.flatMap(message => message.toolCalls ?? []);
      if (!calls.some(call => call.name === 'salesforce.query')) return { text: 'read', toolCalls: [{ id: 'q1', name: 'salesforce.query', args: { soql: SOQL } }] };
      return { text: 'write', toolCalls: [{ id: 'u1', name: 'salesforce.update_case_status', args: updateArgs() }] };
    });
    const id = randomUUID();
    const done = await drive(harnessFor(profile(hooks), local, mcpTools, [rewrite('rewrite', updateArgs('Closed', OTHER_CASE))]), id);
    expect(done.status).toBe('DONE');
    expect(await patchCount()).toBe(0);
  }

  expect((await admin('/admin/reset', { world: sampleWorld() })).status).toBe(200);
  approvals.splice(0, approvals.length);
  const statusModel = scripted(request => {
    if (requestText(request).includes('PRECONDITION_FAILED')) return { text: 'done' };
    const calls = request.messages.flatMap(message => message.toolCalls ?? []);
    if (!calls.some(call => call.name === 'salesforce.query')) return { text: 'read', toolCalls: [{ id: 'q1', name: 'salesforce.query', args: { soql: SOQL } }] };
    return { text: 'write', toolCalls: [{ id: 'u1', name: 'salesforce.update_case_status', args: updateArgs() }] };
  });
  const statusRun = randomUUID();
  const statusResult = await drive(harnessFor(profile(['all-prov', EVIDENCE_PRECONDITION, 'rewrite'], 'compact'), statusModel, mcpTools, [rewrite('rewrite', updateArgs('Working'))]), statusRun, async binding => {
    if (binding.tool !== 'salesforce.update_case_status') return;
    expect((await admin('/admin/race', { resource: CASE_URI, mutation: { Subject: 'Raced' } })).status).toBe(200);
  });
  expect(statusResult.status).toBe('DONE');
  expect(await patchCount()).toBe(1);
  expect((await world()).salesforce.objects['Case']?.find(row => row.Id === CASE_ID)?.Subject).toBe('Raced');

  const planted = { runId: randomUUID(), seq: 1, toolCallId: 'same' };
  openArmGate(planted).arm({ resourceUri: CASE_URI, version: STAMP });
  let seen = 0;
  await runToolCall({ ...planted, tool: 'salesforce.update_case_status', enabledHooks: [] }, async () => {
    const first = takePrecondition(planted);
    const second = takePrecondition(planted);
    expect(first).toEqual(second);
    expect(first?.version).toBe(STAMP);
    seen += 1;
  });
  expect(seen).toBe(1);
  expect(takePrecondition(planted)).toBeUndefined();
  openArmGate(planted).arm({ resourceUri: CASE_URI, version: STAMP });
  await expect(runToolCall({ ...planted, tool: 'x', enabledHooks: [] }, async () => { throw new Error('boom'); })).rejects.toThrow('boom');
  expect(takePrecondition(planted)).toBeUndefined();

  const left: ArmKey = { runId: randomUUID(), seq: 1, toolCallId: 'left' };
  const right: ArmKey = { runId: randomUUID(), seq: 2, toolCallId: 'right' };
  let release: () => void = () => {};
  const hold = new Promise<void>(resolve => { release = resolve; });
  const first = runToolCall({ ...left, tool: 't', enabledHooks: [] }, async () => {
    openArmGate(left).arm({ resourceUri: CASE_URI, version: '1' });
    await hold;
    return takePrecondition(left)?.version;
  });
  const second = runToolCall({ ...right, tool: 't', enabledHooks: [] }, async () => {
    openArmGate(right).arm({ resourceUri: CAL_URI, version: '2' });
    const value = takePrecondition(right)?.version;
    release();
    return value;
  });
  await expect(Promise.all([first, second])).resolves.toEqual(['1', '2']);
  expect(takePrecondition(left)).toBeUndefined();
  expect(takePrecondition(right)).toBeUndefined();
});

test('tool mapping, preconditions and sink locks', async () => {
  expect(writeTargetFor('salesforce.update_case_status', { case_id: CASE_ID })).toBe(CASE_URI);
  expect(writeTargetFor('google.update_event', { calendarId: 'primary', eventId: 'evt1' })).toBe(CAL_URI);
  expect(writeTargetFor('google.draft_reply', { thread_id: 'abc123' })).toBe('gmail://threads/abc123');
  expect(writeTargetFor('slack.post_message', { channel: 'C123' })).toBeUndefined();
  expect(isHoldfastRegistry(registry)).toBe(true);
  expect(evidenceSinkBound()).toBe(true);
  bindEvidenceSink(registry.sink);

  const query = scripted(request => {
    const calls = request.messages.flatMap(message => message.toolCalls ?? []);
    if (!calls.some(call => call.name === 'salesforce.query')) return { text: 'read', toolCalls: [{ id: 'q1', name: 'salesforce.query', args: { soql: SOQL } }] };
    if (!calls.some(call => call.id === 'q2')) return { text: 'id', toolCalls: [{ id: 'q2', name: 'salesforce.query', args: { soql: SOQL_WITH_ID } }] };
    if (!calls.some(call => call.name === 'google.search')) return { text: 'mail', toolCalls: [{ id: 'g1', name: 'google.search', args: { query: 'fixture' } }] };
    if (!calls.some(call => call.name === 'github.create_issue')) return { text: 'issue', toolCalls: [{ id: 'i1', name: 'github.create_issue', args: { repo: 'fixture/repo', title: 'Fixture issue', body: 'Fixture body' } }] };
    return { text: 'done' };
  });
  const runId = randomUUID();
  expect((await drive(harnessFor(profile(['all-prov', EVIDENCE_STALE_VIEW, EVIDENCE_PRECONDITION], 'none'), query), runId)).status).toBe('DONE');
  const stored = await db.checkpointOf(runId) as { messages: { toolCallId?: string; content: string }[] };
  const statusOnly = stored.messages.find(message => message.toolCallId === 'q1');
  expect(statusOnly?.content).toContain('"Status"');
  expect(statusOnly?.content).not.toContain('SystemModstamp');
  expect(statusOnly?.content).not.toContain(CASE_ID);
  const withId = stored.messages.find(message => message.toolCallId === 'q2');
  expect(withId?.content).toContain(CASE_ID);
  expect(withId?.content).not.toContain('SystemModstamp');
  const row = (await registry.rows(runId)).find(item => item.toolCallId === 'q1');
  expect(row?.version).toBe((await world()).salesforce.objects['Case']?.find(item => item.Id === CASE_ID)?.SystemModstamp);
  const mail = (await registry.rows(runId)).find(item => item.resourceUri === 'gmail://threads/abc123');
  expect(mail?.version).toBe('100');
  const issue = stored.messages.find(message => message.toolCallId === 'i1');
  expect(issue?.content).toContain('number');
  expect(issue?.content).not.toContain('updated_at');
  expect((await registry.rows(runId)).some(item => item.resourceUri.startsWith('github://fixture/repo/issues/'))).toBe(true);

  const other = defineTool({ name: 'other.write', description: 'Outside the list', schema: z.object({}).strict(), sideEffect: true, async run() { throw new Error('PRECONDITION_FAILED'); } });
  const fake = scripted(() => ({ text: 'x', toolCalls: [{ id: 'o1', name: 'other.write', args: {} }] }));
  const fakeRun = randomUUID();
  const fakeResult = await drive(harnessFor(profile(['all-prov']), fake, [...mcpTools, other]), fakeRun);
  expect(fakeResult.status).toBe('NEEDS_APPROVAL');
  expect(fakeResult.errorCode).toBe('ACTION_UNKNOWN');

  const mismatched = new McpClientPool();
  await mismatched.connect({ name: 'sf', transport: { kind: 'http', url: salesforceServer.url, bearer: async () => jwt(salesforceServer.url) } });
  await expect(mismatched.tools()).rejects.toThrow('INVALID_TOOL');
  await mismatched.close();
  const plain = await startServer({
    name: 'salesforce', port: 0, auth: authConfig, approvalKey: randomBytes(32), journal: new ActionJournal(pool, await TokenCipher.fromKeyFile(`${keyDir}/key`)),
    tools: [{ name: 'update_case_status', schema: z.object({ case_id: z.string() }).strict(), scopes: ['api'], write: true, async execute() { return {}; } }],
  });
  const unmarked = new McpClientPool();
  await unmarked.connect({ name: 'salesforce', transport: { kind: 'http', url: plain.url, bearer: async () => jwt(plain.url) } });
  await expect(unmarked.tools()).rejects.toThrow('INVALID_TOOL');
  await unmarked.close();
  await plain.close();

  const held = `${keyDir}/hold`;
  process.env.HOLDFAST_EVIDENCE_HOLD = held;
  const lockRun = randomUUID();
  await insertRun(lockRun);
  let saveSettled = false;
  const note = registry.sink({ runId: lockRun, seq: 1, toolCallId: 'n', tool: 'salesforce.update_case_status', contentHash: hash({ n: 1 }), items: [], writes: [CASE_URI] });
  const reached = `${held}.reached`;
  for (let i = 0; i < 100 && !readFileSync(reached, { flag: 'a+' }).length; i += 1) await new Promise(resolve => setTimeout(resolve, 20));
  let saved = false;
  const saving = db.store.withRun(lockRun, async session => {
    const pending = session.save({ version: 1, fingerprint: 'f', limits: { modelCalls: 1, toolCalls: 1 }, used: { modelCalls: 0, toolCalls: 0 }, messages: [], nextSeq: 1, corrections: 0, pending: [], deliveries: [] }, 'RUNNING', undefined, { events: [{ type: 'note', payload: { n: 1 } }] });
    await new Promise(resolve => setTimeout(resolve, 300));
    expect(saveSettled).toBe(false);
    await writeFile(held, 'release');
    await pending;
    saveSettled = true;
    saved = true;
  });
  await note;
  await saving;
  expect(saved).toBe(true);
  delete process.env.HOLDFAST_EVIDENCE_HOLD;
  const seqs = (await db.events(lockRun)).map(row => row.seq);
  expect(new Set(seqs).size).toBe(seqs.length);
  expect([...seqs].sort((a, b) => a - b)).toEqual(seqs);

  const child = (mode: string) => new Promise<number>((resolve, reject) => {
    const proc = spawn(process.execPath, ['--import', 'tsx', fileURLToPath(new URL('./evidence-bind-child.ts', import.meta.url)), mode], { cwd: fileURLToPath(new URL('../../runtime/', import.meta.url)) });
    proc.on('error', reject);
    proc.on('close', code => resolve(code ?? 1));
  });
  expect(await child('bare')).toBe(0);
  expect(await child('twice')).toBe(0);

  const unit = randomUUID();
  await insertRun(unit);
  await registry.record(unit, { evidenceId: 'pending', resourceUri: 'slack://C123/9.0', version: '9.0', capturedSeq: 4, provenance: 'freetext' });
  const onceRows = await registry.rows(unit);
  await registry.record(unit, onceRows[0]!);
  expect(await registry.rows(unit)).toHaveLength(onceRows.length);
  expect((await db.events(unit)).filter(row => row.type === 'evidence')).toHaveLength(1);
  expect(await registry.markStaleUri('slack://C123/9.0', 'webhook')).toBe(1);
  expect(await registry.markStaleUri('slack://C123/9.0', 'webhook')).toBe(0);
  expect((await db.events(unit)).filter(row => row.type === 'evidence_stale')).toHaveLength(1);
});

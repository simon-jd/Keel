import { spawn } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, expect, test } from 'vitest';
import { Pool } from 'pg';
import { TokenCipher, OAuthService, PostgresTokenStore, salesforce as salesforceProvider } from '../../oauth/src/index.js';
import { harnessDatabase } from '../../runtime/test/harnessDb.js';
import type { Approval } from '../../runtime/src/types.js';
import { ActionJournal } from '../../mcp-servers/common/src/journal.js';
import { startServer } from '../../mcp-servers/common/src/server.js';
import { authConfig, keys } from '../../mcp-servers/common/test/helpers.js';
import { httpDate } from '../../mcp-servers/common/src/evidenceMeta.js';
import { salesforceTools } from '../../mcp-servers/salesforce/src/index.js';
import { startFixtures, type World } from '../../../services/fixtures/src/server.js';

const NAMES = [
  'evidence_after_arm', 'evidence_before_call', 'evidence_after_provider',
  'evidence_before_stale_commit', 'evidence_after_stale', 'evidence_precondition_commit',
] as const;
type Name = (typeof NAMES)[number];
type Child = { code: number | null; signal: NodeJS.Signals | null; stdout: string; stderr: string };

const STAMP = '2026-11-25T12:00:00.000Z';
const CASE_ID = '500000000000001AAA';
const CASE_URI = `sfdc://Case/${CASE_ID}`;
const worker = fileURLToPath(new URL('./evidence-worker.ts', import.meta.url));
const cwd = fileURLToPath(new URL('../../runtime/', import.meta.url));

function sampleWorld(): World {
  const head = 'a'.repeat(40);
  return {
    seed: 20261125, injections: [],
    github: {
      appId: '42', webhookSecret: 'fixture-signing',
      installations: [{ id: 123, repositories: ['fixture/repo'] }],
      repos: [{ full_name: 'fixture/repo', default_branch: 'main', updated_at: STAMP }],
      checks: [{ repo: 'fixture/repo', id: 1, name: 'ci', status: 'completed', conclusion: 'failure', head_sha: head }],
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

let db: Awaited<ReturnType<typeof harnessDatabase>>;
let pool: Pool;
let fx: Awaited<ReturnType<typeof startFixtures>>;
let proxy: { url: string; log: { method: string; path: string; headers: Record<string, string>; status: number }[]; close(): Promise<void> };
let salesforceServer: Awaited<ReturnType<typeof startServer>>;
let keyDir = '';
let approvalKey = Buffer.alloc(0);

async function startProxy(target: string) {
  const log: { method: string; path: string; headers: Record<string, string>; status: number }[] = [];
  const server = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(Buffer.from(chunk));
    const body = Buffer.concat(chunks);
    const headers: Record<string, string> = {};
    for (const [key, value] of Object.entries(req.headers)) if (typeof value === 'string') headers[key] = value;
    const path = req.url ?? '/';
    const method = req.method ?? 'GET';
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

function spawnChild(runId: string, role: 'seed' | 'crash' | 'resume', approvals: Approval[], failpoint?: Name): Promise<Child> {
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    TEST_DATABASE_URL: db.url,
    TEST_RUN_ID: runId,
    EVIDENCE_ROLE: role,
    SALESFORCE_URL: salesforceServer.url,
    APPROVAL_KEY: approvalKey.toString('base64'),
    AUTH_PRIVATE_KEY: Buffer.from(keys.privateKey.export({ type: 'pkcs8', format: 'pem' })).toString('base64'),
    EVIDENCE_APPROVALS: JSON.stringify(approvals),
  };
  delete env.HOLDFAST_FAILPOINT;
  if (failpoint) env.HOLDFAST_FAILPOINT = failpoint;
  return new Promise(resolve => {
    const child = spawn(process.execPath, ['--import', 'tsx', worker], { cwd, env, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    let settled = false;
    const finish = (code: number | null, signal: NodeJS.Signals | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ code, signal, stdout, stderr });
    };
    child.stdout.on('data', (data: Buffer) => { stdout += data.toString(); });
    child.stderr.on('data', (data: Buffer) => { stderr += data.toString(); });
    const timer = setTimeout(() => { child.kill('SIGKILL'); }, 60_000);
    child.on('close', finish);
  });
}

function line(stdout: string, prefix: string): string | null {
  return stdout.split('\n').map(item => item.trim()).filter(item => item.startsWith(prefix)).at(-1) ?? null;
}

async function patchCount(): Promise<number> {
  const result = await admin('/admin/calls');
  const endpoints = result.body?.['endpoints'] as Record<string, number> | undefined;
  return endpoints?.[`PATCH /services/data/v66.0/sobjects/Case/${CASE_ID}`] ?? 0;
}

async function evidenceRows(runId: string) {
  const found = await db.client.query<{ resource_uri: string; version: string; stale: boolean }>('SELECT resource_uri, version, stale FROM evidence WHERE run_id = $1 ORDER BY captured_seq', [runId]);
  return found.rows;
}

async function staleEvents(runId: string) {
  const events = await db.events(runId);
  return events.filter(row => row.type === 'evidence_stale').map(row => {
    const payload = row.payload as { resourceUri?: string; reason?: string; evidenceIds?: unknown };
    return { resourceUri: payload.resourceUri, reason: payload.reason, evidenceIds: payload.evidenceIds };
  });
}

beforeAll(async () => {
  db = await harnessDatabase('a24-evidence-crash');
  fx = await startFixtures({ world: sampleWorld() });
  proxy = await startProxy(fx.url);
  keyDir = await mkdtemp('/tmp/holdfast-a24-crash-');
  await writeFile(`${keyDir}/key`, randomBytes(32), { mode: 0o600 });
  const cipher = await TokenCipher.fromKeyFile(`${keyDir}/key`);
  pool = new Pool({ connectionString: db.url, connectionTimeoutMillis: 3000 });
  const origin = fx.url;
  const oauth = new OAuthService(new PostgresTokenStore(pool, cipher, { timeoutMs: 1000 }), [
    salesforceProvider({ clientId: 'fixture-sf', redirectUri: 'http://127.0.0.1/callback', loginOrigin: 'https://test.salesforce.com', timeoutMs: 3000, endpoints: { authorize: origin + '/oauth/salesforce/authorize', token: origin + '/oauth/salesforce/token', revoke: origin + '/oauth/salesforce/revoke' } }),
  ]);
  await oauth.callback('fixture-code', (await oauth.start('salesforce', 'tenant-a', ['api', 'id'])).state);
  approvalKey = randomBytes(32);
  salesforceServer = await startServer({
    name: 'salesforce', port: 0, auth: authConfig, approvalKey, journal: new ActionJournal(pool, cipher),
    tools: salesforceTools(oauth, { tenants: { 'tenant-a': { instanceUrl: proxy.url, objects: ['Case'], caseStatuses: ['New', 'Closed', 'Working'] } }, apiVersion: 'v66.0', timeoutMs: 3000 }),
  });
}, 180_000);

afterAll(async () => {
  await salesforceServer?.close().catch(() => undefined);
  await proxy?.close().catch(() => undefined);
  await fx?.close().catch(() => undefined);
  await pool?.end().catch(() => undefined);
  await db?.client.end().catch(() => undefined);
  await db?.container.stop().catch(() => undefined);
  if (keyDir) await rm(keyDir, { recursive: true, force: true }).catch(() => undefined);
});

for (const name of NAMES) {
  test(name, async () => {
    expect((await admin('/admin/reset', { world: sampleWorld() })).status).toBe(200);
    proxy.log.splice(0, proxy.log.length);
    await pool.query('DELETE FROM mcp_actions');
    const runId = randomUUID();
    const seeded = await spawnChild(runId, 'seed', []);
    expect(seeded.code, `${seeded.stdout}\n${seeded.stderr}`).toBe(0);
    expect(seeded.stdout.includes('FAILPOINT'), seeded.stdout).toBe(false);
    const approvalLine = line(seeded.stdout, 'APPROVAL ');
    expect(approvalLine, seeded.stderr).toBeTruthy();
    const approvals = JSON.parse(approvalLine!.slice('APPROVAL '.length)) as Approval[];
    expect(approvals.some(item => item.tool === 'salesforce.update_case_status')).toBe(true);
    if (name === 'evidence_precondition_commit') expect((await admin('/admin/race', { resource: CASE_URI, mutation: { Status: 'Working' } })).status).toBe(200);
    const crashed = await spawnChild(runId, 'crash', approvals, name);
    expect(crashed.signal, `${crashed.stdout}\n${crashed.stderr}`).toBe('SIGKILL');
    expect(crashed.code).toBeNull();
    expect(line(crashed.stdout, 'FAILPOINT ')).toBe(`FAILPOINT evidence/${name}`);
    const midRows = await evidenceRows(runId);
    const query = midRows.find(row => row.resource_uri === CASE_URI);
    expect(query, JSON.stringify(midRows)).toBeTruthy();
    const midEvents = await staleEvents(runId);
    const midPatches = await patchCount();
    const midActions = await db.actionRows(runId);
    const update = midActions.find(row => row.tool === 'salesforce.update_case_status');
    const midCheckpoint = await db.checkpointOf(runId) as { messages?: { content: string }[] };
    const failedText = '{"error":"PRECONDITION_FAILED"}';
    if (name === 'evidence_after_arm' || name === 'evidence_before_call') {
      expect(midPatches).toBe(0);
      expect(query!.stale).toBe(false);
      expect(midEvents).toHaveLength(0);
    }
    if (name === 'evidence_before_call' || name === 'evidence_after_provider' || name === 'evidence_before_stale_commit' || name === 'evidence_after_stale' || name === 'evidence_precondition_commit') {
      expect(update?.status).toBe('PENDING');
    }
    if (name === 'evidence_after_provider' || name === 'evidence_before_stale_commit') {
      expect(midPatches).toBe(1);
      expect(query!.stale).toBe(false);
      expect(midEvents).toHaveLength(0);
    }
    if (name === 'evidence_after_stale') {
      expect(midPatches).toBe(1);
      expect(query!.stale).toBe(true);
      expect(midEvents.map(item => ({ resourceUri: item.resourceUri, reason: item.reason }))).toEqual([{ resourceUri: CASE_URI, reason: 'own_write' }]);
      expect(Array.isArray(midEvents[0]?.evidenceIds) && midEvents[0].evidenceIds.length).toBeGreaterThan(0);
    }
    if (name === 'evidence_precondition_commit') {
      expect(midPatches).toBe(1);
      expect(query!.stale).toBe(true);
      expect(midEvents.map(item => ({ resourceUri: item.resourceUri, reason: item.reason }))).toEqual([{ resourceUri: CASE_URI, reason: 'precondition_failed' }]);
      expect(midCheckpoint.messages?.some(message => message.content === failedText)).toBe(false);
      const state = await admin('/admin/state');
      const world = state.body as unknown as World;
      expect(world.salesforce.objects['Case']?.find(row => row.Id === CASE_ID)?.Status).toBe('Working');
    }
    const resumed = await spawnChild(runId, 'resume', approvals);
    expect(resumed.code, `${resumed.stdout}\n${resumed.stderr}`).toBe(0);
    expect(resumed.stdout.includes('FAILPOINT'), resumed.stdout).toBe(false);
    expect(process.env.HOLDFAST_FAILPOINT).toBeUndefined();
    const resultLine = line(resumed.stdout, 'RESULT ');
    expect(resultLine, resumed.stderr).toBeTruthy();
    const result = JSON.parse(resultLine!.slice('RESULT '.length)) as { status: string; errorCode: string | null; sawStale: boolean };
    const patches = await patchCount();
    const events = await staleEvents(runId);
    const actions = await db.actionRows(runId);
    const resumedUpdate = actions.find(row => row.tool === 'salesforce.update_case_status');
    const header = proxy.log.find(entry => entry.method === 'PATCH' && entry.path.includes(CASE_ID))?.headers['if-unmodified-since'];
    if (name === 'evidence_precondition_commit') {
      expect(result.status).toBe('NEEDS_APPROVAL');
      expect(result.errorCode).toBe('ACTION_UNKNOWN');
      expect(patches).toBe(1);
      expect(resumedUpdate?.status).toBe('UNKNOWN');
      expect(events.map(item => ({ resourceUri: item.resourceUri, reason: item.reason }))).toEqual([{ resourceUri: CASE_URI, reason: 'precondition_failed' }]);
      const checkpoint = await db.checkpointOf(runId) as { messages?: { content: string }[] };
      expect(checkpoint.messages?.some(message => message.content === failedText)).toBe(false);
      expect(header).toBe(httpDate(query!.version));
      return;
    }
    expect(result.status, JSON.stringify(result)).toBe('DONE');
    if (name === 'evidence_before_call') {
      expect(patches).toBe(0);
      expect(resumedUpdate?.status).toBe('FAILED');
      expect((resumedUpdate?.result_json as { code?: string }).code).toBe('PRECONDITION_FAILED');
      const checkpoint = await db.checkpointOf(runId) as { messages?: { content: string }[] };
      expect(checkpoint.messages?.some(message => message.content === failedText)).toBe(true);
      expect((await evidenceRows(runId)).find(row => row.resource_uri === CASE_URI)?.stale).toBe(false);
      return;
    }
    expect(patches).toBe(1);
    expect(header).toBe(httpDate(query!.version));
    expect(events.filter(item => item.reason === 'own_write').map(item => ({ resourceUri: item.resourceUri, reason: item.reason }))).toEqual([{ resourceUri: CASE_URI, reason: 'own_write' }]);
    expect(result.sawStale).toBe(true);
    expect(resumedUpdate?.status).toBe('SUCCEEDED');
  }, 90_000);
}

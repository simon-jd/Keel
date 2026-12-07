import { randomBytes } from 'node:crypto';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { beforeAll, afterAll, beforeEach, expect } from 'vitest';
import type { ModelClient, ChatRequest } from 'models/types';
import type { Tool } from 'runtime/tools';
import { Pool } from 'pg';
import { harnessDatabase } from '../../../packages/runtime/test/harnessDb.js';
import { createPostgresArtifactStore, type ArtifactStore } from 'context/artifacts';
import { createEvidenceRegistry, type HoldfastEvidenceRegistry } from 'context/evidence';
import { TokenCipher, OAuthService, PostgresTokenStore, google as googleProvider, salesforce as salesforceProvider } from '../../../packages/oauth/src/index.js';
import { startServer } from '../../../packages/mcp-servers/common/src/server.js';
import { ActionJournal } from '../../../packages/mcp-servers/common/src/journal.js';
import { ApprovalAuthority } from '../../../packages/mcp-servers/common/src/approval.js';
import { McpClientPool } from '../../../packages/mcp-servers/common/src/clientPool.js';
import { authConfig, jwt } from '../../../packages/mcp-servers/common/test/helpers.js';
import { googleTools } from '../../../packages/mcp-servers/google/src/index.js';
import { salesforceTools } from '../../../packages/mcp-servers/salesforce/src/index.js';
import { startFixtures, type World } from '../../../services/fixtures/src/server.js';
import type { Approval } from 'runtime/types';

const STAMP = '2026-11-25T12:00:00.000Z';

export const CASE_ID = '500000000000001AAA';
export const CASE_URI = `sfdc://Case/${CASE_ID}`;
export const CAL_URI = 'calendar://primary/events/evt1';
export const SOQL = `SELECT Status FROM Case WHERE Id = '${CASE_ID}'`;
const prefix = 'https://www.googleapis.com/auth/';
const googleScopes = ['gmail.readonly', 'gmail.compose', 'gmail.metadata', 'calendar', 'calendar.freebusy'].map(name => prefix + name).concat('openid', 'email');
function sampleWorld(): World {
  return {
    seed: 20261125,
    injections: [],
    github: {
      appId: '42', webhookSecret: 'fixture-signing',
      installations: [], repos: [], checks: [],
      issues: [],
    },
    google: {
      sub: 'original-subject', emailAddress: 'writer@example.test', historyId: '100',
      messages: [],
      drafts: [],
      events: [{
        id: 'evt1', calendarId: 'primary', summary: 'Standup', etag: 'etag-1', updated: STAMP,
        start: { dateTime: '2026-11-26T15:00:00Z' }, end: { dateTime: '2026-11-26T15:30:00Z' },
      }],
    },
    slack: { userId: 'U123', teamId: 'T123', signingSecret: 'fixture-signing', messages: [] },
    salesforce: {
      userId: '005000000000001AAA', organizationId: '00D000000000001AAA', apiVersion: 'v66.0',
      objects: { Case: [{ Id: CASE_ID, Status: 'New', Subject: 'Fixture case', SystemModstamp: STAMP }] },
    },
  };
}

export let db: Awaited<ReturnType<typeof harnessDatabase>>, pool: Pool, registry: HoldfastEvidenceRegistry, artifacts: ArtifactStore;
export let fx: Awaited<ReturnType<typeof startFixtures>>, mcpTools: Tool[], keyDir: string;
const servers: { close(): Promise<void> }[] = [];
const clientPool = new McpClientPool();
async function admin(path: string, body?: unknown) {
  const response = await fetch(fx.url + path, body === undefined ? undefined : { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  const text = await response.text();
  return { status: response.status, body: text ? JSON.parse(text) as Record<string, unknown> : null };
}
export async function resetWorld(): Promise<void> {
  expect((await admin('/admin/reset', { world: sampleWorld() })).status).toBe(200);
}

export async function world(): Promise<World> {
  const result = await admin('/admin/state');
  expect(result.status).toBe(200);
  return result.body as unknown as World;
}
export function scripted(decide: (request: ChatRequest, runId: string | undefined) => Promise<{ text: string; toolCalls?: { id: string; name: string; args: unknown }[] }> | { text: string; toolCalls?: { id: string; name: string; args: unknown }[] }): ModelClient & { requests: ChatRequest[] } {
  const requests: ChatRequest[] = [];
  return {
    requests,
    async *stream(request, opts) {
      requests.push(structuredClone(request));
      yield await decide(request, opts?.run_id);
    },
  };
}

export function useSaasFixture(approvals: () => readonly Approval[]) {
  beforeAll(async () => {
    db = await harnessDatabase('b51-fixtures');
    fx = await startFixtures({ world: sampleWorld() });
    keyDir = await mkdtemp('/tmp/hfdev-b51-');
    await writeFile(`${keyDir}/key`, randomBytes(32), { mode: 0o600 });
    const cipher = await TokenCipher.fromKeyFile(`${keyDir}/key`);
    pool = new Pool({ connectionString: db.url, connectionTimeoutMillis: 3000 });
    const origin = fx.url;
    const oauth = new OAuthService(new PostgresTokenStore(pool, cipher, { timeoutMs: 1000 }), [
      googleProvider({ clientId: 'fixture-google', clientType: 'desktop', redirectUri: 'http://127.0.0.1/callback', timeoutMs: 3000, endpoints: { authorize: origin + '/oauth/google/authorize', token: origin + '/oauth/google/token', revoke: origin + '/oauth/google/revoke' } }),
      salesforceProvider({ clientId: 'fixture-sf', redirectUri: 'http://127.0.0.1/callback', loginOrigin: 'https://test.salesforce.com', timeoutMs: 3000, endpoints: { authorize: origin + '/oauth/salesforce/authorize', token: origin + '/oauth/salesforce/token', revoke: origin + '/oauth/salesforce/revoke' } }),
    ]);
    await oauth.callback('fixture-code', (await oauth.start('google', 'tenant-a', googleScopes)).state);
    await oauth.callback('fixture-code', (await oauth.start('salesforce', 'tenant-a', ['api', 'id'])).state);
    const journal = () => new ActionJournal(pool, cipher);
    const approvalKey = randomBytes(32);
    const base = fx.url;
    const googleServer = await startServer({ name: 'google', port: 0, auth: authConfig, approvalKey, journal: journal(), tools: googleTools(oauth, { gmailBase: base + '/gmail/v1', calendarBase: base + '/calendar/v3', identityUrl: base + '/google/userinfo', timeoutMs: 3000 }) });
    const salesforceServer = await startServer({ name: 'salesforce', port: 0, auth: authConfig, approvalKey, journal: journal(), tools: salesforceTools(oauth, { tenants: { 'tenant-a': { instanceUrl: base, objects: ['Case'], caseStatuses: ['New', 'Closed', 'Working'] } }, apiVersion: 'v66.0', timeoutMs: 3000 }) });
    servers.push(googleServer, salesforceServer);
    const salesforceAuth = new ApprovalAuthority(approvalKey, salesforceServer.url);
    registry = createEvidenceRegistry(pool);
    artifacts = createPostgresArtifactStore(db.url);

    const bearer = (url: string) => async () => jwt(url);
    const slot = (name: string, url: string, authority: ApprovalAuthority) => clientPool.connect({
      name, transport: { kind: 'http', url, bearer: bearer(url) },
      approval: { tenantId: 'tenant-a', authority, approvals },
    });
    await slot('google', googleServer.url, new ApprovalAuthority(approvalKey, googleServer.url));
    await slot('salesforce', salesforceServer.url, salesforceAuth);
    mcpTools = await clientPool.tools();
  }, 300_000);

  afterAll(async () => {
    await clientPool.close();
    for (const server of servers) await server.close().catch(() => undefined);
    await fx?.close().catch(() => undefined);
    await pool?.end().catch(() => undefined);
    await db?.client.end().catch(() => undefined);
    await db?.container.stop().catch(() => undefined);
    if (keyDir) await rm(keyDir, { recursive: true, force: true }).catch(() => undefined);
  });

  beforeEach(async () => {
    expect((await admin('/admin/reset', { world: sampleWorld() })).status).toBe(200);
    await pool.query('DELETE FROM mcp_actions');
  });
}

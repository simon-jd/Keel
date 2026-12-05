import { AsyncLocalStorage } from 'node:async_hooks';
import { generateKeyPairSync, randomBytes, sign, type KeyObject } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Pool } from 'pg';
import type { ModelClient } from 'models/types';
import type { Approval } from 'runtime/types';
import type { Tool } from 'runtime/tools';
import { PostgresStore } from '../../../packages/runtime/src/store.js';
import { closeSessionPools, createSessionsApp } from '../../../services/api/src/routes/sessions.js';
import { startFixtures, type World } from '../../../services/fixtures/src/server.js';
import { OAuthService, PostgresTokenStore, TokenCipher, google, salesforce, slack } from '../../../packages/oauth/src/index.js';
import { startServer } from '../../../packages/mcp-servers/common/src/server.js';
import { ActionJournal } from '../../../packages/mcp-servers/common/src/journal.js';
import { ApprovalAuthority } from '../../../packages/mcp-servers/common/src/approval.js';
import { McpClientPool } from '../../../packages/mcp-servers/common/src/clientPool.js';
import { githubTools } from '../../../packages/mcp-servers/github/src/index.js';
import { googleTools } from '../../../packages/mcp-servers/google/src/index.js';
import { salesforceTools } from '../../../packages/mcp-servers/salesforce/src/index.js';
import { slackTools } from '../../../packages/mcp-servers/slack/src/index.js';
import { saasSessionWorkload } from '../../common/saasStaleness.js';
import type { Timing } from '../../common/race.js';

const TENANT = 'write-staleness';
const TOKEN = 'write-staleness-trial-host-token';
const ISSUER = 'https://write-staleness-host.invalid';
const SUBJECT = 'write-staleness-runner';
const GOOGLE_SCOPES = ['gmail.readonly', 'gmail.compose', 'gmail.metadata', 'calendar', 'calendar.freebusy']
  .map(name => 'https://www.googleapis.com/auth/' + name).concat('openid', 'email');
const TOOL_TIMEOUT_MS = 10_000;

export interface SaasTrialBinding {
  directory: string;
  resource: string;
  timing: Timing;
  mutation: Record<string, unknown>;
  apiVersion: string;
}

export interface SaasStack {
  origin: string;
  token: string;
  app: { fetch(request: Request): Response | Promise<Response> };
  pool: Pool;
  close(): Promise<void>;
}

type Closer = () => Promise<unknown>;

function resourceToken(resource: string, privateKey: KeyObject, ttlSeconds = 300): string {
  const now = Math.floor(Date.now() / 1000);
  const head = Buffer.from(JSON.stringify({ alg: 'RS256', typ: 'at+jwt' })).toString('base64url');
  const body = Buffer.from(JSON.stringify({
    iss: ISSUER, aud: resource, sub: SUBJECT, client_id: 'write-staleness-host', scope: 'mcp', iat: now, exp: now + ttlSeconds,
  })).toString('base64url');
  return `${head}.${body}.${sign('RSA-SHA256', Buffer.from(`${head}.${body}`), privateKey).toString('base64url')}`;
}

/**
 * In-process SaaS-Long sessions stack for one trial. The write-staleness workload is installed
 * by the session factory, after the context extension composeSessionWorkload adds.
 */
export async function startSaasStack(options: {
  databaseUrl: string;
  world: World;
  caseStatuses: readonly string[];
  model: ModelClient;
  budget: { modelCalls: number; toolCalls: number };
  trial: SaasTrialBinding;
}): Promise<SaasStack> {
  if (TOKEN.length < 32) throw new Error('INVALID_HOST_TOKEN');
  const installation = options.world.github.installations[0];
  if (!installation) throw new Error('WORLD_WITHOUT_GITHUB_INSTALLATION');
  const closers: Closer[] = [];
  const close = async () => {
    for (const closer of closers.splice(0).reverse()) await Promise.resolve().then(closer).catch(() => undefined);
  };
  try {
    const directory = await mkdtemp(join(tmpdir(), 'hfdev-b52d-stack-'));
    closers.push(() => rm(directory, { recursive: true, force: true }));
    await writeFile(join(directory, 'token-key'), randomBytes(32), { mode: 0o600 });
    const cipher = await TokenCipher.fromKeyFile(join(directory, 'token-key'));
    const resourceKeys = generateKeyPairSync('rsa', { modulusLength: 2048 });
    const appKeys = generateKeyPairSync('rsa', { modulusLength: 2048 });
    const approvalKey = randomBytes(32);

    const fixtures = await startFixtures({ world: options.world });
    closers.push(() => fixtures.close());
    const origin = fixtures.url;

    const pool = new Pool({ connectionString: options.databaseUrl, connectionTimeoutMillis: 5000, max: 8 });
    pool.on('error', () => undefined);
    closers.push(() => pool.end());
    const endpoints = (provider: string) => ({
      authorize: `${origin}/oauth/${provider}/authorize`,
      token: `${origin}/oauth/${provider}/token`,
      revoke: `${origin}/oauth/${provider}/revoke`,
    });
    const oauth = new OAuthService(new PostgresTokenStore(pool, cipher, { timeoutMs: 5000 }), [
      slack({ clientId: 'write-staleness-slack', redirectUri: 'http://127.0.0.1/callback', timeoutMs: TOOL_TIMEOUT_MS, endpoints: endpoints('slack') }),
      google({ clientId: 'write-staleness-google', clientType: 'desktop', redirectUri: 'http://127.0.0.1/callback', timeoutMs: TOOL_TIMEOUT_MS, endpoints: endpoints('google') }),
      salesforce({ clientId: 'write-staleness-salesforce', redirectUri: 'http://127.0.0.1/callback', loginOrigin: 'https://test.salesforce.com', timeoutMs: TOOL_TIMEOUT_MS, endpoints: endpoints('salesforce') }),
    ]);
    await oauth.callback('fixture-code', (await oauth.start('slack', TENANT, ['chat:write', 'search:read'])).state);
    await oauth.callback('fixture-code', (await oauth.start('google', TENANT, GOOGLE_SCOPES)).state);
    await oauth.callback('fixture-code', (await oauth.start('salesforce', TENANT, ['api', 'id'])).state);

    const auth = { issuer: ISSUER, publicKey: resourceKeys.publicKey, subjects: { [SUBJECT]: TENANT } };
    const services = [
      { name: 'github', specs: githubTools({ appId: options.world.github.appId, privateKey: appKeys.privateKey, tenants: { [TENANT]: { installationId: installation.id, repositories: [...installation.repositories] } }, apiBase: origin, timeoutMs: TOOL_TIMEOUT_MS }) },
      { name: 'slack', specs: slackTools(oauth, { apiBase: origin, timeoutMs: TOOL_TIMEOUT_MS }) },
      { name: 'google', specs: googleTools(oauth, { gmailBase: origin + '/gmail/v1', calendarBase: origin + '/calendar/v3', identityUrl: origin + '/google/userinfo', timeoutMs: TOOL_TIMEOUT_MS }) },
      { name: 'salesforce', specs: salesforceTools(oauth, { tenants: { [TENANT]: { instanceUrl: origin, objects: ['Case'], caseStatuses: [...options.caseStatuses] } }, apiVersion: options.world.salesforce.apiVersion, timeoutMs: TOOL_TIMEOUT_MS }) },
    ];
    const sessionApprovals = new AsyncLocalStorage<readonly Approval[]>();
    const clientPool = new McpClientPool();
    closers.push(() => clientPool.close());
    for (const service of services) {
      const server = await startServer({ name: service.name, port: 0, auth, approvalKey, journal: new ActionJournal(pool, cipher), tools: service.specs });
      closers.push(() => server.close());
      const token = async () => resourceToken(server.url, resourceKeys.privateKey);
      await clientPool.connect({
        name: service.name,
        transport: { kind: 'http', url: server.url, bearer: token },
        approval: { tenantId: TENANT, authority: new ApprovalAuthority(approvalKey, server.url), approvals: () => sessionApprovals.getStore() ?? [] },
      });
    }
    const pooled = await clientPool.tools();
    const store = new PostgresStore(options.databaseUrl);
    closers.push(() => closeSessionPools());
    const trial = options.trial;
    const app = createSessionsApp({
      model: options.model,
      token: TOKEN,
      store,
      tenantId: TENANT,
      rootLoopBudget: options.budget,
      tools: pooled,
      workload(input) {
        const tools = input.tools.map(tool => ({
          ...tool,
          run: (args: unknown, ctx: Parameters<Tool['run']>[1]) => sessionApprovals.run(input.approvals, () => tool.run(args, ctx)),
        }));
        return saasSessionWorkload({ ...input, tools }, {
          origin,
          directory: trial.directory,
          resource: trial.resource,
          timing: trial.timing,
          mutation: trial.mutation,
          apiVersion: trial.apiVersion,
        });
      },
    });
    return { origin, token: TOKEN, app, pool, close };
  } catch (error) {
    await close();
    throw error;
  }
}

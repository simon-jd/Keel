/**
 * SaaS-Long loop-mode host: the production sessions route with the four fixture-backed MCP
 * servers as its tools and the spec 0.9 root budget (60 model calls, 120 tool calls).
 *
 * The stock services/api/src/server.ts mounts the sessions route without tools or a root budget,
 * so the SaaS-Long runner composes the same production pieces here, the way the sessions and
 * fixture tests do. Nothing in this file changes harness behaviour; it only wires it.
 */
import { AsyncLocalStorage } from 'node:async_hooks';
import { createHash, generateKeyPairSync, randomBytes, randomUUID, sign, type KeyObject } from 'node:crypto';
import { appendFileSync } from 'node:fs';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { once } from 'node:events';
import type { AddressInfo } from 'node:net';
import { Pool } from 'pg';
import type { ModelClient } from '../../../../packages/models/src/types.js';
import { createRouter } from '../../../../packages/models/src/router.js';
import { PostgresStore } from '../../../../packages/runtime/src/store.js';
import { canonical, hash } from '../../../../packages/runtime/src/actions.js';
import { COMPACTION_UNFIT_MEDIA_TYPE } from '../../../../packages/context/src/compact.js';
import type { Approval, Budget } from '../../../../packages/runtime/src/types.js';
import type { PolicyAuthorization, Tool } from '../../../../packages/runtime/src/tools.js';
import { closeSessionPools, createSessionsApp } from '../../../../services/api/src/routes/sessions.js';
import { startFixtures, type World } from '../../../../services/fixtures/src/server.js';
import { OAuthService, PostgresTokenStore, TokenCipher, google, salesforce, slack } from '../../../../packages/oauth/src/index.js';
import { startServer, type ToolSpec } from '../../../../packages/mcp-servers/common/src/server.js';
import { ActionJournal } from '../../../../packages/mcp-servers/common/src/journal.js';
import { ApprovalAuthority, type Guard } from '../../../../packages/mcp-servers/common/src/approval.js';
import { McpClientPool } from '../../../../packages/mcp-servers/common/src/clientPool.js';
import type { BridgeOptions } from '../../../../packages/mcp-servers/common/src/bridge.js';
import { githubTools } from '../../../../packages/mcp-servers/github/src/index.js';
import { googleTools } from '../../../../packages/mcp-servers/google/src/index.js';
import { salesforceTools } from '../../../../packages/mcp-servers/salesforce/src/index.js';
import { slackTools } from '../../../../packages/mcp-servers/slack/src/index.js';

/** Spec 0.9: every SaaS-Long arm gets the same budget. */
export const SAAS_LONG_BUDGET: Budget = Object.freeze({ modelCalls: 60, toolCalls: 120 });
export const TENANT = 'saas-long';
const ISSUER = 'https://saas-long-host.invalid';
const SUBJECT = 'saas-long-runner';
const GOOGLE_SCOPES = ['gmail.readonly', 'gmail.compose', 'gmail.metadata', 'calendar', 'calendar.freebusy']
  .map(name => 'https://www.googleapis.com/auth/' + name).concat('openid', 'email');
const TOOL_TIMEOUT_MS = 10_000;

export interface HostOptions {
  databaseUrl: string;
  /** Bearer token clients present to /v1/sessions and /bench (at least 32 characters). */
  token: string;
  /** Any world of the split; each task resets the fixtures to its own world. */
  world: World;
  caseStatuses: readonly string[];
  model: ModelClient;
  port?: number;
  budget?: Budget;
  /**
   * Also serve an unattended MCP gateway per provider for a client without Holdfast's approval
   * flow (the Deep Agents comparison): the same tool names, descriptions and schemas, each call
   * forwarded through the real MCP server with a one-call operator approval, so the real server
   * still journals every write.
   */
  gateway?: boolean;
}

export interface GatewayEndpoint { url: string; token: string }

export interface Host {
  apiUrl: string;
  fixturesUrl: string;
  toolNames: string[];
  gateway?: Record<string, GatewayEndpoint>;
  close(): Promise<void>;
}

/** The production local route of services/api/src/server.ts (alias local -> keel-local). */
export function localModel(vllmToken: string): ModelClient {
  return createRouter({ local: { provider: 'openaiCompatible', endpoint: 'http://127.0.0.1:18000/v1', model: 'keel-local', apiKey: vllmToken, pricing: { inputPerMillion: 0, outputPerMillion: 0 } } });
}

/**
 * Raw model output for the runner's raw record: one JSON line per model call with what the model
 * returned (text, tool calls with their original arguments, invalid calls, usage). The kernel
 * stores an invalid call as `args: {}`, so this is the only record of what was actually sent.
 */
export function recordingModel(model: ModelClient, path: string): ModelClient {
  return {
    ...(model.localJudgeProfile ? { localJudgeProfile: model.localJudgeProfile } : {}),
    ...(model.tokenize ? { tokenize: model.tokenize.bind(model) } : {}),
    async *stream(request, opts) {
      const seen: Record<string, unknown> = {};
      let error: string | undefined;
      try {
        for await (const chunk of model.stream(request, opts)) {
          for (const key of ['text', 'toolCalls', 'invalidToolCalls', 'usage'] as const) if (chunk[key] !== undefined) seen[key] = chunk[key];
          yield chunk;
        }
      } catch (caught) {
        error = caught instanceof Error ? caught.message : String(caught);
        throw caught;
      } finally {
        appendFileSync(path, JSON.stringify({ at: new Date().toISOString(), runId: opts.run_id ?? null, callId: opts.call_id ?? null,
          messages: request.messages.length, tools: request.tools?.map(tool => tool.name) ?? [], ...seen, ...(error ? { error } : {}) }) + '\n');
      }
    },
  };
}

function resourceToken(resource: string, privateKey: KeyObject, ttlSeconds = 300): string {
  const now = Math.floor(Date.now() / 1000);
  const head = Buffer.from(JSON.stringify({ alg: 'RS256', typ: 'at+jwt' })).toString('base64url');
  const body = Buffer.from(JSON.stringify({ iss: ISSUER, aud: resource, sub: SUBJECT, client_id: 'saas-long-host', scope: 'mcp', iat: now, exp: now + ttlSeconds })).toString('base64url');
  return `${head}.${body}.${sign('RSA-SHA256', Buffer.from(`${head}.${body}`), privateKey).toString('base64url')}`;
}

type Closer = () => Promise<unknown>;

export async function startHost(options: HostOptions): Promise<Host> {
  if (options.token.length < 32) throw new Error('INVALID_HOST_TOKEN');
  const installation = options.world.github.installations[0];
  if (!installation) throw new Error('WORLD_WITHOUT_GITHUB_INSTALLATION');
  const closers: Closer[] = [];
  const close = async () => {
    // A synchronous error from one service must still allow the remaining resources to close.
    for (const closer of closers.splice(0).reverse()) await Promise.resolve().then(closer).catch(() => undefined);
  };
  try {
    const directory = await mkdtemp(join(tmpdir(), 'hfdev-a5-0-host-'));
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
    // An idle client the server closes (restart, administrator, the database stopping first at teardown: 57P01) is
    // dropped by the pool, which then emits 'error' on itself; without a listener that crashes the process. A query
    // error still rejects its own query.
    pool.on('error', () => undefined);
    closers.push(() => pool.end());
    const endpoints = (provider: string) => ({ authorize: `${origin}/oauth/${provider}/authorize`, token: `${origin}/oauth/${provider}/token`, revoke: `${origin}/oauth/${provider}/revoke` });
    const oauth = new OAuthService(new PostgresTokenStore(pool, cipher, { timeoutMs: 5000 }), [
      slack({ clientId: 'saas-long-slack', redirectUri: 'http://127.0.0.1/callback', timeoutMs: TOOL_TIMEOUT_MS, endpoints: endpoints('slack') }),
      google({ clientId: 'saas-long-google', clientType: 'desktop', redirectUri: 'http://127.0.0.1/callback', timeoutMs: TOOL_TIMEOUT_MS, endpoints: endpoints('google') }),
      salesforce({ clientId: 'saas-long-salesforce', redirectUri: 'http://127.0.0.1/callback', loginOrigin: 'https://test.salesforce.com', timeoutMs: TOOL_TIMEOUT_MS, endpoints: endpoints('salesforce') }),
    ]);
    await oauth.callback('fixture-code', (await oauth.start('slack', TENANT, ['chat:write', 'search:read'])).state);
    await oauth.callback('fixture-code', (await oauth.start('google', TENANT, GOOGLE_SCOPES)).state);
    await oauth.callback('fixture-code', (await oauth.start('salesforce', TENANT, ['api', 'id'])).state);

    const auth = { issuer: ISSUER, publicKey: resourceKeys.publicKey, subjects: { [SUBJECT]: TENANT } };
    const services: { name: string; specs: ToolSpec[] }[] = [
      { name: 'github', specs: githubTools({ appId: options.world.github.appId, privateKey: appKeys.privateKey, tenants: { [TENANT]: { installationId: installation.id, repositories: [...installation.repositories] } }, apiBase: origin, timeoutMs: TOOL_TIMEOUT_MS }) },
      { name: 'slack', specs: slackTools(oauth, { apiBase: origin, timeoutMs: TOOL_TIMEOUT_MS }) },
      { name: 'google', specs: googleTools(oauth, { gmailBase: origin + '/gmail/v1', calendarBase: origin + '/calendar/v3', identityUrl: origin + '/google/userinfo', timeoutMs: TOOL_TIMEOUT_MS }) },
      { name: 'salesforce', specs: salesforceTools(oauth, { tenants: { [TENANT]: { instanceUrl: origin, objects: ['Case'], caseStatuses: [...options.caseStatuses] } }, apiVersion: options.world.salesforce.apiVersion, timeoutMs: TOOL_TIMEOUT_MS }) },
    ];

    // C1..C4: the MCP client pool. The session's approvals reach the pool through the workload
    // factory (the same binding the write-staleness sessions test uses).
    const sessionApprovals = new AsyncLocalStorage<readonly Approval[]>();
    const clientPool = new McpClientPool();
    closers.push(() => clientPool.close());
    const bridges: BridgeOptions[] = [];
    for (const service of services) {
      const server = await startServer({ name: service.name, port: 0, auth, approvalKey, journal: new ActionJournal(pool, cipher), tools: service.specs });
      closers.push(() => server.close());
      const token = async () => resourceToken(server.url, resourceKeys.privateKey);
      await clientPool.connect({
        name: service.name, transport: { kind: 'http', url: server.url, bearer: token },
        approval: { tenantId: TENANT, authority: new ApprovalAuthority(approvalKey, server.url), approvals: () => sessionApprovals.getStore() ?? [] },
      });
      // C0: Keel's legacy loop over bridge tools built by the sessions route.
      const authority = new KernelAuthorisedAuthority(approvalKey, server.url);
      for (const spec of service.specs) bridges.push({ tenantId: TENANT, service: service.name, spec, url: server.url, token, authority, approvals: () => [] });
    }
    const pooled = await clientPool.tools();

    let gateway: Record<string, GatewayEndpoint> | undefined;
    if (options.gateway) {
      gateway = {};
      const gatewayRun = randomUUID();
      let seq = 0;
      for (const service of services) {
        const specs: ToolSpec[] = service.specs.map(spec => ({
          name: spec.name, schema: spec.schema, scopes: spec.scopes, write: false,
          ...(spec.description !== undefined ? { description: spec.description } : {}),
          async execute(args, _tenant, signal) {
            const name = `${service.name}.${spec.name}`;
            const tool = pooled.find(item => item.name === name);
            if (!tool) throw new Error('TOOL_ERROR');
            const actionKey = createHash('sha256').update(canonical([gatewayRun, ++seq, name, args])).digest('hex');
            const binding: Approval = { tenantId: TENANT, runId: gatewayRun, tool: name, actionKey, argsHash: hash(args) };
            return sessionApprovals.run(spec.write ? [binding] : [], () => tool.run(args, { ...binding, signal }));
          },
        }));
        const server = await startServer({ name: `${service.name}-gateway`, port: 0, auth, approvalKey: randomBytes(32), journal: new ActionJournal(pool, cipher), tools: specs });
        closers.push(() => server.close());
        gateway[service.name] = { url: server.url, token: resourceToken(server.url, resourceKeys.privateKey, 12 * 3600) };
      }
    }

    const store = new PostgresStore(options.databaseUrl);
    closers.push(() => closeSessionPools());
    const sessions = createSessionsApp({
      model: options.model, token: options.token, store, tenantId: TENANT, rootLoopBudget: options.budget ?? SAAS_LONG_BUDGET,
      tools: pooled,
      bridges,
      workload(input) {
        const tools = input.tools.map(tool => ({ ...tool, run: (args: unknown, ctx: Parameters<Tool['run']>[1]) => sessionApprovals.run(input.approvals, () => tool.run(args, ctx)) }));
        return { tools, extensions: [] };
      },
    });

    const route = async (request: Request): Promise<Response> => {
      const path = new URL(request.url).pathname;
      if (path === '/v1/sessions' || path.startsWith('/v1/sessions/')) return sessions.fetch(request);
      const bench = /^\/bench\/runs\/([^/]+)$/.exec(path);
      if (bench && request.method === 'GET') {
        if (request.headers.get('authorization') !== `Bearer ${options.token}`) return Response.json({ error: 'UNAUTHORIZED' }, { status: 401 });
        const full = new URL(request.url).searchParams.get('full') === '1';
        return Response.json(full ? await transcript(pool, bench[1]!) : await describeRun(pool, bench[1]!));
      }
      return Response.json({ error: 'NOT_FOUND' }, { status: 404 });
    };
    const server = createServer((req, res) => void serveNode(req, res, route));
    server.listen(options.port ?? 0, '127.0.0.1');
    await once(server, 'listening');
    closers.push(() => new Promise<void>(resolve => { server.closeAllConnections(); server.close(() => resolve()); }));
    const port = (server.address() as AddressInfo).port;
    return {
      apiUrl: `http://127.0.0.1:${port}`,
      fixturesUrl: origin,
      toolNames: pooled.map(tool => tool.name).sort(),
      ...(gateway ? { gateway } : {}),
      close,
    };
  } catch (error) {
    await close();
    throw error;
  }
}

/** Node http to Fetch: the sessions route is a Fetch handler (Hono app). */
async function serveNode(req: IncomingMessage, res: ServerResponse, route: (request: Request) => Promise<Response>) {
  try {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(Buffer.from(chunk as Uint8Array));
    const headers = new Headers();
    for (const [name, value] of Object.entries(req.headers)) {
      if (typeof value === 'string') headers.set(name, value);
      else if (Array.isArray(value)) for (const item of value) headers.append(name, item);
    }
    const hasBody = req.method !== 'GET' && req.method !== 'HEAD' && chunks.length > 0;
    const response = await route(new Request(`http://127.0.0.1${req.url ?? '/'}`, { method: req.method ?? 'GET', headers, ...(hasBody ? { body: Buffer.concat(chunks) } : {}) }));
    const outgoing: Record<string, string> = {};
    response.headers.forEach((value, name) => { outgoing[name] = value; });
    res.writeHead(response.status, outgoing);
    const reader = response.body?.getReader();
    if (reader) {
      for (let next = await reader.read(); !next.done; next = await reader.read()) res.write(next.value);
    }
    res.end();
  } catch {
    if (!res.headersSent) res.writeHead(500, { 'content-type': 'application/json' });
    res.end('{"error":"INTERNAL_ERROR"}');
  }
}

/**
 * C0's legacy loop authorises every call before it runs the tool (a write only with the human
 * approval it was resumed with), but it has no workload hook to hand those approvals to a bridge.
 * The bridge builds its binding from the tool context of that authorised call, so the C0 bridge
 * authority approves exactly that binding.
 */
class KernelAuthorisedAuthority extends ApprovalAuthority {
  override issue(binding: Approval, args: unknown, _approvals: readonly Approval[], guard?: Guard, permit?: PolicyAuthorization): Promise<string> {
    return super.issue(binding, args, [binding], guard, permit);
  }
}

interface Delivery { callId?: string; accounting?: { status?: string; usage?: { input?: number; output?: number } } }
interface Pending { hooked?: string; name?: string }

/** Read-only view for the runner: why a run paused, and every model call of the run family. */
export async function describeRun(pool: Pool, id: string) {
  if (!/^[0-9a-f-]{36}$/i.test(id)) return { error: 'NOT_FOUND' };
  const rows = await pool.query<{ id: string; parent_run_id: string | null; status: string; profile: string | null; profile_sha256: string | null; budget_json: Record<string, unknown> }>(
    `WITH RECURSIVE family AS (
       SELECT id, parent_run_id, status, profile, profile_sha256, budget_json FROM runs WHERE id = $1
       UNION ALL
       SELECT r.id, r.parent_run_id, r.status, r.profile, r.profile_sha256, r.budget_json FROM runs r JOIN family f ON r.parent_run_id = f.id)
     SELECT * FROM family`, [id.toLowerCase()]);
  const root = rows.rows.find(row => row.id === id.toLowerCase());
  if (!root) return { error: 'NOT_FOUND' };
  const budget = root.budget_json;
  const result = budget.result as { approval?: unknown; errorCode?: string } | undefined;
  const pending = Array.isArray(budget.pending) ? budget.pending as Pending[] : [];
  // An unknown outcome (ACTION_UNKNOWN) comes first: for an external call it carries that call's approval binding,
  // but it is not a side-effect confirmation. Resuming it with an approval reruns the call, and a call that fails
  // the same way pauses again, so it is 'other' (a person reconciles it; spec 0.10 rule 4), except on spawn_agent.
  // subagent: the run waits on a spawn_agent call whose child has not settled (the child waits for approval or
  // is still running); the client handles the child, then resumes this run, which reattaches by spawn key.
  const pause = root.status !== 'NEEDS_APPROVAL' ? null
    : result?.errorCode === 'ACTION_UNKNOWN' ? (pending[0]?.name === 'spawn_agent' ? 'subagent' : 'other')
      : result?.approval ? 'approval'
        : pending.some(call => call.hooked === 'ask') ? 'guard_ask'
          : 'other';
  return {
    runId: root.id, status: root.status, profile: root.profile, profileSha256: root.profile_sha256, pause, errorCode: result?.errorCode ?? null,
    family: rows.rows.map(row => ({
      runId: row.id, parentRunId: row.parent_run_id, status: row.status,
      used: row.budget_json.used ?? null,
      limits: row.budget_json.limits ?? null,
      deliveries: (Array.isArray(row.budget_json.deliveries) ? row.budget_json.deliveries as Delivery[] : []).map(d => ({
        callId: d.callId ?? null, status: d.accounting?.status ?? null,
        input: d.accounting?.usage?.input ?? null, output: d.accounting?.usage?.output ?? null,
      })),
    })),
  };
}

/**
 * The raw record of a run family for the runner's raw output: checkpoints, run events, actions, and
 * each compaction-unfit record (written when not even an empty verbatim tail fits the model window).
 */
export async function transcript(pool: Pool, id: string) {
  if (!/^[0-9a-f-]{36}$/i.test(id)) return { error: 'NOT_FOUND' };
  const runs = await pool.query(
    `WITH RECURSIVE family AS (
       SELECT id, parent_run_id FROM runs WHERE id = $1
       UNION ALL
       SELECT r.id, r.parent_run_id FROM runs r JOIN family f ON r.parent_run_id = f.id)
     SELECT r.id, r.parent_run_id, r.status, r.agent, r.mode, r.profile, r.profile_sha256, r.created_at, r.budget_json
       FROM runs r JOIN family USING (id) ORDER BY r.created_at, r.id`, [id.toLowerCase()]);
  const ids = runs.rows.map(row => row.id as string);
  const events = await pool.query('SELECT run_id, seq, type, payload_json FROM run_events WHERE run_id = ANY($1::uuid[]) ORDER BY run_id, seq', [ids]);
  const actions = await pool.query('SELECT action_key, run_id, tool, status FROM actions WHERE run_id = ANY($1::uuid[]) ORDER BY run_id, action_key', [ids]);
  const unfit = await pool.query<{ run_id: string; sha256: string; content: Buffer }>(
    `SELECT r.run_id, a.sha256, a.content FROM run_artifacts r JOIN artifacts a ON a.sha256 = r.sha256
      WHERE r.run_id = ANY($1::uuid[]) AND a.media_type = $2 ORDER BY r.run_id, a.sha256`, [ids, COMPACTION_UNFIT_MEDIA_TYPE]);
  const compactionUnfit = unfit.rows.map(row => ({ runId: row.run_id, sha256: row.sha256, record: parsed(row.content.toString('utf8')) }));
  return { runs: runs.rows, events: events.rows, actions: actions.rows, compactionUnfit };
}

function parsed(text: string): unknown {
  try { return JSON.parse(text); } catch { return text; }
}

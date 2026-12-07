import { randomBytes } from 'node:crypto';
import { promises as fs } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { Pool } from 'pg';
import { createPostgresArtifactStore } from 'context/artifacts';
import { createEvidenceRegistry } from 'context/evidence';
import { contextExtension } from 'context/tools';
import { TokenCipher, OAuthService, PostgresTokenStore, google as googleProvider, salesforce as salesforceProvider } from '../../../packages/oauth/src/index.js';
import { startServer } from '../../../packages/mcp-servers/common/src/server.js';
import { ActionJournal } from '../../../packages/mcp-servers/common/src/journal.js';
import { ApprovalAuthority } from '../../../packages/mcp-servers/common/src/approval.js';
import { McpClientPool } from '../../../packages/mcp-servers/common/src/clientPool.js';
import { authConfig, jwt } from '../../../packages/mcp-servers/common/test/helpers.js';
import { googleTools } from '../../../packages/mcp-servers/google/src/index.js';
import { salesforceTools } from '../../../packages/mcp-servers/salesforce/src/index.js';
import { createHarness, loadProfile } from 'runtime/kernel';
import { PostgresStore } from 'runtime/store';
import type { Approval, RunResult, Task } from 'runtime/types';
import type { ModelClient } from 'models/types';
import { createRace } from '../../common/race.js';
import { forcedCompaction } from '../../common/forcedCompaction.js';
import { createSaasStaleness } from '../../common/saasStaleness.js';

const CASE_ID = '500000000000001AAA';
const CASE_URI = `sfdc://Case/${CASE_ID}`;
const SOQL = `SELECT Status FROM Case WHERE Id = '${CASE_ID}'`;

interface Input {
  dbUrl: string;
  fixtureUrl: string;
  keyFile: string;
  runId: string;
  raceDir: string;
  arm: string;
  phase: 'run' | 'resume';
  kill: 'k1' | 'k2' | 'k3' | 'k4' | 'k5' | 'k6' | 'none';
}

const input = JSON.parse(await readFile(process.argv[2]!, 'utf8')) as Input;

// The race journal and the committed rename import live bindings. Patch the
// builtin, then refresh the ESM exports, before either module writes.
if (input.phase === 'run' && (input.kill === 'k1' || input.kill === 'k6')) {
  const event = input.kill === 'k1' ? 'forced_compaction_requested' : 'forced_compaction_committed';
  const append = fs.appendFile;
  fs.appendFile = async (path, data, options) => {
    if (typeof path === 'string' && path.endsWith('/race-events.jsonl') && typeof data === 'string') {
      try {
        const row = JSON.parse(data) as { event?: string };
        if (row.event === event) {
          process.kill(process.pid, 'SIGKILL');
          return;
        }
      } catch { /* a repair write is not the event line */ }
    }
    await append(path, data, options);
  };
}
if (input.phase === 'run' && input.kill === 'k5') {
  const rename = fs.rename;
  fs.rename = async (source, target) => {
    if (typeof target === 'string' && target.endsWith('/forced-compaction-committed.json')) {
      process.kill(process.pid, 'SIGKILL');
      return;
    }
    await rename(source, target);
  };
}
syncBuiltinESMExports();

const task: Task = { tenantId: 'tenant-a', input: 'update the case', model: 'local', capabilities: ['salesforce', 'google'] };
const approvals: Approval[] = [];

const model: ModelClient = {
  async *stream(request, opts) {
    const compact = (opts?.call_id ?? '').includes(':compact:') || (request.tools?.length ?? 0) === 0;
    if (compact) {
      if (input.phase === 'run' && input.kill === 'k2') {
        process.kill(process.pid, 'SIGKILL');
        return;
      }
      yield { text: 'compacted' };
      return;
    }
    const summarized = request.messages.some(message => message.role === 'user' && message.content.includes('<holdfast-summary'));
    if (request.messages.some(message => message.toolCallId === 'write')) yield { text: 'done' };
    else if (summarized || request.messages.some(message => message.toolCallId === 'read')) {
      yield { text: 'write', toolCalls: [{ id: 'write', name: 'salesforce.update_case_status', args: { case_id: CASE_ID, status: 'Closed' } }] };
    } else {
      yield { text: 'read', toolCalls: [{ id: 'read', name: 'salesforce.query', args: { soql: SOQL } }] };
    }
  },
};

async function drive(harness: ReturnType<typeof createHarness>, runId: string): Promise<RunResult> {
  let result = input.phase === 'resume' ? await harness.resume(runId) : await harness.run(runId, task);
  for (let guard = 0; guard < 8 && result.status === 'NEEDS_APPROVAL' && result.errorCode === 'APPROVAL_REQUIRED' && result.approval; guard += 1) {
    approvals.push(result.approval);
    result = await harness.resume(runId);
  }
  return result;
}

const servers: { close(): Promise<void> }[] = [];
const clientPool = new McpClientPool();
const pool = new Pool({ connectionString: input.dbUrl, connectionTimeoutMillis: 3000 });

try {
  // Tokens are already in Postgres. A second callback would rotate them out from under the parent.
  const cipher = await TokenCipher.fromKeyFile(input.keyFile);
  const origin = input.fixtureUrl;
  const oauth = new OAuthService(new PostgresTokenStore(pool, cipher, { timeoutMs: 1000 }), [
    googleProvider({ clientId: 'fixture-google', clientType: 'desktop', redirectUri: 'http://127.0.0.1/callback', timeoutMs: 3000, endpoints: { authorize: origin + '/oauth/google/authorize', token: origin + '/oauth/google/token', revoke: origin + '/oauth/google/revoke' } }),
    salesforceProvider({ clientId: 'fixture-sf', redirectUri: 'http://127.0.0.1/callback', loginOrigin: 'https://test.salesforce.com', timeoutMs: 3000, endpoints: { authorize: origin + '/oauth/salesforce/authorize', token: origin + '/oauth/salesforce/token', revoke: origin + '/oauth/salesforce/revoke' } }),
  ]);
  const journal = () => new ActionJournal(pool, cipher);
  const approvalKey = randomBytes(32);
  const googleServer = await startServer({ name: 'google', port: 0, auth: authConfig, approvalKey, journal: journal(), tools: googleTools(oauth, { gmailBase: origin + '/gmail/v1', calendarBase: origin + '/calendar/v3', identityUrl: origin + '/google/userinfo', timeoutMs: 3000 }) });
  const salesforceServer = await startServer({ name: 'salesforce', port: 0, auth: authConfig, approvalKey, journal: journal(), tools: salesforceTools(oauth, { tenants: { 'tenant-a': { instanceUrl: origin, objects: ['Case'], caseStatuses: ['New', 'Closed', 'Working'] } }, apiVersion: 'v66.0', timeoutMs: 3000 }) });
  servers.push(googleServer, salesforceServer);
  const salesforceAuth = new ApprovalAuthority(approvalKey, salesforceServer.url);
  const bearer = (url: string) => async () => jwt(url);
  const slot = (name: string, url: string, authority: ApprovalAuthority) => clientPool.connect({
    name, transport: { kind: 'http', url, bearer: bearer(url) },
    approval: { tenantId: 'tenant-a', authority, approvals: () => approvals },
  });
  await slot('google', googleServer.url, new ApprovalAuthority(approvalKey, googleServer.url));
  await slot('salesforce', salesforceServer.url, salesforceAuth);
  const mcpTools = await clientPool.tools();
  const registry = createEvidenceRegistry(pool);
  const profile = await loadProfile(input.arm);
  const race = await createRace(CASE_URI, 'iii', { runId: input.runId, dir: input.raceDir }, async () => ({
    plane: 'fixtures', origin, mutation: { Status: 'Competitor', Subject: 'Competing writer was here' },
  }));
  const callback = forcedCompaction({ race, registry, runId: input.runId });
  const trial = createSaasStaleness({ profile, runId: input.runId, registry, race, origin, tools: mcpTools });
  const harness = createHarness({
    profile, model, store: new PostgresStore(input.dbUrl), tools: trial.tools, approvals: () => approvals,
    extensions: [
      { name: 'test-guard', hooks: [{ name: 'all-prov', events: ['PreTool'], async run() { return { kind: 'allow' }; } }] },
      contextExtension({
        mode: profile.context, offload: profile.offload, store: createPostgresArtifactStore(input.dbUrl), evidence: registry,
        ...(callback ? { requestCompaction: callback } : {}),
      }, model),
      trial.extension,
    ],
  });
  const result = await drive(harness, input.runId);
  process.stdout.write(JSON.stringify({ status: result.status, errorCode: result.errorCode ?? null }) + '\n');
  if (result.status !== 'DONE') process.exitCode = 1;
} finally {
  await clientPool.close().catch(() => undefined);
  for (const server of servers) await server.close().catch(() => undefined);
  await pool.end().catch(() => undefined);
}

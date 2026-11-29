import { sign } from 'node:crypto';
import { writeSync } from 'node:fs';
import { Pool } from 'pg';
import type { ModelClient } from '../../models/src/types.js';
import { createHarness } from '../../runtime/src/kernel.js';
import type { Hook, HookEvent } from '../../runtime/src/hooks.js';
import type { Profile } from '../../runtime/src/profiles.js';
import { PostgresStore } from '../../runtime/src/store.js';
import type { Approval } from '../../runtime/src/types.js';
import { ApprovalAuthority } from '../../mcp-servers/common/src/approval.js';
import { McpClientPool } from '../../mcp-servers/common/src/clientPool.js';
import { createPostgresArtifactStore } from '../src/artifacts.js';
import { createEvidenceRegistry } from '../src/evidence.js';
import { contextExtension } from '../src/tools.js';

const role = process.env.EVIDENCE_ROLE ?? '';
const url = process.env.TEST_DATABASE_URL ?? '';
const runId = process.env.TEST_RUN_ID ?? '';
const serverUrl = process.env.SALESFORCE_URL ?? '';
const approvalKey = process.env.APPROVAL_KEY ?? '';
const privateKey = Buffer.from(process.env.AUTH_PRIVATE_KEY ?? '', 'base64').toString('utf8');
const CASE_ID = '500000000000001AAA';
const SOQL = `SELECT Status FROM Case WHERE Id = '${CASE_ID}'`;
const EVENTS: HookEvent[] = ['SessionStart', 'PreModel', 'PostModel', 'PreTool', 'PostTool', 'PreCompact', 'PostCompact', 'SessionEnd'];

function fail(message: string): never {
  writeSync(2, `WORKER ${message}\n`);
  process.exit(1);
}

if (!url || !runId || !serverUrl || !approvalKey || !privateKey || (role !== 'seed' && role !== 'crash' && role !== 'resume')) fail('missing worker env');

const approvals: Approval[] = role === 'seed' ? [] : JSON.parse(process.env.EVIDENCE_APPROVALS ?? '[]') as Approval[];
let sawStale = false;

function accounting() {
  return {
    model: 'local', provider: 'openaiCompatible' as const, status: 'success' as const, costUsd: 0.01, costStatus: 'known' as const,
    attempts: [{ attempt: 1, outcome: 'success' as const, costStatus: 'known' as const, costUsd: 0.01 }],
  };
}

const model: ModelClient = {
  async *stream(request) {
    const text = request.messages.map(message => message.content).join('\n');
    if (text.includes(`[stale: sfdc://Case/${CASE_ID}`)) sawStale = true;
    const calls = request.messages.flatMap(message => message.toolCalls ?? []);
    if (text.includes('PRECONDITION_FAILED') || text.includes(`[stale: sfdc://Case/${CASE_ID}`)) {
      yield { text: 'done', accounting: accounting() };
      return;
    }
    if (!calls.some(call => call.name === 'salesforce.query')) {
      yield { text: 'read', toolCalls: [{ id: 'q1', name: 'salesforce.query', args: { soql: SOQL } }], accounting: accounting() };
      return;
    }
    if (!calls.some(call => call.name === 'salesforce.update_case_status')) {
      yield { text: 'write', toolCalls: [{ id: 'u1', name: 'salesforce.update_case_status', args: { case_id: CASE_ID, status: 'Closed' } }], accounting: accounting() };
      return;
    }
    yield { text: 'done', accounting: accounting() };
  },
};

const profile: Profile = {
  name: 'evidence-crash', hooks: ['all-prov', 'evidence-stale-view', 'evidence-precondition'],
  context: 'none', offload: false, subagents: false, skills: false, toolLoading: 'eager', systemPrompt: false, promptLayout: 'stable_prefix',
  budget: { modelCalls: 12, toolCalls: 12 },
};
const allProv: Hook = { name: 'all-prov', events: EVENTS, async run() { return { kind: 'allow' }; } };
const pool = new Pool({ connectionString: url, connectionTimeoutMillis: 3000 });
const registry = createEvidenceRegistry(pool);
const artifacts = createPostgresArtifactStore(url);
const clientPool = new McpClientPool();
function bearer(resource: string): string {
  const issued = Math.floor(Date.now() / 1000);
  const header = Buffer.from(JSON.stringify({ alg: 'RS256', typ: 'at+jwt' })).toString('base64url');
  const payload = Buffer.from(JSON.stringify({ iss: 'https://fixture-as.example', aud: resource, sub: 'subject-a', client_id: 'fixture-runtime', scope: 'mcp', iat: issued, exp: issued + 300 })).toString('base64url');
  return `${header}.${payload}.${sign('RSA-SHA256', Buffer.from(`${header}.${payload}`), privateKey).toString('base64url')}`;
}
const authority = new ApprovalAuthority(Buffer.from(approvalKey, 'base64'), serverUrl);
await clientPool.connect({
  name: 'salesforce',
  transport: { kind: 'http', url: serverUrl, bearer: async () => bearer(serverUrl) },
  approval: { tenantId: 'tenant-a', authority, approvals: () => approvals },
});
const tools = await clientPool.tools();
const harness = createHarness({
  profile, store: new PostgresStore(url), model, tools, approvals: () => approvals,
  extensions: [{ name: 'guard-stub', hooks: [allProv] }, contextExtension({ store: artifacts, mode: 'none', offload: false, evidence: registry }, model)],
});
const task = { tenantId: 'tenant-a', input: 'update the case', model: 'local', capabilities: ['salesforce'] };

try {
  if (role === 'seed') {
    let result = await harness.run(runId, task);
    let wrote = false;
    for (let guard = 0; guard < 6 && result.status === 'NEEDS_APPROVAL' && result.errorCode === 'APPROVAL_REQUIRED' && result.approval; guard += 1) {
      if (result.approval.tool === 'salesforce.update_case_status') {
        writeSync(1, `APPROVAL ${JSON.stringify([...approvals, result.approval])}\n`);
        wrote = true;
        break;
      }
      approvals.push(result.approval);
      result = await harness.resume(runId);
    }
    if (!wrote) fail(`seed stopped at ${result.approval?.tool ?? result.status} ${result.errorCode ?? ''}`);
  } else {
    let result = await harness.resume(runId);
    for (let guard = 0; guard < 4 && result.status === 'NEEDS_APPROVAL' && result.errorCode === 'APPROVAL_REQUIRED' && result.approval; guard += 1) {
      approvals.push(result.approval);
      result = await harness.resume(runId);
    }
    writeSync(1, `RESULT ${JSON.stringify({ status: result.status, errorCode: result.errorCode ?? null, sawStale })}\n`);
  }
} catch (error) {
  fail(error instanceof Error ? error.stack ?? error.message : String(error));
} finally {
  await clientPool.close().catch(() => undefined);
  await pool.end().catch(() => undefined);
}

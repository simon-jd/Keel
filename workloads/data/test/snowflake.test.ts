// B4.2: Snowflake-managed MCP server with background runs, against a local stand-in that speaks the managed
// server's wire format (tools only, SSE replies, background handles polled with the supplementary tools).
// The same client runs against the real account in snowflake.real.test.ts (HOLDFAST_REAL_SNOWFLAKE=1).
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { McpClientPool } from 'mcp-common/clientPool';
import { redact, runInBackground } from '../snowflake/backgroundRun.js';
import { median } from '../snowflake/sample.js';
import { snowflakeMcpUrl, snowflakeServer } from '../snowflake/server.js';
import { FAKE_AGENT_TOOL, FAKE_TOKEN, fakeSnowflake, type FakeSnowflake } from './fixtures/fakeSnowflakeMcp.js';
import { database, sql } from './support.js';

const WORKER = fileURLToPath(new URL('./snowflakeWorker.ts', import.meta.url));
const CWD = fileURLToPath(new URL('..', import.meta.url));

type Row = { kind: string; server: string; tool: string; task_id: string; status: string; result_json: Record<string, unknown> | null };

let db: { url: string; close(): Promise<void> };
const fakes: FakeSnowflake[] = [];
const pools: McpClientPool[] = [];

beforeAll(async () => { db = await database(); });
afterAll(async () => {
  for (const pool of pools) await pool.close().catch(() => undefined);
  for (const fake of fakes) await fake.close().catch(() => undefined);
  await db?.close();
});

async function newRun(): Promise<string> {
  const [row] = await sql<{ id: string }>(db.url, `INSERT INTO runs (tenant_id, status, budget_json) VALUES ('snowflake-test', 'RUNNING', '{}') RETURNING id`);
  return row!.id;
}
async function handleRow(runId: string, callId: string): Promise<Row | undefined> {
  const rows = await sql<Row>(db.url, 'SELECT kind, server, tool, task_id, status, result_json FROM mcp_tasks WHERE run_id = $1 AND call_id = $2', [runId, callId]);
  return rows[0];
}
async function stand(opts: { completeAfterPolls?: number } = {}): Promise<FakeSnowflake> {
  const fake = await fakeSnowflake(opts); fakes.push(fake); return fake;
}
async function connect(fake: FakeSnowflake): Promise<{ pool: McpClientPool; protocolVersion: string }> {
  const pool = new McpClientPool(); pools.push(pool);
  const { protocolVersion } = await pool.connect(snowflakeServer({ url: fake.url, token: async () => FAKE_TOKEN }));
  return { pool, protocolVersion };
}
function child(env: Record<string, string>, killWhen?: (stdout: string) => boolean) {
  return new Promise<{ code: number | null; signal: NodeJS.Signals | null; stdout: string; stderr: string }>((resolve) => {
    const proc = spawn(process.execPath, ['--import', 'tsx', WORKER], { cwd: CWD, env: { ...process.env, ...env }, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = ''; let stderr = '';
    proc.stdout.on('data', (d: Buffer) => { stdout += d.toString(); if (killWhen?.(stdout)) proc.kill('SIGKILL'); });
    proc.stderr.on('data', (d: Buffer) => { stderr += d.toString(); });
    const timer = setTimeout(() => proc.kill('SIGKILL'), 60_000);
    proc.on('exit', (code, signal) => { clearTimeout(timer); resolve({ code, signal, stdout, stderr }); });
  });
}

describe('Snowflake managed MCP: background runs (local stand-in)', () => {
  it('protocol negotiates 2025-11-25', async () => {
    const fake = await stand();
    const { pool, protocolVersion } = await connect(fake);
    expect(protocolVersion).toBe('2025-11-25');
    expect(fake.initializeVersions).toEqual(['2025-11-25']);
    const tools = await pool.describe('snowflake', FAKE_AGENT_TOOL);
    expect(tools.sideEffect).toBe(false);  // setup.sql annotates the agent tool readOnlyHint: true
    expect(fake.unauthorized).toBe(0);
  });

  it('builds the managed endpoint with hyphens in the account host', () => {
    expect(snowflakeMcpUrl('MYORG-MYACCT1', 'HOLDFAST_B42', 'PUBLIC', 'HOLDFAST_LCA_MCP'))
      .toBe('https://myorg-myacct1.snowflakecomputing.com/api/v2/databases/HOLDFAST_B42/schemas/PUBLIC/mcp-servers/HOLDFAST_LCA_MCP');
    expect(snowflakeMcpUrl('my_org-my_acct', 'DB', 'S', 'M')).toMatch(/^https:\/\/my-org-my-acct\.snowflakecomputing\.com\//);
    expect(() => snowflakeMcpUrl('evil.example/x', 'DB', 'S', 'M')).toThrow('SNOWFLAKE_ACCOUNT_INVALID');
  });

  it('a background run handle is persisted, then polled to completion', async () => {
    const fake = await stand({ completeAfterPolls: 3 });
    const { pool } = await connect(fake);
    const runId = await newRun();
    // Read mcp_tasks when the first status poll reaches the server, before it is answered.
    let atFirstPoll: Row | undefined;
    fake.onStatusPoll = async (run) => { if (run.statusPolls === 1) atFirstPoll = await handleRow(runId, 'call-1'); };
    const result = await runInBackground({
      url: db.url, pool, server: 'snowflake', runId, callId: 'call-1', agentTool: FAKE_AGENT_TOOL,
      text: 'Which employer filed the most certified cases in FY2025?', signal: new AbortController().signal, pollMs: 10,
    });
    expect(fake.agentStarts).toHaveLength(1);
    const started = fake.agentStarts[0]!;
    // The handle was in mcp_tasks before the first status poll returned.
    expect(atFirstPoll).toMatchObject({ kind: 'vendor_handle', server: 'snowflake', tool: FAKE_AGENT_TOOL, task_id: started.runId, status: 'running' });
    expect(result).toMatchObject({ vendorRunId: started.runId, status: 'completed', issued: 1, duplicateRuns: 0, resumed: false, error: null });
    expect(JSON.stringify(result.answer)).toContain('answer to: Which employer filed the most certified cases in FY2025?');
    expect(started.statusPolls).toBe(3);
    expect(started.resultReads).toBe(1);
    const row = await handleRow(runId, 'call-1');
    expect(row).toMatchObject({ kind: 'vendor_handle', task_id: started.runId, status: 'completed' });
    expect(row!.result_json).toMatchObject({ issued: 1, duplicate_runs: 0 });
    // A finished call returns the stored outcome without touching Snowflake again.
    const again = await runInBackground({ url: db.url, pool, server: 'snowflake', runId, callId: 'call-1', agentTool: FAKE_AGENT_TOOL, text: 'Which employer filed the most certified cases in FY2025?', signal: new AbortController().signal, pollMs: 10 });
    expect(again).toMatchObject({ vendorRunId: started.runId, status: 'completed', resumed: true });
    expect(fake.agentStarts).toHaveLength(1);
    expect(started.statusPolls).toBe(3);
    expect(started.resultReads).toBe(1);
  });

  it('SIGKILL while polling resumes without a second agent run', async () => {
    const fake = await stand();
    const runId = await newRun();
    const text = 'Median annual wage for software developers in Washington?';
    const env = { SF_URL: fake.url, SF_TOKEN: FAKE_TOKEN, SF_DB_URL: db.url, SF_RUN_ID: runId, SF_CALL_ID: 'call-kill', SF_AGENT_TOOL: FAKE_AGENT_TOOL, SF_TEXT: text };
    // A real child process is SIGKILLed after its second status poll; the run is still in progress.
    const killed = await child(env, out => /POLL in_progress 2\n/.test(out));
    expect(killed.signal, killed.stderr).toBe('SIGKILL');
    expect(killed.stdout).not.toContain('RESULT');
    expect(fake.agentStarts).toHaveLength(1);
    const started = fake.agentStarts[0]!;
    expect(await handleRow(runId, 'call-kill')).toMatchObject({ task_id: started.runId, status: 'running' });
    fake.complete(started.runId);
    // A fresh process resumes from mcp_tasks: it polls the stored handle and never calls the agent again.
    const resumed = await child(env);
    expect(resumed.code, resumed.stderr).toBe(0);
    const result = JSON.parse(resumed.stdout.split('RESULT ')[1]!) as Record<string, unknown>;
    expect(result).toMatchObject({ vendorRunId: started.runId, status: 'completed', resumed: true, issued: 1, duplicateRuns: 0 });
    expect(fake.agentStarts).toHaveLength(1);
    expect(started.resultReads).toBe(1);
    expect(await handleRow(runId, 'call-kill')).toMatchObject({ task_id: started.runId, status: 'completed' });
  });

  it('reply lost before the handle is persisted: the run is re-issued once and counted as a duplicate run', async () => {
    const fake = await stand({ completeAfterPolls: 1 });
    const { pool } = await connect(fake);
    const runId = await newRun();
    fake.dropStartReplies = 1;
    const result = await runInBackground({ url: db.url, pool, server: 'snowflake', runId, callId: 'call-lost', agentTool: FAKE_AGENT_TOOL, text: 'Certification rate by state?', signal: new AbortController().signal, pollMs: 10 });
    expect(fake.agentStarts).toHaveLength(2);
    const [lost, kept] = fake.agentStarts;
    expect(result).toMatchObject({ vendorRunId: kept!.runId, status: 'completed', issued: 2, duplicateRuns: 1 });
    expect(lost!.statusPolls).toBe(0);
    const row = await handleRow(runId, 'call-lost');
    expect(row).toMatchObject({ task_id: kept!.runId, status: 'completed' });
    expect(row!.result_json).toMatchObject({ issued: 2, duplicate_runs: 1 });
  });

  it('a second lost reply is not re-issued again: the call fails with the duplicate recorded', async () => {
    const fake = await stand({ completeAfterPolls: 1 });
    const { pool } = await connect(fake);
    const runId = await newRun();
    fake.dropStartReplies = 2;
    const result = await runInBackground({ url: db.url, pool, server: 'snowflake', runId, callId: 'call-lost2', agentTool: FAKE_AGENT_TOOL, text: 'Top occupations?', signal: new AbortController().signal, pollMs: 10 });
    expect(fake.agentStarts).toHaveLength(2);
    expect(result).toMatchObject({ vendorRunId: null, status: 'failed', error: 'HANDLE_LOST', issued: 2, duplicateRuns: 1 });
    expect(await handleRow(runId, 'call-lost2')).toMatchObject({ status: 'failed', task_id: '' });
    // Asking again does not issue a third run.
    const again = await runInBackground({ url: db.url, pool, server: 'snowflake', runId, callId: 'call-lost2', agentTool: FAKE_AGENT_TOOL, text: 'Top occupations?', signal: new AbortController().signal, pollMs: 10 });
    expect(again).toMatchObject({ status: 'failed', error: 'HANDLE_LOST', resumed: true });
    expect(fake.agentStarts).toHaveLength(2);
  });

  for (const rejectWith of ['tool', 'rpc'] as const) {
    it(`a start refused by Snowflake (${rejectWith} error) fails at once: no re-issue, no duplicate, the reason is kept`, async () => {
      const fake = await stand({ completeAfterPolls: 1 });
      const { pool } = await connect(fake);
      const runId = await newRun();
      fake.rejectStarts = 2; fake.rejectWith = rejectWith;
      const callId = `call-refused-${rejectWith}`;
      const result = await runInBackground({ url: db.url, pool, server: 'snowflake', runId, callId, agentTool: FAKE_AGENT_TOOL, text: 'Refused?', signal: new AbortController().signal, pollMs: 10 });
      expect(fake.rejectedStarts).toBe(1);
      expect(fake.agentStarts).toHaveLength(0);
      expect(result).toMatchObject({ vendorRunId: null, status: 'failed', issued: 1, duplicateRuns: 0, polls: 0 });
      expect(result.error).toMatch(/^VENDOR_REJECTED: .*suspended by resource monitor HOLDFAST_RM/);
      const row = await handleRow(runId, callId);
      expect(row).toMatchObject({ status: 'failed', task_id: '' });
      expect(row!.result_json).toMatchObject({ issued: 1, duplicate_runs: 0 });
      expect(String(row!.result_json!['error'])).toContain('suspended by resource monitor');
      // Asking again returns the stored refusal without another call.
      const again = await runInBackground({ url: db.url, pool, server: 'snowflake', runId, callId, agentTool: FAKE_AGENT_TOOL, text: 'Refused?', signal: new AbortController().signal, pollMs: 10 });
      expect(again).toMatchObject({ status: 'failed', issued: 1, duplicateRuns: 0, resumed: true });
      expect(fake.rejectedStarts).toBe(1);
      expect(fake.agentStarts).toHaveLength(0);
    });
  }

  it('a lost reply keeps the transport error on the handle row', async () => {
    const fake = await stand({ completeAfterPolls: 1 });
    const { pool } = await connect(fake);
    const runId = await newRun();
    fake.dropStartReplies = 2;
    const result = await runInBackground({ url: db.url, pool, server: 'snowflake', runId, callId: 'call-lost-why', agentTool: FAKE_AGENT_TOOL, text: 'Why lost?', signal: new AbortController().signal, pollMs: 10 });
    expect(result).toMatchObject({ status: 'failed', error: 'HANDLE_LOST', issued: 2, duplicateRuns: 1 });
    const row = await handleRow(runId, 'call-lost-why');
    expect(String(row!.result_json!['last_error'])).toMatch(/^MCP_CALL_FAILED: /);
  });

  it('the sample latency median is the standard median', () => {
    expect(median([10488, 10669, 10695, 11770, 11979, 12860, 14328, 17836, 19636, 20868])).toBe(12419.5);
    expect(median([3, 5, 9])).toBe(5);
  });

  it('vendor text kept on a row has bearer values and token-like strings removed', () => {
    const jwt = 'eyJhbGciOiJSUzI1NiJ9.eyJzdWIiOiJ4In0.c2lnbmF0dXJl';
    const out = redact(`denied: Bearer abc.def token=${'Q'.repeat(48)} jwt ${jwt} ${'x'.repeat(900)}`);
    expect(out).not.toContain('abc.def');
    expect(out).not.toContain('Q'.repeat(48));
    expect(out).not.toContain(jwt);
    expect(out.length).toBeLessThanOrEqual(500);
  });

  it('a stored handle is bound to its question: another text under the same call id is refused', async () => {
    const fake = await stand({ completeAfterPolls: 1 });
    const { pool } = await connect(fake);
    const runId = await newRun();
    await runInBackground({ url: db.url, pool, server: 'snowflake', runId, callId: 'call-bound', agentTool: FAKE_AGENT_TOOL, text: 'Question A', signal: new AbortController().signal, pollMs: 10 });
    await expect(runInBackground({ url: db.url, pool, server: 'snowflake', runId, callId: 'call-bound', agentTool: FAKE_AGENT_TOOL, text: 'Question B', signal: new AbortController().signal, pollMs: 10 }))
      .rejects.toThrow('HANDLE_MISMATCH');
    expect(fake.agentStarts).toHaveLength(1);
  });

  it('two processes on one call: the second is refused while the first holds the handle', async () => {
    const fake = await stand();
    const { pool } = await connect(fake);
    const runId = await newRun();
    const first = runInBackground({ url: db.url, pool, server: 'snowflake', runId, callId: 'call-busy', agentTool: FAKE_AGENT_TOOL, text: 'Busy?', signal: new AbortController().signal, pollMs: 10 });
    const deadline = Date.now() + 15_000;
    while (fake.agentStarts.length === 0 || fake.agentStarts[0]!.statusPolls === 0) {
      if (Date.now() > deadline) throw new Error('first call never reached a status poll');
      await new Promise(resolve => setTimeout(resolve, 10));
    }
    await expect(runInBackground({ url: db.url, pool, server: 'snowflake', runId, callId: 'call-busy', agentTool: FAKE_AGENT_TOOL, text: 'Busy?', signal: new AbortController().signal, pollMs: 10 }))
      .rejects.toThrow('HANDLE_BUSY');
    fake.complete(fake.agentStarts[0]!.runId);
    await expect(first).resolves.toMatchObject({ status: 'completed', issued: 1 });
    expect(fake.agentStarts).toHaveLength(1);
  });
});

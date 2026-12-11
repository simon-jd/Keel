// B4.2: Snowflake-managed MCP server with background runs, against a local stand-in that speaks the managed
// server's wire format (tools only, SSE replies, background handles polled with the supplementary tools).
// The same client runs against the real account in snowflake.real.test.ts (HOLDFAST_REAL_SNOWFLAKE=1).
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { McpClientPool } from 'mcp-common/clientPool';
import { classifyStartError, redact, runInBackground, STATUS_TOOL } from '../snowflake/backgroundRun.js';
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

  it('an answer with a NUL byte or an unpaired surrogate is stored with U+FFFD and completes the run', async () => {
    const fake = await stand({ completeAfterPolls: 1 });
    const { pool } = await connect(fake);
    const result = await runInBackground({
      url: db.url, pool, server: 'snowflake', runId: await newRun(), callId: 'call-text', agentTool: FAKE_AGENT_TOOL,
      text: 'employer \u0000 or \ud83d name', signal: new AbortController().signal, pollMs: 10,
    });
    expect(result).toMatchObject({ status: 'completed', issued: 1, duplicateRuns: 0, error: null });
    expect(JSON.stringify(result.answer)).toContain('answer to: employer \ufffd or \ufffd name');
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

  it('start-call failures are refusals only when Snowflake answered (B4.2 review r2 F5)', () => {
    // Transport and client-library failures, with or without the pool's prefix: no reply arrived.
    for (const text of [
      'Version negotiation probe failed: fetch failed',          // reconnect inside the pool, unprefixed
      'Error POSTing to endpoint: upstream connect error',       // HTTP error while reconnecting, unprefixed
      'Error POSTing to endpoint (HTTP 503): Service Unavailable',
      'Failed to open SSE stream: Bad Gateway',
      'fetch failed',
      'connect ECONNREFUSED 127.0.0.1:9',
      'MCP_CONNECT_FAILED',
      'MCP_CONNECT_FAILED: fetch failed',
      'MCP_CALL_FAILED: fetch failed',
      'MCP_CALL_FAILED: Request timed out',
      'MCP_CALL_FAILED: Connection closed',
      'MCP_CALL_FAILED: read ECONNRESET',
      'MCP_CALL_FAILED: other side closed',
      'MCP_CALL_FAILED: terminated',
      'MCP_CALL_FAILED: Error POSTing to endpoint: bad gateway',
      // The server/discover probe that opens every (re)connect (B4.2f review r1 F7).
      'Version negotiation failed: the server answered the probe with HTTP 503',
      'Version negotiation failed: the server answered the probe with HTTP 502',
      'Version negotiation probe timed out after 60000ms',
      'Version negotiation probe failed: Connection closed during the version negotiation probe',
      'Version negotiation probe failed: the server answered with an unusable reply (Unexpected token < in JSON)',
      'Version negotiation failed: the transport was closed during the server/discover probe',
    ]) expect(classifyStartError(text), text).toBe('lost');
    // The pool was closed: nothing more can be sent from this process.
    expect(classifyStartError('POOL_CLOSED')).toBe('closed');
    // A bare MCP_CALL_FAILED is either a removed slot (closed pool) or a reply the pool could not read (B4.2f review r1 F8).
    expect(classifyStartError('MCP_CALL_FAILED')).toBe('unclear');
    // Snowflake's own answers, including ones that mention a timeout.
    for (const text of [
      'Warehouse HOLDFAST_WH is suspended by resource monitor HOLDFAST_RM',
      'MCP_CALL_FAILED: Warehouse HOLDFAST_WH is suspended by resource monitor HOLDFAST_RM',
      'MCP_CALL_FAILED: Statement reached its statement or warehouse timeout of 60 second(s) and was canceled.',
      'Statement timeout: the query was aborted',
      'MCP_CALL_FAILED: Cortex Analyst request timed out after 120 seconds',  // transport words mid-text stay a refusal
      'The agent run was terminated by a resource limit',
      'Unauthorized',
      'Version negotiation failed: the server denied access (HTTP 403)',
      'Version negotiation failed: the server requires authorization (HTTP 401)',
    ]) expect(classifyStartError(text), text).toBe('refused');
  });

  it('a start that fails while the pool reconnects is a lost reply, not a refusal (B4.2 review r2 F5)', async () => {
    const fake = await stand({ completeAfterPolls: 1 });
    const { pool } = await connect(fake);
    const runId = await newRun();
    await fake.close();  // the endpoint goes away under a live session: the call fails, then reconnecting fails
    const result = await runInBackground({ url: db.url, pool, server: 'snowflake', runId, callId: 'call-reconnect', agentTool: FAKE_AGENT_TOOL, text: 'Reconnect?', signal: new AbortController().signal, pollMs: 10 });
    expect(result).toMatchObject({ vendorRunId: null, status: 'failed', error: 'HANDLE_LOST', issued: 2, duplicateRuns: 1 });
    const row = await handleRow(runId, 'call-reconnect');
    expect(row).toMatchObject({ status: 'failed', task_id: '' });
    expect(String(row!.result_json!['last_error'])).not.toMatch(/^MCP_CALL_FAILED: /);  // the second issue failed while reconnecting
    expect(fake.agentStarts).toHaveLength(0);
  });

  it('a start whose reconnect probe gets HTTP 503 is a lost reply and is re-issued (B4.2f review r1 F7)', async () => {
    const fake = await stand({ completeAfterPolls: 1 });
    const { pool } = await connect(fake);
    const runId = await newRun();
    // Kill the live session: a call on a destroyed connection fails and the pool retires its client.
    fake.dropRequests = 1;
    await expect(pool.invoke('snowflake', STATUS_TOOL, { run_id: 'none' }, undefined, new AbortController().signal, false)).rejects.toThrow(/^MCP_CALL_FAILED: /);
    // The reconnect before the start call meets a gateway 503 on its server/discover probe.
    fake.failDiscover = 1;
    const result = await runInBackground({ url: db.url, pool, server: 'snowflake', runId, callId: 'call-probe-503', agentTool: FAKE_AGENT_TOOL, text: 'Gateway?', signal: new AbortController().signal, pollMs: 10 });
    expect(fake.failDiscover).toBe(0);
    expect(result).toMatchObject({ status: 'completed', error: null, issued: 2, duplicateRuns: 1 });
    const row = await handleRow(runId, 'call-probe-503');
    expect(row!.result_json!['last_error']).toBe('Version negotiation failed: the server answered the probe with HTTP 503');
    expect(fake.agentStarts).toHaveLength(1);
  });

  it('a start answered with an empty tool error is a refusal, not a closed pool (B4.2f review r1 F8)', async () => {
    const fake = await stand({ completeAfterPolls: 1 });
    const { pool } = await connect(fake);
    const runId = await newRun();
    fake.emptyErrorStarts = 2;
    const result = await runInBackground({ url: db.url, pool, server: 'snowflake', runId, callId: 'call-empty-error', agentTool: FAKE_AGENT_TOOL, text: 'Empty?', signal: new AbortController().signal, pollMs: 10 });
    expect(result).toMatchObject({ vendorRunId: null, status: 'failed', error: 'VENDOR_REJECTED: MCP_CALL_FAILED', issued: 1, duplicateRuns: 0 });
    expect(fake.rejectedStarts).toBe(1);
    expect(fake.agentStarts).toHaveLength(0);
    const again = await runInBackground({ url: db.url, pool, server: 'snowflake', runId, callId: 'call-empty-error', agentTool: FAKE_AGENT_TOOL, text: 'Empty?', signal: new AbortController().signal, pollMs: 10 });
    expect(again).toMatchObject({ status: 'failed', issued: 1, duplicateRuns: 0, resumed: true });
    expect(fake.rejectedStarts).toBe(1);
  });

  it('a start reply without text content is not re-issued (B4.2f review r1 F8)', async () => {
    const fake = await stand({ completeAfterPolls: 1 });
    const { pool } = await connect(fake);
    const runId = await newRun();
    fake.startsWithoutText = 2;
    const result = await runInBackground({ url: db.url, pool, server: 'snowflake', runId, callId: 'call-no-text', agentTool: FAKE_AGENT_TOOL, text: 'No text?', signal: new AbortController().signal, pollMs: 10 });
    expect(result).toMatchObject({ vendorRunId: null, status: 'failed', issued: 1, duplicateRuns: 0 });
    expect(result.error).toMatch(/^VENDOR_REJECTED: /);
    expect(fake.agentStarts).toHaveLength(1);
    const again = await runInBackground({ url: db.url, pool, server: 'snowflake', runId, callId: 'call-no-text', agentTool: FAKE_AGENT_TOOL, text: 'No text?', signal: new AbortController().signal, pollMs: 10 });
    expect(again).toMatchObject({ status: 'failed', issued: 1, resumed: true });
    expect(fake.agentStarts).toHaveLength(1);
  });

  it('an unreadable start reply from a server that does not list the agent tool is not re-issued by restarts (B4.2f review r2 F10)', async () => {
    const fake = await stand({ completeAfterPolls: 1 });
    const runId = await newRun();
    fake.hideAgentTool = true;
    fake.startsWithoutText = 3;
    for (const attempt of [1, 2, 3]) {
      const { pool } = await connect(fake);
      const result = await runInBackground({ url: db.url, pool, server: 'snowflake', runId, callId: 'call-unlisted', agentTool: FAKE_AGENT_TOOL, text: 'Unlisted?', signal: new AbortController().signal, pollMs: 10 });
      expect(result).toMatchObject({ vendorRunId: null, status: 'failed', error: 'VENDOR_REJECTED: MCP_CALL_FAILED', issued: 1, duplicateRuns: 0, resumed: attempt > 1 });
      expect(fake.agentStarts).toHaveLength(1);
      await pool.close();
    }
    const row = await handleRow(runId, 'call-unlisted');
    expect(row).toMatchObject({ status: 'failed' });
    expect(row!.result_json).toMatchObject({ issued: 1, duplicate_runs: 0 });
    expect(row!.result_json!['closed_error']).toBeUndefined();
  });

  it('an unreadable start reply is still a refusal when the slot probe is lost on the network (B4.2f review r2 F11)', async () => {
    const fake = await stand({ completeAfterPolls: 1 });
    const { pool } = await connect(fake);
    const runId = await newRun();
    fake.startsWithoutText = 1;
    fake.dropPings = 5;
    const result = await runInBackground({ url: db.url, pool, server: 'snowflake', runId, callId: 'call-probe-lost', agentTool: FAKE_AGENT_TOOL, text: 'Probe lost?', signal: new AbortController().signal, pollMs: 10 });
    // The probe really went out and was dropped (the pool retries it once after reconnecting).
    expect(fake.dropPings).toBeLessThan(5);
    expect(result).toMatchObject({ vendorRunId: null, status: 'failed', error: 'VENDOR_REJECTED: MCP_CALL_FAILED', issued: 1, duplicateRuns: 0 });
    expect(fake.agentStarts).toHaveLength(1);
    const row = await handleRow(runId, 'call-probe-lost');
    expect(row!.result_json!['closed_error']).toBeUndefined();
  });

  it('a closed pool leaves the handle issuing for a restart instead of spending the re-issue (B4.2 review r2 F5, B4.2f review r1 F9)', async () => {
    const fake = await stand({ completeAfterPolls: 1 });
    const first = await connect(fake);
    const runId = await newRun();
    await first.pool.close();
    await expect(runInBackground({ url: db.url, pool: first.pool, server: 'snowflake', runId, callId: 'call-closed', agentTool: FAKE_AGENT_TOOL, text: 'Closed?', signal: new AbortController().signal, pollMs: 10 }))
      .rejects.toThrow(/^(POOL_CLOSED|MCP_CALL_FAILED)$/);
    const left = await handleRow(runId, 'call-closed');
    expect(left).toMatchObject({ status: 'issuing', task_id: '' });
    // Nothing was sent, so the issue counted before the call is taken back.
    expect(left!.result_json).toMatchObject({ issued: 0, duplicate_runs: 0 });
    expect(String(left!.result_json!['closed_error'])).toMatch(/^(POOL_CLOSED|MCP_CALL_FAILED)$/);
    expect(String(left!.result_json!['error'] ?? '')).toBe('');
    expect(fake.agentStarts).toHaveLength(0);
    // The restarted process makes the first real issue: no duplicate.
    const second = await connect(fake);
    const result = await runInBackground({ url: db.url, pool: second.pool, server: 'snowflake', runId, callId: 'call-closed', agentTool: FAKE_AGENT_TOOL, text: 'Closed?', signal: new AbortController().signal, pollMs: 10 });
    expect(result).toMatchObject({ status: 'completed', issued: 1, duplicateRuns: 0 });
    expect(fake.agentStarts).toHaveLength(1);
  });

  it('a pool closed while the start is in flight leaves the re-issue to the restart (B4.2f review r1 F9)', async () => {
    const fake = await stand({ completeAfterPolls: 1 });
    const first = await connect(fake);
    const runId = await newRun();
    fake.startDelayMs = 1_000;
    const pending = runInBackground({ url: db.url, pool: first.pool, server: 'snowflake', runId, callId: 'call-closed-inflight', agentTool: FAKE_AGENT_TOOL, text: 'In flight?', signal: new AbortController().signal, pollMs: 10 });
    const deadline = Date.now() + 15_000;
    while (fake.agentStarts.length === 0) {
      if (Date.now() > deadline) throw new Error('the start call never reached the server');
      await new Promise(resolve => setTimeout(resolve, 10));
    }
    await first.pool.close();  // the run started; its reply is lost with the closed session
    await expect(pending).rejects.toThrow(/^(POOL_CLOSED|MCP_CALL_FAILED)$/);
    const left = await handleRow(runId, 'call-closed-inflight');
    expect(left).toMatchObject({ status: 'issuing', task_id: '' });
    expect(left!.result_json).toMatchObject({ issued: 1, duplicate_runs: 0 });
    expect(String(left!.result_json!['last_error'])).toMatch(/^MCP_CALL_FAILED: /);  // the lost reply's error is kept
    fake.startDelayMs = 0;
    const second = await connect(fake);
    const result = await runInBackground({ url: db.url, pool: second.pool, server: 'snowflake', runId, callId: 'call-closed-inflight', agentTool: FAKE_AGENT_TOOL, text: 'In flight?', signal: new AbortController().signal, pollMs: 10 });
    expect(result).toMatchObject({ status: 'completed', issued: 2, duplicateRuns: 1, resumed: true });
    expect(fake.agentStarts).toHaveLength(2);
  });

  it('a start reply without a run_id fails as VENDOR_REPLY_INVALID and is not re-issued (B4.2 review r2 F6)', async () => {
    const fake = await stand({ completeAfterPolls: 1 });
    const { pool } = await connect(fake);
    const runId = await newRun();
    fake.startsWithoutRunId = 2;
    const result = await runInBackground({ url: db.url, pool, server: 'snowflake', runId, callId: 'call-no-id', agentTool: FAKE_AGENT_TOOL, text: 'No id?', signal: new AbortController().signal, pollMs: 10 });
    expect(result).toMatchObject({ vendorRunId: null, status: 'failed', error: 'VENDOR_REPLY_INVALID', issued: 1, duplicateRuns: 0 });
    expect(fake.agentStarts).toHaveLength(1);
    expect(await handleRow(runId, 'call-no-id')).toMatchObject({ status: 'failed', task_id: '' });
    const again = await runInBackground({ url: db.url, pool, server: 'snowflake', runId, callId: 'call-no-id', agentTool: FAKE_AGENT_TOOL, text: 'No id?', signal: new AbortController().signal, pollMs: 10 });
    expect(again).toMatchObject({ status: 'failed', error: 'VENDOR_REPLY_INVALID', resumed: true });
    expect(fake.agentStarts).toHaveLength(1);
  });

  it('an unknown run state is kept on the row, which stays running for a later poll (B4.2 review r2 F6)', async () => {
    const fake = await stand();
    const { pool } = await connect(fake);
    const runId = await newRun();
    fake.statusOverride = 'weird';
    await expect(runInBackground({ url: db.url, pool, server: 'snowflake', runId, callId: 'call-weird', agentTool: FAKE_AGENT_TOOL, text: 'Weird?', signal: new AbortController().signal, pollMs: 10 }))
      .rejects.toThrow('VENDOR_STATUS_UNKNOWN: weird');
    expect(fake.agentStarts).toHaveLength(1);
    const started = fake.agentStarts[0]!;
    const row = await handleRow(runId, 'call-weird');
    expect(row).toMatchObject({ status: 'running', task_id: started.runId });
    expect(row!.result_json).toMatchObject({ unknown_status: 'weird', issued: 1 });
    // A later invocation polls the same handle again and finishes without a second agent run.
    fake.statusOverride = undefined;
    fake.complete(started.runId);
    const result = await runInBackground({ url: db.url, pool, server: 'snowflake', runId, callId: 'call-weird', agentTool: FAKE_AGENT_TOOL, text: 'Weird?', signal: new AbortController().signal, pollMs: 10 });
    expect(result).toMatchObject({ vendorRunId: started.runId, status: 'completed', resumed: true, issued: 1, duplicateRuns: 0 });
    expect(fake.agentStarts).toHaveLength(1);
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

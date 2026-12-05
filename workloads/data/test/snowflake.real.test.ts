// B4.2 against the real Snowflake account (skipped unless HOLDFAST_REAL_SNOWFLAKE=1). Objects come from
// workloads/data/snowflake/setup.sql. Configuration, never committed:
//   HOLDFAST_SNOWFLAKE_ACCOUNT   account identifier (org-account form)
//   HOLDFAST_SNOWFLAKE_PAT_FILE  file holding the programmatic access token (0600)
//   optional: HOLDFAST_SNOWFLAKE_{ROLE,WAREHOUSE,DATABASE,SCHEMA,MCP_SERVER,AGENT_TOOL}
// Every agent run tags its queries `cortex-agent-<uuid>` in QUERY_HISTORY; the tests count those tags in their own
// time window to check how many agent runs Snowflake saw. Each test suspends the warehouse at the end.
import { spawn, spawnSync } from 'node:child_process';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { McpClientPool } from 'mcp-common/clientPool';
import { FALLBACK_PROTOCOL_VERSION, PREFERRED_PROTOCOL_VERSION } from 'mcp-common/negotiate';
import { CANCEL_TOOL, RESULT_TOOL, STATUS_TOOL, runInBackground } from '../snowflake/backgroundRun.js';
import { patFile, snowflakeMcpUrl, snowflakeServer } from '../snowflake/server.js';
import { agentRunTags, sqlRows, type SqlTarget } from '../snowflake/sqlApi.js';
import { database, sql } from './support.js';
import { evidenceDir, sourceDigest, writeJson } from './evidence.js';
import { join } from 'node:path';
import { SAMPLE_QUESTIONS, median } from '../snowflake/sample.js';

const env = process.env;
const REAL = env['HOLDFAST_REAL_SNOWFLAKE'] === '1';
const WORKER = fileURLToPath(new URL('./snowflakeWorker.ts', import.meta.url));
const CWD = fileURLToPath(new URL('..', import.meta.url));

const cfg = {
  account: env['HOLDFAST_SNOWFLAKE_ACCOUNT'] ?? '',
  patPath: env['HOLDFAST_SNOWFLAKE_PAT_FILE'] ?? '',
  role: env['HOLDFAST_SNOWFLAKE_ROLE'] ?? 'HOLDFAST_ROLE',
  warehouse: env['HOLDFAST_SNOWFLAKE_WAREHOUSE'] ?? 'HOLDFAST_WH',
  database: env['HOLDFAST_SNOWFLAKE_DATABASE'] ?? 'HOLDFAST_B42',
  schema: env['HOLDFAST_SNOWFLAKE_SCHEMA'] ?? 'PUBLIC',
  server: env['HOLDFAST_SNOWFLAKE_MCP_SERVER'] ?? 'HOLDFAST_LCA_MCP',
  tool: env['HOLDFAST_SNOWFLAKE_AGENT_TOOL'] ?? 'lca_agent',
};

describe.skipIf(!REAL)('Snowflake managed MCP: background runs (real account)', () => {
  let db: { url: string; close(): Promise<void> };
  let target: SqlTarget;
  let mcpUrl: string;
  const pools: McpClientPool[] = [];

  beforeAll(async () => {
    if (!cfg.account || !cfg.patPath) throw new Error('set HOLDFAST_SNOWFLAKE_ACCOUNT and HOLDFAST_SNOWFLAKE_PAT_FILE');
    db = await database();
    target = { account: cfg.account, role: cfg.role, warehouse: cfg.warehouse, database: cfg.database, schema: cfg.schema, token: patFile(cfg.patPath) };
    mcpUrl = snowflakeMcpUrl(cfg.account, cfg.database, cfg.schema, cfg.server);
  });
  afterAll(async () => {
    for (const pool of pools) await pool.close().catch(() => undefined);
    if (target) await sqlRows(target, `ALTER WAREHOUSE ${cfg.warehouse} SUSPEND`).catch(() => undefined);
    await db?.close();
  });

  async function connect(url = mcpUrl) {
    const pool = new McpClientPool(); pools.push(pool);
    const { protocolVersion } = await pool.connect(snowflakeServer({ url, token: patFile(cfg.patPath) }));
    return { pool, protocolVersion };
  }
  async function newRun(): Promise<string> {
    const [row] = await sql<{ id: string }>(db.url, `INSERT INTO runs (tenant_id, status, budget_json) VALUES ('snowflake-real', 'RUNNING', '{}') RETURNING id`);
    return row!.id;
  }
  async function row(runId: string, callId: string) {
    return (await sql<{ task_id: string; status: string; result_json: Record<string, unknown> }>(db.url, 'SELECT task_id, status, result_json FROM mcp_tasks WHERE run_id = $1 AND call_id = $2', [runId, callId]))[0];
  }
  /** Distinct agent runs Snowflake recorded between `from` and now (query history can lag a few seconds). */
  async function runsSince(from: string, expected: number): Promise<string[]> {
    let tags: string[] = [];
    for (let i = 0; i < 24; i++) {
      tags = await agentRunTags(target, from, new Date().toISOString());
      if (tags.length >= expected) break;
      await new Promise(resolve => setTimeout(resolve, 5000));
    }
    await new Promise(resolve => setTimeout(resolve, 10_000));
    return agentRunTags(target, from, new Date().toISOString());
  }

  it('protocol negotiates 2025-11-25', async () => {
    // Plan A's initialize fallback, the revision the pool offers a 2025 server: the managed server accepts it.
    const legacy = new Client({ name: 'holdfast-runtime', version: '1.0.0' }, { supportedProtocolVersions: [FALLBACK_PROTOCOL_VERSION] });
    const token = patFile(cfg.patPath);
    await legacy.connect(new StreamableHTTPClientTransport(new URL(mcpUrl), { authProvider: { token }, requestInit: { redirect: 'error' } }));
    try {
      expect(legacy.getNegotiatedProtocolVersion()).toBe('2025-11-25');
      // Only the agent and the run-management tools Snowflake generates for it; never SQL execution.
      const listed = (await legacy.listTools()).tools.map(t => t.name);
      expect(listed).toContain(cfg.tool);
      expect(listed.filter(name => ![cfg.tool, STATUS_TOOL, RESULT_TOOL, CANCEL_TOOL].includes(name))).toEqual([]);
    } finally {
      await legacy.close();
    }
    // The pool's auto mode probes server/discover first. Snowflake answered it with 2026-07-28 when this test was
    // first run (2026-12-05), so the pool settles on the preferred revision; either revision of plan A is accepted.
    const { pool, protocolVersion } = await connect();
    expect([PREFERRED_PROTOCOL_VERSION, FALLBACK_PROTOCOL_VERSION]).toContain(protocolVersion);
    process.stdout.write(`snowflake pool negotiated ${protocolVersion}\n`);
    expect(await pool.describe('snowflake', cfg.tool)).toMatchObject({ sideEffect: false });
  });

  it('a background run handle is persisted, then polled to completion', async () => {
    const { pool } = await connect();
    const runId = await newRun();
    const from = new Date().toISOString();
    const result = await runInBackground({
      url: db.url, pool, server: 'snowflake', runId, callId: 'real-1', agentTool: cfg.tool,
      text: 'How many certified LCA cases are there in total?', signal: new AbortController().signal, pollMs: 2000,
    });
    expect(result).toMatchObject({ status: 'completed', issued: 1, duplicateRuns: 0 });
    expect(result.vendorRunId).toMatch(/^\d+-\d+$/);
    expect(await row(runId, 'real-1')).toMatchObject({ task_id: result.vendorRunId, status: 'completed' });
    expect(await runsSince(from, 1)).toHaveLength(1);
  }, 300_000);

  it('a background run on a 2025-11-25 pool session (plan A fallback) is polled to completion', async () => {
    // Plan A offers only 2025-11-25 when the SDK cannot negotiate 2026-07-28 (negotiate.ts). Hide that SDK method
    // while the pool connects, so the pool takes its fallback branch against the real server.
    const hidden = Object.getOwnPropertyDescriptor(Client.prototype, 'setVersionNegotiation');
    Object.defineProperty(Client.prototype, 'setVersionNegotiation', { value: undefined, configurable: true, writable: true });
    let session: Awaited<ReturnType<typeof connect>>;
    try {
      session = await connect();
    } finally {
      if (hidden) Object.defineProperty(Client.prototype, 'setVersionNegotiation', hidden);
      else delete (Client.prototype as { setVersionNegotiation?: unknown }).setVersionNegotiation;
    }
    expect(session.protocolVersion).toBe(FALLBACK_PROTOCOL_VERSION);
    const runId = await newRun();
    const from = new Date().toISOString();
    const result = await runInBackground({
      url: db.url, pool: session.pool, server: 'snowflake', runId, callId: 'real-legacy', agentTool: cfg.tool,
      text: 'How many distinct employers filed LCA cases in FY2025?', signal: new AbortController().signal, pollMs: 2000,
    });
    process.stdout.write(`snowflake legacy session ${session.protocolVersion}: ${result.status} after ${result.polls} polls\n`);
    expect(result).toMatchObject({ status: 'completed', issued: 1, duplicateRuns: 0, error: null });
    expect(result.vendorRunId).toMatch(/^\d+-\d+$/);
    expect(await row(runId, 'real-legacy')).toMatchObject({ task_id: result.vendorRunId, status: 'completed' });
    expect(await runsSince(from, 1)).toHaveLength(1);
  }, 300_000);

  it('SIGKILL while polling resumes without a second agent run', async () => {
    const runId = await newRun();
    const from = new Date().toISOString();
    const childEnv = { ...process.env, SF_URL: mcpUrl, SF_TOKEN_FILE: cfg.patPath, SF_DB_URL: db.url, SF_RUN_ID: runId, SF_CALL_ID: 'real-kill', SF_AGENT_TOOL: cfg.tool, SF_TEXT: 'Which five employers have the most certified cases?', SF_POLL_MS: '500' };
    const run = (killWhen?: (s: string) => boolean) => new Promise<{ signal: NodeJS.Signals | null; code: number | null; stdout: string; stderr: string }>((resolve) => {
      const proc = spawn(process.execPath, ['--import', 'tsx', WORKER], { cwd: CWD, env: childEnv, stdio: ['ignore', 'pipe', 'pipe'] });
      let stdout = ''; let stderr = '';
      proc.stdout.on('data', (d: Buffer) => { stdout += d.toString(); if (killWhen?.(stdout)) proc.kill('SIGKILL'); });
      proc.stderr.on('data', (d: Buffer) => { stderr += d.toString(); });
      const timer = setTimeout(() => proc.kill('SIGKILL'), 240_000);
      proc.on('exit', (code, signal) => { clearTimeout(timer); resolve({ code, signal, stdout, stderr }); });
    });
    const killed = await run(out => /POLL in_progress 1\n/.test(out));
    expect(killed.signal, killed.stderr).toBe('SIGKILL');
    const stored = await row(runId, 'real-kill');
    expect(stored).toMatchObject({ status: 'running' });
    const resumed = await run();
    expect(resumed.code, resumed.stderr).toBe(0);
    const result = JSON.parse(resumed.stdout.split('RESULT ')[1]!) as Record<string, unknown>;
    expect(result).toMatchObject({ vendorRunId: stored!.task_id, status: 'completed', resumed: true, issued: 1, duplicateRuns: 0 });
    // Snowflake saw one agent run.
    expect(await runsSince(from, 1)).toHaveLength(1);
  }, 600_000);

  it('reply lost before the handle is persisted: the run is re-issued once and counted as a duplicate run', async () => {
    // A local forwarder passes requests to the account and destroys the connection instead of returning the
    // reply of the first agent start, after Snowflake has accepted it.
    const upstream = new URL(mcpUrl);
    let drop = 1;
    const node = createServer((req: IncomingMessage, res: ServerResponse) => {
      const chunks: Buffer[] = [];
      req.on('data', (c: Buffer) => chunks.push(c));
      req.on('end', () => {
        const payload = Buffer.concat(chunks);
        let isStart = false;
        try { const m = JSON.parse(payload.toString('utf8')) as { method?: string; params?: { name?: string } }; isStart = m.method === 'tools/call' && m.params?.name === cfg.tool; } catch { /* not JSON */ }
        const headers = { ...req.headers, host: upstream.host };
        const out = httpsRequest({ hostname: upstream.hostname, port: 443, path: upstream.pathname, method: req.method, headers }, (up) => {
          if (isStart && drop > 0) { drop -= 1; up.resume(); up.on('end', () => req.socket.destroy()); return; }
          res.writeHead(up.statusCode ?? 502, up.headers);
          up.pipe(res);
        });
        out.on('error', () => { res.writeHead(502).end(); });
        out.end(payload);
      });
    });
    node.listen(0, '127.0.0.1');
    await once(node, 'listening');
    const port = (node.address() as { port: number }).port;
    try {
      const { pool } = await connect(`http://127.0.0.1:${port}${upstream.pathname}`);
      const runId = await newRun();
      const from = new Date().toISOString();
      const result = await runInBackground({ url: db.url, pool, server: 'snowflake', runId, callId: 'real-lost', agentTool: cfg.tool, text: 'What is the certification rate by fiscal year?', signal: new AbortController().signal, pollMs: 2000 });
      expect(drop).toBe(0);
      expect(result).toMatchObject({ status: 'completed', issued: 2, duplicateRuns: 1 });
      expect((await row(runId, 'real-lost'))!.result_json).toMatchObject({ issued: 2, duplicate_runs: 1 });
      // Snowflake saw both runs: the one whose reply was lost and the re-issue.
      expect(await runsSince(from, 2)).toHaveLength(2);
    } finally {
      node.closeAllConnections();
      await new Promise<void>(resolve => node.close(() => resolve()));
    }
  }, 600_000);

  it('a 10-question sample records latency per question and suspends the warehouse', async () => {
    const { pool, protocolVersion } = await connect();
    const runId = await newRun();
    const started = new Date().toISOString();
    const rows: Record<string, unknown>[] = [];
    for (const [i, text] of SAMPLE_QUESTIONS.entries()) {
      const t0 = Date.now();
      const result = await runInBackground({ url: db.url, pool, server: 'snowflake', runId, callId: `sample-${i + 1}`, agentTool: cfg.tool, text, signal: new AbortController().signal, pollMs: 1000 });
      const answer = result.answer as { content?: { type?: string; text?: string }[]; metadata?: Record<string, unknown> } | null;
      rows.push({
        n: i + 1, question: text, status: result.status, latency_ms: Date.now() - t0, polls: result.polls,
        vendor_run_id: result.vendorRunId, issued: result.issued, duplicate_runs: result.duplicateRuns,
        orchestration_model: answer?.metadata?.['orchestration_model'] ?? null,
        answer: (answer?.content ?? []).filter(c => c.type === 'text').map(c => c.text).join('\n'),
      });
    }
    await sqlRows(target, `ALTER WAREHOUSE ${cfg.warehouse} SUSPEND`).catch(() => undefined);
    const ended = new Date().toISOString();
    const warehouse = await sqlRows(target, `SHOW WAREHOUSES LIKE '${cfg.warehouse}'`);
    const latencies = rows.map(r => Number(r['latency_ms'])).sort((a, b) => a - b);
    const head = spawnSync('git', ['-C', fileURLToPath(new URL('../../../', import.meta.url)), 'rev-parse', 'HEAD'], { encoding: 'utf8' }).stdout.trim();
    writeJson(join(evidenceDir(), 'snowflake-sample.json'), {
      what: 'B4.2 10-question sample: Cortex Agent background runs through the Snowflake-managed MCP server, polled to completion',
      git_head: head, workloads_data_sha256: sourceDigest(CWD),
      provenance_note: 'git_head is the commit the working tree started from; workloads_data_sha256 hashes every file under workloads/data (excluding node_modules) by path and content',
      versions: { node: process.version },
      argv: ['HOLDFAST_REAL_SNOWFLAKE=1', 'HOLDFAST_WRITE_DATA_EVIDENCE=1', 'pnpm', '--filter', 'data', 'exec', 'vitest', 'run', 'test/snowflake.real.test.ts'],
      protocol_version: protocolVersion, database: cfg.database, schema: cfg.schema, mcp_server: cfg.server, agent_tool: cfg.tool,
      window: { start: started, end: ended },
      latency_ms: { min: latencies[0], median: median(latencies), max: latencies[latencies.length - 1] },
      completed: rows.filter(r => r['status'] === 'completed').length, questions: rows.length,
      warehouse_state_after: warehouse[0]?.[1] ?? null,
      credits: 'filled in by snowflake/credits.ts once ACCOUNT_USAGE has caught up (up to 1 h for agents, 3 h for metering)',
      rows,
    });
    expect(rows).toHaveLength(10);
    expect(rows.every(r => r['status'] === 'completed')).toBe(true);
    expect(await runsSince(started, 10)).toHaveLength(10);
  }, 1_800_000);
});

import { randomBytes } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { z } from 'zod';
import { McpClientPool } from 'mcp-common/clientPool';
import { canonical } from 'runtime/actions';
import { dataServer } from '../servers.js';
import { stackConfig } from '../stack.js';
import { provenance } from './evidence.js';
import { REAL } from './realKit.js';
import { scriptedServer } from './support.js';

/** T-DIFF: the scripted ops MCP server must behave exactly like the real tools.py on every HTTP outcome the wrapper
 * depends on. One fault server answers both from a generated table; isError, ok, data, error.code and the recorded
 * request sequence must be equal per case. */
type Reply = { status: number; json?: unknown; text?: string } | { reset: true };
type Case = { id: string; tool: string; request: Record<string, unknown>; replies: Reply[] };
type Seen = { method: string; path: string; query: string; body: unknown };

const DATASET = 'saas_seed_42';
const CODES = ['INVALID_REQUEST', 'NOT_FOUND', 'FORBIDDEN', 'INCOMPATIBLE_SCHEMA', 'INVALID_KEYS', 'INCOMPLETE_DIFF', 'INTEGRITY_ERROR', 'STALE_PLAN', 'EXPIRED', 'APPROVAL_REQUIRED', 'CONFLICT', 'DEPENDENCY_UNAVAILABLE', 'RESOURCE_EXHAUSTED', 'UNAVAILABLE', 'SUBMISSION_UNKNOWN', 'UNLISTED_CODE'];
const SAME = { job_id: 'job_1', plan_id: 'plan_1', approval_id: 'approval_1', state: 'PENDING', idempotency_key: 'ops_k' };
const OTHER = { ...SAME, plan_id: 'plan_2' };
const err = (code: string): Reply => ({ status: 409, json: { error: { code, message: 'm' } } });
const common = (ok: unknown): [string, Reply][] => [
  ['2xx-json', { status: 200, json: ok }], ['2xx-text', { status: 200, text: 'not json' }],
  ...CODES.map((code): [string, Reply] => [`409-${code}`, err(code)]),
  ['422-no-error', { status: 422, json: { detail: 'x' } }], ['400-text', { status: 400, text: 'bad' }],
  ['503-json', { status: 503, json: { error: { code: 'UNAVAILABLE', message: 'm' } } }], ['503-text', { status: 503, text: 'down' }], ['reset', { reset: true }],
];

function cases(): Case[] {
  const out: Case[] = [];
  const single: [string, Record<string, unknown>, unknown][] = [
    ['get_release', { dataset_id: DATASET, release_id: 'rel_demo_1' }, { dataset_id: DATASET, release_id: 'rel_demo_1' }],
    ['get_run', { run_id: 'r1' }, { run_id: 'r1' }],
    ['search_runbook', { query: 'usage', source_version: 'usage.v1' }, { results: [] }],
    ['compare_releases', { consumer_id: 'c1', from_release: null, to_release: 'rel_demo_1' }, { comparison_id: 'cmp_1', state: 'PENDING' }],
    ['create_refresh_plan', { comparison_id: 'cmp_1', consumer_id: 'c1', rebuild: false }, { plan_id: 'plan_1', plan_hash: 'a'.repeat(64) }],
    ['get_refresh_job', { job_id: 'job_1' }, SAME],
    ['get_refresh_job', { idempotency_key: 'ops_k' }, { job: SAME }],
  ];
  for (const [tool, request, ok] of single) {
    const label = `${tool}${'idempotency_key' in request ? ':key' : ''}`;
    for (const [name, reply] of common(ok)) out.push({ id: `${label}/${name}`, tool, request, replies: [reply] });
  }
  out.push({ id: 'get_refresh_job:key/2xx-null', tool: 'get_refresh_job', request: { idempotency_key: 'ops_k' }, replies: [{ status: 200, json: { job: null } }] });
  out.push({ id: 'get_refresh_job:key/200-empty', tool: 'get_refresh_job', request: { idempotency_key: 'ops_k' }, replies: [{ status: 200, json: {} }] });
  out.push({ id: 'get_refresh_job:key/409-list-body', tool: 'get_refresh_job', request: { idempotency_key: 'ops_k' }, replies: [{ status: 409, json: [] }] });
  out.push({ id: 'get_refresh_job:key/409-string-error', tool: 'get_refresh_job', request: { idempotency_key: 'ops_k' }, replies: [{ status: 409, json: { error: 'text' } }] });
  out.push({ id: 'get_release/other-dataset', tool: 'get_release', request: { dataset_id: 'other', release_id: 'rel_demo_1' }, replies: [] });
  const exec = { plan_id: 'plan_1', approval_id: 'approval_1', idempotency_key: 'ops_k' };
  const reads: [string, Reply][] = [['null', { status: 200, json: { job: null } }], ['same', { status: 200, json: { job: SAME } }], ['other', { status: 200, json: { job: OTHER } }], ['503-json', { status: 503, json: { error: { code: 'UNAVAILABLE', message: 'm' } } }], ['503-text', { status: 503, text: 'down' }], ['reset', { reset: true }]];
  for (const [name, reply] of [...reads.slice(1), ['200-empty', { status: 200, json: {} }] as [string, Reply], ['missing-field', { status: 200, json: { job: { job_id: 'job_1', plan_id: 'plan_1', state: 'PENDING' } } }] as [string, Reply], ['4xx-code', err('NOT_FOUND')] as [string, Reply]]) {
    out.push({ id: `execute/pre-${name}`, tool: 'execute_refresh', request: exec, replies: [reply] });
  }
  const postsUnknown = new Set(['202-text', '409-SUBMISSION_UNKNOWN', '408', '502', '503-json', '503-text', 'reset']);
  const posts: [string, Reply][] = [
    ['202-json', { status: 202, json: SAME }], ['202-text', { status: 202, text: 'accepted' }],
    ...CODES.map((code): [string, Reply] => [`409-${code}`, err(code)]),
    ['422-no-error', { status: 422, json: { detail: 'x' } }], ['400-text', { status: 400, text: 'bad' }], ['408', { status: 408, text: 'timeout' }], ['502', { status: 502, text: 'bad gateway' }],
    ['503-json', { status: 503, json: { error: { code: 'UNAVAILABLE', message: 'm' } } }], ['503-text', { status: 503, text: 'down' }], ['reset', { reset: true }],
  ];
  for (const [post, reply] of posts) {
    if (!postsUnknown.has(post)) { out.push({ id: `execute/pre-null/post-${post}`, tool: 'execute_refresh', request: exec, replies: [reads[0]![1], reply] }); continue; }
    for (const [read, again] of reads) out.push({ id: `execute/pre-null/post-${post}/reread-${read}`, tool: 'execute_refresh', request: exec, replies: [reads[0]![1], reply, again] });
  }
  out.push({ id: 'invalid/extra-field', tool: 'get_run', request: { run_id: 'r1', extra: 1 }, replies: [] });
  out.push({ id: 'invalid/job-both-identities', tool: 'get_refresh_job', request: { job_id: 'job_1', idempotency_key: 'ops_k' }, replies: [] });
  out.push({ id: 'invalid/job-no-identity', tool: 'get_refresh_job', request: {}, replies: [] });
  return out;
}

class FaultServer {
  url = '';
  private server: Server | undefined;
  replies: Reply[] = [];
  seen: Seen[] = [];
  async start(): Promise<void> {
    this.server = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', c => chunks.push(c as Buffer));
      req.on('end', () => {
        const url = new URL(req.url ?? '/', 'http://fault');
        let body: unknown = null;
        if (chunks.length) { try { body = JSON.parse(Buffer.concat(chunks).toString()); } catch { body = Buffer.concat(chunks).toString(); } }
        this.seen.push({ method: req.method ?? '', path: url.pathname, query: [...url.searchParams.entries()].sort().map(([k, v]) => `${k}=${v}`).join('&'), body });
        const reply = this.replies.shift() ?? { status: 599, text: 'no scripted reply' };
        if ('reset' in reply) { req.socket.destroy(); return; }
        res.writeHead(reply.status, { 'content-type': reply.json !== undefined ? 'application/json' : 'text/plain' });
        res.end(reply.json !== undefined ? JSON.stringify(reply.json) : reply.text ?? '');
      });
    });
    await new Promise<void>(resolve => this.server!.listen(0, '127.0.0.1', resolve));
    this.url = `http://127.0.0.1:${(this.server.address() as AddressInfo).port}`;
  }
  async stop(): Promise<void> { this.server?.closeAllConnections(); await new Promise<void>(resolve => this.server?.close(() => resolve()) ?? resolve()); }
}

const callResult = z.object({ content: z.array(z.unknown()), structuredContent: z.unknown().optional(), isError: z.boolean().optional() }).passthrough();
type Outcome = { isError: boolean; ok?: unknown; data?: unknown; code?: unknown; requests: Seen[] };

describe.skipIf(!REAL)('T-DIFF scripted MCP server against the real tools.py', () => {
  const fault = new FaultServer();
  const pools: Record<'real' | 'scripted', McpClientPool> = { real: new McpClientPool(), scripted: new McpClientPool() };
  beforeAll(async () => {
    await fault.start();
    const env = { LB_BRIDGE_URL: fault.url, LB_DATASET_ID: DATASET, LB_AGENT_TOKEN: randomBytes(32).toString('base64url') };
    await pools.real.connect(dataServer(stackConfig().root, env));
    await pools.scripted.connect(scriptedServer({ url: env.LB_BRIDGE_URL, agentToken: env.LB_AGENT_TOKEN, datasetId: DATASET }));
  }, 120_000);
  afterAll(async () => { await pools.real.close(); await pools.scripted.close(); await fault.stop(); });

  async function run(which: 'real' | 'scripted', c: Case): Promise<Outcome> {
    fault.replies = structuredClone(c.replies);
    fault.seen = [];
    const raw = await pools[which].rpc('lakebridge', 'tools/call', { name: c.tool, arguments: { request: c.request } }, callResult, AbortSignal.timeout(30_000));
    const requests = fault.seen;
    if (raw.isError) return { isError: true, requests };
    const s = raw.structuredContent as { ok?: unknown; data?: unknown; error?: { code?: unknown } | null } | undefined;
    return { isError: false, ok: s?.ok, data: s?.data ?? null, code: s?.error?.code ?? null, requests };
  }

  it('every generated case gives the same outcome and request sequence on both servers', async () => {
    const table = cases();
    const differences: { id: string; real: Outcome; scripted: Outcome }[] = [];
    const outcomes: Record<string, number> = {};
    for (const c of table) {
      const real = await run('real', c);
      const scripted = await run('scripted', c);
      const kind = real.isError ? 'isError' : real.ok ? 'ok' : `error:${String(real.code)}`;
      outcomes[kind] = (outcomes[kind] ?? 0) + 1;
      if (canonical(real) !== canonical(scripted)) differences.push({ id: c.id, real, scripted });
    }
    const report = { test: 'T-DIFF', lakebridge: '9d622de ops-agent tools.py', cases: table.length, outcomes_on_real_server: outcomes, differences: differences.length, failing: differences.map(d => d.id), compared: ['isError', 'ok', 'data', 'error.code', 'request sequence (method, path, query, JSON body)'],
      provenance: provenance({
        step: 'pnpm --filter data exec vitest run --reporter=verbose test/fidelity.real.test.ts',
        stack: {
          bridge: 'HTTP fault server in the test process replaying a generated table of Bridge responses (no Bridge, no Postgres)',
          mcp_real: '$LAKEBRIDGE_ROOT/ops-agent/.venv/bin/python -I -B -m lakebridge_ops.cli mcp (servers.json)',
          mcp_scripted: 'node workloads/data/test/fixtures/scriptedMcp.mjs',
        },
      }) };
    const dir = process.env['HOLDFAST_WRITE_DATA_EVIDENCE'] === '1' ? new URL('../../../docs/evidence/data-agent/', import.meta.url) : new URL('../../../build/data-agent/', import.meta.url);
    mkdirSync(dir, { recursive: true });
    writeFileSync(new URL('fidelity.json', dir), JSON.stringify(report, null, 2) + '\n');
    expect(table.length).toBeGreaterThan(200);
    expect(differences.slice(0, 5), JSON.stringify(differences.slice(0, 3))).toEqual([]);
  }, 600_000);
});

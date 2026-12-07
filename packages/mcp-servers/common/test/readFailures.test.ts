import { createServer } from 'node:http';
import { once } from 'node:events';
import { randomBytes } from 'node:crypto';
import { afterAll, beforeAll, expect, test } from 'vitest';
import { z } from 'zod';
import { McpServer, createMcpHandler, fromJsonSchema } from '@modelcontextprotocol/server';
import { toNodeHandler } from '@modelcontextprotocol/node';
import { RETURNS_READ_FAILURE, TOOL_FAILURE_CODES } from 'runtime/kernel';
import type { Tool, ToolContext } from 'runtime/tools';
import { McpClientPool, PASS_THROUGH_CODES } from '../src/clientPool.js';
import { ActionJournal } from '../src/journal.js';
import { startServer } from '../src/server.js';
import { authConfig, database, jwt } from './helpers.js';

const SAFE = ['APPROVAL_REQUIRED', 'TOOL_DENIED', 'SCOPE_MISSING', 'IDENTITY_MISMATCH', 'REPOSITORY_DENIED', 'ACTION_UNKNOWN', 'BINDING_MISMATCH',
  'PROVIDER_UNAVAILABLE', 'PROVIDER_REJECTED', 'STORE_ERROR', 'TASK_NOT_FOUND', 'TASK_INPUT_LATE', 'PRECONDITION_FAILED', 'QUERY_DENIED'];

let db: Awaited<ReturnType<typeof database>>;
let server: Awaited<ReturnType<typeof startServer>>;
beforeAll(async () => {
  db = await database();
  server = await startServer({
    name: 'fixture', port: 0, auth: authConfig, approvalKey: randomBytes(32), journal: new ActionJournal(db.pool, db.cipher),
    tools: [
      { name: 'read_fixture', schema: z.object({ code: z.string() }).strict(), scopes: [], write: false, execute: async args => { throw new Error(String(args['code'])); } },
      { name: 'write_fixture', schema: z.object({ code: z.string() }).strict(), scopes: [], write: true, execute: async () => { throw new Error('PROVIDER_UNAVAILABLE'); } },
    ],
  });
});
afterAll(async () => { await server?.close(); await db?.close(); });

function context(tool: string): ToolContext {
  return { tenantId: 'tenant-a', runId: 'run-1', tool, actionKey: 'a'.repeat(64), argsHash: 'b'.repeat(64), signal: AbortSignal.timeout(10_000) };
}
async function pooled<T>(work: (tools: Tool[]) => Promise<T>, url = server.url, bearer = async () => jwt(server.url)): Promise<T> {
  const pool = new McpClientPool();
  try {
    await pool.connect({ name: 'fixture', transport: { kind: 'http', url, bearer } });
    return await work(await pool.tools());
  } finally {
    await pool.close();
  }
}
async function rawServer(register: (server: McpServer) => void) {
  const handler = createMcpHandler(() => {
    const mcp = new McpServer({ name: 'raw', version: '1.0.0' });
    register(mcp);
    return mcp;
  });
  const adapted = toNodeHandler({ fetch: (request: Request) => handler.fetch(request) });
  const node = createServer((req, res) => { void adapted(Object.assign(req, { method: req.method ?? 'GET', url: req.url ?? '/' }), res).catch(() => { if (!res.headersSent) res.writeHead(500); res.end(); }); });
  node.listen(0, '127.0.0.1');
  await once(node, 'listening');
  const address = node.address();
  if (!address || typeof address === 'string') throw new Error('LISTEN_FAILED');
  return {
    url: `http://127.0.0.1:${address.port}/mcp`,
    async close() { await handler.close(); node.closeAllConnections(); await new Promise<void>(resolve => node.close(() => resolve())); },
  };
}
const empty = fromJsonSchema<Record<string, never>>(z.toJSONSchema(z.object({})) as unknown as Parameters<typeof fromJsonSchema>[0]);
const failingText = (text: string) => async () => ({ content: [{ type: 'text' as const, text }], isError: true });

test('PASS_THROUGH_CODES are the Holdfast server codes plus TOOL_ERROR, and the kernel accepts every one', () => {
  expect([...PASS_THROUGH_CODES].sort()).toEqual([...SAFE, 'TOOL_ERROR'].sort());
  for (const code of PASS_THROUGH_CODES) expect(TOOL_FAILURE_CODES.has(code)).toBe(true);
});

test('a read-only call passes each Holdfast server code through; other errors become TOOL_ERROR', async () => {
  await pooled(async tools => {
    const read = tools.find(tool => tool.name === 'fixture.read_fixture')!;
    for (const code of SAFE) await expect(read.run({ code }, context(read.name))).rejects.toThrow(new RegExp(`^${code}$`));
    await expect(read.run({ code: 'secret provider body' }, context(read.name))).rejects.toThrow(/^TOOL_ERROR$/);
  });
});

test('a side-effecting call keeps MCP_CALL_FAILED whatever the server says', async () => {
  await pooled(async tools => {
    const write = tools.find(tool => tool.name === 'fixture.write_fixture')!;
    expect(write.sideEffect).toBe(true);
    await expect(write.run({ code: 'x' }, context(write.name))).rejects.toThrow(/^MCP_CALL_FAILED$/);
  });
});

test('texts outside the list, and listed codes from a server tool that is not read-only, become MCP_CALL_FAILED', async () => {
  const raw = await rawServer(mcp => {
    mcp.registerTool('read_secret', { description: 'r', inputSchema: empty, annotations: { readOnlyHint: true } }, failingText('SECRET_VALUE_42'));
    mcp.registerTool('read_body', { description: 'r', inputSchema: empty, annotations: { readOnlyHint: true } }, failingText('PROVIDER_UNAVAILABLE: upstream said no'));
    mcp.registerTool('read_listed', { description: 'r', inputSchema: empty, annotations: { readOnlyHint: true } }, failingText('PROVIDER_UNAVAILABLE'));
    mcp.registerTool('change_it', { description: 'w', inputSchema: empty }, failingText('PRECONDITION_FAILED'));
    mcp.registerTool('change_query', { description: 'w', inputSchema: empty }, failingText('QUERY_DENIED'));
  });
  try {
    await pooled(async tools => {
      const byName = (name: string) => tools.find(tool => tool.name === `fixture.${name}`)!;
      await expect(byName('read_secret').run({}, context('fixture.read_secret'))).rejects.toThrow(/^MCP_CALL_FAILED$/);
      await expect(byName('read_body').run({}, context('fixture.read_body'))).rejects.toThrow(/^MCP_CALL_FAILED$/);
      await expect(byName('read_listed').run({}, context('fixture.read_listed'))).rejects.toThrow(/^PROVIDER_UNAVAILABLE$/);
      await expect(byName('change_it').run({}, context('fixture.change_it'))).rejects.toThrow(/^MCP_CALL_FAILED$/);
      await expect(byName('change_query').run({}, context('fixture.change_query'))).rejects.toThrow(/^MCP_CALL_FAILED$/);
    }, raw.url, async () => 'fixture-token');
  } finally {
    await raw.close();
  }
});

test('pool.tools() marks exactly the readOnlyHint tools, plain and task, with the kernel key, enumerably', async () => {
  expect(RETURNS_READ_FAILURE).toBe(Symbol.for('holdfast.tool.returnsReadFailure'));
  const raw = await rawServer(mcp => {
    mcp.registerTool('read_plain', { description: 'r', inputSchema: empty, annotations: { readOnlyHint: true } }, failingText('x'));
    mcp.registerTool('write_plain', { description: 'w', inputSchema: empty, annotations: { readOnlyHint: false } }, failingText('x'));
    mcp.registerTool('unannotated', { description: 'u', inputSchema: empty }, failingText('x'));
    mcp.registerTool('read_task', { description: 't', inputSchema: empty, annotations: { readOnlyHint: true }, _meta: { 'holdfast/task': true } }, failingText('x'));
    mcp.registerTool('write_task', { description: 't', inputSchema: empty, annotations: { readOnlyHint: false }, _meta: { 'holdfast/task': true } }, failingText('x'));
  });
  try {
    await pooled(async tools => {
      const marked = (tool: Tool) => (tool as { [RETURNS_READ_FAILURE]?: unknown })[RETURNS_READ_FAILURE];
      expect(Object.fromEntries(tools.map(tool => [tool.name, marked(tool) === true]))).toEqual({
        'fixture.read_plain': true, 'fixture.write_plain': false, 'fixture.unannotated': false, 'fixture.read_task': true, 'fixture.write_task': false,
      });
      for (const tool of tools.filter(item => marked(item) === true)) {
        expect(Object.getOwnPropertyDescriptor(tool, RETURNS_READ_FAILURE)?.enumerable).toBe(true);
        expect(marked({ ...tool })).toBe(true);
        expect(tool.sideEffect).toBe(false);
      }
    }, raw.url, async () => 'fixture-token');
  } finally {
    await raw.close();
  }
});

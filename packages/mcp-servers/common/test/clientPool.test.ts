import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { once } from 'node:events';
import { appendFile, mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { expect, test } from 'vitest';
import { z } from 'zod';
import { Client } from '@modelcontextprotocol/client';
import { McpServer, WebStandardStreamableHTTPServerTransport, createMcpHandler, fromJsonSchema } from '@modelcontextprotocol/server';
import { toNodeHandler } from '@modelcontextprotocol/node';
import { hash } from 'runtime/actions';
import { bindEvidenceSink, runToolCall, type EvidenceNote } from 'runtime/evidenceChannel';
import type { ToolContext } from 'runtime/tools';
import { McpClientPool, type ServerConfig } from '../src/clientPool.js';
import { PREFERRED_PROTOCOL_SKIP_REASON, sdkSupportsPreferredProtocol } from '../src/negotiate.js';

type Seen = { method: string; authorization: string | null };

function context(tool: string): ToolContext {
  return {
    tenantId: 'tenant-a', runId: 'run-1', tool, actionKey: 'a'.repeat(64), argsHash: 'b'.repeat(64),
    signal: AbortSignal.timeout(10_000),
  };
}

async function record(request: Request, seen: Seen[]): Promise<void> {
  if (request.method === 'GET' || request.method === 'HEAD') return;
  const text = await request.clone().text();
  if (!text) return;
  const parsed = JSON.parse(text) as unknown;
  const messages = Array.isArray(parsed) ? parsed : [parsed];
  for (const message of messages) {
    if (!message || typeof message !== 'object' || !('method' in message) || typeof message.method !== 'string') continue;
    seen.push({ method: message.method, authorization: request.headers.get('authorization') });
  }
}

function writeResponse(response: Response, res: ServerResponse): Promise<void> {
  const headers: Record<string, string> = {};
  response.headers.forEach((value, key) => { headers[key] = value; });
  return response.arrayBuffer().then(body => {
    res.writeHead(response.status, headers);
    res.end(Buffer.from(body));
  });
}

async function listen(port: number, serve: (req: IncomingMessage, res: ServerResponse) => Promise<void>) {
  const node = createServer((req, res) => {
    void serve(req, res).catch(() => { if (!res.headersSent) res.writeHead(500); res.end(); });
  });
  node.listen(port, '127.0.0.1');
  await once(node, 'listening');
  const address = node.address();
  if (!address || typeof address === 'string') throw new Error('LISTEN_FAILED');
  const origin = `http://127.0.0.1:${address.port}`;
  return {
    port: address.port,
    url: `${origin}/mcp`,
    origin,
    async close() {
      node.closeAllConnections();
      await new Promise<void>(resolve => node.close(() => resolve()));
    },
  };
}

async function modernServer() {
  const seen: Seen[] = [];
  const handler = createMcpHandler(() => {
    const server = new McpServer({ name: 'notes', version: '1.0.0' });
    noteTool(server, 'Read the fixture note');
    return server;
  });
  const adapted = toNodeHandler({
    async fetch(request: Request) {
      await record(request, seen);
      return handler.fetch(request);
    },
  });
  const http = await listen(0, (req, res) => adapted(Object.assign(req, {
    method: req.method ?? 'GET', url: req.url ?? '/',
  }), res));
  return { ...http, seen, async close() { await handler.close(); await http.close(); } };
}

async function legacyServer(port: number) {
  const seen: Seen[] = [];
  const mcp = new McpServer({ name: 'old', version: '1.0.0' }, { supportedProtocolVersions: ['2025-11-25'] });
  noteTool(mcp, 'Read the old note');
  const transport = new WebStandardStreamableHTTPServerTransport({
    sessionIdGenerator: () => randomUUID(),
    enableJsonResponse: true,
  });
  await mcp.connect(transport);
  const http = await listen(port, async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(Buffer.from(chunk));
    const body = Buffer.concat(chunks);
    const headers = new Headers();
    for (const [key, value] of Object.entries(req.headers)) {
      if (typeof value === 'string') headers.set(key, value);
      else if (Array.isArray(value)) for (const item of value) headers.append(key, item);
    }
    const method = req.method ?? 'GET';
    const request = new Request(`http://${req.headers.host ?? '127.0.0.1'}${req.url ?? '/'}`, {
      method,
      headers,
      ...(method === 'GET' || method === 'HEAD' ? {} : { body }),
    });
    await record(request, seen);
    await writeResponse(await transport.handleRequest(request), res);
  });
  return { ...http, seen, async close() { await http.close(); await mcp.close().catch(() => undefined); } };
}

const idSchema = fromJsonSchema<{ id: string }>(
  z.toJSONSchema(z.object({ id: z.string() })) as unknown as Parameters<typeof fromJsonSchema>[0],
);

function noteTool(server: McpServer, description: string): void {
  server.registerTool('read_note', {
    description,
    inputSchema: idSchema,
    annotations: { readOnlyHint: true },
  }, async (args: { id?: unknown }) => ({
    content: [{ type: 'text' as const, text: JSON.stringify({ id: args.id }) }],
  }));
}

function httpConfig(name: string, url: string, token = 'fixture-token'): ServerConfig {
  return { name, transport: { kind: 'http', url, bearer: async () => token } };
}

const SHARED_INPUT_ID = 'https://holdfast.example/tool-input';

function listedSchema(schema: Record<string, unknown>) {
  return fromJsonSchema(schema as unknown as Parameters<typeof fromJsonSchema>[0]);
}

async function sharedIdServer() {
  const handler = createMcpHandler(() => {
    const server = new McpServer({ name: 'shapes', version: '1.0.0' });
    const base = { $id: SHARED_INPUT_ID, type: 'object' as const, additionalProperties: false };
    server.registerTool('needs_a', {
      description: 'needs a',
      inputSchema: listedSchema({ ...base, properties: { a: { type: 'string' } }, required: ['a'] }),
      annotations: { readOnlyHint: true },
    }, async () => ({ content: [{ type: 'text', text: '{}' }] }));
    server.registerTool('needs_b', {
      description: 'needs b',
      inputSchema: listedSchema({ ...base, properties: { b: { type: 'integer' } }, required: ['b'] }),
      annotations: { readOnlyHint: true },
    }, async () => ({ content: [{ type: 'text', text: '{}' }] }));
    server.registerTool('refs_self', {
      description: 'refs its own id',
      inputSchema: listedSchema({
        $id: SHARED_INPUT_ID,
        $ref: `${SHARED_INPUT_ID}#/$defs/root`,
        $defs: {
          root: {
            type: 'object',
            additionalProperties: false,
            properties: { n: { type: 'integer' } },
            required: ['n'],
          },
        },
      }),
      annotations: { readOnlyHint: true },
    }, async () => ({ content: [{ type: 'text', text: '{}' }] }));
    return server;
  });
  const adapted = toNodeHandler({ fetch: (request: Request) => handler.fetch(request) });
  const http = await listen(0, (req, res) => adapted(Object.assign(req, {
    method: req.method ?? 'GET', url: req.url ?? '/',
  }), res));
  return { ...http, async close() { await handler.close(); await http.close(); } };
}

test('discovers tools with descriptions via tools/list', async () => {
  const server = await modernServer();
  const pool = new McpClientPool();
  try {
    await pool.connect(httpConfig('notes', server.url));
    const tools = await pool.tools();
    expect(tools.map(tool => ({
      name: tool.name,
      description: tool.definition.description,
      sideEffect: tool.sideEffect,
    }))).toEqual([{ name: 'notes.read_note', description: 'Read the fixture note', sideEffect: false }]);
    expect(tools[0]?.definition.parameters).toMatchObject({
      type: 'object', properties: { id: expect.objectContaining({ type: 'string' }) }, required: ['id'],
    });
    expect(tools[0]?.schema.safeParse({}).success).toBe(false);
    expect(tools[0]?.schema.safeParse({ id: 1 }).success).toBe(false);
    expect(tools[0]?.schema.safeParse({ id: 'n1' }).success).toBe(true);
    const lists = server.seen.filter(entry => entry.method === 'tools/list');
    expect(lists.length).toBeGreaterThan(0);
    expect(lists.every(entry => entry.authorization === 'Bearer fixture-token')).toBe(true);
    const discover = server.seen.filter(entry => entry.method === 'server/discover').length;
    const again = await pool.tools();
    expect(again[0]?.definition.description).toBe('Read the fixture note');
    expect(server.seen.filter(entry => entry.method === 'server/discover')).toHaveLength(discover);
    const tool = tools[0];
    if (!tool) throw new Error('missing tool');
    expect(await tool.run(tool.schema.parse({ id: 'n1' }), context(tool.name))).toEqual({ id: 'n1' });
    expect(server.seen.filter(entry => entry.method === 'server/discover')).toHaveLength(discover);
    expect(server.seen.some(entry => entry.method === 'tools/call')).toBe(true);
  } finally {
    await pool.close();
    await server.close();
  }
});

test('tools that share a json schema id validate their own bodies', async () => {
  const server = await sharedIdServer();
  const pool = new McpClientPool();
  try {
    await pool.connect(httpConfig('box', server.url));
    const tools = await pool.tools();
    const byName = new Map(tools.map(tool => [tool.name, tool]));
    const needsA = byName.get('box.needs_a');
    const needsB = byName.get('box.needs_b');
    const refsSelf = byName.get('box.refs_self');
    if (!needsA || !needsB || !refsSelf) throw new Error('missing tool');
    expect(needsA.definition.parameters).toMatchObject({
      $id: SHARED_INPUT_ID,
      additionalProperties: false,
      properties: { a: { type: 'string' } },
      required: ['a'],
    });
    expect(needsB.definition.parameters).toMatchObject({
      $id: SHARED_INPUT_ID,
      additionalProperties: false,
      properties: { b: { type: 'integer' } },
      required: ['b'],
    });
    expect(needsA.schema.safeParse({ a: 'ok' }).success).toBe(true);
    expect(needsA.schema.safeParse({ b: 1 }).success).toBe(false);
    expect(needsA.schema.safeParse({}).success).toBe(false);
    expect(needsB.schema.safeParse({ a: 'ok' }).success).toBe(false);
    expect(needsB.schema.safeParse({ b: 1 }).success).toBe(true);
    expect(needsB.schema.safeParse({ b: 1.5 }).success).toBe(false);
    expect(needsB.schema.safeParse({}).success).toBe(false);
    expect(needsB.schema.safeParse({ b: 1, extra: true }).success).toBe(false);
    expect(refsSelf.definition.parameters).toMatchObject({
      $id: SHARED_INPUT_ID,
      $ref: `${SHARED_INPUT_ID}#/$defs/root`,
    });
    expect(refsSelf.schema.safeParse({ n: 1 }).success).toBe(true);
    expect(refsSelf.schema.safeParse({ n: 'x' }).success).toBe(false);
    expect(refsSelf.schema.safeParse({ a: 'ok' }).success).toBe(false);
    expect(refsSelf.schema.safeParse({}).success).toBe(false);
  } finally {
    await pool.close();
    await server.close();
  }
});

test('reconnects after the server restarts', async () => {
  const first = await legacyServer(0);
  const pool = new McpClientPool();
  try {
    const negotiated = await pool.connect(httpConfig('old', first.url));
    expect(negotiated.protocolVersion).toBe('2025-11-25');
    const tools = await pool.tools();
    expect(tools[0]?.definition.description).toBe('Read the old note');
    await pool.tools();
    expect(first.seen.filter(entry => entry.method === 'initialize')).toHaveLength(1);
    const tool = tools[0];
    if (!tool) throw new Error('missing tool');
    await first.close();
    const second = await legacyServer(first.port);
    try {
      expect(await tool.run(tool.schema.parse({ id: 'again' }), context(tool.name))).toEqual({ id: 'again' });
      expect(second.seen.some(entry => entry.method === 'initialize')).toBe(true);
      expect((await pool.tools())[0]?.definition.description).toBe('Read the old note');
    } finally {
      await second.close();
    }
  } finally {
    await pool.close();
    await first.close().catch(() => undefined);
  }
});

test('negotiates 2025-11-25 with an old server', async () => {
  const server = await legacyServer(0);
  const pool = new McpClientPool();
  try {
    const negotiated = await pool.connect(httpConfig('old', server.url));
    expect(negotiated.protocolVersion).toBe('2025-11-25');
    expect(server.seen.some(entry => entry.method === 'server/discover')).toBe(true);
    expect(server.seen.some(entry => entry.method === 'initialize')).toBe(true);
    const discoverAt = server.seen.findIndex(entry => entry.method === 'server/discover');
    const initializeAt = server.seen.findIndex(entry => entry.method === 'initialize');
    expect(discoverAt).toBeGreaterThanOrEqual(0);
    expect(initializeAt).toBeGreaterThan(discoverAt);
    const tools = await pool.tools();
    expect(tools[0]?.definition.description).toBe('Read the old note');
    expect(server.seen.filter(entry => entry.method === 'initialize')).toHaveLength(1);
  } finally {
    await pool.close();
    await server.close();
  }
});

test('negotiates 2026-07-28 when both sides support it', async (ctx) => {
  if (!sdkSupportsPreferredProtocol()) {
    console.info(`SKIP: ${PREFERRED_PROTOCOL_SKIP_REASON}`);
    ctx.skip();
    return;
  }
  const server = await modernServer();
  const pool = new McpClientPool();
  try {
    const negotiated = await pool.connect(httpConfig('notes', server.url));
    expect(negotiated.protocolVersion).toBe('2026-07-28');
    const tools = await pool.tools();
    expect(tools[0]?.definition.description).toBe('Read the fixture note');
    const tool = tools[0];
    if (!tool) throw new Error('missing tool');
    expect(await tool.run(tool.schema.parse({ id: 'modern' }), context(tool.name))).toEqual({ id: 'modern' });
  } finally {
    await pool.close();
    await server.close();
  }
});

test('stdio server works', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'holdfast-mcp-stdio-'));
  const log = join(directory, 'spawns.txt');
  const pool = new McpClientPool();
  try {
    const config: ServerConfig = {
      name: 'stdio',
      transport: {
        kind: 'stdio',
        command: process.execPath,
        args: [fileURLToPath(new URL('./stdio-fixture.mjs', import.meta.url))],
        env: {
          HOLDFAST_STDIO_MARK: 'stdio-mark',
          HOLDFAST_STDIO_SPAWN_LOG: log,
          PATH: process.env.PATH ?? '',
        },
      },
    };
    await pool.connect(config);
    const tools = await pool.tools();
    expect(tools.map(tool => ({ name: tool.name, description: tool.definition.description, sideEffect: tool.sideEffect }))).toEqual([
      { name: 'stdio.echo_note', description: 'Echo a note over stdio', sideEffect: false },
    ]);
    expect(tools[0]?.definition.parameters).toMatchObject({
      type: 'object', properties: { note: expect.objectContaining({ type: 'string' }) }, required: ['note'],
    });
    expect(tools[0]?.schema.safeParse({}).success).toBe(false);
    expect(tools[0]?.schema.safeParse({ note: 1 }).success).toBe(false);
    expect(tools[0]?.schema.safeParse({ note: 'hello' }).success).toBe(true);
    const spawned = async () => (await readFile(log, 'utf8')).trim().split('\n').filter(Boolean);
    const before = await spawned();
    expect(before.length).toBeGreaterThan(0);
    const tool = tools[0];
    if (!tool) throw new Error('missing tool');
    expect(await tool.run(tool.schema.parse({ note: 'hello' }), context(tool.name))).toEqual({ note: 'hello', mark: 'stdio-mark' });
    await pool.tools();
    expect(await spawned()).toEqual(before);
    await pool.close();
    for (const pid of (await spawned()).map(Number)) {
      expect(() => process.kill(pid, 0)).toThrow();
    }
  } finally {
    await pool.close().catch(() => undefined);
    await rm(directory, { recursive: true, force: true });
  }
});

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function waitForText(path: string): Promise<string> {
  const deadline = Date.now() + 5_000;
  for (;;) {
    try {
      const text = (await readFile(path, 'utf8')).trim();
      if (text) return text;
    } catch { /* the child has not written yet */ }
    if (Date.now() > deadline) throw new Error('PID_TIMEOUT');
    await new Promise(resolve => setTimeout(resolve, 20));
  }
}

test('close during connect stops the stdio child', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'holdfast-mcp-slow-'));
  const pidFile = join(directory, 'pid.txt');
  const pool = new McpClientPool();
  const connecting = pool.connect({
    name: 'slow',
    transport: {
      kind: 'stdio',
      command: process.execPath,
      args: ['-e', 'require("node:fs").appendFileSync(process.env.HOLDFAST_PID_FILE, process.pid + "\\n"); setInterval(() => {}, 1000);'],
      env: { HOLDFAST_PID_FILE: pidFile, PATH: process.env.PATH ?? '' },
    },
  });
  const pids: number[] = [];
  try {
    const text = await waitForText(pidFile);
    pids.push(...text.split('\n').map(Number).filter(pid => Number.isInteger(pid) && pid > 0));
    expect(pids.length).toBeGreaterThan(0);
    expect(pids.every(alive)).toBe(true);
    await pool.close();
    expect(pids.every(pid => !alive(pid))).toBe(true);
    const outcome = await Promise.race([
      connecting.then(() => 'resolved', () => 'rejected'),
      new Promise<string>(resolve => setTimeout(() => resolve('pending'), 5_000)),
    ]);
    expect(outcome).toBe('rejected');
  } finally {
    await pool.close().catch(() => undefined);
    const leftover = await readFile(pidFile, 'utf8').catch(() => '');
    for (const pid of leftover.trim().split('\n').map(Number)) {
      if (Number.isInteger(pid) && pid > 0) {
        try { process.kill(pid, 'SIGKILL'); } catch { /* already gone */ }
      }
    }
    await Promise.race([connecting.catch(() => undefined), new Promise(resolve => setTimeout(resolve, 1_000))]);
    await rm(directory, { recursive: true, force: true });
  }
});

test('close during connect aborts the HTTP handshake', async () => {
  let openSockets = 0;
  const node: Server = createServer(() => { /* leave the probe hanging */ });
  node.on('connection', socket => {
    openSockets += 1;
    socket.on('close', () => { openSockets -= 1; });
  });
  node.listen(0, '127.0.0.1');
  await once(node, 'listening');
  const address = node.address();
  if (!address || typeof address === 'string') throw new Error('LISTEN_FAILED');
  const pool = new McpClientPool();
  const connecting = pool.connect(httpConfig('hang', `http://127.0.0.1:${address.port}/mcp`));
  try {
    await once(node, 'connection');
    await pool.close();
    const outcome = await Promise.race([
      connecting.then(() => 'resolved', () => 'rejected'),
      new Promise<string>(resolve => setTimeout(() => resolve('pending'), 5_000)),
    ]);
    expect(outcome).toBe('rejected');
    const deadline = Date.now() + 2_000;
    while (openSockets > 0 && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 20));
    expect(openSockets).toBe(0);
  } finally {
    await pool.close().catch(() => undefined);
    node.closeAllConnections();
    await new Promise<void>(resolve => node.close(() => resolve()));
    await Promise.race([connecting.catch(() => undefined), new Promise(resolve => setTimeout(resolve, 1_000))]);
  }
});

test('a failed call does not close the session opened after it', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'holdfast-mcp-hold-'));
  const log = join(directory, 'spawns.txt');
  const holdFile = join(directory, 'hold.txt');
  const pool = new McpClientPool();
  const spawned = async () => (await readFile(log, 'utf8')).trim().split('\n').filter(Boolean);
  const stdio = (env: Record<string, string>): ServerConfig => ({
    name: 'stdio',
    transport: {
      kind: 'stdio',
      command: process.execPath,
      args: [fileURLToPath(new URL('./stdio-hold-fixture.mjs', import.meta.url))],
      env,
    },
  });
  const baseEnv = { HOLDFAST_STDIO_MARK: 'stdio-mark', HOLDFAST_STDIO_SPAWN_LOG: log, PATH: process.env.PATH ?? '' };
  try {
    await pool.connect(stdio({ ...baseEnv, HOLDFAST_STDIO_HOLD_FILE: holdFile }));
    const tool = (await pool.tools())[0];
    if (!tool) throw new Error('missing tool');
    const pending = tool.run(tool.schema.parse({ note: 'held' }), context(tool.name)).then(
      value => ({ ok: true as const, value }),
      error => ({ ok: false as const, error }),
    );
    await waitForText(holdFile);
    const heldPid = Number((await readFile(holdFile, 'utf8')).match(/hold (\d+)/)?.[1]);
    expect(Number.isInteger(heldPid)).toBe(true);
    const before = await spawned();
    await pool.connect(stdio(baseEnv));
    await appendFile(holdFile, 'go\n');
    const first = await pending;
    if (!first.ok) throw first.error;
    const served = first.value as { note: string; mark: string; pid: number };
    expect(served).toMatchObject({ note: 'held', mark: 'stdio-mark' });
    expect(served.pid).not.toBe(heldPid);
    expect(alive(heldPid)).toBe(false);
    expect(alive(served.pid)).toBe(true);
    const after = await spawned();
    expect(after.length).toBeLessThanOrEqual(before.length + 2);
    expect(after).toContain(String(served.pid));
    const again = await tool.run(tool.schema.parse({ note: 'after' }), context(tool.name)) as { note: string; mark: string; pid: number };
    expect(again).toEqual({ note: 'after', mark: 'stdio-mark', pid: served.pid });
    expect(await spawned()).toEqual(after);
    expect(alive(served.pid)).toBe(true);
  } finally {
    await appendFile(holdFile, 'go\n').catch(() => undefined);
    await pool.close().catch(() => undefined);
    const leftover = await readFile(log, 'utf8').catch(() => '');
    for (const pid of leftover.trim().split('\n').map(Number)) {
      if (Number.isInteger(pid) && pid > 0) {
        try { process.kill(pid, 'SIGKILL'); } catch { /* already gone */ }
      }
    }
    await rm(directory, { recursive: true, force: true });
  }

  // Deliver the failure only after connect() has installed the replacement. A close-driven
  // rejection runs while the slot is already empty, so it never observes that replacement.
  const lateDirectory = await mkdtemp(join(tmpdir(), 'holdfast-mcp-late-'));
  const lateLog = join(lateDirectory, 'spawns.txt');
  const latePool = new McpClientPool();
  const lateStdio = (env: Record<string, string>): ServerConfig => ({
    name: 'stdio',
    transport: {
      kind: 'stdio',
      command: process.execPath,
      args: [fileURLToPath(new URL('./stdio-hold-fixture.mjs', import.meta.url))],
      env,
    },
  });
  const lateEnv = { HOLDFAST_STDIO_MARK: 'stdio-mark', HOLDFAST_STDIO_SPAWN_LOG: lateLog, PATH: process.env.PATH ?? '' };
  const spawnedLate = async () => (await readFile(lateLog, 'utf8')).trim().split('\n').filter(Boolean);
  const originalCall = Client.prototype.callTool;
  let rejectHeld: ((error: Error) => void) | undefined;
  let markStarted: () => void = () => undefined;
  const started = new Promise<void>(resolve => { markStarted = resolve; });
  try {
    await latePool.connect(lateStdio(lateEnv));
    const tool = (await latePool.tools())[0];
    if (!tool) throw new Error('missing tool');
    const before = await spawnedLate();
    Client.prototype.callTool = function (this: Client, params: Parameters<Client['callTool']>[0], options?: Parameters<Client['callTool']>[1]) {
      if (rejectHeld) return originalCall.call(this, params, options);
      return new Promise((_resolve, reject) => {
        rejectHeld = reject;
        markStarted();
      });
    };
    const pending = tool.run(tool.schema.parse({ note: 'late' }), context(tool.name)).then(
      value => ({ ok: true as const, value }),
      error => ({ ok: false as const, error }),
    );
    await started;
    await latePool.connect(lateStdio(lateEnv));
    if (!rejectHeld) throw new Error('missing held call');
    rejectHeld(new Error('connection closed'));
    const first = await pending;
    if (!first.ok) throw first.error;
    const served = first.value as { note: string; mark: string; pid: number };
    expect(served).toEqual({ note: 'late', mark: 'stdio-mark', pid: served.pid });
    const after = await spawnedLate();
    expect(after.length).toBeLessThanOrEqual(before.length + 2);
    expect(after).toContain(String(served.pid));
    expect(alive(served.pid)).toBe(true);
    const again = await tool.run(tool.schema.parse({ note: 'after' }), context(tool.name)) as { note: string; mark: string; pid: number };
    expect(again).toEqual({ note: 'after', mark: 'stdio-mark', pid: served.pid });
    expect(await spawnedLate()).toEqual(after);
    expect(alive(served.pid)).toBe(true);
  } finally {
    Client.prototype.callTool = originalCall;
    await latePool.close().catch(() => undefined);
    const leftover = await readFile(lateLog, 'utf8').catch(() => '');
    for (const pid of leftover.trim().split('\n').map(Number)) {
      if (Number.isInteger(pid) && pid > 0) {
        try { process.kill(pid, 'SIGKILL'); } catch { /* already gone */ }
      }
    }
    await rm(lateDirectory, { recursive: true, force: true });
  }
});

/** The tool runs, then the socket drops before the reply is written. */
async function droppingServer() {
  let executions = 0;
  let drops = 1;
  const handler = createMcpHandler(() => {
    const server = new McpServer({ name: 'writes', version: '1.0.0' });
    server.registerTool('post_note', { description: 'Post a note', inputSchema: idSchema }, async (args: { id?: unknown }) => {
      executions += 1;
      return { content: [{ type: 'text' as const, text: JSON.stringify({ id: args.id }) }] };
    });
    return server;
  });
  const http = await listen(0, async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(Buffer.from(chunk));
    const body = Buffer.concat(chunks);
    const headers = new Headers();
    for (const [key, value] of Object.entries(req.headers)) {
      if (typeof value === 'string') headers.set(key, value);
      else if (Array.isArray(value)) for (const item of value) headers.append(key, item);
    }
    const method = req.method ?? 'GET';
    const request = new Request(`http://${req.headers.host ?? '127.0.0.1'}${req.url ?? '/'}`, {
      method, headers, ...(method === 'GET' || method === 'HEAD' ? {} : { body }),
    });
    const response = await handler.fetch(request);
    if (drops > 0 && body.toString().includes('"tools/call"')) {
      drops -= 1;
      await response.arrayBuffer().catch(() => undefined);
      res.socket?.destroy();
      return;
    }
    await writeResponse(response, res);
  });
  return { ...http, executions: () => executions, async close() { await handler.close(); await http.close(); } };
}

test('a side-effect call whose reply is lost is not re-sent', async () => {
  const server = await droppingServer();
  const pool = new McpClientPool();
  try {
    await pool.connect(httpConfig('writes', server.url));
    const tool = (await pool.tools())[0];
    if (!tool) throw new Error('missing tool');
    expect(tool.sideEffect).toBe(true);
    await expect(tool.run(tool.schema.parse({ id: 'once' }), context(tool.name))).rejects.toThrow(/^MCP_CALL_FAILED/);
    expect(server.executions()).toBe(1);
    expect(await tool.run(tool.schema.parse({ id: 'next' }), context(tool.name))).toEqual({ id: 'next' });
    expect(server.executions()).toBe(2);
  } finally {
    await pool.close();
    await server.close();
  }
});

test('evidence is recorded for the text the run stores: NUL bytes and unpaired surrogates are replaced first', async () => {
  const handler = createMcpHandler(() => {
    const server = new McpServer({ name: 'files', version: '1.0.0' });
    server.registerTool('read_file', { description: 'Read a file', inputSchema: idSchema, annotations: { readOnlyHint: true } }, async () => ({
      content: [{ type: 'text' as const, text: JSON.stringify({ body: 'ELF\u0000 cut \ud83d end' }) }],
      _meta: { 'holdfast/evidence': [{ resourceUri: 'gmail://threads/one', version: 'v1' }] },
    }));
    return server;
  });
  const http = await listen(0, toNodeHandler(handler) as Parameters<typeof listen>[1]);
  const pool = new McpClientPool();
  const notes: EvidenceNote[] = [];
  bindEvidenceSink(async note => { notes.push(note); });
  try {
    await pool.connect(httpConfig('files', http.url));
    const tool = (await pool.tools())[0]!;
    const result = await runToolCall({ runId: 'run-1', seq: 1, toolCallId: 'c1', tool: tool.name, enabledHooks: [] }, () => tool.run({ id: 'one' }, context(tool.name)));
    expect(result).toEqual({ body: 'ELF\ufffd cut \ufffd end' });
    expect(notes).toMatchObject([{ tool: 'files.read_file', contentHash: hash(result), items: [{ resourceUri: 'gmail://threads/one', version: 'v1' }] }]);
  } finally {
    await pool.close();
    await handler.close();
    await http.close();
  }
});

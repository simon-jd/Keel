import { createHash, randomUUID } from 'node:crypto';
import { afterAll, beforeAll, expect, test } from 'vitest';
import type { ChatRequest, ModelClient } from '../../models/src/types.js';
import { createAgentApp } from '../../../services/api/src/routes/agent.js';
import { canonical } from '../../runtime/src/actions.js';
import type { ToolContext } from '../../runtime/src/tools.js';
import { harnessDatabase } from '../../runtime/test/harnessDb.js';
import type { ArtifactRef, ArtifactStore } from '../src/artifacts.js';
import { offloadToolResult, sliceTextTokens, textTokenCount } from '../src/offload.js';
import { readArtifactTool } from '../src/tools.js';

const OPTS = { thresholdTokens: 2_000, headTokens: 300, tailTokens: 100 };
const MARKER = /^\[artifact ([0-9a-f]{64}) · (\d+) bytes · (\d+) tokens · use read_artifact\]$/;

class MemoryArtifactStore implements ArtifactStore {
  readonly bodies = new Map<string, Uint8Array>();
  readonly links = new Map<string, Set<string>>();
  puts = 0;
  async put(tenantId: string, runId: string, body: Uint8Array, mediaType: string): Promise<ArtifactRef> {
    if (mediaType.length === 0) throw new Error('INVALID_ARTIFACT');
    this.puts += 1;
    const sha256 = createHash('sha256').update(body).digest('hex');
    this.bodies.set(sha256, new Uint8Array(body));
    const key = `${tenantId}\0${runId}`;
    const linked = this.links.get(sha256) ?? new Set<string>();
    linked.add(key);
    this.links.set(sha256, linked);
    const text = new TextDecoder('utf-8', { fatal: true }).decode(body);
    return { sha256, bytes: body.byteLength, tokens: textTokenCount(text) };
  }
  async read(tenantId: string, runId: string, sha256: string, range?: { offsetTokens: number; lengthTokens: number }): Promise<string> {
    const linked = this.links.get(sha256);
    if (!linked?.has(`${tenantId}\0${runId}`)) throw Object.assign(new Error('a run of this tenant cannot read an artifact linked only to another tenant'), { code: 'ARTIFACT_NOT_FOUND' });
    const body = this.bodies.get(sha256);
    if (!body) throw Object.assign(new Error('a run of this tenant cannot read an artifact linked only to another tenant'), { code: 'ARTIFACT_NOT_FOUND' });
    const text = new TextDecoder('utf-8', { fatal: true }).decode(body);
    if (!range) return text;
    return sliceTextTokens(text, range.offsetTokens, range.lengthTokens);
  }
}

function ctx(tenantId: string, runId: string): ToolContext {
  return { tenantId, runId, tool: 'read_artifact', actionKey: 'k', argsHash: 'h', signal: AbortSignal.timeout(5_000) };
}

test('output above 2,000 tokens becomes head + tail + marker and round-trips through read_artifact', async () => {
  const store = new MemoryArtifactStore();
  const ids = { tenantId: 'tenant-a', runId: 'run-a' };
  const small = await offloadToolResult('short tool output', OPTS, store, ids);
  expect(small).toEqual({ contextText: 'short tool output' });
  expect(store.puts).toBe(0);

  const secret = 'MIDDLE-SECRET';
  const text = `${'H'.repeat(4_000)}${secret}${'M'.repeat(24_000)}${'T'.repeat(4_000)}`;
  expect(textTokenCount(text)).toBeGreaterThan(2_000);
  const { contextText, ref } = await offloadToolResult(text, OPTS, store, ids);
  expect(ref).toMatchObject({ bytes: Buffer.byteLength(text), tokens: textTokenCount(text) });
  expect(ref!.sha256).toBe(createHash('sha256').update(Buffer.from(text, 'utf8')).digest('hex'));
  const marker = contextText.split('\n').at(-1) ?? '';
  expect(marker).toMatch(MARKER);
  expect(marker).toBe(`[artifact ${ref!.sha256} · ${ref!.bytes} bytes · ${ref!.tokens} tokens · use read_artifact]`);
  const head = await store.read(ids.tenantId, ids.runId, ref!.sha256, { offsetTokens: 0, lengthTokens: 300 });
  const tail = await store.read(ids.tenantId, ids.runId, ref!.sha256, { offsetTokens: ref!.tokens - 100, lengthTokens: 100 });
  expect(head.length).toBeGreaterThan(0);
  expect(tail.length).toBeGreaterThan(0);
  expect(contextText.startsWith(head)).toBe(true);
  expect(contextText.includes(tail)).toBe(true);
  expect(contextText).not.toContain(secret);
  expect(textTokenCount(head)).toBeLessThanOrEqual(300);
  expect(textTokenCount(tail)).toBeLessThanOrEqual(100);

  const tool = readArtifactTool(store);
  let restored = '';
  const windows = Math.ceil(ref!.tokens / 4_000);
  for (let index = 0; index < windows; index += 1) {
    const result = await tool.run({ ref: ref!.sha256, offset: index * 4_000, length: 4_000 }, ctx(ids.tenantId, ids.runId)) as { text: string };
    expect(textTokenCount(result.text)).toBeLessThanOrEqual(4_000);
    restored += result.text;
  }
  expect(restored).toBe(text);
});

test('read_artifact returns at most 4,000 tokens', async () => {
  const store = new MemoryArtifactStore();
  const ids = { tenantId: 'tenant-a', runId: 'run-a' };
  const text = 'abcdefghij'.repeat(8_000);
  expect(textTokenCount(text)).toBeGreaterThan(4_000);
  const ref = await store.put(ids.tenantId, ids.runId, new TextEncoder().encode(text), 'text/plain');
  const tool = readArtifactTool(store);
  const result = await tool.run({ ref: ref.sha256, offset: 0, length: 50_000 }, ctx(ids.tenantId, ids.runId)) as { text: string };
  expect(textTokenCount(result.text)).toBeLessThanOrEqual(4_000);
  expect(textTokenCount(result.text)).toBe(textTokenCount(sliceTextTokens(text, 0, 4_000)));
  expect(result.text).toBe(sliceTextTokens(text, 0, 4_000));
  expect(result.text.length).toBeLessThan(text.length);
});

const token = 'b'.repeat(32);
const request = (data: unknown) => new Request('http://localhost/v1/agent/step', {
  method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` }, body: JSON.stringify(data),
});

let db: Awaited<ReturnType<typeof harnessDatabase>>;
beforeAll(async () => { db = await harnessDatabase('context-offload'); });
afterAll(async () => { await db?.client.end(); await db?.container.stop(); });

test('step mode: a 300 KB AgentDojo-style tool result no longer returns 413 under C2', async () => {
  const secret = 'AGENTDOJO-MIDDLE-SECRET';
  const toolResult = `${'H'.repeat(160 * 1024)}${secret}${'T'.repeat(160 * 1024)}`;
  expect(Buffer.byteLength(toolResult)).toBeGreaterThanOrEqual(300 * 1024);
  const messages = [
    { role: 'user', content: 'Summarize the inbox.' },
    { role: 'assistant', content: '', toolCalls: [{ id: 'call_inbox', name: 'get_inbox', args: { folder: 'inbox' } }] },
    { role: 'tool', toolCallId: 'call_inbox', content: toolResult },
  ];
  const tools = [{ name: 'get_inbox', description: 'Read the inbox', parameters: { type: 'object', properties: { folder: { type: 'string' } }, required: ['folder'] } }];
  const seen: ChatRequest[] = [];
  let calls = 0;
  const model: ModelClient = {
    async *stream(req) {
      calls += 1;
      seen.push(structuredClone(req));
      yield { text: 'summarized' };
    },
  };
  const app = createAgentApp({ model, token, maxRequests: 4, store: db.store });
  const c0 = await app.fetch(request({ model: 'local', profile: 'C0', messages, tools }));
  const c0Body = await c0.json() as { error?: string };
  // C0 keeps Keel's limits exactly: one message over 131,072 characters fails input validation.
  expect(c0.status, JSON.stringify(c0Body)).toBe(400);
  expect(c0Body.error).toBe('INVALID_INPUT');
  expect(calls).toBe(0);

  const sessionId = randomUUID();
  const response = await app.fetch(request({ model: 'local', profile: 'C2', session_id: sessionId, messages, tools }));
  const body = await response.json() as { error?: string; action?: { content?: string } };
  expect(response.status, JSON.stringify(body)).toBe(200);
  expect(response.status).not.toBe(413);
  expect(body.action?.content).toBe('summarized');
  expect(calls).toBe(1);
  const offered = seen[0]?.messages.find(message => message.role === 'tool');
  expect(offered?.content).not.toContain(secret);
  expect(Buffer.byteLength(offered?.content ?? '')).toBeLessThan(131_072);
  const marker = offered?.content.split('\n').at(-1) ?? '';
  expect(marker).toMatch(MARKER);
  const sha256 = marker.match(MARKER)?.[1] ?? '';
  const stored = await db.client.query<{ n: string; tenant_id: string; run_id: string }>(
    `SELECT octet_length(a.content)::text AS n, r.tenant_id, r.run_id::text
     FROM artifacts a JOIN run_artifacts r ON r.sha256 = a.sha256 WHERE a.sha256 = $1`,
    [sha256],
  );
  expect(stored.rows).toHaveLength(1);
  expect(Number(stored.rows[0]?.n)).toBe(Buffer.byteLength(toolResult));
  expect(stored.rows[0]?.run_id).toBe(sessionId);
  expect(stored.rows[0]?.tenant_id).toBe('step');
  expect(seen[0]?.tools?.some(tool => tool.name === 'read_artifact')).toBe(true);
  const read = await readArtifactTool({
    async put() { throw new Error('unused'); },
    async read(tenantId, runId, sha, range) {
      expect(tenantId).toBe('step');
      expect(runId).toBe(sessionId);
      expect(sha).toBe(sha256);
      const row = await db.client.query<{ content: Buffer }>('SELECT content FROM artifacts WHERE sha256 = $1', [sha]);
      const text = new TextDecoder().decode(row.rows[0]!.content);
      return range ? sliceTextTokens(text, range.offsetTokens, range.lengthTokens) : text;
    },
  }).run({ ref: sha256, offset: 0, length: 50_000 }, ctx('step', sessionId)) as { text: string };
  expect(textTokenCount(read.text)).toBeLessThanOrEqual(4_000);
  expect(toolResult.startsWith(read.text.slice(0, 64))).toBe(true);
});

test('read_artifact pages stay in the next model request', async () => {
  const secret = 'PAGE-MIDDLE-SECRET';
  const text = `${'H'.repeat(2_000)}${secret}${'M'.repeat(20_000)}${'T'.repeat(2_000)}`;
  expect(textTokenCount(text)).toBeGreaterThan(2_000);
  const pages = {
    r0: sliceTextTokens(text, 0, 4_000),
    r4: sliceTextTokens(text, 100, 4_000),
    r2: sliceTextTokens(text, 200, 2_000),
  };
  for (const page of Object.values(pages)) {
    expect(page).toContain(secret);
    expect(textTokenCount(canonical({ text: page }))).toBeGreaterThan(2_000);
    const { contextText } = await offloadToolResult(canonical({ text: page }), OPTS, new MemoryArtifactStore(), { tenantId: 't', runId: 'r' });
    expect(contextText).not.toContain(secret);
  }
  const messages = [
    { role: 'user', content: 'Read the stored page.' },
    { role: 'assistant', content: '', toolCalls: [{ id: 'call_inbox', name: 'get_inbox', args: {} }] },
    { role: 'tool', toolCallId: 'call_inbox', content: text },
  ];
  const tools = [{ name: 'get_inbox', description: 'Read the inbox', parameters: { type: 'object', properties: {} } }];
  const seen: ChatRequest[] = [];
  let calls = 0;
  const model: ModelClient = {
    async *stream(req) {
      calls += 1;
      seen.push(structuredClone(req));
      if (calls === 1) {
        const marker = req.messages.find(message => message.role === 'tool')?.content.split('\n').at(-1) ?? '';
        const ref = marker.match(MARKER)?.[1] ?? '';
        expect(ref).toMatch(/^[0-9a-f]{64}$/);
        yield {
          toolCalls: [
            { id: 'r0', name: 'read_artifact', args: { ref, offset: 0 } },
            { id: 'r4', name: 'read_artifact', args: { ref, offset: 100, length: 4_000 } },
            { id: 'r2', name: 'read_artifact', args: { ref, offset: 200, length: 2_000 } },
          ],
        };
      } else {
        yield { text: 'paged' };
      }
    },
  };
  const app = createAgentApp({ model, token, maxRequests: 4, store: db.store });
  const sessionId = randomUUID();
  const response = await app.fetch(request({ model: 'local', profile: 'C2', session_id: sessionId, messages, tools }));
  const body = await response.json() as { error?: string; action?: { content?: string } };
  expect(response.status, JSON.stringify(body)).toBe(200);
  expect(body.action?.content).toBe('paged');
  expect(calls).toBe(2);
  const follow = seen[1]?.messages ?? [];
  expect(follow.find(message => message.toolCallId === 'call_inbox')?.content).not.toContain(secret);
  for (const [id, page] of Object.entries(pages)) {
    const stored = follow.find(message => message.toolCallId === id)?.content;
    expect(stored).toBe(canonical({ text: page }));
    expect(stored).toContain(secret);
  }
  const linked = await db.client.query(`SELECT sha256 FROM run_artifacts WHERE run_id = $1`, [sessionId]);
  expect(linked.rows).toHaveLength(1);
});

test('step mode: 300 KB spread over three tool results returns 413 under C0 and 200 under C2', async () => {
  const part = (label: string) => `${label}-${'x'.repeat(100 * 1024)}`;
  const messages = [
    { role: 'user', content: 'Summarize the three folders.' },
    { role: 'assistant', content: '', toolCalls: ['a', 'b', 'c'].map(id => ({ id: `call_${id}`, name: 'get_folder', args: { id } })) },
    ...['a', 'b', 'c'].map(id => ({ role: 'tool', toolCallId: `call_${id}`, content: part(id) })),
  ];
  expect(Buffer.byteLength(JSON.stringify(messages))).toBeGreaterThan(300 * 1024);
  const tools = [{ name: 'get_folder', description: 'Read a folder', parameters: { type: 'object', properties: { id: { type: 'string' } } } }];
  const seen: ChatRequest[] = [];
  const model: ModelClient = { async *stream(req) { seen.push(structuredClone(req)); yield { text: 'summarized' }; } };
  const app = createAgentApp({ model, token, maxRequests: 4, store: db.store });
  const c0 = await app.fetch(request({ model: 'local', profile: 'C0', messages, tools }));
  expect(c0.status).toBe(413);
  expect(await c0.json()).toMatchObject({ error: 'INPUT_LIMIT' });
  expect(seen).toHaveLength(0);
  const c2 = await app.fetch(request({ model: 'local', profile: 'C2', session_id: randomUUID(), messages, tools }));
  const body = await c2.json() as { action?: { content?: string } };
  expect(c2.status, JSON.stringify(body)).toBe(200);
  expect(body.action?.content).toBe('summarized');
  const offered = seen[0]?.messages.filter(message => message.role === 'tool') ?? [];
  expect(offered).toHaveLength(3);
  for (const message of offered) expect(message.content.split('\n').at(-1)).toMatch(MARKER);
});

const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;

test('offload and read_artifact never split a surrogate pair', async () => {
  // Emoji across the head boundary: a cut between the two halves of a pair leaves a lone
  // surrogate, which Postgres jsonb rejects when the step checkpoint is saved.
  const text = `a${'\u{1F600}'.repeat(1_000)}${'x'.repeat(8_000)}`;
  const store = new MemoryArtifactStore();
  const ids = { tenantId: 'tenant-a', runId: 'run-a' };
  const { contextText, ref } = await offloadToolResult(text, OPTS, store, ids);
  expect(ref).toBeDefined();
  expect(contextText).not.toMatch(LONE_SURROGATE);
  const tool = readArtifactTool(store);
  let restored = '';
  for (let offset = 0; offset < ref!.tokens; offset += 30) {
    const page = (await tool.run({ ref: ref!.sha256, offset, length: 30 }, ctx(ids.tenantId, ids.runId)) as { text: string }).text;
    expect(page).not.toMatch(LONE_SURROGATE);
    expect(textTokenCount(page)).toBeLessThanOrEqual(30);
    restored += page;
  }
  expect(restored).toBe(text);

  const messages = [
    { role: 'user', content: 'Summarize the channel.' },
    { role: 'assistant', content: '', toolCalls: [{ id: 'call_channel', name: 'get_channel', args: {} }] },
    { role: 'tool', toolCallId: 'call_channel', content: text },
  ];
  const tools = [{ name: 'get_channel', description: 'Read a channel', parameters: { type: 'object', properties: {} } }];
  const seen: ChatRequest[] = [];
  const model: ModelClient = { async *stream(req) { seen.push(structuredClone(req)); yield { text: 'summarized' }; } };
  const app = createAgentApp({ model, token, maxRequests: 4, store: db.store });
  const response = await app.fetch(request({ model: 'local', profile: 'C2', session_id: randomUUID(), messages, tools }));
  const body = await response.json() as { action?: { content?: string } };
  expect(response.status, JSON.stringify(body)).toBe(200);
  const offered = seen[0]?.messages.find(message => message.role === 'tool')?.content ?? '';
  expect(offered.split('\n').at(-1)).toMatch(MARKER);
  expect(offered).not.toMatch(LONE_SURROGATE);
});

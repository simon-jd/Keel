import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { readFileSync } from 'node:fs';
import { expect, test } from 'vitest';
import { createRouter, ModelError } from '../../models/src/router.js';
import type { Message, ModelClient, ToolDef } from '../../models/src/types.js';
import { contextPressure } from '../src/pressure.js';
import { estimatePromptTokens } from '../src/tokens.js';

// Spec 0.3 fallback: character count of the request, divided by 3.5.
// Counted characters are message content, tool-call id, tool-call name, JSON tool-call
// arguments, tool-call id on tool results, and each tool's name, description and parameter JSON.
// Role names and JSON syntax around the chat request are not counted.
function countedChars(messages: Message[], tools: ToolDef[]): number {
  let chars = 0;
  for (const message of messages) {
    chars += message.content.length;
    if (message.toolCallId !== undefined) chars += message.toolCallId.length;
    for (const call of message.toolCalls ?? []) chars += call.id.length + call.name.length + JSON.stringify(call.args).length;
  }
  for (const tool of tools) chars += tool.name.length + tool.description.length + JSON.stringify(tool.parameters).length;
  return chars;
}

function listen(onRequest: (req: IncomingMessage, body: string, res: ServerResponse) => void): Promise<{ origin: string; close(): Promise<void> }> {
  const server = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(Buffer.from(chunk));
    onRequest(req, Buffer.concat(chunks).toString('utf8'), res);
  });
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      if (!address || typeof address === 'string') { reject(new Error('PORT')); return; }
      resolve({
        origin: `http://127.0.0.1:${address.port}`,
        close: () => new Promise((done, fail) => server.close((error) => error ? fail(error) : done())),
      });
    });
  });
}

const pricing = { inputPerMillion: 0, outputPerMillion: 0 };

test('exact count comes from /tokenize for openaiCompatible routes', async () => {
  const seen: { url?: string; body?: unknown } = {};
  const server = await listen((req, raw, res) => {
    seen.url = req.url ?? '';
    seen.body = JSON.parse(raw) as unknown;
    const tokens = new Array<number>(128).fill(1);
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ count: tokens.length, max_model_len: 32768, tokens }));
  });
  try {
    const messages: Message[] = [{ role: 'user', content: 'weather?' }];
    const tools: ToolDef[] = [{ name: 'weather', description: 'weather', parameters: { type: 'object', properties: { city: { type: 'string' } } } }];
    const client = createRouter({
      other: { provider: 'openaiCompatible', endpoint: 'http://127.0.0.1:1/v1', model: 'other-model', pricing },
      local: { provider: 'openaiCompatible', endpoint: `${server.origin}/v1`, model: 'Qwen/Qwen3-8B-AWQ', pricing },
    });
    await expect(estimatePromptTokens({ model: 'local', messages, tools }, client)).resolves.toEqual({ tokens: 128, exact: true });
    expect(seen.url).toBe('/tokenize');
    expect(seen.body).toEqual({
      model: 'Qwen/Qwen3-8B-AWQ',
      messages: [{ role: 'user', content: 'weather?' }],
      tools: [{ type: 'function', function: { name: 'weather', description: 'weather', parameters: tools[0]!.parameters } }],
      add_generation_prompt: true,
      add_special_tokens: false,
    });
  } finally {
    await server.close();
  }
});

test('tokenize sends the route enable_thinking and omits it when unset', async () => {
  const seen: unknown[] = [];
  const server = await listen((_req, raw, res) => {
    seen.push(JSON.parse(raw) as unknown);
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ count: 4, tokens: [1, 2, 3, 4] }));
  });
  try {
    const messages: Message[] = [{ role: 'user', content: 'weather?' }];
    const tools: ToolDef[] = [{ name: 'weather', description: 'weather', parameters: { type: 'object', properties: { city: { type: 'string' } } } }];
    const wireTools = [{ type: 'function', function: { name: 'weather', description: 'weather', parameters: tools[0]!.parameters } }];
    const base = { provider: 'openaiCompatible' as const, endpoint: `${server.origin}/v1`, model: 'Qwen/Qwen3-8B-AWQ', pricing };
    const prompt = { model: 'local', messages, tools };
    const off = createRouter({ local: { ...base, chatTemplateKwargs: { enable_thinking: false } } });
    await expect(estimatePromptTokens(prompt, off)).resolves.toEqual({ tokens: 4, exact: true });
    const on = createRouter({ local: { ...base, chatTemplateKwargs: { enable_thinking: true } } });
    await expect(estimatePromptTokens(prompt, on)).resolves.toEqual({ tokens: 4, exact: true });
    const unset = createRouter({ local: { ...base, chatTemplateKwargs: {} } });
    await expect(estimatePromptTokens(prompt, unset)).resolves.toEqual({ tokens: 4, exact: true });
    const shared = { model: 'Qwen/Qwen3-8B-AWQ', messages: [{ role: 'user', content: 'weather?' }], tools: wireTools, add_generation_prompt: true, add_special_tokens: false };
    expect(seen[0]).toEqual({ ...shared, chat_template_kwargs: { enable_thinking: false } });
    expect(seen[1]).toEqual({ ...shared, chat_template_kwargs: { enable_thinking: true } });
    expect(seen[2]).toEqual(shared);
    expect(seen[2]).not.toHaveProperty('chat_template_kwargs');
    expect(() => createRouter({ api: { provider: 'openai', endpoint: `${server.origin}/v1`, model: 'gpt-4.1-mini-2025-04-14', chatTemplateKwargs: { enable_thinking: false } } })).toThrow(ModelError);
  } finally {
    await server.close();
  }
});

test('fallback estimate is chars/3.5 and marked exact=false', async () => {
  let calls = 0;
  const server = await listen((_req, _raw, res) => { calls += 1; res.writeHead(500); res.end(); });
  try {
    const messages: Message[] = [
      { role: 'user', content: 'x'.repeat(35) },
      { role: 'assistant', content: '', toolCalls: [{ id: 'c1', name: 'lookup', args: { q: 'a' } }] },
      { role: 'tool', content: 'done', toolCallId: 'c1' },
    ];
    const tools: ToolDef[] = [{ name: 'lookup', description: 'find', parameters: { type: 'object' } }];
    const client = createRouter({
      api: { provider: 'openai', endpoint: `${server.origin}/v1`, model: 'gpt-4.1-mini-2025-04-14' },
    });
    await expect(estimatePromptTokens({ model: 'api', messages, tools }, client)).resolves.toEqual({ tokens: countedChars(messages, tools) / 3.5, exact: false });
    expect(calls).toBe(0);
    const plain: ModelClient = { async *stream() { /* no generation */ } };
    const only: Message[] = [{ role: 'user', content: 'x'.repeat(35) }];
    await expect(estimatePromptTokens({ model: 'api', messages: only, tools: [] }, plain)).resolves.toEqual({ tokens: 10, exact: false });
  } finally {
    await server.close();
  }
});

test('context pressure is tokens divided by window minus reserve', () => {
  const limits = JSON.parse(readFileSync(new URL('../../models/src/limits.json', import.meta.url), 'utf8')) as Record<string, { window: number; reserve: number }>;
  expect(limits['Qwen3-8B-AWQ']).toEqual({ window: 32768, reserve: 4096 });
  expect(limits['Qwen3-14B-AWQ']).toEqual({ window: 32768, reserve: 4096 });
  expect(contextPressure(14336, limits['Qwen3-8B-AWQ']!.window, limits['Qwen3-8B-AWQ']!.reserve)).toBe(0.5);
  expect(contextPressure(0, 32768, 4096)).toBe(0);
  expect(() => contextPressure(1, 4096, 4096)).toThrow(/INVALID_PRESSURE/);
});

// Runs only under HOLDFAST_REAL_VLLM=1 (make test-real-vllm) and when a vLLM server is already up.
// This test never starts vLLM.
test('tokenize count and the following usage.prompt_tokens differ by at most 1%', async (ctx) => {
  const probed = await probeVllm();
  if ('reason' in probed) {
    console.info(`skip: ${probed.reason}`);
    ctx.skip();
    return;
  }
  const messages: Message[] = [{ role: 'user', content: 'Reply with the single word ready. '.repeat(80) }];
  const tools: ToolDef[] = [{ name: 'echo', description: 'repeat text', parameters: { type: 'object', properties: { text: { type: 'string' } }, required: ['text'] } }];
  const client = createRouter({
    local: { provider: 'openaiCompatible', endpoint: 'http://127.0.0.1:18000/v1', model: probed.model, pricing, ...(probed.apiKey === undefined ? {} : { apiKey: probed.apiKey }) },
  });
  const metered = await estimatePromptTokens({ model: 'local', messages, tools }, client);
  expect(metered.exact).toBe(true);
  const chunks = [];
  for await (const chunk of client.stream({ model: 'local', messages, tools, temperature: 0, maxTokens: 1 }, { signal: AbortSignal.timeout(20_000) })) chunks.push(chunk);
  const promptTokens = chunks.at(-1)?.usage?.input;
  expect(promptTokens).toEqual(expect.any(Number));
  const scale = Math.max(metered.tokens, promptTokens!, 1);
  expect(Math.abs(metered.tokens - promptTokens!) / scale).toBeLessThanOrEqual(0.01);
}, 30_000);

function probeInit(): RequestInit {
  const apiKey = process.env.HOLDFAST_VLLM_API_KEY;
  return { signal: AbortSignal.timeout(500), redirect: 'error', ...(apiKey === undefined ? {} : { headers: { authorization: `Bearer ${apiKey}` } }) };
}
async function probeVllm(): Promise<{ model: string; apiKey?: string } | { reason: string }> {
  // A GPU-backed server is a real environment: plain make test never contacts it, even when
  // another package or the owner has vLLM up on 18000. `make test-real-vllm` opts in.
  if (process.env.HOLDFAST_REAL_VLLM !== '1') {
    return { reason: 'HOLDFAST_REAL_VLLM=1 is not set (run make test-real-vllm with vLLM already serving on 127.0.0.1:18000); this test does not start vLLM' };
  }
  const apiKey = process.env.HOLDFAST_VLLM_API_KEY;
  try {
    const health = await fetch('http://127.0.0.1:18000/health', probeInit());
    if (!health.ok) {
      await health.body?.cancel().catch(() => undefined);
      return { reason: `vLLM health at http://127.0.0.1:18000 returned HTTP ${health.status}; this test does not start vLLM` };
    }
    await health.body?.cancel().catch(() => undefined);
  } catch {
    return { reason: 'no vLLM is reachable at http://127.0.0.1:18000; this test does not start vLLM' };
  }
  try {
    const models = await fetch('http://127.0.0.1:18000/v1/models', probeInit());
    if (models.status === 401 || models.status === 403) {
      await models.body?.cancel().catch(() => undefined);
      return { reason: 'vLLM is reachable but rejected the /v1/models probe; this test does not start vLLM' };
    }
    if (!models.ok) {
      await models.body?.cancel().catch(() => undefined);
      return { reason: `vLLM /v1/models returned HTTP ${models.status}; this test does not start vLLM` };
    }
    const body = await models.json() as { data?: { id?: string }[] };
    const model = body.data?.find((item) => typeof item.id === 'string' && item.id)?.id;
    if (!model) return { reason: 'vLLM /v1/models listed no model id; this test does not start vLLM' };
    return { model, ...(apiKey === undefined ? {} : { apiKey }) };
  } catch {
    return { reason: 'vLLM /v1/models was not readable; this test does not start vLLM' };
  }
}

import { createServer } from 'node:http';
import { once } from 'node:events';
import { expect, test } from 'vitest';
import { configureTracing } from 'tracing/exporter';
import { createRouter } from '../src/router.js';

const finished: { name: string; attributes: Record<string, unknown> }[] = [];
const recording = {
  export(spans: { name: string; attributes: Record<string, unknown> }[], callback: (result: { code: number }) => void) {
    for (const span of spans) finished.push({ name: span.name, attributes: { ...span.attributes } });
    callback({ code: 0 });
  },
  async shutdown() {},
};

function sse(calls: { id: string; name: string; args: unknown }[]): string {
  const events = calls.length
    ? [
      { choices: [{ index: 0, delta: { tool_calls: calls.map((call, index) => ({ index, id: call.id, type: 'function', function: { name: call.name, arguments: JSON.stringify(call.args) } })) }, finish_reason: null }] },
      { choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }] },
      { choices: [], usage: { prompt_tokens: 3, completion_tokens: 1, total_tokens: 4 } },
    ]
    : [
      { choices: [{ index: 0, delta: { content: 'done' }, finish_reason: null }] },
      { choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] },
      { choices: [], usage: { prompt_tokens: 3, completion_tokens: 1, total_tokens: 4 } },
    ];
  return events.map(event => `data: ${JSON.stringify(event)}\n\n`).join('') + 'data: [DONE]\n\n';
}

async function listen(): Promise<{ url: string; close: () => Promise<void> }> {
  const server = createServer((_req, reply) => {
    reply.writeHead(200, { 'Content-Type': 'text/event-stream' });
    reply.end(sse([{ id: 'call_1', name: 'list_files', args: {} }, { id: 'call_2', name: 'read_file', args: { path: 'app.py' } }]));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('bind failed');
  return { url: `http://127.0.0.1:${address.port}`, close: () => new Promise(resolve => server.close(() => resolve())) };
}

test('llm span records at most 16 operation ids from the injected callbacks', async () => {
  const fixture = await listen();
  finished.length = 0;
  const tracing = configureTracing({ exporter: recording });
  const keys = Array.from({ length: 17 }, (_, i) => (i + 1).toString(16).padStart(64, 'a'));
  const mapped = keys.map((key, i) => (i === 3 ? 'bad id' : `op_${i}_${key.slice(0, 8)}`));
  try {
    const model = createRouter({
      local: { provider: 'openaiCompatible', model: 'fixture-v1', endpoint: fixture.url, pricing: { inputPerMillion: 1, outputPerMillion: 1 }, apiKey: 'secret-token' },
    });
    const chunks = [];
    for await (const chunk of model.stream(
      { model: 'local', messages: [{ role: 'user', content: 'secret prompt' }], tools: [
        { name: 'list_files', description: 'List files', parameters: { type: 'object', properties: {} } },
        { name: 'read_file', description: 'Read a file', parameters: { type: 'object', properties: { path: { type: 'string' } } } },
      ] },
      {
        signal: new AbortController().signal,
        actionKeysFor: () => keys,
        operationIdOf: key => mapped[keys.indexOf(key)] ?? 'missing',
      },
    )) chunks.push(chunk);
    expect(chunks[0]?.toolCalls).toHaveLength(2);
    await tracing.forceFlush();
    const span = finished.find(item => item.name === 'llm');
    const wanted = mapped.filter((_, i) => i !== 3).slice(0, 16);
    expect(span?.attributes['holdfast.operation_id']).toBe(wanted.join(','));
    expect(JSON.stringify(finished)).not.toContain('secret');
  } finally {
    await tracing.shutdown();
    await fixture.close();
  }
});

// Break: a response with a malformed call is rejected by the kernel as a whole, so its valid calls never run.
test('llm span names no requested operation when the response has an invalid tool call', async () => {
  const events = [
    { choices: [{ index: 0, delta: { tool_calls: [
      { index: 0, id: 'call_1', type: 'function', function: { name: 'list_files', arguments: '{}' } },
      { index: 1, id: 'call_2', type: 'function', function: { name: 'read_file', arguments: '{"path":' } },
    ] }, finish_reason: null }] },
    { choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }] },
    { choices: [], usage: { prompt_tokens: 3, completion_tokens: 1, total_tokens: 4 } },
  ];
  const server = createServer((_req, reply) => {
    reply.writeHead(200, { 'Content-Type': 'text/event-stream' });
    reply.end(events.map(event => `data: ${JSON.stringify(event)}\n\n`).join('') + 'data: [DONE]\n\n');
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('bind failed');
  finished.length = 0;
  const tracing = configureTracing({ exporter: recording });
  try {
    const model = createRouter({
      local: { provider: 'openaiCompatible', model: 'fixture-v1', endpoint: `http://127.0.0.1:${address.port}`, pricing: { inputPerMillion: 1, outputPerMillion: 1 } },
    });
    const chunks = [];
    for await (const chunk of model.stream(
      { model: 'local', messages: [{ role: 'user', content: 'x' }], tools: [
        { name: 'list_files', description: 'List files', parameters: { type: 'object', properties: {} } },
        { name: 'read_file', description: 'Read a file', parameters: { type: 'object', properties: { path: { type: 'string' } } } },
      ] },
      { signal: new AbortController().signal, actionKeysFor: calls => calls.map(call => `key-${call.name}`), operationIdOf: key => `op-${key}` },
    )) chunks.push(chunk);
    expect(chunks[0]?.toolCalls).toHaveLength(1);
    expect(chunks[0]?.invalidToolCalls).toHaveLength(1);
    await tracing.forceFlush();
    const span = finished.find(item => item.name === 'llm');
    expect(span).toBeDefined();
    expect(span?.attributes['holdfast.operation_id']).toBeUndefined();
  } finally {
    await tracing.shutdown();
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
});

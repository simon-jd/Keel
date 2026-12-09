import { once } from 'node:events';
import { createServer } from 'node:http';
import { InMemorySpanExporter } from '@opentelemetry/sdk-trace';
import { expect, test } from 'vitest';
import { configureTracing } from '../src/exporter.js';
import { withSessionTrace, withSpan } from '../src/span.js';

type Item = { id: string; text: string };

// Break: the PII stage drops every string of a batch over its limits (128 items, 48 KB of text, 64 KB body), so an
// export batch of ordinary spans with operation ids must never reach those limits.
test('configureTracing export batches of maximal whitelisted spans stay within the PII sidecar limits', async () => {
  const bodies: Buffer[] = [];
  const server = createServer(async (req, res) => {
    const chunks: Buffer[] = []; for await (const chunk of req) chunks.push(Buffer.from(chunk));
    const body = Buffer.concat(chunks); bodies.push(body);
    const { items } = JSON.parse(body.toString()) as { items: Item[] };
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ items }));
  });
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  const address = server.address(); if (!address || typeof address === 'string') throw new Error('FIXTURE_BIND_FAILED');
  const sink = new InMemorySpanExporter();
  const tracing = configureTracing({ exporter: sink, piiEndpoint: `http://127.0.0.1:${address.port}/redact`, batch: true });
  const sessionId = '0f0f0f0f-1111-4222-8333-444444444444';
  const ids = (i: number) => Array.from({ length: 16 }, (_, k) => `${String(i).padStart(4, '0')}${k.toString(16)}`.padEnd(128, 'x')).join(',');
  const model = 'm'.repeat(128);
  try {
    await withSessionTrace(sessionId, async () => {
      for (let i = 0; i < 300; i++) {
        await withSpan('llm', {
          'gen_ai.system': 'openaiCompatible', 'gen_ai.provider.name': 'openaiCompatible', 'gen_ai.request.model': model,
          'holdfast.run_id': sessionId, 'holdfast.call_id': `${sessionId}:${i}`, 'holdfast.cost_status': 'unknown',
          'holdfast.operation_id': ids(i), 'holdfast.cost_usd': 1, 'holdfast.attempt_count': 1,
        }, async () => { throw new Error('model failed'); }).catch(() => undefined);
      }
    });
    await tracing.forceFlush();
    const spans = sink.getFinishedSpans();
    expect(spans).toHaveLength(300);
    expect(bodies.length).toBeGreaterThan(1);
    for (const body of bodies) {
      const { items } = JSON.parse(body.toString()) as { items: Item[] };
      expect(body.length).toBeLessThanOrEqual(65_536);
      expect(items.length).toBeLessThanOrEqual(128);
      expect(items.reduce((sum, item) => sum + Buffer.byteLength(item.text), 0)).toBeLessThanOrEqual(49_152);
    }
    // Ten whitelisted strings per span, all of them redacted and kept.
    for (const span of spans) {
      expect(Object.values(span.attributes).filter(value => typeof value === 'string')).toHaveLength(10);
      expect(String(span.attributes['holdfast.operation_id']).split(',')).toHaveLength(16);
    }
  } finally {
    await tracing.shutdown();
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
});

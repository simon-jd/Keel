import { randomUUID } from 'node:crypto';
import { expect, test } from 'vitest';
import { InMemorySpanExporter } from '@opentelemetry/sdk-trace';
import { configureTracing } from '../src/exporter.js';
import { safeAttributes, withSpan } from '../src/span.js';

const id = 'a'.repeat(64);
const list = (n: number) => Array.from({ length: n }, (_, i) => `${id.slice(0, 32)}${i.toString(16).padStart(32, '0')}`).join(',');

test('operation and session attributes stay on the whitelist', () => {
  const sessionId = randomUUID();
  expect(safeAttributes({
    'holdfast.operation_id': id,
    'holdfast.session_id': sessionId,
    'holdfast.cost_usd': 1,
    prompt: 'alice@example.com',
  })).toEqual({ 'holdfast.operation_id': id, 'holdfast.session_id': sessionId, 'holdfast.cost_usd': 1 });
  expect(safeAttributes({ 'holdfast.operation_id': list(2) })['holdfast.operation_id']).toBe(list(2));
  expect(safeAttributes({ 'holdfast.operation_id': list(16) })['holdfast.operation_id']).toBe(list(16));
  for (const rejected of [list(17), 'has space', 'a,', ',a', '', 'a,b c', 'alice@example.com', id + ' ']) {
    expect(safeAttributes({ 'holdfast.operation_id': rejected })).toEqual({});
  }
  expect(safeAttributes({ 'holdfast.session_id': 'not-a-uuid' })).toEqual({});
  expect(safeAttributes({ 'holdfast.session_id': sessionId.toUpperCase() })['holdfast.session_id']).toBe(sessionId.toUpperCase());
});

test('verify span name survives the privacy projection', async () => {
  const exporter = new InMemorySpanExporter();
  const tracing = configureTracing({ exporter });
  try {
    await withSpan('verify', { 'holdfast.operation_id': id, prompt: 'secret-token' }, async () => 'private');
    await withSpan('tool', { 'holdfast.operation_id': 'tool_1' }, async () => 'ok');
    await tracing.forceFlush();
    const spans = exporter.getFinishedSpans();
    const verify = spans.find(span => span.attributes['holdfast.operation_id'] === id);
    expect(verify?.name).toBe('verify');
    expect(verify?.attributes['gen_ai.operation.name']).toBeUndefined();
    expect(JSON.stringify(spans)).not.toContain('secret-token');
    expect(spans.find(span => span.attributes['holdfast.operation_id'] === 'tool_1')?.name).toBe('tool');
  } finally {
    await tracing.shutdown();
  }
});

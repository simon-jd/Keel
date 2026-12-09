import { createHash, randomUUID } from 'node:crypto';
import { expect, test } from 'vitest';
import { InMemorySpanExporter } from '@opentelemetry/sdk-trace';
import { configureTracing } from '../src/exporter.js';
import { annotateActiveSpan, withSessionTrace, withSpan } from '../src/span.js';

function sessionTrace(sessionId: string): { traceId: string; spanId: string } {
  const hex = createHash('sha256').update(`holdfast.trace.v1:${sessionId}`).digest('hex');
  return { traceId: hex.slice(0, 32), spanId: hex.slice(32, 48) };
}

test('session trace id is deterministic and a resumed session stays on it', async () => {
  const exporter = new InMemorySpanExporter();
  const tracing = configureTracing({ exporter });
  const sessionId = randomUUID();
  const other = randomUUID();
  const expected = sessionTrace(sessionId);
  try {
    await withSessionTrace(sessionId, () => withSpan('tool', { 'holdfast.operation_id': 'op-1' }, async () => 'first'));
    await withSessionTrace(sessionId, () => withSpan('llm', { 'holdfast.operation_id': 'op-2' }, async () => 'resume'));
    await withSessionTrace(other, () => withSpan('tool', { 'holdfast.operation_id': 'op-3' }, async () => 'other'));
    await withSessionTrace(sessionId, async () => undefined);
    await tracing.forceFlush();
    const spans = exporter.getFinishedSpans();
    expect(spans.map(span => span.name).sort()).toEqual(['llm', 'tool', 'tool']);
    const same = spans.filter(span => span.spanContext().traceId === expected.traceId);
    expect(same).toHaveLength(2);
    for (const span of same) {
      expect(span.parentSpanContext?.spanId).toBe(expected.spanId);
      expect(span.parentSpanContext?.traceId).toBe(expected.traceId);
      expect(span.attributes['holdfast.session_id']).toBe(sessionId);
    }
    expect(spans.find(span => span.attributes['holdfast.operation_id'] === 'op-3')!.spanContext().traceId).not.toBe(expected.traceId);
    expect(spans.find(span => span.attributes['holdfast.operation_id'] === 'op-3')!.attributes['holdfast.session_id']).toBe(other);
  } finally {
    await tracing.shutdown();
  }
});

// Break: a model call that only answers in text (the last call of every session) would carry no operation id.
test('an llm span carries the ids of the runner operations its input reads, then the ones it requests', async () => {
  const exporter = new InMemorySpanExporter();
  const tracing = configureTracing({ exporter });
  const sessionId = randomUUID();
  try {
    await withSessionTrace(sessionId, async () => {
      await withSpan('llm', { 'holdfast.call_id': `${sessionId}:0` }, async span => span.setAttributes({ 'holdfast.operation_id': 'op-list' }));
      await withSpan('tool', {}, async () => annotateActiveSpan({ 'holdfast.operation_id': 'op-list' }));
      await withSpan('llm', { 'holdfast.call_id': `${sessionId}:2` }, async span => span.setAttributes({ 'holdfast.operation_id': 'op-read,op-verify' }));
      await withSpan('tool', {}, async () => annotateActiveSpan({ 'holdfast.operation_id': 'op-read' }));
      await withSpan('verify', {}, async () => annotateActiveSpan({ 'holdfast.operation_id': 'op-verify' }));
      await withSpan('llm', { 'holdfast.call_id': `${sessionId}:5` }, async () => 'done');
      await withSpan('llm', { 'holdfast.call_id': `${sessionId}:6` }, async () => 'nothing new');
    });
    await withSessionTrace(randomUUID(), () => withSpan('llm', {}, async () => 'other session'));
    await withSpan('tool', {}, async () => annotateActiveSpan({ 'holdfast.operation_id': 'op-outside' }));
    await withSpan('llm', {}, async () => 'no session');
    await tracing.forceFlush();
    const llm = exporter.getFinishedSpans().filter(span => span.name === 'llm');
    const byCall = (n: number) => llm.find(span => span.attributes['holdfast.call_id'] === `${sessionId}:${n}`)!.attributes['holdfast.operation_id'];
    expect(byCall(0)).toBe('op-list');
    expect(byCall(2)).toBe('op-list,op-read,op-verify');
    expect(byCall(5)).toBe('op-read,op-verify');
    expect(byCall(6)).toBeUndefined();
    expect(llm.filter(span => span.attributes['holdfast.call_id'] === undefined).map(span => span.attributes['holdfast.operation_id'])).toEqual([undefined, undefined]);
  } finally {
    await tracing.shutdown();
  }
});

// Break: more than 16 ids would make the whole attribute fail the whitelist and vanish.
test('an llm span keeps at most 16 distinct operation ids', async () => {
  const exporter = new InMemorySpanExporter();
  const tracing = configureTracing({ exporter });
  try {
    await withSessionTrace(randomUUID(), async () => {
      for (let i = 0; i < 10; i++) await withSpan('tool', {}, async () => annotateActiveSpan({ 'holdfast.operation_id': `read-${i}` }));
      await withSpan('llm', {}, async span => span.setAttributes({ 'holdfast.operation_id': ['read-9', ...Array.from({ length: 10 }, (_, i) => `req-${i}`)].join(',') }));
    });
    await tracing.forceFlush();
    const ids = String(exporter.getFinishedSpans().find(span => span.name === 'llm')!.attributes['holdfast.operation_id']).split(',');
    expect(ids).toEqual([...Array.from({ length: 10 }, (_, i) => `read-${i}`), ...Array.from({ length: 6 }, (_, i) => `req-${i}`)]);
  } finally {
    await tracing.shutdown();
  }
});

import { createHash } from 'node:crypto';
import { AsyncLocalStorage } from 'node:async_hooks';
import { context, createContextKey, SpanKind, SpanStatusCode, trace, TraceFlags } from '@opentelemetry/api';
import type { Attributes, Context, Span, Tracer } from '@opentelemetry/api';

const active = new AsyncLocalStorage<Context>();
const sessionKey = createContextKey('holdfast.session_id');
/** Per session-trace scope: ids of runner operations whose results the next model call reads. */
type SessionScope = { sessionId: string; unread: string[] };
const MAX_OPERATION_IDS = 16;
function mergeIds(...lists: string[][]): string[] {
  const out: string[] = [];
  for (const list of lists) for (const id of list) if (!out.includes(id) && out.length < MAX_OPERATION_IDS) out.push(id);
  return out;
}
function operationIds(value: unknown): string[] {
  return typeof value === 'string' && acceptOperationId(value) ? value.split(',') : [];
}
let tracer: Tracer | undefined;
/** Local provider injection avoids changing other libraries' global OTel configuration. */
export function installTracer(value: Tracer): () => void {
  const previous = tracer; tracer = value;
  return () => { if (tracer === value) tracer = previous; };
}
export type SafeSpan = { setAttributes(attrs: Record<string, unknown>): void };
export type SpanKindName = 'llm' | 'tool' | 'retrieval' | 'verify';
const uuid = '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}';
const operationPart = /^[A-Za-z0-9_-]{1,128}$/;
function acceptOperationId(value: string): boolean {
  const parts = value.split(',');
  return parts.length >= 1 && parts.length <= 16 && parts.every(part => operationPart.test(part));
}
export function safeAttributes(attrs: Record<string, unknown>): Attributes {
  const safe: Attributes = {};
  for (const [key, value] of Object.entries(attrs)) {
    if (['gen_ai.usage.input_tokens', 'gen_ai.usage.output_tokens', 'holdfast.attempt_count', 'holdfast.unknown_attempt_count'].includes(key)) {
      if (typeof value === 'number' && Number.isSafeInteger(value) && value >= 0) safe[key] = value;
    } else if (key === 'holdfast.cost_usd') {
      if (typeof value === 'number' && Number.isFinite(value) && value >= 0) safe[key] = value;
    } else if (typeof value === 'string') {
      if ((key === 'gen_ai.system' || key === 'gen_ai.provider.name') && ['openai', 'anthropic', 'openaiCompatible', 'azureCommercial'].includes(value)) safe[key] = value;
      else if (key === 'holdfast.cost_status' && ['known', 'unknown'].includes(value)) safe[key] = value;
      else if (key === 'gen_ai.operation.name' && ['chat', 'execute_tool', 'retrieval'].includes(value)) safe[key] = value;
      else if (key === 'error.type' && value === 'operation_failed') safe[key] = value;
      else if (key === 'gen_ai.request.model' && /^[a-zA-Z0-9][a-zA-Z0-9._:/-]{0,127}$/.test(value)) safe[key] = value;
      else if (key === 'holdfast.run_id' && new RegExp(`^${uuid}$`, 'i').test(value)) safe[key] = value;
      else if (key === 'holdfast.call_id' && new RegExp(`^${uuid}:[0-9]+$`, 'i').test(value)) safe[key] = value;
      else if (key === 'holdfast.session_id' && new RegExp(`^${uuid}$`, 'i').test(value)) safe[key] = value;
      else if (key === 'holdfast.operation_id' && acceptOperationId(value)) safe[key] = value;
    }
  }
  return safe;
}
function operationName(kind: SpanKindName): string | undefined {
  if (kind === 'llm') return 'chat';
  if (kind === 'tool') return 'execute_tool';
  if (kind === 'retrieval') return 'retrieval';
  return undefined;
}
/** W3C traceparent for the span active in this package's context, version 00 only. */
export function activeTraceparent(): string | undefined {
  const ctx = active.getStore();
  if (!ctx) return undefined;
  const spanContext = trace.getSpan(ctx)?.spanContext();
  if (!spanContext || !trace.isSpanContextValid(spanContext)) return undefined;
  const flags = spanContext.traceFlags.toString(16).padStart(2, '0');
  return `00-${spanContext.traceId}-${spanContext.spanId}-${flags}`;
}
/** Attach whitelisted attributes to the span that withSpan made active. */
export function annotateActiveSpan(attrs: Record<string, unknown>): void {
  try {
    const ctx = active.getStore();
    if (!ctx) return;
    const safe = safeAttributes(attrs);
    trace.getSpan(ctx)?.setAttributes(safe);
    // The next model call in this session reads this operation's result.
    const scope = ctx.getValue(sessionKey) as SessionScope | undefined;
    if (scope) scope.unread.push(...operationIds(safe['holdfast.operation_id']));
  } catch { /* Telemetry cannot fail the operation. */ }
}
/**
 * One coding session, including a later resume, is one trace. The parent is a
 * remote non-recording context: the session adds no span of its own.
 * traceId is the first 32 hex of sha256("holdfast.trace.v1:"+sessionId); the
 * parent span id is the next 16 hex; the trace is sampled.
 */
export async function withSessionTrace<T>(sessionId: string, fn: () => T | Promise<T>): Promise<T> {
  const hex = createHash('sha256').update(`holdfast.trace.v1:${sessionId}`).digest('hex');
  const parent = active.getStore() ?? context.active();
  const spanContext = {
    traceId: hex.slice(0, 32),
    spanId: hex.slice(32, 48),
    traceFlags: TraceFlags.SAMPLED,
    isRemote: true,
  };
  const scope: SessionScope = { sessionId, unread: [] };
  const ctx = trace.setSpanContext(parent.setValue(sessionKey, scope), spanContext);
  return await active.run(ctx, () => fn());
}
/** Only metrics and operator-controlled model identifiers cross this boundary; never content or raw errors. */
export async function withSpan<T>(kind: SpanKindName, attrs: Record<string, unknown>, fn: (span: SafeSpan) => T | Promise<T>): Promise<T> {
  const parent = active.getStore() ?? context.active();
  const scope = parent.getValue(sessionKey) as SessionScope | undefined;
  const named = operationName(kind);
  const attributes: Attributes = {
    ...safeAttributes({ ...attrs, ...(scope ? { 'holdfast.session_id': scope.sessionId } : {}) }),
    ...(named ? { 'gen_ai.operation.name': named } : {}),
  };
  // A model call carries the ids of the operations whose results it reads (run since the previous model call),
  // then the ones its response requests (added through the handle). Both are the same attribute, merged.
  let ids = operationIds(attributes['holdfast.operation_id']);
  if (kind === 'llm' && scope) {
    ids = mergeIds(scope.unread.splice(0), ids);
    if (ids.length) attributes['holdfast.operation_id'] = ids.join(',');
  }
  let span: Span | undefined;
  try { span = tracer?.startSpan(kind, { kind: kind === 'llm' ? SpanKind.CLIENT : SpanKind.INTERNAL, attributes }, parent); } catch { /* Telemetry cannot prevent the operation. */ }
  const handle: SafeSpan = { setAttributes(values) {
    try {
      const safe = safeAttributes(values);
      const added = operationIds(safe['holdfast.operation_id']);
      if (added.length) { ids = mergeIds(ids, added); safe['holdfast.operation_id'] = ids.join(','); }
      span?.setAttributes(safe);
    } catch { /* No model retry for telemetry failure. */ }
  } };
  try { return await active.run(span ? trace.setSpan(parent, span) : parent, () => fn(handle)); }
  catch (error) {
    try { span?.setStatus({ code: SpanStatusCode.ERROR }); span?.setAttribute('error.type', 'operation_failed'); } catch { /* Preserve the original error. */ }
    throw error;
  } finally { try { span?.end(); } catch { /* Export failure is never an operation failure. */ } }
}

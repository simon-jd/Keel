const maxDepth = 8;

function asRecord(value: unknown): Record<string, unknown> | undefined {
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (!trimmed.startsWith('{')) return undefined;
    try {
      const parsed: unknown = JSON.parse(trimmed);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed as Record<string, unknown>;
    } catch {
      return undefined;
    }
    return undefined;
  }
  if (value && typeof value === 'object' && !Array.isArray(value)) return value as Record<string, unknown>;
  return undefined;
}

/** Unwrap a JSON-encoded string (`"op-1"` → op-1). Any other string is kept. */
function stringValue(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  let current = value;
  for (let depth = 0; depth < 4; depth++) {
    const trimmed = current.trim();
    if (trimmed.length < 2 || !trimmed.startsWith('"') || !trimmed.endsWith('"')) return current;
    try {
      const parsed: unknown = JSON.parse(trimmed);
      if (typeof parsed !== 'string') return current;
      current = parsed;
    } catch {
      return current;
    }
  }
  return current;
}

function findField(record: Record<string, unknown>, key: string, depth: number): string | undefined {
  if (depth > maxDepth) return undefined;
  const exact = stringValue(record[key]);
  if (exact !== undefined) return exact;
  const suffix = `.${key}`;
  for (const [name, raw] of Object.entries(record)) {
    if (!name.endsWith(suffix)) continue;
    const hit = stringValue(raw);
    if (hit !== undefined) return hit;
  }
  const preferred = ['metadata', 'attributes'];
  const names = [
    ...preferred.filter(name => Object.prototype.hasOwnProperty.call(record, name)),
    ...Object.keys(record).filter(name => !preferred.includes(name)),
  ];
  for (const name of names) {
    const nested = asRecord(record[name]);
    if (!nested) continue;
    const hit = findField(nested, key, depth + 1);
    if (hit !== undefined) return hit;
  }
  return undefined;
}

/** Read a string field from a Langfuse v2 observation.
 * Span attributes live in `metadata` or `attributes`, under the exact key,
 * a key ending in `.<name>` (for example `attributes.holdfast.operation_id`),
 * or a nested `attributes` object. A JSON-encoded string value is unwrapped. */
export function textField(value: unknown, key: string): string | undefined {
  const record = asRecord(value);
  if (!record) return undefined;
  return findField(record, key, 0);
}

export type SessionScope = {
  /** The session's deterministic trace id. */
  traceId: string;
  /** Operation ids from explain({ sessionId }). */
  explainIds: ReadonlySet<string>;
  /** Wall-clock ms when the test called explain, after the session reached a terminal state. */
  explainStartedAt: number;
};

/** The only spans allowed outside the session trace: explain inspects each of the session's runner
 * operations after the session ended. Those InspectOperation calls belong to no session, so the
 * runner's gRPC server span for each one is a root span of its own trace, named for that operation. */
function isExplainInspect(row: unknown, scope: SessionScope): boolean {
  if (textField(row, 'name') !== 'holdfast.runner.server/InspectOperation') return false;
  const parent = asRecord(row)?.parentObservationId;
  if (parent !== null && parent !== undefined && parent !== '') return false;
  const operationId = textField(row, 'holdfast.operation_id');
  if (!operationId || !scope.explainIds.has(operationId)) return false;
  const started = Date.parse(textField(row, 'startTime') ?? '');
  return Number.isFinite(started) && started >= scope.explainStartedAt;
}

/** Project rows that are neither in the session trace nor one of explain's own InspectOperation roots. */
export function rowsOutsideSession(rows: readonly unknown[], scope: SessionScope): unknown[] {
  return rows.filter(row => textField(row, 'traceId') !== scope.traceId && !isExplainInspect(row, scope));
}

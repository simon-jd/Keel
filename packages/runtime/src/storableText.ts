// With the u flag the surrogate range matches unpaired surrogates only: a valid pair is one code point.
const UNSTORABLE = /[\u0000\uD800-\uDFFF]/u;
const UNSTORABLE_ALL = new RegExp(UNSTORABLE.source, 'gu');

/**
 * Postgres jsonb stores neither U+0000 nor an unpaired surrogate, so one such character in a tool result makes the
 * checkpoint write fail. Each one becomes U+FFFD, in strings and in object keys. The mapping is per character and
 * idempotent: a client that repeats the original text gets the same history. A value that needs no change is
 * returned as it is.
 */
export function storableText<T>(value: T): T {
  return replaced(value) as T;
}

function replaced(value: unknown): unknown {
  if (typeof value === 'string') return UNSTORABLE.test(value) ? value.replace(UNSTORABLE_ALL, '�') : value;
  if (value === null || typeof value !== 'object') return value;
  if (Array.isArray(value)) {
    const items = value.map(replaced);
    return items.some((item, index) => item !== value[index]) ? items : value;
  }
  const prototype = Object.getPrototypeOf(value) as unknown;
  if (prototype !== Object.prototype && prototype !== null) return value;
  const entries = Object.entries(value);
  const next = entries.map(([key, child]) => [replaced(key) as string, replaced(child)] as const);
  return next.some(([key, child], index) => key !== entries[index]![0] || child !== entries[index]![1]) ? Object.fromEntries(next) : value;
}

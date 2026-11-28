import type { ArtifactRef, ArtifactStore } from './artifacts.js';

// Whole tokens at the same chars/3.5 ratio as the prompt fallback, counted in Unicode code
// points: token index t starts at code point floor(t * 3.5). Counting code points rather than
// UTF-16 code units means a head, tail or read_artifact page never splits a surrogate pair (a
// lone surrogate makes the Postgres jsonb checkpoint write fail). Pages stay contiguous.
const CHARS_PER_TOKEN = 3.5;

function pairAt(text: string, index: number): boolean {
  const high = text.charCodeAt(index);
  if (high < 0xd800 || high > 0xdbff || index + 1 >= text.length) return false;
  const low = text.charCodeAt(index + 1);
  return low >= 0xdc00 && low <= 0xdfff;
}

/** Advance `points` code points from UTF-16 index `index`, stopping at the end of the text. */
function advance(text: string, index: number, points: number): number {
  let at = index;
  for (let seen = 0; seen < points && at < text.length; seen += 1) at += pairAt(text, at) ? 2 : 1;
  return at;
}

function codePoints(text: string): number {
  let count = 0;
  for (let at = 0; at < text.length; at += pairAt(text, at) ? 2 : 1) count += 1;
  return count;
}

export function textTokenCount(text: string): number {
  if (typeof text !== 'string') throw new Error('INVALID_TEXT');
  const points = codePoints(text);
  return points === 0 ? 0 : Math.ceil(points / CHARS_PER_TOKEN);
}

function boundary(tokenIndex: number): number {
  if (tokenIndex <= 0) return 0;
  return Math.floor(tokenIndex * CHARS_PER_TOKEN);
}

export function sliceTextTokens(text: string, offsetTokens: number, lengthTokens: number): string {
  if (typeof text !== 'string' || !Number.isSafeInteger(offsetTokens) || offsetTokens < 0 || !Number.isSafeInteger(lengthTokens) || lengthTokens < 0) {
    throw new Error('INVALID_RANGE');
  }
  const total = textTokenCount(text);
  const start = Math.min(offsetTokens, total);
  const end = Math.min(start + lengthTokens, total);
  const from = advance(text, 0, boundary(start));
  return text.slice(from, advance(text, from, boundary(end) - boundary(start)));
}

function whole(value: number): boolean {
  return Number.isSafeInteger(value) && value >= 0;
}

export const OFFLOAD_LIMITS = { thresholdTokens: 2_000, headTokens: 300, tailTokens: 100 };

export async function offloadToolResult(text: string, o: { thresholdTokens: number; headTokens: number; tailTokens: number }, store: ArtifactStore, ids: { tenantId: string; runId: string }): Promise<{ contextText: string; ref?: ArtifactRef }> {
  if (typeof text !== 'string' || !o || !whole(o.thresholdTokens) || !whole(o.headTokens) || !whole(o.tailTokens)) throw new Error('INVALID_OFFLOAD');
  if (!ids || typeof ids.tenantId !== 'string' || ids.tenantId.length === 0 || typeof ids.runId !== 'string' || ids.runId.length === 0) throw new Error('INVALID_OFFLOAD');
  const tokens = textTokenCount(text);
  if (tokens <= o.thresholdTokens) return { contextText: text };
  const body = new TextEncoder().encode(text);
  const ref = await store.put(ids.tenantId, ids.runId, body, 'text/plain');
  const head = sliceTextTokens(text, 0, o.headTokens);
  const tailStart = Math.max(tokens - o.tailTokens, 0);
  const tail = sliceTextTokens(text, tailStart, o.tailTokens);
  const visible = tailStart < o.headTokens ? sliceTextTokens(text, 0, tokens) : `${head}${tail}`;
  return { contextText: `${visible}\n[artifact ${ref.sha256} · ${ref.bytes} bytes · ${ref.tokens} tokens · use read_artifact]`, ref };
}

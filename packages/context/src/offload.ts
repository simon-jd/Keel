import type { ArtifactRef, ArtifactStore } from './artifacts.js';

// Whole tokens at the same chars/3.5 ratio as the prompt fallback. A token occupies
// floor(index * 3.5) UTF-16 code units, so a slice recounts to at most the requested length.
const CHARS_PER_TOKEN = 3.5;

export function textTokenCount(text: string): number {
  if (typeof text !== 'string') throw new Error('INVALID_TEXT');
  if (text.length === 0) return 0;
  return Math.ceil(text.length / CHARS_PER_TOKEN);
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
  return text.slice(Math.min(text.length, boundary(start)), Math.min(text.length, boundary(end)));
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

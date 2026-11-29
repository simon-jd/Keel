import { z } from 'zod';

export type EvidenceItem = { resourceUri: string; version: string };

export const RESOURCE_URI = /^(?:sfdc:\/\/[A-Za-z_][A-Za-z0-9_]*\/[A-Za-z0-9]{15}(?:[A-Za-z0-9]{3})?|calendar:\/\/[A-Za-z0-9_.@+-]{1,200}\/events\/[A-Za-z0-9_-]{1,200}|slack:\/\/[^/\s]+\/[^/\s]+|github:\/\/[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+\/issues\/[1-9][0-9]*|gmail:\/\/threads\/[A-Za-z0-9_-]{1,200})$/;

const attached = new WeakMap<object, { items: EvidenceItem[]; writes: string[] }>();

export function attachEvidence(body: object, items: EvidenceItem[], writes: string[] = []): void {
  attached.set(body, { items: items.map(item => ({ resourceUri: item.resourceUri, version: item.version })), writes: [...writes] });
}

export function takeEvidence(body: unknown): { items: EvidenceItem[]; writes: string[] } {
  if (!body || typeof body !== 'object') return { items: [], writes: [] };
  const found = attached.get(body);
  return found ? { items: [...found.items], writes: [...found.writes] } : { items: [], writes: [] };
}

const itemSchema = z.object({ resourceUri: z.string(), version: z.string() }).strict();

export function readEvidenceMeta(meta: unknown): { items: EvidenceItem[]; writes: string[] } {
  if (!meta || typeof meta !== 'object' || Array.isArray(meta)) return { items: [], writes: [] };
  const record = meta as Record<string, unknown>;
  const items: EvidenceItem[] = [];
  const rawItems = record['holdfast/evidence'];
  if (Array.isArray(rawItems)) {
    for (const item of rawItems.slice(0, 200)) {
      const parsed = itemSchema.safeParse(item);
      if (!parsed.success || !RESOURCE_URI.test(parsed.data.resourceUri) || parsed.data.version.length === 0 || parsed.data.version.length > 500) continue;
      items.push(parsed.data);
    }
  }
  const writes: string[] = [];
  const rawWrites = record['holdfast/writes'];
  if (Array.isArray(rawWrites)) {
    for (const uri of rawWrites.slice(0, 200)) {
      if (typeof uri === 'string' && RESOURCE_URI.test(uri)) writes.push(uri);
    }
  }
  return { items, writes };
}

export function httpDate(systemModstamp: string): string {
  const parsed = Date.parse(systemModstamp.replace(/\+0000$/, '+00:00'));
  if (!Number.isFinite(parsed)) throw new Error('PRECONDITION_FAILED');
  return new Date(parsed).toUTCString();
}

export function ifMatch(etag: string): string {
  if (etag.startsWith('W/"') && etag.endsWith('"')) return etag;
  if (etag.startsWith('"') && etag.endsWith('"')) return etag;
  return `"${etag}"`;
}

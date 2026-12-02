import { createHash } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import { hash } from '../../runtime/src/actions.js';
import { canonical } from '../../runtime/src/actions.js';
import {
  evidenceFailpoint, evidenceHold, openArmGate, writeTargetFor, PRECONDITION_WRITE_TOOLS,
  type EvidenceSink,
} from '../../runtime/src/evidenceChannel.js';
import type { Hook } from '../../runtime/src/hooks.js';
import type { SessionState } from '../../runtime/src/kernel.js';
import { parseCarriedSummary } from './exchanges.js';

export { bindEvidenceSink, evidenceSinkBound, notifyEvidence } from '../../runtime/src/evidenceChannel.js';

export interface EvidenceRecord {
  evidenceId: string;
  resourceUri: string;
  version: string;
  capturedSeq: number;
  provenance: 'user' | 'structured' | 'freetext';
  stale: boolean;
}

export interface EvidenceRegistry {
  record(runId: string, r: Omit<EvidenceRecord, 'stale'>): Promise<void>;
  markStale(runId: string, resourceUri: string, reason: 'own_write' | 'webhook' | 'ttl' | 'precondition_failed'): Promise<number>;
  preconditionFor(runId: string, resourceUri: string): Promise<{ resourceUri: string; version: string } | null>;
  applyToContext(s: SessionState): Promise<SessionState>;
}

export interface EvidenceClock { now: () => number }
export interface EvidenceRow extends EvidenceRecord { toolCallId: string | null; contentHash: string | null; capturedAt: number | null }
export interface HoldfastEvidenceRegistry extends EvidenceRegistry {
  readonly sink: EvidenceSink;
  markStaleUri(resourceUri: string, reason: 'webhook'): Promise<number>;
  rows(runId: string): Promise<EvidenceRow[]>;
}

export const EVIDENCE_STALE_VIEW = 'evidence-stale-view';
export const EVIDENCE_PRECONDITION = 'evidence-precondition';
export const EVIDENCE_TTL_MS = 600_000;
export const STALE_LINE = (uri: string, step: number) => `[stale: ${uri} changed since step ${step}; re-read before relying on it]`;
export const STALE_CITE = (evidenceId: string) => `[stale: cites ${evidenceId}]`;
export const EVIDENCE_GROUP_PREFIX = 'group:';

/** One citation for every evidence row a tool call captured. A summary cites it when listing the rows would not fit. */
export function evidenceGroupCite(toolCallId: string): string {
  return `${EVIDENCE_GROUP_PREFIX}${hash({ v: 1, toolCallId }).slice(0, 24)}`;
}

const BRAND = Symbol('holdfast.evidenceRegistry');
const ROWS = Symbol('holdfast.evidenceRows');
type Reason = 'own_write' | 'webhook' | 'ttl' | 'precondition_failed';

function readDefaultClock(): number {
  return Date.now();
}

function readAt(clock: EvidenceClock): number {
  const read = clock.now;
  return read();
}

export function evidenceIdFor(p: { runId: string; resourceUri: string; version: string; capturedSeq: number; toolCallId: string }): string {
  return hash({ v: 1, runId: p.runId, resourceUri: p.resourceUri, version: p.version, capturedSeq: p.capturedSeq, toolCallId: p.toolCallId });
}

export function messageMatchesEvidence(m: { toolCallId?: string; content: string }, r: { toolCallId: string | null; contentHash: string | null; resourceUri?: string; capturedSeq?: number }): boolean {
  if (r.toolCallId === null || m.toolCallId !== r.toolCallId || r.contentHash === null) return false;
  const digest = createHash('sha256').update(m.content).digest('hex');
  if (digest === r.contentHash || m.content.includes(`[artifact ${r.contentHash} ·`)) return true;
  if (typeof r.resourceUri !== 'string' || typeof r.capturedSeq !== 'number') return false;
  return m.content.split('\n').includes(STALE_LINE(r.resourceUri, r.capturedSeq));
}

export function attachEvidenceRows(s: SessionState, rows: EvidenceRow[]): void {
  Object.defineProperty(s.checkpoint, ROWS, { value: rows.map(copyRow), enumerable: false, writable: true, configurable: true });
}

export function evidenceRowsOf(s: SessionState): EvidenceRow[] | undefined {
  const rows = (s.checkpoint as { [ROWS]?: EvidenceRow[] })[ROWS];
  return rows ? rows.map(copyRow) : undefined;
}

export function evidenceIndexText(rows: readonly EvidenceRow[]): string {
  const chosen = [...rows].sort((a, b) => a.capturedSeq - b.capturedSeq || (a.evidenceId < b.evidenceId ? -1 : a.evidenceId > b.evidenceId ? 1 : 0)).slice(-64);
  return chosen.map(row => `${row.evidenceId} ${row.resourceUri} ${row.version} step ${row.capturedSeq}${row.stale ? ' [stale]' : ''}`).join('\n');
}

export function isHoldfastRegistry(r: EvidenceRegistry | undefined): r is HoldfastEvidenceRegistry {
  return !!r && (r as { [BRAND]?: boolean })[BRAND] === true;
}

function copyRow(row: EvidenceRow): EvidenceRow {
  return { evidenceId: row.evidenceId, resourceUri: row.resourceUri, version: row.version, capturedSeq: row.capturedSeq, provenance: row.provenance, stale: row.stale, toolCallId: row.toolCallId, contentHash: row.contentHash, capturedAt: row.capturedAt };
}

function wrap(error: unknown): Error {
  if (error instanceof Error && (error.message === 'CANCELLED' || error.message === 'STORE_ERROR')) return error;
  return new Error('STORE_ERROR');
}

function sortedUnique(values: readonly string[]): string[] {
  return [...new Set(values)].sort();
}

function signalOf(s: SessionState): AbortSignal | undefined {
  return (s as { abortSignal?: AbortSignal }).abortSignal;
}

function runIdOf(s: SessionState): string | undefined {
  const ids = (s.checkpoint as { artifactIds?: { runId?: unknown } }).artifactIds;
  return typeof ids?.runId === 'string' && ids.runId.length > 0 ? ids.runId : undefined;
}

export function evidenceHooks(registry: EvidenceRegistry | undefined): Hook[] {
  return [
    { name: EVIDENCE_STALE_VIEW, events: ['PreModel'], async run() { return { kind: 'allow' }; } },
    {
      name: EVIDENCE_PRECONDITION, events: ['PreTool'], timeoutMs: 2000,
      async run(ctx, payload) {
        const body = payload as { id?: unknown; name?: unknown; args?: unknown; internal?: unknown };
        if (body.internal === true || typeof body.name !== 'string' || !(PRECONDITION_WRITE_TOOLS as readonly string[]).includes(body.name)) return { kind: 'allow' };
        const gate = openArmGate({ runId: ctx.runId, seq: ctx.seq, toolCallId: typeof body.id === 'string' ? body.id : '' });
        const uri = writeTargetFor(body.name, body.args);
        if (uri && registry) {
          const version = await registry.preconditionFor(ctx.runId, uri);
          if (version) {
            gate.arm(version);
            evidenceFailpoint('evidence_after_arm');
          }
        }
        return { kind: 'allow' };
      },
    },
  ];
}

type Stored = { evidenceId: string; resourceUri: string; version: string; capturedSeq: number; provenance: EvidenceRecord['provenance']; toolCallId: string | null; contentHash: string | null; capturedAt: number };

export function createEvidenceRegistry(pool: Pool, clock: EvidenceClock = { now: readDefaultClock }): HoldfastEvidenceRegistry {
  async function transaction<T>(work: (client: PoolClient) => Promise<T>, signal?: AbortSignal): Promise<T> {
    if (signal?.aborted) throw new Error('CANCELLED');
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      await client.query('SET LOCAL statement_timeout = 1500');
      await client.query("SET LOCAL application_name = 'holdfast-evidence'");
      const value = await work(client);
      if (signal?.aborted) throw new Error('CANCELLED');
      await client.query('COMMIT');
      return value;
    } catch (error) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw wrap(error);
    } finally {
      client.release();
    }
  }

  async function lockUris(client: PoolClient, uris: readonly string[]): Promise<void> {
    for (const uri of sortedUnique(uris)) await client.query("SELECT pg_advisory_xact_lock(hashtext('holdfast-evidence'), hashtext($1))", [uri]);
  }
  async function lockRuns(client: PoolClient, runs: readonly string[]): Promise<void> {
    if (process.env.HOLDFAST_DISABLE_RUN_EVENT_LOCK === '1') return;
    for (const runId of sortedUnique(runs)) await client.query("SELECT pg_advisory_xact_lock(hashtext('holdfast-run-events'), hashtext($1))", [runId]);
  }
  async function insertEvent(client: PoolClient, runId: string, type: string, payload: unknown): Promise<void> {
    await client.query('INSERT INTO run_events (run_id, seq, type, payload_json) VALUES ($1, (SELECT COALESCE(MAX(seq), 0) + 1 FROM run_events WHERE run_id = $1), $2, $3::jsonb)', [runId, type, JSON.stringify(payload)]);
  }
  async function insertEvidence(client: PoolClient, runId: string, row: Stored): Promise<void> {
    const inserted = await client.query('INSERT INTO evidence (run_id, evidence_id, resource_uri, version, captured_seq, provenance, stale) VALUES ($1, $2, $3, $4, $5, $6, false) ON CONFLICT DO NOTHING RETURNING evidence_id', [runId, row.evidenceId, row.resourceUri, row.version, row.capturedSeq, row.provenance]);
    if (!inserted.rowCount) return;
    await insertEvent(client, runId, 'evidence', { evidenceId: row.evidenceId, resourceUri: row.resourceUri, version: row.version, capturedSeq: row.capturedSeq, provenance: row.provenance, toolCallId: row.toolCallId, contentHash: row.contentHash, capturedAt: row.capturedAt });
  }
  async function markStaleInTx(client: PoolClient, runId: string, resourceUri: string, reason: Reason): Promise<number> {
    const updated = await client.query<{ evidence_id: string }>('UPDATE evidence SET stale = true WHERE run_id = $1 AND resource_uri = $2 AND NOT stale RETURNING evidence_id', [runId, resourceUri]);
    const evidenceIds = updated.rows.map(row => row.evidence_id).sort();
    if (evidenceIds.length > 0) await insertEvent(client, runId, 'evidence_stale', { resourceUri, reason, evidenceIds });
    return evidenceIds.length;
  }
  async function urisOf(client: PoolClient, runId: string): Promise<string[]> {
    const found = await client.query<{ resource_uri: string }>('SELECT DISTINCT resource_uri FROM evidence WHERE run_id = $1 ORDER BY resource_uri', [runId]);
    return found.rows.map(row => row.resource_uri);
  }
  async function applyTtl(client: PoolClient, runId: string, at: number): Promise<void> {
    const fresh = await client.query<{ evidence_id: string; resource_uri: string; captured_at: string | null }>('SELECT e.evidence_id, e.resource_uri, (SELECT payload_json->>\'capturedAt\' FROM run_events WHERE run_id = e.run_id AND type = \'evidence\' AND payload_json->>\'evidenceId\' = e.evidence_id ORDER BY seq DESC LIMIT 1) AS captured_at FROM evidence e WHERE e.run_id = $1 AND NOT e.stale', [runId]);
    const expired = fresh.rows.filter(row => {
      if (row.captured_at === null) return true;
      const captured = Number(row.captured_at);
      return !Number.isFinite(captured) || at - captured > EVIDENCE_TTL_MS;
    });
    const byUri = new Map<string, string[]>();
    for (const row of expired) {
      const updated = await client.query('UPDATE evidence SET stale = true WHERE run_id = $1 AND evidence_id = $2 AND NOT stale RETURNING evidence_id', [runId, row.evidence_id]);
      if (!updated.rowCount) continue;
      const list = byUri.get(row.resource_uri) ?? [];
      list.push(row.evidence_id);
      byUri.set(row.resource_uri, list);
    }
    for (const resourceUri of [...byUri.keys()].sort()) {
      const evidenceIds = (byUri.get(resourceUri) ?? []).sort();
      if (evidenceIds.length > 0) await insertEvent(client, runId, 'evidence_stale', { resourceUri, reason: 'ttl', evidenceIds });
    }
  }
  function mapRow(row: { evidence_id: string; resource_uri: string; version: string; captured_seq: string; provenance: string; stale: boolean; payload_json: unknown }): EvidenceRow {
    const seq = Number(row.captured_seq);
    if (!Number.isSafeInteger(seq)) throw new Error('STORE_ERROR');
    const provenance = row.provenance === 'user' || row.provenance === 'structured' || row.provenance === 'freetext' ? row.provenance : undefined;
    if (!provenance) throw new Error('STORE_ERROR');
    const payload = row.payload_json && typeof row.payload_json === 'object' ? row.payload_json as { toolCallId?: unknown; contentHash?: unknown; capturedAt?: unknown } : {};
    const capturedAt = typeof payload.capturedAt === 'number' ? payload.capturedAt : typeof payload.capturedAt === 'string' && payload.capturedAt !== '' ? Number(payload.capturedAt) : null;
    return {
      evidenceId: row.evidence_id, resourceUri: row.resource_uri, version: row.version, capturedSeq: seq, provenance, stale: row.stale,
      toolCallId: typeof payload.toolCallId === 'string' ? payload.toolCallId : null,
      contentHash: typeof payload.contentHash === 'string' ? payload.contentHash : null,
      capturedAt: capturedAt !== null && Number.isFinite(capturedAt) ? capturedAt : null,
    };
  }
  async function loadRows(client: PoolClient, runId: string): Promise<EvidenceRow[]> {
    const found = await client.query<{ evidence_id: string; resource_uri: string; version: string; captured_seq: string; provenance: string; stale: boolean; payload_json: unknown }>('SELECT e.evidence_id, e.resource_uri, e.version, e.captured_seq, e.provenance, e.stale, ev.payload_json FROM evidence e LEFT JOIN LATERAL (SELECT payload_json FROM run_events WHERE run_id = e.run_id AND type = \'evidence\' AND payload_json->>\'evidenceId\' = e.evidence_id ORDER BY seq DESC LIMIT 1) ev ON true WHERE e.run_id = $1 ORDER BY e.captured_seq, e.evidence_id', [runId]);
    return found.rows.map(mapRow);
  }

  const sink: EvidenceSink = async note => {
    const uris = [...note.writes, ...note.items.map(item => item.resourceUri), ...(note.failure ? [note.failure.resourceUri] : [])];
    await transaction(async client => {
      await lockUris(client, uris);
      await lockRuns(client, [note.runId]);
      if (note.failure) {
        await markStaleInTx(client, note.runId, note.failure.resourceUri, 'precondition_failed');
        return;
      }
      for (const uri of note.writes) await markStaleInTx(client, note.runId, uri, 'own_write');
      const at = readAt(clock);
      for (const item of note.items) {
        const provenance = item.resourceUri.startsWith('calendar://') ? 'structured' as const : 'freetext' as const;
        await insertEvidence(client, note.runId, {
          evidenceId: evidenceIdFor({ runId: note.runId, resourceUri: item.resourceUri, version: item.version, capturedSeq: note.seq, toolCallId: note.toolCallId }),
          resourceUri: item.resourceUri, version: item.version, capturedSeq: note.seq, provenance, toolCallId: note.toolCallId, contentHash: note.contentHash, capturedAt: at,
        });
      }
      if (note.writes.length > 0) {
        await evidenceHold();
        evidenceFailpoint('evidence_before_stale_commit');
      }
    });
    if (!note.failure && note.writes.length > 0) evidenceFailpoint('evidence_after_stale');
  };

  const registry: HoldfastEvidenceRegistry = {
    sink,
    async record(runId, r) {
      await transaction(async client => {
        await lockUris(client, [r.resourceUri]);
        await lockRuns(client, [runId]);
        await insertEvidence(client, runId, { evidenceId: r.evidenceId, resourceUri: r.resourceUri, version: r.version, capturedSeq: r.capturedSeq, provenance: r.provenance, toolCallId: null, contentHash: null, capturedAt: readAt(clock) });
      });
    },
    async markStale(runId, resourceUri, reason) {
      return transaction(async client => {
        await lockUris(client, [resourceUri]);
        await lockRuns(client, [runId]);
        return markStaleInTx(client, runId, resourceUri, reason);
      });
    },
    async markStaleUri(resourceUri) {
      return transaction(async client => {
        await lockUris(client, [resourceUri]);
        const runs = await client.query<{ run_id: string }>('SELECT DISTINCT run_id FROM evidence WHERE resource_uri = $1 AND NOT stale ORDER BY run_id', [resourceUri]);
        await lockRuns(client, runs.rows.map(row => row.run_id));
        let total = 0;
        for (const row of runs.rows) total += await markStaleInTx(client, row.run_id, resourceUri, 'webhook');
        return total;
      });
    },
    async preconditionFor(runId, resourceUri) {
      return transaction(async client => {
        const uris = await urisOf(client, runId);
        await lockUris(client, uris);
        await lockRuns(client, [runId]);
        await applyTtl(client, runId, readAt(clock));
        const found = await client.query<{ resource_uri: string; version: string }>('SELECT resource_uri, version FROM evidence WHERE run_id = $1 AND resource_uri = $2 AND NOT stale ORDER BY captured_seq DESC LIMIT 1', [runId, resourceUri]);
        const row = found.rows[0];
        return row ? { resourceUri: row.resource_uri, version: row.version } : null;
      });
    },
    async rows(runId) {
      return transaction(async client => {
        const uris = await urisOf(client, runId);
        await lockUris(client, uris);
        await lockRuns(client, [runId]);
        return loadRows(client, runId);
      });
    },
    async applyToContext(s) {
      const runId = runIdOf(s);
      if (!runId) return s;
      const signal = signalOf(s);
      const stale = await transaction(async client => {
        const uris = await urisOf(client, runId);
        await lockUris(client, uris);
        await lockRuns(client, [runId]);
        await applyTtl(client, runId, readAt(clock));
        return (await loadRows(client, runId)).filter(row => row.stale);
      }, signal);
      const messages = s.checkpoint.messages.map(message => {
        if (message.role === 'tool') {
          const text = toolStub(message, stale);
          return text === undefined || text === message.content ? message : { ...message, content: text };
        }
        if (message.role === 'user') {
          const text = summaryStub(message.content, stale);
          return text === message.content ? message : { ...message, content: text };
        }
        return message;
      });
      if (messages.every((message, index) => message === s.checkpoint.messages[index])) return s;
      return { ...s, checkpoint: { ...s.checkpoint, messages } };
    },
  };
  Object.defineProperty(registry, BRAND, { value: true });
  return registry;
}

function toolStub(message: { toolCallId?: string; content: string }, stale: readonly EvidenceRow[]): string | undefined {
  const matched = stale.filter(row => messageMatchesEvidence(message, row));
  if (matched.length === 0) return undefined;
  const byUri = new Map<string, EvidenceRow>();
  for (const row of matched) {
    const current = byUri.get(row.resourceUri);
    if (!current || row.capturedSeq > current.capturedSeq || (row.capturedSeq === current.capturedSeq && row.evidenceId > current.evidenceId)) byUri.set(row.resourceUri, row);
  }
  return [...byUri.keys()].sort().map(uri => STALE_LINE(uri, byUri.get(uri)!.capturedSeq)).join('\n');
}

/**
 * Mark each summary claim that cites a stale row, or the group of a tool call with a stale row. A group cite is marked
 * as `[stale: cites group:<id>]`: spec 2.4's marker with the group id where an evidence id would be (one marker per
 * group, however many of its rows are stale).
 */
export function summaryStub(content: string, stale: readonly EvidenceRow[]): string {
  if (!parseCarriedSummary(content)) return content;
  const id = /id="([^"]*)"/.exec(content)?.[1];
  if (id === undefined) return content;
  const start = content.indexOf('{');
  const end = content.lastIndexOf('}');
  if (start < 0 || end <= start) return content;
  const clone = JSON.parse(content.slice(start, end + 1)) as { decisions?: unknown; unresolvedItems?: unknown };
  const staleIds = new Set(stale.map(row => row.evidenceId));
  const groups = new Set(stale.flatMap(row => typeof row.toolCallId === 'string' ? [row.toolCallId] : []));
  for (const toolCallId of groups) staleIds.add(evidenceGroupCite(toolCallId));
  let changed = false;
  const touch = (items: unknown) => {
    if (!Array.isArray(items)) return;
    for (const item of items) {
      if (!item || typeof item !== 'object') continue;
      const record = item as { text?: unknown; cites?: unknown };
      if (typeof record.text !== 'string' || !Array.isArray(record.cites)) continue;
      let text = record.text;
      for (const cite of record.cites) {
        if (typeof cite !== 'string' || !staleIds.has(cite) || text.includes(STALE_CITE(cite))) continue;
        text += ` ${STALE_CITE(cite)}`;
        changed = true;
      }
      record.text = text;
    }
  };
  touch(clone.decisions);
  touch(clone.unresolvedItems);
  if (!changed) return content;
  const fallback = /fallback="true"/.test(content);
  return `<holdfast-summary v="1" id="${id}" fallback="${fallback ? 'true' : 'false'}">\n${canonical(clone)}\n</holdfast-summary>`;
}

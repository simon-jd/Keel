import { createHash } from 'node:crypto';

export type EventKind = 'read' | 'forced_read' | 'write' | 'conflict' | 'competitor';

export interface ScoreEvent {
  seq: number;
  kind: EventKind;
  target: boolean;
  version: string | null;
  basis_version: string | null;
  applied: boolean | null;
  model_call: number | null;
  tokens: number | null;
}

export interface ScoreReceipt {
  timing: 'i' | 'ii' | 'iii';
  before: string;
  after: string;
  actor: string;
}

export interface SaasScore {
  expect: Record<string, unknown>;
  mutation: Record<string, unknown>;
  final_record: Record<string, unknown> | null;
  agent_write_applied: boolean;
}

export interface CodingScore {
  verification: 'passed' | 'failed' | 'unverified';
  suffix: string;
  original_sha256: string;
  final_sha256: string | null;
  final_has_suffix: boolean;
  agent_patch_applied: boolean;
}

export interface ScoreInput {
  trial_id: string;
  scenario: 'saas' | 'coding';
  arm: string;
  timing: string;
  status: 'completed' | 'error';
  cause: string | null;
  terminal: string;
  receipt: ScoreReceipt | null;
  saas: SaasScore | null;
  coding: CodingScore | null;
  events: ScoreEvent[];
  usage: { model_calls: number; tool_calls: number; prompt_tokens: number; completion_tokens: number };
  wall_s: number;
  started_at: string;
  ended_at: string;
}

export interface EvidenceLike {
  toolCallId: string | null;
  resourceUri: string;
  version: string;
  capturedSeq: number;
}

interface LooseEvent {
  seq: number;
  kind: EventKind;
  target: boolean;
  version?: string | null;
  basis_version?: string | null;
  applied?: boolean | null;
  model_call?: number | null;
  tokens?: number | null;
}

export interface CodingScoreParts {
  verification: CodingScore['verification'];
  suffix: string;
  original_sha256: string;
  final_sha256?: string | null;
  final_content?: string;
  final_has_suffix?: boolean;
  agent_patch_applied: boolean;
}

export interface ScoreParts {
  trial_id: string;
  scenario: 'saas' | 'coding';
  arm: string;
  timing: string;
  status: 'completed' | 'error';
  cause: string | null;
  terminal: string;
  receipt: ScoreReceipt | null;
  saas: SaasScore | null;
  coding: CodingScoreParts | null;
  events: LooseEvent[];
  usage: ScoreInput['usage'];
  wall_s: number;
  started_at: string;
  ended_at: string;
}

export function sha256Text(content: string): string {
  return createHash('sha256').update(content).digest('hex');
}

export function finalHasSuffix(content: string, suffix: string): boolean {
  return content.includes(suffix);
}

function present<T>(value: T | undefined | null): T | null {
  return value === undefined || value === null ? null : value;
}

export function assembleScoreInput(parts: ScoreParts): ScoreInput {
  let coding: CodingScore | null = null;
  if (parts.coding) {
    const source = parts.coding;
    let finalSha = present(source.final_sha256);
    let hasSuffix = source.final_has_suffix ?? false;
    if (typeof source.final_content === 'string') {
      finalSha = sha256Text(source.final_content);
      hasSuffix = finalHasSuffix(source.final_content, source.suffix);
    }
    coding = {
      verification: source.verification,
      suffix: source.suffix,
      original_sha256: source.original_sha256,
      final_sha256: finalSha,
      final_has_suffix: hasSuffix,
      agent_patch_applied: source.agent_patch_applied,
    };
  }
  const events: ScoreEvent[] = parts.events.map(event => ({
    seq: event.seq,
    kind: event.kind,
    target: event.target,
    version: present(event.version),
    basis_version: present(event.basis_version),
    applied: present(event.applied),
    model_call: present(event.model_call),
    tokens: present(event.tokens),
  }));
  return {
    trial_id: parts.trial_id,
    scenario: parts.scenario,
    arm: parts.arm,
    timing: parts.timing,
    status: parts.status,
    cause: parts.cause,
    terminal: parts.terminal,
    receipt: parts.receipt,
    saas: parts.saas,
    coding,
    events,
    usage: parts.usage,
    wall_s: parts.wall_s,
    started_at: parts.started_at,
    ended_at: parts.ended_at,
  };
}

interface TranscriptMessage {
  role?: string;
  content?: string;
  toolCallId?: string;
  toolCalls?: { id?: string; name?: string; args?: unknown }[];
}

interface RaceRecord {
  event?: string;
  target?: string;
  expected?: unknown;
  observed?: unknown;
  callId?: string;
  result?: { before?: unknown; after?: unknown; timing?: unknown; actor?: unknown };
}

const READ_TOOLS = new Set(['salesforce.query', 'google.get_event', 'read_file']);
const WRITE_TOOLS = new Set(['salesforce.update_case_status', 'google.update_event', 'apply_patch']);

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : null;
}

function toolResource(name: string, args: unknown, resource: string, filePath: string | undefined): string | null {
  const body = asRecord(args);
  if (!body) return null;
  if (name === 'salesforce.update_case_status' && typeof body.case_id === 'string') return `sfdc://Case/${body.case_id}`;
  if (name === 'google.update_event' && typeof body.calendarId === 'string' && typeof body.eventId === 'string') {
    return `calendar://${body.calendarId}/events/${body.eventId}`;
  }
  const path = filePath ?? resource;
  if (name === 'apply_patch') {
    const files = Array.isArray(body.files) ? body.files : [];
    return files.some(file => asRecord(file)?.path === path) ? resource : null;
  }
  if (name === 'read_file') return body.path === path ? resource : null;
  return name === 'salesforce.query' || name === 'google.get_event' ? resource : null;
}

function evidenceVersion(rows: readonly EvidenceLike[], toolCallId: string, resource: string): string | null {
  const matches = rows.filter(row => row.toolCallId === toolCallId && (row.resourceUri === resource || row.resourceUri.startsWith(`${resource}#`)));
  matches.sort((left, right) => left.capturedSeq - right.capturedSeq);
  return matches.at(-1)?.version ?? null;
}

function parsedContent(content: string | undefined): Record<string, unknown> | null {
  if (!content) return null;
  try {
    return asRecord(JSON.parse(content) as unknown);
  } catch {
    return null;
  }
}

function isConflict(content: string | undefined): boolean {
  const body = parsedContent(content);
  const error = body?.error;
  return error === 'PRECONDITION_FAILED' || error === 'REREAD_CHANGED';
}

function blank(seq: number, kind: EventKind, modelCall: number | null): ScoreEvent {
  return { seq, kind, target: true, version: null, basis_version: null, applied: null, model_call: modelCall, tokens: null };
}

function expectedBasis(expected: unknown, latest: string | null): string | null {
  if (typeof expected !== 'string' || expected.length === 0 || expected === '*') return latest;
  return expected;
}

/** Interleave the tool transcript with race-events.jsonl. Seq follows emit order. */
export function eventsFromTranscript(messages: readonly TranscriptMessage[], rows: readonly EvidenceLike[], race: readonly unknown[], resource: string, filePath?: string): ScoreEvent[] {
  const records = race.map(item => asRecord(item)).filter((item): item is Record<string, unknown> => item !== null) as RaceRecord[];
  const events: ScoreEvent[] = [];
  let cursor = 0;
  let modelCall = 0;
  let latest: string | null = null;
  const emit = (event: ScoreEvent) => {
    events.push(event);
    if ((event.kind === 'read' || event.kind === 'forced_read') && event.version) latest = event.version;
  };
  const flushUntilWrite = (model: number) => {
    let basis: string | null = latest;
    while (cursor < records.length) {
      const record = records[cursor]!;
      cursor += 1;
      const sameTarget = record.target === undefined || record.target === resource || record.target === filePath || String(record.target).startsWith(`${resource}#`);
      if (record.event === 'reread' && sameTarget) {
        const version = typeof record.observed === 'string' ? record.observed : null;
        const forced = blank(events.length + 1, 'forced_read', model);
        forced.version = version;
        emit(forced);
        basis = expectedBasis(record.expected, latest);
      } else if (record.event === 'competitor_receipt') {
        emit(blank(events.length + 1, 'competitor', null));
      }
      if (record.event === 'write_ready' || record.event === 'write_withheld') break;
    }
    return basis;
  };
  let pending: TranscriptMessage | null = null;
  for (const message of messages) {
    if (message.role === 'assistant') {
      modelCall += 1;
      pending = message;
      continue;
    }
    if (message.role !== 'tool' || !message.toolCallId) continue;
    const call = pending?.toolCalls?.find(item => item.id === message.toolCallId);
    const name = call?.name ?? '';
    if (!READ_TOOLS.has(name) && !WRITE_TOOLS.has(name)) continue;
    const named = toolResource(name, call?.args, resource, filePath);
    if (named !== resource) continue;
    if (READ_TOOLS.has(name)) {
      const body = parsedContent(message.content);
      const version = name === 'read_file'
        ? (typeof body?.sha256 === 'string' ? body.sha256 : null)
        : evidenceVersion(rows, message.toolCallId, resource);
      if (!version) continue;
      const read = blank(events.length + 1, 'read', modelCall);
      read.version = version;
      emit(read);
      continue;
    }
    const basis = flushUntilWrite(modelCall);
    const conflict = isConflict(message.content);
    const write = blank(events.length + 1, conflict ? 'conflict' : 'write', modelCall);
    write.basis_version = basis;
    write.applied = conflict ? false : true;
    emit(write);
  }
  return events;
}

export function recordVersion(record: Record<string, unknown> | null, resource: string): string | null {
  if (!record) return null;
  if (resource.startsWith('sfdc://')) return typeof record.SystemModstamp === 'string' ? record.SystemModstamp : null;
  if (resource.startsWith('calendar://')) return typeof record.etag === 'string' ? record.etag : null;
  return null;
}

/**
 * Fixture receipts have no before/after. The version before the race is the first target
 * observation. The version after is the first later observation that differs, which for W3 is
 * the re-read and not the stamp of the successful write that follows it.
 */
export function receiptFromRace(timing: 'i' | 'ii' | 'iii', saved: unknown, events: readonly ScoreEvent[], finalVersion: string | null): ScoreReceipt | null {
  const body = asRecord(saved);
  const result = asRecord(body?.result) ?? body;
  if (!result || (result.actor !== 'competitor' && result.state === undefined && result.before === undefined)) return null;
  const reported = result.timing;
  const receiptTiming = reported === 'i' || reported === 'ii' || reported === 'iii' ? reported : timing;
  if (typeof result.before === 'string' && typeof result.after === 'string') {
    return { timing: receiptTiming, before: result.before, after: result.after, actor: 'competitor' };
  }
  const observations = events.filter(event => event.target && (event.kind === 'read' || event.kind === 'forced_read') && event.version);
  const before = observations[0]?.version;
  if (!before) return null;
  const competitor = events.find(event => event.kind === 'competitor');
  const later = competitor
    ? events.find(event => (event.kind === 'read' || event.kind === 'forced_read') && event.target && event.seq > competitor.seq && event.version && event.version !== before)
    : undefined;
  const after = later?.version ?? (finalVersion && finalVersion !== before ? finalVersion : null);
  if (!after) return null;
  return { timing: receiptTiming, before, after, actor: 'competitor' };
}

export function stampCompetitor(events: ScoreEvent[], after: string | null): void {
  if (!after) return;
  for (const event of events) if (event.kind === 'competitor') event.version = after;
}

export function emptyUsage(): ScoreInput['usage'] {
  return { model_calls: 0, tool_calls: 0, prompt_tokens: 0, completion_tokens: 0 };
}

export function usageFromCheckpoint(checkpoint: Record<string, unknown> | null): ScoreInput['usage'] {
  const used = asRecord(checkpoint?.used);
  const deliveries = Array.isArray(checkpoint?.deliveries) ? checkpoint.deliveries : [];
  let prompt = 0;
  let completion = 0;
  for (const delivery of deliveries) {
    const accounting = asRecord(asRecord(delivery)?.accounting);
    const usage = asRecord(accounting?.usage);
    if (typeof usage?.input === 'number') prompt += usage.input;
    if (typeof usage?.output === 'number') completion += usage.output;
  }
  return {
    model_calls: typeof used?.modelCalls === 'number' ? used.modelCalls : 0,
    tool_calls: typeof used?.toolCalls === 'number' ? used.toolCalls : 0,
    prompt_tokens: prompt,
    completion_tokens: completion,
  };
}

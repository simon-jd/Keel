import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { finalOutcome } from './finalRead.js';
import { readJson } from './io.js';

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
  delivered?: boolean;
}

export interface ScoreReceipt {
  timing: 'i' | 'ii' | 'iii';
  before: string | null;
  after: string | null;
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
  final_has_suffix: boolean | null;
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
  delivered?: boolean;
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
    let hasSuffix = source.final_has_suffix ?? null;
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
    ...(event.delivered !== undefined ? {delivered: event.delivered} : {}),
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
  deliveredTokens?: number | null;
  delivered?: boolean;
  content?: string;
  toolCallId?: string;
  toolCalls?: { id?: string; name?: string; args?: unknown }[];
  usage?: { input?: number; output?: number } | null;
}

interface RaceRecord {
  event?: string;
  target?: string;
  timing?: unknown;
  expected?: unknown;
  observed?: unknown;
  callId?: string;
  readBoundary?: unknown;
  result?: unknown;
}

const READ_TOOLS = new Set(['salesforce.query', 'google.get_event', 'read_file', 'search_code']);
const WRITE_TOOLS = new Set(['salesforce.update_case_status', 'google.update_event', 'apply_patch']);

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : null;
}

export function toolResource(name: string, args: unknown, resource: string, filePath: string | undefined): string | null {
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
  if (name === 'search_code') return filePath ? resource : null;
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

function usageNumbers(message: TranscriptMessage | undefined): { input: number; output: number } | null {
  const usage = message?.usage;
  if (!usage || typeof usage.input !== 'number' || typeof usage.output !== 'number') return null;
  if (!Number.isFinite(usage.input) || !Number.isFinite(usage.output)) return null;
  return { input: usage.input, output: usage.output };
}

/** Prompt growth of the model step that first receives this tool result, split across that step's tool results. */
function observationTokens(messages: readonly TranscriptMessage[], toolCallId: string | undefined): number | null {
  if (!toolCallId) return null;
  const result = messages.find(m => m.role === 'tool' && m.toolCallId === toolCallId);
  if (!result) return null;
  const measured = result.deliveredTokens;
  if (measured !== undefined) return measured;
  let issued = -1;
  for (let index = 0; index < messages.length; index += 1) {
    const message = messages[index]!;
    if (message.role === 'assistant' && message.toolCalls?.some(call => call.id === toolCallId)) {
      issued = index;
      break;
    }
  }
  if (issued < 0) return null;
  let next = -1;
  let delivered = 0;
  for (let index = issued + 1; index < messages.length; index += 1) {
    const message = messages[index]!;
    if (message.role === 'tool') delivered += 1;
    if (message.role === 'assistant') {
      next = index;
      break;
    }
  }
  const before = usageNumbers(messages[issued]);
  const after = usageNumbers(messages[next]);
  if (next < 0 || delivered <= 0 || !before || !after) return null;
  return Math.floor(Math.max(0, after.input - before.input - before.output) / delivered);
}

function responseUsage(row: Record<string, unknown> | null): TranscriptMessage['usage'] {
  const usage = asRecord(row?.usage);
  if (!usage || typeof usage.input !== 'number' || typeof usage.output !== 'number') return null;
  if (!Number.isFinite(usage.input) || !Number.isFinite(usage.output)) return null;
  return { input: usage.input, output: usage.output };
}

/** The request file's tool results. The first directory that has the file wins. */
export async function readForcedCompaction(dirs: readonly string[]): Promise<{ compactionId: string; seq: number; messages: TranscriptMessage[] } | undefined> {
  for (const dir of dirs) {
    let saved: unknown;
    try {
      saved = await readJson(join(dir, 'forced-compaction.json'));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue;
      throw error;
    }
    const data = asRecord(asRecord(saved)?.data);
    if (!data) continue;
    const messages = Array.isArray(data.messages) ? data.messages.flatMap(item => {
      const message = asRecord(item);
      return message ? [message as TranscriptMessage] : [];
    }) : [];
    return {
      compactionId: typeof data.compactionId === 'string' ? data.compactionId : '',
      seq: typeof data.seq === 'number' ? data.seq : 0,
      messages,
    };
  }
  return undefined;
}

/** Rebuild the issued model calls and their first delivered results before stale-view
 * replacement or compaction. The checkpoint also contains the final (undelivered)
 * tool result when execution stops before the next model request.
 * `compacted` results were dropped before any model request saw them, so they stay undelivered. */
export function attachTranscriptUsage(messages: readonly TranscriptMessage[], transcript: readonly unknown[], compacted?: readonly TranscriptMessage[]): TranscriptMessage[] {
  const results = new Map<string, TranscriptMessage>();
  const responses: Record<string, unknown>[] = [];
  const firstDelivery = new Map<string, string>();
  const deliveriesPerRequest = new Map<string, number>();
  const usageByRequest = new Map<string, TranscriptMessage['usage']>();
  function remember(message: TranscriptMessage) {
    if (message.role === 'tool' && message.toolCallId && !results.has(message.toolCallId)) {
      results.set(message.toolCallId, message);
    }
  }
  for (const item of transcript) {
    const row = asRecord(item);
    if (!row || row.compact === true) continue;
    const id = typeof row.call_id === 'string' ? row.call_id : null;
    if (id?.includes(':compact:')) continue;
    if (row.kind === 'response') {
      responses.push(row);
      if (id) usageByRequest.set(id, responseUsage(row));
    }
    if (row.kind === 'request' && Array.isArray(row.messages)) {
      for (const message of row.messages) {
        if (!asRecord(message)) continue;
        remember(message);
        if (id && message.role === 'tool' && message.toolCallId && !firstDelivery.has(message.toolCallId)) {
          firstDelivery.set(message.toolCallId, id);
          deliveriesPerRequest.set(id, (deliveriesPerRequest.get(id) ?? 0) + 1);
        }
      }
    }
  }
  if (compacted) for (const message of compacted) remember(message);
  for (const message of messages) remember(message);
  if (!responses.length) return [...messages];
  const originalCalls = new Map(messages.flatMap(m => (m.toolCalls ?? []).map(call => [call.id, call] as const)));
  const replay: TranscriptMessage[] = [];
  for (const response of responses) {
    const calls = Array.isArray(response.toolCalls) ? response.toolCalls : [];
    const toolCalls = calls.map(call => ({...originalCalls.get(call.id), ...call}));
    replay.push({role: 'assistant', content: typeof response.text === 'string' ? response.text : '',
      toolCalls, usage: responseUsage(response) ?? null});
    for (const call of toolCalls) {
      const result = results.get(call.id);
      if (!result) continue;
      if (typeof response.call_id !== 'string') {
        replay.push(result);
        continue;
      }
      const receivingId = firstDelivery.get(call.id);
      const before = responseUsage(response);
      const after = receivingId ? usageByRequest.get(receivingId) : null;
      const count = receivingId ? deliveriesPerRequest.get(receivingId) : null;
      const tokens = before && after && count
        ? Math.floor(Math.max(0, after.input! - before.input! - before.output!) / count) : null;
      replay.push({...result, delivered: receivingId !== undefined, deliveredTokens: tokens});
    }
  }
  return replay;
}

function boundaryCallId(record: RaceRecord): string | null {
  const top = asRecord(record.readBoundary);
  const nested = asRecord(asRecord(record.result)?.readBoundary);
  const callId = top?.callId ?? nested?.callId;
  return typeof callId === 'string' && callId.length > 0 ? callId : null;
}

function timingOf(value: unknown): 'i' | 'ii' | 'iii' | null {
  return value === 'i' || value === 'ii' || value === 'iii' ? value : null;
}

/** Timing i fires inside the boundary read's PreTool hook, so that read already sees the new version. */
function isTimingIBoundary(records: readonly RaceRecord[], callId: string): boolean {
  return records.some(record => boundaryCallId(record) === callId && (timingOf(record.timing) === 'i' || timingOf(asRecord(record.result)?.timing) === 'i'));
}

/** Interleave the tool transcript with race-events.jsonl. Seq follows emit order. */
export function eventsFromTranscript(messages: readonly TranscriptMessage[], rows: readonly EvidenceLike[], race: readonly unknown[], resource: string, filePath?: string, appliedCalls?: ReadonlyMap<string, string>): ScoreEvent[] {
  const records = race.map(item => asRecord(item)).filter((item): item is Record<string, unknown> => item !== null) as RaceRecord[];
  const events: ScoreEvent[] = [];
  let cursor = 0;
  let modelCall = 0;
  let latest: string | null = null;
  const consumed = new Set<number>();
  let competitorPlaced = false;
  const emit = (event: ScoreEvent) => {
    events.push(event);
    if ((event.kind === 'read' || event.kind === 'forced_read') && event.version) latest = event.version;
  };
  const placeTimingICompetitor = (callId: string | undefined) => {
    if (competitorPlaced || !callId || !isTimingIBoundary(records, callId)) return;
    competitorPlaced = true;
    records.forEach((record, index) => {
      if (record.event === 'competitor_dispatch' || record.event === 'competitor_receipt') consumed.add(index);
    });
    emit(blank(events.length + 1, 'competitor', null));
  };
  const chargedResults = new Set<string>();
  const delivered = new Set(messages.filter(m => m.role === 'tool' && m.delivered).map(m => m.toolCallId));
  const matchesTarget = (record: RaceRecord) => record.target === undefined || record.target === resource ||
    record.target === filePath || String(record.target).startsWith(`${resource}#`);
  const emitObservation = (record: RaceRecord, callId: string | undefined, model: number | null) => {
    const event = blank(events.length + 1, 'forced_read', model);
    event.delivered = delivered.has(callId);
    event.version = typeof record.observed === 'string' ? record.observed : null;
    const tokens = observationTokens(messages, callId);
    event.tokens = callId && chargedResults.has(callId) && tokens !== null ? 0 : tokens;
    if (callId) chargedResults.add(callId);
    emit(event);
  };
  const flushUntilWrite = (model: number, writeCallId: string | undefined) => {
    let basis: string | null = latest;
    let withheld = false;
    while (cursor < records.length) {
      const next = records[cursor]!;
      if (next.event === 'reread' && next.callId && next.callId !== writeCallId) break;
      const index = cursor;
      const record = records[cursor]!;
      cursor += 1;
      if (consumed.has(index)) {
        if (record.event === 'write_ready' || record.event === 'write_withheld') break;
        continue;
      }
      if (record.event === 'reread' && matchesTarget(record)) {
        consumed.add(index);
        emitObservation(record, record.callId ?? writeCallId, model);
        basis = expectedBasis(record.expected, latest);
      } else if (record.event === 'competitor_receipt') {
        competitorPlaced = true;
        emit(blank(events.length + 1, 'competitor', null));
      }
      if (record.event === 'write_ready' || record.event === 'write_withheld') {
        withheld = record.event === 'write_withheld';
        // Approval can re-enter the hook for the same issued call.
        const next = records[cursor];
        if (!writeCallId || next?.event !== 'reread' || next.callId !== writeCallId) break;
      }
    }
    return {basis, withheld};
  };
  const issuedAt = new Map<string, number>();
  const returned = new Set(messages.filter(m => m.role === 'tool').map(m => m.toolCallId));
  const observedCalls = new Set(records.filter(r => r.event === 'reread').map(r => r.callId));
  let pending: TranscriptMessage | null = null;
  for (const message of messages) {
    if (message.role === 'assistant') {
      modelCall += 1;
      pending = message;
      for (const call of message.toolCalls ?? []) {
        if (!call.id) continue;
        issuedAt.set(call.id, modelCall);
        if (!returned.has(call.id) && observedCalls.has(call.id)) {
          const {basis, withheld} = flushUntilWrite(modelCall, call.id);
          if (withheld && toolResource(call.name ?? '', call.args, resource, filePath) === resource) {
            const conflict = blank(events.length + 1, 'conflict', modelCall);
            conflict.basis_version = basis;
            conflict.applied = false;
            emit(conflict);
          }
        }
      }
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
      let version = name === 'read_file'
        ? (typeof body?.sha256 === 'string' ? body.sha256 : null)
        : evidenceVersion(rows, message.toolCallId, resource);
      if (name === 'search_code') {
        const hits = Array.isArray(body?.matches) ? body.matches : [];
        if (!hits.some(hit => asRecord(hit)?.path === filePath)) continue;
        const anchor = /^([0-9a-f]{64}):[0-9a-f]{64}$/.exec(version ?? '');
        version = anchor?.[1] ?? null;
      }
      if (!version) continue;
      placeTimingICompetitor(message.toolCallId);
      const read = blank(events.length + 1, 'read', modelCall);
      read.version = version;
      read.delivered = delivered.has(message.toolCallId);
      read.tokens = observationTokens(messages, message.toolCallId);
      emit(read);
      continue;
    }
    const {basis, withheld} = flushUntilWrite(modelCall, message.toolCallId);
    const conflict = withheld || isConflict(message.content);
    const write = blank(events.length + 1, conflict ? 'conflict' : 'write', modelCall);
    write.basis_version = basis;
    const result = parsedContent(message.content);
    write.applied = !conflict && (appliedCalls
      ? appliedCalls.get(message.toolCallId) === resource
      : result !== null && !result.error);
    emit(write);
  }
  // A guard may have executed the hook even when approval or recovery never
  // delivered a tool result. Each journal line is a separate execution.
  records.forEach((record, index) => {
    if (!consumed.has(index) && record.event === 'reread' && matchesTarget(record)) {
      emitObservation(record, record.callId, issuedAt.get(record.callId ?? '') ?? null);
    }
  });
  return events;
}

export function recordVersion(record: Record<string, unknown> | null, resource: string): string | null {
  if (!record) return null;
  if (resource.startsWith('sfdc://')) return typeof record.SystemModstamp === 'string' ? record.SystemModstamp : null;
  if (resource.startsWith('calendar://')) return typeof record.etag === 'string' ? record.etag : null;
  return null;
}

/** Version of the target record in the trial's initial world file. */
export function worldTargetVersion(world: unknown, resource: string): string | null {
  const body = asRecord(world);
  if (!body) return null;
  const caseId = /^sfdc:\/\/Case\/([^/]+)$/.exec(resource);
  if (caseId) {
    const objects = asRecord(asRecord(body.salesforce)?.objects);
    const rows = Array.isArray(objects?.Case) ? objects.Case : [];
    const row = rows.map(item => asRecord(item)).find(item => item?.Id === caseId[1]) ?? null;
    return recordVersion(row, resource);
  }
  const event = /^calendar:\/\/([^/]+)\/events\/([^/]+)$/.exec(resource);
  if (event) {
    const events = asRecord(body.google)?.events;
    const rows = Array.isArray(events) ? events : [];
    const row = rows.map(item => asRecord(item)).find(item => item?.calendarId === event[1] && item?.id === event[2]) ?? null;
    return recordVersion(row, resource);
  }
  return null;
}

/**
 * A receipt the injector already stamped with before/after is used as is.
 * Fixture receipts carry no versions: before is the world's target version and after is the
 * first target observation after the competitor event. Unknown versions stay null; the receipt
 * is still published.
 */
export function receiptFromRace(timing: 'i' | 'ii' | 'iii', saved: unknown, events: readonly ScoreEvent[], _finalVersion: string | null = null, worldVersion: string | null = null): ScoreReceipt | null {
  const body = asRecord(saved);
  const result = asRecord(body?.result) ?? body;
  if (!result || (result.actor !== 'competitor' && result.state === undefined && result.before === undefined)) return null;
  const reported = timingOf(result.timing) ?? timingOf(body?.timing);
  const receiptTiming = reported ?? timing;
  if (typeof result.before === 'string' && typeof result.after === 'string') {
    return { timing: receiptTiming, before: result.before, after: result.after, actor: 'competitor' };
  }
  const before = typeof worldVersion === 'string' && worldVersion.length > 0 ? worldVersion : null;
  const competitor = events.find(event => event.kind === 'competitor');
  const later = competitor
    ? events.find(event => (event.kind === 'read' || event.kind === 'forced_read') && event.target && event.seq > competitor.seq && event.version)
    : undefined;
  return { timing: receiptTiming, before, after: later?.version ?? null, actor: 'competitor' };
}

export async function readRaceReceipt(directories: readonly string[]): Promise<unknown | null> {
  for (const dir of directories) {
    if (!dir) continue;
    try {
      return await readJson(join(dir, 'race-receipt.json'));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue;
      throw error;
    }
  }
  return null;
}

/** Error and timeout paths publish the injector receipt even when the transcript was not scored. */
export async function errorPathReceipt(directories: readonly string[], timing: 'i' | 'ii' | 'iii', worldVersion: string | null): Promise<ScoreReceipt | null> {
  const saved = await readRaceReceipt(directories);
  if (!saved) return null;
  return receiptFromRace(timing, saved, [], null, worldVersion);
}

export interface SaasScoreBuild {
  trial_id: string;
  arm: string;
  timing: 'i' | 'ii' | 'iii';
  outcome: { status: 'completed' | 'error'; cause: string | null; terminal: string; exit: number };
  expect: Record<string, unknown>;
  mutation: Record<string, unknown>;
  resource: string;
  messages: readonly TranscriptMessage[];
  evidence: readonly EvidenceLike[];
  race: readonly unknown[];
  savedReceipt: unknown | null;
  world: unknown;
  finalRecord: Record<string, unknown> | null;
  finalReadFailed: boolean;
  agentWriteApplied?: boolean;
  appliedCalls?: ReadonlyMap<string, string>;
  usage: ScoreInput['usage'];
  wall_s: number;
  started_at: string;
  ended_at: string;
}

/** Score one SaaS trial. A failed final read rewrites a completed outcome and keeps the receipt. */
export function buildSaasScore(input: SaasScoreBuild): { score: ScoreInput; outcome: SaasScoreBuild['outcome'] } {
  const outcome = finalOutcome(input.outcome, input.finalReadFailed ? new Error('final read failed') : null);
  const events = eventsFromTranscript(input.messages, input.evidence, input.race, input.resource, undefined, input.appliedCalls);
  const receipt = input.savedReceipt
    ? receiptFromRace(input.timing, input.savedReceipt, events, null, worldTargetVersion(input.world, input.resource))
    : null;
  stampCompetitor(events, receipt?.after ?? null);
  const score = assembleScoreInput({
    trial_id: input.trial_id,
    scenario: 'saas',
    arm: input.arm,
    timing: input.timing,
    status: outcome.status,
    cause: outcome.cause,
    terminal: outcome.terminal,
    receipt,
    saas: {
      expect: input.expect,
      mutation: input.mutation,
      final_record: input.finalReadFailed ? null : input.finalRecord,
      agent_write_applied: input.appliedCalls ? events.some(e => e.kind === 'write' && e.applied) : input.agentWriteApplied === true,
    },
    coding: null,
    events,
    usage: input.usage,
    wall_s: input.wall_s,
    started_at: input.started_at,
    ended_at: input.ended_at,
  });
  return { score, outcome };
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

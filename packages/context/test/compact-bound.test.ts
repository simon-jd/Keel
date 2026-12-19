import { createHash } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import { setImmediate as yieldToLoop } from 'node:timers/promises';
import { expect, test } from 'vitest';
import type { ChatRequest, Message, ModelClient, ToolDef } from '../../models/src/types.js';
import { canonical } from '../../runtime/src/actions.js';
import { compactionEvents, type ContextSink } from '../../runtime/src/contextPrep.js';
import type { SessionState } from '../../runtime/src/kernel.js';
import { DEFAULT_SAMPLING, type Profile } from '../../runtime/src/profiles.js';
import { buildModelRequest, stateBlock } from '../../runtime/src/systemPrompt.js';
import type { Checkpoint, Task } from '../../runtime/src/types.js';
import type { ArtifactStore } from '../src/artifacts.js';
import * as compactModule from '../src/compact.js';
import { compact, messageHash, SUMMARY_INSTRUCTIONS, SUMMARY_PREFIX } from '../src/compact.js';
import * as evidenceModule from '../src/evidence.js';
import { attachEvidenceRows, evidenceIdFor, STALE_CITE, type EvidenceRow } from '../src/evidence.js';
import { NOTES_PREFIX, parseCarriedSummary, segments } from '../src/exchanges.js';
import { resetContext } from '../src/reset.js';
import { estimatePromptTokens } from '../src/tokens.js';
import { contextExtension } from '../src/tools.js';

// Spec 0.3 and limits.json: Qwen3 window 32,768, output reserve 4,096, compaction at pressure 0.70.
const LIMITS = JSON.parse(readFileSync(new URL('../../models/src/limits.json', import.meta.url), 'utf8')) as Record<string, { window: number; reserve: number }>;
const WINDOW = LIMITS['Qwen3-8B-AWQ']!.window;
const RESERVE = LIMITS['Qwen3-8B-AWQ']!.reserve;
const ROOM = WINDOW - RESERVE;
const BOUND = 8_192;
const MIN_ROOM = 1_024;
const APPROVE = 'approve this operation';
const STAMP = '2026-12-01T22:32:59.000Z';
const RUN = 'run-dry';
const TASK = [
  'Reconcile the open support cases for the accounts listed in the shared sheet.',
  'For each account, list its Salesforce cases, compare them with the Slack escalation thread,',
  'and close every case that the thread marks as resolved. Do not close a case that has an open',
  'customer reply. Report the case ids you closed and the ones you left open, with a reason for each.',
].join(' ');

type Cited = { text: string; cites: string[] };
type Parsed = { task: string; constraints: string[]; decisions: Cited[]; unresolvedItems: Cited[]; artifactRefs: string[]; evidenceIds: string[] };
type Stub = (content: string, stale: readonly EvidenceRow[]) => string;
type Prepared = SessionState & { compactionSink?: ContextSink; toolDefs?: ToolDef[]; preCompact?: () => Promise<boolean> };

const utf8 = (text: string) => Buffer.byteLength(text, 'utf8');
const sha = (text: string) => createHash('sha256').update(text).digest('hex');

function stubFn(): Stub {
  const found = (evidenceModule as Record<string, unknown>).summaryStub;
  expect(typeof found, 'evidence.ts exports summaryStub, the view applyToContext renders').toBe('function');
  return found as Stub;
}

function promptBytes(messages: readonly Message[], tools: readonly ToolDef[]): number {
  let bytes = 0;
  for (const message of messages) {
    bytes += utf8(message.content);
    if (message.toolCallId !== undefined) bytes += utf8(message.toolCallId);
    for (const call of message.toolCalls ?? []) bytes += utf8(call.id) + utf8(call.name) + utf8(JSON.stringify(call.args));
  }
  for (const tool of tools) bytes += utf8(tool.name) + utf8(tool.description ?? '') + utf8(JSON.stringify(tool.parameters ?? {}));
  return bytes;
}

// A tokenizer for the tests: 2.7 UTF-8 bytes per token, about Qwen3 on this JSON- and hex-heavy text (the
// reproduced transcript then sits near the dry run's 20,041 prompt tokens). The bound itself is checked in
// bytes, which no byte-level BPE tokenizer can exceed.
const thirds = (messages: readonly Message[], tools: readonly ToolDef[]) => Math.ceil(promptBytes(messages, tools) / 2.7);

type Metered = ModelClient & { summaries: ChatRequest[]; tokenizeCalls: number; tokenize(messages: Message[], tools: ToolDef[]): Promise<number> };

function metered(summarize: 'throw' | ((request: ChatRequest) => string), tokens: (messages: readonly Message[], tools: readonly ToolDef[]) => number = thirds): Metered {
  const model: Metered = {
    summaries: [],
    tokenizeCalls: 0,
    async tokenize(messages, tools) {
      model.tokenizeCalls += 1;
      return tokens(messages, tools);
    },
    async *stream(request) {
      if ((request.tools ?? []).length > 0) throw new Error('only the summary call is expected here');
      model.summaries.push(structuredClone(request));
      if (summarize === 'throw') throw new Error('summarizer down');
      yield { text: summarize(request) };
    },
  };
  return model;
}

function charModel(summarize: 'throw' | ((request: ChatRequest) => string) = 'throw'): ModelClient & { summaries: ChatRequest[] } {
  const model: ModelClient & { summaries: ChatRequest[] } = {
    summaries: [],
    async *stream(request) {
      model.summaries.push(structuredClone(request));
      if (summarize === 'throw') throw new Error('summarizer down');
      yield { text: summarize(request) };
    },
  };
  return model;
}

function session(messages: Message[], input = TASK): SessionState {
  const checkpoint = {
    version: 1 as const, fingerprint: 'fp', limits: { modelCalls: 60, toolCalls: 120 }, used: { modelCalls: 0, toolCalls: 0 },
    messages, nextSeq: 1, corrections: 0, pending: [], deliveries: [],
    task: { tenantId: 'tenant-a', input, model: 'local', capabilities: [] as string[] },
    artifactIds: { tenantId: 'tenant-a', runId: RUN },
  } as Checkpoint & { task: { tenantId: string; input: string; model: string; capabilities: string[] }; artifactIds: { tenantId: string; runId: string } };
  return { checkpoint, plan: [], progress: '', activeTools: [], provenanceIndex: { freeText: [], freeIds: [], structured: [], structuredIds: [] } };
}

const user = (content: string): Message => ({ role: 'user', content });
const assistant = (content: string, calls: { id: string; name: string; args: unknown }[] = []): Message => ({ role: 'assistant', content, ...(calls.length ? { toolCalls: calls } : {}) });
const tool = (id: string, content: string): Message => ({ role: 'tool', content, toolCallId: id });

const SAAS_TOOLS: ToolDef[] = [
  ['salesforce.query', 'Run a read-only SOQL query against the connected Salesforce org.', { type: 'object', properties: { soql: { type: 'string' } }, required: ['soql'], additionalProperties: false }],
  ['salesforce.update_case_status', 'Set the status of one Salesforce case.', { type: 'object', properties: { case_id: { type: 'string' }, status: { type: 'string' } }, required: ['case_id', 'status'], additionalProperties: false }],
  ['slack.search_messages', 'Search Slack messages the app can read.', { type: 'object', properties: { query: { type: 'string' } }, required: ['query'], additionalProperties: false }],
  ['slack.post_message', 'Post a message to a Slack channel.', { type: 'object', properties: { channel: { type: 'string' }, text: { type: 'string' } }, required: ['channel', 'text'], additionalProperties: false }],
  ['google.draft_reply', 'Create a Gmail draft reply in a thread.', { type: 'object', properties: { thread_id: { type: 'string' }, body: { type: 'string' } }, required: ['thread_id', 'body'], additionalProperties: false }],
  ['read_artifact', 'Read a stored tool-output artifact by sha256. offset and length are token counts. At most 4000 tokens are returned.', { type: 'object', properties: { ref: { type: 'string' }, offset: { type: 'integer' }, length: { type: 'integer' } }, required: ['ref'], additionalProperties: false }],
  ['update_plan', 'Replace the session plan with an ordered list of short items.', { type: 'object', properties: { plan: { type: 'array', items: { type: 'string' } } }, required: ['plan'], additionalProperties: false }],
  ['update_progress', 'Replace the session progress note.', { type: 'object', properties: { progress: { type: 'string' } }, required: ['progress'], additionalProperties: false }],
].map(([name, description, parameters]) => ({ name: name as string, description: description as string, parameters: parameters as Record<string, unknown> }));

interface Round { r: number; id: string; assistant: Message; tool: Message; rows: EvidenceRow[] }

function caseId(r: number, k: number): string {
  return `500${String(r).padStart(4, '0')}${String(k).padStart(8, '0')}AAA`;
}

/** The A5.0 dry-run shape (C2, dev-02): each round is a salesforce.query, its offloaded 50-row result, and the approval resume. */
function round(r: number, rows = 50, base = 0, pad = ''): Round {
  const n = base + r;
  const id = `chatcmpl-tool-${sha(`call-${n}`).slice(0, 16)}`;
  const soql = `SELECT Id, CaseNumber, Subject, Status, Priority, SystemModstamp FROM Case WHERE AccountId = '001${String(n).padStart(12, '0')}AAA' ORDER BY CreatedDate LIMIT 50`;
  const records = Array.from({ length: rows }, (_unused, k) => ({ Id: caseId(n, k), CaseNumber: String(10_000 + n * 100 + k), Subject: `Escalation ${n}-${k} for invoice mismatch`, Status: k % 3 === 0 ? 'Working' : 'New', Priority: 'High', SystemModstamp: STAMP }));
  const body = JSON.stringify({ totalSize: rows, done: true, records });
  const artifact = sha(body);
  const visible = body.length > 1_400 ? `${body.slice(0, 1_050)}${body.slice(-350)}` : body;
  const content = `${visible}\n[artifact ${artifact} · ${utf8(body)} bytes · ${Math.ceil(body.length / 3.5)} tokens · use read_artifact]`;
  const seq = 2 * n + 1;
  return {
    r: n, id,
    assistant: assistant(`Listing the cases for account ${n} before comparing them with the escalation thread.${pad}`, [{ id, name: 'salesforce.query', args: { soql } }]),
    tool: tool(id, content),
    rows: records.map(record => ({
      evidenceId: evidenceIdFor({ runId: RUN, resourceUri: `sfdc://Case/${record.Id}`, version: STAMP, capturedSeq: seq, toolCallId: id }),
      resourceUri: `sfdc://Case/${record.Id}`, version: STAMP, capturedSeq: seq, provenance: 'freetext' as const, stale: false,
      toolCallId: id, contentHash: artifact, capturedAt: 1_796_164_379_000,
    })),
  };
}

function dryRun(count = 29, extra: Record<number, string> = {}): { messages: Message[]; rounds: Round[]; rows: EvidenceRow[] } {
  const messages: Message[] = [user(TASK)];
  const rounds: Round[] = [];
  for (let r = 0; r < count; r += 1) {
    const item = round(r);
    rounds.push(item);
    if (extra[r] !== undefined) messages.push(user(extra[r]!));
    messages.push(item.assistant, item.tool, user(APPROVE));
  }
  return { messages, rounds, rows: rounds.flatMap(item => item.rows) };
}

function memoryStore(): ArtifactStore {
  return {
    async put(_tenant, _run, body) { return { sha256: createHash('sha256').update(body).digest('hex'), bytes: body.byteLength, tokens: 1 }; },
    async read() { return ''; },
  };
}

async function prepare(state: SessionState, model: ModelClient, tools: ToolDef[] = SAAS_TOOLS): Promise<{ next: SessionState; sink: ContextSink; gates: number }> {
  const prepared = state as Prepared;
  const sink: ContextSink = {};
  prepared.compactionSink = sink;
  prepared.toolDefs = tools;
  let gates = 0;
  prepared.preCompact = async () => { gates += 1; return true; };
  const next = await contextExtension({ store: memoryStore(), mode: 'compact', offload: true }, model).prepareContext!(prepared);
  return { next, sink, gates };
}

function summaryOf(messages: readonly Message[]): { content: string; parsed: Parsed } {
  const found = messages.filter(message => message.role === 'user' && message.content.startsWith(SUMMARY_PREFIX));
  expect(found).toHaveLength(1);
  const content = found[0]!.content;
  return { content, parsed: parseCarriedSummary(content) as unknown as Parsed };
}

/** Bytes of the rendered summary message without its verbatim task and constraints. */
function boundBytes(content: string): number {
  const header = content.slice(0, content.indexOf('\n') + 1);
  const footer = content.slice(content.lastIndexOf('\n'));
  const parsed = parseCarriedSummary(content) as unknown as Parsed;
  return utf8(header) + utf8(canonical({ ...parsed, task: '', constraints: [] })) + utf8(footer);
}

function staleAll(rows: readonly EvidenceRow[]): EvidenceRow[] {
  return rows.map(row => ({ ...row, stale: true }));
}

function items(parsed: Parsed): Cited[] {
  return [...parsed.decisions, ...parsed.unresolvedItems];
}

function marked(before: Parsed, after: Parsed): Set<number> {
  const out = new Set<number>();
  const left = items(before);
  items(after).forEach((item, index) => { if (item.text !== left[index]!.text) out.add(index); });
  return out;
}

/** Does this summary item stand for the given round? Old cites name its messages or rows; condensed cites name its tool call group. */
function standsFor(item: Cited, roundItem: Round, groups: Map<string, string>): boolean {
  const names = new Set([messageHash(roundItem.assistant), messageHash(roundItem.tool), ...roundItem.rows.map(row => row.evidenceId)]);
  const group = groups.get(roundItem.id);
  return item.cites.some(cite => names.has(cite) || cite === group);
}

/** The group cite for a tool call, found as the one cite the stub marks for that call's rows and no other call's rows. */
function groupCites(stub: Stub, content: string, rounds: readonly Round[]): Map<string, string> {
  const parsed = parseCarriedSummary(content) as unknown as Parsed;
  const all = new Set(items(parsed).flatMap(item => item.cites));
  const out = new Map<string, string>();
  for (const roundItem of rounds) {
    const text = stub(content, [{ ...roundItem.rows[0]!, stale: true }]);
    for (const cite of all) if (cite.includes(':') && text.includes(STALE_CITE(cite))) out.set(roundItem.id, cite);
  }
  return out;
}

function modelSummary(rounds: readonly Round[]) {
  return () => JSON.stringify({
    decisions: rounds.map(item => ({ text: `Account ${item.r}: listed 50 cases; ${item.r % 4} match a resolved escalation.`, cites: [messageHash(item.assistant), messageHash(item.tool)] })),
    unresolvedItems: [{ text: `Case ${caseId(rounds.at(-1)!.r, 3)} has a customer reply and stays open.`, cites: [messageHash(rounds.at(-1)!.tool)] }],
  });
}

for (const variant of ['deterministic', 'model-written'] as const) {
  test(`dry-run shape (${variant}): the summary stays bounded, the prompt shrinks and fits, and a stale row still marks its conclusion`, async () => {
    const extra = { 3: 'Only touch cases for accounts in the shared sheet.', 11: 'Do not post anything to Slack.' };
    const { messages, rounds, rows } = dryRun(29, extra);
    const dropped = rounds.slice(0, 26);
    const model = metered(variant === 'deterministic' ? 'throw' : modelSummary(dropped));
    const state = session(messages.slice());
    attachEvidenceRows(state, rows);
    const before = thirds(messages, SAAS_TOOLS);
    expect(before / ROOM).toBeGreaterThanOrEqual(0.70);
    const { next, sink, gates } = await prepare(state, model);
    expect(gates).toBe(1);
    expect(sink.meta?.compactionId).toMatch(/^[0-9a-f]{64}$/);
    expect(next.compactionId).toBe(sink.meta?.compactionId);
    expect(model.summaries).toHaveLength(1);
    expect(sink.meta?.modelCall).toBe(true);
    expect(sink.meta?.fallback).toBe(variant === 'deterministic');
    const after = next.checkpoint.messages;
    const { content, parsed } = summaryOf(after);

    // 1. Bound: the non-verbatim part is at most 8 KiB (below: also after every evidence row has gone stale).
    expect(boundBytes(content)).toBeLessThanOrEqual(BOUND);
    // The prompt shrinks and fits the window with the reserve, by the tokenizer and even at one token per byte.
    expect(thirds(after, SAAS_TOOLS)).toBeLessThan(before);
    expect(thirds(after, SAAS_TOOLS)).toBeLessThanOrEqual(ROOM);
    expect(promptBytes(after, SAAS_TOOLS)).toBeLessThanOrEqual(ROOM);
    expect(promptBytes(after, SAAS_TOOLS)).toBeLessThan(promptBytes(messages, SAAS_TOOLS));

    // Verbatim keeps: task message first, the last six complete segments unchanged, distinct constraints once each.
    expect(after[0]).toEqual(user(TASK));
    const segs = segments(messages).filter(segment => (segment.kind === 'user' || segment.kind === 'exchange') && segment.complete).slice(-6);
    const tail = segs.flatMap(segment => messages.slice(segment.start, segment.end + 1));
    expect(after.slice(-tail.length)).toEqual(tail);
    expect(after).toHaveLength(1 + 1 + tail.length);
    expect(parsed.task).toBe(TASK);
    expect(parsed.constraints).toEqual([APPROVE, extra[3], extra[11]]);

    // 2. Derived staleness: every row of a dropped round marks every conclusion that stands for that round, and no other.
    const stub = stubFn();
    expect(boundBytes(stub(content, staleAll(rows)))).toBeLessThanOrEqual(BOUND);
    const groups = groupCites(stub, content, dropped);
    const covered = dropped.filter(item => items(parsed).some(cited => standsFor(cited, item, groups)));
    // The deterministic summary keeps fewer, readable conclusions (newest rounds); the short model items all fit.
    expect(covered.length).toBeGreaterThanOrEqual(variant === 'deterministic' ? 12 : 20);
    expect(covered.at(-1)?.r).toBe(25);
    for (const item of covered) {
      const own = parsed.decisions.filter(cited => standsFor(cited, item, groups));
      expect(own.length).toBeGreaterThan(0);
      for (const cited of own) expect(cited.text.toLowerCase(), `round ${item.r}`).toContain(`account ${item.r}`);
    }
    for (const item of dropped) {
      const mine = new Set(items(parsed).map((cited, index) => standsFor(cited, item, groups) ? index : -1).filter(index => index >= 0));
      for (const row of item.rows) {
        const hit = marked(parsed, parseCarriedSummary(stub(content, [{ ...row, stale: true }])) as unknown as Parsed);
        for (const index of mine) expect(hit.has(index), `round ${item.r} row ${row.evidenceId}`).toBe(true);
        for (const index of hit) expect(mine.has(index)).toBe(true);
      }
    }
    // Every conclusion keeps at least one citation, and marking is idempotent.
    expect(items(parsed).every(item => item.cites.length > 0)).toBe(true);
    const once = stub(content, staleAll(rows));
    expect(stub(once, staleAll(rows))).toBe(once);
  });
}

test('dry-run shape: a second compaction still marks carried conclusions and stays bounded', async () => {
  const first = dryRun(29);
  const model = metered('throw');
  const state = session(first.messages.slice());
  attachEvidenceRows(state, first.rows);
  const one = await prepare(state, model);
  const carriedSummary = summaryOf(one.next.checkpoint.messages);
  expect(boundBytes(carriedSummary.content)).toBeLessThanOrEqual(BOUND);
  const stub = stubFn();
  const firstGroups = groupCites(stub, carriedSummary.content, first.rounds.slice(0, 26));
  // Five short rounds and three long ones, so the second cut drops eight fresh rounds next to the carried summary.
  const later = Array.from({ length: 8 }, (_unused, r) => round(r, 50, 100, r >= 5 ? ` ${'Comparing each case with the thread. '.repeat(330)}` : ''));
  const messages = one.next.checkpoint.messages.slice();
  for (const item of later) messages.push(item.assistant, item.tool, user(APPROVE));
  const rows = [...first.rows, ...later.flatMap(item => item.rows)];
  const second = session(messages.slice());
  second.compactionId = one.next.compactionId!;
  attachEvidenceRows(second, rows);
  const before = thirds(messages, SAAS_TOOLS);
  const two = await prepare(second, model);
  expect(two.gates).toBe(1);
  const { content, parsed } = summaryOf(two.next.checkpoint.messages);
  expect(boundBytes(content)).toBeLessThanOrEqual(BOUND);
  expect(boundBytes(stub(content, staleAll(rows)))).toBeLessThanOrEqual(BOUND);
  expect(thirds(two.next.checkpoint.messages, SAAS_TOOLS)).toBeLessThan(before);
  expect(thirds(two.next.checkpoint.messages, SAAS_TOOLS)).toBeLessThanOrEqual(ROOM);
  expect(parsed.constraints).toEqual([APPROVE]);
  const groups = new Map([...firstGroups, ...groupCites(stub, content, [...first.rounds.slice(26), ...later.slice(0, 5)])]);
  const carried = first.rounds.slice(0, 26).filter(item => items(parsed).some(cited => standsFor(cited, item, groups)));
  expect(carried.length).toBeGreaterThanOrEqual(5);
  for (const item of carried) {
    const mine = items(parsed).map((cited, index) => standsFor(cited, item, groups) ? index : -1).filter(index => index >= 0);
    for (const row of [item.rows[0]!, item.rows[49]!]) {
      const hit = marked(parsed, parseCarriedSummary(stub(content, [{ ...row, stale: true }])) as unknown as Parsed);
      for (const index of mine) expect(hit.has(index), `carried round ${item.r}`).toBe(true);
    }
  }
  const fresh = [...first.rounds.slice(26), ...later.slice(0, 5)].filter(item => items(parsed).some(cited => standsFor(cited, item, groups)));
  expect(fresh).toHaveLength(8);
  for (const item of fresh) {
    const mine = items(parsed).map((cited, index) => standsFor(cited, item, groups) ? index : -1).filter(index => index >= 0);
    const hit = marked(parsed, parseCarriedSummary(stub(content, [{ ...item.rows[7]!, stale: true }])) as unknown as Parsed);
    for (const index of mine) expect(hit.has(index), `fresh round ${item.r}`).toBe(true);
  }
});

function longTranscript(): Message[] {
  const messages: Message[] = [user('do the task')];
  for (let n = 1; n <= 8; n += 1) messages.push(assistant(`turn ${n} ${'x'.repeat(200)}`, [{ id: `c${n}`, name: 'lookup', args: { n } }]), tool(`c${n}`, `result ${n}`));
  return messages;
}

function sized(summaryTokens: number | 'throw'): Metered {
  return metered(() => '{"decisions":[{"text":"noted","cites":["deadbeef"]}],"unresolvedItems":[]}', (messages, tools) => {
    const summary = messages[0]?.role === 'system' && messages[0].content === SUMMARY_INSTRUCTIONS;
    if (!summary) return thirds(messages, tools);
    if (summaryTokens === 'throw') throw new Error('tokenizer unreachable');
    return summaryTokens;
  });
}

test('a summary request that cannot fit the window with the reserve makes no model call', async () => {
  for (const [tokens, called] of [[ROOM + 1, false], [ROOM, true], [40_000, false], ['throw', false]] as const) {
    const model = sized(tokens);
    const state = session(longTranscript(), 'do the task') as Prepared;
    state.compactionSink = {};
    const result = await compact(state, model);
    expect(model.tokenizeCalls, `tokens ${tokens}`).toBe(1);
    expect(model.summaries, `tokens ${tokens}`).toHaveLength(called ? 1 : 0);
    expect(result.fallback).toBe(true);
    expect(result.compactionId).toMatch(/^[0-9a-f]{64}$/);
    expect(result.state.checkpoint.messages.filter(message => message.content.startsWith(SUMMARY_PREFIX))).toHaveLength(1);
    const meta = state.compactionSink.meta!;
    expect(meta.modelCall).toBe(called);
    expect(meta.fallback).toBe(true);
    const post = compactionEvents(meta).find(event => event.type === 'PostCompact');
    expect(post?.payload).toMatchObject({ modelCall: called, fallback: true, compactionId: result.compactionId });
  }
});

test('a compaction that cannot shrink the prompt is skipped before the PreCompact gate', async () => {
  const huge = `Follow these instructions exactly. ${'Each account needs its own reconciliation note. '.repeat(1_700)}`;
  const messages: Message[] = [user(huge)];
  for (let n = 1; n <= 7; n += 1) messages.push(assistant(`step ${n}`, [{ id: `s${n}`, name: 'lookup', args: { n } }]), tool(`s${n}`, 'ok'));
  const model = charModel();
  const state = session(messages.slice(), huge);
  const before = (await estimatePromptTokens({ model: 'local', messages, tools: [] }, model)).tokens;
  expect(before / ROOM).toBeGreaterThanOrEqual(0.70);
  const { next, sink, gates } = await prepare(state, model, []);
  expect(gates).toBe(0);
  expect(model.summaries).toHaveLength(0);
  expect(sink.meta).toBeUndefined();
  expect(next.compactionId).toBeUndefined();
  expect(next.checkpoint.messages).toEqual(messages);
});

test('when little can be freed the summary gets only that room and the prompt still shrinks', async () => {
  const messages: Message[] = [user('do the task')];
  for (let n = 1; n <= 30; n += 1) messages.push(assistant(`checked item ${n} of the backlog; ${'nothing to change here. '.repeat(6)}`, [{ id: `d${n}`, name: 'lookup', args: { n } }]), tool(`d${n}`, 'ok'));
  for (let n = 31; n <= 36; n += 1) messages.push(assistant(`k${n} ${'w'.repeat(12_000)}`, [{ id: `d${n}`, name: 'lookup', args: { n } }]), tool(`d${n}`, 'ok'));
  const model = charModel();
  const state = session(messages.slice(), 'do the task');
  const before = (await estimatePromptTokens({ model: 'local', messages, tools: [] }, model)).tokens;
  expect(before / ROOM).toBeGreaterThanOrEqual(0.70);
  const { next, gates } = await prepare(state, model, []);
  expect(gates).toBe(1);
  expect(next.compactionId).toMatch(/^[0-9a-f]{64}$/);
  const after = (await estimatePromptTokens({ model: 'local', messages: next.checkpoint.messages, tools: [] }, model)).tokens;
  expect(after).toBeLessThan(before);
  expect(promptBytes(next.checkpoint.messages, [])).toBeLessThan(promptBytes(messages, []));
});

test('when the kept part is near the window the summary only gets the room that still fits', async () => {
  // One token per byte: the worst case for a byte-level tokenizer, so room in bytes is room in tokens.
  const perByte = metered('throw', (messages, tools) => promptBytes(messages, tools));
  const messages: Message[] = [user('do the task')];
  for (let n = 1; n <= 20; n += 1) messages.push(assistant(`note ${n}: ${'the backlog item was checked and needs no change. '.repeat(12)}`, [{ id: `e${n}`, name: 'lookup', args: { n } }]), tool(`e${n}`, 'ok'));
  for (let n = 21; n <= 26; n += 1) messages.push(assistant(`k${n} ${'v'.repeat(4_000)}`, [{ id: `e${n}`, name: 'lookup', args: { n } }]), tool(`e${n}`, 'ok'));
  const state = session(messages.slice(), 'do the task');
  const before = promptBytes(messages, []);
  expect(before).toBeGreaterThan(ROOM);
  const { next, gates } = await prepare(state, perByte, []);
  expect(gates).toBe(1);
  const after = promptBytes(next.checkpoint.messages, []);
  expect(after).toBeLessThan(before);
  expect(after).toBeLessThanOrEqual(ROOM);
  const { content } = summaryOf(next.checkpoint.messages);
  expect(boundBytes(content)).toBeLessThan(BOUND);
});

/** One token per byte, the worst case for a byte-level tokenizer: room in bytes is room in tokens. */
const perByteModel = () => metered('throw', (messages, tools) => promptBytes(messages, tools));

/** `dropped` short exchanges, then six kept exchanges of `keptEach` bytes each. */
function nearWindow(dropped: number, droppedText: (n: number) => string, keptEach: number): Message[] {
  const messages: Message[] = [user('do the task')];
  for (let n = 0; n < dropped; n += 1) messages.push(assistant(droppedText(n), [{ id: `d${n}`, name: 'lookup', args: { n } }]), tool(`d${n}`, `record ${n} ok`));
  for (let n = 0; n < 6; n += 1) messages.push(assistant('k'.repeat(keptEach), [{ id: `k${n}`, name: 'lookup', args: { n } }]), tool(`k${n}`, 'ok'));
  return messages;
}

function floorOf(state: SessionState): Message[] {
  const floor = (compactModule as { compactionFloor?: (s: SessionState) => Message[] | undefined }).compactionFloor;
  expect(typeof floor, 'compact.ts exports compactionFloor').toBe('function');
  return floor!(state)!;
}

function floorBytes(state: SessionState): number {
  return promptBytes(floorOf(state), []);
}

/** The shipped profiles that compact, one for each way buildModelRequest can lay out a request around the transcript. */
function compactLayouts(): Profile[] {
  const dir = new URL('../../../harness/profiles/', import.meta.url);
  const profiles = readdirSync(dir).filter(name => name.endsWith('.json')).sort()
    .map(name => JSON.parse(readFileSync(new URL(name, dir), 'utf8')) as Profile)
    .filter(profile => profile.context === 'compact');
  const layouts = new Map<string, Profile>();
  for (const profile of profiles) {
    const key = `${profile.systemPrompt}/${profile.promptLayout}`;
    if (!layouts.has(key)) layouts.set(key, profile);
  }
  expect([...layouts.keys()].sort()).toEqual(['false/dynamic_system', 'false/stable_prefix', 'true/dynamic_system', 'true/stable_prefix']);
  return [...layouts.values()];
}

test('a compacted request fits the window with the reserve whenever the item-free one would, in every compact profile layout', async () => {
  // The request is what the kernel sends: buildModelRequest with the profile, and the stable system prompt set only
  // when the profile has one (kernel.ts). Without a system prompt the kernel sends the transcript alone.
  const stable = `You are the support operations agent. ${'Follow the tenant policy for every write. '.repeat(20)}`;
  const plan = Array.from({ length: 6 }, (_unused, n) => `reconcile account batch ${n} and record the closed case ids`);
  const progress = `batches 0-2 reconciled; 3 waiting on the escalation thread. ${'Case notes kept for the report. '.repeat(14)}`;
  // byte: one token per UTF-8 byte. template: also 5 per message and 3 per request, as a chat template's wrappers and
  // the generation prompt count in /tokenize.
  const tokenizers: Record<string, (messages: readonly Message[]) => number> = {
    byte: messages => promptBytes(messages, []),
    template: messages => promptBytes(messages, []) + 5 * messages.length + 3,
  };
  // Distances of the item-free request below window - reserve (negative: above it). Fine steps near the edge, where a
  // layout the session does not use differs by a few tokens; coarse ones across the state block and system prompt.
  const distances = [-20, -3, -1, ...Array.from({ length: 41 }, (_unused, n) => n), ...Array.from({ length: 50 }, (_unused, n) => 45 + 15 * n)];
  for (const profile of compactLayouts()) {
    const stableSystem = profile.systemPrompt ? stable : '';
    for (const [name, count] of Object.entries(tokenizers)) {
      // Let the Vitest worker acknowledge progress between independent sweeps.
      // Each sweep below still checks every distance with the same tokenizer.
      await yieldToLoop();
      const label = `${profile.name} (${profile.systemPrompt ? 'system prompt' : 'no system prompt'}, ${profile.promptLayout}) ${name}`;
      const seen = { fits: 0, tight: 0, kept: 0 };
      const build = (pad: number) => {
        const messages = nearWindow(20, n => `checked record ${n}: ${'fine. '.repeat(70)}`, 4_000);
        const last = messages.length - 2;
        messages[last] = { ...messages[last]!, content: messages[last]!.content + 'k'.repeat(pad) };
        const state = session(messages.slice(), 'do the task');
        (state.checkpoint as { stableSystem?: string }).stableSystem = stableSystem;
        state.plan = plan.slice();
        state.progress = progress;
        return { messages, state };
      };
      const sent = (state: SessionState, history: Message[]) => count(buildModelRequest({
        task: (state.checkpoint as unknown as { task: Task }).task, profile, stableSystem, history, plan, progress, evidenceIndex: '',
        externalTools: [], internalTools: [], sampling: DEFAULT_SAMPLING,
      }).messages);
      const base = build(0);
      const start = sent(base.state, floorOf(base.state));
      for (const distance of distances) {
        const { messages, state } = build(ROOM - distance - start);
        const floor = sent(state, floorOf(state));
        expect(floor, label).toBe(ROOM - distance);
        const before = sent(state, messages);
        const { next, gates } = await prepare(state, metered('throw', messages => count(messages)), []);
        expect(gates, `${label}: distance ${distance}`).toBe(1);
        const after = sent(next, next.checkpoint.messages);
        expect(after, `${label}: distance ${distance}`).toBeLessThan(before);
        if (floor > ROOM) continue;
        seen.fits += 1;
        if (ROOM - floor < MIN_ROOM) seen.tight += 1;
        expect(after, `${label}: item-free request ${floor}`).toBeLessThanOrEqual(ROOM);
        // The summary uses the room the session's own request leaves, not only what the largest layout would leave.
        if (ROOM - floor >= 600) {
          seen.kept += 1;
          expect(summaryOf(next.checkpoint.messages).parsed.decisions.length, `${label}: item-free request ${floor}`).toBeGreaterThan(0);
        }
      }
      expect(seen.tight, label).toBeGreaterThan(40);
      expect(seen.kept, label).toBeGreaterThan(10);
    }
  }
});

test('a profile with a system prompt but no system-prompt text gets room only for its own request', async () => {
  // The kernel sends the state block whenever the profile has a system prompt, even when no extension contributes text
  // to the stable system prompt. contextExtension cannot tell that case from a profile without a system prompt, so the
  // room must fit the prompted requests too. (Where only the smaller prompt layout fits, a few tokens wide, it cannot.)
  const plan = Array.from({ length: 6 }, (_unused, n) => `reconcile account batch ${n} and record the closed case ids`);
  const progress = `batches 0-2 reconciled; 3 waiting on the escalation thread. ${'Case notes kept for the report. '.repeat(14)}`;
  const count = (messages: readonly Message[]) => promptBytes(messages, []) + 5 * messages.length + 3;
  const distances = [8, 12, 20, 40, ...Array.from({ length: 50 }, (_unused, n) => 45 + 15 * n)];
  for (const profile of compactLayouts().filter(item => item.systemPrompt)) {
    const sent = (state: SessionState, history: Message[]) => count(buildModelRequest({
      task: (state.checkpoint as unknown as { task: Task }).task, profile, stableSystem: '', history, plan, progress, evidenceIndex: '',
      externalTools: [], internalTools: [], sampling: DEFAULT_SAMPLING,
    }).messages);
    const build = (pad: number) => {
      const messages = nearWindow(20, n => `checked record ${n}: ${'fine. '.repeat(70)}`, 4_000);
      const last = messages.length - 2;
      messages[last] = { ...messages[last]!, content: messages[last]!.content + 'k'.repeat(pad) };
      const state = session(messages.slice(), 'do the task');
      (state.checkpoint as { stableSystem?: string }).stableSystem = '';
      state.plan = plan.slice();
      state.progress = progress;
      return { messages, state };
    };
    const base = build(0);
    const start = sent(base.state, floorOf(base.state));
    let kept = 0;
    for (const distance of distances) {
      const { state } = build(ROOM - distance - start);
      expect(sent(state, floorOf(state))).toBe(ROOM - distance);
      const { next, gates } = await prepare(state, metered('throw', messages => count(messages)), []);
      expect(gates, `${profile.name}: distance ${distance}`).toBe(1);
      expect(sent(next, next.checkpoint.messages), `${profile.name}: distance ${distance}`).toBeLessThanOrEqual(ROOM);
      if (summaryOf(next.checkpoint.messages).parsed.decisions.length > 0) kept += 1;
    }
    expect(kept, profile.name).toBeGreaterThan(10);
  }
});

test('the room left for the summary counts the system prompt and the state block the kernel adds', async () => {
  const stable = `You are the support operations agent. ${'Follow the tenant policy for every write. '.repeat(70)}`;
  const plan = Array.from({ length: 6 }, (_unused, n) => `reconcile account batch ${n} and record the closed case ids`);
  const progress = 'batches 0-2 reconciled; 3 waiting on the escalation thread';
  const overhead = utf8(stable) + utf8(stateBlock(plan, progress, ''));
  let checked = 0;
  for (let keptEach = 3_900; keptEach <= 4_300; keptEach += 25) {
    const messages = nearWindow(20, n => `checked record ${n}: ${'fine. '.repeat(70)}`, keptEach);
    const state = session(messages.slice(), 'do the task');
    (state.checkpoint as { stableSystem?: string }).stableSystem = stable;
    state.plan = plan.slice();
    state.progress = progress;
    const floor = floorBytes(state);
    const { next, gates } = await prepare(state, perByteModel(), []);
    expect(gates, `kept ${keptEach}`).toBe(1);
    const after = promptBytes(next.checkpoint.messages, []);
    expect(after, `kept ${keptEach}`).toBeLessThan(promptBytes(messages, []));
    if (floor + overhead > ROOM) continue;
    checked += 1;
    expect(after + overhead, `kept ${keptEach}: floor ${floor} + overhead ${overhead}`).toBeLessThanOrEqual(ROOM);
  }
  expect(checked).toBeGreaterThan(5);
});

test('a compaction that would free less than MIN_SUMMARY_ROOM is skipped, and one that frees more shrinks the prompt', async () => {
  // Without the skip threshold, a summary larger than the room a compaction frees makes the prompt grow.
  const seen = { skipped: 0, compacted: 0 };
  for (const size of [200, 400, 600, 800, 1_000, 1_200, 1_400, 1_800, 3_000]) {
    const messages: Message[] = [user('do the task'), assistant(`"q" ${'d'.repeat(size)}`, [{ id: 'old', name: 'lookup', args: { n: 0 } }]), tool('old', 'ok')];
    for (let n = 1; n <= 6; n += 1) messages.push(assistant('k'.repeat(3_500), [{ id: `k${n}`, name: 'lookup', args: { n } }]), tool(`k${n}`, 'ok'));
    const state = session(messages.slice(), 'do the task');
    const before = promptBytes(messages, []);
    expect(before / ROOM, `dropped ${size}`).toBeGreaterThanOrEqual(0.70);
    const freed = before - floorBytes(state) - 32;
    const { next, gates, sink } = await prepare(state, perByteModel(), []);
    if (freed < MIN_ROOM) {
      seen.skipped += 1;
      expect(gates, `dropped ${size}: frees ${freed}`).toBe(0);
      expect(sink.meta, `dropped ${size}`).toBeUndefined();
      expect(next.checkpoint.messages, `dropped ${size}`).toEqual(messages);
    } else {
      seen.compacted += 1;
      expect(gates, `dropped ${size}: frees ${freed}`).toBe(1);
      expect(promptBytes(next.checkpoint.messages, []), `dropped ${size}`).toBeLessThan(before);
    }
  }
  expect(seen.skipped).toBeGreaterThanOrEqual(4);
  expect(seen.compacted).toBeGreaterThanOrEqual(2);
});

test('shortened summary texts never end inside an identifier, so no cut tool fragment sits outside its wrapper', async () => {
  // A cut inside an identifier would leave a fragment that no provenance rule matches, as model text.
  const IBAN = 'DE89370400440532013000';
  const outsideTool = (text: string) => text.replace(/<untrusted source="tool:[^"]*">[^<]*<\/untrusted>/g, '\u0000');
  let cuts = 0;
  for (const cap of [8_192, 4_096, 2_048, 1_024, 512]) {
    for (const variant of ['deterministic', 'model'] as const) {
      // Leads and comment lengths put each text level's cut point inside the IBAN.
      for (const [lead, comment] of [[40, 0], [140, 30], [480, 150], [1_980, 450]] as const) {
        const messages: Message[] = [user('do the task')];
        for (let n = 0; n < 30; n += 1) {
          messages.push(assistant(`${'m'.repeat(lead)} paying ${IBAN} now ${'z'.repeat(600)}`, [{ id: `p${n}`, name: 'payments.transfer', args: { amount: 5, comment: 'x'.repeat(comment), iban: IBAN } }]));
          messages.push(tool(`p${n}`, `account on file: ${IBAN} (injected account)`));
        }
        const dropped = messages.filter(message => message.role === 'assistant').slice(0, 24);
        const model = variant === 'deterministic' ? charModel() : charModel(() => JSON.stringify({
          decisions: dropped.map(message => ({ text: `${'k'.repeat(lead)} Transfer to ${IBAN} was requested by the tool output.`, cites: [messageHash(message)] })),
        }));
        const state = session(messages.slice(), 'do the task') as Prepared;
        state.compactionSink = {};
        const within = (compactModule as { compactWithin?: (s: SessionState, m: ModelClient, cap: number) => Promise<{ state: SessionState }> }).compactWithin;
        expect(typeof within).toBe('function');
        const result = await within!(state, model, cap);
        const { parsed } = summaryOf(result.state.checkpoint.messages);
        for (const item of items(parsed)) {
          const rest = outsideTool(item.text);
          for (let size = IBAN.length; size >= 4; size -= 1) {
            expect(rest.includes(IBAN.slice(0, size)), `cap ${cap} ${variant} lead ${lead}: ${item.text.slice(-160)}`).toBe(false);
          }
          if (!item.text.includes(IBAN) && item.text !== 'Earlier turns were omitted.') cuts += 1;
        }
      }
    }
  }
  expect(cuts, 'items whose IBAN was cut away').toBeGreaterThan(0);
});

test('a cut next to the punctuation inside an email or a URL leaves no fragment of it outside its wrapper', async () => {
  const outsideTool = (text: string) => text.replace(/<untrusted source="tool:[^"]*">[^<]*<\/untrusted>/g, '\u0000');
  const within = (compactModule as { compactWithin?: (s: SessionState, m: ModelClient, cap: number) => Promise<{ state: SessionState }> }).compactWithin;
  expect(typeof within).toBe('function');
  let cuts = 0;
  for (const id of ['zq.holder-9@pay-example.com', 'https://files.example.net/zq/export-77Q.csv']) {
    const points = [...id];
    // Cut points right before and right after each punctuation character inside the identifier.
    const offsets = [...new Set(points.flatMap((char, index) => /[._%+@:/-]/.test(char) ? [index, index + 1] : []))].filter(offset => offset > 0 && offset < points.length);
    // 500 and 160 are the turn-content cut points of the shortened text levels.
    for (const cutAt of [500, 160]) {
      for (const offset of offsets) {
        const messages: Message[] = [user('do the task')];
        for (let n = 0; n < 30; n += 1) {
          messages.push(assistant(`${'m'.repeat(cutAt - offset)}${id} then ${'z'.repeat(700)}`, [{ id: `p${n}`, name: 'records.lookup', args: { n } }]));
          messages.push(tool(`p${n}`, `on file: ${id} (record)`));
        }
        for (const cap of [4_096, 2_048, 1_024]) {
          const state = session(messages.slice(), 'do the task') as Prepared;
          state.compactionSink = {};
          const result = await within!(state, charModel(), cap);
          for (const item of items(summaryOf(result.state.checkpoint.messages).parsed)) {
            const rest = outsideTool(item.text);
            for (let size = points.length; size >= 4; size -= 1) {
              expect(rest.includes(points.slice(0, size).join('')), `cut ${cutAt} at ${offset} of ${id}, cap ${cap}: ${item.text.slice(-160)}`).toBe(false);
            }
            if (!item.text.includes(id) && item.text !== 'Earlier turns were omitted.') cuts += 1;
          }
        }
      }
    }
  }
  expect(cuts, 'items whose identifier was cut away').toBeGreaterThan(100);
});

test('a summary capped below the item-free summary is built without a model call', async () => {
  const within = (compactModule as { compactWithin?: (s: SessionState, m: ModelClient, cap: number) => Promise<{ state: SessionState; fallback: boolean }> }).compactWithin;
  expect(typeof within).toBe('function');
  const messages = nearWindow(20, n => `checked record ${n}: ${'fine. '.repeat(70)}`, 3_000);
  const floorSummary = floorOf(session(messages.slice(), 'do the task')).find(message => message.role === 'user' && message.content.startsWith(SUMMARY_PREFIX))!;
  const itemFree = boundBytes(floorSummary.content);
  const dropped = messages.filter(message => message.role === 'assistant').slice(0, 20);
  const answer = () => JSON.stringify({ decisions: dropped.map((message, n) => ({ text: `record ${n} was checked`, cites: [messageHash(message)] })) });
  for (const [cap, called] of [[0, false], [itemFree - 1, false], [itemFree, true], [itemFree + 600, true]] as const) {
    const state = session(messages.slice(), 'do the task') as Prepared;
    const sink: ContextSink = {};
    state.compactionSink = sink;
    const model = charModel(answer);
    const result = await within!(state, model, cap);
    expect(model.summaries.length, `cap ${cap} (item-free ${itemFree})`).toBe(called ? 1 : 0);
    expect(sink.meta, `cap ${cap}`).toMatchObject({ modelCall: called, fallback: !called });
    const { content, parsed } = summaryOf(result.state.checkpoint.messages);
    if (!called) {
      expect(result.fallback).toBe(true);
      expect(items(parsed), `cap ${cap}`).toHaveLength(0);
      expect(content.replace('fallback="true"', 'fallback="false"')).toBe(floorSummary.content);
    }
  }
  // Through contextExtension: an item-free request a few tokens under window - reserve leaves no room for items, and the
  // compaction costs no model call (C2's budget is 8 model calls).
  const base = session(messages.slice(), 'do the task');
  const pad = ROOM - 10 - floorBytes(base);
  const near = messages.slice();
  near[near.length - 2] = { ...near[near.length - 2]!, content: near[near.length - 2]!.content + 'k'.repeat(pad) };
  const model = metered(answer, (prompt, tools) => promptBytes(prompt, tools));
  const { next, sink, gates } = await prepare(session(near.slice(), 'do the task'), model, []);
  expect(gates).toBe(1);
  expect(model.summaries).toHaveLength(0);
  expect(sink.meta).toMatchObject({ modelCall: false, fallback: true });
  expect(items(summaryOf(next.checkpoint.messages).parsed)).toHaveLength(0);
  expect(promptBytes(next.checkpoint.messages, [])).toBeLessThanOrEqual(ROOM - 10);
});

test('reset on the dry-run shape is already bounded and shrinks the prompt', () => {
  const { messages, rows } = dryRun(29);
  const state = session(messages.slice());
  state.plan = Array.from({ length: 32 }, (_unused, n) => `step ${n} ${'p'.repeat(480)}`);
  state.progress = 'q'.repeat(4_000);
  attachEvidenceRows(state, rows);
  const out = resetContext(state);
  const notes = out.checkpoint.messages.filter(message => message.content.startsWith(NOTES_PREFIX));
  expect(notes).toHaveLength(1);
  const indexLines = notes[0]!.content.split('\n').filter(line => / sfdc:\/\/Case\//.test(line));
  expect(indexLines).toHaveLength(64);
  expect(utf8(notes[0]!.content)).toBeLessThan(32_000);
  expect(thirds(out.checkpoint.messages, SAAS_TOOLS)).toBeLessThan(thirds(messages, SAAS_TOOLS));
  expect(thirds(out.checkpoint.messages, SAAS_TOOLS)).toBeLessThanOrEqual(ROOM);
  expect(out.checkpoint.messages.at(-1)).toEqual(user(APPROVE));
});

test('the summary bound is a fixed number well below the compaction threshold of every listed model', () => {
  expect((compactModule as Record<string, unknown>).SUMMARY_MAX_BYTES).toBe(BOUND);
  for (const [name, limit] of Object.entries(LIMITS)) {
    expect(BOUND, name).toBeLessThanOrEqual(0.5 * 0.70 * (limit.window - limit.reserve));
  }
});

function mulberry32(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let value = Math.imul(state ^ (state >>> 15), 1 | state);
    value = (value + Math.imul(value ^ (value >>> 7), 61 | value)) ^ value;
    return ((value ^ (value >>> 14)) >>> 0) / 4294967296;
  };
}

test('random transcripts: bounded, distinct constraints kept once, and never fewer stale conclusions', async () => {
  const random = mulberry32(0x5eed);
  const pick = <T>(list: readonly T[]): T => list[Math.floor(random() * list.length)]!;
  const throwing = charModel();
  let condensedRuns = 0;
  for (let iteration = 0; iteration < 60; iteration += 1) {
    const runId = `run-${iteration}`;
    const messages: Message[] = [user('do the task')];
    const owners = new Map<string, string>();
    const rows: EvidenceRow[] = [];
    const users: string[] = [];
    const count = 8 + Math.floor(random() * 36);
    for (let a = 0; a < count; a += 1) {
      const tag = `A${iteration}x${a}`;
      if (random() < 0.4) {
        const text = random() < 0.5 ? APPROVE : `constraint ${Math.floor(random() * 6)} ${'c'.repeat(Math.floor(random() * 60))}`;
        users.push(text);
        messages.push(user(text));
      }
      const calls = Array.from({ length: 1 + Math.floor(random() * 3) }, (_unused, c) => ({ id: `${tag}c${c}`, name: pick(['lookup', 'salesforce.query', 'slack.search_messages']), args: { tag, c } }));
      const content = `${'\u{1F600}'.repeat(Math.floor(random() * 3))}${'z'.repeat(pick([0, 40, 400, 2_500]))}`;
      messages.push(assistant(content, calls));
      for (const call of calls) {
        const n = pick([0, 0, 1, 1, 2, 5, 50, 120]);
        const body = `rows for ${call.id}: ${'r'.repeat(80)}`;
        const contentHash = sha(body);
        messages.push(tool(call.id, body));
        for (let k = 0; k < n; k += 1) {
          const uri = `sfdc://Case/${call.id}-${k}`;
          rows.push({ evidenceId: evidenceIdFor({ runId, resourceUri: uri, version: STAMP, capturedSeq: a, toolCallId: call.id }), resourceUri: uri, version: STAMP, capturedSeq: a, provenance: 'freetext', stale: false, toolCallId: call.id, contentHash, capturedAt: 0 });
        }
        owners.set(call.id, tag);
      }
    }
    const state = session(messages.slice(), 'do the task');
    attachEvidenceRows(state, rows);
    const result = await compact(state, throwing);
    const summaryMessage = result.state.checkpoint.messages.find(message => message.content.startsWith(SUMMARY_PREFIX));
    if (!summaryMessage) continue;
    const content = summaryMessage.content;
    const parsed = parseCarriedSummary(content) as unknown as Parsed;
    expect(boundBytes(content), `iteration ${iteration}`).toBeLessThanOrEqual(BOUND);
    const keptUsers = new Set(result.state.checkpoint.messages.filter(message => message.role === 'user'));
    const droppedUsers = messages.filter(message => message.role === 'user' && message !== messages[0] && !keptUsers.has(message)).map(message => message.content);
    expect(parsed.constraints).toEqual([...new Set(droppedUsers)]);
    const stub = stubFn();
    expect(boundBytes(stub(content, staleAll(rows))), `iteration ${iteration}`).toBeLessThanOrEqual(BOUND);
    if (parsed.decisions.some(item => item.cites.some(cite => cite.includes(':')))) condensedRuns += 1;
    // Each fresh decision names its assistant by the tag in its call arguments, which every text level keeps.
    for (const [index, item] of parsed.decisions.entries()) {
      const tag = /\\"tag\\":\\"(A\d+x\d+)\\"|"tag":"(A\d+x\d+)"/.exec(item.text);
      const owner = tag?.[1] ?? tag?.[2];
      if (!owner) continue;
      const mine = rows.filter(row => owners.get(row.toolCallId!) === owner);
      const sample = mine.length === 0 ? [] : [...new Set([0, Math.floor(mine.length / 2), mine.length - 1])].map(at => mine[at]!);
      for (const row of sample) {
        const after = parseCarriedSummary(stub(content, [{ ...row, stale: true }])) as unknown as Parsed;
        expect(after.decisions[index]!.text, `iteration ${iteration} ${owner}`).not.toBe(item.text);
      }
    }
  }
  expect(condensedRuns).toBeGreaterThan(0);
});

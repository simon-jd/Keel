// Compaction keeps fewer verbatim segments when six cannot fit the model window, and compacts a session with no more
// than six segments whose request does not fit; everything else is unchanged.
// Every check computes fit with the oracle in compact-tail-cases.ts (its own layouts and tokenizer), not with tools.ts.
import { readFileSync } from 'node:fs';
import { expect, test } from 'vitest';
import type { Message } from '../../models/src/types.js';
import { canonical, hash } from '../../runtime/src/actions.js';
import { compactionEvents } from '../../runtime/src/contextPrep.js';
import * as compactModule from '../src/compact.js';
import { compactionPlan, messageHash, renderSummary, SUMMARY_PREFIX } from '../src/compact.js';
import * as evidenceModule from '../src/evidence.js';
import { evidenceIdFor, type EvidenceRow } from '../src/evidence.js';
import { parseCarriedSummary, segments } from '../src/exchanges.js';
import {
  APPROVE, BOUND, bandShape, complete, cPrimeShape, dryShape, exchange, floorAt, layouts, MARGIN, maxBandOver, MIN_ROOM, oracle,
  padLast, padTo, predictedFloor, randomShapes, recordingStore, roomZeroOver, ROOM, RESERVE, runHash, runPrepare, scriptedModel,
  sent, session, sha, SLACK, stableOf, summaryCharge, TOKENIZERS, UNCHANGED, UNFIT_MEDIA, unfitShape, user, utf8, WINDOW,
  yieldToLoop, type Klass, type Run, type Scripted, type Shape, type TokName, type Verdict,
} from './compact-tail-cases.js';

const GOLDEN = JSON.parse(readFileSync(new URL('./fixtures/tail-golden.json', import.meta.url), 'utf8')) as Record<string, string>;

type Cited = { text: string; cites: string[] };
type Parsed = { task: string; constraints: string[]; decisions: Cited[]; unresolvedItems: Cited[]; artifactRefs: string[]; evidenceIds: string[] };

const seen = (run: Run) => ({ messages: run.sink.offloadedMessages, plan: run.sink.plan, progress: run.sink.progress });
const tokens = (shape: Shape, messages: Message[]) => TOKENIZERS[shape.tok](messages, shape.tools ?? []);
/** Tokens of the request the shape's profile sends around `history` after the run (lifted plan and progress). */
const sentAfter = (shape: Shape, run: Run, history: Message[]) => tokens(shape, sent(shape, history, run.sink.plan ?? shape.plan ?? [], run.sink.progress ?? shape.progress ?? ''));

/** The kept complete segments of `output` are the newest ones of `input`, verbatim; returns their number. */
function keptOf(input: Message[], output: Message[]): number {
  const kept = complete(output);
  const all = complete(input);
  const newest = kept.length === 0 ? [] : all.slice(-kept.length);
  expect(kept.map(segment => output.slice(segment.start, segment.end + 1))).toEqual(newest.map(segment => input.slice(segment.start, segment.end + 1)));
  return kept.length;
}

/** System, task and unanswered-call segments stay verbatim, and no kept call is split from its result. */
function structureKept(input: Message[], output: Message[]): void {
  const pick = (messages: Message[], kinds: string[]) => segments(messages).filter(segment => kinds.includes(segment.kind) || (segment.kind === 'exchange' && !segment.complete)).map(segment => messages.slice(segment.start, segment.end + 1));
  expect(pick(output, ['system', 'task'])).toEqual(pick(input, ['system', 'task']));
  const openIn = segments(input).filter(segment => segment.kind === 'exchange' && !segment.complete).length;
  expect(segments(output).filter(segment => segment.kind === 'exchange' && !segment.complete)).toHaveLength(openIn);
}

function summaryOf(messages: readonly Message[]): { content: string; parsed: Parsed } {
  const found = messages.filter(message => message.role === 'user' && message.content.startsWith(SUMMARY_PREFIX));
  expect(found).toHaveLength(1);
  return { content: found[0]!.content, parsed: parseCarriedSummary(found[0]!.content) as unknown as Parsed };
}

/** Bytes of the rendered summary without its verbatim task and constraints (the part bounded by 8 KiB). */
function boundBytes(content: string): number {
  const header = content.slice(0, content.indexOf('\n') + 1);
  const footer = content.slice(content.lastIndexOf('\n'));
  const parsed = parseCarriedSummary(content) as unknown as Parsed;
  return utf8(header) + utf8(canonical({ ...parsed, task: '', constraints: [] })) + utf8(footer);
}

/** The compaction ran once and its id is the same at the gate, in the sink and on the next state. */
function oneCompaction(run: Run): string {
  expect(run.threw).toBeNull();
  expect(run.gates).toBe(1);
  const id = run.next.compactionId!;
  expect(id).toMatch(/^[0-9a-f]{64}$/);
  expect(run.gatePayloads[0]!.compactionId).toBe(id);
  expect(run.sink.meta?.compactionId).toBe(id);
  expect(compactionEvents(run.sink.meta!).find(event => event.type === 'PostCompact')?.payload).toMatchObject({ compactionId: id });
  return id;
}

/** Left of each layout around `history`, as the oracle computes it. */
const leftOf = (shape: Shape, history: Message[]) => layouts(shape, history).map(count => Math.floor(ROOM - count));

/** The committed request is within ROOM - SLACK in every layout a C session can send (C3: the transcript alone). */
function fitsStrict(shape: Shape, history: Message[]): void {
  const left = leftOf(shape, history);
  if (stableOf(shape) === '') expect(left[0]!, 'transcript alone').toBeGreaterThanOrEqual(SLACK);
  else expect(Math.min(...left), 'both prompted layouts').toBeGreaterThanOrEqual(SLACK);
}

/** Strict fit with slack (the transcript alone without a system prompt, both prompted layouts with one). */
const strictFit = (shape: Shape, left: number[]) => (stableOf(shape) === '' ? Math.max(...left) : Math.min(...left)) >= SLACK;

// ---------------------------------------------------------------------------------------------------------------------
// 1. The dry-run shape: two groups of four read_artifact pages inside the newest six segments.

const DRY: readonly [TokName, number][] = [['perByte', 3_900], ['template', 3_900], ['thirds', 10_500], ['thirds', 14_024], ['page4', 15_500]];

function pageRows(shape: Shape, round: number): EvidenceRow[] {
  return shape.messages.filter(message => message.role === 'tool' && message.toolCallId?.startsWith(`page-${round}-`)).map((message, k) => ({
    evidenceId: evidenceIdFor({ runId: 'run-tail', resourceUri: `artifact://export/page/${k}`, version: '1', capturedSeq: 5, toolCallId: message.toolCallId! }),
    resourceUri: `artifact://export/page/${k}`, version: '1', capturedSeq: 5, provenance: 'freetext' as const, stale: false,
    toolCallId: message.toolCallId!, contentHash: sha(message.content), capturedAt: 1_796_164_379_000,
  }));
}

for (const [tok, pageBytes] of DRY) for (const variant of ['deterministic', 'model-written'] as const) {
  test(`dry-run shape (${tok}, ${pageBytes}-byte pages, ${variant} summary): keeps the largest k that fits and the request fits`, async () => {
    const shape = dryShape('C3', tok, pageBytes);
    expect(tokens(shape, sent(shape, shape.messages)), 'the request the current code sends').toBeGreaterThan(ROOM);
    const rows = [...pageRows(shape, 1), ...pageRows(shape, 2)];
    const firstPage = shape.messages.find(message => message.toolCallId === 'page-1-0')!;
    const model = scriptedModel(TOKENIZERS[tok], 'throw');
    if (variant === 'model-written') {
      model.stream = async function* (request) {
        model.summaries.push(structuredClone(request));
        yield { text: JSON.stringify({ decisions: [{ text: 'Page 0 of the export lists the open cases.', cites: [messageHash(firstPage)] }], unresolvedItems: [] }) };
      };
    }
    const run = await runPrepare(shape, { model, rows });
    const verdict = oracle(shape, seen(run));
    expect(verdict.klass).toBe('C');
    expect(verdict.keep).toBeGreaterThanOrEqual(1);
    expect(verdict.keep).toBeLessThanOrEqual(5);
    // k is the largest: every larger keep the scan visited fails strictly.
    for (const floor of verdict.floors.filter(item => item.keep > verdict.keep!)) expect(Math.max(...floor.left), `keep ${floor.keep}`).toBeLessThan(SLACK);
    oneCompaction(run);
    const out = run.next.checkpoint.messages;
    expect(keptOf(shape.messages, out)).toBe(verdict.keep);
    structureKept(shape.messages, out);
    expect(sentAfter(shape, run, out)).toBeLessThanOrEqual(ROOM - SLACK);
    const { content, parsed } = summaryOf(out);
    expect(boundBytes(content)).toBeLessThan(BOUND);
    expect(parsed.task).toBe(shape.task);
    expect(parsed.constraints).toEqual([APPROVE]);
    const texts = [...parsed.decisions, ...parsed.unresolvedItems].map(item => item.text);
    if (variant === 'deterministic') {
      expect(run.sink.meta?.fallback).toBe(true);
      // Tool text in summary items is wrapped as untrusted: no page text outside a wrapper.
      for (const text of texts) expect(text.replace(/<untrusted source="[^"]*">[\s\S]*?<\/untrusted>/g, '')).not.toContain('case;status;owner;');
    } else {
      expect(run.sink.meta).toMatchObject({ modelCall: true, fallback: false });
      expect(texts.some(text => text.startsWith('<untrusted source="model">'))).toBe(true);
    }
    // A stale row of a dropped page marks the conclusion that stands for it (derived staleness), idempotently.
    const stub = (evidenceModule as unknown as { summaryStub: (content: string, stale: readonly EvidenceRow[]) => string }).summaryStub;
    const stale = rows.filter(row => row.toolCallId === 'page-1-0').map(row => ({ ...row, stale: true }));
    const marked = stub(content, stale);
    expect(marked).not.toBe(content);
    expect(stub(marked, stale)).toBe(marked);
    expect(boundBytes(stub(content, rows.map(row => ({ ...row, stale: true }))))).toBeLessThanOrEqual(BOUND);
  });
}

test('dry-run shape: a model claim without a valid citation falls back to the deterministic summary', async () => {
  const shape = dryShape('C3', 'thirds', 10_500);
  const model = scriptedModel(TOKENIZERS.thirds, 'throw');
  model.stream = async function* (request) {
    model.summaries.push(structuredClone(request));
    yield { text: JSON.stringify({ decisions: [{ text: 'All cases are closed.', cites: ['not-a-citation'] }], unresolvedItems: [] }) };
  };
  const run = await runPrepare(shape, { model });
  oneCompaction(run);
  expect(run.sink.meta).toMatchObject({ modelCall: true, fallback: true });
  const { parsed } = summaryOf(run.next.checkpoint.messages);
  expect(parsed.decisions.map(item => item.text)).not.toContain('All cases are closed.');
  expect(oracle(shape, seen(run)).klass).toBe('C');
});

// ---------------------------------------------------------------------------------------------------------------------
// 2, 3. No more than six segments, the request does not fit: the session now compacts (today it does nothing).

function fewShape(sizes: number[], tok: TokName = 'perByte'): Shape {
  const task = 'Reconcile the export with the thread and close the resolved cases.';
  const messages: Message[] = [user(task)];
  sizes.forEach((size, n) => messages.push(...exchange(`s${n}`, size)));
  return { layout: 'C3', tok, task, messages, tools: [] };
}

for (const [sizes, keep] of [[[500, 500, ROOM], 0], [[14_000, 5_000, 5_000, 5_000], 3], [[3_000, 9_000, 9_000, 4_000, 4_000, 4_000], 4]] as const) {
  test(`${sizes.length} segments that do not fit compact keeping ${keep}`, async () => {
    const shape = fewShape([...sizes]);
    expect(tokens(shape, shape.messages)).toBeGreaterThan(ROOM);
    const run = await runPrepare(shape);
    oneCompaction(run);
    const verdict = oracle(shape, seen(run));
    expect(verdict).toMatchObject({ klass: 'C', keep });
    const out = run.next.checkpoint.messages;
    expect(keptOf(shape.messages, out)).toBe(keep);
    structureKept(shape.messages, out);
    fitsStrict(shape, out);
    expect(tokens(shape, out)).toBeLessThan(tokens(shape, shape.messages));
  });
}

test('keep 0 keeps no segment verbatim and the summary carries the dropped results', async () => {
  const shape = fewShape([500, 500, ROOM]);
  const run = await runPrepare(shape);
  oneCompaction(run);
  const out = run.next.checkpoint.messages;
  expect(keptOf(shape.messages, out)).toBe(0);
  expect(out.filter(message => message.role === 'tool')).toHaveLength(0);
  const { parsed } = summaryOf(out);
  const cited = new Set([...parsed.decisions, ...parsed.unresolvedItems].flatMap(item => item.cites));
  const dropped = shape.messages.filter(message => message.role === 'tool').map(messageHash);
  expect(dropped.some(id => cited.has(id))).toBe(true);
  fitsStrict(shape, out);
});

// ---------------------------------------------------------------------------------------------------------------------
// 4. Even keep 0 cannot fit: today's behaviour, plus one unfit record.

function unfitBody(run: Run): Record<string, unknown> {
  const records = run.store.puts.filter(put => put.media === UNFIT_MEDIA);
  expect(records).toHaveLength(1);
  return JSON.parse(records[0]!.body) as Record<string, unknown>;
}

test('when even keep 0 cannot fit, a session with no more than six segments is unchanged and the case is recorded', async () => {
  const shape = unfitShape('C3', 'perByte', 3, 4_000);
  const run = await runPrepare(shape);
  const verdict = oracle(shape, seen(run));
  expect(verdict.klass).toBe('D');
  expect(run.threw).toBeNull();
  expect(run.gates).toBe(0);
  expect(run.next.checkpoint.messages).toEqual(shape.messages);
  expect(run.next.compactionId).toBeUndefined();
  expect(runHash(run, true)).toBe(GOLDEN['G5/C3/perByte/n3']);
  const unfitType = (compactModule as unknown as { COMPACTION_UNFIT_MEDIA_TYPE?: string }).COMPACTION_UNFIT_MEDIA_TYPE;
  expect(unfitType).toBe(UNFIT_MEDIA);
  const body = unfitBody(run);
  expect(body).toEqual({
    v: 1, kind: 'compaction_unfit', mode: 'compact', model: 'local', window: WINDOW, reserve: RESERVE, estimate: tokens(shape, shape.messages),
    completeSegments: 3, floors: verdict.floors, transcript: hash(shape.messages.map(messageHash)), compactionId: null,
  });
  expect((body.floors as { keep: number }[]).map(item => item.keep)).toEqual([2, 1, 0]);
  const record = run.store.puts.find(put => put.media === UNFIT_MEDIA)!;
  expect(record).toMatchObject({ tenant: 'tenant-a', run: 'run-tail' });
  // The same state prepared again stores the same bytes (so the content-addressed row is not duplicated).
  const again = await runPrepare(shape);
  expect(again.store.puts.find(put => put.media === UNFIT_MEDIA)!.sha256).toBe(record.sha256);
  // A store that cannot write the record changes nothing.
  const failing = await runPrepare(shape, { store: recordingStore(media => media === UNFIT_MEDIA) });
  expect(failing.threw).toBeNull();
  expect(runHash(failing, true)).toBe(GOLDEN['G5/C3/perByte/n3']);
});

test('when even keep 0 cannot fit with more than six segments, today\'s compaction runs unchanged and the case is recorded', async () => {
  const shape = unfitShape('C3', 'perByte', 7, 2_000, 20_000);
  const run = await runPrepare(shape);
  expect(oracle(shape, seen(run)).klass).toBe('D');
  const id = oneCompaction(run);
  expect(runHash(run, true)).toBe(GOLDEN['G5/C3/perByte/n7-compact']);
  const body = unfitBody(run);
  expect(body.compactionId).toBe(id);
  expect(body.compactionId).toBe(compactionPlan(session(shape), 'compact')!.compactionId);
  expect(keptOf(shape.messages, run.next.checkpoint.messages)).toBe(6);
  const failing = await runPrepare(shape, { store: recordingStore(media => media === UNFIT_MEDIA) });
  expect(failing.threw).toBeNull();
  expect(runHash(failing, true)).toBe(GOLDEN['G5/C3/perByte/n7-compact']);
  const skip = await runPrepare(unfitShape('C3', 'perByte', 7, 2_000));
  expect(skip.gates).toBe(0);
  expect(unfitBody(skip).compactionId).toBeNull();
  expect(runHash(skip, true)).toBe(GOLDEN['G5/C3/perByte/n7-skip']);
});

// ---------------------------------------------------------------------------------------------------------------------
// 5-8. Room, strict and loose fit, slack.

test('a tail compaction that frees less than MIN_SUMMARY_ROOM still runs and fits', async () => {
  const build = (pad: number) => padLast(fewShape([600, 5_000, 5_000, 5_000, 5_000, 5_000]).messages, pad);
  const base = fewShape([600, 5_000, 5_000, 5_000, 5_000, 5_000]);
  const shape: Shape = { ...base, messages: build(padTo(build, TOKENIZERS.perByte, [], ROOM + 100)) };
  const run = await runPrepare(shape);
  oneCompaction(run);
  const verdict = oracle(shape, seen(run));
  expect(verdict).toMatchObject({ klass: 'C', keep: 5 });
  const before = tokens(shape, shape.messages);
  const after = tokens(shape, run.next.checkpoint.messages);
  expect(before - after - 32).toBeLessThan(1_024);
  expect(after).toBeLessThan(before);
  fitsStrict(shape, run.next.checkpoint.messages);
});

/** A C4 shape whose stable system prompt is padded so the predicted keep-`keep` floor leaves `dyn` in dynamic_system. */
function c4Tuned(sizes: number[], keep: number, dyn: number): Shape {
  const base: Shape = { ...fewShape(sizes, 'template'), layout: 'C4', stableSystem: 'S' };
  const dynLeft = (stable: number) => { const shape = { ...base, stableSystem: 'S'.repeat(stable) }; return Math.floor(ROOM - layouts(shape, predictedFloor(shape, keep))[1]!); };
  let lo = 1;
  let hi = ROOM;
  while (lo < hi) { const mid = Math.floor((lo + hi + 1) / 2); if (dynLeft(mid) >= dyn) lo = mid; else hi = mid - 1; }
  return { ...base, stableSystem: 'S'.repeat(lo) };
}

test('C4: a keep that fits only the smaller prompt layout with the slack is passed over for one that fits both', async () => {
  // The transcript alone is above 0.70 of the room (the trigger counts it without the system prompt).
  const shape = c4Tuned([6_000, 5_000, 5_000, 5_000], 3, 33);
  expect(tokens(shape, shape.messages) / ROOM).toBeGreaterThanOrEqual(0.70);
  const left3 = leftOf(shape, predictedFloor(shape, 3));
  expect(left3).toEqual([30, 33]);
  const run = await runPrepare(shape);
  oneCompaction(run);
  expect(leftOf(shape, floorAt(session(shape), 3)!)).toEqual(left3);
  expect(oracle(shape, seen(run))).toMatchObject({ klass: 'C', keep: 2 });
  const out = run.next.checkpoint.messages;
  expect(keptOf(shape.messages, out)).toBe(2);
  fitsStrict(shape, out);
});

test('C4: when no keep fits both prompt layouts, the largest that fits the smaller one is used', async () => {
  const shape = cPrimeShape('C4', 'template', 33, [400, 300, ROOM]);
  const run = await runPrepare(shape);
  oneCompaction(run);
  const verdict = oracle(shape, seen(run));
  expect(verdict).toMatchObject({ klass: "C'", keep: 0 });
  const out = run.next.checkpoint.messages;
  expect(keptOf(shape.messages, out)).toBe(0);
  const left = leftOf(shape, out);
  expect(left[1]!, 'dynamic_system').toBeGreaterThanOrEqual(SLACK);
  expect(sentAfter(shape, run, out)).toBeLessThan(sentAfter(shape, run, shape.messages));
});

test('a keep whose floor leaves fewer than 32 tokens is passed over for the next one', async () => {
  const base = fewShape([2_000, 2_000, 5_000, 5_000, 5_000]);
  const build = (pad: number) => padLast(base.messages, pad);
  const floor4 = (pad: number) => predictedFloor({ ...base, messages: build(pad) }, 4);
  const pad = padTo(floor4, TOKENIZERS.perByte, [], ROOM - 10);
  const shape: Shape = { ...base, messages: build(pad) };
  expect(Math.floor(ROOM - tokens(shape, predictedFloor(shape, 4)))).toBeGreaterThanOrEqual(0);
  expect(Math.floor(ROOM - tokens(shape, predictedFloor(shape, 4)))).toBeLessThan(SLACK);
  const run = await runPrepare(shape);
  oneCompaction(run);
  expect(oracle(shape, seen(run))).toMatchObject({ klass: 'C', keep: 3 });
  expect(keptOf(shape.messages, run.next.checkpoint.messages)).toBe(3);
  fitsStrict(shape, run.next.checkpoint.messages);
});

// ---------------------------------------------------------------------------------------------------------------------
// 9. A tokenizer that fails after today's own calls leaves today's behaviour.

test('a failing count beyond today\'s own calls leaves today\'s selection and never throws', async () => {
  const cases: [string, Shape, number][] = [
    ['today skips by shrink, six unknown', bandShape('C3', 'perByte', 300), 2],
    ['C4 with no more than six segments over 0.70', { ...fewShape([500, 500, ROOM], 'template'), layout: 'C4' }, 1],
    ['a C case with no more than six segments', fewShape([500, 500, ROOM]), 1],
  ];
  for (const [label, shape, failAfter] of cases) {
    const healthy = await runPrepare(shape);
    expect(healthy.gates, `${label}: compacts when the counts work`).toBe(1);
    const model = scriptedModel(TOKENIZERS[shape.tok], 'throw', failAfter);
    const run = await runPrepare(shape, { model });
    expect(run.threw, label).toBeNull();
    expect(run.gates, label).toBe(0);
    expect(run.next.checkpoint.messages, label).toEqual(shape.messages);
    expect(run.store.puts, label).toHaveLength(0);
    expect(model.tokenizeCalls, `${label}: the failing call was reached`).toBeGreaterThan(failAfter);
  }
});

// ---------------------------------------------------------------------------------------------------------------------
// 10. Random property test.

test('random sessions: every class keeps its properties, unchanged classes equal the code before the change', async () => {
  const counts: Partial<Record<Klass, number>> = {};
  const shapes = randomShapes();
  for (let index = 0; index < shapes.length; index += 1) {
    const { family, shape } = shapes[index]!;
    const label = `G7/${String(index).padStart(3, '0')}/${family}`;
    const run = await runPrepare(shape);
    expect(run.threw, label).toBeNull();
    const verdict = oracle(shape, seen(run));
    counts[verdict.klass] = (counts[verdict.klass] ?? 0) + 1;
    const out = run.next.checkpoint.messages;
    const unfit = run.store.puts.filter(put => put.media === UNFIT_MEDIA).length;
    expect(unfit, label).toBe(verdict.klass === 'D' ? 1 : 0);
    if (UNCHANGED.has(verdict.klass)) expect(runHash(run, verdict.klass === 'D'), label).toBe(GOLDEN[label]);
    else expect(runHash(run), label).not.toBe(GOLDEN[label]);
    structureKept(shape.messages, out);
    if (run.gates === 0) {
      expect(['none', 'A0', 'B', 'D'], label).toContain(verdict.klass);
      expect(out, label).toEqual(shape.messages);
      await yieldToLoop();
      continue;
    }
    oneCompaction(run);
    const k = keptOf(shape.messages, out);
    expect(boundBytes(summaryOf(out).content), label).toBeLessThan(BOUND);
    if (k < 6) {
      expect(['C', "C'"], label).toContain(verdict.klass);
      expect(k, label).toBe(verdict.keep);
      expect(Math.max(...verdict.currentLeft), `${label}: the current request does not fit`).toBeLessThan(0);
      if (verdict.left6) expect(Math.max(...verdict.left6), `${label}: six do not fit`).toBeLessThan(0);
      const strict = (left: number[]) => strictFit(shape, left);
      for (const floor of verdict.floors) if (floor.keep > k) expect(strict(floor.left), `${label}: keep ${floor.keep} must not fit strictly`).toBe(false);
      const chosen = verdict.floors.find(floor => floor.keep === k)!;
      if (verdict.klass === 'C') {
        expect(strict(chosen.left), label).toBe(true);
        fitsStrict(shape, out);
      } else {
        expect(Math.max(...chosen.left), label).toBeGreaterThanOrEqual(SLACK);
        expect(Math.max(...leftOf(shape, out)), `${label}: the smaller layout fits with the slack`).toBeGreaterThanOrEqual(SLACK);
      }
      expect(tokens(shape, out), label).toBeLessThan(tokens(shape, shape.messages));
    } else if (verdict.klass === 'E') {
      const left6 = verdict.left6!;
      const after = leftOf(shape, out);
      const best = left6.indexOf(Math.max(...left6));
      if (Math.min(...left6) >= 0) for (const left of after) expect(left, label).toBeGreaterThanOrEqual(0);
      else expect(after[best]!, label).toBeGreaterThanOrEqual(0);
      expect(tokens(shape, out), label).toBeLessThan(tokens(shape, shape.messages));
    } else {
      expect(['A', 'D'], label).toContain(verdict.klass);
    }
    await yieldToLoop();
  }
  console.log(`random classes: ${JSON.stringify(counts)}`);
  for (const klass of ['A', 'A0', 'E', 'B', 'C', "C'", 'D'] as const) expect(counts[klass] ?? 0, `class ${klass}`).toBeGreaterThanOrEqual(5);
}, 900_000);

// ---------------------------------------------------------------------------------------------------------------------
// 11. The band E: six fit, today skips, the current request does not fit.

const BAND: readonly ['C3' | 'C4', TokName][] = [['C3', 'perByte'], ['C3', 'page4'], ['C4', 'template']];

for (const [layout, tok] of BAND) {
  test(`band (${layout}, ${tok}): six fit but the current code would skip; the session compacts keeping six`, async () => {
    const max = maxBandOver(layout, tok);
    const overs = [...new Set([layout === 'C4' ? 4 : 1, Math.min(50, max), Math.floor(max / 2), max])].filter(over => over >= 1 && over <= max);
    const all = [...overs.map(over => ({ over, label: `G8/${layout}/${tok}/E/${over === max ? 'max' : over}` }))];
    if (layout === 'C3' && tok === 'perByte') all.push({ over: roomZeroOver(layout, tok), label: 'G8/C3/perByte/E/room0' });
    for (const { over, label } of all) {
      const shape = bandShape(layout, tok, over);
      const model = scriptedModel(TOKENIZERS[tok], 'cite');
      const run = await runPrepare(shape, { model });
      const verdict = oracle(shape, seen(run));
      expect(verdict.klass, label).toBe('E');
      const id = oneCompaction(run);
      expect(id, label).toBe(compactionPlan(session(shape), 'compact')!.compactionId);
      const out = run.next.checkpoint.messages;
      expect(keptOf(shape.messages, out), label).toBe(6);
      const left6 = verdict.left6!;
      const after = leftOf(shape, out);
      if (Math.min(...left6) >= 0) for (const left of after) expect(left, label).toBeGreaterThanOrEqual(0);
      else expect(after[left6.indexOf(Math.max(...left6))]!, label).toBeGreaterThanOrEqual(0);
      if (layout === 'C3') expect(tokens(shape, out), label).toBeLessThanOrEqual(ROOM);
      expect(sentAfter(shape, run, out), label).toBeLessThan(sentAfter(shape, run, shape.messages));
      expect(run.store.puts.filter(put => put.media === UNFIT_MEDIA), label).toHaveLength(0);
      expect(runHash(run), label).not.toBe(GOLDEN[label]);
      if (label.endsWith('room0')) {
        expect(Math.max(...left6), label).toBeLessThan(32);
        expect(model.summaries, `${label}: no model call`).toHaveLength(0);
        const { parsed } = summaryOf(out);
        expect(parsed.decisions, label).toEqual([]);
        expect(parsed.unresolvedItems, label).toEqual([]);
      }
    }
  });
}

test('band: a C4 request over by no more than the gap between its prompt layouts is left as today (A0)', async () => {
  const shape = bandShape('C4', 'template', 1);
  const run = await runPrepare(shape);
  expect(oracle(shape, seen(run)).klass).toBe('A0');
  expect(run.gates).toBe(0);
  expect(runHash(run)).toBe(GOLDEN['G8/C4/template/A0/1']);
});

// ---------------------------------------------------------------------------------------------------------------------
// 12. The summary room. A keep below six gets min(8 KiB, what the prompt shrinks less MARGIN, fit room with SLACK); the
// band (keep six where the code before the change skipped) gets today's keep-six room, min(8 KiB, shrink, fit room). A
// model summary of exactly that many bytes (as the room bounds them) is kept whole and one byte more is cut. The merge
// tokenizer charges summary text up to MARGIN tokens beyond its bytes, and the committed request still fits.

/** What each request leaves less `slack`: the smallest if all fit, else the largest, less MARGIN and at least 0; MIN_ROOM if none fits. */
function fitRoomOf(left: readonly number[], slack: number): number {
  const all = Math.min(...left) - slack;
  const any = Math.max(...left) - slack;
  return all >= 0 ? Math.max(all - MARGIN, 0) : any >= 0 ? Math.max(any - MARGIN, 0) : MIN_ROOM;
}

/** The room of a class C, C' or E verdict, and its fit term. */
function roomOf(shape: Shape, verdict: Verdict): { room: number; fit: number; shrink: number } {
  if (verdict.klass === 'E') {
    const fit = fitRoomOf(verdict.left6!, 0);
    return { room: Math.max(0, Math.min(BOUND, verdict.shrink6!, fit)), fit, shrink: verdict.shrink6! };
  }
  const floor = floorAt(session(shape), verdict.keep!)!;
  const shrink = Math.floor(verdict.estimate - tokens(shape, floor)) - MARGIN;
  const fit = fitRoomOf(verdict.floors.find(item => item.keep === verdict.keep)!.left, SLACK);
  return { room: Math.max(0, Math.min(BOUND, shrink, fit)), fit, shrink };
}

/** Bytes of a summary of these model texts as the room bounds them (no task, constraints, refs or evidence ids). */
function boundOfTexts(texts: readonly string[], cite: string): number {
  const decisions = texts.map(text => ({ text: `<untrusted source="model">${text}</untrusted>`, cites: [cite] }));
  return utf8(renderSummary('0'.repeat(64), false, { task: '', constraints: [], decisions, unresolvedItems: [], artifactRefs: [], evidenceIds: [] }));
}

/** Model texts (runs of 'z', each at most 3,200) whose summary is exactly `target` bytes as the room bounds it. */
function textsFor(target: number, cite: string): string[] {
  const texts: string[] = [];
  for (;;) {
    const one = boundOfTexts([...texts, 'z'], cite);
    if (one > target) throw new Error(`no summary of ${target} bytes`);
    if (1 + target - one <= 3_200) return [...texts, 'z'.repeat(1 + target - one)];
    texts.push('z'.repeat(3_000));
  }
}

/** A model whose summary is `target` bytes as the room bounds it, every item citing the first dropped message. */
function sizedModel(tok: TokName, target: number): Scripted {
  const model = scriptedModel(TOKENIZERS[tok], 'cite');
  model.stream = async function* (request) {
    model.summaries.push(structuredClone(request));
    const cite = /\[#([0-9a-f]{64})\]/.exec(request.messages.map(message => message.content).join('\n'))![1]!;
    yield { text: JSON.stringify({ decisions: textsFor(target, cite).map(text => ({ text, cites: [cite] })), unresolvedItems: [] }) };
  };
  return model;
}

/** Runs `shape` with summaries of `room` and `room + 1` bytes: the first is kept whole, the second is cut to fit. */
async function roomRuns(shape: Shape, verdict: Verdict, room: number, label: string): Promise<Run[]> {
  const runs: Run[] = [];
  for (const target of [room, room + 1]) {
    const run = await runPrepare(shape, { model: sizedModel(shape.tok, target) });
    const id = oneCompaction(run);
    expect(id, label).toBe(compactionPlan(session(shape), 'compact', verdict.keep)!.compactionId);
    expect(run.sink.meta, `${label}: the model summary is accepted`).toMatchObject({ modelCall: true, fallback: false });
    const out = run.next.checkpoint.messages;
    expect(keptOf(shape.messages, out), label).toBe(verdict.keep);
    structureKept(shape.messages, out);
    const { content, parsed } = summaryOf(out);
    const longest = Math.max(...parsed.decisions.map(item => item.text.length));
    if (target === room) {
      expect(boundBytes(content), `${label}: a summary of exactly the room is kept whole`).toBe(room);
      expect(longest, label).toBeGreaterThan(500);
    } else {
      expect(boundBytes(content), `${label}: one byte over the room is cut`).toBeLessThanOrEqual(room);
      expect(longest, `${label}: the texts were shortened`).toBeLessThanOrEqual(500 + '<untrusted source="model"></untrusted>'.length);
    }
    expect(run.store.puts.filter(put => put.media === UNFIT_MEDIA), label).toHaveLength(0);
    runs.push(run);
  }
  return runs;
}

const ROOM_TAIL: readonly [string, Shape][] = [
  ['C3, keep 4', fewShape([10_000, 6_000, 6_000, 6_000, 6_000], 'merge')],
  ['C4, keep 4', { ...fewShape([10_000, 6_000, 6_000, 6_000, 6_000], 'merge'), layout: 'C4' }],
  ['C3-dyn, keep 3', { ...fewShape([3_000, 9_000, 7_000, 7_000, 7_000, 5_000], 'merge'), layout: 'C3-dyn' }],
];

for (const [label, shape] of ROOM_TAIL) {
  test(`room (${label}): a tail compaction's summary gets the fit room with the slack, and the request stays within ROOM - 32`, async () => {
    const verdict = oracle(shape);
    expect(verdict.klass, label).toBe('C');
    const { room, fit, shrink } = roomOf(shape, verdict);
    // The fit term is the one that binds, and leaves the model summary room for items.
    expect(room, `${label}: room ${room}, shrink ${shrink}`).toBe(fit);
    expect(room, label).toBeLessThan(Math.min(BOUND, shrink));
    expect(room, label).toBeGreaterThan(boundOfTexts(['z'], 'c'.repeat(64)) + 500);
    const [whole] = await roomRuns(shape, verdict, room, label);
    const out = whole!.next.checkpoint.messages;
    fitsStrict(shape, out);
    expect(sentAfter(shape, whole!, out), label).toBeLessThanOrEqual(ROOM - SLACK);
    // The tokenizer charged the committed summary beyond its bytes by close to the whole margin.
    expect(summaryCharge(out) - summaryCharge(floorAt(session(shape), verdict.keep!)!), label).toBeGreaterThanOrEqual(MARGIN - 8);
  });
}

for (const layout of ['C3', 'C4'] as const) {
  test(`room (band, ${layout}): keeping six where the code before the change skipped gets today's keep-six room`, async () => {
    // An oldest segment of 1,300 bytes: the keep-six floor frees a little under MIN_ROOM, so the band's room is near
    // its largest (the fit term, just below the shrink).
    const shape = bandShape(layout, 'merge', 10, 1_300);
    const label = `band ${layout}`;
    const verdict = oracle(shape);
    expect(verdict.klass, label).toBe('E');
    const { room, fit, shrink } = roomOf(shape, verdict);
    expect(room, `${label}: room ${room}, shrink ${shrink}`).toBe(fit);
    expect(room, label).toBeLessThan(Math.min(BOUND, shrink));
    expect(room, label).toBeGreaterThan(boundOfTexts(['z'], 'c'.repeat(64)) + 500);
    const [whole] = await roomRuns(shape, verdict, room, label);
    const out = whole!.next.checkpoint.messages;
    const left6 = verdict.left6!;
    const after = leftOf(shape, out);
    if (Math.min(...left6) >= 0) for (const left of after) expect(left, label).toBeGreaterThanOrEqual(0);
    else expect(after[left6.indexOf(Math.max(...left6))]!, label).toBeGreaterThanOrEqual(0);
    expect(sentAfter(shape, whole!, out), label).toBeLessThanOrEqual(ROOM);
    expect(summaryCharge(out) - summaryCharge(floorAt(session(shape), 6)!), label).toBeGreaterThanOrEqual(8);
  });
}

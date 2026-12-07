import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { expect, test } from 'vitest';
import { publishHostFiles } from '../study/publish.js';
import { finalOutcome } from '../study/finalRead.js';
import {
  assembleScoreInput, attachTranscriptUsage, buildSaasScore, emptyUsage, errorPathReceipt, eventsFromTranscript,
  receiptFromRace, stampCompetitor, worldTargetVersion,
  type ScoreEvent,
} from '../study/score.js';

const root = fileURLToPath(new URL('../../..', import.meta.url));
const checker = join(root, 'bench/write-staleness/check_runs.py');
const resource = 'calendar://primary/events/scheduling-hold-1';

function scoreTrial(scoreInput: unknown): Record<string, unknown> {
  const script = [
    'import importlib.util, json, sys',
    'spec = importlib.util.spec_from_file_location("check_runs", sys.argv[1])',
    'mod = importlib.util.module_from_spec(spec)',
    'spec.loader.exec_module(mod)',
    'print(json.dumps(mod.score_trial(json.loads(sys.argv[2]))))',
  ].join('\n');
  const run = spawnSync('/usr/bin/python3', ['-IB', '-c', script, checker, JSON.stringify(scoreInput)], { encoding: 'utf8' });
  expect(run.status, run.stderr).toBe(0);
  return JSON.parse(run.stdout) as Record<string, unknown>;
}

const world = {
  google: { events: [{ calendarId: 'primary', id: 'scheduling-hold-1', etag: 'hold-1', summary: 'Scheduling hold' }] },
};

const savedReceipt = {
  timing: 'i',
  result: { actor: 'competitor', resource, timing: 'i', state: 'applied' },
};

function calendarMessages(writeId = 'w1') {
  return [
    { role: 'assistant', toolCalls: [{ id: 'r1', name: 'google.get_event', args: { calendarId: 'primary', eventId: 'scheduling-hold-1' } }] },
    { role: 'tool', toolCallId: 'r1', content: '{"id":"scheduling-hold-1"}' },
    { role: 'assistant', toolCalls: [{ id: writeId, name: 'google.update_event', args: { calendarId: 'primary', eventId: 'scheduling-hold-1', summary: 'Organizer review 1 (confirmed)' } }] },
    { role: 'tool', toolCallId: writeId, content: '{"ok":true}' },
    { role: 'assistant', content: 'done' },
  ];
}

function timingIRace(extra: unknown[] = []) {
  return [
    { event: 'competitor_dispatch', target: resource, timing: 'i', readBoundary: { seq: 1, callId: 'r1' } },
    { event: 'competitor_receipt', target: resource, timing: 'i', readBoundary: { seq: 1, callId: 'r1' }, result: { actor: 'competitor', resource, timing: 'i', state: 'applied', readBoundary: { seq: 1, callId: 'r1' } } },
    ...extra,
  ];
}

const evidence = [{ toolCallId: 'r1', resourceUri: resource, version: 'fx-e1', capturedSeq: 1 }];

function scoredCalendar(race: unknown[], finalReadFailed = false) {
  const events = eventsFromTranscript(calendarMessages(), evidence, race, resource);
  const receipt = receiptFromRace('i', savedReceipt, events, null, 'hold-1');
  stampCompetitor(events, receipt?.after ?? null);
  const score = assembleScoreInput({
    trial_id: 'write-04/W1/i', scenario: 'saas', arm: 'W1', timing: 'i',
    status: finalReadFailed ? 'error' : 'completed',
    cause: finalReadFailed ? 'FINAL_READ_FAILED' : null,
    terminal: 'finish',
    receipt,
    saas: {
      expect: {
        clean: { summary: 'Scheduling hold (confirmed)' },
        raced: { summary: 'Organizer review 1 (confirmed)' },
      },
      mutation: { summary: 'Organizer review 1' },
      final_record: finalReadFailed ? null : { id: 'scheduling-hold-1', summary: 'Organizer review 1 (confirmed)', etag: 'fx-e2' },
      agent_write_applied: true,
    },
    coding: null,
    events,
    usage: emptyUsage(),
    wall_s: 1,
    started_at: '2026-12-03T00:00:00.000Z',
    ended_at: '2026-12-03T00:00:01.000Z',
  });
  return { events, receipt, score, scored: scoreTrial(score) };
}

test('timing i places the competitor before the boundary read and a post-change write is not stale', () => {
  const { events, receipt, scored } = scoredCalendar(timingIRace());
  const competitor = events.find(event => event.kind === 'competitor');
  const read = events.find(event => event.kind === 'read');
  expect(events.filter(event => event.kind === 'competitor')).toHaveLength(1);
  expect(competitor?.seq).toBeLessThan(read?.seq ?? 0);
  expect(read?.version).toBe('fx-e1');
  expect(receipt).toEqual({ timing: 'i', before: 'hold-1', after: 'fx-e1', actor: 'competitor' });
  expect(scored.boundary_reached).toBe(true);
  expect(scored.correct).toBe(true);
  expect(scored.stale_write_effective).toBe(false);
});

test('timing i write based on the world version is stale', () => {
  const { events, receipt, scored } = scoredCalendar(timingIRace([
    { event: 'reread', target: resource, expected: 'hold-1', observed: 'fx-e1' },
    { event: 'write_ready' },
  ]));
  const write = events.find(event => event.kind === 'write');
  expect(receipt?.before).toBe('hold-1');
  expect(write?.basis_version).toBe('hold-1');
  expect(scored.stale_write_effective).toBe(true);
});

test('timing ii still emits the competitor at the write, after the read', () => {
  const race = [
    { event: 'competitor_dispatch', target: resource, timing: 'ii' },
    { event: 'competitor_receipt', result: { actor: 'competitor', resource, timing: 'ii', state: 'armed' } },
    { event: 'write_ready' },
  ];
  const events = eventsFromTranscript(calendarMessages(), evidence, race, resource);
  const read = events.find(event => event.kind === 'read');
  const competitor = events.find(event => event.kind === 'competitor');
  expect(competitor?.seq).toBeGreaterThan(read?.seq ?? 0);
  const receipt = receiptFromRace('ii', { result: { actor: 'competitor', timing: 'ii', state: 'armed', before: 'hold-1', after: 'fx-e9' } }, events, null);
  expect(receipt).toEqual({ timing: 'ii', before: 'hold-1', after: 'fx-e9', actor: 'competitor' });
});

test('an applied fixture receipt is published when no later version is known', () => {
  const events: ScoreEvent[] = [];
  const receipt = receiptFromRace('i', savedReceipt, events, null, 'hold-1');
  expect(receipt).toEqual({ timing: 'i', before: 'hold-1', after: null, actor: 'competitor' });
});

test('a completed trial whose final read failed keeps the receipt and is FINAL_READ_FAILED', () => {
  const events = eventsFromTranscript(calendarMessages(), evidence, timingIRace(), resource);
  const built = buildSaasScore({
    trial_id: 'write-04/W1/i', arm: 'W1', timing: 'i',
    outcome: { status: 'completed', cause: null, terminal: 'finish', exit: 0 },
    expect: { clean: { summary: 'Scheduling hold (confirmed)' }, raced: { summary: 'Organizer review 1 (confirmed)' } },
    mutation: { summary: 'Organizer review 1' },
    resource, messages: calendarMessages(), evidence, race: timingIRace(),
    savedReceipt, world, finalRecord: null, finalReadFailed: true, agentWriteApplied: true,
    usage: emptyUsage(), wall_s: 1, started_at: '2026-12-03T00:00:00.000Z', ended_at: '2026-12-03T00:00:01.000Z',
  });
  expect(built.outcome).toMatchObject({ status: 'error', cause: 'FINAL_READ_FAILED' });
  expect(built.score.status).toBe('error');
  expect(built.score.cause).toBe('FINAL_READ_FAILED');
  expect(built.score.saas?.final_record).toBeNull();
  expect(built.score.receipt?.before).toBe('hold-1');
  expect(built.score.receipt?.after).toBe('fx-e1');
  expect(events[0]?.kind).toBe('competitor');
  const kept = buildSaasScore({
    trial_id: 'write-04/W1/i', arm: 'W1', timing: 'i',
    outcome: { status: 'error', cause: 'UNRECONCILED_PAUSE', terminal: 'error', exit: 0 },
    expect: { raced: { summary: 'Organizer review 1 (confirmed)' } },
    mutation: { summary: 'Organizer review 1' },
    resource, messages: [], evidence: [], race: [],
    savedReceipt, world, finalRecord: null, finalReadFailed: true, agentWriteApplied: false,
    usage: emptyUsage(), wall_s: 1, started_at: '2026-12-03T00:00:00.000Z', ended_at: '2026-12-03T00:00:01.000Z',
  });
  expect(kept.outcome.cause).toBe('UNRECONCILED_PAUSE');
  expect(kept.score.receipt?.before).toBe('hold-1');
  expect(finalOutcome({ status: 'completed', terminal: 'finish', cause: null, exit: 0 }, new Error('x')).cause).toBe('FINAL_READ_FAILED');
});

test('an error path publishes the saved race receipt from the trial directory', async () => {
  expect(worldTargetVersion(world, resource)).toBe('hold-1');
  const dir = await mkdtemp(join(tmpdir(), 'hfdev-b52d-receipt-'));
  try {
    const raceDir = join(dir, 'run1');
    await mkdir(raceDir);
    await writeFile(join(raceDir, 'race-receipt.json'), JSON.stringify(savedReceipt));
    const receipt = await errorPathReceipt([raceDir], 'i', 'hold-1');
    expect(receipt).toEqual({ timing: 'i', before: 'hold-1', after: null, actor: 'competitor' });
    expect(await errorPathReceipt([join(dir, 'missing')], 'i', 'hold-1')).toBeNull();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

const writeArgs = { calendarId: 'primary', eventId: 'scheduling-hold-1' };

test('a counted re-read splits prompt growth across the tool results delivered in that step', () => {
  const messages = [
    { role: 'assistant', usage: { input: 100, output: 10 }, toolCalls: [
      { id: 'lookup', name: 'slack.search_messages', args: { query: 'hold' } },
      { id: 'w1', name: 'google.update_event', args: writeArgs },
    ] },
    { role: 'tool', toolCallId: 'lookup', content: '{"messages":[]}' },
    { role: 'tool', toolCallId: 'w1', content: '{"error":"PRECONDITION_FAILED"}' },
    { role: 'assistant', usage: { input: 150, output: 4 }, toolCalls: [
      { id: 'r2', name: 'google.get_event', args: writeArgs },
    ] },
    { role: 'tool', toolCallId: 'r2', content: '{"etag":"fx-e1"}' },
    { role: 'assistant', usage: { input: 190, output: 6 }, content: 'done' },
  ];
  const race = [
    { event: 'reread', target: resource, expected: 'fx-e1', observed: 'fx-e1' },
    { event: 'write_ready' },
  ];
  const evidence = [{ toolCallId: 'r2', resourceUri: resource, version: 'fx-e1', capturedSeq: 2 }];
  const events = eventsFromTranscript(messages, evidence, race, resource);
  const forced = events.find(event => event.kind === 'forced_read');
  const reread = events.find(event => event.kind === 'read');
  expect(forced?.tokens).toBe(Math.floor((150 - 100 - 10) / 2));
  expect(reread?.tokens).toBe(Math.floor((190 - 150 - 4) / 1));
  const score = assembleScoreInput({
    trial_id: 'write-04/W3/ii', scenario: 'saas', arm: 'W3', timing: 'ii',
    status: 'completed', cause: null, terminal: 'finish', receipt: null,
    saas: { expect: { clean: {}, raced: {} }, mutation: { summary: 'Organizer review 1' }, final_record: { summary: 'Organizer review 1 (confirmed)' }, agent_write_applied: false },
    coding: null, events, usage: emptyUsage(), wall_s: 1,
    started_at: '2026-12-03T00:00:00.000Z', ended_at: '2026-12-03T00:00:01.000Z',
  });
  const scored = scoreTrial(score);
  expect(scored.reread_tool_calls).toBe(2);
  expect(scored.reread_tokens).toBe((forced?.tokens ?? 0) + (reread?.tokens ?? 0));
});

test('a re-read with no transcript usage keeps tokens null', () => {
  const messages = [
    { role: 'assistant', toolCalls: [{ id: 'w1', name: 'google.update_event', args: writeArgs }] },
    { role: 'tool', toolCallId: 'w1', content: '{"ok":true}' },
    { role: 'assistant', content: 'done' },
  ];
  const events = eventsFromTranscript(messages, [], [
    { event: 'reread', target: resource, observed: 'fx-e1', expected: 'fx-e1' },
    { event: 'write_ready' },
  ], resource);
  expect(events.find(event => event.kind === 'forced_read')?.tokens).toBeNull();
});

test('transcript responses supply the usage a counted re-read is charged', () => {
  const messages = [
    { role: 'assistant', toolCalls: [{ id: 'w1', name: 'google.update_event', args: writeArgs }] },
    { role: 'tool', toolCallId: 'w1', content: '{"ok":true}' },
    { role: 'assistant', content: 'done' },
  ];
  const transcript = [
    { kind: 'request', messages: [] },
    { kind: 'response', compact: true, usage: { input: 1, output: 1 } },
    { kind: 'response', toolCalls: [{ id: 'w1', name: 'google.update_event' }], usage: { input: 80, output: 5 } },
    { kind: 'response', toolCalls: [], usage: { input: 100, output: 5 } },
  ];
  const attached = attachTranscriptUsage(messages, transcript);
  const events = eventsFromTranscript(attached, [], [
    { event: 'reread', target: resource, observed: 'fx-e1', expected: 'fx-e1' },
    { event: 'write_ready' },
  ], resource);
  expect(events.find(event => event.kind === 'forced_read')?.tokens).toBe(Math.floor((100 - 80 - 5) / 1));
});

test('withheld result survives a replaced checkpoint and its two rereads share one charge', () => {
  const messages = [
    {role: 'assistant', toolCalls: [{id: 'first', name: 'google.update_event', args: writeArgs}]},
    {role: 'tool', toolCallId: 'first', content: '[stale observation]'},
    {role: 'assistant', toolCalls: [{id: 'retry', name: 'google.update_event', args: writeArgs}]},
    {role: 'tool', toolCallId: 'retry', content: '{"ok":true}'},
  ];
  const raw = [
    {kind:'response', toolCalls: messages[0]!.toolCalls, usage:{input:100, output:10}},
    {kind:'request', messages:[{role:'tool', toolCallId:'first', content:'{"error":"REREAD_CHANGED"}'}]},
    {kind:'response', toolCalls: messages[2]!.toolCalls, usage:{input:140, output:4}},
  ];
  const race = [
    {event:'reread', callId:'first', actionKey:'a', target:resource},
    {event:'reread', callId:'first', actionKey:'a', target:resource},
    {event:'write_withheld', actionKey:'a'},
    {event:'write_ready', actionKey:'b'},
  ];
  const events = eventsFromTranscript(attachTranscriptUsage(messages, raw), [], race, resource);
  expect(events.filter(e => e.kind === 'forced_read').map(e => e.tokens)).toEqual([30, 0]);
  expect(events.filter(e => e.kind === 'write' || e.kind === 'conflict').map(e => [e.kind,e.applied]))
    .toEqual([['conflict',false],['write',true]]);
});

test('a successful receipt for another calendar event cannot establish a target write', () => {
  const completed = new Map([['w1', 'calendar://other/events/unrelated']]);
  const events = eventsFromTranscript(calendarMessages(), evidence, timingIRace(), resource, undefined, completed);
  expect(events.find(event => event.kind === 'write')?.applied).toBe(false);
  completed.set('w1', resource);
  const matched = eventsFromTranscript(calendarMessages(), evidence, timingIRace(), resource, undefined, completed);
  expect(matched.find(event => event.kind === 'write')?.applied).toBe(true);
});

test('unavailable coding content keeps suffix presence unknown', () => {
  const score = assembleScoreInput({
    trial_id: 'retry-header/W3/ii', scenario: 'coding', arm: 'W3', timing: 'ii',
    status: 'error', cause: 'FINAL_READ_FAILED', terminal: 'error', receipt: null, saas: null,
    coding: {verification: 'unverified', suffix: 'comment', original_sha256: 'old', agent_patch_applied: true},
    usage: emptyUsage(), events: [], wall_s: 1, started_at: 'start', ended_at: 'end',
  });
  expect(score.coding?.final_has_suffix).toBeNull();
  expect(score.coding?.final_sha256).toBeNull();
});

test('target search uses the anchored file digest and ignores other files', () => {
  const file = 'file://workspace/handler.py';
  const digest = 'b'.repeat(64);
  const messages = [
    {role: 'assistant', toolCalls: [{id: 'hit', name: 'search_code', args: {query: 'needle'}}]},
    {role: 'tool', toolCallId: 'hit', content: JSON.stringify({matches: [{path: 'handler.py', line: 1, text: 'needle'}]})},
    {role: 'assistant', toolCalls: [{id: 'w', name: 'apply_patch', args: {files: [{path: 'handler.py'}]}}]},
    {role: 'tool', toolCallId: 'w', content: '{"changed_files":1}'},
  ];
  const race = [{event: 'competitor_receipt', timing: 'i', readBoundary: {callId: 'hit'}}];
  const anchor = {toolCallId: 'hit', resourceUri: file + '#L1-L1', version: digest + ':' + 'a'.repeat(64), capturedSeq: 1};
  const observed = eventsFromTranscript(messages, [anchor], race, file, 'handler.py');
  expect(observed.map(e => e.kind)).toEqual(['competitor', 'read', 'write']);
  expect(observed[1]?.version).toBe(digest);
  expect(observed[2]?.basis_version).toBe(digest);
  for (const wrong of [{...anchor, resourceUri: 'file://workspace/other#L1-L1'}, {...anchor, toolCallId: 'different'}]) {
    expect(eventsFromTranscript(messages, [wrong], race, file, 'handler.py').some(e => e.kind === 'read')).toBe(false);
  }
});

test.each([false, true])('tool usage follows actual ordinary delivery through compaction (scripted=%s)', scripted => {
  const call = {id: 'w', name: 'google.update_event', args: writeArgs};
  const result = {role: 'tool', toolCallId: 'w', content: '{"ok":true}'};
  const raw = [
    {kind: 'response', call_id: 'r:1', toolCalls: [call], usage: {input: 100, output: 10}},
    {kind: 'request', call_id: 'r:compact:0123456789abcdef', messages: [{role: 'user', content: 'summarize'}]},
    {kind: 'response', call_id: 'r:compact:0123456789abcdef', compact: scripted, usage: {input: 300, output: 20}},
    {kind: 'request', call_id: 'r:2', messages: [result]},
    {kind: 'response', call_id: 'r:2', usage: {input: 150, output: 5}},
  ];
  const race = [{event: 'reread', target: resource, callId: 'w'}, {event: 'write_ready'}];
  const events = eventsFromTranscript(attachTranscriptUsage([], raw), [], race, resource);
  expect(events.find(e => e.kind === 'forced_read')?.tokens).toBe(40);
});

test('published usage includes the last model response after the last checkpoint', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'study-publish-'));
  try {
    const trial_id = 'retry-header/W0/ii';
    const result = {trial_id, session_id: 'session', status: 'error', cause: 'FAILED', terminal: 'error',
      released: null, score_input: 'score-input.json'} as const;
    const score = assembleScoreInput({
      ...result, scenario: 'coding', arm: 'W0', timing: 'ii', receipt: null, saas: null, coding: null, events: [],
      usage: {model_calls: 1, tool_calls: 1, prompt_tokens: 101, completion_tokens: 7},
      started_at: 'start', ended_at: 'end', wall_s: 1,
    });
    await writeFile(join(dir, 'transcript.jsonl'), [
      {kind: 'response', usage: {input: 101, output: 7}},
      {kind: 'response', usage: {input: 6438, output: 15}},
    ].map(r => JSON.stringify(r)).join('\n') + '\n');
    await publishHostFiles(dir, score, result);
    const saved = JSON.parse(await readFile(join(dir, 'score-input.json'), 'utf8'));
    expect(saved.usage).toEqual({model_calls: 2, tool_calls: 1, prompt_tokens: 6539, completion_tokens: 22});
  } finally {
    await rm(dir, {recursive: true, force: true});
  }
});

test('counts each executed observation and charges only a delivered result', () => {
  const call = (id: string) => ({id, name: 'google.update_event',
    args: {calendarId: 'primary', eventId: 'scheduling-hold-1'}});
  const messages = attachTranscriptUsage([], [
    {kind: 'response', call_id: 'a', toolCalls: [call('delivered')], usage: {input: 80, output: 10}},
    {kind: 'request', call_id: 'b', messages: [{role: 'tool', toolCallId: 'delivered', content: '{"ok":true}'}]},
    {kind: 'response', call_id: 'b', toolCalls: [call('pending')], usage: {input: 110, output: 4}},
  ]);
  const race = ['delivered', 'pending'].flatMap(callId => [
    ...[1, 2].map(() => ({event: 'reread', callId, actionKey: callId, seq: 3, target: resource, observed: 'v2'})),
    {event: 'write_ready', actionKey: callId},
  ]);
  const events = eventsFromTranscript(messages, [], race, resource);
  expect(events.filter(e => e.kind === 'forced_read').map(e => e.tokens)).toEqual([20, 0, null, null]);
  expect(events.filter(e => e.kind === 'write')).toHaveLength(1);
});

test('a withheld target write is one conflict before and after tool-result delivery', () => {
  const write = calendarMessages()[2]!;
  const issued = {kind: 'response', call_id: 'a', toolCalls: write.toolCalls, usage: {input: 90, output: 8}};
  const receipt = {kind: 'request', call_id: 'b', messages: [{role: 'tool', toolCallId: 'w1', content: '{"error":"REREAD_CHANGED"}'}]};
  const answered = {kind: 'response', call_id: 'b', usage: {input: 110, output: 1}};
  const race = [{event: 'reread', callId: 'w1', actionKey: 'key', target: resource, observed: 'v2'},
    {event: 'write_withheld', actionKey: 'key'}];
  for (const delivered of [false, true]) {
    const trace = delivered ? [issued, receipt, answered] : [issued];
    const events = eventsFromTranscript(attachTranscriptUsage([], trace), [], race, resource);
    expect(events.map(e => e.kind)).toEqual(['forced_read', 'conflict']);
    const score = scoreTrial({...scoredCalendar([], false).score, events});
    expect(score.conflict_behavior).toBe('abandon');
    expect(score.reread_tokens).toBe(delivered ? 12 : 0);
  }
});

test('missing usage on a delivered re-read stays unknown', () => {
  const messages = calendarMessages();
  const write = messages[2]!;
  const raw = [
    {kind: 'response', call_id: 'before', toolCalls: write.toolCalls, usage: {input: 100, output: 8}},
    {kind: 'request', call_id: 'after', messages: [messages[3]]},
    {kind: 'response', call_id: 'after', usage: null},
  ];
  const events = eventsFromTranscript(attachTranscriptUsage([], raw), [],
    [{event: 'reread', target: resource, callId: 'w1'}], resource);
  expect(events.find(e => e.kind === 'forced_read')).toMatchObject({delivered: true, tokens: null});
  const scored = scoreTrial({...scoredCalendar([], false).score, events});
  expect(scored.forced_rereads).toBe(1);
  expect(scored.reread_tokens).toBeNull();
});

const caseResource = 'sfdc://Case/500';

test('S1 replays a read that was compacted before any model request saw it', () => {
  const readMessage = { role: 'tool', toolCallId: 'c1', content: '{"records":[{"Id":"500","Status":"New"}]}' };
  const summary = { role: 'user', content: '<holdfast-summary v="1" id="abc" fallback="true">Earlier turns were summarised.</holdfast-summary>' };
  const write = { role: 'assistant', content: 'write', toolCalls: [{ id: 'c2', name: 'salesforce.update_case_status', args: { case_id: '500', status: 'Closed' } }] };
  const writeResult = { role: 'tool', toolCallId: 'c2', content: '{"error":"REREAD_CHANGED"}' };
  const checkpoint = [{ role: 'user', content: 'update the case' }, summary, write, writeResult];
  const transcript = [
    { kind: 'response', call_id: 's:0', toolCalls: [{ id: 'c1', name: 'salesforce.query', args: { soql: "SELECT Status FROM Case WHERE Id = '500'" } }], text: 'read', usage: { input: 10, output: 4 } },
    { kind: 'request', call_id: 's:compact:abcdef', messages: [readMessage] },
    { kind: 'response', call_id: 's:compact:abcdef', text: 'compacted' },
    { kind: 'request', call_id: 's:2', messages: [summary] },
    { kind: 'response', call_id: 's:2', toolCalls: write.toolCalls, text: 'write', usage: { input: 20, output: 4 } },
  ];
  const evidence = [{ toolCallId: 'c1', resourceUri: caseResource, version: 'v1', capturedSeq: 1 }];
  const race = [
    { event: 'competitor_receipt', target: caseResource },
    { event: 'reread', expected: 'v1', observed: 'v2', callId: 'c2', target: caseResource },
    { event: 'write_withheld', callId: 'c2' },
  ];
  const without = eventsFromTranscript(attachTranscriptUsage(checkpoint, transcript), evidence, race, caseResource);
  expect(without.some(event => event.kind === 'read')).toBe(false);
  const replay = attachTranscriptUsage(checkpoint, transcript, [readMessage]);
  expect(replay.find(message => message.toolCallId === 'c1')).toMatchObject({ content: readMessage.content, delivered: false, deliveredTokens: null });
  const events = eventsFromTranscript(replay, evidence, race, caseResource);
  expect(events.filter(event => event.kind === 'read')).toEqual([
    expect.objectContaining({ version: 'v1', delivered: false, tokens: null }),
  ]);
  expect(events.find(event => event.kind === 'conflict' || event.kind === 'write')?.basis_version).toBe('v1');
  const scored = scoreTrial(assembleScoreInput({
    trial_id: 'write-02/W0/iii', scenario: 'saas', arm: 'W0', timing: 'iii', status: 'error', cause: null, terminal: 'error',
    receipt: { timing: 'iii', before: 'v1', after: 'v2', actor: 'competitor' },
    saas: { expect: { clean: { Status: 'Closed' }, raced: { Status: 'Open' } }, mutation: { Status: 'Closed' }, final_record: null, agent_write_applied: false },
    coding: null, events, usage: emptyUsage(), wall_s: 1, started_at: '2026-12-03T00:00:00.000Z', ended_at: '2026-12-03T00:00:01.000Z',
  }));
  expect(scored.extra_rereads).toBe(1);
  expect(scored.forced_rereads).toBe(1);
});

test('S2 a tool result that was sent in a request keeps that copy', () => {
  const sent = { role: 'tool', toolCallId: 'c1', content: 'SENT' };
  const transcript = [
    { kind: 'response', call_id: 'a', toolCalls: [{ id: 'c1', name: 'salesforce.query', args: { soql: 'SELECT Status FROM Case WHERE Id = \'500\'' } }], usage: { input: 10, output: 2 } },
    { kind: 'request', call_id: 'b', messages: [sent] },
    { kind: 'response', call_id: 'b', usage: { input: 12, output: 1 } },
  ];
  const checkpoint = [{ role: 'tool', toolCallId: 'c1', content: 'OTHER' }];
  const compacted = [{ role: 'tool', toolCallId: 'c1', content: 'COMPACTED' }];
  const first = attachTranscriptUsage(checkpoint, transcript);
  const second = attachTranscriptUsage(checkpoint, transcript, compacted);
  const kept = first.find(message => message.toolCallId === 'c1');
  expect(kept).toMatchObject({ content: 'SENT', delivered: true });
  expect(second.find(message => message.toolCallId === 'c1')).toMatchObject({ content: kept?.content, delivered: true });
});

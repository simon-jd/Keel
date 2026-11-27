import { expect, test } from 'vitest';
import type { Tool } from '../src/tools.js';
import type { Profile } from '../src/profiles.js';
import { buildModelRequest, modelFamily, REMINDER_PREFIX, STATE_PREFIX, stateBlock } from '../src/systemPrompt.js';
import type { Message } from 'models/types';
import { task } from './helpers.js';

const profile = (over: Partial<Profile> = {}): Profile => ({
  name: 'p', hooks: [], context: 'none', offload: false, subagents: false, skills: false,
  toolLoading: 'eager', systemPrompt: true, promptLayout: 'stable_prefix', budget: { modelCalls: 8, toolCalls: 16 }, ...over,
});
const tool = (name: string): Tool => ({ name, schema: {} as Tool['schema'], sideEffect: false, definition: { name, description: name, parameters: { type: 'object' } }, async run() { return null; } });
const sampling = { temperature: 0, seed: 0, maxTokens: 4096 };

test('stable_prefix keeps the system prompt and the tools block byte-identical across turns while plan and evidence change', () => {
  expect(stateBlock([], '', '')).toBe('<holdfast-state v="1">\nplan:\n(none)\nprogress:\n(none)\nevidence:\n(none)\n</holdfast-state>');
  expect(stateBlock(['ship', 'hold'], 'half', 'ev-1')).toBe('<holdfast-state v="1">\nplan:\n- ship\n- hold\nprogress:\nhalf\nevidence:\nev-1\n</holdfast-state>');
  const external = [tool('counter.get')];
  const internal = [tool('notes.read')];
  const first = buildModelRequest({ task, profile: profile(), stableSystem: 'stable-a', history: [{ role: 'user', content: 'fixture task' }], plan: ['one'], progress: 'p1', evidenceIndex: 'e1', externalTools: external, internalTools: internal, sampling });
  const second = buildModelRequest({ task: { ...task, model: 'Qwen3' }, profile: profile(), stableSystem: 'stable-a', history: [{ role: 'user', content: 'fixture task' }, { role: 'assistant', content: 'mid' }], plan: ['two'], progress: 'p2', evidenceIndex: 'e2', externalTools: external, internalTools: internal, sampling });
  expect(first.messages[0]?.content).toBe('stable-a');
  expect(second.messages[0]?.content).toBe(first.messages[0]?.content);
  expect(JSON.stringify(first.tools)).toBe(JSON.stringify(second.tools));
  expect(JSON.stringify(first.tools)).toBe(JSON.stringify([external[0]!.definition, internal[0]!.definition]));
  expect(modelFamily('local')).toBe('qwen');
  expect(modelFamily('Qwen3')).toBe('qwen');
  expect(modelFamily('claude')).toBe('api');
  const qwenBlock = stateBlock(['one'], 'p1', 'e1');
  expect(first.messages.at(-1)).toEqual({ role: 'system', content: qwenBlock });
  expect(first.messages.at(-1)?.content.startsWith(STATE_PREFIX)).toBe(true);
  const api = buildModelRequest({ task: { ...task, model: 'claude' }, profile: profile(), stableSystem: 'stable-a', history: [{ role: 'user', content: 'fixture task' }], plan: ['one'], progress: 'p1', evidenceIndex: 'e1', externalTools: external, internalTools: internal, sampling });
  expect(api.messages.at(-1)?.content).toBe(REMINDER_PREFIX + qwenBlock);
});

test('the state message is last and only the latest one is kept', () => {
  const history: Message[] = [
    { role: 'system', content: 'stable-a' },
    { role: 'user', content: 'fixture task' },
    { role: 'system', content: `${STATE_PREFIX}old` },
    { role: 'user', content: `${REMINDER_PREFIX}old` },
  ];
  for (const model of ['local', 'claude']) {
    const request = buildModelRequest({ task: { ...task, model }, profile: profile(), stableSystem: 'stable-a', history, plan: ['new'], progress: 'now', evidenceIndex: '', externalTools: [], internalTools: [], sampling });
    const states = request.messages.filter(m => (m.role === 'system' && m.content.startsWith(STATE_PREFIX)) || (m.role === 'user' && m.content.startsWith(REMINDER_PREFIX)));
    expect(states).toHaveLength(1);
    expect(request.messages.at(-1)).toEqual(states[0]);
    expect(request.messages.at(-1)?.content).toContain('- new');
    expect(request.messages.some(message => message.content.endsWith('old'))).toBe(false);
  }
});

test('a tool message that starts with the state prefix is kept', () => {
  const history: Message[] = [
    { role: 'user', content: 'fixture task' },
    { role: 'tool', content: `${STATE_PREFIX}keep-tool`, toolCallId: 'c1' },
    { role: 'assistant', content: `${STATE_PREFIX}keep-assistant` },
    { role: 'tool', content: `${REMINDER_PREFIX}keep-reminder`, toolCallId: 'c2' },
  ];
  const request = buildModelRequest({ task, profile: profile(), stableSystem: 'stable-a', history, plan: [], progress: '', evidenceIndex: '', externalTools: [], internalTools: [], sampling });
  expect(request.messages.filter(m => m.role === 'tool').map(m => m.content)).toEqual([`${STATE_PREFIX}keep-tool`, `${REMINDER_PREFIX}keep-reminder`]);
  expect(request.messages.some(m => m.role === 'assistant' && m.content.startsWith(STATE_PREFIX))).toBe(true);
});

test('dynamic_system puts plan and evidence in the system prompt and does not append a state message', () => {
  const request = buildModelRequest({
    task, profile: profile({ promptLayout: 'dynamic_system' }), stableSystem: 'stable-a', history: [{ role: 'user', content: 'fixture task' }],
    plan: ['ship'], progress: 'go', evidenceIndex: 'ev', externalTools: [], internalTools: [], sampling,
  });
  expect(request.messages[0]).toEqual({ role: 'system', content: `stable-a\n\n${stateBlock(['ship'], 'go', 'ev')}` });
  expect(request.messages.filter(m => m.role !== 'system' && m.role !== 'user')).toHaveLength(0);
  expect(request.messages.some(m => m.role === 'user' && m.content.startsWith(REMINDER_PREFIX))).toBe(false);
  expect(request.messages.filter(m => m.role === 'system' && m.content.startsWith(STATE_PREFIX))).toHaveLength(0);
});

test('systemPrompt false sends history unchanged with external then internal tools', () => {
  const history: Message[] = [{ role: 'user', content: 'fixture task' }, { role: 'system', content: `${STATE_PREFIX}stay` }];
  const external = [tool('ext.a')];
  const internal = [tool('int.b')];
  const request = buildModelRequest({ task, profile: profile({ systemPrompt: false }), stableSystem: 'ignored', history, plan: ['x'], progress: 'y', evidenceIndex: 'z', externalTools: external, internalTools: internal, sampling: { temperature: 0.5, seed: 1, maxTokens: 128 } });
  expect(request.messages).toEqual(history);
  expect(request.tools).toEqual([external[0]!.definition, internal[0]!.definition]);
  expect(request.temperature).toBe(0.5);
  expect(request.seed).toBe(1);
  expect(request.maxTokens).toBe(128);
});

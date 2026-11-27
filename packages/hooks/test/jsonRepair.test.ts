import { expect, test } from 'vitest';
import type { ChatRequest, ModelClient } from '../../models/src/types.js';
import { repairOnce, toolCallIssue } from '../src/builtin/jsonRepair.js';

const signal = new AbortController().signal;
const request: ChatRequest = {
  model: 'local', messages: [{ role: 'user', content: 'call the tool' }],
  tools: [{ name: 'lookup', description: 'look up', parameters: { type: 'object', properties: { q: { type: 'string' } }, required: ['q'], additionalProperties: false } }],
  temperature: 0, seed: 0, maxTokens: 64,
};
const tools = [{ name: 'lookup', parameters: request.tools![0]!.parameters }];

test('malformed tool-call JSON is repaired once; a second failure is returned unchanged', async () => {
  let repairedCalls = 0;
  const repairing: ModelClient = {
    async *stream(req) {
      repairedCalls += 1;
      expect(req.messages.some(message => message.role === 'user' && message.content.includes('malformed JSON'))).toBe(true);
      if (repairedCalls > 1) throw new Error('repaired more than once');
      yield { toolCalls: [{ id: 'ok', name: 'lookup', args: { q: 'x' } }] };
    },
  };
  const first = { text: '', toolCalls: [], invalidToolCalls: [{ id: 'bad', name: 'lookup', error: 'malformed_json' as const }] };
  expect(toolCallIssue(first, tools)).toContain('malformed JSON');
  const repaired = await repairOnce(repairing, request, first, { signal }, tools);
  expect(repaired.attempts).toBe(2);
  expect(repaired.turn.toolCalls).toEqual([{ id: 'ok', name: 'lookup', args: { q: 'x' } }]);
  expect(repaired.turn.invalidToolCalls).toEqual([]);

  let failedCalls = 0;
  const second = { id: 'two', name: 'lookup', error: 'malformed_json' as const };
  const stillBroken: ModelClient = {
    async *stream() {
      failedCalls += 1;
      if (failedCalls > 1) throw new Error('repaired more than once');
      yield { invalidToolCalls: [second] };
    },
  };
  const unchanged = await repairOnce(stillBroken, request, first, { signal }, tools);
  expect(unchanged.attempts).toBe(2);
  expect(unchanged.turn.invalidToolCalls).toEqual([second]);
  expect(failedCalls).toBe(1);
});

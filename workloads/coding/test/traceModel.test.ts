import { expect, test } from 'vitest';
import type { ModelClient, StreamOptions } from 'models/types';
import { operationIdFor } from '../../../packages/executor/src/reconcileTypes.js';
import { traceModel } from '../loop.js';

// Break: an internal (harness-only) tool call never reaches the runner, so it has no runner operation id to name.
test('the coding model wrapper names requested operations only for runner-backed tools', async () => {
  let seen: StreamOptions | undefined;
  const inner: ModelClient = { async *stream(_req, opts) { seen = opts; yield { text: 'ok' }; } };
  const wrapped = traceModel(inner, new Set(['list_files', 'finish']));
  const calls = [{ name: 'list_files', args: {} }, { name: 'notes.write', args: {} }, { name: 'finish', args: {} }];
  const keys = ['a'.repeat(64), 'b'.repeat(64), 'c'.repeat(64)];
  for await (const _ of wrapped.stream({ model: 'local', messages: [] }, { signal: new AbortController().signal, actionKeysFor: () => keys })) { /* drain */ }
  expect(seen?.actionKeysFor?.(calls)).toEqual([keys[0], keys[2]]);
  expect(seen?.operationIdOf?.(keys[0]!)).toBe(operationIdFor(keys[0]!, 1));
  for await (const _ of wrapped.stream({ model: 'local', messages: [] }, { signal: new AbortController().signal, actionKeysFor: () => [] })) { /* drain */ }
  expect(seen?.actionKeysFor?.(calls)).toEqual([]);
  for await (const _ of wrapped.stream({ model: 'local', messages: [] }, { signal: new AbortController().signal })) { /* drain */ }
  expect(seen?.actionKeysFor).toBeUndefined();
});

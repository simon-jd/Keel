import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, expect, test } from 'vitest';
import type { ModelClient } from 'models/types';
import { actionKey } from '../src/actions.js';
import { createHarness } from '../src/kernel.js';
import { defineTool } from '../src/tools.js';
import { task } from './helpers.js';
import { harnessDatabase } from './harnessDb.js';
import { counterSchema, crashProfile } from './harnessFixtures.js';

let db: Awaited<ReturnType<typeof harnessDatabase>>;
beforeAll(async () => { db = await harnessDatabase('runtime-requested-ids'); });
afterAll(async () => { await db?.client.end(); await db?.container.stop(); });

// Break: a response the kernel rejects as a whole (unknown tool, invalid arguments) executes none of its calls,
// so the model span may not name operations for them.
test('requested action keys cover a response only when the kernel will run all of its calls', async () => {
  const seen: Record<string, string[]> = {};
  const model: ModelClient = {
    async *stream(_request, opts) {
      const keysFor = opts.actionKeysFor!;
      seen.valid = keysFor([{ name: 'counter.get', args: { value: 1 } }, { name: 'counter.get', args: { value: 2 } }]);
      seen.unknown = keysFor([{ name: 'counter.get', args: { value: 1 } }, { name: 'nope', args: {} }]);
      seen.invalid = keysFor([{ name: 'counter.get', args: { value: 'x' } }, { name: 'counter.get', args: { value: 2 } }]);
      yield { text: 'done' };
    },
  };
  const tool = defineTool({ name: 'counter.get', description: 'fixture', schema: counterSchema, sideEffect: false, async run() { return 1; } });
  const id = randomUUID();
  const result = await createHarness({ profile: crashProfile('requested', []), store: db.store, model, tools: [tool] }).run(id, task);
  expect(result.status).toBe('DONE');
  expect(seen.valid).toEqual([actionKey(id, 1, 'counter.get', { value: 1 }), actionKey(id, 2, 'counter.get', { value: 2 })]);
  expect(seen.unknown).toEqual([]);
  expect(seen.invalid).toEqual([]);
});

// A5.6-fix3 item 3: step mode keeps TOOL_ERROR when an internal tool throws QUERY_DENIED.
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, expect, test } from 'vitest';
import type { ModelClient } from 'models/types';
import { z } from 'zod';
import { createHarness } from '../src/kernel.js';
import { sessionRunId } from '../src/stepSession.js';
import { defineTool } from '../src/tools.js';
import { harnessDatabase } from './harnessDb.js';
import { crashProfile } from './harnessFixtures.js';

let db: Awaited<ReturnType<typeof harnessDatabase>>;
beforeAll(async () => { db = await harnessDatabase('runtime-step-tool-error'); });
afterAll(async () => { await db?.client.end(); await db?.container.stop(); });

const profile = crashProfile('step-tool-error', []);

function oneShot(): ModelClient {
  let calls = 0;
  return { async *stream() {
    if (++calls > 1) throw new Error('unscripted model call');
    yield { toolCalls: [{ id: 'w1', name: 'notes.write', args: {} }] };
  } };
}

test('A5.6-fix3: step mode fails with TOOL_ERROR when an internal tool throws QUERY_DENIED', async () => {
  // executeReserved records the FAILED action and ends the session. Only a side-effecting internal tool takes that path.
  const thrown = [new Error('QUERY_DENIED'), Object.assign(new Error('QUERY_DENIED'), { code: 'QUERY_DENIED' })];
  for (const error of thrown) {
    const tool = defineTool({
      name: 'notes.write', description: 'fixture', schema: z.object({}).strict(), sideEffect: true,
      async run() { throw error; },
    });
    const sessionId = randomUUID();
    const harness = createHarness({
      profile, store: db.store, tools: [], model: oneShot(),
      extensions: [{ name: 'notes', internalTools: () => [tool] }],
    });
    await expect(harness.step(sessionId, { messages: [{ role: 'user', content: 'hello' }] })).rejects.toMatchObject({ code: 'TOOL_ERROR', message: 'TOOL_ERROR' });
    const rows = await db.actionRows(sessionRunId(sessionId));
    expect(rows.map(row => ({ status: row.status, result_json: row.result_json }))).toEqual([{ status: 'FAILED', result_json: null }]);
    expect(JSON.stringify(rows)).not.toContain('QUERY_DENIED');
  }
});

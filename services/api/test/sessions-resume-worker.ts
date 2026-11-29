import { writeSync } from 'node:fs';
import { z } from 'zod';
import type { ModelClient } from 'models/types';
import { PostgresStore, type RunSession } from '../../../packages/runtime/src/store.js';
import { defineTool } from '../../../packages/runtime/src/tools.js';
import { createSessionsApp } from '../src/routes/sessions.js';

// Child for the SIGKILL check in sessions.test.ts: resume commits its approvals and input, then this process dies
// before the kernel takes the run.
const url = process.env.TEST_DATABASE_URL ?? '';
const runId = process.env.TEST_RUN_ID ?? '';
const token = process.env.TEST_TOKEN ?? '';
const input = process.env.TEST_RESUME_INPUT ?? '';

class CrashAfterResumeCommit extends PostgresStore {
  override async withRun<T>(id: string, work: (session: RunSession) => Promise<T>): Promise<T | undefined> {
    return super.withRun(id, async session => {
      const save = session.save.bind(session);
      session.save = async (checkpoint, status, step, extras) => {
        await save(checkpoint, status, step, extras);
        if (status === 'NEEDS_APPROVAL' && checkpoint.result === undefined) {
          writeSync(1, 'FAILPOINT after_resume_commit\n');
          process.kill(process.pid, 'SIGKILL');
        }
      };
      return work(session);
    });
  }
}

const writeRecord = defineTool({
  name: 'write_record',
  description: 'Write a record',
  schema: z.object({ q: z.string() }).strict(),
  sideEffect: true,
  async run() { writeSync(1, 'CHILD_WROTE\n'); return { wrote: true }; },
});
const model: ModelClient = { async *stream() { writeSync(1, 'CHILD_MODEL\n'); yield { text: 'child' }; } };
const app = createSessionsApp({ model, token, store: new CrashAfterResumeCommit(url), tenantId: 'holdfast', tools: [writeRecord] });
const response = await app.fetch(new Request(`http://localhost/v1/sessions/${runId}/resume`, {
  method: 'POST',
  headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
  body: JSON.stringify({ input }),
}));
process.stdout.write(`RESULT ${response.status} ${await response.text()}\n`);
process.exit(0);

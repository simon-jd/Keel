import { writeSync } from 'node:fs';
import { Client } from 'pg';
import { createHarness } from '../src/kernel.js';
import { PostgresStore, type RunSession } from '../src/store.js';
import { buildScenario, type ScenarioName } from './harnessFixtures.js';

const url = process.env.TEST_DATABASE_URL ?? '';
const scenario = process.env.HARNESS_SCENARIO as ScenarioName;
const failpoint = process.env.HARNESS_FAILPOINT;
const runId = process.env.TEST_RUN_ID ?? '';

class FailpointStore extends PostgresStore {
  override async withRun<T>(id: string, work: (session: RunSession) => Promise<T>): Promise<T | undefined> {
    return super.withRun(id, async session => {
      if (!failpoint) return work(session);
      let reserved = false;
      let marked = false;
      const fire = (name: string): void => { writeSync(1, `FAILPOINT ${name}\n`); process.kill(process.pid, 'SIGKILL'); };
      const create = session.createHarnessRun.bind(session);
      const reserve = session.reserveAction.bind(session);
      const mark = session.markAction.bind(session);
      session.createHarnessRun = async (tenantId, checkpoint, info, status, extras) => {
        await create(tenantId, checkpoint, info, status, extras);
        if (failpoint === 'after_create') fire('after_create');
      };
      session.reserveAction = async (checkpoint, key, tool, argsHash, step, extras) => {
        await reserve(checkpoint, key, tool, argsHash, step, extras);
        if (failpoint === 'after_reserve' && !reserved) { reserved = true; fire('after_reserve'); }
        reserved = true;
      };
      session.markAction = async (key, status, result) => {
        if (result === undefined) await mark(key, status);
        else await mark(key, status, result);
        if (failpoint === 'after_mark' && status === 'SUCCEEDED' && !marked) { marked = true; fire('after_mark'); }
        if (failpoint === 'after_mark_failed' && status === 'FAILED' && !marked) { marked = true; fire('after_mark_failed'); }
      };
      return work(session);
    });
  }
}

const client = new Client({ connectionString: url });
await client.connect();
const built = buildScenario(scenario, 'child', client, runId);
const result = await createHarness({ profile: built.profile, store: new FailpointStore(url), model: built.model, tools: built.tools, extensions: built.extensions }).run(runId, built.task);
process.stdout.write(`RESULT ${JSON.stringify(result)}\n`);
await client.end();

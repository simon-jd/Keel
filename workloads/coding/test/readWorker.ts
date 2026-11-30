import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { setTimeout as wait } from 'node:timers/promises';
import { Client, Pool } from 'pg';
import { createEvidenceRegistry } from 'context/evidence';
import { sqlLeaseStore } from 'executor/leases';
import { connectRunner } from 'executor/runnerClient';
import { RunnerExecutor } from 'executor/runnerExecutor';
import type { ToolCall } from 'models/types';
import { AssignmentReceiver, type Publication } from '../../../packages/executor/src/assignment.js';
import { SessionHost } from '../../../packages/executor/src/reconcileHost.js';
import { createCodingLoop } from '../loop.js';

const { publication, sessionId, call } = JSON.parse(await readFile(process.argv[2]!, 'utf8')) as {
  publication: Publication; sessionId: string; call: ToolCall;
};
const { assignment } = publication, { binding, sourceId, profileId } = assignment;
const owner = new AssignmentReceiver(assignment, 'prepare').install(publication);
const connectionString = process.env.HF_CODING_TEST_DB!, db = new Client({ connectionString }), pool = new Pool({ connectionString });
const cfg = JSON.parse(await readFile('/home/postedism/Desktop/holdfast-data/runner-deploy/var/local/runner.json', 'utf8'));
const client = connectRunner({ socketPath: cfg.server.unix_socket,
  protoPath: fileURLToPath(new URL('../../../runner/proto/runner/v1/runner.proto', import.meta.url)) });
const executor = new RunnerExecutor({ client, signingKey: await readFile(cfg.signing_key_file), leases: sqlLeaseStore(pool),
  runner: 'coding-test', policyVersion: 'read-recovery' });
const cold = process.argv[3] === 'restart';
const start = executor.startOperation.bind(executor);
executor.startOperation = async req => {
  // Any second dispatch of the paid operation would invalidate this probe.
  if (cold && /^[a-f0-9]{64}(?:-a\d+)?$/.test(req.operationId)) throw Error('restarted worker dispatched a paid read');
  let op = await start(req);
  if (!cold && req.toolKind === call.name) {
    while (op.status === 'PREPARED' || op.status === 'RUNNING') {
      await wait(25);
      op = (await executor.inspectOperation(binding, req.operationId))!;
    }
    if (op.status !== 'SUCCEEDED' || !op.receiptRef) throw Error('missing read receipt');
    process.kill(process.pid, 'SIGKILL');
  }
  return op;
};
const task = { tenantId: binding.tenantId, input: 'Inspect the fixture.', model: 'local', capabilities: [] };
const { recipe, adapters } = createCodingLoop({ assignment, binding, sessionId, task, recipeVersion: 'read-recovery',
  sourceId, profileId, mode: 'interactive', registry: createEvidenceRegistry(pool),
  reconciliation: { executor, db, owners: new Map([[binding.workspaceId, owner]]), policyVersion: 'read-recovery' },
  profile: { name: 'coding-test', hooks: ['coding-command-approval'], context: 'none', offload: false, subagents: false,
    skills: false, toolLoading: 'eager', systemPrompt: false, promptLayout: 'stable_prefix', budget: { modelCalls: 2, toolCalls: 1 } },
  model: { async *stream(req) {
    if (req.messages.some(m => m.toolCallId === call.id)) yield { text: 'done' };
    else yield { toolCalls: [call] };
  } },
});
const host = new SessionHost({ connectionString, tenantId: binding.tenantId, sessionToken: 'local-test',
  recipes: new Map([['coding', recipe]]), adapters,
  coordinator: { async acquire() { return owner; }, facts: { async inspect() { return { kind: 'unavailable' }; } } } });
try {
  await db.connect();
  await host.start();
  const signal = new AbortController().signal;
  if (cold) await host.sweep(signal);
  else await host.startScheduled(sessionId, task, 'coding', signal);
} finally { await host.close(); client.close(); await pool.end(); await db.end(); }

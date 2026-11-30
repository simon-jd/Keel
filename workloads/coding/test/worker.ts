import { appendFile, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { Client, Pool } from 'pg';
import { createEvidenceRegistry } from 'context/evidence';
import { FakeExecutor } from 'executor/fake';
import { AssignmentReceiver, type Publication } from '../../../packages/executor/src/assignment.js';
import { SessionHost } from '../../../packages/executor/src/reconcileHost.js';
import { createCodingLoop } from '../loop.js';

const [file, mode] = process.argv.slice(2);
const { publication, sessionId, dir } = JSON.parse(await readFile(file!, 'utf8')) as { publication: Publication; sessionId: string; dir: string };
const { assignment } = publication;
const { binding, sourceId, profileId } = assignment;
const owner = new AssignmentReceiver(assignment, 'prepare').install(publication);
const url = process.env.HF_CODING_TEST_DB!, db = new Client({ connectionString: url }), pool = new Pool({ connectionString: url });
await db.connect();
const task = { tenantId: binding.tenantId, input: 'Run the fixture.', model: 'local', capabilities: [] };
const executor = new FakeExecutor({ async execute(req) {
  if (req.toolKind !== 'run_command') throw Error('unexpected tool');
  await appendFile(join(dir, 'effects'), req.operationId + '\n');
  return { stdout: 'command receipt' };
} });
await executor.prepareWorkspace(binding, sourceId, profileId);
const { recipe, adapters } = createCodingLoop({ sessionId, task, recipeVersion: 'cold-test', assignment, binding, sourceId, profileId,
  mode: 'evaluation', sandbox: { binding, profileId, network: 'none', cpus: 1, pids: 64, memoryBytes: 256 << 20, workspaceBytes: 256 << 20 },
  reconciliation: { executor, db, owners: new Map([[binding.workspaceId, owner]]), policyVersion: 'fixture' }, registry: createEvidenceRegistry(pool),
  profile: { name: 'coding-test', hooks: ['coding-command-approval'], context: 'none', offload: false, subagents: false, skills: false,
    toolLoading: 'eager', systemPrompt: false, promptLayout: 'stable_prefix', budget: { modelCalls: 2, toolCalls: 1 } },
  model: { async *stream(req) {
    if (req.messages.some(m => m.toolCallId === 'cmd')) yield { text: 'done' };
    else yield { toolCalls: [{ id: 'cmd', name: 'run_command', args: { command: ['true'] } }] };
  } } });
const host = new SessionHost({ connectionString: url, tenantId: binding.tenantId, sessionToken: 'local-test',
  recipes: new Map([['coding', recipe]]), adapters,
  coordinator: { async acquire() { return owner; }, facts: { async inspect() { return { kind: 'unavailable' }; } } } });
try {
  await host.start();
  const signal = new AbortController().signal;
  if (mode === 'restart') await host.sweep(signal);
  else await host.startScheduled(sessionId, task, 'coding', signal);
} finally {
  await host.close();
  await pool.end();
  await db.end();
}

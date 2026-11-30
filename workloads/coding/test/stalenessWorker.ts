import { promises as fs } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { Client, Pool } from 'pg';
import { createEvidenceRegistry, evidenceHooks } from 'context/evidence';
import { mintGrant } from 'executor/grant';
import { sqlLeaseStore } from 'executor/leases';
import { connectRunner } from 'executor/runnerClient';
import { RunnerExecutor } from 'executor/runnerExecutor';
import { loadProfile } from 'runtime/profiles';
import { AssignmentReceiver, type Publication } from '../../../packages/executor/src/assignment.js';
import { SessionHost } from '../../../packages/executor/src/reconcileHost.js';
import { composeSessions } from '../../../packages/executor/src/sessions.js';
import { createRace } from '../../common/race.js';
import { createCodingLoop } from '../loop.js';

const { publication, dir, baseHash, root, arm } = JSON.parse(await readFile(process.argv[2]!, 'utf8')) as {
  publication: Publication; dir: string; baseHash: string; root: string; arm: string;
};
const mode = process.argv[3];
const cold = mode === 'cold';
// Cut power at the host's atomic receipt publication, after the runner has
// acknowledged its mutation. The parent verifies the remote receipt separately.
if (mode === 'before') {
  const rename = fs.rename;
  fs.rename = async (source, target) => {
    if (target === join(dir, 'race-receipt.json')) process.kill(process.pid, 'SIGKILL');
    await rename(source, target);
  };
  syncBuiltinESMExports();
}
if (mode === 'tear-dispatch-record') {
  const append = fs.appendFile;
  fs.appendFile = async (path, data, options) => {
    if (path === join(dir, 'race-events.jsonl') && typeof data === 'string' && JSON.parse(data).event === 'competitor_dispatch') {
      await append(path, data.slice(0, 12), options);
      process.kill(process.pid, 'SIGKILL');
    }
    await append(path, data, options);
  };
  syncBuiltinESMExports();
}
const { assignment } = publication, { binding, sourceId, profileId } = assignment;
const owner = new AssignmentReceiver(assignment, publication.mode).install(publication);
const connectionString = process.env.HF_CODING_TEST_DB!, db = new Client({ connectionString }), pool = new Pool({ connectionString });
const socketPath = join(dir, 'rpc'), key = await readFile(join(dir, 'key'));
const client = connectRunner({ socketPath, protoPath: join(root, 'runner/proto/runner/v1/runner.proto') });
const policyVersion = 'write-staleness-v1';
const executor = new RunnerExecutor({ client, signingKey: key, leases: sqlLeaseStore(pool), runner: 'coding-test', policyVersion });
const sessionId = binding.runId, path = 'app.py', profile = await loadProfile(arm);
const race = await createRace('file://' + binding.workspaceId + '/' + path, 'ii', { runId: sessionId, dir }, async () => {
  const now = Date.now();
  const capabilityGrant = mintGrant({ ...binding, permissions: ['prepare', 'inspect', 'execute'],
    issuedAt: new Date(now).toISOString(), expiresAt: new Date(now + 60000).toISOString() }, key);
  return { plane: 'runner', binding: { ...binding, capabilityGrant }, socketPath, sourceId, profileId, path, suffix: '\n# competitor\n' };
});
const prepare = executor.prepareWorkspace.bind(executor);
executor.prepareWorkspace = async (...args) => {
  if (!cold && race.receipt) process.kill(process.pid, 'SIGKILL');
  return prepare(...args);
};
const task = { tenantId: binding.tenantId, input: 'Read and edit app.py.', model: 'local', capabilities: [] };
const registry = createEvidenceRegistry(pool);
const { recipe, adapters } = createCodingLoop({ sessionId, task, assignment, binding, profileId, sourceId,
  recipeVersion: 'staleness-cold', mode: 'evaluation', profile, writeStaleness: { profile, race }, registry,
  reconciliation: { executor, db, owners: new Map([[binding.workspaceId, owner]]), policyVersion },
  extensions: [{ name: 'test-guard', hooks: [{ name: 'all-prov', events: ['PreTool'], async run() { return { kind: 'allow' }; } }, ...evidenceHooks(registry)] }],
  model: { async *stream(req) {
    if (!req.messages.some(m => m.toolCallId === 'read')) yield { toolCalls: [{ id: 'read', name: 'read_file', args: { path } }] };
    else if (!req.messages.some(m => m.toolCallId === 'write')) yield { toolCalls: [{ id: 'write', name: 'apply_patch',
      args: { files: [{ path, expected_sha256: baseHash, content: 'agent edit' }] } }] };
    else yield { text: 'done' };
  } },
});
const token = 'local-test';
const host = new SessionHost({ connectionString, tenantId: binding.tenantId, sessionToken: token,
  recipes: new Map([['coding', recipe]]), adapters,
  coordinator: { async acquire() { return owner; }, facts: { async inspect() { return { kind: 'unavailable' }; } } } });
try {
  await db.connect();
  await host.start();
  const signal = new AbortController().signal;
  if (cold) await host.sweep(signal);
  else {
    const pending = await host.startScheduled(sessionId, task, 'coding', signal);
    if (pending.errorCode !== 'APPROVAL_REQUIRED') throw Error('expected approval for patch');
    const { app } = composeSessions(host, () => ({ fetch() { throw Error('unexpected mounted route'); } }));
    await app.fetch(new Request('http://localhost/v1/sessions/' + sessionId + '/resume', { method: 'POST',
      headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' }, body: JSON.stringify({ input: 'Approved' }) }));
  }
} finally { await host.close(); client.close(); await pool.end(); await db.end(); }

import { randomUUID } from 'node:crypto';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, expect, test } from 'vitest';
import { loadAgentDefinitions } from 'agents/definitions';
import { FakeExecutor } from 'executor/fake';
import type { Operation, WorkspaceBinding } from 'executor/types';
import type { ModelClient } from 'models/types';
import { DEFAULT_SAMPLING } from 'runtime/profiles';
import { createFinishReviewer, reviewerSettings } from '../reviewer.js';
import { parseAblationProfile } from '../study/ablation.js';
import { selectFinishVerification } from '../study/finishVerify.js';
import { binding, call, database, scripted } from './support.js';

// The runner reserves log capacity for every run_command and verify of a run
// (at most 32). A finish on a workspace that has not changed since its last
// completed verification is answered from that verification with a read-only
// observation, so repeated finish calls cannot exhaust the run's log capacity
// and leave the episode's verdict unknown (B3.3d dev dry run 20261205, E3).
let db: Awaited<ReturnType<typeof database>>;
beforeAll(async () => { db = await database(); }, 120000);
afterAll(async () => { await db?.close(); });

const root = fileURLToPath(new URL('../../../', import.meta.url));
const agentsDir = fileURLToPath(new URL('../agents/', import.meta.url));

// The fake's verify passes only on the baseline tree, so the candidate written
// before the run fails verification. The fake spawns no processes (its
// run_command fails), so each run_command is followed by an edit of the tree,
// which advances the workspace revision as a real command that writes would.
class EditingExecutor extends FakeExecutor {
  readonly kinds: string[] = [];
  override async startOperation(req: Parameters<FakeExecutor['startOperation']>[0]): Promise<Operation> {
    this.kinds.push(req.toolKind);
    const op = await super.startOperation(req);
    if (req.toolKind === 'run_command') {
      const { revision } = await this.prepareWorkspace(req.binding, 'clamp', 'python-clamp');
      const edit = await super.startOperation({ binding: req.binding, operationId: randomUUID(), expectedRevision: revision,
        toolKind: 'apply_patch', args: { files: { 'limiter.py': 'edited by ' + req.operationId } }, deadlineMs: Date.now() + 20000 });
      expect(edit.status).toBe('SUCCEEDED');
    }
    return op;
  }
}

async function candidate(executor: FakeExecutor, b: WorkspaceBinding) {
  const { revision } = await executor.prepareWorkspace(b, 'clamp', 'python-clamp');
  const op = await executor.startOperation({ binding: b, operationId: randomUUID(), expectedRevision: revision,
    toolKind: 'apply_patch', args: { files: { 'limiter.py': 'candidate' } }, deadlineMs: Date.now() + 20000 });
  expect(op.status).toBe('SUCCEEDED');
}

const output = (host: { seen: { messages: { role: string; toolCallId?: string; content: string }[] }[] }, id: string) =>
  JSON.parse(host.seen.at(-1)!.messages.find(m => m.role === 'tool' && m.toolCallId === id)!.content);

test('a finish on an unchanged workspace repeats the last verification without starting a verify', async () => {
  const b = binding(), executor = new EditingExecutor();
  await candidate(executor, b);
  const host = scripted(db, executor, b, [
    [call('submit-1', 'finish', {})],
    [call('submit-2', 'finish', {})],
    [call('submit-3', 'finish', {})],
    [call('edit', 'run_command', { command: ['true'] })],
    [call('submit-4', 'finish', {})],
  ]);
  expect(await host.run()).toMatchObject({ status: 'DONE' });
  const first = output(host, 'submit-1');
  expect(first).toMatchObject({ verification: { status: 'FAILED' } });
  for (const id of ['submit-2', 'submit-3']) {
    const repeated = output(host, id);
    expect(repeated).toMatchObject({ error: 'CANDIDATE_UNCHANGED' });
    expect(repeated.verification).toEqual(first.verification);
    expect(repeated.submission).toBeUndefined();
  }
  // After the workspace changed, the next finish is verified again.
  const changed = output(host, 'submit-4');
  expect(changed).toMatchObject({ verification: { status: 'FAILED' } });
  expect(changed.verification.operationId).not.toBe(first.verification.operationId);
  expect(changed.verification.workspaceSha256).not.toBe(first.verification.workspaceSha256);
  expect(executor.kinds.filter(kind => kind === 'verify')).toHaveLength(2);
  expect(executor.kinds.filter(kind => kind === 'run_command' || kind === 'verify')).toHaveLength(3);
});

test('the episode verdict reads the repeated verification of the last finish', async () => {
  const b = binding(), executor = new EditingExecutor();
  await candidate(executor, b);
  // The Forge episode host verifies with the target command ({"target": true}).
  const fixture = { sourceId: 'clamp', profileId: 'python-clamp', sourceDigest: createHash('sha256').update('').digest('hex'), verifyTarget: true };
  const host = scripted(db, executor, b, [[call('submit-1', 'finish', {})], [call('submit-2', 'finish', {})]],
    undefined, undefined, undefined, fixture);
  expect(await host.run()).toMatchObject({ status: 'DONE' });
  const first = output(host, 'submit-1');
  const { rows } = await db.pool.query(
    "SELECT result_json->'operation' AS op, result_json->'original'->'args' AS args FROM actions WHERE run_id = $1 AND tool = 'reconcile' AND result_json->'original'->>'toolKind' = 'verify'",
    [b.runId]);
  expect(rows).toHaveLength(1);
  const selected = selectFinishVerification(host.seen.at(-1)!.messages, rows) as { operationId?: string; status?: string } | null;
  expect(selected).toMatchObject({ operationId: first.verification.operationId, status: 'FAILED' });
});

test('E3: a reviewed, unchanged candidate is verified once and later finishes repeat that verification', async () => {
  const b = binding();
  const executor = new FakeExecutor({ execute(req) {
    if (req.toolKind === 'get_diff') return { diff: 'D1' };
    if (req.toolKind === 'verify') throw new Error('target tests failed');
    return { exit_code: 0 };
  } });
  const kinds: string[] = [];
  const start = executor.startOperation.bind(executor);
  executor.startOperation = async req => { kinds.push(req.toolKind); return start(req); };
  const e3 = parseAblationProfile(await readFile(root + 'bench/coding/profiles/E3.json'), 'E3.json');
  const definition = (await loadAgentDefinitions(agentsDir)).find(item => item.name === 'reviewer')!;
  const settings = reviewerSettings(e3.reviewer, { name: definition.name, tools: definition.tools, systemPrompt: definition.systemPrompt,
    sha256: createHash('sha256').update(await readFile(agentsDir + 'reviewer.md')).digest('hex') });
  const model: ModelClient = { async *stream() { yield { text: 'limiter.py keeps the boundary request.', usage: { input: 3, output: 2 } }; } };
  const journal: Record<string, unknown>[] = [];
  const reviewer = createFinishReviewer({ settings, model, sampling: DEFAULT_SAMPLING, modelName: 'local', runId: 'run',
    task: 'Fix the quota boundary.', log: async entry => { journal.push(entry); } });
  const host = scripted(db, executor, b, [
    [call('submit-1', 'finish', {})],
    [call('submit-2', 'finish', {})],
    [call('submit-3', 'finish', {})],
    [call('submit-4', 'finish', {})],
  ], undefined, undefined, undefined, undefined, reviewer);
  expect(await host.run()).toMatchObject({ status: 'DONE' });
  expect(output(host, 'submit-1')).toMatchObject({ error: 'REVIEW_REQUIRED' });
  const verified = output(host, 'submit-2');
  expect(verified).toMatchObject({ verification: { status: 'FAILED' } });
  for (const id of ['submit-3', 'submit-4'])
    expect(output(host, id)).toEqual(expect.objectContaining({ error: 'CANDIDATE_UNCHANGED', verification: verified.verification }));
  expect(kinds.filter(kind => kind === 'verify')).toHaveLength(1);
  expect(reviewer.usage().invocations).toBe(1);
  expect(journal.map(entry => entry.kind)).toEqual(['invocation', 'admit', 'admit', 'admit']);
});

import { createHash, randomUUID } from 'node:crypto';
import { readdir, readFile } from 'node:fs/promises';
import { PostgreSqlContainer } from '@testcontainers/postgresql';
import { Client, Pool } from 'pg';
import type { Study } from '../../common/rereadBeforeWrite.js';
import { createEvidenceRegistry, evidenceHooks } from 'context/evidence';
import type { Executor, WorkspaceBinding } from 'executor/types';
import type { ChatRequest, ModelClient, ToolCall } from 'models/types';
import { createHarness, type HarnessExtension } from 'runtime/kernel';
import { hash, canonical } from 'runtime/actions';
import { AssignmentCoordinator, AssignmentReceiver, type AssignmentRequest, type WorkspaceOwner } from '../../../packages/executor/src/assignment.js';
import { activeEntry, ReconcileStore, type KernelEntry } from '../../../packages/executor/src/reconcileStore.js';
import { installSessionSchema } from '../../../packages/executor/src/sessionSchema.js';
import type { Approval } from 'runtime/types';
import { createCodingWorkload, type FinishReviewer } from '../tools.js';

export async function database() {
  const db = await new PostgreSqlContainer('pgvector/pgvector:0.8.1-pg17')
    .withName('hfdev-b3-1-' + randomUUID()).withResourcesQuota({ memory: 512 << 20, cpu: 1 }).start();
  const pool = new Pool({ connectionString: db.getConnectionUri() });
  const client = new Client({ connectionString: db.getConnectionUri() });
  async function close() { try { await Promise.all([pool.end(), client.end()]); } finally { await db.stop(); } }
  try {
    const dir = new URL('../../../packages/db/migrations/', import.meta.url);
    for (const name of (await readdir(dir)).filter(n => n.endsWith('.up.sql')).sort())
      await pool.query(await readFile(new URL(name, dir), 'utf8'));
    await client.connect();
    await installSessionSchema(db.getConnectionUri());
    return { pool, client, url: db.getConnectionUri(), close };
  } catch (err) { await close(); throw err; }
}

export function binding(): WorkspaceBinding {
  return { tenantId: 'coding', runId: randomUUID(), workspaceId: 'coding-' + randomUUID(), epoch: 1 };
}
export function call(id: string, name: string, args: unknown): ToolCall { return { id, name, args }; }

export const bounded = { network: 'none', cpus: 1, memoryBytes: 256 << 20, pids: 64, workspaceBytes: 256 << 20 };
export interface TestAssignment { owner: WorkspaceOwner; request: AssignmentRequest; limits?: typeof bounded }
/** A deployed fixture other than clamp; sourceDigest is the runner's tree hash of the source. */
export interface Fixture { sourceId: string; profileId: string; sourceDigest: string; verifyTarget?: boolean }
export async function assign(db: Awaited<ReturnType<typeof database>>, b: WorkspaceBinding,
  deployed?: { wire: ConstructorParameters<typeof AssignmentCoordinator>[1]; authority: ConstructorParameters<typeof AssignmentCoordinator>[2]; journalId: string },
  fixture?: Fixture) {
  const sourceDigest = fixture?.sourceDigest ?? (deployed ? '66ee6f4ae415b0735c6eb4d0645f5a8d72d33e7946d0219e319aa9158a375659' : createHash('sha256').update('').digest('hex'));
  const request: AssignmentRequest = { binding: b, runner: 'coding-test', sourceId: fixture?.sourceId ?? 'clamp', profileId: fixture?.profileId ?? 'python-clamp',
    journalId: deployed?.journalId ?? 'a'.repeat(64), sourceDigest, assignmentId: randomUUID(), receiverId: randomUUID(), expectedPriorEpoch: null };
  const fixtureWire = { async prepareWorkspace() {
    return { tenantId: b.tenantId, runId: b.runId, id: b.workspaceId, epoch: b.epoch, sourceId: request.sourceId, profileId: request.profileId,
      revision: 1, baselineSha256: sourceDigest, activeOperationId: '', adopting: false, stopped: false, released: false };
  }, async adoptWorkspace(): Promise<never> { throw Error('unexpected adoption'); } };
  const fixtureAuthority = { async issue() { return { ...b, capabilityGrant: 'fixture' }; }, async completedOrdinary() { return null; } };
  const coordinator = new AssignmentCoordinator(db.client, deployed?.wire ?? fixtureWire, deployed?.authority ?? fixtureAuthority, randomUUID());
  const receiver = new AssignmentReceiver(request, 'prepare');
  await coordinator.schedule(request, 'prepare');
  const publication = await coordinator.publish(request);
  const owner = receiver.install(publication);
  await coordinator.deliver(request, async publication => {
    const { assignmentId, receiverId } = receiver.install(publication);
    return { assignmentId, receiverId };
  });
  return { owner, request, publication };
}

export function scripted(db: Awaited<ReturnType<typeof database>>, executor: Executor, b: WorkspaceBinding,
  turns: ToolCall[][], extra?: HarnessExtension, assignment?: TestAssignment, study?: Study, fixture?: Fixture, reviewer?: FinishReviewer) {
  const sourceId = fixture?.sourceId ?? 'clamp', profileId = fixture?.profileId ?? 'python-clamp';
  const registry = createEvidenceRegistry(db.pool);
  const policyVersion = study ? 'write-staleness-v1' : 'coding-real-v1';
  const seen: ChatRequest[] = [];
  const model: ModelClient = { async *stream(req) {
    const calls = turns[seen.length];
    seen.push(structuredClone(req));
    yield calls ? { toolCalls: calls } : { text: 'done' };
  } };
  const human: Approval[] = [];
  const owners = new Map<string, WorkspaceOwner>();
  const workload = createCodingWorkload({ reconciliation: { executor, db: db.client, owners, policyVersion },
    sessionId: b.runId, binding: b, sourceId, profileId, ...(fixture?.verifyTarget === undefined ? {} : { verifyTarget: fixture.verifyTarget }),
    registry, mode: 'evaluation', sandbox: { ...(assignment?.limits ?? bounded), binding: b, profileId },
    ...(study ? { writeStaleness: study } : {}), ...(reviewer ? { reviewer } : {}), humanApprovals: () => human });
  const extensions: HarnessExtension[] = [workload.extension, ...(extra ? [extra] : []), ...(workload.studyContext ? [workload.studyContext,
    { name: 'test-context', hooks: [...evidenceHooks(registry), { name: 'all-prov', events: ['PreTool'], async run() { return { kind: 'allow' }; } }] } satisfies HarnessExtension] : [])];
  const task = { tenantId: b.tenantId, input: 'Repair the fixture.', model: 'local', capabilities: [] };
  const store = new ReconcileStore(db.url, new Map(workload.adapters.map(({ tool, recovery }) => [tool.name, recovery])));
  const entry: KernelEntry = { runId: b.runId, tenantId: b.tenantId, signal: new AbortController().signal, recipe: 'coding-test', digest: hash(task),
    async enter() {}, async authorization(a, args) {
      if (workload.allowsCommand(a, args) || workload.allowsRead(a, args)) return { kind: 'policy', version: policyVersion };
      return human.some(approved => canonical(a) === canonical(approved)) ? { kind: 'human', decisionId: a.actionKey } : null;
    } };
  const harness = createHarness({ model, store, tools: workload.tools, approvals: workload.approvals, extensions,
    profile: study?.profile ?? { name: 'coding-test', hooks: extensions.flatMap(e => e.hooks?.map(h => h.name) ?? []), context: 'none',
      offload: false, subagents: false, skills: false, toolLoading: 'eager', systemPrompt: false,
      promptLayout: 'stable_prefix', budget: { modelCalls: 12, toolCalls: 16 } } });
  return { registry, seen, human, workload, async run() {
    const { owner } = assignment ?? await assign(db, b);
    owners.set(b.workspaceId, owner);
    await db.pool.query('INSERT INTO executor_enrollments(run_id,tenant_id,recipe,digest,task,assignment_id) VALUES($1,$2,$3,$4,$5,$6)',
      [b.runId, b.tenantId, entry.recipe, entry.digest, task, owner.assignmentId]);
    let result = await activeEntry.run(entry, () => harness.run(b.runId, task));
    // Only these two operator decisions are prearranged by this fixture. Commands need the real hook.
    while (result.errorCode === 'APPROVAL_REQUIRED' && result.approval && ['apply_patch', 'finish'].includes(result.approval.tool)) {
      if (human.some(a => a.actionKey === result.approval!.actionKey)) break;
      human.push(result.approval);
      result = await activeEntry.run(entry, () => harness.resume(b.runId));
    }
    return result;
  } };
}

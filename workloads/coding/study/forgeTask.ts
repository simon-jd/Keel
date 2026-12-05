/**
 * Host for one coding-ablation episode (B3.3d): a Forge task, one E profile,
 * the coding loop in evaluation mode on a fresh runner workspace, `verify` with
 * the target command after `finish`, then release of the workspace.
 *
 * Started by bench/coding/run_forge_tasks.py as
 * `tsx workloads/coding/study/forgeTask.ts --spec <episode-spec.json>`.
 * Everything it writes stays in the episode directory (raw output outside git):
 * transcript.jsonl, reviewer/{transcript,reviewer}.jsonl, checkpoint-usage.json,
 * verification.json, unknown-actions.json and, last, host-result.json.
 */
import { createHash, randomUUID } from 'node:crypto';
import { mkdir, readFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { Client, Pool } from 'pg';
import { loadAgentDefinitions } from 'agents/definitions';
import { createEvidenceRegistry } from 'context/evidence';
import { createPostgresArtifactStore } from 'context/artifacts';
import { contextExtension } from '../../../packages/context/src/tools.js';
import {
  AssignmentCoordinator, AssignmentReceiver, LocalAssignmentAuthority, readJournalIdentity,
  type AssignmentRequest, type WorkspaceOwner,
} from '../../../packages/executor/src/assignment.js';
import { sqlLeaseStore } from '../../../packages/executor/src/leases.js';
import { SessionHost } from '../../../packages/executor/src/reconcileHost.js';
import { connectRunner, type RunnerClient } from '../../../packages/executor/src/runnerClient.js';
import { RunnerExecutor } from '../../../packages/executor/src/runnerExecutor.js';
import { installSessionSchema } from '../../../packages/executor/src/sessionSchema.js';
import { composeSessions } from '../../../packages/executor/src/sessions.js';
import type { WorkspaceBinding } from '../../../packages/executor/src/types.js';
import { createCodingLoop } from '../loop.js';
import { createFinishReviewer, reviewerSettings, type ReviewerUsage } from '../reviewer.js';
import { forgeExpectation, readVerification } from '../verification.js';
import { loadAblationProfile, manifestTask, parseEpisodeSpec, refreshesEvidence, specPath, taskInput, type EpisodeSpec } from './ablation.js';
import { approvalRoundBound, mapOutcome, settleApprovals } from './approvalLoop.js';
import { asOperation, ownedDatabase, resultOf, storedCheckpoint } from './codingTrial.js';
import { selectFinishVerification } from './finishVerify.js';
import { appendJsonl, isoNow, readJson, writeJsonAtomic } from './io.js';
import { trialModel, trialSampling } from './model.js';
import { killDescendants } from './proc.js';
import type { ReleasedWorkspace } from './publish.js';
import { loadScript, scriptedModel, type ScriptTurn } from './scripted.js';
import type { TrialSpec } from './spec.js';

const SESSION_TOKEN = 'coding-ablation-host-token-00000000';
const POLICY = 'coding-ablation-v1';
const REVIEWER_AGENT = 'workloads/coding/agents/reviewer.md';

interface RunnerFile {
  signing_key_file: string;
  journal_path: string;
  profiles: Record<string, { memory_bytes?: number; workspace_quota_bytes?: number; cpus?: number; pids?: number }>;
}

/** host-result.json, written last. The driver turns it and the raw files into the terminal row. */
export interface EpisodeHostResult {
  episode_id: string;
  session_id: string | null;
  status: 'completed' | 'error';
  cause: string | null;
  terminal: string;
  released: ReleasedWorkspace | null;
  reviewer: ReviewerUsage | null;
  started_at: string;
  ended_at: string;
  wall_s: number;
}

function invokedDirectly(): boolean {
  const self = fileURLToPath(import.meta.url);
  return process.argv.some(arg => {
    try { return resolve(arg) === self || pathToFileURL(arg).href === import.meta.url; }
    catch { return false; }
  });
}

/** The model wrapper of the write-staleness hosts, pointed at another directory and script. */
async function episodeModel(spec: EpisodeSpec, dir: string, signal: AbortSignal, turnsKey: 'turns' | 'reviewer_turns') {
  const view = { model: spec.model, gate: turnsKey === 'turns' ? spec.gate : null, trial_dir: dir } as unknown as TrialSpec;
  if (spec.model.kind === 'scripted' && turnsKey === 'reviewer_turns') {
    const body = await readJson(spec.model.script!) as { reviewer_turns?: unknown };
    if (!Array.isArray(body.reviewer_turns)) throw new Error('scripted reviewer requires reviewer_turns');
    return scriptedModel({ turns: body.reviewer_turns as ScriptTurn[], gate: null, trialDir: dir, hostSignal: signal, onRun: () => undefined });
  }
  if (spec.model.kind === 'scripted') {
    return scriptedModel({ turns: await loadScript(spec.model.script!), gate: spec.gate, trialDir: dir, hostSignal: signal, onRun: () => undefined });
  }
  return trialModel(view, signal, () => undefined);
}

async function main(): Promise<void> {
  const spec = parseEpisodeSpec(JSON.parse(await readFile(specPath(process.argv), 'utf8')));
  const forge = spec.forge;
  const repo = fileURLToPath(new URL('../../..', import.meta.url));
  const dir = spec.episode_dir;
  await mkdir(dir, { recursive: true });
  const started = Date.now();
  const startedAt = isoNow();
  const hostAbort = new AbortController();
  let sigterm = false;
  let published = false;
  let sessionHost: SessionHost | undefined;
  let runner: RunnerClient | undefined;
  let pool: Pool | undefined;
  let client: Client | undefined;
  let assigned = false;
  let database: ReturnType<typeof ownedDatabase> | undefined;
  let reviewerUsage: (() => ReviewerUsage) | undefined;
  const binding: WorkspaceBinding = { tenantId: forge.tenant, runId: spec.run_id, workspaceId: forge.workspace_id, epoch: 1 };

  const publish = async (body: Omit<EpisodeHostResult, 'episode_id' | 'reviewer' | 'started_at' | 'ended_at' | 'wall_s'>, code: number) => {
    if (published) return;
    published = true;
    await writeJsonAtomic(join(dir, 'host-result.json'), {
      episode_id: spec.episode_id, ...body, reviewer: reviewerUsage ? reviewerUsage() : null,
      started_at: startedAt, ended_at: isoNow(), wall_s: (Date.now() - started) / 1000,
    } satisfies EpisodeHostResult);
    await Promise.race([
      (async () => {
        await sessionHost?.close().catch(() => undefined);
        runner?.close();
        await client?.end().catch(() => undefined);
        await pool?.end().catch(() => undefined);
        await database?.stop();
      })(),
      new Promise(resolveStop => setTimeout(resolveStop, 8000)),
    ]);
    await killDescendants();
    process.exit(code);
  };

  let releaseFlight: Promise<ReleasedWorkspace | null> | undefined;
  let releaseForTerm: (() => Promise<ReleasedWorkspace | null>) | undefined;
  process.once('SIGTERM', () => {
    sigterm = true;
    hostAbort.abort();
    void releaseForTerm?.();
    setTimeout(() => {
      void (releaseFlight ?? Promise.resolve(null)).then(released => publish({
        session_id: spec.run_id, status: 'error', cause: 'episode host received SIGTERM', terminal: 'timeout', released,
      }, 1));
    }, 15_000);
    void sessionHost?.abort(spec.run_id).catch(() => undefined);
  });

  try {
    const loaded = await loadAblationProfile(spec.profile_path);
    if (loaded.sha256 !== spec.profile_sha256 || loaded.profile.name !== spec.profile) throw new Error('profile sha256 mismatch');
    const profile = loaded.profile;
    const manifestBytes = await readFile(forge.manifest);
    if (createHash('sha256').update(manifestBytes).digest('hex') !== forge.manifest_sha256) throw new Error('forge manifest sha256 mismatch');
    const input = taskInput(manifestTask(JSON.parse(manifestBytes.toString('utf8')), spec.task, spec.split));
    database = ownedDatabase(repo, dir, forge.database_name);
    const url = await database.url;
    pool = new Pool({ connectionString: url, connectionTimeoutMillis: 5000, max: 8 });
    pool.on('error', () => undefined);
    client = new Client({ connectionString: url });
    await client.connect();
    await installSessionSchema(url);
    const fixtures = JSON.parse(await readFile(forge.fixtures, 'utf8')) as { tasks?: { task_id?: string; split?: string; source_id?: string; profile_id?: string }[] };
    const fixture = fixtures.tasks?.find(item => item.task_id === spec.task);
    const sourceId = fixture?.source_id;
    const profileId = fixture?.profile_id;
    if (!sourceId || !profileId || fixture?.split !== spec.split) throw new Error('fixture task is not registered');
    const index = JSON.parse(await readFile(join(forge.private_tests, '..', '..', 'index.json'), 'utf8')) as { tasks?: Record<string, { source_tree_sha256?: string }> };
    const sourceDigest = index.tasks?.[spec.task]?.source_tree_sha256;
    if (!sourceDigest || !/^[0-9a-f]{64}$/.test(sourceDigest)) throw new Error('fixture source digest missing');
    const runnerFile = JSON.parse(await readFile(forge.runner_json, 'utf8')) as RunnerFile;
    const limits = runnerFile.profiles[profileId];
    const cpus = limits?.cpus, memoryBytes = limits?.memory_bytes, workspaceBytes = limits?.workspace_quota_bytes, pids = limits?.pids;
    if (cpus === undefined || memoryBytes === undefined || workspaceBytes === undefined || pids === undefined
      || !Number.isFinite(cpus) || !Number.isSafeInteger(memoryBytes) || !Number.isSafeInteger(workspaceBytes) || !Number.isSafeInteger(pids)) {
      throw new Error('runner profile limits missing');
    }
    const signingKey = await readFile(runnerFile.signing_key_file);
    const journalId = await readJournalIdentity(runnerFile.journal_path);
    runner = connectRunner({ socketPath: forge.socket, protoPath: join(repo, 'runner/proto/runner/v1/runner.proto') });
    const authority = new LocalAssignmentAuthority(runnerFile.journal_path, journalId, signingKey);
    const leases = sqlLeaseStore(pool);
    const executor = new RunnerExecutor({ client: runner, signingKey, leases, runner: 'coding-test', policyVersion: POLICY });
    const request: AssignmentRequest = {
      binding, runner: 'coding-test', sourceId, profileId,
      journalId, sourceDigest, assignmentId: randomUUID(), receiverId: randomUUID(), expectedPriorEpoch: null,
    };
    const coordinator = new AssignmentCoordinator(client, runner, authority, randomUUID());
    const receiver = new AssignmentReceiver(request, 'prepare');
    await coordinator.schedule(request, 'prepare');
    const publication = await coordinator.publish(request);
    const owner = receiver.install(publication);
    await coordinator.deliver(request, async delivered => {
      const installed = receiver.install(delivered);
      return { assignmentId: installed.assignmentId, receiverId: installed.receiverId };
    });
    assigned = true;
    const owners = new Map<string, WorkspaceOwner>([[binding.workspaceId, owner]]);
    const model = await episodeModel(spec, dir, hostAbort.signal, 'turns');
    const sampling = trialSampling({ model: spec.model } as unknown as TrialSpec);
    const registry = createEvidenceRegistry(pool);
    const task = { tenantId: forge.tenant, input, model: 'local', capabilities: [] as string[] };
    const context = contextExtension({
      store: createPostgresArtifactStore(url), mode: profile.context, offload: profile.offload, evidence: registry,
    }, model);
    let reviewer: ReturnType<typeof createFinishReviewer> | undefined;
    if (profile.subagents) {
      const raw = loaded.reviewer as { agent?: unknown } | null;
      if (raw?.agent !== REVIEWER_AGENT) throw new Error('reviewer agent path mismatch');
      const agentBytes = await readFile(join(repo, REVIEWER_AGENT));
      const definition = (await loadAgentDefinitions(join(repo, 'workloads/coding/agents'))).find(item => item.name === 'reviewer');
      if (!definition) throw new Error('reviewer agent definition missing');
      const settings = reviewerSettings(raw, { name: definition.name, tools: definition.tools, systemPrompt: definition.systemPrompt,
        sha256: createHash('sha256').update(agentBytes).digest('hex') });
      const reviewerDir = join(dir, 'reviewer');
      await mkdir(reviewerDir, { recursive: true });
      reviewer = createFinishReviewer({ settings, model: await episodeModel(spec, reviewerDir, hostAbort.signal, 'reviewer_turns'),
        sampling, modelName: task.model, runId: spec.run_id, task: input,
        log: entry => appendJsonl(join(reviewerDir, 'reviewer.jsonl'), entry) });
      reviewerUsage = () => reviewer!.usage();
    }
    const { recipe, adapters } = createCodingLoop({
      assignment: request, task, recipeVersion: POLICY, profile, model, sampling,
      extensions: [context], binding, sessionId: spec.run_id,
      sourceId, profileId, mode: 'evaluation', registry,
      reconciliation: { executor, db: client, owners, policyVersion: POLICY },
      sandbox: { binding, profileId, network: 'none', cpus, memoryBytes, workspaceBytes, pids },
      verifyTarget: true, refreshEvidence: refreshesEvidence(profile),
      ...(reviewer ? { reviewer } : {}),
    });
    sessionHost = new SessionHost({
      connectionString: url, tenantId: forge.tenant, sessionToken: SESSION_TOKEN,
      recipes: new Map([['coding', recipe]]), adapters,
      coordinator: { async acquire() { return owner; }, facts: { async inspect() { return { kind: 'unavailable' }; } } },
    });
    const { app } = composeSessions(sessionHost, () => ({ fetch() { throw new Error('unexpected mounted route'); } }));
    const release = (): Promise<ReleasedWorkspace | null> => {
      releaseFlight ??= (async (): Promise<ReleasedWorkspace | null> => {
        if (!assigned) return null;
        const row = await leases.get(binding.workspaceId);
        let epoch = row?.epoch ?? null;
        if (epoch === null) {
          await leases.insert({
            workspaceId: binding.workspaceId, tenantId: binding.tenantId, runId: binding.runId,
            runner: 'coding-test', epoch: 1, leaseUntil: new Date(Date.now() + 180_000),
          });
          epoch = 1;
        }
        await executor.releaseWorkspace({ ...binding, epoch });
        return { workspace_id: binding.workspaceId, epoch };
      })().catch(() => null);
      return releaseFlight;
    };
    releaseForTerm = release;
    await sessionHost.start();
    if (sigterm) throw new Error('episode host received SIGTERM');
    const outcome = await sessionHost.startScheduled(spec.run_id, task, 'coding', hostAbort.signal);
    if (!pool) throw new Error('session database is not open');
    const sessionPool = pool;
    const decided = await settleApprovals({
      state: {
        ...(outcome.status === undefined ? {} : { status: outcome.status }),
        ...(outcome.errorCode === undefined ? {} : { errorCode: outcome.errorCode }),
      },
      bound: approvalRoundBound(spec.budget),
      maxBusyMs: 120_000,
      sigterm: () => sigterm,
      resume: () => app.fetch(new Request('http://127.0.0.1/v1/sessions/' + spec.run_id + '/resume', {
        method: 'POST',
        headers: { authorization: 'Bearer ' + SESSION_TOKEN, 'content-type': 'application/json' },
        body: JSON.stringify({ input: 'Approved' }),
      })),
      readState: async () => resultOf(await storedCheckpoint(sessionPool, spec.run_id)),
    });
    const checkpoint = await storedCheckpoint(pool, spec.run_id);
    const settled = resultOf(checkpoint);
    const status = sigterm ? 'FAILED' : settled.status ?? decided.status;
    const errorCode = settled.errorCode ?? decided.errorCode;
    await writeJsonAtomic(join(dir, 'checkpoint-usage.json'), {
      used: checkpoint?.used ?? null, limits: checkpoint?.limits ?? null, result: checkpoint?.result ?? null,
    });
    const verification: { verdict: 'passed' | 'failed' | 'unverified'; operation_id: string | null; receipt: string | null;
      workspace_sha256: string | null; reasons: string[] } = { verdict: 'unverified', operation_id: null, receipt: null, workspace_sha256: null, reasons: [] };
    if (!sigterm) {
      try {
        const verifyRows = await pool.query<{ op: unknown; args: unknown }>(
          "SELECT result_json->'operation' AS op, result_json->'original'->'args' AS args FROM actions WHERE run_id = $1 AND tool = 'reconcile' AND result_json->'original'->>'toolKind' = 'verify'",
          [spec.run_id],
        );
        const messages = Array.isArray(checkpoint?.messages) ? checkpoint.messages as Parameters<typeof selectFinishVerification>[0] : [];
        const operation = asOperation(selectFinishVerification(messages, verifyRows.rows));
        if (operation) {
          const verdict = await readVerification(executor, binding, operation, await forgeExpectation(forge.private_tests, 'target'));
          verification.verdict = verdict.verdict === 'verified' ? 'passed' : verdict.verdict === 'failed' ? 'failed' : 'unverified';
          verification.operation_id = operation.operationId;
          verification.receipt = operation.receiptRef ?? null;
          verification.workspace_sha256 = operation.afterSha256 ?? null;
          verification.reasons = verdict.reasons;
        } else {
          verification.reasons = ['no finish verification'];
        }
      } catch (error) {
        verification.verdict = 'unverified';
        verification.reasons = ['verification unreadable: ' + (error instanceof Error ? error.message : String(error))];
      }
      const unknown = await pool.query<{ action_key: string; tool: string }>(
        "SELECT action_key, tool FROM actions WHERE run_id = $1 AND status = 'UNKNOWN' ORDER BY action_key", [spec.run_id]);
      await writeJsonAtomic(join(dir, 'unknown-actions.json'), unknown.rows);
    }
    await writeJsonAtomic(join(dir, 'verification.json'), verification);
    const released = await release();
    const mapped = mapOutcome(spec, status, errorCode, sigterm, checkpoint);
    await publish({ session_id: spec.run_id, status: mapped.status, cause: mapped.cause, terminal: mapped.terminal, released },
      sigterm || (assigned && released === null) ? 1 : mapped.exit);
  } catch (error) {
    const cause = sigterm ? 'episode host received SIGTERM' : (error instanceof Error ? error.message : String(error));
    process.stderr.write(cause + '\n');
    const released = await (releaseForTerm?.() ?? Promise.resolve(null));
    await publish({ session_id: spec.run_id, status: 'error', cause, terminal: sigterm ? 'timeout' : 'error', released }, 1);
  }
}

if (invokedDirectly()) {
  void main().catch(error => {
    console.error(error instanceof Error ? error.stack ?? error.message : error);
    process.exit(1);
  });
}

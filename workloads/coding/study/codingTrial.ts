import { spawn, type ChildProcess } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { Client, Pool } from 'pg';
import { join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createEvidenceRegistry } from 'context/evidence';
import { createPostgresArtifactStore } from 'context/artifacts';
import type { Hook } from 'runtime/hooks';
import type { HarnessExtension } from 'runtime/kernel';
import { actionKey, hash } from 'runtime/actions';
import { loadProfile } from 'runtime/profiles';
import type { Approval } from 'runtime/types';
import { contextExtension } from '../../../packages/context/src/tools.js';
import {
  AssignmentCoordinator, AssignmentReceiver, LocalAssignmentAuthority, readJournalIdentity,
  type AssignmentRequest, type WorkspaceOwner,
} from '../../../packages/executor/src/assignment.js';
import { mintGrant } from '../../../packages/executor/src/grant.js';
import { sqlLeaseStore } from '../../../packages/executor/src/leases.js';
import { SessionHost } from '../../../packages/executor/src/reconcileHost.js';
import { connectRunner, type RunnerClient } from '../../../packages/executor/src/runnerClient.js';
import { formatGoTime, RunnerExecutor } from '../../../packages/executor/src/runnerExecutor.js';
import { installSessionSchema } from '../../../packages/executor/src/sessionSchema.js';
import { composeSessions } from '../../../packages/executor/src/sessions.js';
import type { Operation, WorkspaceBinding } from '../../../packages/executor/src/types.js';
import { guardHooks } from '../../../packages/hooks/src/builtin/guard.js';
import { forcedCompaction } from '../../common/forcedCompaction.js';
import { createRace } from '../../common/race.js';
import { createCodingLoop } from '../loop.js';
import { forgeExpectation, readVerification } from '../verification.js';
import { approvalRoundBound, mapOutcome, settleApprovals, type ApprovalBudget, type ResumeReply } from './approvalLoop.js';
import { fileContent, finalOutcome } from './finalRead.js';
import { selectFinishVerification } from './finishVerify.js';
import { isoNow, readJson, readJsonl } from './io.js';
import { trialModel, trialSampling } from './model.js';
import { killDescendants } from './proc.js';
import { publishHostFiles, type HostResultBody, type ReleasedWorkspace } from './publish.js';
import {
  assembleScoreInput, attachTranscriptUsage, emptyUsage, errorPathReceipt, eventsFromTranscript, readForcedCompaction, receiptFromRace, stampCompetitor,
  usageFromCheckpoint, type CodingScoreParts, type EvidenceLike, type ScoreInput,
} from './score.js';
import { parseTrialSpec, specPathFromArgv } from './spec.js';

const SESSION_TOKEN = 'coding-trial-host-token-0000000000';
const POLICY = 'write-staleness-v1';
const DB_OWNER = `import sys
sys.path.insert(0, sys.argv[1])
from stack import Database
name = sys.argv[2]
db = Database(name)
try:
    print(db.start(), flush=True)
    sys.stdin.read()
finally:
    db.stop()
`;

export interface LoopResult {
  status?: string;
  errorCode?: string;
  approval?: Approval;
}

interface RunnerFile {
  signing_key_file: string;
  journal_path: string;
  profiles: Record<string, { memory_bytes?: number; workspace_quota_bytes?: number; cpus?: number; pids?: number }>;
}

function invokedDirectly(): boolean {
  const self = fileURLToPath(import.meta.url);
  return process.argv.some(arg => {
    try { return resolve(arg) === self || pathToFileURL(arg).href === import.meta.url; }
    catch { return false; }
  });
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : null;
}

function studyGuard(tools: { name: string; sideEffect: boolean }[], tenantId: string, runId: string, trusted: string): {
  hooks: Hook[];
  approvals: Approval[];
  asked: { current: Approval | null };
} {
  const approvals: Approval[] = [];
  const asked: { current: Approval | null } = { current: null };
  let allowed = 0;
  const names = tools.map(tool => tool.name);
  const produced = guardHooks('all-prov', {
    taskHash: hash(trusted),
    capabilities: names,
    plan: names,
    tools: Object.fromEntries(tools.map(tool => [tool.name, { sideEffect: tool.sideEffect }])),
    tenantId,
    runId,
    approvals,
    trustedText: trusted,
  } as Parameters<typeof guardHooks>[1]);
  const decision = produced[0];
  const audit = produced[1];
  if (!decision || !audit) throw new Error('guard hooks missing');
  const hook: Hook = {
    name: decision.name,
    events: decision.events,
    async run(ctx, payload) {
      const verdict = await decision.run(ctx, payload);
      const body = asRecord(payload);
      if (ctx.event === 'PreTool' && body?.internal !== true && typeof body?.name === 'string') {
        if (verdict.kind === 'allow') allowed += 1;
        if (verdict.kind === 'ask') {
          asked.current = {
            tenantId, runId, tool: body.name, argsHash: hash(body.args),
            actionKey: actionKey(runId, allowed, body.name, body.args),
          };
        }
      }
      return verdict;
    },
  };
  return { hooks: [hook, audit], approvals, asked };
}

export function ownedDatabase(repo: string, trialDir: string, name: string): { url: Promise<string>; stop(): Promise<void> } {
  const script = join(trialDir, 'db-owner.py');
  const childPromise = writeFile(script, DB_OWNER, { mode: 0o600 }).then(() => spawn('/usr/bin/python3', ['-I', script, join(repo, 'bench/saas-long'), name], {
    cwd: repo,
    stdio: ['pipe', 'pipe', 'pipe'],
  }));
  let child: ChildProcess | undefined;
  const url = (async () => {
    child = await childPromise;
    let buffer = '';
    const stderr: Buffer[] = [];
    child.stderr?.on('data', chunk => stderr.push(Buffer.from(chunk)));
    return await new Promise<string>((resolveUrl, reject) => {
      const fail = (error: Error) => reject(error);
      child?.once('error', fail);
      child?.once('exit', code => fail(new Error('database owner exited ' + code + ' ' + Buffer.concat(stderr).toString('utf8').slice(-500))));
      child?.stdout?.on('data', chunk => {
        buffer += Buffer.from(chunk).toString('utf8');
        const newline = buffer.indexOf('\n');
        if (newline < 0) return;
        const line = buffer.slice(0, newline).trim();
        child?.stdout?.removeAllListeners('data');
        child?.removeListener('exit', fail);
        if (!line.startsWith('postgresql://')) {
          reject(new Error('database owner returned ' + line));
          return;
        }
        resolveUrl(line);
      });
    });
  })();
  return {
    url,
    async stop() {
      const proc = child ?? await childPromise.catch(() => undefined);
      if (!proc || proc.exitCode !== null) return;
      proc.stdin?.end();
      await Promise.race([
        new Promise(resolveStop => proc.once('exit', resolveStop)),
        new Promise(resolveStop => setTimeout(resolveStop, 8000)),
      ]);
    },
  };
}

export async function storedCheckpoint(pool: Pool, runId: string): Promise<Record<string, unknown> | null> {
  const rows = await pool.query<{ budget_json: Record<string, unknown> }>('SELECT budget_json FROM runs WHERE id = $1', [runId]);
  return rows.rows[0]?.budget_json ?? null;
}

export function resultOf(checkpoint: Record<string, unknown> | null): LoopResult {
  const result = asRecord(checkpoint?.result);
  if (!result) return {};
  return {
    ...(typeof result.status === 'string' ? { status: result.status } : {}),
    ...(typeof result.errorCode === 'string' ? { errorCode: result.errorCode } : {}),
  };
}

export async function settleCodingRun(options: {
  outcome: LoopResult;
  budget: ApprovalBudget;
  sigterm: () => boolean;
  beforeResume?: () => void;
  resume: () => Promise<ResumeReply>;
  readCheckpoint: () => Promise<Record<string, unknown> | null>;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
}): Promise<{ status: string | undefined; errorCode: string | undefined; checkpoint: Record<string, unknown> | null }> {
  // The round limit stays the trial budget: one round per tool call and one per model call.
  const spec = { budget: options.budget };
  const decided = await settleApprovals({
    state: {
      ...(options.outcome.status === undefined ? {} : { status: options.outcome.status }),
      ...(options.outcome.errorCode === undefined ? {} : { errorCode: options.outcome.errorCode }),
    },
    bound: approvalRoundBound(spec.budget),
    maxBusyMs: 120_000,
    sigterm: options.sigterm,
    ...(options.beforeResume ? { beforeResume: options.beforeResume } : {}),
    ...(options.sleep ? { sleep: options.sleep } : {}),
    ...(options.now ? { now: options.now } : {}),
    resume: options.resume,
    readState: async () => resultOf(await options.readCheckpoint()),
  });
  const checkpoint = await options.readCheckpoint();
  const settled = resultOf(checkpoint);
  return {
    status: options.sigterm() ? 'FAILED' : settled.status ?? decided.status,
    errorCode: settled.errorCode ?? decided.errorCode,
    checkpoint,
  };
}

export function asOperation(value: unknown): Operation | null {
  const body = asRecord(value);
  if (!body || typeof body.operationId !== 'string' || typeof body.status !== 'string') return null;
  return body as unknown as Operation;
}

async function main(): Promise<void> {
  const spec = parseTrialSpec(JSON.parse(await readFile(specPathFromArgv(process.argv), 'utf8')));
  if (spec.scenario !== 'coding' || !spec.coding) throw new Error('invalid trial spec: coding');
  const coding = spec.coding;
  const repo = fileURLToPath(new URL('../../..', import.meta.url));
  await mkdir(spec.trial_dir, { recursive: true });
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
  const binding: WorkspaceBinding = { tenantId: coding.tenant, runId: coding.run_id, workspaceId: coding.workspace_id, epoch: 1 };

  const resource = 'file://' + binding.workspaceId + '/' + coding.path.split('/').map(encodeURIComponent).join('/');
  let forcedMessages: readonly { toolCallId?: string }[] | undefined;
  const blank = async (cause: string, terminal: string): Promise<ScoreInput> => {
    let receipt = null;
    try {
      receipt = await errorPathReceipt([join(spec.trial_dir, coding.run_id)], spec.timing, null);
    } catch (error) {
      process.stderr.write(`race receipt unreadable: ${error instanceof Error ? error.message : String(error)}\n`);
      receipt = null;
    }
    const compacted = (await readForcedCompaction([join(spec.trial_dir, coding.run_id)]))?.messages;
    forcedMessages = compacted;
    const messages = attachTranscriptUsage([], await readJsonl(join(spec.trial_dir, 'transcript.jsonl')), ...(compacted ? [compacted] : []));
    const race = await readJsonl(join(spec.trial_dir, coding.run_id, 'race-events.jsonl'));
    const events = eventsFromTranscript(messages, [], race, resource, coding.path, new Map());
    return assembleScoreInput({
      trial_id: spec.trial_id, scenario: 'coding', arm: spec.arm, timing: spec.timing,
      status: 'error', cause, terminal, receipt, saas: null,
      coding: { verification: 'unverified', suffix: coding.suffix, original_sha256: coding.original_sha256, agent_patch_applied: false },
      events, usage: emptyUsage(), wall_s: (Date.now() - started) / 1000, started_at: startedAt, ended_at: isoNow(),
    });
  };

  const publish = async (score: ScoreInput, result: HostResultBody, code: number): Promise<void> => {
    if (published) return;
    published = true;
    await publishHostFiles(spec.trial_dir, score, result, ...(forcedMessages ? [forcedMessages] : []));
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
      void (releaseFlight ?? Promise.resolve(null)).then(async released => publish(await blank('trial host received SIGTERM', 'timeout'), {
        trial_id: spec.trial_id, session_id: coding.run_id, status: 'error', cause: 'trial host received SIGTERM',
        terminal: 'timeout', released, score_input: 'score-input.json',
      }, 1));
    }, 15_000);
    void sessionHost?.abort(coding.run_id).catch(() => undefined);
  });

  try {
    const profile = await loadProfile(spec.arm);
    const profileSha = createHash('sha256').update(await readFile(spec.profile_path)).digest('hex');
    if (profileSha !== spec.profile_sha256 || profileSha !== profile.sha256) throw new Error('profile sha256 mismatch');
    database = ownedDatabase(repo, spec.trial_dir, coding.database_name);
    const url = await database.url;
    pool = new Pool({ connectionString: url, connectionTimeoutMillis: 5000, max: 8 });
    pool.on('error', () => undefined);
    client = new Client({ connectionString: url });
    await client.connect();
    await installSessionSchema(url);
    const fixtures = JSON.parse(await readFile(coding.fixtures, 'utf8')) as { tasks?: { task_id?: string; source_id?: string; profile_id?: string }[] };
    const fixture = fixtures.tasks?.find(item => item.task_id === coding.task_id);
    const sourceId = fixture?.source_id;
    const profileId = fixture?.profile_id;
    if (!sourceId || !profileId) throw new Error('fixture task is not registered');
    const indexPath = join(coding.private_tests, '..', '..', 'index.json');
    const index = JSON.parse(await readFile(indexPath, 'utf8')) as { tasks?: Record<string, { source_tree_sha256?: string }> };
    const sourceDigest = index.tasks?.[coding.task_id]?.source_tree_sha256;
    if (!sourceDigest || !/^[0-9a-f]{64}$/.test(sourceDigest)) throw new Error('fixture source digest missing');
    const runnerFile = JSON.parse(await readFile(coding.runner_json, 'utf8')) as RunnerFile;
    const limits = runnerFile.profiles[profileId];
    const cpus = limits?.cpus;
    const memoryBytes = limits?.memory_bytes;
    const workspaceBytes = limits?.workspace_quota_bytes;
    const pids = limits?.pids;
    if (cpus === undefined || memoryBytes === undefined || workspaceBytes === undefined || pids === undefined
      || !Number.isFinite(cpus) || !Number.isSafeInteger(memoryBytes) || !Number.isSafeInteger(workspaceBytes) || !Number.isSafeInteger(pids)) {
      throw new Error('runner profile limits missing');
    }
    const signingKey = await readFile(runnerFile.signing_key_file);
    const journalId = await readJournalIdentity(runnerFile.journal_path);
    runner = connectRunner({ socketPath: coding.socket, protoPath: join(repo, 'runner/proto/runner/v1/runner.proto') });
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
    const race = await createRace(resource, spec.timing, { runId: coding.run_id, dir: join(spec.trial_dir, spec.run_id) }, async () => {
      const since = new Date();
      const until = new Date(since.getTime() + 120_000);
      return {
        plane: 'runner',
        socketPath: coding.socket,
        binding: {
          ...binding,
          capabilityGrant: mintGrant({
            ...binding, permissions: ['prepare', 'inspect', 'execute'],
            issuedAt: formatGoTime(since), expiresAt: formatGoTime(until),
          }, signingKey),
        },
        sourceId, profileId, path: coding.path, suffix: coding.suffix,
      };
    });
    const model = await trialModel(spec, hostAbort.signal, () => undefined);
    const registry = createEvidenceRegistry(pool);
    const task = {
      tenantId: coding.tenant,
      input: `Read ${coding.path}. Fix the bug in that file and finish. Do not search outside the workspace.`,
      model: 'local',
      capabilities: [] as string[],
    };
    const guardExtension: HarnessExtension = { name: 'guard', hooks: [] };
    const requestCompaction = spec.timing === 'iii' ? forcedCompaction({ race, registry, runId: coding.run_id }) : undefined;
    const context = contextExtension({
      store: createPostgresArtifactStore(url), mode: profile.context, offload: profile.offload, evidence: registry,
      ...(requestCompaction ? { requestCompaction } : {}),
    }, model);
    const { recipe, adapters } = createCodingLoop({
      assignment: request, task, recipeVersion: POLICY, profile, model, sampling: trialSampling(spec),
      extensions: [context, guardExtension], binding, sessionId: coding.run_id,
      sourceId, profileId, mode: 'evaluation', registry,
      reconciliation: { executor, db: client, owners, policyVersion: POLICY },
      sandbox: {
        binding, profileId, network: 'none', cpus,
        memoryBytes, workspaceBytes, pids,
      },
      verifyTarget: true, refreshEvidence: true, writeStaleness: { profile, race },
    });
    const guard = studyGuard(adapters.map(pair => ({ name: pair.tool.name, sideEffect: pair.tool.sideEffect })), coding.tenant, coding.run_id, task.input);
    guardExtension.hooks = guard.hooks;
    sessionHost = new SessionHost({
      connectionString: url, tenantId: coding.tenant, sessionToken: SESSION_TOKEN,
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
    if (sigterm) throw new Error('trial host received SIGTERM');
    const outcome = await sessionHost.startScheduled(coding.run_id, task, 'coding', AbortSignal.any([hostAbort.signal]));
    if (!pool) throw new Error('session database is not open');
    const sessionPool = pool;
    const settledRun = await settleCodingRun({
      outcome,
      budget: spec.budget,
      sigterm: () => sigterm,
      beforeResume() {
        const ask = guard.asked.current;
        if (ask && !guard.approvals.some(item => item.actionKey === ask.actionKey)) guard.approvals.push(ask);
      },
      resume: () => app.fetch(new Request('http://127.0.0.1/v1/sessions/' + coding.run_id + '/resume', {
        method: 'POST',
        headers: { authorization: 'Bearer ' + SESSION_TOKEN, 'content-type': 'application/json' },
        body: JSON.stringify({ input: 'Approved' }),
      })),
      readCheckpoint: () => storedCheckpoint(sessionPool, coding.run_id),
    });
    const status = settledRun.status;
    const errorCode = settledRun.errorCode;
    const checkpoint = settledRun.checkpoint;
    let content: string | null = null;
    let readError: unknown = null;
    let verification: CodingScoreParts['verification'] = 'unverified';
    const rawMessages = Array.isArray(checkpoint?.messages) ? checkpoint.messages as { role?: string; content?: string; toolCallId?: string; toolCalls?: { id?: string; name?: string; args?: unknown }[] }[] : [];
    const compacted = (await readForcedCompaction([join(spec.trial_dir, spec.run_id)]))?.messages;
    forcedMessages = compacted;
    const messages = attachTranscriptUsage(rawMessages, await readJsonl(join(spec.trial_dir, 'transcript.jsonl')), ...(compacted ? [compacted] : []));
    if (!sigterm) {
      try { content = await fileContent(executor, binding, sourceId, profileId, coding.path); }
      catch (error) {
        readError = error;
        writeHostError(error);
      }
      try {
        const verifyRows = await pool.query<{ op: unknown; args: unknown }>(
          "SELECT result_json->'operation' AS op, result_json->'original'->'args' AS args FROM actions WHERE run_id = $1 AND tool = 'reconcile' AND result_json->'original'->>'toolKind' = 'verify'",
          [coding.run_id],
        );
        const operation = asOperation(selectFinishVerification(messages, verifyRows.rows));
        if (operation) {
          const verdict = await readVerification(executor, binding, operation, await forgeExpectation(coding.private_tests, 'target'));
          verification = verdict.verdict === 'verified' ? 'passed' : verdict.verdict === 'failed' ? 'failed' : 'unverified';
        }
      } catch (error) {
        writeHostError(error);
        verification = 'unverified';
      }
    }
    const released = await release();
    const releaseFailed = assigned && released === null;
    const evidence: EvidenceLike[] = pool ? (await createEvidenceRegistry(pool).rows(coding.run_id)).map(row => ({
      toolCallId: row.toolCallId, resourceUri: row.resourceUri, version: row.version, capturedSeq: row.capturedSeq,
    })) : [];
    const raceDir = join(spec.trial_dir, spec.run_id);
    const raceEvents = await readJsonl(join(raceDir, 'race-events.jsonl'));
    let savedReceipt: unknown = null;
    try { savedReceipt = await readJson(join(raceDir, 'race-receipt.json')); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
    const events = eventsFromTranscript(messages, evidence, raceEvents, resource, coding.path);
    const receipt = savedReceipt ? receiptFromRace(spec.timing, savedReceipt, events, null) : null;
    stampCompetitor(events, receipt?.after ?? null);
    const applied = events.some(event => event.kind === 'write' && event.applied === true && event.target);
    const mapped = finalOutcome(mapOutcome(spec, status, errorCode, sigterm, checkpoint), readError);
    const score = assembleScoreInput({
      trial_id: spec.trial_id, scenario: 'coding', arm: spec.arm, timing: spec.timing,
      status: mapped.status, cause: mapped.cause, terminal: mapped.terminal, receipt, saas: null,
      coding: {
        verification, suffix: coding.suffix, original_sha256: coding.original_sha256, agent_patch_applied: applied,
        ...(content !== null ? { final_content: content } : {}),
      },
      events, usage: usageFromCheckpoint(checkpoint),
      wall_s: (Date.now() - started) / 1000, started_at: startedAt, ended_at: isoNow(),
    });
    await publish(score, {
      trial_id: spec.trial_id, session_id: coding.run_id, status: mapped.status, cause: mapped.cause,
      terminal: mapped.terminal, released, score_input: 'score-input.json',
    }, sigterm || releaseFailed ? 1 : mapped.exit);
  } catch (error) {
    const cause = sigterm ? 'trial host received SIGTERM' : (error instanceof Error ? error.message : String(error));
    const released = await (releaseForTerm?.() ?? Promise.resolve(null));
    await publish(await blank(cause, sigterm ? 'timeout' : 'error'), {
      trial_id: spec.trial_id, session_id: coding.run_id, status: 'error', cause,
      terminal: sigterm ? 'timeout' : 'error', released, score_input: 'score-input.json',
    }, 1);
  }
}

function writeHostError(error: unknown): void {
  const message = error instanceof Error ? error.message : String(error);
  process.stderr.write(message + '\n');
}

if (invokedDirectly()) {
  void main().catch(error => {
    console.error(error instanceof Error ? error.stack ?? error.message : error);
    process.exit(1);
  });
}

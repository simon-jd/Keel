import { link, mkdir, open, readFile, rename, unlink } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { hash } from '../../packages/runtime/src/actions.js';
import type { RunnerBinding } from '../../packages/executor/src/runnerClient.js';
import { appendRaceEvent } from './raceJournal.js';

export type Timing = 'i' | 'ii' | 'iii';
type Job = { plane: 'fixtures'; origin: string; mutation: Record<string, unknown>; apiVersion?: string }
  | { plane: 'runner'; socketPath: string; binding: RunnerBinding; sourceId: string; profileId: string; path: string; suffix: string };
export type RunnerJob = Extract<Job, { plane: 'runner' }>;
export function runnerIntent(job: RunnerJob, epoch: number) {
  const { plane, socketPath, sourceId, profileId, path, suffix } = job;
  const { tenantId, runId, workspaceId } = job.binding;
  return { plane, socketPath, sourceId, profileId, path, suffix, binding: { tenantId, runId, workspaceId, epoch } };
}
export interface Target { resource: string; expected: string | null }
export interface Observation { resource: string; version: string; value?: unknown }
export interface ReadDecision {
  key: string;
  profile: string;
  targets: Target[];
  changed: Observation[];
  dispatching: boolean;
}
type Boundary = { seq: number; callId: string };
type Trigger = { readBoundary?: Boundary; actionKey?: string; cites?: readonly string[] };
export type Race = Awaited<ReturnType<typeof createRace>>;

/** Per episode. Await the competing writer at the chosen boundary, including
 * its receipt, before letting the model or tool advance. Keep failures sticky. */
export async function createRace(resource: string, timing: Timing, trial: { runId: string; dir: string; targetReadOrdinal?: number }, instruction: () => Promise<Job>) {
  const targetReadOrdinal = trial.targetReadOrdinal ?? 1;
  if (!Number.isSafeInteger(targetReadOrdinal) || targetReadOrdinal < 1) throw Error('invalid target read ordinal');
  const identity = { runId: trial.runId, resource, timing, targetReadOrdinal };
  const claim = join(trial.dir, 'race-claimed'), completed = join(trial.dir, 'race-receipt.json');
  await mkdir(trial.dir, { recursive: true });
  async function syncDir() {
    const dir = await open(trial.dir, 'r');
    try { await dir.sync(); } finally { await dir.close(); }
  }
  async function save(path: string, fields: Record<string, unknown>, exclusive = false) {
    const temp = path + '.' + randomUUID() + '.tmp';
    const out = await open(temp, 'wx', 0o600);
    try { await out.writeFile(JSON.stringify({ ...identity, ...fields }) + '\n'); await out.sync(); }
    finally { await out.close(); }
    if (exclusive) {
      // Publish the full intent in one step. A losing host can immediately
      // recover the original boundary without seeing a partially written file.
      try { await link(temp, path); }
      catch (e) {
        if ((e as NodeJS.ErrnoException).code === 'EEXIST') return false;
        throw e;
      }
      finally { await unlink(temp); }
    } else await rename(temp, path);
    await syncDir();
    return true;
  }
  async function load<T>(path: string): Promise<T | undefined> {
    try {
      const saved = JSON.parse(await readFile(path, 'utf8'));
      if (saved.runId !== identity.runId || saved.resource !== resource || saved.timing !== timing ||
          saved.targetReadOrdinal !== targetReadOrdinal || saved.data === undefined) throw Error('trial identity changed');
      return saved.data as T;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      return undefined;
    }
  }
  function decisionFile(key: string) {
    if (!/^[a-f0-9]{64}$/.test(key)) throw Error('invalid action key');
    return join(trial.dir, 'reread-' + key + '.json');
  }
  async function record(event: string, fields: Record<string, unknown> = {}) {
    await appendRaceEvent(trial.dir, { ...identity, event, time: new Date().toISOString(), ...fields });
  }
  let pending: Promise<void> | undefined, receipt: Record<string, unknown> | undefined;
  async function readReceipt() {
    try {
      const saved = JSON.parse(await readFile(completed, 'utf8'));
      if (saved.runId !== trial.runId || saved.timing !== timing || saved.resource !== resource ||
          (saved.targetReadOrdinal ?? 1) !== targetReadOrdinal || saved.result?.resource !== resource ||
          saved.result?.actor !== 'competitor') throw Error('race receipt belongs to another episode');
      return saved.result as Record<string, unknown>;
    } catch (e) { if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e; }
  }
  receipt = await readReceipt();
  type Intent = { jobHash?: string; runner?: ReturnType<typeof runnerIntent>; trigger: Trigger };
  async function priorIntent(): Promise<Intent | undefined> {
    try { return await load<Intent>(claim); }
    catch (e) { if ((e as NodeJS.ErrnoException).code !== 'EISDIR') throw e; }
    // Earlier trials used an empty directory for the claim. Their dispatch
    // event identifies the boundary, but cannot authorize a new operation.
    let events: string;
    try { events = await readFile(join(trial.dir, 'race-events.jsonl'), 'utf8'); }
    catch (e) { if ((e as NodeJS.ErrnoException).code === 'ENOENT') return; throw e; }
    for (const line of events.trim().split('\n')) {
      if (!line) continue;
      let event;
      try { event = JSON.parse(line); }
      catch { return; } // The old journal may end in a torn dispatch record.
      if (event?.event === 'competitor_dispatch' && event.runId === trial.runId && event.resource === resource &&
          event.timing === timing && (event.targetReadOrdinal ?? 1) === targetReadOrdinal) {
        const { actionKey, readBoundary, cites = [] } = event;
        return { trigger: { ...(actionKey ? { actionKey } : {}), ...(readBoundary ? { readBoundary } : {}), cites } };
      }
    }
  }
  async function interrupted(reason: string, trigger: Trigger, journalIntact = true): Promise<never> {
    const data = { event: 'trial_interrupted', reason, ...trigger };
    await save(join(trial.dir, 'race-interrupted.json'), { data });
    if (journalIntact) await record('trial_interrupted', data);
    throw Error('TRIAL_INTERRUPTED: ' + reason);
  }
  async function inject(trigger: Trigger) {
    // A second host may already be open when the first one publishes.
    receipt = await readReceipt();
    if (receipt) return;
    const job = await instruction();
    if (job.plane === 'runner' && (job.binding.runId !== trial.runId || !job.binding.workspaceId || resource !== 'file://' + job.binding.workspaceId + '/' + job.path.split('/').map(encodeURIComponent).join('/')))
      throw Error('competing identity names another workspace');
    // The grant can rotate on cold admission. Pin the business intent without
    // persisting the grant or any other credential.
    const runner = job.plane === 'runner' ? runnerIntent(job, job.binding.epoch) : undefined;
    const jobHash = hash(job.plane === 'fixtures' ? {
      plane: job.plane, origin: job.origin, mutation: job.mutation, apiVersion: job.apiVersion ?? 'v66.0',
    } : runner);
    const fresh = await save(claim, { data: { trigger, jobHash, runner } }, true);
    let originalEpoch = runner?.binding.epoch;
    let legacyJobHash: string | undefined;
    let inspectOnly = false;
    if (fresh) await record('competitor_dispatch', trigger);
    else {
      receipt = await readReceipt();
      if (receipt) return;
      const prior = await priorIntent();
      if (!prior || hash(prior.trigger) !== hash(trigger))
        return interrupted('competitor_intent_unconfirmed', trigger, !!prior);
      if (job.plane === 'fixtures') {
        if (prior.runner || (prior.jobHash && prior.jobHash !== jobHash)) return interrupted('competitor_intent_unconfirmed', trigger);
        return interrupted('fixture_edit_unconfirmed', trigger);
      }
      if (prior.runner) {
        originalEpoch = prior.runner.binding.epoch;
        if (!Number.isSafeInteger(originalEpoch) || originalEpoch < 1 || originalEpoch > job.binding.epoch ||
            hash(prior.runner) !== prior.jobHash || hash(runnerIntent(job, originalEpoch)) !== prior.jobHash)
          return interrupted('competitor_intent_unconfirmed', trigger);
      } else if (prior.jobHash !== jobHash) {
        // With a historical hash alone the runner's original read can prove
        // which epoch was hashed. A directory-only claim allows lookup only.
        originalEpoch = undefined;
        legacyJobHash = prior.jobHash;
        inspectOnly = prior.jobHash === undefined;
      }
      await record('competitor_reconcile', trigger);
    }
    const script = fileURLToPath(new URL('../../bench/write-staleness/race.py', import.meta.url));
    const child = spawn('/usr/bin/python3', ['-IB', script], { stdio: ['pipe', 'pipe', 'pipe'] });
    const stdout: Buffer[] = [], stderr: Buffer[] = [];
    child.stdout.on('data', chunk => stdout.push(chunk));
    child.stderr.on('data', chunk => stderr.push(chunk));
    const closed = new Promise<void>((resolve, reject) => {
      child.once('error', reject);
      child.stdin.once('error', reject);
      child.once('close', code => code === 0 ? resolve() : reject(Error('race failed: ' + Buffer.concat(stderr).toString().slice(-400))));
    });
    child.stdin.end(JSON.stringify({ ...job, resource, timing, inspectOnly, originalEpoch, legacyJobHash }));
    try { await closed; }
    catch { return interrupted(job.plane === 'runner' ? 'runner_receipt_unconfirmed' : 'fixture_edit_unconfirmed', trigger); }
    const result = JSON.parse(Buffer.concat(stdout).toString());
    if (result.actor !== 'competitor' || result.resource !== resource) throw Error('invalid race receipt');
    const resultWithBoundary = { ...result, cites: [], ...trigger };
    await save(completed, { result: resultWithBoundary });
    receipt = resultWithBoundary;
    await record('competitor_receipt', { result: resultWithBoundary });
  }
  async function forcedCompaction() {
    const saved = await load<{ compactionId: string; seq: number }>(join(trial.dir, 'forced-compaction.json'));
    if (!saved) return undefined;
    return { compactionId: saved.compactionId, seq: saved.seq };
  }
  async function requestForcedCompaction(p: { compactionId: string; seq: number; messages: { role: 'tool'; toolCallId: string; content: string }[] }): Promise<boolean> {
    const wrote = await save(join(trial.dir, 'forced-compaction.json'), { data: p }, true);
    if (!wrote) return false;
    await record('forced_compaction_requested', { compactionId: p.compactionId, seq: p.seq });
    return true;
  }
  async function noteCompaction(compactionId: string): Promise<void> {
    const saved = await load<{ compactionId: string }>(join(trial.dir, 'forced-compaction.json'));
    if (!saved || saved.compactionId !== compactionId) return;
    const existing = await load<{ compactionId: string }>(join(trial.dir, 'forced-compaction-committed.json'));
    if (existing !== undefined) return;
    await save(join(trial.dir, 'forced-compaction-committed.json'), { data: { compactionId } });
    await record('forced_compaction_committed', { compactionId });
  }
  return { resource, timing, targetReadOrdinal, runId: trial.runId, record, forcedCompaction, requestForcedCompaction, noteCompaction,
    readDecision: (key: string) => load<ReadDecision>(decisionFile(key)),
    async saveDecision(decision: ReadDecision) { await save(decisionFile(decision.key), { data: decision }); },
    readBoundaryConfirmed: () => load<boolean>(join(trial.dir, 'read-confirmed.json')),
    async confirmReadBoundary() { await save(join(trial.dir, 'read-confirmed.json'), { data: true }); },
    get receipt() { return receipt; },
    async reach(point: Timing, cites: readonly string[] = [], trigger: Omit<Trigger, 'cites'> = {}) {
      if (timing === point && !receipt) await (pending ??= inject({ ...trigger, cites }));
    },
  };
}


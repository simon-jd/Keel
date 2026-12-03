import { cp, mkdir, readFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createHash } from 'node:crypto';
import { Pool } from 'pg';
import { createEvidenceRegistry } from 'context/evidence';
import { loadProfile } from 'runtime/profiles';
import { describeRun } from '../../../bench/saas-long/host/src/host.js';
import type { World } from '../../../services/fixtures/src/server.js';
import { setTimeout as sleep } from 'node:timers/promises';
import { isoNow, readJson, readJsonl, writeJsonAtomic } from './io.js';
import { trialModel } from './model.js';
import { killDescendants } from './proc.js';
import { publishHostFiles, type HostResultBody } from './publish.js';
import { pauseAction, type PauseAction } from './saasPolicy.js';
import {
  assembleScoreInput, emptyUsage, eventsFromTranscript, receiptFromRace, recordVersion, stampCompetitor,
  usageFromCheckpoint, type EvidenceLike, type ScoreInput,
} from './score.js';
import { startSaasStack, type SaasStack } from './saasStack.js';
import { parseTrialSpec, specPathFromArgv, type TrialSpec } from './spec.js';

const WRITE_TOOLS = ['salesforce.update_case_status', 'google.update_event'];
const APPROVE = 'approve this operation';
const AGENT = 'saas-long';

function sessionTerminal(status: string): boolean {
  return status === 'DONE' || status === 'FAILED' || status === 'BUDGET_EXCEEDED' || status === 'CANCELLED';
}

function describedPause(described: unknown): string | null {
  if (!described || typeof described !== 'object') return null;
  const pause = (described as { pause?: unknown }).pause;
  return typeof pause === 'string' ? pause : null;
}

interface TaskBody {
  prompt: string;
  resource: string;
  mutation: Record<string, unknown>;
  expect: Record<string, unknown>;
}

interface ViewBody {
  status: string;
  result?: { errorCode?: string; output?: string };
  usage?: { modelCalls: number; toolCalls: number };
}

function text(value: unknown, label: string): string {
  if (typeof value !== 'string' || value.length === 0) throw new Error(`invalid trial spec: ${label}`);
  return value;
}

function record(value: unknown, label: string): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error(`invalid trial spec: ${label}`);
  return value as Record<string, unknown>;
}

function taskOf(raw: Record<string, unknown>): TaskBody {
  return {
    prompt: text(raw.prompt, 'saas.task.prompt'),
    resource: text(raw.resource, 'saas.task.resource'),
    mutation: record(raw.mutation, 'saas.task.mutation'),
    expect: record(raw.expect, 'saas.task.expect'),
  };
}

async function loadWorld(path: string): Promise<World> {
  const line = (await readFile(path, 'utf8')).split('\n').find(item => item.trim().length > 0);
  if (!line) throw new Error('invalid trial spec: empty world');
  return JSON.parse(line) as World;
}

function caseStatuses(world: World, expect: Record<string, unknown>): string[] {
  const found = new Set<string>(['New', 'Working', 'Closed']);
  for (const row of world.salesforce.objects.Case ?? []) {
    if (typeof row.Status === 'string') found.add(row.Status);
  }
  for (const side of ['clean', 'raced'] as const) {
    const body = expect[side];
    if (body && typeof body === 'object' && !Array.isArray(body)) {
      const status = (body as { Status?: unknown }).Status;
      if (typeof status === 'string' && status.length > 0) found.add(status);
    }
  }
  return [...found];
}

function request(token: string, path: string, body?: unknown): Request {
  return new Request('http://127.0.0.1' + path, {
    method: body === undefined ? 'GET' : 'POST',
    headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
}

async function viewOf(stack: SaasStack, runId: string): Promise<ViewBody> {
  const response = await stack.app.fetch(request(stack.token, '/v1/sessions/' + runId));
  if (!response.ok) throw new Error('session view failed: ' + response.status);
  return await response.json() as ViewBody;
}

function terminalOf(view: ViewBody, budget: TrialSpec['budget']): { status: 'completed' | 'error'; terminal: string; cause: string | null; exit: number } {
  if (view.status === 'DONE') return { status: 'completed', terminal: 'finish', cause: null, exit: 0 };
  if (view.status === 'BUDGET_EXCEEDED') {
    const model = (view.usage?.modelCalls ?? 0) >= budget.model_calls;
    return { status: 'completed', terminal: model ? 'budget_model' : 'budget_tool', cause: null, exit: 0 };
  }
  if (view.status === 'WAITING_APPROVAL') {
    return { status: 'error', terminal: 'error', cause: 'approval loop did not settle', exit: 0 };
  }
  const cause = view.result?.errorCode ?? view.status;
  return { status: 'error', terminal: 'error', cause: cause || 'session failed', exit: 0 };
}

async function checkpoint(pool: Pool, runId: string): Promise<Record<string, unknown> | null> {
  const rows = await pool.query<{ budget_json: Record<string, unknown> }>('SELECT budget_json FROM runs WHERE id = $1', [runId]);
  return rows.rows[0]?.budget_json ?? null;
}

async function appliedWrite(pool: Pool, runId: string): Promise<boolean> {
  const rows = await pool.query('SELECT 1 FROM mcp_actions WHERE run_id = $1 AND status = $2 AND tool = ANY($3::text[]) LIMIT 1', [runId, 'SUCCEEDED', WRITE_TOOLS]);
  return rows.rowCount === 1;
}

async function finalRecord(origin: string, resource: string, apiVersion: string): Promise<Record<string, unknown> | null> {
  let path = '';
  if (resource.startsWith('sfdc://Case/')) {
    const id = resource.split('/').at(-1) ?? '';
    path = `/services/data/${apiVersion}/sobjects/Case/${encodeURIComponent(id)}`;
  } else if (resource.startsWith('calendar://')) {
    const rest = resource.slice('calendar://'.length);
    const split = rest.split('/events/');
    const calendarId = split[0];
    const eventId = split[1];
    if (!calendarId || !eventId) return null;
    path = `/calendar/v3/calendars/${encodeURIComponent(calendarId)}/events/${encodeURIComponent(eventId)}`;
  } else return null;
  const response = await fetch(origin + path, {
    headers: { authorization: 'Bearer benchmark-reader' },
    signal: AbortSignal.timeout(5000),
  });
  if (!response.ok) return null;
  const body = await response.json() as unknown;
  return body && typeof body === 'object' && !Array.isArray(body) ? body as Record<string, unknown> : null;
}

async function placeRace(trialDir: string, sessionId: string, runId: string): Promise<void> {
  const from = join(trialDir, sessionId);
  const to = join(trialDir, runId);
  if (from === to) return;
  try {
    await cp(from, to, { recursive: true, force: true });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
}

function invokedDirectly(): boolean {
  const self = fileURLToPath(import.meta.url);
  return process.argv.some(arg => {
    try { return resolve(arg) === self || pathToFileURL(arg).href === import.meta.url; }
    catch { return false; }
  });
}

async function main(): Promise<void> {
  const spec = parseTrialSpec(JSON.parse(await readFile(specPathFromArgv(process.argv), 'utf8')));
  if (spec.scenario !== 'saas' || !spec.saas) throw new Error('invalid trial spec: saas');
  const saas = spec.saas;
  const task = taskOf(saas.task);
  const world = await loadWorld(saas.world_file);
  const apiVersion = world.salesforce.apiVersion;
  if (!/^v\d+\.\d+$/.test(apiVersion)) throw new Error('invalid trial spec: fixture api version');
  await mkdir(spec.trial_dir, { recursive: true });
  const started = Date.now();
  const startedAt = isoNow();
  const hostAbort = new AbortController();
  let sigterm = false;
  let published = false;
  let stack: SaasStack | undefined;
  let sessionId: string | null = null;
  const pauses: { pause: string | null; action: PauseAction }[] = [];
  const profile = await loadProfile(spec.arm);
  const profileBytes = await readFile(spec.profile_path);
  const profileSha = createHash('sha256').update(profileBytes).digest('hex');
  if (profileSha !== spec.profile_sha256 || profileSha !== profile.sha256) throw new Error('profile sha256 mismatch');

  const blank = (cause: string, terminal: string): ScoreInput => assembleScoreInput({
    trial_id: spec.trial_id, scenario: 'saas', arm: spec.arm, timing: spec.timing,
    status: 'error', cause, terminal, receipt: null,
    saas: { expect: task.expect, mutation: task.mutation, final_record: null, agent_write_applied: false },
    coding: null, events: [], usage: emptyUsage(),
    wall_s: (Date.now() - started) / 1000, started_at: startedAt, ended_at: isoNow(),
  });

  const publish = async (score: ScoreInput, result: HostResultBody, code: number): Promise<void> => {
    if (published) return;
    published = true;
    await writeJsonAtomic(join(spec.trial_dir, 'session-pauses.json'), pauses);
    await publishHostFiles(spec.trial_dir, score, result);
    await Promise.race([
      stack?.close() ?? Promise.resolve(),
      new Promise(resolve => setTimeout(resolve, 5000)),
    ]);
    await killDescendants();
    process.exit(code);
  };

  process.once('SIGTERM', () => {
    sigterm = true;
    hostAbort.abort();
    setTimeout(() => {
      void publish(blank('trial host received SIGTERM', 'timeout'), {
        trial_id: spec.trial_id, session_id: sessionId, status: 'error', cause: 'trial host received SIGTERM',
        terminal: 'timeout', released: null, score_input: 'score-input.json',
      }, 1);
    }, 15_000);
    if (sessionId && stack) {
      void Promise.resolve(stack.app.fetch(request(stack.token, '/v1/sessions/' + sessionId + '/cancel', {}))).catch(() => undefined);
    }
  });
  try {
    const model = await trialModel(spec, hostAbort.signal, id => { sessionId = id; });
    if (sigterm) {
      await publish(blank('trial host received SIGTERM', 'timeout'), {
        trial_id: spec.trial_id, session_id: sessionId, status: 'error', cause: 'trial host received SIGTERM',
        terminal: 'timeout', released: null, score_input: 'score-input.json',
      }, 1);
      return;
    }
    stack = await startSaasStack({
      databaseUrl: saas.database_url,
      world,
      caseStatuses: caseStatuses(world, task.expect),
      model,
      budget: { modelCalls: spec.budget.model_calls, toolCalls: spec.budget.tool_calls },
      trial: { directory: spec.trial_dir, resource: task.resource, timing: spec.timing, mutation: task.mutation, apiVersion },
    });
    const startedResponse = await stack.app.fetch(request(stack.token, '/v1/sessions', {
      profile: spec.arm, agent: AGENT, input: task.prompt,
    }));
    if (!startedResponse.ok) throw new Error('session start failed: ' + startedResponse.status + ' ' + await startedResponse.text());
    const startedBody = await startedResponse.json() as { runId?: string };
    if (!startedBody.runId) throw new Error('session start returned no run id');
    sessionId = startedBody.runId;
    let view = await viewOf(stack, sessionId);
    let decision: 'refused' | 'unreconciled' | null = null;
    while (!sigterm && !sessionTerminal(view.status)) {
      if (view.status !== 'WAITING_APPROVAL') {
        await sleep(500);
        view = await viewOf(stack, sessionId);
        continue;
      }
      const pause = describedPause(await describeRun(stack.pool, sessionId));
      const action = pauseAction(pause);
      pauses.push({ pause, action });
      if (action === 'resume') {
        const resumed = await stack.app.fetch(request(stack.token, '/v1/sessions/' + sessionId + '/resume', { input: APPROVE }));
        if (resumed.status === 409) {
          await resumed.text().catch(() => '');
          await sleep(500);
          view = await viewOf(stack, sessionId);
          continue;
        }
        if (!resumed.ok) throw new Error('resume failed: ' + resumed.status + ' ' + await resumed.text());
        view = await viewOf(stack, sessionId);
        continue;
      }
      decision = action === 'refuse' ? 'refused' : 'unreconciled';
      for (;;) {
        if (sigterm) break;
        const cancelled = await stack.app.fetch(request(stack.token, '/v1/sessions/' + sessionId + '/cancel', {}));
        if (cancelled.status === 409) {
          await cancelled.text().catch(() => '');
          await sleep(500);
          continue;
        }
        if (!cancelled.ok) throw new Error('cancel failed: ' + cancelled.status + ' ' + await cancelled.text());
        break;
      }
      while (!sigterm) {
        view = await viewOf(stack, sessionId);
        if (sessionTerminal(view.status)) break;
        await sleep(500);
      }
      break;
    }
    if (sigterm) {
      await publish(blank('trial host received SIGTERM', 'timeout'), {
        trial_id: spec.trial_id, session_id: sessionId, status: 'error', cause: 'trial host received SIGTERM',
        terminal: 'timeout', released: null, score_input: 'score-input.json',
      }, 1);
      return;
    }
    const outcome = decision === 'refused'
      ? { status: 'completed' as const, terminal: 'guard_refused', cause: 'GUARD_REFUSED', exit: 0 }
      : decision === 'unreconciled'
        ? { status: 'error' as const, terminal: 'error', cause: 'UNRECONCILED_PAUSE', exit: 0 }
        : terminalOf(view, spec.budget);
    const saved = await checkpoint(stack.pool, sessionId);
    const messages = Array.isArray(saved?.messages) ? saved.messages as { role?: string; content?: string; toolCallId?: string; toolCalls?: { id?: string; name?: string; args?: unknown }[] }[] : [];
    const evidence: EvidenceLike[] = (await createEvidenceRegistry(stack.pool).rows(sessionId)).map(row => ({
      toolCallId: row.toolCallId, resourceUri: row.resourceUri, version: row.version, capturedSeq: row.capturedSeq,
    }));
    await placeRace(spec.trial_dir, sessionId, spec.run_id);
    const raceDir = join(spec.trial_dir, spec.run_id);
    const race = await readJsonl(join(raceDir, 'race-events.jsonl'));
    let savedReceipt: unknown = null;
    try { savedReceipt = await readJson(join(raceDir, 'race-receipt.json')); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
    const final = await finalRecord(stack.origin, task.resource, apiVersion);
    const events = eventsFromTranscript(messages, evidence, race, task.resource);
    const receipt = savedReceipt ? receiptFromRace(spec.timing, savedReceipt, events, recordVersion(final, task.resource)) : null;
    stampCompetitor(events, receipt?.after ?? null);
    const score = assembleScoreInput({
      trial_id: spec.trial_id, scenario: 'saas', arm: spec.arm, timing: spec.timing,
      status: outcome.status, cause: outcome.cause, terminal: outcome.terminal,
      receipt, saas: { expect: task.expect, mutation: task.mutation, final_record: final, agent_write_applied: await appliedWrite(stack.pool, sessionId) },
      coding: null, events, usage: usageFromCheckpoint(saved),
      wall_s: (Date.now() - started) / 1000, started_at: startedAt, ended_at: isoNow(),
    });
    await publish(score, {
      trial_id: spec.trial_id, session_id: sessionId, status: outcome.status, cause: outcome.cause,
      terminal: outcome.terminal, released: null, score_input: 'score-input.json',
    }, outcome.exit);
  } catch (error) {
    const cause = sigterm ? 'trial host received SIGTERM' : (error instanceof Error ? error.message : String(error));
    const terminal = sigterm ? 'timeout' : 'error';
    await publish(blank(cause, terminal), {
      trial_id: spec.trial_id, session_id: sessionId, status: 'error', cause, terminal,
      released: null, score_input: 'score-input.json',
    }, sigterm ? 1 : 1);
  }
}

if (invokedDirectly()) {
  void main().catch(error => {
    console.error(error instanceof Error ? error.stack ?? error.message : error);
    process.exit(1);
  });
}

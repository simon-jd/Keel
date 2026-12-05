/** Coding-ablation episode spec, E profiles and the task text. Parsing does not touch the filesystem. */
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { basename } from 'node:path';
import { profileSchema, type Profile } from 'runtime/profiles';
import type { TrialGate, TrialModel } from './spec.js';

const PROFILES = ['E0', 'E1', 'E2', 'E3'] as const;
const HEX64 = /^[0-9a-f]{64}$/;
const DASHED_UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const CODE_DATABASE = /^hfdev-b3-3d-code-[a-z0-9]{12}$/;
const TASK_ID = /^[a-z0-9][a-z0-9-]{0,63}$/;

export type AblationProfileName = (typeof PROFILES)[number];

export interface ForgeEpisode {
  task_id: string;
  workspace_id: string;
  tenant: string;
  socket: string;
  runner_json: string;
  fixtures: string;
  /** Trusted target tests of this task (outside git; read by the evaluator only). */
  private_tests: string;
  /** Forge's public task manifest and its pinned sha256 (runner/configs/forge-fixtures.json). */
  manifest: string;
  manifest_sha256: string;
  /** Per-episode Postgres container. The driver names it and stops it after the host exits. */
  database_name: string;
}

export interface EpisodeSpec {
  episode_id: string;
  task: string;
  profile: AblationProfileName;
  split: 'dev' | 'heldout';
  run_id: string;
  episode_dir: string;
  profile_path: string;
  profile_sha256: string;
  model: TrialModel;
  budget: { model_calls: number; tool_calls: number };
  forge: ForgeEpisode;
  gate: TrialGate | null;
}

function invalid(detail: string): never {
  throw new Error(`invalid episode spec: ${detail}`);
}
function record(value: unknown, label: string): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) invalid(label);
  return value as Record<string, unknown>;
}
function text(value: unknown, label: string): string {
  if (typeof value !== 'string' || value.length === 0) invalid(label);
  return value;
}
function nullableText(value: unknown, label: string): string | null {
  if (value === null || value === undefined) return null;
  return text(value, label);
}
function whole(value: unknown, label: string): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) invalid(label);
  return value;
}

function modelOf(value: unknown): TrialModel {
  const raw = record(value, 'model');
  const kind = raw.kind === 'served' || raw.kind === 'scripted' ? raw.kind as 'served' | 'scripted' : invalid('model.kind');
  const script = nullableText(raw.script, 'model.script');
  if (kind === 'scripted' && script === null) invalid('scripted model requires a script');
  const temperature = raw.temperature, seed = raw.seed;
  if (temperature !== 0 || seed !== 0) invalid('model sampling must be temperature 0, seed 0');
  return { kind, route: text(raw.route, 'model.route'), base_url: text(raw.base_url, 'model.base_url'), model: text(raw.model, 'model.model'),
    token_file: nullableText(raw.token_file, 'model.token_file'), temperature: 0, seed: 0, script };
}

export function parseEpisodeSpec(value: unknown): EpisodeSpec {
  const body = record(value, 'spec');
  const profile = PROFILES.find(name => name === body.profile) ?? invalid('profile');
  const task = text(body.task, 'task');
  if (!TASK_ID.test(task)) invalid('task');
  const split = body.split === 'dev' || body.split === 'heldout' ? body.split as 'dev' | 'heldout' : invalid('split');
  if (body.episode_id !== `${task}/${profile}`) invalid('episode_id');
  const runId = text(body.run_id, 'run_id');
  if (!DASHED_UUID.test(runId)) invalid('run_id');
  const sha = text(body.profile_sha256, 'profile_sha256');
  if (!HEX64.test(sha)) invalid('profile_sha256');
  const budget = record(body.budget, 'budget');
  const forge = record(body.forge, 'forge');
  if (forge.task_id !== task) invalid('forge.task_id');
  const databaseName = text(forge.database_name, 'forge.database_name');
  if (!CODE_DATABASE.test(databaseName)) invalid('forge.database_name');
  const manifestSha = text(forge.manifest_sha256, 'forge.manifest_sha256');
  if (!HEX64.test(manifestSha)) invalid('forge.manifest_sha256');
  let gate: TrialGate | null = null;
  if (body.gate !== null && body.gate !== undefined) {
    const raw = record(body.gate, 'gate');
    gate = { file: text(raw.file, 'gate.file'), before: text(raw.before, 'gate.before') };
  }
  return {
    episode_id: `${task}/${profile}`, task, profile, split, run_id: runId,
    episode_dir: text(body.episode_dir, 'episode_dir'), profile_path: text(body.profile_path, 'profile_path'), profile_sha256: sha,
    model: modelOf(body.model),
    budget: { model_calls: whole(budget.model_calls, 'budget.model_calls'), tool_calls: whole(budget.tool_calls, 'budget.tool_calls') },
    forge: {
      task_id: task, workspace_id: text(forge.workspace_id, 'forge.workspace_id'), tenant: text(forge.tenant, 'forge.tenant'),
      socket: text(forge.socket, 'forge.socket'), runner_json: text(forge.runner_json, 'forge.runner_json'),
      fixtures: text(forge.fixtures, 'forge.fixtures'), private_tests: text(forge.private_tests, 'forge.private_tests'),
      manifest: text(forge.manifest, 'forge.manifest'), manifest_sha256: manifestSha, database_name: databaseName,
    },
    gate,
  };
}

export function specPath(argv: readonly string[]): string {
  const index = argv.indexOf('--spec');
  const path = index >= 0 ? argv[index + 1] : undefined;
  if (!path) throw new Error('usage: forgeTask.ts --spec <episode-spec.json>');
  return path;
}

function deepFreeze<T>(value: T): T {
  if (value !== null && typeof value === 'object' && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const item of Object.values(value)) deepFreeze(item);
  }
  return value;
}

export interface AblationProfile { profile: Profile; sha256: string; reviewer: unknown }

/**
 * Loads bench/coding/profiles/E<n>.json. The fields other than E3's `reviewer`
 * block are a runtime profile and validate with its strict schema. The returned
 * sha256 is over the file bytes.
 */
export function parseAblationProfile(bytes: Buffer, fileName: string): AblationProfile {
  let raw: unknown;
  try { raw = JSON.parse(bytes.toString('utf8')); } catch { throw new Error('profile is not JSON'); }
  const { reviewer = null, ...fields } = record(raw, 'profile');
  const parsed = profileSchema.safeParse(fields);
  if (!parsed.success) throw new Error('profile fields do not match the runtime schema');
  const profile = parsed.data;
  if (!PROFILES.some(name => name === profile.name) || fileName !== `${profile.name}.json`) throw new Error('profile name mismatch');
  if ((reviewer !== null) !== profile.subagents) throw new Error('only the profile with a subagent has a reviewer block');
  return { profile: deepFreeze(profile), sha256: createHash('sha256').update(bytes).digest('hex'), reviewer };
}

export async function loadAblationProfile(path: string): Promise<AblationProfile> {
  return parseAblationProfile(await readFile(path), basename(path));
}

/** Evidence refresh and the stale view (E1 onward) follow the profile's stale-view hook. */
export function refreshesEvidence(profile: Profile): boolean {
  return profile.hooks.includes('evidence-stale-view');
}

export interface ManifestTask {
  task_id: string;
  split: string;
  instruction: string;
  constraints: string[];
  allowed_patch_paths: string[];
}

/** One task's public entry from Forge's manifest. Other tasks are not returned. */
export function manifestTask(manifest: unknown, taskId: string, split: string): ManifestTask {
  const tasks = record(manifest, 'manifest').tasks;
  if (!Array.isArray(tasks)) throw new Error('manifest has no task list');
  const matches = tasks.filter(item => record(item, 'manifest task').task_id === taskId);
  if (matches.length !== 1) throw new Error(`manifest lists ${taskId} ${matches.length} times`);
  const entry = matches[0] as Record<string, unknown>;
  const strings = (value: unknown) => Array.isArray(value) && value.every(item => typeof item === 'string' && item.length > 0);
  if (entry.split !== split || typeof entry.instruction !== 'string' || !entry.instruction.trim() ||
    !strings(entry.constraints) || !strings(entry.allowed_patch_paths) || !(entry.allowed_patch_paths as string[]).length)
    throw new Error(`manifest entry for ${taskId} is incomplete`);
  return { task_id: taskId, split, instruction: entry.instruction as string, constraints: entry.constraints as string[],
    allowed_patch_paths: entry.allowed_patch_paths as string[] };
}

/** The coder's task text. Identical across E0-E3. */
export function taskInput(task: ManifestTask): string {
  return [
    task.instruction.trim(),
    '',
    'Constraints:',
    ...task.constraints.map(item => `- ${item}`),
    '',
    `Files you may change: ${task.allowed_patch_paths.join(', ')}.`,
    'Read the relevant code, make the smallest fix, and call finish to submit the workspace for verification.',
  ].join('\n');
}

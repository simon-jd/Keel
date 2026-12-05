/** Trial spec shared by the SaaS and coding hosts. Parsing does not touch the filesystem. */

const ARMS = ['W0', 'W1', 'W2', 'W3'] as const;
const TIMINGS = ['i', 'ii', 'iii'] as const;
const HEX64 = /^[0-9a-f]{64}$/;
/** Kernel enrollment rejects a 32-hex id. Coding run ids keep the dashed form. */
const DASHED_UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const CODE_DATABASE = /^hfdev-b5-2d-code-[a-z0-9]{12}$/;

export type Arm = (typeof ARMS)[number];
export type Timing = (typeof TIMINGS)[number];

export interface TrialModel {
  kind: 'served' | 'scripted';
  route: string;
  base_url: string;
  model: string;
  token_file: string | null;
  temperature: number;
  seed: number;
  script: string | null;
}

export interface TrialBudget {
  model_calls: number;
  tool_calls: number;
}

export interface SaasSpec {
  tasks_dir: string;
  task: Record<string, unknown>;
  world_file: string;
  database_url: string;
}

export interface CodingSpec {
  task_id: string;
  path: string;
  suffix: string;
  original_sha256: string;
  workspace_id: string;
  tenant: string;
  run_id: string;
  mode: 'unconditional' | 'plain';
  socket: string;
  runner_json: string;
  fixtures: string;
  private_tests: string;
  /** Per-trial Postgres container. The driver chooses it and stops it after the host exits. */
  database_name: string;
}

export interface TrialGate {
  file: string;
  before: string;
}

export interface TrialSpec {
  trial_id: string;
  scenario: 'saas' | 'coding';
  task: string;
  arm: Arm;
  timing: Timing;
  run_id: string;
  trial_dir: string;
  profile_path: string;
  profile_sha256: string;
  model: TrialModel;
  budget: TrialBudget;
  saas: SaasSpec | null;
  coding: CodingSpec | null;
  gate: TrialGate | null;
}

function invalid(detail: string): never {
  throw new Error(`invalid trial spec: ${detail}`);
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
  if (value === null) return null;
  if (typeof value !== 'string' || value.length === 0) invalid(label);
  return value;
}

function whole(value: unknown, label: string): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1) invalid(label);
  return value;
}

function finite(value: unknown, label: string): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) invalid(label);
  return value;
}

function oneOf<T extends string>(value: unknown, allowed: readonly T[], label: string): T {
  if (typeof value !== 'string' || !allowed.includes(value as T)) invalid(label);
  return value as T;
}

function modelOf(value: unknown): TrialModel {
  const raw = record(value, 'model');
  const kind = oneOf(raw.kind, ['served', 'scripted'] as const, 'model.kind');
  const script = nullableText(raw.script, 'model.script');
  if (kind === 'scripted' && script === null) invalid('scripted model requires a script');
  return {
    kind,
    route: text(raw.route, 'model.route'),
    base_url: text(raw.base_url, 'model.base_url'),
    model: text(raw.model, 'model.model'),
    token_file: nullableText(raw.token_file, 'model.token_file'),
    temperature: finite(raw.temperature, 'model.temperature'),
    seed: finite(raw.seed, 'model.seed'),
    script,
  };
}

function saasOf(value: unknown): SaasSpec {
  const raw = record(value, 'saas');
  return {
    tasks_dir: text(raw.tasks_dir, 'saas.tasks_dir'),
    task: record(raw.task, 'saas.task'),
    world_file: text(raw.world_file, 'saas.world_file'),
    database_url: text(raw.database_url, 'saas.database_url'),
  };
}

function codingOf(value: unknown): CodingSpec {
  const raw = record(value, 'coding');
  const runId = text(raw.run_id, 'coding.run_id');
  if (!DASHED_UUID.test(runId)) invalid('coding run_id must be a dashed uuid');
  const databaseName = text(raw.database_name, 'coding.database_name');
  if (!CODE_DATABASE.test(databaseName)) invalid('coding.database_name');
  return {
    task_id: text(raw.task_id, 'coding.task_id'),
    path: text(raw.path, 'coding.path'),
    suffix: typeof raw.suffix === 'string' ? raw.suffix : invalid('coding.suffix'),
    original_sha256: text(raw.original_sha256, 'coding.original_sha256'),
    workspace_id: text(raw.workspace_id, 'coding.workspace_id'),
    tenant: text(raw.tenant, 'coding.tenant'),
    run_id: runId,
    mode: oneOf(raw.mode, ['unconditional', 'plain'] as const, 'coding.mode'),
    socket: text(raw.socket, 'coding.socket'),
    runner_json: text(raw.runner_json, 'coding.runner_json'),
    fixtures: text(raw.fixtures, 'coding.fixtures'),
    private_tests: text(raw.private_tests, 'coding.private_tests'),
    database_name: databaseName,
  };
}

function gateOf(value: unknown): TrialGate | null {
  if (value === null) return null;
  const raw = record(value, 'gate');
  return { file: text(raw.file, 'gate.file'), before: text(raw.before, 'gate.before') };
}

export function parseTrialSpec(raw: unknown): TrialSpec {
  const body = record(raw, 'body');
  const scenario = oneOf(body.scenario, ['saas', 'coding'] as const, 'scenario');
  const runId = text(body.run_id, 'run_id');
  const saas = body.saas === null ? null : scenario === 'saas' ? saasOf(body.saas) : invalid('saas');
  const coding = body.coding === null ? null : scenario === 'coding' ? codingOf(body.coding) : invalid('coding');
  if (scenario === 'saas' && saas === null) invalid('saas');
  if (scenario === 'coding') {
    if (coding === null) invalid('coding');
    if (!DASHED_UUID.test(runId)) invalid('run_id must be a dashed uuid');
    if (coding.run_id !== runId) invalid('coding run_id must equal run_id');
  }
  const profileSha = text(body.profile_sha256, 'profile_sha256');
  if (!HEX64.test(profileSha)) invalid('profile_sha256');
  const budget = record(body.budget, 'budget');
  return {
    trial_id: text(body.trial_id, 'trial_id'),
    scenario,
    task: text(body.task, 'task'),
    arm: oneOf(body.arm, ARMS, 'arm'),
    timing: oneOf(body.timing, TIMINGS, 'timing'),
    run_id: runId,
    trial_dir: text(body.trial_dir, 'trial_dir'),
    profile_path: text(body.profile_path, 'profile_path'),
    profile_sha256: profileSha,
    model: modelOf(body.model),
    budget: { model_calls: whole(budget.model_calls, 'budget.model_calls'), tool_calls: whole(budget.tool_calls, 'budget.tool_calls') },
    saas,
    coding,
    gate: gateOf(body.gate),
  };
}

export function specPathFromArgv(argv: readonly string[]): string {
  const index = argv.indexOf('--spec');
  const value = index >= 0 ? argv[index + 1] : undefined;
  if (!value) invalid('missing --spec');
  return value;
}

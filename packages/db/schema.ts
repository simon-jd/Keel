import { sql } from 'drizzle-orm';
import { bigint, boolean, check, customType, integer, jsonb, pgEnum, pgTable, primaryKey, text, timestamp, uuid } from 'drizzle-orm/pg-core';

const bytea = customType<{ data: Buffer; driverData: Buffer }>({
  dataType() { return 'bytea'; },
});

export const actionStatus = pgEnum('action_status', ['PENDING', 'SUCCEEDED', 'FAILED', 'UNKNOWN']);

// `runs` stays the pre-0005 column set. Runtime selects every column of this object,
// and its tests apply only 0001_initial.up.sql. The full row is `harnessRuns`.
export const runs = pgTable('runs', {
  id: uuid('id').primaryKey().defaultRandom(),
  tenantId: text('tenant_id').notNull(),
  status: text('status').notNull(),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  budgetJson: jsonb('budget_json').notNull(),
});

export const harnessRuns = pgTable('runs', {
  id: uuid('id').primaryKey().defaultRandom(),
  tenantId: text('tenant_id').notNull(),
  status: text('status').notNull(),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  budgetJson: jsonb('budget_json').notNull(),
  parentRunId: uuid('parent_run_id').references(() => runs.id),
  spawnKey: text('spawn_key').unique(),
  agent: text('agent'),
  mode: text('mode').notNull().default('loop'),
  profile: text('profile'),
  profileSha256: text('profile_sha256'),
});

export const steps = pgTable('steps', {
  runId: uuid('run_id').notNull().references(() => runs.id),
  seq: integer('seq').notNull(),
  kind: text('kind').notNull(),
  payloadJson: jsonb('payload_json').notNull(),
  status: text('status').notNull(),
}, (table) => [primaryKey({ columns: [table.runId, table.seq] })]);

export const actions = pgTable('actions', {
  actionKey: text('action_key').primaryKey(),
  runId: uuid('run_id').notNull().references(() => runs.id),
  tool: text('tool').notNull(),
  argsHash: text('args_hash').notNull(),
  status: actionStatus('status').notNull().default('PENDING'),
  resultJson: jsonb('result_json'),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
});

export const runEvents = pgTable('run_events', {
  runId: uuid('run_id').notNull().references(() => runs.id),
  seq: bigint('seq', { mode: 'number' }).notNull(),
  type: text('type').notNull(),
  payloadJson: jsonb('payload_json').notNull(),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
}, (table) => [primaryKey({ columns: [table.runId, table.seq] })]);

export const artifacts = pgTable('artifacts', {
  sha256: text('sha256').primaryKey(),
  sizeBytes: integer('size_bytes').notNull(),
  mediaType: text('media_type').notNull(),
  content: bytea('content').notNull(),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
}, (table) => [
  check('artifacts_content_max_8mib', sql`octet_length(${table.content}) <= 8388608`),
  check('artifacts_size_matches_content', sql`${table.sizeBytes} = octet_length(${table.content})`),
]);

export const runArtifacts = pgTable('run_artifacts', {
  runId: uuid('run_id').notNull().references(() => runs.id),
  sha256: text('sha256').notNull().references(() => artifacts.sha256),
  tenantId: text('tenant_id').notNull(),
}, (table) => [primaryKey({ columns: [table.runId, table.sha256] })]);

export const evidence = pgTable('evidence', {
  runId: uuid('run_id').notNull().references(() => runs.id),
  evidenceId: text('evidence_id').notNull(),
  resourceUri: text('resource_uri').notNull(),
  version: text('version').notNull(),
  capturedSeq: bigint('captured_seq', { mode: 'number' }).notNull(),
  provenance: text('provenance').notNull(),
  stale: boolean('stale').notNull().default(false),
}, (table) => [
  primaryKey({ columns: [table.runId, table.evidenceId] }),
  check('evidence_provenance_kind', sql`${table.provenance} in ('user', 'structured', 'freetext')`),
]);

export const runBudgets = pgTable('run_budgets', {
  runId: uuid('run_id').primaryKey().references(() => runs.id),
  limitJson: jsonb('limit_json').notNull(),
  usedJson: jsonb('used_json').notNull(),
  reservedJson: jsonb('reserved_json').notNull(),
});

export const mcpTasks = pgTable('mcp_tasks', {
  runId: uuid('run_id').notNull().references(() => runs.id),
  callId: text('call_id').notNull(),
  kind: text('kind').notNull(),
  server: text('server').notNull(),
  tool: text('tool').notNull(),
  taskId: text('task_id').notNull(),
  status: text('status').notNull(),
  resultJson: jsonb('result_json'),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
}, (table) => [
  primaryKey({ columns: [table.runId, table.callId] }),
  check('mcp_tasks_kind_check', sql`${table.kind} in ('mcp_task', 'vendor_handle')`),
]);

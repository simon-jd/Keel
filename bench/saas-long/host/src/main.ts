/**
 * tsx bench/saas-long/host/src/main.ts --world <world.json> [--case-statuses New,Closed] [--port 18080] [--gateway]
 *
 * Environment: HOLDFAST_DATABASE_URL (migrated Postgres), HOLDFAST_TOKEN_FILE (client bearer),
 * HOLDFAST_VLLM_TOKEN_FILE (written by scripts/gpu_run.py --serve-model), HOLDFAST_SPAN_FILE (a
 * new file for the model-call spans), optional HOLDFAST_MODEL_LOG (raw model output, see
 * recordingModel). Prints one JSON line {"event":"host_ready",...} when every
 * service listens, and closes them all on SIGTERM or SIGINT.
 */
import { readFileSync } from 'node:fs';
import { parseArgs } from 'node:util';
import { configureTracing } from '../../../../packages/tracing/src/exporter.js';
import { createSpanSpool } from '../../../../services/api/src/spool.js';
import type { World } from '../../../../services/fixtures/src/server.js';
import { SAAS_LONG_BUDGET, localModel, recordingModel, startHost } from './host.js';

function required(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`${name} is required`);
  return value;
}

const { values } = parseArgs({ options: {
  world: { type: 'string' },
  'case-statuses': { type: 'string', default: 'New,Closed' },
  port: { type: 'string', default: '18080' },
  gateway: { type: 'boolean', default: false },
} });
if (!values.world) throw new Error('--world is required');
const tracing = configureTracing({ exporter: createSpanSpool(required('HOLDFAST_SPAN_FILE')) });
const host = await startHost({
  databaseUrl: required('HOLDFAST_DATABASE_URL'),
  token: readFileSync(required('HOLDFAST_TOKEN_FILE'), 'utf8').trim(),
  world: JSON.parse(readFileSync(values.world, 'utf8')) as World,
  caseStatuses: values['case-statuses'].split(',').filter(Boolean),
  model: process.env.HOLDFAST_MODEL_LOG
    ? recordingModel(localModel(readFileSync(required('HOLDFAST_VLLM_TOKEN_FILE'), 'utf8').trim()), process.env.HOLDFAST_MODEL_LOG)
    : localModel(readFileSync(required('HOLDFAST_VLLM_TOKEN_FILE'), 'utf8').trim()),
  port: Number(values.port),
  gateway: values.gateway,
});
let stopping = false;
async function stop() {
  if (stopping) return;
  stopping = true;
  await host.close();
  await tracing.shutdown();
  process.exit(0);
}
process.once('SIGTERM', () => void stop());
process.once('SIGINT', () => void stop());
process.stdout.write(JSON.stringify({ event: 'host_ready', api: host.apiUrl, fixtures: host.fixturesUrl, tools: host.toolNames, budget: SAAS_LONG_BUDGET, ...(host.gateway ? { gateway: host.gateway } : {}) }) + '\n');

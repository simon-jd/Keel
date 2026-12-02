// Child process for the crash suites: one DataSession entry, killed by HOLDFAST_FAILPOINT or by the parent.
import { McpClientPool, type ServerConfig } from 'mcp-common/clientPool';
import { failpoint } from 'runtime/failpoints';
import { PostgresStore } from 'runtime/store';
import { dataServer } from '../servers.js';
import { startDataSession } from '../session.js';
import { T, isUnknown, lastOf, operator, realOperator, scriptedModel, type Policy } from './fixtures/scriptedModel.js';
import { MODEL, TENANT, scriptedServer } from './support.js';

const env = process.env;
const bridge = JSON.parse(env['CRASH_BRIDGE'] ?? '{}') as { url: string; agentToken: string; datasetId: string };
const mark = env['CRASH_MARK'];

async function poll(path: string, done: string[]): Promise<void> {
  for (let i = 0; i < 600; i++) {
    const res = await fetch(bridge.url + path, { headers: { Authorization: `Bearer ${bridge.agentToken}` } });
    const body = await res.json().catch(() => ({})) as { state?: string };
    if (done.includes(String(body.state))) return;
    await new Promise(resolve => setTimeout(resolve, 500));
  }
  throw new Error('poll timeout ' + path);
}
const io = { waitComparison: (id: string) => poll(`/comparisons/${id}`, ['COMPLETE', 'FAILED']), waitJob: (id: string) => poll(`/refresh-jobs/${id}`, ['SUCCEEDED', 'FAILED']) };

const policies: Record<string, Policy> = {
  real: realOperator(io),
  'real-noretry': realOperator(io, { retryUnknown: false }),
  'real-kill-next-round': view => {
    const execute = lastOf(view, 'execute_refresh');
    if (execute && isUnknown(execute)) failpoint('lb_model_round');
    return realOperator(io)(view);
  },
  operator: operator(),
  'operator-noretry': operator({ retryUnknown: false }),
  'kill-next-round': view => {
    const execute = lastOf(view, 'execute_refresh');
    if (execute && isUnknown(execute)) failpoint('lb_model_round');
    return operator()(view);
  },
  replan: view => {
    const creates = view.results.filter(r => r.name === T('create_refresh_plan'));
    if (view.lastUser === 'rebuild instead' && creates.length === 1) return { calls: [{ name: T('create_refresh_plan'), args: { request: { ...(creates[0]!.args['request'] as object), rebuild: true } } }] };
    if (creates.length === 2) return { text: 'waiting for approval' };
    return operator()(view);
  },
  leak: view => {
    const create = lastOf(view, 'create_refresh_plan');
    if (create && view.lastUser === 'continue') return { calls: [{ name: T('execute_refresh'), args: { request: { plan_id: (create.result!['data'] as { plan_id: string }).plan_id, approval_id: env['CRASH_LEAK'] ?? '' } } }] };
    return operator()(view);
  },
  reads: view => {
    if (view.rounds === Number(env['CRASH_KILL_ROUND'] ?? '-1')) failpoint('lb_model_round');
    return { calls: [{ name: T('get_release'), args: { request: { dataset_id: 'saas_seed_42', release_id: 'rel_demo_1' } } }] };
  },
};

async function main(): Promise<void> {
  const server: ServerConfig = env['CRASH_SERVER'] === 'real'
    ? dataServer(env['LAKEBRIDGE_ROOT']!, { LB_BRIDGE_URL: bridge.url, LB_DATASET_ID: bridge.datasetId, LB_AGENT_TOKEN: bridge.agentToken }, mark ? { mark } : undefined)
    : scriptedServer(bridge, mark ? { mark } : undefined);
  const pool = new McpClientPool();
  await pool.connect(server);
  const model = scriptedModel(policies[env['CRASH_POLICY'] ?? 'operator']!);
  const s = await startDataSession({ store: new PostgresStore(env['CRASH_DB']!), model, pool, tenantId: TENANT, modelName: MODEL });
  const runId = env['CRASH_RUN']!;
  const action = env['CRASH_ACTION'];
  const out = action === 'start' ? await s.start(runId, env['CRASH_INPUT']!)
    : action === 'resume' ? await s.resume(runId, env['CRASH_INPUT']!)
      : await s.recover(runId);
  process.stdout.write(`RESULT ${JSON.stringify(out)}\n`);
  process.stdout.write(`REQUESTS ${JSON.stringify(model.requests)}\n`);
  if (env['CRASH_HOLD'] === '1') {                                   // K3: stay at the waiting point until the parent kills us
    process.stdout.write('HOLD\n');
    await new Promise<never>(() => { setInterval(() => {}, 60_000); });
  }
  await s.close();
}
main().then(() => process.exit(0), error => { process.stderr.write(String(error?.stack ?? error) + '\n'); process.exit(1); });

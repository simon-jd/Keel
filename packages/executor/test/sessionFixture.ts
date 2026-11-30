import { appendFileSync } from 'node:fs';
import { join } from 'node:path';
import { Client } from 'pg';
import { z } from 'zod';
import { actionKey, canonical, hash } from 'runtime/actions';
import { runAgent } from 'runtime/loop';
import { createHarness, loadProfile } from 'runtime/kernel';
import type { Hook } from '../../runtime/src/hooks.js';
import { cancelFrame } from '../../runtime/src/frames.js';
import { defineTool } from 'runtime/tools';
import type { Task } from 'runtime/types';
import type { ModelClient } from 'models/types';
import { createGuard } from '../../guard/src/policy.js';
import { guardHooks } from '../../hooks/src/builtin/guard.js';
import { createSessionsApp } from '../../../services/api/src/routes/sessions.js';
import { AssignmentReceiver, type Publication } from '../src/assignment.js';
import { SessionHost, type RegisteredLoop } from '../src/reconcileHost.js';
import { activeEntry, type ReconcileStore } from '../src/reconcileStore.js';
import { lookupReconcile, submitFromTool, type ToolRecovery } from '../src/reconcile.js';
import { composeSessions } from '../src/sessions.js';
import { RunnerDouble } from './runnerDouble.js';

export interface SessionFixture {
  publication: Publication;
  profile: 'C0' | 'C1';
  policy?: boolean;
  manual?: boolean;
  transform?: boolean;
  secondCall?: boolean;
  nullResult?: boolean;
  directory: string;
}
export const fixtureToken = 'local-session-integration-test-token';
export const fixtureArgs = {
  value: 'x'
};
export const fixtureInput = 'Write one record';
export const toolName = 'write_record';

export async function buildSession(url: string, config: SessionFixture) {
  const db = new Client({ connectionString: url });
  await db.connect();
  const { publication, directory } = config;
  const owner = new AssignmentReceiver(publication.assignment, publication.mode).install(publication);
  const tenantId = owner.binding.tenantId;
  const runner = new RunnerDouble(join(directory, 'runner.json'));
  if (config.manual)
    runner.admit = req => ({
      operationId: req.operationId,
      status: 'UNKNOWN',
      error: { code: 'internal', message: 'unresolved fixture operation' }
    });
  const pin = async (runId: string, key: string, args: unknown) => ({
    runId,
    actionKey: key,
    binding: owner.binding,
    toolKind: 'run_command' as const,
    args: { record: args },
    expectedRevision: 1,
    timeoutMs: 60_000,
    toolBinding: { tool: toolName, argsHash: hash(args), adapterVersion: '1' },
  });
  const recovery: ToolRecovery = {
    tool: toolName,
    adapterVersion: '1',
    deps: {
      db,
      executor: runner,
      policyVersion: 'one',
      owners: new Map([[owner.binding.workspaceId, owner]])
    },
    pinIntent: pin,
    fromPending: pin,
    async render(row) {
      return config.nullResult ? null : { value: row.operation?.result ?? null };
    },
  };
  const tool = defineTool({
    name: toolName,
    description: 'Write one fixture record',
    schema: z.object({ value: z.string() }),
    sideEffect: true,
    async run(args, ctx) {
      const row = await submitFromTool(await pin(ctx.runId, ctx.actionKey, args), recovery.deps);
      if (row.outcome === 'manual' || row.outcome === 'pending') throw Error('ACTION_UNKNOWN');
      return recovery.render(row);
    },
    lookup: key => lookupReconcile(key, recovery),
  });
  const model: ModelClient = {
    async *
      stream(request) {
      appendFileSync(join(directory, 'models.jsonl'), JSON.stringify(request.messages) + '\n', { flush: true });
      if (request.messages.some(m => m.role === 'tool'))
        yield { text: 'done' };
      else
        yield {
          toolCalls: [
            { id: 'write-one', name: toolName, args: fixtureArgs },
            ...(config.secondCall ? [{ id: 'write-two', name: toolName, args: { value: 'later' } }] : [])
          ]
        };
    }
  };
  const loaded = await loadProfile(config.profile);
  const hook: Hook | undefined = config.transform ? {
    name: 'fixture-post',
    events: ['PostTool'],
    async run() {
      return { kind: 'modify', patch: { display: 'transformed by the registered hook' } };
    }
  } :
    undefined;
  const { sha256: _originalDigest, ...fields } = loaded;
  const profile = hook ? { ...fields, hooks: [hook.name, ...fields.hooks] } : loaded;
  const guard = config.policy ? createGuard({ allowUntainted: [toolName], plan: [toolName] }) : undefined;
  const task: Task = { tenantId, input: fixtureInput, model: 'local', capabilities: [toolName] };
  let store: ReconcileStore;
  const recipe: RegisteredLoop = {
    digest: hash([profile, task, guard?.policyHash ?? null, tool.definition]),
    http: { profile: config.profile, agent: 'unit', model: 'local', capabilities: [toolName] },
    async assignment() {
      return publication.assignment;
    },
    bind(value) {
      store = value;
    },
    async mayDrive(_id, current) {
      return canonical(current) === canonical(task);
    },
    async authorize(current, binding, args, prior) {
      if (
        canonical(current) !== canonical(task) || binding.tool !== toolName || binding.tenantId !== tenantId ||
        binding.argsHash !== hash(args))
        return null;
      return guard ? { kind: 'policy', version: guard.policyHash } : prior?.kind === 'human' ? prior : null;
    },
    async drive(id, t, mode, signal) {
      const approvals = activeEntry.getStore()!.approvals!;
      if (config.profile === 'C0')
        return runAgent(id, t, {
          store,
          tools: [tool],
          model,
          budget: profile.budget,
          approvals,
          ...(guard ? { security: guard } : {}),
          signal
        });
      const confirmed = await db.query(
        "SELECT 1 FROM run_events WHERE run_id=$1 AND type='resume_accepted' AND payload_json->'approval'->>'actionKey'=$2",
        [id, actionKey(id, 1, toolName, fixtureArgs)]);
      const approval = {
        tenantId,
        runId: id,
        tool: toolName,
        argsHash: hash(fixtureArgs),
        actionKey: actionKey(id, 0, toolName, fixtureArgs)
      };
      const guardInput = {
        taskHash: hash(t.input),
        capabilities: [toolName],
        plan: [toolName],
        tools: { [toolName]: { sideEffect: true } },
        trustedText: t.input,
        tenantId,
        runId: id,
        ...(confirmed.rowCount ? { approvals: [approval] } : {})
      };
      const harness = createHarness({
        store,
        profile,
        model,
        tools: [tool],
        approvals: () => approvals,
        extensions: [
          ...(hook ? [{ name: 'approval', hooks: [hook] }] : []),
          { name: 'guard', hooks: guardHooks('all-prov', guardInput as Parameters<typeof guardHooks>[1]) }
        ]
      });
      const outcome =
        await cancelFrame.run(signal, () => mode === 'start' ? harness.run(id, t) : harness.resume(id));
      appendFileSync(
        join(directory, 'drives.jsonl'),
        JSON.stringify({ mode, status: outcome.status, reason: outcome.errorCode }) + '\n');
      return outcome;
    }
  };
  const host = new SessionHost({
    connectionString: url,
    tenantId,
    sessionToken: fixtureToken,
    recipes: new Map([[config.profile, recipe]]),
    adapters: [{ tool, recovery }],
    coordinator: {
      async acquire() {
        return owner;
      },
      facts: {
        async inspect() {
          return { kind: 'unavailable' };
        }
      }
    }
  });
  const service = composeSessions(host, (mounted, tools) => createSessionsApp({
    store: mounted,
    tools,
    model,
    tenantId,
    token: fixtureToken,
    modelName: 'local',
    ...(hook ? { askHook: hook } : {})
  }));
  const request = (path: string, method = 'GET', data?: unknown, headers: Record<string, string> = {}) =>
    service.app.fetch(new Request('http://executor.test/v1/sessions' + path, {
      method,
      headers: { authorization: 'Bearer ' + fixtureToken, 'content-type': 'application/json', ...headers },
      ...(data === undefined ? {} : { body: JSON.stringify(data) })
    }));
  return {
    host,
    request,
    async close() {
      try {
        await host.close();
      } finally {
        await db.end();
      }
    }
  };
}

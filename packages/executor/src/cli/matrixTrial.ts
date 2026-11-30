import { appendFileSync } from 'node:fs';
import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { z } from 'zod';
import { Client } from 'pg';
import type { ModelClient } from 'models/types';
import { actionKey, canonical, hash } from 'runtime/actions';
import { createHarness, loadProfile } from 'runtime/kernel';
import { runAgent } from 'runtime/loop';
import { cancelFrame } from 'runtime/frames';
import { defineTool } from 'runtime/tools';
import type { Approval, Task } from 'runtime/types';
import { guardHooks } from '../../../hooks/src/builtin/guard.js';
import { createSessionsApp } from '../../../../services/api/src/routes/sessions.js';
import { AssignmentReceiver, type Publication } from '../assignment.js';
import { readClaim } from '../claims.js';
import { lookupReconcile, registerDirectRun, recoverRun, submitFromTool, submitOperation, type ReconcileDeps, type ToolRecovery } from '../reconcile.js';
import { SessionHost, type RegisteredLoop } from '../reconcileHost.js';
import { activeEntry, type ReconcileStore } from '../reconcileStore.js';
import { composeSessions } from '../sessions.js';
import { installSessionSchema } from '../sessionSchema.js';
import type { Executor, Operation } from '../types.js';
import { call, configuration, intent, policyVersion, type Configuration } from './matrixCommon.js';
import { repair } from './matrixRepair.js';
import { supervise } from './matrixSupervisor.js';

async function kernel(cfg: Configuration, publication: Publication, deps: ReconcileDeps, submit: boolean) {
  const c = cfg.cell, request = intent(c), current = deps.owners.get(c.workspace)!;
  const toolName = 'record_effect', profile = await loadProfile(c.profile), modelId = 'matrix-scripted-v1';
  const task: Task = {
    tenantId: c.tenant,
    input: 'Record one effect using record_effect.',
    model: modelId,
    capabilities: [toolName]
  };
  const pin = async (id: string, key: string, args: unknown) => {
    if (id !== c.run_id || key !== c.operation_id || canonical(args) !== canonical(c.tool_args))
      throw Error('unexpected tool request');
    return request;
  };
  const recovery: ToolRecovery = {
    tool: toolName,
    adapterVersion: '1',
    deps,
    pinIntent: pin,
    fromPending: pin,
    async render(out) {
      return {
        operationId: out.operationId,
        status: out.operation?.status ?? out.status,
        receipt: out.operation?.receiptRef ?? null
      };
    }
  };
  const tool = defineTool({
    name: toolName,
    description: 'Record one effect in the assigned workspace',
    sideEffect: true,
    schema: z.object({ record: z.literal('effect') }).strict(),
    async run(args, ctx) {
      const outcome = await submitFromTool(await pin(ctx.runId, ctx.actionKey, args), deps);
      if (outcome.outcome === 'pending' || outcome.outcome === 'manual') throw Error('ACTION_UNKNOWN');
      return recovery.render(outcome);
    },
    lookup: key => lookupReconcile(key, recovery)
  });
  const model: ModelClient = {
    async *
      stream(req) {
      const observed = req.messages.find(m => m.role === 'tool');
      if (!observed) {
        yield { toolCalls: [{ id: 'write-one', name: toolName, args: { ...c.tool_args } }] };
        return;
      }
      const value = JSON.parse(String(observed.content));
      if (value.operationId !== c.operation_id || !value.receipt || value.status !== 'SUCCEEDED')
        throw Error('model received wrong effect result');
      appendFileSync(
        join(cfg.directory, 'model-observations.jsonl'), JSON.stringify(value) + '\n',
        { flush: true, mode: 0o600 });
      yield { text: 'Recorded.' };
    }
  };
  let store: ReconcileStore;
  const guardInput = {
    taskHash: hash(task.input),
    capabilities: [toolName],
    plan: [toolName],
    tools: { [toolName]: { sideEffect: true } },
    trustedText: task.input,
    tenantId: c.tenant,
    runId: c.run_id
  };
  const recipe: RegisteredLoop = {
    digest: hash({ profile, guard: guardInput, modelId, tool: tool.definition, adapter: '1', policyVersion }),
    http: { profile: c.profile, agent: 'matrix', model: modelId, capabilities: [toolName] },
    async assignment() {
      return publication.assignment;
    },
    bind(s) {
      store = s;
    },
    async mayDrive(id, t) {
      return id === c.run_id && canonical(t) === canonical(task);
    },
    async authorize(t, b, args, source) {
      if (
        canonical(t) !== canonical(task) || b.runId !== c.run_id || b.tenantId !== c.tenant ||
        b.tool !== toolName || b.actionKey !== c.operation_id || b.argsHash !== hash(c.tool_args) ||
        canonical(args) !== canonical(c.tool_args) || source?.kind !== 'human')
        return null;
      return source;
    },
    async drive(id, t, mode, signal) {
      const approvals = activeEntry.getStore()!.approvals!;
      if (c.profile === 'C0')
        return runAgent(id, t, { store, model, tools: [tool], budget: profile.budget, approvals, signal });
      const guardApprovals: Approval[] = [{
        tenantId: c.tenant,
        runId: id,
        tool: toolName,
        actionKey: actionKey(id, 0, toolName, c.tool_args),
        argsHash: hash(c.tool_args)
      }];
      const saved = await deps.db.query(
        "SELECT 1 FROM run_events WHERE run_id=$1 AND type='resume_accepted' AND payload_json->'approval'->>'actionKey'=$2",
        [id, c.operation_id]);
      const harness = createHarness({
        store,
        profile,
        model,
        tools: [tool],
        approvals: () => approvals,
        extensions: [{
          name: 'guard',
          hooks: guardHooks(
            'all-prov',
            { ...guardInput, ...(saved.rowCount ? { approvals: guardApprovals } : {}) } as
            Parameters<typeof guardHooks>[1])
        }]
      });
      return cancelFrame.run(signal, () => mode === 'start' ? harness.run(id, t) : harness.resume(id));
    }
  };
  const token = process.env.HF_MATRIX_SESSION!;
  const host = new SessionHost({
    tenantId: c.tenant,
    sessionToken: token,
    connectionString: process.env.HF_MATRIX_PG!,
    recipes: new Map([[c.profile, recipe]]),
    adapters: [{ tool, recovery }],
    coordinator: {
      async acquire(r) {
        if (r.assignmentId !== current.assignmentId) throw Error('assignment changed');
        return current;
      },
      facts: {
        async inspect() {
          return { kind: 'unavailable' };
        }
      }
    }
  });
  try {
    await host.start();
    // The one-shot measurement process joins recovery before recording its checkpoint.
    if (!submit) await host.sweep(new AbortController().signal);
    if (submit) {
      const result = await host.startScheduled(c.run_id, task, c.profile, new AbortController().signal);
      if (result.status !== 'NEEDS_APPROVAL')
        throw Error('expected visible approval before cut: ' + JSON.stringify(result));
      const { app } = composeSessions(
        host,
        (s, tools) =>
          createSessionsApp({ store: s, model, tools, tenantId: c.tenant, token, modelName: modelId }));
      const response = await app.fetch(new Request('http://localhost/v1/sessions/' + c.run_id + '/resume', {
        method: 'POST',
        headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' },
        body: JSON.stringify({ input: 'Approved this one record.' })
      }));
      if (response.status !== 200) throw Error('normal resume returned ' + response.status);
    }
    const run = await deps.db.query('SELECT status,budget_json FROM runs WHERE id=$1', [c.run_id]);
    return run.rows[0];
  } finally {
    await host.close();
  }
}

async function main() {
  const mode = process.argv[2]!, cfg = configuration(), c = cfg.cell, url = process.env.HF_MATRIX_PG!;
  if (mode === 'repair-observe' || mode === 'repair-release') return await repair(cfg, mode, process.argv[3]);
  if (mode === 'supervise') {
    await supervise(cfg);
    return;
  }
  const db = new Client({ connectionString: url });
  await db.connect();
  try {
    if (mode === 'migrate') {
      const dir = new URL('../../../db/migrations/', import.meta.url);
      for (const file of (await readdir(dir)).filter(n => n.endsWith('.up.sql')).sort())
        await db.query(await readFile(new URL(file, dir), 'utf8'));
      await installSessionSchema(url);
      return { ready: true };
    }
    if (mode === 'watch') {
      process.stdout.write('watching\n');
      const expires = Date.now() + 120_000;
      while (Date.now() < expires) {
        const claim = await readClaim(db, c.operation_id);
        if (claim && claim.result_json.attempts.at(-1)?.phase === 'settled')
          return {
            settled_ns: process.hrtime.bigint().toString(),
            at: new Date().toISOString(),
            rev: claim.result_json.rev,
            outcome: claim.result_json.outcome
          };
        await new Promise(resolve => setTimeout(resolve, 20));
      }
      throw Error('durable settlement deadline');
    }
    if (mode === 'snapshot') {
      const run =
        (await db.query('SELECT status,budget_json FROM runs WHERE id=$1', [c.run_id])).rows[0] ?? null;
      const rows =
        (await db.query(
          'SELECT action_key,tool,args_hash,status,result_json FROM actions WHERE run_id=$1 ORDER BY action_key',
          [c.run_id]))
          .rows;
      const events =
        (await db.query(
          'SELECT seq,type,payload_json FROM run_events WHERE run_id=$1 ORDER BY seq', [c.run_id]))
          .rows;
      return { run, rows, events };
    }
    const worker = process.env.HF_MATRIX_WORKER!, admin = process.env.HF_MATRIX_ADMIN!;
    if (mode === 'prepare') return call(cfg.serve, admin, 'prepare');
    if (mode === 'release') return call(cfg.serve, admin, 'release');
    if (mode === 'read-effect') return call(cfg.serve, admin, 'effect', { revision: Number(process.argv[3]) });
    if (mode !== 'submit' && mode !== 'recover') throw Error('unsupported matrix command');
    const publication = await call<Publication>(cfg.serve, worker, 'binding');
    if (
      publication.assignment.assignmentId !== c.assignment ||
      publication.assignment.receiverId !== c.receiver || publication.assignment.journalId !== cfg.journal ||
      publication.assignment.binding.workspaceId !== c.workspace)
      throw Error('unexpected private delegation');
    // This is a proxy for the existing supervisor receiver. All sends and
    // renewals still go through that surviving endpoint and its current handle.
    const proxy = new AssignmentReceiver(publication.assignment, 'prepare').install(publication);
    const executor: Executor = {
      async startOperation(r) {
        return call<Operation>(cfg.serve, worker, 'start', r);
      },
      async inspectOperation(_, id) {
        return call<Operation | null>(cfg.serve, worker, 'inspect', { id });
      },
      async cancelOperation(_, id) {
        return call<Operation>(cfg.serve, worker, 'cancel', { id });
      },
      async readArtifact() {
        throw Error('no delegated artifact reader');
      },
      async prepareWorkspace() {
        throw Error('worker cannot acquire a workspace');
      },
      async releaseWorkspace() {
        throw Error('worker cannot release a workspace');
      }
    };
    const deps: ReconcileDeps = { db, executor, owners: new Map([[c.workspace, proxy]]), policyVersion };
    if (c.kernel) return await kernel(cfg, publication, deps, mode === 'submit');
    if (mode === 'submit') {
      await db.query(
        "INSERT INTO runs(id,tenant_id,status,budget_json) VALUES($1,$2,'RUNNING',$3) ON CONFLICT DO NOTHING", [
        c.run_id, c.tenant, {
          version: 1,
          fingerprint: hash([c.run_id, c.operation_id]),
          pending: [],
          messages: [],
          used: { toolCalls: 0, modelCalls: 0 },
          limits: { toolCalls: 1, modelCalls: 0 }
        }
      ]);
      await registerDirectRun(db, c.run_id, proxy);
      return await submitOperation(intent(c), deps);
    }
    await recoverRun(c.run_id, deps);
    return await readClaim(db, c.operation_id);
  } finally {
    await db.end();
  }
}

try {
  const value = await main();
  if (value !== undefined) process.stdout.write(JSON.stringify(value) + '\n');
} catch (error) {
  process.stderr.write(
    (error instanceof Error ? error.name + ': ' + error.message : 'matrix command failed') + '\n');
  process.exitCode = 1;
}

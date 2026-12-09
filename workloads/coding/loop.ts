import type { ModelClient } from 'models/types';
import { createHarness, type Harness, type HarnessConfig } from 'runtime/kernel';
import { operationIdFor } from '../../packages/executor/src/reconcileTypes.js';
import { cancelFrame } from 'runtime/frames';
import { canonical, hash } from 'runtime/actions';
import type { Task } from 'runtime/types';
import type { AssignmentRequest } from '../../packages/executor/src/assignment.js';
import type { RegisteredLoop } from '../../packages/executor/src/reconcileHost.js';
import { activeEntry } from '../../packages/executor/src/reconcileStore.js';
import { createCodingWorkload, type CodingConfig } from './tools.js';

/** The model span names the runner operations its response requests: first-attempt ids, runner-backed tools only
 * (the kernel returns either every key of the response or none). */
export function traceModel(model: ModelClient, runnerTools: ReadonlySet<string>): ModelClient {
  return {
    ...(model.localJudgeProfile === undefined ? {} : { localJudgeProfile: model.localJudgeProfile }),
    ...(model.tokenize ? { tokenize: (messages, tools, alias) => model.tokenize!(messages, tools, alias) } : {}),
    async *stream(req, opts) {
      const operationIdOf = opts.operationIdOf ?? ((key: string) => operationIdFor(key, 1));
      const keysFor = opts.actionKeysFor;
      const actionKeysFor = keysFor && ((calls: { name: string; args: unknown }[]) => {
        const keys = keysFor(calls);
        return keys.length === calls.length ? keys.filter((_, i) => runnerTools.has(calls[i]!.name)) : [];
      });
      yield* model.stream(req, { ...opts, operationIdOf, ...(actionKeysFor ? { actionKeysFor } : {}) });
    },
  };
}

/** A scheduler supplies a registered assignment and the identity of its pinned
 * model and optional extensions. The session host validates human decision IDs. */
export function createCodingLoop(config: Omit<CodingConfig, 'humanApprovals'> & {
  assignment: AssignmentRequest; task: Task; recipeVersion: string;
} & Pick<HarnessConfig, 'model' | 'profile' | 'extensions' | 'sampling'>) {
  const { assignment, task, recipeVersion, profile, model, sampling } = config;
  if (!recipeVersion || canonical(assignment.binding) !== canonical(config.binding) ||
    assignment.sourceId !== config.sourceId || assignment.profileId !== config.profileId ||
    task.tenantId !== assignment.binding.tenantId) throw Error('inconsistent coding recipe');
  if (/^W[0-3]$/.test(profile.name) !== Boolean(config.writeStaleness) ||
    (config.writeStaleness && config.writeStaleness.profile !== profile)) throw Error('write-staleness profile mismatch');
  // Coding-ablation profiles: only E3 (the profile with a subagent) has the finish reviewer.
  if (config.reviewer && !(/^E[0-3]$/.test(profile.name) && profile.subagents) ||
    /^E[0-3]$/.test(profile.name) && profile.subagents !== Boolean(config.reviewer)) throw Error('coding-ablation reviewer mismatch');
  const workload = createCodingWorkload({ ...config, humanApprovals: () => activeEntry.getStore()?.approvals ?? [] });
  const hooks = workload.extension.hooks!;
  if (!hooks.every(hook => profile.hooks.includes(hook.name))) throw Error('coding command approval hook is required');
  const extensions = [workload.extension, ...config.extensions ?? [], ...workload.studyContext ? [workload.studyContext] : []];
  const { binding, sandbox } = config;
  const policyVersion = hash([recipeVersion, config.reconciliation.policyVersion, config.mode, config.profileId,
    sandbox ? [sandbox.network, sandbox.cpus, sandbox.memoryBytes, sandbox.pids, sandbox.workspaceBytes] : null]);
  const digest = hash({ version: 'coding/v1', recipeVersion, policyVersion, task, profile, sampling: sampling ?? null,
    workspace: [binding.tenantId, binding.runId, binding.workspaceId, assignment.runner, assignment.journalId, assignment.sourceId, assignment.sourceDigest],
    ...(config.writeStaleness ? { race: [config.writeStaleness.race.resource, config.writeStaleness.race.timing] } : {}),
    evidence: config.refreshEvidence ?? true, target: config.verifyTarget ?? false,
    ...(config.reviewer ? { reviewer: config.reviewer.identity } : {}),
    extensions: extensions.map(e => e.name), tools: workload.tools.map(t => t.definition) });
  let harness: Harness;
  const recipe: RegisteredLoop = {
    digest,
    async assignment() { return assignment; },
    async mayDrive(id, requested) { return id === config.sessionId && canonical(requested) === canonical(task); },
    async authorize(requested, a, args, prior) {
      if (a.runId !== config.sessionId || a.tenantId !== binding.tenantId || a.argsHash !== hash(args) ||
        canonical(requested) !== canonical(task) || !workload.adapters.some(pair => pair.tool.name === a.tool)) return null;
      if (prior?.kind === 'human') return prior;
      if (prior && prior.version !== policyVersion) return null;
      return workload.allowsRead(a, args) || workload.allowsCommand(a, args) ? { kind: 'policy', version: policyVersion } : null;
    },
    bind(store) {
      harness = createHarness({ store, profile, model: traceModel(model, new Set(workload.adapters.map(pair => pair.tool.name))), tools: workload.tools, approvals: workload.approvals,
        extensions, ...(sampling ? { sampling } : {}) });
    },
    drive(id, requested, invocation, signal) {
      return cancelFrame.run(signal, () => invocation === 'start' ? harness.run(id, requested) : harness.resume(id));
    },
  };
  return { recipe, adapters: workload.adapters };
}

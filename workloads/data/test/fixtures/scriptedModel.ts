import type { ChatChunk, ChatRequest, ModelClient, StreamOptions } from 'models/types';
import { REMINDER_PREFIX, STATE_PREFIX } from 'runtime/systemPrompt';

export type Seen = { id: string; name: string; args: Record<string, unknown>; result: Record<string, unknown> | null; round: number };
export type View = { req: ChatRequest; task: string; users: string[]; results: Seen[]; lastRound: Seen[]; rounds: number; lastUser: string };
export type Act = { text?: string; calls?: { name: string; args: unknown }[]; delayMs?: number; waitFor?: () => Promise<unknown> };
export type Policy = (view: View) => Act;

/** Stateless: every decision comes from the request it receives, so a round re-asked after a restart repeats. */
export function viewOf(req: ChatRequest): View {
  const messages = req.messages.filter(message => !(message.role === 'system' && message.content.startsWith(STATE_PREFIX)) && !(message.role === 'user' && message.content.startsWith(REMINDER_PREFIX)) && message.role !== 'system');
  const calls = new Map<string, { name: string; args: Record<string, unknown>; round: number }>();
  const results: Seen[] = [];
  const users: string[] = [];
  let rounds = 0;
  for (const message of messages) {
    if (message.role === 'user') users.push(message.content);
    if (message.role === 'assistant') {
      rounds++;
      for (const call of message.toolCalls ?? []) calls.set(call.id, { name: call.name, args: call.args as Record<string, unknown>, round: rounds });
    }
    if (message.role === 'tool' && message.toolCallId) {
      const call = calls.get(message.toolCallId);
      if (!call) continue;
      let result: Record<string, unknown> | null = null;
      try { result = JSON.parse(message.content) as Record<string, unknown>; } catch { result = null; }
      results.push({ id: message.toolCallId, name: call.name, args: call.args, result, round: call.round });
    }
  }
  return { req, task: users[0] ?? '', users, results, lastRound: results.filter(item => item.round === rounds), rounds, lastUser: messages.filter(m => m.role === 'user').at(-1)?.content ?? '' };
}

export type ScriptedModel = ModelClient & { requests: ChatRequest[] };
export function scriptedModel(policy: Policy): ScriptedModel {
  const requests: ChatRequest[] = [];
  return {
    requests,
    async *stream(req: ChatRequest, opts: StreamOptions): AsyncIterable<ChatChunk> {
      requests.push(structuredClone(req));
      opts.signal.throwIfAborted();
      const view = viewOf(req);
      const act = policy(view);
      if (act.delayMs) await new Promise(resolve => setTimeout(resolve, act.delayMs));
      if (act.waitFor) await act.waitFor();
      const calls = (act.calls ?? []).map((call, index) => ({ id: `c${view.rounds + 1}_${index}`, name: call.name, args: call.args }));
      yield { text: act.text ?? (calls.length ? '' : 'done'), toolCalls: calls };
    },
  };
}

export const T = (name: string) => `lakebridge.${name}`;
export const isUnknown = (seen: Seen | undefined) => (seen?.result?.['holdfast'] as { outcome?: string } | undefined)?.outcome === 'unknown';
export const lastOf = (view: View, name: string) => view.results.filter(item => item.name === T(name)).at(-1);
export function approvalIn(text: string): { approvalId: string; planHash: string } | undefined {
  const id = text.match(/approval_id=(\S+)/)?.[1];
  const hash = text.match(/plan_hash=([0-9a-f]{64})/)?.[1];
  return id && hash ? { approvalId: id, planHash: hash } : undefined;
}

/** Task text: "refresh consumer <c> from <release|null> to <release>" or "rebuild consumer <c> at <release>". */
export function parseTask(task: string): { consumer: string; from: string | null; to: string; rebuild: boolean } {
  const refresh = task.match(/refresh consumer (\S+) from (\S+) to (\S+)/);
  if (refresh) return { consumer: refresh[1]!, from: refresh[2] === 'null' ? null : refresh[2]!, to: refresh[3]!, rebuild: false };
  const rebuild = task.match(/rebuild consumer (\S+) at (\S+)/);
  if (rebuild) return { consumer: rebuild[1]!, from: rebuild[2]!, to: rebuild[2]!, rebuild: true };
  throw new Error('scripted model: unknown task ' + task);
}

/** Compare → create → (human approval) → execute; retry an unknown execute in a new round; stop on a final error. */
export function operator(options: { retryUnknown?: boolean; afterJob?: (view: View, job: Seen) => Act } = {}): Policy {
  return view => {
    const task = parseTask(view.task);
    const compare = lastOf(view, 'compare_releases');
    const create = lastOf(view, 'create_refresh_plan');
    const execute = lastOf(view, 'execute_refresh');
    if (!compare) return { calls: [{ name: T('compare_releases'), args: { request: { consumer_id: task.consumer, from_release: task.from, to_release: task.to } } }] };
    if (!create) {
      const data = compare.result?.['data'] as { comparison_id?: string } | undefined;
      if (!data?.comparison_id) return { text: 'compare failed' };
      return { calls: [{ name: T('create_refresh_plan'), args: { request: { comparison_id: data.comparison_id, consumer_id: task.consumer, rebuild: task.rebuild } } }] };
    }
    const plan = create.result?.['data'] as { plan_id?: string } | undefined;
    const approval = approvalIn(view.lastUser) ?? view.users.map(approvalIn).filter(Boolean).at(-1);
    if (!execute) {
      if (!plan?.plan_id || !approval) return { text: 'waiting for approval' };
      return { calls: [{ name: T('execute_refresh'), args: { request: { plan_id: plan.plan_id, approval_id: approval.approvalId } } }] };
    }
    if (execute.result?.['ok'] === true) return options.afterJob ? options.afterJob(view, execute) : { text: 'refresh submitted' };
    if (isUnknown(execute) && options.retryUnknown !== false) return { calls: [{ name: T('execute_refresh'), args: execute.args }] };
    return { text: `stopped: ${(execute.result?.['error'] as { code?: string } | undefined)?.code ?? 'unknown'}` };
  };
}

/** Real stack: compare may answer PENDING; the model waits for the worker, then repeats the identical compare. After a
 * job is submitted it waits for SUCCEEDED and reads it with get_refresh_job. */
export function realOperator(io: { waitComparison(id: string): Promise<unknown>; waitJob(id: string): Promise<unknown> }, options: { retryUnknown?: boolean; readJob?: boolean } = {}): Policy {
  return view => {
    const task = parseTask(view.task);
    const compares = view.results.filter(r => r.name === T('compare_releases'));
    const compare = compares.at(-1);
    const compareArgs = { request: { consumer_id: task.consumer, from_release: task.from, to_release: task.to } };
    if (!compare) return { calls: [{ name: T('compare_releases'), args: compareArgs }] };
    const cmp = compare.result?.['data'] as { comparison_id?: string; state?: string } | undefined;
    const create = lastOf(view, 'create_refresh_plan');
    if (!create && cmp?.state !== 'COMPLETE') {
      if (!cmp?.comparison_id || compares.length > 3) return { text: 'compare failed' };
      return { calls: [{ name: T('compare_releases'), args: compareArgs }], waitFor: () => io.waitComparison(cmp.comparison_id!) };
    }
    if (!create) return { calls: [{ name: T('create_refresh_plan'), args: { request: { comparison_id: cmp!.comparison_id, consumer_id: task.consumer, rebuild: task.rebuild } } }] };
    const plan = create.result?.['data'] as { plan_id?: string } | undefined;
    const approval = approvalIn(view.lastUser) ?? view.users.map(approvalIn).filter(Boolean).at(-1);
    const execute = lastOf(view, 'execute_refresh');
    if (!execute) {
      if (!plan?.plan_id || !approval) return { text: 'waiting for approval' };
      return { calls: [{ name: T('execute_refresh'), args: { request: { plan_id: plan.plan_id, approval_id: approval.approvalId } } }] };
    }
    if (execute.result?.['ok'] === true) {
      const jobId = (execute.result['data'] as { job_id?: string } | undefined)?.job_id;
      if (options.readJob !== false && jobId && !lastOf(view, 'get_refresh_job')) return { calls: [{ name: T('get_refresh_job'), args: { request: { job_id: jobId } } }], waitFor: () => io.waitJob(jobId) };
      return { text: 'refresh finished' };
    }
    if (isUnknown(execute) && options.retryUnknown !== false) return { calls: [{ name: T('execute_refresh'), args: execute.args }] };
    return { text: `stopped: ${(execute.result?.['error'] as { code?: string } | undefined)?.code ?? 'unknown'}` };
  };
}

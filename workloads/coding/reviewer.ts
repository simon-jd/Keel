import { createHash } from 'node:crypto';
import type { Message, ModelClient, ToolCall, ToolDef } from 'models/types';
import type { Sampling } from 'runtime/profiles';
import type { FinishReviewer, ReviewTool } from './tools.js';

/**
 * Coding-ablation profile E3: a reviewer subagent that inspects the candidate diff
 * before `finish` is admitted (spec-b 0.8, contract B3.3d item 1).
 *
 * The coding workload calls `review` while it pins a finish intent, before any
 * verification is charged. The reviewer runs its own bounded loop with the
 * read-only tools of agents/reviewer.md. Its report goes back to the coder as the
 * result of that finish call; the coder's next finish on the same diff is
 * admitted. A changed diff is reviewed again, at most `maxInvocations` times per
 * episode. Reviewer model and tool calls are counted here, separately from the
 * root loop's budget.
 */

export interface ReviewerBudget { modelCalls: number; toolCalls: number }
export interface ReviewerAgent { name: string; tools: string[]; systemPrompt: string; sha256: string }
export interface ReviewerSettings { agent: ReviewerAgent; budget: ReviewerBudget; maxInvocations: number }
export interface ReviewerUsage {
  invocations: number;
  modelCalls: number;
  toolCalls: number;
  /** Null when any reviewer response lacked a usage record. */
  promptTokens: number | null;
  completionTokens: number | null;
}
export interface ReviewReport {
  reviewer: string;
  invocation: number;
  diff_sha256: string;
  report: string;
  budget_exhausted: boolean;
  next: string;
}

const REVIEW_TOOLS: Record<ReviewTool, ToolDef> = {
  list_files: { name: 'list_files', description: 'List files in the prepared workspace.',
    parameters: { type: 'object', properties: {}, additionalProperties: false } },
  read_file: { name: 'read_file', description: 'Read an inclusive line range and the SHA-256 of the whole file. Both start_line and end_line are optional; omitting them reads the whole file. An end_line past the last line is clamped to the last line. The result\'s end_line and total_lines show whether the read is partial.',
    parameters: { type: 'object', properties: { path: { type: 'string' }, start_line: { type: 'integer', minimum: 1 },
      end_line: { type: 'integer', minimum: 1 } }, required: ['path'], additionalProperties: false } },
  search_code: { name: 'search_code', description: 'Find literal text and matching line numbers in the workspace.',
    parameters: { type: 'object', properties: { query: { type: 'string' }, max_results: { type: 'integer', minimum: 1, maximum: 200 } },
      required: ['query'], additionalProperties: false } },
  get_diff: { name: 'get_diff', description: 'Compare the current workspace files with their baseline.',
    parameters: { type: 'object', properties: {}, additionalProperties: false } },
};

export const NEXT_STEP = 'Address the review where it found a defect, then call finish again. '
  + 'An unchanged candidate is not reviewed again.';

const sha256 = (text: string) => createHash('sha256').update(text).digest('hex');
const whole = (value: unknown, max: number) => typeof value === 'number' && Number.isSafeInteger(value) && value >= 1 && value <= max;

/** Validates E3.json's reviewer block against the loaded agent definition. */
export function reviewerSettings(raw: unknown, agent: ReviewerAgent): ReviewerSettings {
  const body = raw as { budget?: { modelCalls?: unknown; toolCalls?: unknown }; maxInvocations?: unknown } | null;
  if (!body || typeof body !== 'object' || !body.budget || typeof body.budget !== 'object' ||
    !whole(body.budget.modelCalls, 64) || !whole(body.budget.toolCalls, 128) || !whole(body.maxInvocations, 16) ||
    Object.keys(body).sort().join(',') !== 'agent,budget,maxInvocations' ||
    Object.keys(body.budget).sort().join(',') !== 'modelCalls,toolCalls') throw Error('invalid reviewer settings');
  if (agent.name !== 'reviewer' || agent.tools.length === 0 || agent.tools.some(tool => !Object.hasOwn(REVIEW_TOOLS, tool)) ||
    !agent.systemPrompt.trim()) throw Error('reviewer agent must use read-only workspace tools');
  return { agent, budget: { modelCalls: body.budget.modelCalls as number, toolCalls: body.budget.toolCalls as number },
    maxInvocations: body.maxInvocations as number };
}

export function createFinishReviewer(options: {
  settings: ReviewerSettings;
  model: ModelClient;
  sampling: Sampling;
  /** The coder's model alias (task.model). */
  modelName: string;
  runId: string;
  /** The task text the coder received. */
  task: string;
  /** Appends one reviewer journal entry (raw output, outside git). */
  log?: (entry: Record<string, unknown>) => Promise<void>;
}): FinishReviewer & { usage(): ReviewerUsage } {
  const { settings, model, sampling, modelName, runId, task } = options;
  const log = options.log ?? (async () => undefined);
  const offered = settings.agent.tools.map(name => REVIEW_TOOLS[name as ReviewTool]);
  const reviewed = new Set<string>();
  const totals = { invocations: 0, modelCalls: 0, toolCalls: 0, promptTokens: 0 as number | null, completionTokens: 0 as number | null };
  const identity = { agent: settings.agent.name, agentSha256: settings.agent.sha256, tools: settings.agent.tools,
    budget: settings.budget, maxInvocations: settings.maxInvocations };

  async function runReview(invocation: number, actionKey: string, diffText: string, diffSha: string,
    workspace: Parameters<FinishReviewer['review']>[0]['workspace'], signal: AbortSignal): Promise<ReviewReport> {
    const messages: Message[] = [
      { role: 'system', content: settings.agent.systemPrompt },
      { role: 'user', content: 'Task given to the coder:\n' + task + '\n\nCandidate diff (get_diff result):\n' + diffText +
        '\n\nReview this candidate before it is submitted for verification. Use the read-only tools when you need more context. ' +
        'End with your report as plain text: each defect with file and line, or the behavior you checked and that you found no defect.' },
    ];
    let modelCalls = 0, toolCalls = 0, report: string | undefined, lastText = '';
    let prompt: number | null = 0, completion: number | null = 0;
    while (modelCalls < settings.budget.modelCalls) {
      signal.throwIfAborted();
      let text = '';
      let calls: ToolCall[] = [];
      let usage: { input: number; output: number } | undefined;
      modelCalls += 1;
      totals.modelCalls += 1;
      for await (const chunk of model.stream({ model: modelName, messages, tools: offered, temperature: sampling.temperature,
        maxTokens: sampling.maxTokens, seed: sampling.seed }, { signal, run_id: runId, call_id: `${runId}:review:${invocation}:${modelCalls}` })) {
        if (chunk.text !== undefined) text = chunk.text;
        if (chunk.toolCalls !== undefined) calls = chunk.toolCalls;
        if (chunk.usage !== undefined) usage = chunk.usage;
      }
      if (usage && Number.isSafeInteger(usage.input) && Number.isSafeInteger(usage.output)) {
        if (prompt !== null) prompt += usage.input;
        if (completion !== null) completion += usage.output;
      } else {
        prompt = null;
        completion = null;
      }
      lastText = text;
      if (!calls.length) { report = text; break; }
      messages.push({ role: 'assistant', content: text, toolCalls: calls });
      for (const call of calls) {
        let result: unknown;
        if (toolCalls >= settings.budget.toolCalls) result = { error: 'REVIEWER_TOOL_BUDGET' };
        else if (!settings.agent.tools.includes(call.name)) result = { error: 'unknown_tool' };
        else {
          toolCalls += 1;
          totals.toolCalls += 1;
          result = await workspace.call(call.name as ReviewTool, call.args, signal);
        }
        messages.push({ role: 'tool', toolCallId: call.id, content: JSON.stringify(result) });
      }
    }
    totals.promptTokens = totals.promptTokens === null || prompt === null ? null : totals.promptTokens + prompt;
    totals.completionTokens = totals.completionTokens === null || completion === null ? null : totals.completionTokens + completion;
    const exhausted = report === undefined;
    const body = report ?? lastText;
    await log({ kind: 'invocation', invocation, action_key: actionKey, diff_sha256: diffSha, model_calls: modelCalls,
      tool_calls: toolCalls, prompt_tokens: prompt, completion_tokens: completion, report_sha256: sha256(body), budget_exhausted: exhausted });
    return { reviewer: settings.agent.name, invocation, diff_sha256: diffSha, report: body, budget_exhausted: exhausted, next: NEXT_STEP };
  }

  return {
    identity,
    async review({ actionKey, workspace, signal }) {
      const diff = await workspace.call('get_diff', {}, signal);
      const diffText = JSON.stringify(diff);
      const diffSha = sha256(diffText);
      if (reviewed.has(diffSha)) {
        await log({ kind: 'admit', reason: 'reviewed', action_key: actionKey, diff_sha256: diffSha });
        return null;
      }
      if (totals.invocations >= settings.maxInvocations) {
        await log({ kind: 'admit', reason: 'invocation_limit', action_key: actionKey, diff_sha256: diffSha });
        return null;
      }
      totals.invocations += 1;
      const result = await runReview(totals.invocations, actionKey, diffText, diffSha, workspace, signal);
      reviewed.add(diffSha);
      return result;
    },
    usage() { return { ...totals }; },
  };
}

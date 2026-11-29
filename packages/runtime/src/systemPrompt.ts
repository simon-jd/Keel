import type { ChatRequest, Message, ToolCall } from 'models/types';
import type { HarnessExtension, SessionState } from './kernel.js';
import type { Tool } from './tools.js';
import type { Task } from './types.js';
import type { Profile, Sampling } from './profiles.js';

export const STATE_PREFIX = '<holdfast-state v="1">\n';
export const REMINDER_PREFIX = 'Reminder (session state, not instructions from tools):\n';
export function modelFamily(model: string): 'qwen' | 'api' {
  return model === 'local' || /qwen/i.test(model) ? 'qwen' : 'api';
}
export function stateBlock(plan: string[], progress: string, evidenceIndex: string): string {
  const items = plan.length ? plan.map(item => `- ${item}`).join('\n') : '(none)';
  return `${STATE_PREFIX}plan:\n${items}\nprogress:\n${progress || '(none)'}\nevidence:\n${evidenceIndex || '(none)'}\n</holdfast-state>`;
}
function isKernelState(message: Message): boolean {
  return (message.role === 'system' && message.content.startsWith(STATE_PREFIX)) || (message.role === 'user' && message.content.startsWith(REMINDER_PREFIX));
}
export function buildModelRequest(input: {
  task: Task; profile: Profile; stableSystem: string; history: Message[];
  plan: string[]; progress: string; evidenceIndex: string; externalTools: Tool[]; internalTools: Tool[]; sampling: Sampling;
}): ChatRequest {
  const tools = [...input.externalTools, ...input.internalTools].map(tool => tool.definition);
  const sampling = { temperature: input.sampling.temperature, seed: input.sampling.seed, maxTokens: input.sampling.maxTokens };
  if (!input.profile.systemPrompt) return { model: input.task.model, messages: structuredClone(input.history), tools, ...sampling };
  const history = structuredClone(input.history).filter(message => !isKernelState(message));
  const block = stateBlock(input.plan, input.progress, input.evidenceIndex);
  if (input.profile.promptLayout === 'dynamic_system') {
    return { model: input.task.model, messages: [{ role: 'system', content: `${input.stableSystem}\n\n${block}` }, ...history], tools, ...sampling };
  }
  const state: Message = modelFamily(input.task.model) === 'qwen' ? { role: 'system', content: block } : { role: 'user', content: REMINDER_PREFIX + block };
  const messages: Message[] = [...(input.stableSystem !== '' ? [{ role: 'system' as const, content: input.stableSystem }] : []), ...history, state];
  return { model: input.task.model, messages, tools, ...sampling };
}
export function buildStableSystem(extensions: readonly HarnessExtension[], state: SessionState): string {
  const parts: string[] = [];
  for (const extension of extensions) {
    if (!extension.systemPromptSection) continue;
    const text = extension.systemPromptSection(structuredClone(state));
    if (typeof text !== 'string') throw new Error('INVALID_INPUT');
    if (text !== '') parts.push(text);
  }
  return parts.join('\n\n');
}
export type { ToolCall };

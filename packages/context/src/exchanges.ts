import type { Message } from 'models/types';
import { REMINDER_PREFIX, STATE_PREFIX } from '../../runtime/src/systemPrompt.js';

export const SUMMARY_PREFIX = '<holdfast-summary v="1"';
export const NOTES_PREFIX = '<holdfast-notes v="1">\n';

export interface Segment {
  start: number;
  end: number;
  kind: 'system' | 'task' | 'carried' | 'state' | 'user' | 'exchange';
  complete: boolean;
}

export function parseCarriedSummary(content: string): { decisions: unknown; constraints?: unknown; unresolvedItems?: unknown; artifactRefs?: unknown; task?: unknown; evidenceIds?: unknown } | undefined {
  if (!content.startsWith(SUMMARY_PREFIX)) return undefined;
  const start = content.indexOf('{');
  const end = content.lastIndexOf('}');
  if (start < 0 || end <= start) return undefined;
  try {
    const value: unknown = JSON.parse(content.slice(start, end + 1));
    if (!value || typeof value !== 'object' || !Array.isArray((value as { decisions?: unknown }).decisions)) return undefined;
    return value as { decisions: unknown };
  } catch {
    return undefined;
  }
}

function taskIndex(messages: readonly Message[]): number | undefined {
  for (let index = 0; index < messages.length; index += 1) {
    const message = messages[index]!;
    if (message.role !== 'user') continue;
    if (parseCarriedSummary(message.content) || message.content.startsWith(NOTES_PREFIX)) continue;
    if (message.content.startsWith(STATE_PREFIX) || message.content.startsWith(REMINDER_PREFIX)) continue;
    return index;
  }
  return undefined;
}

function exchangeComplete(messages: readonly Message[], start: number, end: number): boolean {
  const calls = new Set<string>();
  for (let index = start; index <= end; index += 1) {
    const message = messages[index]!;
    if (message.role === 'assistant') for (const call of message.toolCalls ?? []) calls.add(call.id);
  }
  const answered = new Set<string>();
  for (let index = start; index <= end; index += 1) {
    const message = messages[index]!;
    if (message.role !== 'tool') continue;
    if (!message.toolCallId || !calls.has(message.toolCallId)) return false;
    answered.add(message.toolCallId);
  }
  for (const id of calls) if (!answered.has(id)) return false;
  return calls.size > 0 || start === end;
}

/** Group a transcript into system, task, carried, state, user, and tool-exchange segments. */
export function segments(messages: Message[]): Segment[] {
  const count = messages.length;
  const ranges: { start: number; end: number }[] = [];
  for (let index = 0; index < count; index += 1) {
    const message = messages[index]!;
    if (message.role !== 'assistant' || !message.toolCalls?.length) continue;
    const ids = new Set(message.toolCalls.map(call => call.id));
    let end = index;
    for (let later = index + 1; later < count; later += 1) {
      const candidate = messages[later]!;
      if (candidate.role === 'tool' && candidate.toolCallId && ids.has(candidate.toolCallId)) end = later;
    }
    ranges.push({ start: index, end });
  }
  ranges.sort((left, right) => left.start - right.start || left.end - right.end);
  const merged: { start: number; end: number }[] = [];
  for (const range of ranges) {
    const last = merged[merged.length - 1];
    if (last && range.start <= last.end) last.end = Math.max(last.end, range.end);
    else merged.push({ ...range });
  }
  const covered = new Array<boolean>(count).fill(false);
  const opening = new Map<number, Segment>();
  for (const range of merged) {
    for (let index = range.start; index <= range.end; index += 1) covered[index] = true;
    opening.set(range.start, { start: range.start, end: range.end, kind: 'exchange', complete: exchangeComplete(messages, range.start, range.end) });
  }
  const taskAt = taskIndex(messages);
  const out: Segment[] = [];
  for (let index = 0; index < count; index += 1) {
    const exchange = opening.get(index);
    if (exchange) {
      out.push(exchange);
      index = exchange.end;
      continue;
    }
    if (covered[index]) continue;
    const message = messages[index]!;
    if (message.role === 'system') out.push({ start: index, end: index, kind: 'system', complete: true });
    else if (message.role === 'user' && (parseCarriedSummary(message.content) || message.content.startsWith(NOTES_PREFIX))) out.push({ start: index, end: index, kind: 'carried', complete: true });
    else if (message.role === 'user' && (message.content.startsWith(STATE_PREFIX) || message.content.startsWith(REMINDER_PREFIX))) out.push({ start: index, end: index, kind: 'state', complete: true });
    else if (index === taskAt) out.push({ start: index, end: index, kind: 'task', complete: true });
    else if (message.role === 'user') out.push({ start: index, end: index, kind: 'user', complete: true });
    else if (message.role === 'tool') out.push({ start: index, end: index, kind: 'exchange', complete: false });
    else out.push({ start: index, end: index, kind: 'exchange', complete: !message.toolCalls?.length });
  }
  return out;
}

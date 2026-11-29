import { AsyncLocalStorage } from 'node:async_hooks';
import { readFileSync, writeFileSync, writeSync } from 'node:fs';

export const PRECONDITION_WRITE_TOOLS = ['salesforce.update_case_status', 'google.update_event'] as const;

const CASE_ID = /^500[A-Za-z0-9]{12}(?:[A-Za-z0-9]{3})?$/;
const CALENDAR_ID = /^[A-Za-z0-9_.@+-]{1,200}$/;
const EVENT_ID = /^[A-Za-z0-9_-]{1,200}$/;
const THREAD_ID = /^[A-Za-z0-9_-]{1,200}$/;

export function writeTargetFor(tool: string, args: unknown): string | undefined {
  if (!args || typeof args !== 'object' || Array.isArray(args)) return undefined;
  const record = args as Record<string, unknown>;
  if (tool === 'salesforce.update_case_status') {
    if (typeof record.case_id !== 'string' || !CASE_ID.test(record.case_id)) return undefined;
    return `sfdc://Case/${record.case_id}`;
  }
  if (tool === 'google.update_event') {
    if (typeof record.calendarId !== 'string' || !CALENDAR_ID.test(record.calendarId)) return undefined;
    if (typeof record.eventId !== 'string' || !EVENT_ID.test(record.eventId)) return undefined;
    return `calendar://${record.calendarId}/events/${record.eventId}`;
  }
  if (tool === 'google.draft_reply') {
    if (typeof record.thread_id !== 'string' || !THREAD_ID.test(record.thread_id)) return undefined;
    return `gmail://threads/${record.thread_id}`;
  }
  return undefined;
}

export type ArmKey = { runId: string; seq: number; toolCallId: string };
export type ArmValue = { resourceUri: string; version: string };
export interface ArmGate { arm(value: ArmValue): void }

type GateState = { generation: number; settled: boolean; value?: ArmValue };
const gates = new Map<string, GateState>();

function keyOf(key: ArmKey): string {
  return `${key.runId}\0${key.seq}\0${key.toolCallId}`;
}

export function openArmGate(key: ArmKey): ArmGate {
  const id = keyOf(key);
  const generation = (gates.get(id)?.generation ?? 0) + 1;
  const state: GateState = { generation, settled: false };
  gates.set(id, state);
  return {
    arm(value) {
      const current = gates.get(id);
      if (!current || current.generation !== generation || current.settled) return;
      current.value = { resourceUri: value.resourceUri, version: value.version };
    },
  };
}

export function takePrecondition(key: ArmKey): ArmValue | undefined {
  const value = gates.get(keyOf(key))?.value;
  return value ? { resourceUri: value.resourceUri, version: value.version } : undefined;
}

export function settlePrecondition(key: ArmKey): void {
  const id = keyOf(key);
  const current = gates.get(id);
  if (!current) return;
  current.settled = true;
  gates.delete(id);
}

export type ToolCallScope = ArmKey & { tool: string; enabledHooks: readonly string[] };
const scopes = new AsyncLocalStorage<ToolCallScope>();

export function runToolCall<T>(scope: ToolCallScope, fn: () => Promise<T>): Promise<T> {
  return scopes.run(scope, async () => {
    try { return await fn(); }
    finally { settlePrecondition(scope); }
  });
}

export function currentToolCall(): ToolCallScope | undefined {
  return scopes.getStore();
}

export interface EvidenceNote {
  runId: string;
  seq: number;
  toolCallId: string;
  tool: string;
  contentHash: string;
  items: ArmValue[];
  writes: string[];
  failure?: { reason: 'precondition_failed'; resourceUri: string };
}
export type EvidenceSink = (note: EvidenceNote) => Promise<void>;

let bound: EvidenceSink | undefined;

export function bindEvidenceSink(sink: EvidenceSink): void {
  if (bound === sink) return;
  if (bound) throw new Error('EVIDENCE_SINK_BOUND');
  bound = sink;
}

export function evidenceSinkBound(): boolean {
  return bound !== undefined;
}

export function notifyEvidence(note: EvidenceNote): Promise<void> {
  if (!bound) return Promise.resolve();
  return bound(note);
}

export const EVIDENCE_FAILPOINTS = [
  'evidence_after_arm', 'evidence_before_call', 'evidence_after_provider',
  'evidence_before_stale_commit', 'evidence_after_stale', 'evidence_precondition_commit',
] as const;

export function evidenceFailpoint(name: (typeof EVIDENCE_FAILPOINTS)[number]): void {
  if (process.env.HOLDFAST_FAILPOINT !== name) return;
  writeSync(1, `FAILPOINT evidence/${name}\n`);
  process.kill(process.pid, 'SIGKILL');
}

export async function evidenceHold(): Promise<void> {
  const file = process.env.HOLDFAST_EVIDENCE_HOLD;
  if (!file) return;
  writeFileSync(`${file}.reached`, '');
  const started = Date.now();
  for (;;) {
    let text = '';
    try { text = readFileSync(file, 'utf8'); } catch { text = ''; }
    if (text.trim() === 'release') return;
    if (Date.now() - started > 30_000) throw new Error('EVIDENCE_HOLD_TIMEOUT');
    await new Promise(resolve => setTimeout(resolve, 20));
  }
}

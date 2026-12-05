/** Pick the verify operation that belongs to the last finish tool result. */

export interface CheckpointMessage {
  role?: string;
  content?: string;
  toolCallId?: string;
  toolCalls?: { id?: string; name?: string; args?: unknown }[];
}

export interface VerifyRow {
  op: unknown;
  args: unknown;
}

function record(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : null;
}

/** `result_json->'original'->'args'` equals `{"target": true}`. */
function targetTrue(args: unknown): boolean {
  const body = record(args);
  if (!body) return false;
  const keys = Object.keys(body);
  return keys.length === 1 && keys[0] === 'target' && body.target === true;
}

function operationIdOf(content: string | undefined): string | null {
  if (!content) return null;
  let parsed: unknown;
  try { parsed = JSON.parse(content); }
  catch { return null; }
  const verification = record(record(parsed)?.verification);
  const operationId = verification?.operationId;
  return typeof operationId === 'string' && operationId.length > 0 ? operationId : null;
}

/**
 * The last assistant tool call named `finish` names the verify operation.
 * No finish result, no `verification.operationId`, or no row whose operation id
 * matches and whose args are `{"target": true}` yields null (unverified).
 */
export function selectFinishVerification(messages: readonly CheckpointMessage[], rows: readonly VerifyRow[]): unknown | null {
  let callId: string | undefined;
  for (const message of messages) {
    if (message.role !== 'assistant') continue;
    for (const call of message.toolCalls ?? []) {
      if (call.name === 'finish' && typeof call.id === 'string' && call.id.length > 0) callId = call.id;
    }
  }
  if (!callId) return null;
  let operationId: string | null = null;
  for (const message of messages) {
    if (message.role === 'tool' && message.toolCallId === callId) {
      const found = operationIdOf(message.content);
      if (found) operationId = found;
    }
  }
  if (!operationId) return null;
  const row = rows.find(item => record(item.op)?.operationId === operationId && targetTrue(item.args));
  return row?.op ?? null;
}

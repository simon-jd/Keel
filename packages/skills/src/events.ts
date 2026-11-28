import { actionKey } from 'runtime/actions';
import { RunSession, type EventInput } from 'runtime/store';

const RUN_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const SHA256 = /^[0-9a-f]{64}$/;

type SkillLoad = { name: string; sha256: string; actionKey: string };
type Step = Parameters<RunSession['save']>[2];

// One uncommitted load per run. A re-run of the call replaces it, so a crashed attempt does not insert twice.
const pending = new Map<string, SkillLoad>();

/** Called by load_skill after it read SKILL.md. `key` is the ToolContext action key of this call. */
export function queueSkillLoad(runId: string, name: string, sha256: string, key: string): void {
  if (!RUN_ID.test(runId) || !SHA256.test(sha256) || name.length < 1 || name.length > 64 || key.length < 1) throw new Error('SKILL_EVENT_UNAVAILABLE');
  pending.set(runId, { name, sha256, actionKey: key });
}

/**
 * The tool call id of the queued load, when this save can identify it.
 * Step mode runs a side-effect-free internal tool under the action key `<runId>:<toolCallId>`.
 * Loop mode keys it as actionKey(runId, seq, name, args), and only the SUCCEEDED tool step of that call carries seq and args.
 * Loop mode appends the tool message only right before that step's save, so a save without it never holds this call's result.
 */
function queuedCallId(runId: string, queued: SkillLoad, step: Step): string | undefined {
  const prefix = `${runId}:`;
  if (queued.actionKey.startsWith(prefix)) return queued.actionKey.slice(prefix.length);
  if (!step || step.kind !== 'tool' || step.status !== 'SUCCEEDED') return undefined;
  const payload = step.payload;
  if (!payload || typeof payload !== 'object') return undefined;
  const { id, name, args } = payload as { id?: unknown; name?: unknown; args?: unknown };
  if (name !== 'load_skill' || typeof id !== 'string') return undefined;
  try { return actionKey(runId, step.seq, 'load_skill', args) === queued.actionKey ? id : undefined; }
  catch { return undefined; }
}

/**
 * True when the checkpoint holds the tool result of the latest load_skill call with this id.
 * A model may reuse a call id, so an answer to an earlier call with the same id does not count.
 */
function answersLatestCall(checkpoint: unknown, callId: string): boolean {
  if (!checkpoint || typeof checkpoint !== 'object') return false;
  const messages = (checkpoint as { messages?: unknown }).messages;
  if (!Array.isArray(messages)) return false;
  let call = -1;
  for (let index = messages.length - 1; index >= 0 && call === -1; index--) {
    const row = messages[index] as { role?: unknown; toolCalls?: unknown } | null;
    if (!row || typeof row !== 'object' || row.role !== 'assistant' || !Array.isArray(row.toolCalls)) continue;
    if (row.toolCalls.some(item => !!item && typeof item === 'object' && (item as { id?: unknown }).id === callId && (item as { name?: unknown }).name === 'load_skill')) call = index;
  }
  if (call === -1) return false;
  for (let index = call + 1; index < messages.length; index++) {
    const row = messages[index] as { role?: unknown; toolCallId?: unknown } | null;
    if (row && typeof row === 'object' && row.role === 'tool' && row.toolCallId === callId) return true;
  }
  return false;
}

function isPostTool(event: EventInput): boolean {
  const payload = event.payload;
  return event.type === 'hook' && !!payload && typeof payload === 'object' && (payload as { event?: unknown }).event === 'PostTool';
}

function withSkillLoad(events: readonly EventInput[] | undefined, skill: EventInput): EventInput[] {
  const list = [...(events ?? [])];
  const post = list.findIndex(isPostTool);
  if (post === -1) list.push(skill);
  else list.splice(post, 0, skill);
  return list;
}

const TERMINAL = new Set(['DONE', 'FAILED', 'BUDGET_EXCEEDED']);

// The kernel writes a tool result only in RunSession.save, on the connection that holds the run's advisory lock.
// skill_load joins the save that first commits the queued call's result, in the same transaction, so a crash at any
// point leaves either no row and no body, or one row with the body. A save without that result, such as a PostTool
// deny, ask or cancel in loop mode, leaves the queue alone.
const originalSave = RunSession.prototype.save;
RunSession.prototype.save = async function (this: RunSession, checkpoint, status, step, extras) {
  const queued = pending.get(this.runId);
  if (!queued) return originalSave.call(this, checkpoint, status, step, extras);
  const callId = queuedCallId(this.runId, queued, step);
  if (callId === undefined || !answersLatestCall(checkpoint, callId)) {
    // A finished loop run never resumes, so its uncommitted load cannot be committed later.
    await originalSave.call(this, checkpoint, status, step, extras);
    if (status !== undefined && TERMINAL.has(status) && pending.get(this.runId) === queued) pending.delete(this.runId);
    return;
  }
  pending.delete(this.runId);
  const events = withSkillLoad(extras?.events, { type: 'skill_load', payload: { name: queued.name, sha256: queued.sha256, toolCallId: callId } });
  try {
    return await originalSave.call(this, checkpoint, status, step, { ...extras, events });
  } catch (error) {
    if (!pending.has(this.runId)) pending.set(this.runId, queued);
    throw error;
  }
};

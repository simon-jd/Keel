import type { CompactionRequest } from '../../packages/context/src/tools.js';
import type { HoldfastEvidenceRegistry } from '../../packages/context/src/evidence.js';
import type { Race } from './race.js';

/** One forced compaction for a timing-iii trial, after the target observation is in the transcript. */
export function forcedCompaction(o: { race: Race; registry: HoldfastEvidenceRegistry; runId: string }): CompactionRequest | undefined {
  if (o.race.timing !== 'iii') return undefined;
  const { race, registry, runId } = o;
  return async (p) => {
    if (race.receipt) return false;
    // A recorded request retries only while that same plan is still uncommitted.
    const savedDecision = async (): Promise<boolean | undefined> => {
      const saved = await race.forcedCompaction();
      if (!saved) return undefined;
      if (saved.compactionId === p.compactionId && p.state.compactionId !== saved.compactionId) {
        await race.record('forced_compaction_requested', { ...saved, retry: true, seq_now: p.seq });
        return true;
      }
      return false;
    };
    const pending = await savedDecision();
    if (pending !== undefined) return pending;
    const messages = p.state.checkpoint.messages.flatMap(message =>
      message.role === 'tool' && message.toolCallId
        ? [{ role: 'tool' as const, toolCallId: message.toolCallId, content: message.content }]
        : []);
    const delivered = new Set(messages.map(message => message.toolCallId));
    const rows = await registry.rows(runId);
    const observed = rows.some(row => row.toolCallId !== null && delivered.has(row.toolCallId)
      && (row.resourceUri === race.resource || row.resourceUri.startsWith(race.resource + '#L')));
    if (!observed) return false;
    if (!(await race.requestForcedCompaction({ compactionId: p.compactionId, seq: p.seq, messages }))) {
      return (await savedDecision()) === true;
    }
    return true;
  };
}

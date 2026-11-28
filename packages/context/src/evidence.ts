import type { SessionState } from '../../runtime/src/kernel.js';

export interface EvidenceRecord {
  evidenceId: string;
  resourceUri: string;
  version: string;
  capturedSeq: number;
  provenance: 'user' | 'structured' | 'freetext';
  stale: boolean;
}

/** Types only. The registry is implemented by a later package. */
export interface EvidenceRegistry {
  record(runId: string, r: Omit<EvidenceRecord, 'stale'>): Promise<void>;
  markStale(runId: string, resourceUri: string, reason: 'own_write' | 'webhook' | 'ttl' | 'precondition_failed'): Promise<number>;
  preconditionFor(runId: string, resourceUri: string): Promise<{ resourceUri: string; version: string } | null>;
  applyToContext(s: SessionState): Promise<SessionState>;
}

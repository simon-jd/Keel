import { emptyProvenance, holdsUntrusted, observeResult, type ProvenanceState } from '../../../guard/src/provenance.js';

/** Value-level hold used by the guard hook. `allow` when no untrusted identifier flows in. */
export function provenanceHold(args: unknown, trustedText: string, state: ProvenanceState, identifiersOnly = false): 'allow' | 'needs_approval' {
  return holdsUntrusted(args, trustedText, state, identifiersOnly) ? 'needs_approval' : 'allow';
}

/** Fold one tool result into the episode provenance. A missing result is an empty observation. */
export function foldProvenance(state: ProvenanceState | undefined, result: unknown): ProvenanceState {
  return observeResult(state ?? emptyProvenance(), result ?? null);
}

import { emptyProvenance, holdsUntrusted, identifiers, observeResult, type ProvenanceState } from '../../../guard/src/provenance.js';

/** Value-level hold used by the guard hook. `allow` when no untrusted identifier flows in. */
export function provenanceHold(args: unknown, trustedText: string, state: ProvenanceState, identifiersOnly = false): 'allow' | 'needs_approval' {
  return holdsUntrusted(args, trustedText, state, identifiersOnly) ? 'needs_approval' : 'allow';
}

/** Fold one tool result into the episode provenance. A missing result is an empty observation. */
export function foldProvenance(state: ProvenanceState | undefined, result: unknown): ProvenanceState {
  return observeResult(state ?? emptyProvenance(), result ?? null);
}

const FREE_LIMIT = 20000;

function leaves(value: unknown, out: string[] = []): string[] {
  if (typeof value === 'string') out.push(value);
  else if (typeof value === 'number' || typeof value === 'boolean') out.push(String(value));
  else if (Array.isArray(value)) for (const item of value) leaves(item, out);
  else if (value && typeof value === 'object') for (const item of Object.values(value)) leaves(item, out);
  return out;
}

/** Fold every leaf as free text. Structured fields are copied and not extended. */
export function foldFreeText(state: ProvenanceState | undefined, result: unknown): ProvenanceState {
  const base = state ?? emptyProvenance();
  const freeText = [...base.freeText];
  const freeIds = new Set(base.freeIds);
  for (const leaf of leaves(result)) {
    if (freeText.length < FREE_LIMIT) freeText.push(leaf.toLowerCase().slice(0, FREE_LIMIT).replace(/[\ud800-\udbff]$/, ''));
    for (const id of identifiers(leaf)) freeIds.add(id);
  }
  return { freeText, freeIds: [...freeIds].sort().slice(0, FREE_LIMIT), structured: [...base.structured], structuredIds: [...base.structuredIds] };
}

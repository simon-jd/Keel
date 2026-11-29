import type { SessionState } from '../../runtime/src/kernel.js';
import { buildReset } from './compact.js';

export function resetContext(state: SessionState): SessionState {
  return buildReset(state);
}

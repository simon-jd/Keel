import { AsyncLocalStorage } from 'node:async_hooks';

export const toolFrame = new AsyncLocalStorage<{ runId: string; seq: number; toolCallId: string }>();
/** A host or spawnAgent cancels a nested run by storing the signal here. */
export const cancelFrame = new AsyncLocalStorage<AbortSignal>();

import { AsyncLocalStorage } from 'node:async_hooks';
import type { IncomingMessage } from 'node:http';

export interface McpRequestStore {
  req: IncomingMessage;
  authInfo?: { extra?: Record<string, unknown> };
}

export const mcpRequestContext = new AsyncLocalStorage<McpRequestStore>();

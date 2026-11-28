import { z } from 'zod';
import type { HarnessExtension, SessionState } from '../../runtime/src/kernel.js';
import { defineTool, type Tool, type ToolContext } from '../../runtime/src/tools.js';
import type { ArtifactStore } from './artifacts.js';
import { OFFLOAD_LIMITS, offloadToolResult } from './offload.js';

export const READ_ARTIFACT_MAX_TOKENS = 4_000;
const ARTIFACT_IDS = 'artifactIds';

function bound(state: SessionState): { tenantId: string; runId: string } | undefined {
  const raw = (state.checkpoint as { artifactIds?: unknown }).artifactIds;
  if (!raw || typeof raw !== 'object') return undefined;
  const ids = raw as { tenantId?: unknown; runId?: unknown };
  if (typeof ids.tenantId !== 'string' || ids.tenantId.length === 0 || typeof ids.runId !== 'string' || ids.runId.length === 0) return undefined;
  return { tenantId: ids.tenantId, runId: ids.runId };
}

export function readArtifactTool(store: ArtifactStore): Tool {
  return defineTool({
    name: 'read_artifact',
    description: 'Read a stored tool-output artifact by sha256. offset and length are token counts. At most 4000 tokens are returned.',
    schema: z.object({
      ref: z.string().regex(/^[0-9a-f]{64}$/),
      offset: z.number().int().nonnegative().optional(),
      length: z.number().int().positive().optional(),
    }).strict(),
    sideEffect: false,
    async run(args, ctx: ToolContext) {
      const offset = args.offset ?? 0;
      const length = Math.min(args.length ?? READ_ARTIFACT_MAX_TOKENS, READ_ARTIFACT_MAX_TOKENS);
      const text = await store.read(ctx.tenantId, ctx.runId, args.ref, { offsetTokens: offset, lengthTokens: length });
      return { text };
    },
  });
}

function readArtifactCallIds(state: SessionState): Set<string> {
  const ids = new Set<string>();
  for (const message of state.checkpoint.messages) {
    if (message.role !== 'assistant') continue;
    for (const call of message.toolCalls ?? []) {
      if (call.name === 'read_artifact' && call.id.length > 0) ids.add(call.id);
    }
  }
  return ids;
}

export async function offloadSession(state: SessionState, store: ArtifactStore): Promise<SessionState> {
  const ids = bound(state);
  if (!ids) return state;
  // A read_artifact page is the model's view of the stored body. Replacing it on the next
  // prepareContext would hide the page that was just requested.
  const pages = readArtifactCallIds(state);
  let changed = false;
  const messages = [];
  for (const message of state.checkpoint.messages) {
    if (message.role !== 'tool' || (message.toolCallId !== undefined && pages.has(message.toolCallId))) {
      messages.push(message);
      continue;
    }
    const result = await offloadToolResult(message.content, OFFLOAD_LIMITS, store, ids);
    if (!result.ref) {
      messages.push(message);
      continue;
    }
    changed = true;
    messages.push({ ...message, content: result.contextText });
  }
  if (!changed) return state;
  return { ...state, checkpoint: { ...state.checkpoint, messages } };
}

export function artifactExtension(store: ArtifactStore): HarnessExtension {
  return {
    name: 'context',
    internalTools: () => [readArtifactTool(store)],
    prepareContext: state => offloadSession(state, store),
  };
}

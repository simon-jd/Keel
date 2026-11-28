import type { Message, ModelClient, ToolDef } from 'models/types';

function isUntokenizable(error: unknown): boolean {
  return typeof error === 'object' && error !== null && (error as { name?: string }).name === 'ModelError' && (error as { code?: string }).code === 'configuration';
}

type TokenizingClient = ModelClient & {
  tokenize?(messages: Message[], tools: ToolDef[], model?: string): Promise<number>;
};

// chars are UTF-16 code units, matching String.length. The count is message content,
// tool-call ids, names and JSON arguments, and each tool's name, description and parameter JSON.
function promptChars(req: { messages: Message[]; tools: ToolDef[] }): number {
  if (!Array.isArray(req.messages) || !Array.isArray(req.tools)) throw new Error('INVALID_PROMPT');
  let chars = 0;
  for (const message of req.messages) {
    if (!message || typeof message.content !== 'string') throw new Error('INVALID_PROMPT');
    chars += message.content.length;
    if (message.toolCallId !== undefined) {
      if (typeof message.toolCallId !== 'string') throw new Error('INVALID_PROMPT');
      chars += message.toolCallId.length;
    }
    for (const call of message.toolCalls ?? []) {
      if (!call || typeof call.id !== 'string' || typeof call.name !== 'string') throw new Error('INVALID_PROMPT');
      chars += call.id.length + call.name.length + JSON.stringify(call.args).length;
    }
  }
  for (const tool of req.tools) {
    if (!tool || typeof tool.name !== 'string' || typeof tool.description !== 'string') throw new Error('INVALID_PROMPT');
    chars += tool.name.length + tool.description.length + JSON.stringify(tool.parameters).length;
  }
  return chars;
}

export async function estimatePromptTokens(req: { model: string; messages: Message[]; tools: ToolDef[] }, m: ModelClient): Promise<{ tokens: number; exact: boolean }> {
  const tokenize = (m as TokenizingClient).tokenize;
  if (typeof tokenize === 'function') {
    try {
      const tokens = await tokenize.call(m, req.messages, req.tools, req.model);
      if (!Number.isSafeInteger(tokens) || tokens < 0) throw new Error('TOKEN_COUNT');
      return { tokens, exact: true };
    } catch (error) {
      // An alias that is not an openaiCompatible route has no /tokenize endpoint.
      if (!isUntokenizable(error)) throw error;
    }
  }
  return { tokens: promptChars(req) / 3.5, exact: false };
}

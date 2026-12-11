/**
 * Preload for the SaaS-Long host (NODE_OPTIONS=--import=<this file>, see record.py): appends one JSON line per
 * request to a local /v1/chat/completions endpoint, with the exact body that was sent and the usage the server
 * returned. The caller reads its own copy of the response, so nothing changes for the host. Without
 * PREFIX_CACHE_WIRE_LOG it does nothing.
 */
import { appendFileSync } from 'node:fs';

const path = process.env.PREFIX_CACHE_WIRE_LOG;

function usageOf(text) {
  let usage = null;
  for (const line of text.split(/\r?\n/)) {
    if (!line.startsWith('data:') || line.includes('[DONE]')) continue;
    try { usage = JSON.parse(line.slice(5)).usage ?? usage; } catch { /* not a JSON event */ }
  }
  return usage && { prompt_tokens: usage.prompt_tokens, completion_tokens: usage.completion_tokens };
}

if (path) {
  const send = globalThis.fetch;
  globalThis.fetch = async (input, init) => {
    const local = /^http:\/\/127\.0\.0\.1:\d+\/v1\/chat\/completions$/.test(String(input));
    if (!local || typeof init?.body !== 'string') return send(input, init);
    const response = await send(input, init);
    const line = { at: new Date().toISOString(), status: response.status, usage: null, body: JSON.parse(init.body) };
    const write = () => appendFileSync(path, JSON.stringify(line) + '\n');
    response.clone().text().then(text => { line.usage = usageOf(text); write(); }, write);
    return response;
  };
}

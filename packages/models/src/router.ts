import { assertCommercialRoute, assertCommercialAlias, assertProtectedJudgeRoute, isAzureJudgeRoute } from './azureCommercial.js';
import { withSpan } from 'tracing/span';
import { readFileSync } from 'node:fs';
import type { AccountingDelivery, AttemptAdmission, AttemptAccounting, CallAccounting, ChatChunk, ChatRequest, ChatTemplateKwargs, Message, ModelClient, Observer, ObserverStatus, Pricing, Provider, Route, StreamOptions, ToolDef, Usage } from './types.js';
import { anthropic } from './anthropic.js';
import { openai } from './openai.js';
import { openaiCompatible } from './openaiCompatible.js';
import { aborted, ModelError, openaiMessages, privateJudgeResponse, record, token } from './protocol.js';
import {isLocalJudgeRoute,localJudgeIdentityForRoute,validLocalJudgeRequest} from './localJudgeProfile.js';
import type { AttemptState } from './protocol.js';
export { ModelError } from './protocol.js';

type Catalog = { models: Record<string, Pricing & { provider: string }> };
const catalog = JSON.parse(readFileSync(new URL('./prices.json', import.meta.url), 'utf8')) as Catalog;
function pricing(model: string, override?: Pricing): Pricing {
  const price = override ?? (Object.hasOwn(catalog.models, model) ? catalog.models[model] : undefined);
  if (!price || !Number.isFinite(price.inputPerMillion) || !Number.isFinite(price.outputPerMillion) || price.inputPerMillion < 0 || price.outputPerMillion < 0) throw new ModelError('configuration');
  return { inputPerMillion: price.inputPerMillion, outputPerMillion: price.outputPerMillion };
}
export function cost(usage: Usage, model: string, override?: Pricing): number {
  if (![usage.input, usage.output].every((value) => Number.isSafeInteger(value) && value >= 0)) throw new ModelError('invalid_request');
  const price = pricing(model, override);
  return (usage.input * price.inputPerMillion + usage.output * price.outputPerMillion) / 1_000_000;
}
function validate(req: ChatRequest): void {
  if (req?.seed !== undefined && (!Number.isSafeInteger(req.seed) || req.seed < 0 || req.seed > 2147483647)) throw new ModelError('invalid_request');
  if (!req || typeof req.model !== 'string' || !Array.isArray(req.messages) || !req.messages.length || req.messages.some((message) => !message || !['system', 'user', 'assistant', 'tool'].includes(message.role) || typeof message.content !== 'string' || (message.role === 'tool' && !message.toolCallId)) || (req.temperature !== undefined && (!Number.isFinite(req.temperature) || req.temperature < 0 || req.temperature > 2)) || (req.maxTokens !== undefined && (!Number.isSafeInteger(req.maxTokens) || req.maxTokens <= 0))) throw new ModelError('invalid_request');
  if (req.tools !== undefined && (!Array.isArray(req.tools) || req.tools.some((tool) => !tool || typeof tool.name !== 'string' || !tool.name || typeof tool.parameters !== 'object' || tool.parameters === null || Array.isArray(tool.parameters)) || new Set(req.tools.map((tool) => tool.name)).size !== req.tools.length)) throw new ModelError('invalid_request');
  try { JSON.stringify(req); } catch { throw new ModelError('invalid_request'); }
}
function backoff(ms: number, signal: AbortSignal): Promise<void> {
  aborted(signal);
  return new Promise((resolve, reject) => {
    const cancel = () => { clearTimeout(timer); signal.removeEventListener('abort', cancel); reject(new ModelError('aborted')); };
    const timer = setTimeout(() => { signal.removeEventListener('abort', cancel); resolve(); }, ms);
    signal.addEventListener('abort', cancel, { once: true });
  });
}
function retryable(error: ModelError): boolean {
  return error.code === 'network' || error.code === 'protocol' || (error.code === 'http' && (error.status === 429 || (error.status !== undefined && error.status >= 500)));
}
function openaiTools(tools: ToolDef[]): unknown[] {
  return tools.map((tool) => ({ type: 'function', function: { name: tool.name, parameters: tool.parameters, ...(tool.description === undefined ? {} : { description: tool.description }) } }));
}
// vLLM 0.17 serves POST /tokenize on the server origin. Route endpoints end in /v1.
function vllmTokenizeUrl(endpoint: string): string {
  return `${new URL(endpoint).origin}/tokenize`;
}
function soleCompatibleAlias(configured: Map<string, Route>): string {
  const aliases = [...configured.entries()].filter(([, route]) => route.provider === 'openaiCompatible').map(([alias]) => alias);
  if (aliases.length !== 1 || aliases[0] === undefined) throw new ModelError('configuration');
  return aliases[0];
}
// Chat completions apply the server's --default-chat-template-kwargs. POST /tokenize does not,
// so the route records the same enable_thinking and this request sends it. Omitting the flag
// leaves the chat template's own default, which is what a thinking serve does.
function normalizeChatTemplateKwargs(provider: Provider, value: ChatTemplateKwargs | undefined): { enable_thinking: boolean } | undefined {
  if (value === undefined) return undefined;
  if (provider !== 'openaiCompatible' || typeof value !== 'object' || value === null || Array.isArray(value) || Object.getPrototypeOf(value) !== Object.prototype) throw new ModelError('configuration');
  const keys = Object.keys(value);
  if (keys.length > 1 || (keys.length === 1 && keys[0] !== 'enable_thinking')) throw new ModelError('configuration');
  if (keys.length === 0) return undefined;
  if (typeof value.enable_thinking !== 'boolean') throw new ModelError('configuration');
  return { enable_thinking: value.enable_thinking };
}
async function requestTokenCount(route: Route, req: ChatRequest): Promise<number> {
  const thinking = route.chatTemplateKwargs?.enable_thinking;
  const body = {
    model: route.model,
    messages: openaiMessages(req),
    add_generation_prompt: true,
    add_special_tokens: false,
    ...(req.tools === undefined ? {} : { tools: openaiTools(req.tools) }),
    ...(thinking === undefined ? {} : { chat_template_kwargs: { enable_thinking: thinking } }),
  };
  const headers: Record<string, string> = { 'content-type': 'application/json' };
  if (route.apiKey) headers.authorization = `Bearer ${route.apiKey}`;
  const signal = AbortSignal.timeout(10_000);
  let response: Response;
  try {
    response = await fetch(vllmTokenizeUrl(route.endpoint), { method: 'POST', headers, body: JSON.stringify(body), signal, redirect: 'error' });
  } catch {
    throw new ModelError(signal.aborted ? 'aborted' : 'network');
  }
  if (!response.ok) {
    void response.body?.cancel().catch(() => undefined);
    throw new ModelError('http', response.status);
  }
  if (!response.headers.get('content-type')?.startsWith('application/json') || !response.body) {
    void response.body?.cancel().catch(() => undefined);
    throw new ModelError('protocol');
  }
  const raw = await response.text();
  if (raw.length > 2_000_000) throw new ModelError('protocol');
  let parsed: Record<string, unknown>;
  try { parsed = record(JSON.parse(raw) as unknown); } catch { throw new ModelError('protocol'); }
  const count = token(parsed.count);
  if (Array.isArray(parsed.tokens) && parsed.tokens.length !== count) throw new ModelError('protocol');
  return count;
}
const operationPart = /^[A-Za-z0-9_-]{1,128}$/;
function recordOperationIds(span: { setAttributes(attrs: Record<string, unknown>): void }, opts: StreamOptions, result: ChatChunk): void {
  const mapId = opts.operationIdOf;
  const keysFor = opts.actionKeysFor;
  // An invalid call makes the kernel return the whole response to the model unexecuted.
  if (!mapId || !keysFor || !result.toolCalls?.length || result.invalidToolCalls?.length) return;
  try {
    const ids: string[] = [];
    for (const key of keysFor(result.toolCalls.map(call => ({ name: call.name, args: call.args })))) {
      let id = '';
      try { id = mapId(key); } catch { continue; }
      if (!operationPart.test(id)) continue;
      ids.push(id);
      if (ids.length === 16) break;
    }
    if (ids.length) span.setAttributes({ 'holdfast.operation_id': ids.join(',') });
  } catch { /* Telemetry cannot fail the model call. */ }
}
async function observe(observer: Observer, event: CallAccounting): Promise<ObserverStatus> {
  // Give the exporter its own object; caller recovery metadata cannot be mutated by it.
  // Exporter failures must never replay a completed, potentially billed provider request.
  try { await observer(structuredClone(event)); return 'delivered'; }
  catch { return 'failed'; }
}
export function createRouter(routes: Record<string, Route>, options: { observer?: Observer; beforeAttempt?: (info: AttemptAdmission) => void | Promise<void> } = {}): ModelClient {
  const configured = new Map<string, Route>();
  for (const [alias, route] of Object.entries(routes)) {
    let url: URL;
    try { url = new URL(route.endpoint); } catch { throw new ModelError('configuration'); }
    if (!alias || !route.model || !['openai', 'anthropic', 'openaiCompatible', 'azureCommercial'].includes(route.provider) || !['https:', 'http:'].includes(url.protocol) || url.username || url.password || url.search || url.hash) throw new ModelError('configuration');
    if (['openaiCompatible', 'azureCommercial'].includes(route.provider) && !route.pricing) throw new ModelError('configuration');
    assertProtectedJudgeRoute(route, alias);
    localJudgeIdentityForRoute(route,alias);
    if(route.responseFormat!==undefined){
      const format=route.responseFormat;
      if(!['openai','openaiCompatible'].includes(route.provider)||route.commercial!==undefined||format?.type!=='json_schema'||format.json_schema?.strict!==true||! /^[A-Za-z0-9_-]{1,64}$/.test(format.json_schema.name)||!format.json_schema.schema||typeof format.json_schema.schema!=='object'||Array.isArray(format.json_schema.schema))throw new ModelError('configuration');
      try{if(Buffer.byteLength(JSON.stringify(format))>65536)throw new Error();}catch{throw new ModelError('configuration');}
    }
    const price = pricing(route.model, route.pricing);
    if (!route.pricing && catalog.models[route.model]?.provider !== route.provider) throw new ModelError('configuration');
    if (route.provider === 'azureCommercial' || route.commercial !== undefined) { assertCommercialRoute({ ...route, pricing: price }); assertCommercialAlias(route, alias); }
    const templateKwargs = normalizeChatTemplateKwargs(route.provider, route.chatTemplateKwargs);
    const stored: Route = { ...route, pricing: price,...(route.responseFormat===undefined?{}:{responseFormat:structuredClone(route.responseFormat)}) };
    delete stored.chatTemplateKwargs;
    if (templateKwargs !== undefined) stored.chatTemplateKwargs = templateKwargs;
    configured.set(alias, stored);
  }
  const localJudgeProfile=configured.has('local')?localJudgeIdentityForRoute(configured.get('local')!):undefined;
  return { ...(localJudgeProfile===undefined?{}:{localJudgeProfile}),
    async tokenize(messages: Message[], tools: ToolDef[], model?: string): Promise<number> {
      const alias = model ?? soleCompatibleAlias(configured);
      const route = configured.get(alias);
      if (!route || route.provider !== 'openaiCompatible') throw new ModelError('configuration');
      const req: ChatRequest = { model: alias, messages, tools };
      validate(req);
      return requestTokenCount(route, req);
    },
    async *stream(req: ChatRequest, opts: StreamOptions): AsyncGenerator<ChatChunk> {
    aborted(opts.signal);
    validate(req);
    const route = configured.get(req.model);
    if (!route) throw new ModelError('configuration');
    if(isLocalJudgeRoute(route)&&!validLocalJudgeRequest(req))throw new ModelError('invalid_request');
    const result = await withSpan('llm', { 'gen_ai.system': route.provider, 'gen_ai.provider.name': route.provider, 'gen_ai.request.model': route.model, 'holdfast.run_id': opts.run_id, 'holdfast.call_id': opts.call_id }, async span => {
      const attempts: AttemptAccounting[] = [];
      const report = async (status: CallAccounting['status'], usage?: Usage): Promise<AccountingDelivery> => {
        const accounting: CallAccounting = {
          ...(opts.run_id === undefined ? {} : { run_id: opts.run_id }), ...(opts.call_id === undefined ? {} : { call_id: opts.call_id }),
          model: route.model, provider: route.provider, status, ...(usage === undefined ? {} : { usage: { ...usage } }),
          costUsd: attempts.reduce((sum, attempt) => sum + (attempt.costUsd ?? 0), 0),
          costStatus: attempts.some((attempt) => attempt.costStatus === 'unknown') ? 'unknown' : 'known', attempts: structuredClone(attempts),
        };
        const knownUsage = attempts.flatMap(attempt => attempt.usage ? [attempt.usage] : []);
        span.setAttributes({ 'gen_ai.usage.input_tokens': knownUsage.length ? knownUsage.reduce((sum, u) => sum + u.input, 0) : undefined, 'gen_ai.usage.output_tokens': knownUsage.length ? knownUsage.reduce((sum, u) => sum + u.output, 0) : undefined, 'holdfast.cost_usd': accounting.costUsd, 'holdfast.cost_status': accounting.costStatus, 'holdfast.attempt_count': attempts.length, 'holdfast.unknown_attempt_count': attempts.filter(a => a.costStatus === 'unknown').length });
        return { ...(options.observer ? { observerStatus: await observe(options.observer, accounting) } : {}), accounting };
      };
      for (let index = 0; index <= 4; index++) {
        if (options.beforeAttempt) {
          try {
            aborted(opts.signal);
            await options.beforeAttempt({ alias: req.model, model: route.model, provider: route.provider, attempt: index + 1,
              priorAttempts: structuredClone(attempts), ...(opts.run_id === undefined ? {} : { run_id: opts.run_id }), ...(opts.call_id === undefined ? {} : { call_id: opts.call_id }) });
            aborted(opts.signal);
          } catch {
            const status = opts.signal.aborted ? 'aborted' : 'failed';
            throw Object.assign(new ModelError(opts.signal.aborted ? 'aborted' : 'budget_denied'), await report(status));
          }
        }
        const state: AttemptState = { usageFinal: false, ...(opts.commercialLogical === undefined ? {} : { commercialLogical: opts.commercialLogical }) };
        let result: ChatChunk;
        try {
          aborted(opts.signal);
          const attempt = route.provider === 'anthropic' ? anthropic : route.provider === 'openaiCompatible' ? openaiCompatible : openai;
          result = await attempt(req, route, opts.signal, state);
          aborted(opts.signal);
        } catch (error) {
          const safe = opts.signal.aborted ? new ModelError('aborted') : error instanceof ModelError ? error : new ModelError('protocol');
          if (isAzureJudgeRoute(route)) { safe.providerResponse = privateJudgeResponse(state); if (state.judgeOutcome !== undefined) safe.judgeOutcome = state.judgeOutcome; }
          const known = state.usageFinal && state.usage !== undefined;
          if (route.provider !== 'azureCommercial' || state.azureAttempt !== undefined) attempts.push({ attempt: index + 1, outcome: safe.code === 'aborted' ? 'aborted' : 'failed', costStatus: known ? 'known' : 'unknown', ...(known ? { usage: { ...state.usage! }, costUsd: cost(state.usage!, route.model, route.pricing) } : {}) });
          if (isAzureJudgeRoute(route) || isLocalJudgeRoute(route) || safe.code === 'aborted' || index === 4 || !retryable(safe)) { Object.assign(safe, await report(safe.code === 'aborted' ? 'aborted' : 'failed')); throw safe; }
          try { await backoff(500 * 2 ** index, opts.signal); }
          catch { throw Object.assign(new ModelError('aborted'), await report('aborted')); }
          continue;
        }
        attempts.push({ attempt: index + 1, outcome: 'success', costStatus: result.usage ? 'known' : 'unknown', ...(result.usage ? { usage: { ...result.usage }, costUsd: cost(result.usage, route.model, route.pricing) } : {}) });
        const delivery = await report('success', result.usage);
        if (opts.signal.aborted) throw Object.assign(new ModelError('aborted'), delivery);
        recordOperationIds(span, opts, result);
        return { ...result, ...delivery };
      }
      throw new ModelError('protocol');
    });
    yield result;
  } };
}

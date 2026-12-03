import { createHash, randomUUID, timingSafeEqual } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { Hono } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import { z } from 'zod';
import type { ChatChunk, Message, ModelClient } from 'models/types';
import {validateLocalJudgeIdentity,validLocalJudgeRequest} from 'models/localJudgeProfile';
import { JSON_REPAIR_HOOK, jsonRepairHook } from '../../../../packages/hooks/src/builtin/jsonRepair.js';
import { createPostgresArtifactStore } from '../../../../packages/context/src/artifacts.js';
import { contextExtension } from '../../../../packages/context/src/tools.js';
import { createHarness, harnessProfile, loadProfile, type Harness, type HarnessExtension, type StepHost, type StepRequest } from '../../../../packages/runtime/src/kernel.js';
import { validateHostObservations } from '../../../../packages/runtime/src/stepSession.js';
import type { PostgresStore } from '../../../../packages/runtime/src/store.js';
import type { Tool } from '../../../../packages/runtime/src/tools.js';
import { loadSkills } from '../../../../packages/skills/src/loader.js';
import { skillsExtension } from '../../../../packages/skills/src/tools.js';
import { toolSearchExtension } from '../../../../packages/skills/src/toolSearch.js';

const call = z.object({id:z.string().min(1).max(256),name:z.string().min(1).max(128),args:z.unknown()}).strict();
const message = z.object({role:z.enum(['system','user','assistant','tool']),content:z.string().max(8388608),toolCalls:z.array(call).max(64).optional(),toolCallId:z.string().min(1).max(256).optional()}).strict().refine(m=>m.role!=='tool'||!!m.toolCallId);
const observation = z.object({ result: z.unknown().optional() }).strict();
const hostInput = z.object({
  tenantId: z.string().min(1).max(256),
  runId: z.string().min(1).max(256),
  capabilities: z.array(z.string().min(1).max(256)).max(256),
  tools: z.record(z.string(), z.object({ sideEffect: z.boolean() }).strict()),
  options: z.object({ plan: z.array(z.string().max(4096)).max(256) }).strict().optional(),
  benchmark: z.object({
    policy: z.enum(['none', 'capability', 'taint', 'plan', 'all', 'provenance', 'all-prov']),
    taskHash: z.string().min(1).max(256),
    trustedText: z.string().max(200_000).optional(),
  }).strict().optional(),
  observations: z.record(z.string().min(1).max(256), z.array(observation).max(1)).optional(),
}).strict();
const input = z.object({model:z.literal('local').default('local'), messages:z.array(message).min(1).max(512), tools:z.array(z.object({name:z.string().regex(/^[a-zA-Z_][a-zA-Z0-9_.-]{0,127}$/),description:z.string().max(16384).optional(),parameters:z.record(z.string(),z.unknown())}).strict()).max(128).default([]), seed:z.number().int().min(0).max(2147483647).default(0), temperature:z.number().min(0).max(2).default(0),maxTokens:z.number().int().positive().max(4096).default(2048),run_id:z.uuid().optional(),call_id:z.string().regex(/^[0-9a-f-]{36}:[0-9]{1,6}$/i).optional(),session_id:z.string().min(1).max(256).optional(),profile:z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/).optional(),host:hostInput.optional()}).strict();
const GUARD_MODES = ['none', 'capability', 'taint', 'plan', 'all', 'provenance', 'all-prov'] as const;
function profileGuard(hooks: readonly string[]): string {
  return hooks.find(name => (GUARD_MODES as readonly string[]).includes(name)) ?? 'none';
}

/** Benchmark action generation only: upstream environments own execution/evaluation.
 * Tenant and route are operator configuration, never body parameters. Commercial routes
 * use separate trusted operator configuration and dispatch-bound prepaid admission.
 */
export function createAgentApp(options: {model:ModelClient; token:string; maxRequests:number; maxConcurrent?:number; timeoutMs?:number; benchmarkUnknownTools?:boolean; benchmarkIdentity?:{bindingHash:string;reservationId:string}; harness?:Harness; store?:PostgresStore; tools?:Tool[]}) {
  if (options.token.length<32 || !Number.isSafeInteger(options.maxRequests) || options.maxRequests<1 || options.maxRequests>200000) throw new Error('INVALID_API_CONFIGURATION');
  // In-flight dispatch bound. Default 1 (serial); concurrent episodes let local vLLM batch.
  const maxConcurrent=options.maxConcurrent??1;
  if(!Number.isSafeInteger(maxConcurrent)||maxConcurrent<1||maxConcurrent>64) throw new Error('INVALID_API_CONFIGURATION');
  const localJudgeProfile=options.model.localJudgeProfile===undefined?undefined:validateLocalJudgeIdentity(options.model.localJudgeProfile);
  if(localJudgeProfile&&(options.benchmarkIdentity||options.benchmarkUnknownTools))throw new Error('INCOMPATIBLE_LOCAL_JUDGE_API_CONFIGURATION');
  const app = new Hono(); let dispatched=0; let active=0;
  app.onError((_error,c)=>c.json({error:'INTERNAL_ERROR'},500));
  app.use('*', async (c,next)=>{
    const header=c.req.header('authorization') ?? '';
    const actual=Buffer.from(header); const wanted=Buffer.from(`Bearer ${options.token}`);
    if(actual.length!==wanted.length||!timingSafeEqual(actual,wanted)) return c.json({error:'UNAUTHORIZED'},401);
    await next();
  });
  app.use('*',bodyLimit({maxSize:1_000_000,onError:c=>c.json({error:'BODY_LIMIT'},413)}));
  if(options.benchmarkIdentity)app.get('/v1/agent/identity',c=>c.json(options.benchmarkIdentity!));
  if(localJudgeProfile)app.get('/v1/agent/local-judge-profile',c=>c.json(localJudgeProfile));
  app.post('/v1/agent/step',async c=>{
    let raw:unknown; try {raw=await c.req.json();} catch{return c.json({error:'INVALID_INPUT'},400);}
    const parsed=input.safeParse(raw); if(!parsed.success)return c.json({error:'INVALID_INPUT'},400);
    const data=parsed.data;
    if(localJudgeProfile&&!validLocalJudgeRequest(data))return c.json({error:'LOCAL_JUDGE_INPUT_REJECTED'},400);
    const profileName=data.profile??'C0';
    const oversizedContent=data.messages.some(m=>m.content.length>131072);
    const oversizedBytes=Buffer.byteLength(JSON.stringify({messages:data.messages,tools:data.tools}))>131072;
    let offload=false;
    if((oversizedContent||oversizedBytes)&&profileName!=='C0'){
      if(options.harness)offload=harnessProfile(options.harness)?.offload===true;
      else if(options.store&&!localJudgeProfile){try{offload=(await loadProfile(profileName)).offload===true;}catch{offload=false;}}
    }
    if(offload){
      if(data.messages.some(m=>m.role!=='tool'&&m.content.length>131072))return c.json({error:'INVALID_INPUT'},400);
      const measured=data.messages.map(m=>m.role==='tool'?{...m,content:''}:m);
      if(Buffer.byteLength(JSON.stringify({messages:measured,tools:data.tools}))>131072)return c.json({error:'INPUT_LIMIT'},413);
    }else{
      if(oversizedContent)return c.json({error:'INVALID_INPUT'},400);
      if(oversizedBytes)return c.json({error:'INPUT_LIMIT'},413);
    }
    if(new Set(data.tools.map(t=>t.name)).size!==data.tools.length)return c.json({error:'INVALID_INPUT'},400);
    if(data.call_id && (!data.run_id||!data.call_id.startsWith(`${data.run_id}:`))) return c.json({error:'INVALID_INPUT'},400);
    // A profile the process cannot run is rejected before it consumes a dispatch slot.
    if((data.profile??'C0')!=='C0'&&!options.harness){
      if(localJudgeProfile)return c.json({error:'INVALID_INPUT'},400);
      if(!options.store)return c.json({error:'PROFILE_UNAVAILABLE'},400);
      try{await loadProfile(data.profile!);}catch{return c.json({error:'INVALID_INPUT'},400);}
    }
    // A request policy that differs from the profile guard is rejected before it consumes a dispatch slot.
    if((data.profile??'C0')!=='C0'&&data.host?.benchmark?.policy){
      let hooks: readonly string[] | undefined;
      if(options.harness) hooks=harnessProfile(options.harness)?.hooks;
      else { try{hooks=(await loadProfile(data.profile!)).hooks;}catch{return c.json({error:'INVALID_INPUT'},400);} }
      if(!hooks||data.host.benchmark.policy!==profileGuard(hooks)) return c.json({error:'INVALID_INPUT'},400);
    }
    // Same objects the harness and the model receive: optional keys stay absent.
    const stepMessages: Message[] = data.messages.map(m=>({role:m.role,content:m.content,...(m.toolCalls?{toolCalls:m.toolCalls}:{}),...(m.toolCallId?{toolCallId:m.toolCallId}:{})}));
    const stepTools = data.tools.map(t=>({name:t.name,parameters:t.parameters,...(t.description===undefined?{}:{description:t.description})})) as NonNullable<StepRequest['tools']>;
    if(data.host?.observations!==undefined){
      if(profileName==='C0')return c.json({error:'INVALID_INPUT'},400);
      let hooks: readonly string[] | undefined;
      if(options.harness) hooks=harnessProfile(options.harness)?.hooks;
      else { try{hooks=(await loadProfile(data.profile!)).hooks;}catch{return c.json({error:'INVALID_INPUT'},400);} }
      try { validateHostObservations({ messages: stepMessages, tools: stepTools, host: stepHost(data.host), hostObservations: data.host.observations }, hooks ?? []); }
      catch { return c.json({error:'INVALID_INPUT'},400); }
    }
    if(active>=maxConcurrent||dispatched>=options.maxRequests)return c.json({error:'REQUEST_LIMIT'},429);
    // Claim before dispatch. Failures and cancellations consume the request; router has at most 5 attempts.
    active++;dispatched++;
    const run_id=data.run_id??randomUUID(); const call_id=data.call_id??`${run_id}:1`;
    const signal=AbortSignal.any([c.req.raw.signal,AbortSignal.timeout(options.timeoutMs??150000)]);
    const start=performance.now();
    const metadata=()=>({call_id,run_id,latency_ms:performance.now()-start,prompt_hash:createHash('sha256').update(JSON.stringify({messages:data.messages,tools:data.tools})).digest('hex'),...(localJudgeProfile===undefined?{}:{localJudgeProfile})});
    try {
      if(profileName!=='C0'){
        const harness=options.harness??await openStepHarness(options,profileName,data.tools);
        const response=await harness.step(data.session_id??run_id,{model:data.model,messages:stepMessages,tools:stepTools,seed:data.seed,temperature:data.temperature,maxTokens:data.maxTokens,run_id,call_id,...(data.session_id!==undefined?{sessionId:data.session_id}:{}),...(data.profile!==undefined?{profile:data.profile}:{}),...(data.host?{host:stepHost(data.host)}:{}),...(data.host?.observations?{hostObservations:data.host.observations}:{}),...(options.benchmarkUnknownTools?{benchmarkUnknownTools:true}:{})});
        return c.json({action:response.action,invalidToolCalls:response.invalidToolCalls,accounting:response.accounting,usage:response.usage,run_id:response.run_id,call_id:response.call_id,latency_ms:response.latency_ms,prompt_hash:response.prompt_hash,decisions:response.decisions??[],...(localJudgeProfile===undefined?{}:{localJudgeProfile})});
      }
      let result:ChatChunk|undefined;
      // Upstream step clients may omit a tool description; the adapters then omit it too, so the forwarded wire stays as sent.
      for await(const chunk of options.model.stream({model:data.model,messages:stepMessages,tools:stepTools,seed:data.seed,temperature:data.temperature,maxTokens:data.maxTokens},{signal,run_id,call_id})) result=chunk;
      if(!result||result.invalidToolCalls?.some(t=>t.error==='malformed_json'||!options.benchmarkUnknownTools)) return c.json({error:'INVALID_MODEL_RESPONSE',accounting:result?.accounting??null,usage:result?.usage??null,invalidToolCalls:result?.invalidToolCalls??[],...metadata()},502);
      // Only this trusted action-only benchmark mode delegates unknown-name errors to the original environment.
      const calls=[...(result.toolCalls??[]),...(result.invalidToolCalls??[]).map(t=>({id:t.id,name:t.name,args:t.args}))];
      if(result.invalidToolCalls?.length && (!result.toolCallOrder || new Set(result.toolCallOrder).size!==calls.length || calls.some(t=>!result.toolCallOrder!.includes(t.id)))) return c.json({error:'INVALID_MODEL_RESPONSE',accounting:result.accounting??null,...metadata()},502);
      if(result.toolCallOrder)calls.sort((a,b)=>result!.toolCallOrder!.indexOf(a.id)-result!.toolCallOrder!.indexOf(b.id));
      return c.json({action:{role:'assistant',content:result.text??'',toolCalls:calls},invalidToolCalls:result.invalidToolCalls??[],accounting:result.accounting??null,usage:result.usage??null,...metadata()});
    }catch(error){
      const accounting=typeof error==='object'&&error!==null&&'accounting'in error ? error.accounting:null;
      const code=typeof error==='object'&&error!==null&&'code'in error ? error.code : undefined;
      if((data.profile??'C0')!=='C0'){
        const invalid=typeof error==='object'&&error!==null&&'invalidToolCalls'in error?error.invalidToolCalls:undefined;
        const usage=typeof error==='object'&&error!==null&&'usage'in error?error.usage:null;
        if(code==='INVALID_MODEL_RESPONSE')return c.json({error:'INVALID_MODEL_RESPONSE',accounting,usage:usage??null,invalidToolCalls:Array.isArray(invalid)?invalid:[],...metadata()},502);
        if(code==='MODEL_ERROR')return c.json({error:'MODEL_FAILED',accounting:null,...metadata()},502);
        if(code==='BUDGET_EXCEEDED')return c.json({error:'BUDGET_EXCEEDED',accounting,...metadata()},429);
        if(code==='ACTION_UNKNOWN')return c.json({error:'ACTION_UNKNOWN',accounting,...metadata()},409);
        if(code==='PROFILE_UNAVAILABLE'||code==='INVALID_INPUT')return c.json({error:code,...metadata()},400);
      }
      const admission=options.benchmarkIdentity?(code==='budget_exhausted'?'BUDGET_EXHAUSTED':code==='budget_denied'?'BUDGET_DENIED':code==='invalid_request'?'MODEL_INPUT_REJECTED':undefined):undefined;
      return c.json({error:signal.aborted?'MODEL_TIMEOUT':admission??'MODEL_FAILED',accounting,...metadata()},502);
    }finally{active--;}
  });
  return app;
}

function stepHost(host: z.infer<typeof hostInput>): StepHost {
  return {
    tenantId: host.tenantId, runId: host.runId, capabilities: host.capabilities, tools: host.tools,
    ...(host.options ? { options: { plan: host.options.plan } } : {}),
    ...(host.benchmark ? { benchmark: { policy: host.benchmark.policy, taskHash: host.benchmark.taskHash, ...(host.benchmark.trustedText !== undefined ? { trustedText: host.benchmark.trustedText } : {}) } } : {}),
  };
}

async function openStepHarness(options: {model:ModelClient; store?:PostgresStore; tools?:Tool[]; harness?:Harness}, name: string, requestTools: readonly { name: string; description?: string | undefined; parameters: Record<string, unknown> }[]): Promise<Harness> {
  if (options.harness) return options.harness;
  if (!options.store) throw Object.assign(new Error('PROFILE_UNAVAILABLE'), { code: 'PROFILE_UNAVAILABLE' });
  const profile = await loadProfile(name);
  const extensions: HarnessExtension[] = [];
  if (profile.toolLoading === 'on_demand') {
    extensions.push(toolSearchExtension(requestTools.map(tool => ({
      name: tool.name, description: tool.description ?? '', parameters: tool.parameters,
    }))));
  }
  if (profile.hooks.includes(JSON_REPAIR_HOOK)) extensions.push({ name: 'json-repair', hooks: [jsonRepairHook()] });
  if (profile.offload || profile.context !== 'none') {
    extensions.push(contextExtension({
      store: createPostgresArtifactStore(options.store.connectionString),
      mode: profile.context,
      offload: profile.offload,
    }, options.model));
  }
  if (profile.skills) {
    const root = fileURLToPath(new URL('../../../../skills/', import.meta.url));
    extensions.push(skillsExtension(await loadSkills([root])));
  }
  return createHarness({ profile, store: options.store, model: options.model, tools: options.tools ?? [], extensions });
}

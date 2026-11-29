import { readFileSync } from 'node:fs';
import { serve } from '@hono/node-server';
import { Hono } from 'hono';
import { createRouter } from 'models/router';
import { configureTracing } from 'tracing/exporter';
import { PostgresStore } from '../../../packages/runtime/src/store.js';
import { createAgentApp } from './routes/agent.js';
import { createSessionsApp } from './routes/sessions.js';
import { createSpanSpool } from './spool.js';
import {createLocalJudgeRoute,localJudgeIdentityFromEnvironment} from 'models/localJudgeProfile';
// Local-only executable. No commercial endpoint, model, key or price supplied by HTTP callers.
const localJudgeProfile=localJudgeIdentityFromEnvironment(process.env);
const token=readFileSync(process.env.HOLDFAST_TOKEN_FILE??'.secrets/benchmark-token','utf8').trim();
const vllmToken=readFileSync(process.env.HOLDFAST_VLLM_TOKEN_FILE??'.secrets/vllm-token','utf8').trim();
const tracing=configureTracing({exporter:createSpanSpool(process.env.HOLDFAST_SPAN_FILE??'.tools/benchmark-spans.jsonl')});
const model=createRouter({local:localJudgeProfile?createLocalJudgeRoute(localJudgeProfile,vllmToken):{provider:'openaiCompatible',endpoint:'http://127.0.0.1:18000/v1',model:'keel-local',apiKey:vllmToken,pricing:{inputPerMillion:0,outputPerMillion:0}}});
const databaseUrl=process.env.HOLDFAST_DATABASE_URL;
const store=databaseUrl?new PostgresStore(databaseUrl):undefined;
const agent=createAgentApp({model,token,benchmarkUnknownTools:!localJudgeProfile,maxRequests:Number(process.env.HOLDFAST_MAX_REQUESTS??1000),maxConcurrent:Number(process.env.HOLDFAST_MAX_CONCURRENT??1),...(store?{store}:{})});
const root=new Hono();
if(store){
  const sessions=createSessionsApp({model,token,store});
  root.all('/v1/sessions',c=>sessions.fetch(c.req.raw));
  root.all('/v1/sessions/*',c=>sessions.fetch(c.req.raw));
}
root.all('*',c=>agent.fetch(c.req.raw));
const server=serve({fetch:root.fetch,hostname:'127.0.0.1',port:18080});
let stopping=false;
const stop=async()=>{if(stopping)return;stopping=true;server.close();await tracing.shutdown();};
process.once('SIGTERM',()=>void stop());process.once('SIGINT',()=>void stop());

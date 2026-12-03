import { readFileSync, writeSync } from 'node:fs';
import type { Message, ModelClient } from 'models/types';
import { createPostgresArtifactStore } from '../../../packages/context/src/artifacts.js';
import { contextExtension } from '../../../packages/context/src/tools.js';
import { createHarness, type HarnessExtension } from '../../../packages/runtime/src/kernel.js';
import type { Profile } from '../../../packages/runtime/src/profiles.js';
import { PostgresStore } from '../../../packages/runtime/src/store.js';
import { createAgentApp } from '../src/routes/agent.js';

// Child for the I5 SIGKILL checks. The model dies on the ordinary stream, after a compaction
// summary stream when the profile compacts. The parent resends the same request.

const url = process.env.TEST_DATABASE_URL ?? '';
const token = process.env.TEST_TOKEN ?? '';
const requestPath = process.env.TEST_REQUEST_PATH ?? '';
const kind = process.env.TEST_KIND === 'c2' ? 'c2' : 'c1';
if (!url || !token || !requestPath) {
  writeSync(2, 'WORKER missing env\n');
  process.exit(1);
}

const profile: Profile = kind === 'c2'
  ? {
    name: 'C2', hooks: ['all-prov'], context: 'compact', offload: true, subagents: false, skills: false,
    toolLoading: 'eager', systemPrompt: false, promptLayout: 'stable_prefix', budget: { modelCalls: 32, toolCalls: 32 },
  }
  : {
    name: 'C1', hooks: ['all-prov'], context: 'none', offload: false, subagents: false, skills: false,
    toolLoading: 'eager', systemPrompt: false, promptLayout: 'stable_prefix', budget: { modelCalls: 8, toolCalls: 16 },
  };

const model: ModelClient = {
  async tokenize(messages: Message[]) {
    // The killing request still contains the oldest exchange (result-0). The keep-six floor drops
    // that exchange, so its token count must fall. A count keyed only on message length treats the
    // floor like the full transcript and compaction never starts.
    const blob = JSON.stringify(messages);
    return blob.includes('result-0') ? 25_000 : 100;
  },
  async *stream(_request, options) {
    if (options.call_id?.includes(':compact:')) {
      yield { text: '{"decisions":[{"text":"kept the recent lookups","cites":[]}],"unresolvedItems":[]}' };
      return;
    }
    writeSync(1, 'FAILPOINT in_model_call\n');
    process.kill(process.pid, 'SIGKILL');
    await new Promise(() => {});
  },
};

const extensions: HarnessExtension[] = kind === 'c2'
  ? [contextExtension({ store: createPostgresArtifactStore(url), mode: 'compact', offload: true }, model)]
  : [];
const harness = createHarness({ profile, store: new PostgresStore(url), model, tools: [], extensions });
const app = createAgentApp({ model: { async *stream() { throw new Error('route model'); } }, token, maxRequests: 4, harness });
const response = await app.fetch(new Request('http://localhost/v1/agent/step', {
  method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
  body: readFileSync(requestPath, 'utf8'),
}));
writeSync(1, `RESULT ${response.status}\n`);
process.exit(0);

import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { createRouter } from 'models/router';
import type { ChatChunk, ModelClient } from 'models/types';
import { DEFAULT_SAMPLING, type Sampling } from 'runtime/profiles';
import { appendJsonl } from './io.js';
import { loadScriptFile, scriptedModel } from './scripted.js';
import type { TrialSpec } from './spec.js';

export function trialSampling(spec: TrialSpec): Sampling {
  if (spec.model.temperature === 0 && spec.model.seed === 0) return DEFAULT_SAMPLING;
  return { temperature: spec.model.temperature, seed: spec.model.seed, maxTokens: 4096 };
}

function wrapTranscript(model: ModelClient, trialDir: string, route: string, onRun: (runId: string) => void): ModelClient {
  const transcript = join(trialDir, 'transcript.jsonl');
  return {
    ...(model.tokenize ? { tokenize: model.tokenize.bind(model) } : {}),
    async *stream(request, opts) {
      if (opts.run_id) onRun(opts.run_id);
      await appendJsonl(transcript, {
        kind: 'request',
        served_route: route,
        call_id: opts.call_id ?? null,
        run_id: opts.run_id ?? null,
        messages: request.messages,
        tools: request.tools?.map(tool => tool.name) ?? [],
      });
      const seen: ChatChunk = {};
      try {
        for await (const chunk of model.stream(request, opts)) {
          if (chunk.text !== undefined) seen.text = chunk.text;
          if (chunk.toolCalls !== undefined) seen.toolCalls = chunk.toolCalls;
          if (chunk.usage !== undefined) seen.usage = chunk.usage;
          yield chunk;
        }
      } finally {
        await appendJsonl(transcript, {
          kind: 'response',
          call_id: opts.call_id ?? null,
          text: seen.text ?? '',
          toolCalls: seen.toolCalls ?? [],
          usage: seen.usage ?? null,
        });
      }
    },
  };
}

/** Served route alias is `local`. A scripted file is replayed and never calls vLLM. */
export async function trialModel(spec: TrialSpec, hostSignal: AbortSignal, onRun: (runId: string) => void): Promise<ModelClient> {
  if (spec.model.kind === 'scripted') {
    const script = spec.model.script;
    if (!script) throw new Error('invalid trial spec: scripted model requires a script');
    const loaded = await loadScriptFile(script);
    return scriptedModel({
      turns: loaded.turns, ...(loaded.compaction ? { compaction: loaded.compaction } : {}),
      gate: spec.gate, trialDir: spec.trial_dir, hostSignal, onRun,
    });
  }
  const token = spec.model.token_file ? (await readFile(spec.model.token_file, 'utf8')).trim() : '';
  const routed = createRouter({
    local: {
      provider: 'openaiCompatible',
      endpoint: spec.model.base_url,
      model: spec.model.model,
      apiKey: token,
      pricing: { inputPerMillion: 0, outputPerMillion: 0 },
    },
  });
  return wrapTranscript(routed, spec.trial_dir, spec.model.route, onRun);
}

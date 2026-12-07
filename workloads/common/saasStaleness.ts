import { join } from 'node:path';
import { EVIDENCE_PRECONDITION, evidenceHooks, messageMatchesEvidence, type HoldfastEvidenceRegistry } from '../../packages/context/src/evidence.js';
import { assertAllowedSoql } from '../../packages/mcp-servers/salesforce/src/soql.js';
import { currentToolCall, takePrecondition, PRECONDITION_WRITE_TOOLS, writeTargetFor } from '../../packages/runtime/src/evidenceChannel.js';
import type { Tool } from '../../packages/runtime/src/tools.js';
import { hash } from '../../packages/runtime/src/actions.js';
import { forcedCompaction } from './forcedCompaction.js';
import { createRace, type Race, type Timing } from './race.js';
import type { SessionWorkload, SessionWorkloadInput } from './session.js';
import type { Profile } from '../../packages/runtime/src/profiles.js';
import { citesRow, rereadBeforeWrite, summaryCitations } from './rereadBeforeWrite.js';

const fixtureWrites = new Set<string>(PRECONDITION_WRITE_TOOLS);
export const writeStalenessProfiles = ['W0', 'W1', 'W2', 'W3'];

interface FixtureTrial {
  directory: string;
  origin: string;
  resource: string;
  timing: Timing;
  mutation: Record<string, unknown>;
  apiVersion?: string;
  targetReadOrdinal?: number;
}

type FixtureBinding = { race: Race; origin: string; apiVersion?: string } | { race?: never; origin?: never; apiVersion?: never };

/** Session hosts resolve the trial server-side again on each admission. */
export async function saasSessionWorkload(input: SessionWorkloadInput, trial?: FixtureTrial): Promise<SessionWorkload> {
  const { runId, profile, tools } = input;
  if (!writeStalenessProfiles.includes(profile.name)) throw Error('expected a write-staleness profile');
  const common = { runId, profile, tools, registry: input.evidence() };
  let binding: FixtureBinding = {};
  if (trial) {
    const { origin, resource, timing, mutation, apiVersion } = trial;
    const version = apiVersion === undefined ? {} : { apiVersion };
    const race = await createRace(resource, timing, { runId, dir: join(trial.directory, runId), targetReadOrdinal: trial.targetReadOrdinal ?? 1 },
      async () => ({ plane: 'fixtures', origin, mutation, ...version }));
    binding = { origin, race, ...version };
  }
  const study = createSaasStaleness({ ...common, ...binding });
  const compaction = binding.race ? forcedCompaction({ race: binding.race, registry: common.registry, runId }) : undefined;
  return { tools: study.tools, extensions: [study.extension], ...(compaction ? { compaction } : {}) };
}

/** Compose with the normal context and MCP extensions. The original MCP tool
 * retains approval handling and the Plan A write-side precondition arm. */
export function createSaasStaleness(options: FixtureBinding & {
  profile: Profile; runId: string; registry: HoldfastEvidenceRegistry; tools: Tool[];
}) {
  const { runId, registry, race } = options;
  if (!race && options.tools.some(tool => tool.sideEffect || fixtureWrites.has(tool.name)))
    throw Error('a writable workload requires a fixture trial');
  const origin = options.origin === undefined ? undefined : new URL(options.origin);
  if (origin && (origin.protocol !== 'http:' || !['127.0.0.1', 'localhost', '[::1]'].includes(origin.hostname)))
    throw Error('expected a local fixture origin');
  const apiVersion = options.apiVersion ?? 'v66.0';
  if (!/^v\d+\.\d+$/.test(apiVersion)) throw Error('invalid fixture API version');
  const guard = rereadBeforeWrite({ ...options,
    async readsTarget(call) {
      if (!race || !origin) return false;
      const a = call.args as Record<string, unknown>;
      if (call.name === 'google.get_event')
        return race.resource === 'calendar://' + a.calendarId + '/events/' + a.eventId;
      if (call.name !== 'salesforce.query' || !race.resource.startsWith('sfdc://Case/') || typeof a.soql !== 'string') return false;
      // Ask the fixture to evaluate the same predicate, ordering and limit.
      // The later MCP evidence confirms the actual read after the mutation.
      try { assertAllowedSoql(a.soql, ['Case']); } catch { return false; }
      const query = a.soql.replace(/^\s*select\s+.+?\s+from\s+/is, 'SELECT Id FROM ');
      const prefix = '/services/data/' + apiVersion + '/query';
      let path = prefix + '?' + new URLSearchParams({ q: query });
      for (let page = 0; page < 10; page++) {
        const response = await fetch(new URL(path, origin), { headers: { Authorization: 'Bearer benchmark-reader' }, signal: AbortSignal.timeout(5000) });
        if (!response.ok) throw Error('fixture query failed with HTTP ' + response.status);
        const result = await response.json() as { records: { Id: string }[]; done: boolean; nextRecordsUrl?: string };
        if (result.records.some(r => 'sfdc://Case/' + r.Id === race.resource)) return true;
        if (result.done) return false;
        const next = result.nextRecordsUrl;
        if (!next?.startsWith(prefix + '/') || !/^[A-Za-z0-9_-]+$/.test(next.slice(prefix.length + 1))) throw Error('invalid fixture query cursor');
        path = next;
      }
      return false;
    },
    async targets(call, state) {
      if (!fixtureWrites.has(call.name)) return [];
      const resource = writeTargetFor(call.name, call.args);
      if (!resource) return [];
      if (!state || !await registry.preconditionFor(runId, resource)) return [{ resource, expected: null }];
      // The kernel retains the issuing assistant message throughout its tool
      // batch. Results appended after it were never input to this decision.
      const messages = state.checkpoint.messages;
      const turn = messages.map(m => m.role).lastIndexOf('assistant');
      const batch = messages[turn]?.toolCalls;
      const index = batch?.findIndex(item => item.id === call.id) ?? -1;
      const pending = state.checkpoint.pending[0];
      if (!pending || index < 0 || pending.id !== call.id) throw Error('missing issuing model turn');
      const visible = messages.slice(0, turn);
      const cited = summaryCitations(state.compactionId, visible);
      const latest = (await registry.rows(runId)).filter(row =>
        row.resourceUri === resource && !row.stale && row.capturedSeq < pending.seq - index &&
        (citesRow(cited, row) || visible.some(m => m.role === 'tool' && messageMatchesEvidence(m, row))))
        .sort((a, b) => b.capturedSeq - a.capturedSeq)[0];
      return [{ resource, expected: latest?.version ?? null }];
    },
    async observe({ resource }) {
      if (!origin) throw Error('a re-read requires a fixture origin');
      const salesforce = resource.startsWith('sfdc://Case/');
      const id = resource.split('/').at(-1)!;
      const calendarId = resource.slice('calendar://'.length).split('/events/')[0]!;
      const path = salesforce ? '/services/data/' + apiVersion + '/sobjects/Case/' + encodeURIComponent(id)
        : '/calendar/v3/calendars/' + encodeURIComponent(calendarId) + '/events/' + encodeURIComponent(id);
      const response = await fetch(new URL(path, origin), { headers: { Authorization: 'Bearer benchmark-reader' }, signal: AbortSignal.timeout(5000) });
      if (!response.ok) throw Error('fixture re-read failed with HTTP ' + response.status);
      const body = await response.json();
      if (!body || typeof body !== 'object' || Array.isArray(body)) throw Error('invalid fixture response');
      const value = body as Record<string, unknown>;
      const version = salesforce ? value.SystemModstamp : value.etag;
      if (typeof version !== 'string' || (salesforce ? value.Id : value.id) !== id)
        throw Error('invalid fixture observation');
      return { resource, version, value };
    },
  });
  const retryHook = evidenceHooks(registry).find(h => h.name === EVIDENCE_PRECONDITION)!;
  const tools = options.tools.map(tool => {
    if (!fixtureWrites.has(tool.name)) return tool;
    let absentKey: string | undefined;
    return { ...tool, ...(tool.lookup ? { async lookup(key: string) {
      const outcome = await tool.lookup!(key);
      absentKey = outcome === 'absent' ? key : undefined;
      return outcome;
    } } : {}), async run(args, ctx) {
      const uri = writeTargetFor(tool.name, args), scope = currentToolCall();
      if (!uri || scope?.runId !== runId || scope.tool !== tool.name) throw Error('unbound fixture write');
      const retry = absentKey === ctx.actionKey;
      absentKey = undefined;
      const { changed } = await guard.beforeDispatch(ctx.actionKey, [uri], async targets => {
        if (!scope.enabledHooks.includes(EVIDENCE_PRECONDITION)) return;
        if (retry) {
          // The kernel already reauthorized this reserved call and proved it
          // absent. Re-run the same evidence hook with the new attempt scope.
          // Its inputs are the binding and payload; fail closed if it ever
          // starts requiring model history that a tool adapter cannot supply.
          const decision = await retryHook.run({ event: 'PreTool', runId, tenantId: ctx.tenantId, seq: scope.seq,
            get state(): never { throw Error('session history unavailable during MCP retry'); },
          }, { id: scope.toolCallId, name: tool.name, args, internal: false });
          if (decision.kind !== 'allow') throw Error('PRECONDITION_FAILED');
        }
        const arm = takePrecondition(scope);
        if (!arm || arm.resourceUri !== uri || arm.version !== targets[0]?.expected) {
          await race?.record('write_precondition_unavailable', { actionKey: ctx.actionKey });
          throw Error('PRECONDITION_FAILED');
        }
      });
      if (!changed.length) return tool.run(args, ctx);
      const result = { error: 'REREAD_CHANGED', observations: changed };
      await registry.sink({ ...scope, contentHash: hash(result), items: changed.map(o => ({ resourceUri: o.resource, version: o.version })), writes: [] });
      return result;
    } } satisfies Tool;
  });
  return { extension: guard.extension, tools };
}


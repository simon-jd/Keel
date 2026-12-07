import { evidenceGroupCite, type HoldfastEvidenceRegistry } from '../../packages/context/src/evidence.js';
import { parseCarriedSummary } from '../../packages/context/src/exchanges.js';
import { actionKey, hash } from '../../packages/runtime/src/actions.js';
import type { Hook, PreToolPayload } from '../../packages/runtime/src/hooks.js';
import type { HarnessExtension, SessionState } from '../../packages/runtime/src/kernel.js';
import type { Profile } from '../../packages/runtime/src/profiles.js';
import type { Observation, Race, ReadDecision, Target } from './race.js';

export const REREAD = 'reread-before-write';
export const BOUNDARY = 'write-staleness-boundary';
export interface Study { profile: Profile; race: Race }

export function summaryCitations(id: string | undefined, messages: SessionState['checkpoint']['messages']) {
  const cited = new Set<string>();
  if (!id) return cited;
  for (const message of messages) {
    if (message.role !== 'user' || !message.content.startsWith('<holdfast-summary v="1" id="' + id + '"')) continue;
    const summary = parseCarriedSummary(message.content);
    for (const claims of [summary?.decisions, summary?.unresolvedItems]) {
      if (!Array.isArray(claims)) continue;
      for (const claim of claims) {
        if (Array.isArray(claim?.cites)) for (const cite of claim.cites) if (typeof cite === 'string') cited.add(cite);
      }
    }
  }
  return cited;
}

/**
 * Whether a summary's cites name this evidence row: by its evidence id, or by the group cite a condensed summary
 * uses for every row of the row's tool call (`evidenceGroupCite`). A row without a tool call has no group.
 */
export function citesRow(cited: ReadonlySet<string>, row: { evidenceId: string; toolCallId: string | null }): boolean {
  return cited.has(row.evidenceId) || (row.toolCallId !== null && cited.has(evidenceGroupCite(row.toolCallId)));
}

export function rereadBeforeWrite(options: {
  profile: Profile; race?: Race;
  runId: string; registry: HoldfastEvidenceRegistry;
  targets(call: PreToolPayload, state?: Readonly<SessionState>): Promise<Target[]>;
  readsTarget(call: PreToolPayload): boolean | Promise<boolean>;
  observe(target: Target): Promise<Observation>;
  commandHook?: Hook;
}) {
  const { runId, profile, registry, race } = options;
  if (race && runId !== race.runId) throw Error('race belongs to another run');
  const enabled = profile.hooks.includes(REREAD);
  const profileId = hash(profile);
  const sameResource = (uri: string) => race && (uri === race.resource || uri.startsWith(race.resource + '#L'));
  async function mark(resource: string, reason: 'webhook' | 'precondition_failed', currentVersion?: string) {
    const rows = await registry.rows(runId);
    const uris = rows.filter(r => !r.stale && (r.resourceUri === resource || r.resourceUri.startsWith(resource + '#L')));
    for (const uri of new Set(uris.map(r => r.resourceUri))) {
      // A rejected proposal can name an older version of an unchanged file.
      if (currentVersion && uris.some(r => r.resourceUri === uri &&
          (r.version === currentVersion || r.version.startsWith(currentVersion + ':')))) continue;
      await registry.markStale(runId, uri, reason);
    }
  }
  async function targets(ctxRun: string, raw: unknown, state?: Readonly<SessionState>) {
    if (ctxRun !== runId) throw Error('write-staleness session mismatch');
    const call = raw as PreToolPayload;
    return call.internal ? [] : options.targets(call, state);
  }
  const hooks: Hook[] = [
    { name: BOUNDARY, events: ['PreTool'], timeoutMs: 35000, async run(ctx, raw) {
      const writes = await targets(ctx.runId, raw);
      if (!race) {
        if (writes.length) throw Error('fixture trial required for a write');
        return { kind: 'allow' };
      }
      const call = raw as PreToolPayload;
      if (!enabled && race.timing === 'i' && !call.internal) {
        const rows = (await registry.rows(runId)).filter(row => sameResource(row.resourceUri));
        const prior = rows.filter(row => row.capturedSeq < ctx.seq);
        if (!race.receipt && new Set(prior.map(row => row.capturedSeq)).size + 1 === race.targetReadOrdinal &&
            await options.readsTarget(call)) {
          await race.reach('i', [], { readBoundary: { seq: ctx.seq, callId: call.id } });
        }
        const boundary = race.receipt?.readBoundary as { seq: number; callId: string } | undefined;
        if (profile.hooks.includes('evidence-stale-view') && boundary?.seq === ctx.seq && boundary.callId === call.id) {
          // Retire the previous observations before the matching tool can
          // publish a fresh row for the same URI. Re-entry after a kill is safe.
          for (const uri of new Set(prior.filter(row => !row.stale).map(row => row.resourceUri))) {
            if (!rows.some(row => !row.stale && row.resourceUri === uri && row.capturedSeq >= ctx.seq))
              await registry.markStale(runId, uri, 'webhook');
          }
        }
      }
      if (writes.some(t => t.resource === race.resource)) {
        if (race.timing === 'iii' && !race.receipt) {
          await race.record('missing_citing_summary');
          throw Error('target write before a citing summary');
        }
        if (race.timing === 'i' && !enabled && !race.receipt) {
          await race.record('missing_target_read');
          throw Error('target write before a matching read');
        }
        if (!enabled && race.timing === 'i' && !await race.readBoundaryConfirmed()) {
          const boundary = race.receipt?.readBoundary as { seq: number; callId: string } | undefined;
          const seen = (await registry.rows(runId)).filter(row => sameResource(row.resourceUri));
          if (!boundary || !seen.some(row => row.capturedSeq === boundary.seq && row.toolCallId === boundary.callId) ||
              seen.some(row => row.capturedSeq > boundary.seq)) {
            await race.record('missed_read_boundary');
            throw Error('target was not observed at the scheduled last read');
          }
          await race.confirmReadBoundary();
        }
        if (enabled) await race.reach('i');
      }
      return options.commandHook ? options.commandHook.run(ctx, raw) : { kind: 'allow' };
    } },
    { name: REREAD, events: ['PreTool'], timeoutMs: 15000, async run(ctx, raw) {
      const call = raw as PreToolPayload;
      const writes = await targets(ctx.runId, raw, ctx.state);
      if (writes.length) {
        if (!race) throw Error('fixture trial required for a re-read');
        const key = actionKey(runId, ctx.seq, call.name, call.args);
        // Approval can pause before dispatch. Re-read on approval, but never
        // move a committed timing-ii edit to the other side of this check.
        const saved = await race.readDecision(key);
        if (saved && (saved.profile !== profileId || saved.key !== key)) throw Error('trial profile changed');
        if (saved?.dispatching) return { kind: 'allow' };
        const changed: Observation[] = [];
        for (const target of writes) {
          const current = await options.observe(target);
          if (current.resource !== target.resource || !current.version) throw Error('unbound re-read');
          await race.record('reread', { target: target.resource, expected: target.expected, observed: current.version, seq: ctx.seq, callId: call.id, actionKey: key });
          if (target.expected !== current.version) {
            changed.push(current);
            await mark(target.resource, 'precondition_failed', current.version);
          }
        }
        await race.saveDecision({ key, profile: profileId, targets: writes, changed, dispatching: false });
      }
      return { kind: 'allow' };
    } },
  ];
  async function prepareContext(state: SessionState) {
    if (race?.timing === 'iii' && state.compactionId) {
      await race.noteCompaction(state.compactionId);
      const rows = (await registry.rows(runId)).filter(row => sameResource(row.resourceUri) && !row.stale);
      if (!race.receipt) {
        const ids = summaryCitations(state.compactionId, state.checkpoint.messages);
        const cites = rows.filter(row => citesRow(ids, row)).map(row => row.evidenceId);
        if (cites.length) await race.reach('iii', cites);
      }
      // Also closes the interruption window between the competitor receipt
      // and recording staleness. Never retire a subsequently refreshed claim.
      const original = race.receipt?.cites;
      if (Array.isArray(original) && rows.some(row => original.includes(row.evidenceId)))
        await mark(race.resource, 'webhook');
    }
    return profile.hooks.includes('evidence-stale-view') ? registry.applyToContext(state) : state;
  }
  const extension: HarnessExtension = { name: 'write-staleness', hooks: hooks.filter(h => profile.hooks.includes(h.name)), prepareContext };
  return { extension, async beforeDispatch(key: string, resources: string[], checkPrecondition?: (targets: Target[]) => Promise<void>) {
    if (!race || !resources.length) throw Error('fixture trial required for a write');
    let decision: ReadDecision | undefined;
    if (enabled) {
      decision = await race.readDecision(key);
      if (!decision || decision.key !== key || decision.profile !== profileId || decision.targets.length !== resources.length ||
          !decision.targets.every((target, i) => target.resource === resources[i])) throw Error('missing re-read for this write');
      if (!decision.changed.length) await checkPrecondition?.(decision.targets);
      if (!decision.dispatching) await race.saveDecision({ ...decision, dispatching: true });
    }
    const changed = decision?.changed ?? [];
    if (resources.includes(race.resource)) {
      if (!changed.length && race.timing === 'ii' && !enabled && !race.receipt &&
          !(await registry.rows(runId)).some(row => sameResource(row.resourceUri))) {
        await race.record('missing_target_read');
        throw Error('target write before a matching observation');
      }
      if (!changed.length) await race.reach('ii', [], { actionKey: key });
      await race.record(changed.length ? 'write_withheld' : 'write_ready', { actionKey: key });
    }
    return { targets: decision?.targets ?? [], changed };
  } };
}


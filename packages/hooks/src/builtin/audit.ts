import type { Hook, HookDecision } from '../../../runtime/src/hooks.js';

export type AuditEntry = { hook: string; decision: 'allow' | 'deny' | 'needs_approval' };

/** Records decisions the guard hook already made. The hook itself always allows so it never overrides a denial. */
export function createAudit() {
  const entries: AuditEntry[] = [];
  const hook: Hook = {
    name: 'audit',
    events: ['PreTool', 'PostTool'],
    async run(): Promise<HookDecision> { return { kind: 'allow' }; },
  };
  return {
    entries,
    record(name: string, decision: AuditEntry['decision']) { entries.push({ hook: name, decision }); },
    hook,
  };
}

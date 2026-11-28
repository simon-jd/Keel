# MCP task fault recovery

duplicateSideEffects: 0
automaticRecoveryRatio: 0.75
manualReviews: {"EFFECT_UNKNOWN":2}
recoveryTimeMs: p50 1435, p95 4507

Command: `HOLDFAST_WRITE_TASK_EVIDENCE=1 .tools/pnpm/node_modules/.bin/pnpm --filter mcp-common exec vitest run test/tasks.test.ts`

gitSha: 669a3d5be94587d42f5d2125b334d53a75d54c8a
gitDirty: true

| name | tool | failpoint | rerunCount | watchCount | duplicateRuns | manualReason | recoveryMs |
| --- | --- | --- | --- | --- | --- | --- | --- |
| client_kill_poll | github.rerun_checks | while_polling | 1 | 0 | 0 |  | 3540 |
| reply_drop_rerun | github.rerun_checks | task_reply_drop | 1 | 0 | 0 |  | 549 |
| reply_drop_watch | github.wait_for_checks | task_reply_drop | 0 | 2 | 1 |  | 543 |
| before_fixture | github.rerun_checks | before_fixture | 0 | 0 | 0 | EFFECT_UNKNOWN | 1435 |
| after_fixture | github.rerun_checks | after_fixture | 1 | 0 | 0 | EFFECT_UNKNOWN | 1562 |
| after_posted | github.rerun_checks | after_posted | 1 | 0 | 0 |  | 4507 |
| after_reserve | github.rerun_checks | after_reserve | 1 | 0 | 0 |  | 1007 |
| input_restart | github.note_rerun | input_restart | 1 | 0 | 0 |  | 2562 |

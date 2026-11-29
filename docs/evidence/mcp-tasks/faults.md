# MCP task fault recovery

duplicateSideEffects: 0
automaticRecoveryRatio: 0.75
manualReviews: {"EFFECT_UNKNOWN":2}
recoveryTimeMs: p50 1054, p95 4598

Command: `HOLDFAST_WRITE_TASK_EVIDENCE=1 .tools/pnpm/node_modules/.bin/pnpm --filter mcp-common exec vitest run test/tasks.test.ts`

gitSha: db756e8f402610ff2a7fcd7e3ab10922f95f4c84
gitDirty: true

| name | tool | failpoint | rerunCount | watchCount | duplicateRuns | manualReason | recoveryMs |
| --- | --- | --- | --- | --- | --- | --- | --- |
| client_kill_poll | github.rerun_checks | while_polling | 1 | 0 | 0 |  | 3543 |
| reply_drop_rerun | github.rerun_checks | task_reply_drop | 1 | 0 | 0 |  | 536 |
| reply_drop_watch | github.wait_for_checks | task_reply_drop | 0 | 2 | 1 |  | 552 |
| before_fixture | github.rerun_checks | before_fixture | 0 | 0 | 0 | EFFECT_UNKNOWN | 1054 |
| after_fixture | github.rerun_checks | after_fixture | 1 | 0 | 0 | EFFECT_UNKNOWN | 1473 |
| after_posted | github.rerun_checks | after_posted | 1 | 0 | 0 |  | 4598 |
| after_reserve | github.rerun_checks | after_reserve | 1 | 0 | 0 |  | 974 |
| input_restart | github.note_rerun | input_restart | 1 | 0 | 0 |  | 2567 |

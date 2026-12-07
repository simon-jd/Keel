# Architecture decision records

| ADR | Decision |
|---|---|
| [0001](0001-two-mode-kernel.md) | One kernel with a loop mode and a step mode behind the existing step route |
| [0002](0002-hooks-fail-closed.md) | Hooks at ten session events; pre-action hooks deny on timeout or error |
| [0003](0003-provenance-preserving-compaction.md) | Offload, compaction and reset that keep provenance and swap the checkpoint atomically |
| [0004](0004-mcp-tasks-durable-handles.md) | MCP Tasks implemented locally, with handles stored before the first poll |
| [0005](0005-stable-prompt-prefix.md) | A byte-stable system prompt and one trailing state message |
| [0006](0006-unknown-outcome-reconciliation.md) | One rule for side-effecting calls whose outcome is unknown |

Each record states the decision as implemented and lists its known gaps against the original design.

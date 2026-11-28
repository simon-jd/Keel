---
name: paged-tool-results
description: Reads a capped tool page without treating it as the full set. Use when a read tool stops after ten pages or sets a truncated flag, including Gmail search references, SOQL query, Slack message search, and GitHub check runs.
---

# Paged tool results

Several read tools stop after ten pages and report whether anything was left out. See [page caps](references/page-caps.md) for the per-tool fields.

1. Call the read once, with the narrowest query that can answer the task.
2. When `truncated` is true, do not invent the missing rows and do not say the list is complete.
3. Gmail `search` returns message references (`id` and `threadId`), not message bodies. Open a body only when the task needs that message.
4. Keep each returned page. Do not fill gaps with ids the tool did not return.

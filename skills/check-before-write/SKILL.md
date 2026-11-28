---
name: check-before-write
description: Checklist before a write tool. Use before creating an issue, posting a message, updating a case status, or creating a mail draft. Confirm saved identity and do not treat the current value as proof the write happened.
---

# Checklist before a write

A skill does not grant tools. Follow the write tool's own description.

1. Confirm the tool is a write. `find_slots` finds free intervals and does not create events. `draft_reply` creates a draft only.
2. `create_issue` appends an HTML comment that contains the action hash. Do not add that marker yourself.
3. `post_message` appends a `[holdfast-action:<hash>]` line. Recovering that post also requires `search:read`.
4. `update_case_status` changes only Case.Status, and only to a configured allowed value. An uncertain dispatch stays UNKNOWN. A matching current status is not proof this action ran. Do not send it again to check.
5. `draft_reply` approval includes a stable Message-ID. Recovery needs the original mailbox and the exact saved MIME. A draft is not a sent message.
6. On an identity mismatch, stop. Do not retry with another account or rewritten arguments.

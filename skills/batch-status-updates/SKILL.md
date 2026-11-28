---
name: batch-status-updates
description: Applies one allowed Case.Status change at a time from a read-only query. Use when several cases need a status update and the query result may be truncated.
---

# Batch status updates

Use this when many cases need a status change. It does not add a bulk-write tool.

1. Read with `query`. The query is read-only SOQL on one allowlisted object. If `truncated` is true, the page is not the full set. Do not update cases that were not returned.
2. For each returned case, call `update_case_status` once, and only with a configured allowed status.
3. Wait for that call to finish before the next one. Do not overlap writes to the same case.
4. If a call is left UNKNOWN, stop the batch. Matching the current status is not proof the update ran, and sending it again is not a check.
5. On an identity mismatch, stop. Leave the remaining cases unchanged.

# Page caps

These read tools stop after ten pages.

| Tool | What one call returns | Truncation |
| --- | --- | --- |
| Gmail `search` | Message references (`id`, `threadId`), not bodies | `truncated` |
| Salesforce `query` | Records from one read-only SOQL query | `truncated` |
| Slack message search | Matching messages | `truncated` when more than ten pages exist |
| GitHub `list_failing_checks` | Failing check runs on the default branch | `truncated` when the check list was not fully read |

Salesforce `query` accepts simple fields on one allowlisted object, scalar WHERE comparisons combined with AND or OR, plus ORDER BY and LIMIT. Relationships, functions, subqueries, and any other grammar are rejected.

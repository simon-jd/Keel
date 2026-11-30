---
name: repo-repair
description: Read a failing repository, locate the cause, make a minimal change, test it and submit it for independent verification.
---

1. Read the task, relevant source, and the tests that exercise the failure.
2. Use search and focused line reads to locate the cause. Keep the file hash alongside the lines that support the change.
3. Patch the smallest set of files that solves the task. If an expected hash conflicts or a cited range becomes stale, reread it before editing.
4. Run the relevant checks in the assigned workspace. A formatter or test can modify files. Review the current diff and any changed evidence.
5. Use finish to submit the candidate. Report what was checked and whether independent verification succeeded.

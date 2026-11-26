BEGIN;

DROP TABLE mcp_tasks;
DROP TABLE run_budgets;
DROP TABLE evidence;
DROP TABLE run_artifacts;
DROP TABLE run_events;
DROP TABLE artifacts;

ALTER TABLE runs
  DROP COLUMN parent_run_id,
  DROP COLUMN spawn_key,
  DROP COLUMN agent,
  DROP COLUMN mode,
  DROP COLUMN profile,
  DROP COLUMN profile_sha256;

COMMIT;

BEGIN;

CREATE TABLE workspace_leases (
  workspace_id text PRIMARY KEY,
  tenant_id text NOT NULL,
  run_id text NOT NULL,
  runner text NOT NULL,
  epoch integer NOT NULL,
  lease_until timestamptz NOT NULL,
  CONSTRAINT workspace_leases_epoch_positive CHECK (epoch >= 1)
);

COMMIT;

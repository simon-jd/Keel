CREATE TABLE IF NOT EXISTS executor_deployments (
  journal text PRIMARY KEY,
  runner text NOT NULL,
  tenure uuid NOT NULL
);

CREATE TABLE IF NOT EXISTS executor_assignments (
  id uuid PRIMARY KEY,
  workspace_id text NOT NULL,
  target integer CHECK (target >= 1),
  tenure text NOT NULL,
  leadership uuid,
  mode text NOT NULL CHECK (mode IN ('prepare', 'adopt', 'legacy-successor')),
  request jsonb NOT NULL,
  phase text NOT NULL CHECK (phase IN ('scheduled', 'published', 'exhausted')),
  revoked boolean NOT NULL DEFAULT false,
  UNIQUE (workspace_id, target),
  CHECK ((target IS NULL) = (phase = 'exhausted'))
);

CREATE TABLE IF NOT EXISTS executor_assignment_outbox (
  assignment_id uuid PRIMARY KEY REFERENCES executor_assignments (id),
  receiver text NOT NULL,
  receipt jsonb NOT NULL,
  acknowledged_at timestamptz
);

BEGIN;

-- parent_run_id is uuid so it can reference runs.id. PostgreSQL rejects a text foreign key to uuid.
ALTER TABLE runs
  ADD COLUMN parent_run_id uuid REFERENCES runs(id),
  ADD COLUMN spawn_key text,
  ADD COLUMN agent text,
  ADD COLUMN mode text NOT NULL DEFAULT 'loop',
  ADD COLUMN profile text,
  ADD COLUMN profile_sha256 text;

-- Nullable on purpose: root runs and rows created before this migration have no spawn key.
-- UNIQUE allows many NULLs, so those rows do not collide.
ALTER TABLE runs ADD CONSTRAINT runs_spawn_key_key UNIQUE (spawn_key);

CREATE TABLE run_events (
  run_id uuid NOT NULL REFERENCES runs(id),
  seq bigint NOT NULL,
  type text NOT NULL,
  payload_json jsonb NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (run_id, seq)
);

CREATE TABLE artifacts (
  sha256 text PRIMARY KEY,
  size_bytes integer NOT NULL,
  media_type text NOT NULL,
  content bytea NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT artifacts_content_max_8mib CHECK (octet_length(content) <= 8388608),
  CONSTRAINT artifacts_size_matches_content CHECK (size_bytes = octet_length(content))
);

CREATE TABLE run_artifacts (
  run_id uuid NOT NULL REFERENCES runs(id),
  sha256 text NOT NULL REFERENCES artifacts(sha256),
  tenant_id text NOT NULL,
  PRIMARY KEY (run_id, sha256)
);

CREATE TABLE evidence (
  run_id uuid NOT NULL REFERENCES runs(id),
  evidence_id text NOT NULL,
  resource_uri text NOT NULL,
  version text NOT NULL,
  captured_seq bigint NOT NULL,
  provenance text NOT NULL,
  stale boolean NOT NULL DEFAULT false,
  PRIMARY KEY (run_id, evidence_id),
  CONSTRAINT evidence_provenance_kind CHECK (provenance IN ('user', 'structured', 'freetext'))
);

CREATE TABLE run_budgets (
  run_id uuid PRIMARY KEY REFERENCES runs(id),
  limit_json jsonb NOT NULL,
  used_json jsonb NOT NULL,
  reserved_json jsonb NOT NULL
);

CREATE TABLE mcp_tasks (
  run_id uuid NOT NULL REFERENCES runs(id),
  call_id text NOT NULL,
  kind text NOT NULL,
  server text NOT NULL,
  tool text NOT NULL,
  task_id text NOT NULL,
  status text NOT NULL,
  result_json jsonb,
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (run_id, call_id),
  CONSTRAINT mcp_tasks_kind_check CHECK (kind IN ('mcp_task', 'vendor_handle'))
);

COMMIT;

BEGIN;

CREATE TABLE mcp_task_server (
  task_id text PRIMARY KEY,
  tenant_id text NOT NULL,
  server_name text NOT NULL,
  tool text NOT NULL,
  action_key text,
  args_hash text NOT NULL,
  status text NOT NULL,
  effect text NOT NULL,
  payload bytea NOT NULL,
  result bytea,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  ttl_ms bigint NOT NULL,
  owner text,
  CONSTRAINT mcp_task_server_status_check CHECK (status IN ('working', 'input_required', 'completed', 'failed', 'cancelled')),
  CONSTRAINT mcp_task_server_effect_check CHECK (effect IN ('pending', 'claimed', 'calling', 'posted', 'done')),
  CONSTRAINT mcp_task_server_action_key_hex CHECK (action_key IS NULL OR action_key ~ '^[a-f0-9]{64}$')
);

CREATE UNIQUE INDEX mcp_task_server_action_key_uidx
  ON mcp_task_server (tenant_id, action_key) WHERE action_key IS NOT NULL;

COMMIT;

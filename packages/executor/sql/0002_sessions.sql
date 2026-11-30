CREATE SCHEMA IF NOT EXISTS hf_executor;
REVOKE CREATE ON SCHEMA hf_executor FROM PUBLIC;

CREATE TABLE IF NOT EXISTS public.executor_enrollments (
  run_id uuid PRIMARY KEY,
  tenant_id text NOT NULL,
  recipe text NOT NULL,
  digest text NOT NULL,
  task jsonb NOT NULL,
  assignment_id uuid NOT NULL REFERENCES public.executor_assignments(id),
  registered_at timestamptz NOT NULL DEFAULT clock_timestamp()
);

-- Only the scheduler that received this assignment can enroll a direct job.
CREATE TABLE IF NOT EXISTS public.executor_direct_runs (
  run_id uuid PRIMARY KEY REFERENCES public.runs(id),
  tenant_id text NOT NULL,
  assignment_id uuid NOT NULL REFERENCES public.executor_assignments(id)
);

CREATE TABLE IF NOT EXISTS public.executor_investigations (
  id uuid PRIMARY KEY,
  tenure text NOT NULL,
  journal text NOT NULL,
  run_id uuid NOT NULL REFERENCES public.runs(id),
  action_key text NOT NULL,
  operation_id text NOT NULL,
  epoch integer NOT NULL CHECK (epoch > 0),
  valid_until timestamptz NOT NULL
);

CREATE TABLE IF NOT EXISTS hf_executor.pause_publications (
  run_id uuid NOT NULL REFERENCES public.runs(id),
  generation uuid NOT NULL,
  seq bigint NOT NULL,
  action_key text,
  PRIMARY KEY (run_id, generation),
  FOREIGN KEY (run_id, seq) REFERENCES public.run_events(run_id, seq)
);

CREATE OR REPLACE FUNCTION hf_executor.index_pause() RETURNS trigger
LANGUAGE plpgsql SECURITY INVOKER SET search_path = pg_catalog AS $$
DECLARE
  checkpoint jsonb;
BEGIN
  IF NEW.type <> 'waiting_approval' OR NOT (NEW.payload_json ? 'generation')
     OR NOT EXISTS (SELECT FROM public.executor_enrollments WHERE run_id = NEW.run_id) THEN
    RETURN NEW;
  END IF;
  SELECT budget_json INTO STRICT checkpoint FROM public.runs
    WHERE id = NEW.run_id AND status = 'NEEDS_APPROVAL';
  IF checkpoint->>'executorPauseGeneration' IS DISTINCT FROM NEW.payload_json->>'generation'
    OR checkpoint->'result'->>'status' IS DISTINCT FROM 'NEEDS_APPROVAL' THEN
    RAISE EXCEPTION 'inconsistent executor pause generation';
  END IF;
  INSERT INTO hf_executor.pause_publications(run_id, generation, seq, action_key)
    VALUES (NEW.run_id, (NEW.payload_json->>'generation')::uuid, NEW.seq, NEW.payload_json->>'actionKey');
  RETURN NEW;
END;
$$;

CREATE OR REPLACE TRIGGER executor_index_pause
AFTER INSERT ON public.run_events FOR EACH ROW EXECUTE FUNCTION hf_executor.index_pause();

CREATE OR REPLACE VIEW hf_executor.run_events WITH (security_invoker=true) AS
  SELECT run_id, seq, type, payload_json, created_at FROM public.run_events;

CREATE OR REPLACE FUNCTION hf_executor.append_event() RETURNS trigger
LANGUAGE plpgsql SECURITY INVOKER SET search_path = pg_catalog AS $$
BEGIN
  IF NEW.type = 'waiting_approval'
     AND EXISTS (SELECT FROM public.executor_enrollments WHERE run_id = NEW.run_id) THEN
    SELECT COALESCE(MAX(seq), 0) INTO NEW.seq FROM public.run_events WHERE run_id = NEW.run_id;
    RETURN NEW;
  END IF;
  INSERT INTO public.run_events(run_id, seq, type, payload_json, created_at)
    VALUES (NEW.run_id, NEW.seq, NEW.type, NEW.payload_json, COALESCE(NEW.created_at, now()))
    RETURNING * INTO NEW;
  RETURN NEW;
END;
$$;

CREATE OR REPLACE TRIGGER executor_append_event
INSTEAD OF INSERT ON hf_executor.run_events FOR EACH ROW EXECUTE FUNCTION hf_executor.append_event();

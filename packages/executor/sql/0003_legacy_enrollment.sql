-- A successor appointment pins the runner's historical middle epoch before
-- the first grant or lease write. TEXT preserves the full SQLite integer.
CREATE TABLE IF NOT EXISTS public.executor_legacy_enrollments (
  assignment_id uuid PRIMARY KEY REFERENCES public.executor_assignments(id),
  evidence jsonb NOT NULL CHECK (jsonb_typeof(evidence) = 'object'
    AND jsonb_typeof(evidence->'observedEpoch') = 'string')
);

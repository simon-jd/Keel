-- Discovery checks outstanding claims and paid actions before applying its page limit.
CREATE INDEX executor_actions_by_run ON public.actions (run_id, tool, status);

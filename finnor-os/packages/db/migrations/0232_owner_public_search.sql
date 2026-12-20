-- Extend the existing private, owner-scoped run ledger. No roles or grants change.
ALTER TABLE finnor_os.capability_runs
  DROP CONSTRAINT capability_runs_kind_check,
  ADD CONSTRAINT capability_runs_kind_check CHECK (kind IN ('duckdb_query','docling_extract','pageindex_index','pageindex_retrieve','pywhy_assess','gepa_optimize','shinka_evolve','modal_execute','modal_control','nango_sync','parallel_task','parallel_find','parallel_monitor','parallel_monitor_control','public_search'));

-- Search credentials stay on the interactive workers. Never dispatch a document,
-- sandbox or other batch capability to this queue through client-selected input.
INSERT INTO finnor_os.compute_job_type_policies
  (job_type, default_class, allowed_classes, classification_rule, tenant_scope, obligation_kind, policy_revision, rationale)
VALUES ('run_public_search_v1', 'INTERACTIVE', ARRAY['INTERACTIVE'], 'fixed', 'tenant', 'required', 1,
  'Owner-directed public web search with a durable dispatch checkpoint.');

-- Extend the existing private, owner-scoped run ledger. No roles or grants change.
ALTER TABLE finnor_os.capability_runs
  DROP CONSTRAINT capability_runs_kind_check,
  ADD CONSTRAINT capability_runs_kind_check CHECK (kind IN ('duckdb_query','docling_extract','pageindex_index','pageindex_retrieve','pywhy_assess','gepa_optimize','shinka_evolve','modal_execute','modal_control','nango_sync','parallel_task','parallel_find','parallel_monitor','parallel_monitor_control','public_search','public_browser'));

-- A branch with the watch proof can already have 0226 without the ready
-- delivery trigger or the reviewed slot. Only advertise the joined head once
-- every prerequisite has been installed on this database.
DO $check$
BEGIN
  IF NOT EXISTS (SELECT FROM pg_trigger WHERE tgrelid = 'finnor_os.jobs'::regclass
        AND tgname = 'jobs_ready_workflow_hint' AND tgenabled IN ('O','A'))
     OR NOT EXISTS (SELECT FROM pg_trigger WHERE tgrelid = 'finnor_os.artifact_reviews'::regclass
        AND tgname = 'aa_version_review_insert_fence' AND tgenabled IN ('O','A'))
     OR to_regprocedure('finnor_os.prove_operational_watch(jsonb,jsonb)') IS NULL
     OR (SELECT count(*) FROM pg_index WHERE indisready AND indisvalid AND indexrelid IN (
         'finnor_os.integration_events_document_source_wake_idx'::regclass,
         'finnor_os.work_event_waits_document_source_wake_idx'::regclass,
         'finnor_os.integration_events_action_state_wake_idx'::regclass,
         'finnor_os.work_event_waits_action_state_wake_idx'::regclass)) <> 4 THEN
    RAISE EXCEPTION 'Combined Work wake prerequisites are unavailable';
  END IF;
END $check$;

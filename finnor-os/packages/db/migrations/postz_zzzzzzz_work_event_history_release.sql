-- Release admission uses the highest installed migration name.
DO $$
BEGIN
  IF to_regclass('finnor_os.work_event_archive_manifest') IS NULL
     OR to_regclass('finnor_os.work_event_archive_bounds') IS NULL
     OR to_regprocedure('finnor_os.work_event_sequence(uuid,uuid)') IS NULL THEN
    RAISE EXCEPTION 'Work event history release requires the installed archive and sequence owner';
  END IF;
END $$;

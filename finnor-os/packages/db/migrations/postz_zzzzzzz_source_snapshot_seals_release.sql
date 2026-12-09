-- Publish the source disposition cut through the installed release head.
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1
    FROM pg_catalog.pg_trigger
    WHERE tgrelid = to_regclass('finnor_os.source_snapshot_seals')
      AND tgname = 'immutable_snapshot_seal'
      AND tgfoid = to_regprocedure('finnor_os.immutable_disposition_evidence()')
      AND tgenabled IN ('O', 'A')
      AND NOT tgisinternal
  ) THEN
    RAISE EXCEPTION 'Source snapshot release requires the installed immutable snapshot seal';
  END IF;
END $$;

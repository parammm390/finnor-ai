-- Evaluate the canonical, caller-visible input once per programme. With a
-- sequential scan of work_inputs, a bare stable function can run for every
-- candidate row. A scalar subquery depends only on the outer programme.
-- Keep the visibility check inside the same statement and snapshot.
SET LOCAL lock_timeout = '2s';
SET LOCAL statement_timeout = '15s';
DO $migration$
DECLARE
  definition text := pg_catalog.pg_get_functiondef('finnor_os.pe_closing_cut(uuid,uuid)'::regprocedure);
  previous constant text := 'w.id=finnor_os.current_work_input_id(t,q.work_id)';
  replacement constant text := 'w.id=(SELECT finnor_os.current_work_input_id(t,q.work_id))';
BEGIN
  IF pg_catalog.array_length(pg_catalog.string_to_array(definition, previous), 1) IS DISTINCT FROM 2 THEN
    RAISE EXCEPTION 'Unexpected current Work input selector in closing snapshot';
  END IF;
  EXECUTE pg_catalog.replace(definition, previous, replacement);
END
$migration$;

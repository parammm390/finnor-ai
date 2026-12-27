-- Extend the validated query receipt vocabulary without replacing the other
-- owners' constraints. The existing tenant and principal policies still apply.
DO $reviewed_analysis$
DECLARE prior text;
BEGIN
 SELECT pg_get_expr(conbin, conrelid) INTO STRICT prior FROM pg_constraint
 WHERE conrelid='finnor_os.work_query_executions'::regclass
   AND conname='work_query_executions_intent_check' AND contype='c' AND convalidated;
 ALTER TABLE finnor_os.work_query_executions DROP CONSTRAINT work_query_executions_intent_check;
 EXECUTE format('ALTER TABLE finnor_os.work_query_executions ADD CONSTRAINT work_query_executions_intent_check CHECK ((%s) OR intent=%L)',
   prior,'reviewed_analysis_v1');
END $reviewed_analysis$;

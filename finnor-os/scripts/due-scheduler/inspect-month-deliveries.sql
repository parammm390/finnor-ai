-- Read-only, for the disposable month database after both consumers stop.
-- psql -XAtq -v ON_ERROR_STOP=1 -v resume_ms=... -f inspect-month-deliveries.sql
-- resume_ms is the observed end of the worker restart in month.json.
BEGIN READ ONLY;
WITH targets AS (
  SELECT l.tenant_id,l.work_id,l.id,l.deadline_at,l.state
    FROM finnor_os.work_objective_loops l
   WHERE l.tenant_id IN ('e74002eb-7ff2-4684-a160-000000000001',
                         'e74002eb-7ff2-4684-a160-00000000000b',
                         'e74002eb-7ff2-4684-a160-000000000015')
     AND l.work_id::text LIKE 'e74002eb-7ff2-4684-a160-%'
), deliveries AS (
  SELECT j.id,j.type,j.status,j.accepted_at,t.work_id,t.state,t.deadline_at,
         a.started_at,a.finished_at,a.outcome,
         extract(epoch FROM a.started_at-j.accepted_at)*1000 AS to_attempt,
         extract(epoch FROM a.finished_at-a.started_at)*1000 AS execution
    FROM targets t
    JOIN finnor_os.jobs j ON t.tenant_id=j.tenant_id AND j.payload->>'workId'=t.work_id::text
         AND j.payload->>'objectiveLoopId'=t.id::text
    LEFT JOIN finnor_os.job_delivery_attempts a ON a.job_id=j.id AND a.tenant_id=j.tenant_id
   WHERE j.type IN ('run_objective_iteration','run_workforce_assignment')
), completed AS (
  SELECT type,count(*) AS attempts,
         round(avg(to_attempt),1) AS mean_to_attempt_ms,
         round((percentile_disc(0.95) WITHIN GROUP (ORDER BY to_attempt))::numeric,1) AS p95_to_attempt_ms,
         round(avg(execution),1) AS mean_service_ms,
         round((percentile_disc(0.95) WITHIN GROUP (ORDER BY execution))::numeric,1) AS p95_service_ms
    FROM deliveries WHERE outcome='completed' GROUP BY type
), last_jobs AS (
  SELECT DISTINCT ON (work_id) work_id,state,type,status,outcome,
         round(extract(epoch FROM deadline_at-accepted_at)*1000,1) AS accepted_before_cutoff_ms,
         round(to_attempt,1) AS to_attempt_ms,round(execution,1) AS service_ms
    FROM deliveries
   ORDER BY work_id,accepted_at DESC,started_at DESC,id
)
SELECT jsonb_build_object(
  'targets',(SELECT count(*) FROM targets),
  'completedAttempts',(SELECT jsonb_agg(to_jsonb(c) ORDER BY c.type) FROM completed c),
  'failedUnclaimed',(SELECT count(*) FROM deliveries WHERE started_at IS NULL AND status='failed'),
  'firstObjectiveClaimAfterRestartMs',(SELECT round(min(extract(epoch FROM started_at)*1000-:'resume_ms'::bigint),1)
    FROM deliveries WHERE extract(epoch FROM started_at)*1000>=:'resume_ms'::bigint),
  'finalDeliveryByWork',(SELECT jsonb_agg(to_jsonb(l) ORDER BY l.work_id) FROM last_jobs l));
COMMIT;

-- A controller deadline is independent of a node timer, an open approval
-- and a queued delivery. The scheduler only admits the tenant recovery job.
-- Expiry itself remains a conditional update under the existing Work owner.
GRANT SELECT(deadline_at) ON finnor_os.work_objective_loops TO finnor_scheduler_due;
CREATE INDEX scheduler_objective_deadline_idx ON finnor_os.work_objective_loops(deadline_at,tenant_id)
  WHERE state IN ('continue','waiting','awaiting_approval');

CREATE TRIGGER scheduler_approval_objective_wake AFTER INSERT ON finnor_os.work_objective_loops
  FOR EACH ROW WHEN (NEW.state='awaiting_approval') EXECUTE FUNCTION finnor_os.signal_scheduler_deadline();
CREATE TRIGGER scheduler_objective_limit_wake AFTER UPDATE OF state,deadline_at ON finnor_os.work_objective_loops
  FOR EACH ROW WHEN (NEW.state IN ('continue','waiting','awaiting_approval') AND
    (NEW.deadline_at<OLD.deadline_at OR (NEW.state='awaiting_approval' AND OLD.state IS DISTINCT FROM NEW.state)))
  EXECUTE FUNCTION finnor_os.signal_scheduler_deadline();

CREATE OR REPLACE VIEW finnor_os.scheduler_objectives_needing_delivery AS
SELECT loop.tenant_id,loop.state,loop.next_run_at,loop.lease_until
  FROM finnor_os.work_objective_loops loop
 WHERE loop.state IN ('continue','waiting','awaiting_approval')
   AND (loop.state='continue' OR NOT EXISTS (
     SELECT 1 FROM finnor_os.work_event_waits w WHERE w.tenant_id=loop.tenant_id
       AND w.objective_loop_id=loop.id AND w.status='waiting'))
   AND NOT EXISTS (
     SELECT 1 FROM finnor_os.jobs j WHERE j.type='run_objective_iteration'
       AND j.status IN ('queued','running') AND j.tenant_id=loop.tenant_id
       AND j.payload->>'tenantId'=loop.tenant_id::text AND j.payload->>'workId'=loop.work_id::text
       AND j.payload->>'objectiveLoopId'=loop.id::text
       AND j.payload->>'expectedRevision'=loop.revision::text
       AND j.payload->>'expectedStepNumber'=coalesce((
         SELECT max(s.step_number) FROM finnor_os.work_objective_steps s
          WHERE s.tenant_id=loop.tenant_id AND s.objective_loop_id=loop.id
            AND s.completed_at IS NULL AND (s.execution_role IS NULL OR s.execution_role='controller')
       ),loop.step_count+1)::text)
UNION ALL
SELECT w.tenant_id,'waiting'::text,'-infinity'::timestamptz,NULL::timestamptz
  FROM finnor_os.work_mandate_watches w JOIN finnor_os.work_objective_loops l
    ON l.tenant_id=w.tenant_id AND l.work_id=w.work_id
 WHERE w.dirty AND l.state IN ('waiting','completed')
UNION ALL
SELECT tenant_id,'waiting'::text,deadline_at,NULL::timestamptz
  FROM finnor_os.work_objective_loops
 WHERE state IN ('continue','waiting','awaiting_approval') AND deadline_at<=statement_timestamp();

-- Preserve the lease, owner, security settings and all other deadline classes.
CREATE OR REPLACE FUNCTION finnor_os.next_scheduler_deadline(p_owner text,p_token uuid,p_fence bigint,p_types text[])
RETURNS timestamptz LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,finnor_os AS $$
  SELECT least(
    (SELECT deadline_at FROM finnor_os.work_objective_loops
      WHERE 'recover_objectives'=ANY(p_types) AND state IN ('continue','waiting','awaiting_approval')
        AND deadline_at>statement_timestamp() ORDER BY deadline_at LIMIT 1),
    -- A scan already admitted in this minute may have missed a later commit,
    -- or consumed only one page of a burst. Retry at the next admissible key.
    CASE WHEN 'recover_objectives'=ANY(p_types) AND (
      EXISTS (SELECT FROM finnor_os.scheduler_objectives_needing_delivery
        WHERE (state='waiting' AND next_run_at<=statement_timestamp())
           OR (state='continue' AND lease_until<=statement_timestamp()))
      OR EXISTS (SELECT FROM finnor_os.work_event_waits WHERE status='waiting'
        AND deadline_at<=statement_timestamp()-interval '2 seconds')
    ) THEN date_trunc('minute',statement_timestamp())+interval '1 minute' END,
    (SELECT due_at FROM finnor_os.scheduler_approval_due
      WHERE 'scan_approval_expiry'=ANY(p_types) AND due_at>statement_timestamp() ORDER BY due_at LIMIT 1),
    (SELECT deadline_at+interval '2 seconds' FROM finnor_os.work_event_waits
      WHERE 'recover_objectives'=ANY(p_types) AND status='waiting' AND deadline_at>statement_timestamp()-interval '2 seconds'
      ORDER BY deadline_at LIMIT 1),
    (SELECT next_run_at FROM finnor_os.work_objective_loops
      WHERE 'recover_objectives'=ANY(p_types) AND state='waiting' AND next_run_at>statement_timestamp() ORDER BY next_run_at LIMIT 1),
    (SELECT lease_until FROM finnor_os.work_objective_loops
      WHERE 'recover_objectives'=ANY(p_types) AND state='continue' AND lease_until>statement_timestamp() ORDER BY lease_until LIMIT 1),
    (SELECT next_freshness_at FROM finnor_os.epistemic_current
      WHERE 'scan_epistemic_freshness_v2'=ANY(p_types) AND next_freshness_at>statement_timestamp() ORDER BY next_freshness_at LIMIT 1))
  WHERE EXISTS (SELECT 1 FROM finnor_os.compute_control_leases WHERE lease_name='proactive-scheduler'
    AND owner_id=p_owner AND lease_token=p_token AND fence=p_fence AND expires_at>statement_timestamp());
$$;

-- A read may begin before the limit but finish after it. Abort its terminal
-- transition, including same-transaction publication and budget mutations.
-- The ordinary due owner can then expire the still-open loop. Keep provider
-- reconciliation independent of whether this objective was on time.
CREATE FUNCTION finnor_os.check_objective_completion_time()
RETURNS trigger LANGUAGE plpgsql SET search_path=pg_catalog AS $$
BEGIN
  IF greatest(clock_timestamp(),NEW.completed_at) >= least(OLD.deadline_at,NEW.deadline_at) THEN
    RAISE EXCEPTION USING ERRCODE='23514', MESSAGE='Objective completion exceeded its hard deadline';
  END IF;
  RETURN NEW;
END;
$$;
REVOKE ALL ON FUNCTION finnor_os.check_objective_completion_time() FROM PUBLIC;
CREATE TRIGGER objective_completion_deadline AFTER UPDATE OF state ON finnor_os.work_objective_loops
  FOR EACH ROW WHEN (NEW.state='completed' AND OLD.state IS DISTINCT FROM 'completed')
  EXECUTE FUNCTION finnor_os.check_objective_completion_time();

-- Candidate filters only. The owner applies the exact event matcher and claims
-- a wake inside the existing material cut.
CREATE INDEX integration_events_correlation_time_idx
  ON finnor_os.integration_events (tenant_id, event_type, correlation_id, occurred_at, received_at)
  WHERE correlation_id IS NOT NULL;

CREATE INDEX integration_events_resource_time_idx
  ON finnor_os.integration_events (tenant_id, event_type, resource_id, occurred_at, received_at)
  WHERE resource_id IS NOT NULL;

-- Each pending wait occupies one of these indexes. Terminal waits occupy none.
CREATE INDEX work_event_waits_correlation_match_idx
  ON finnor_os.work_event_waits (tenant_id, expected_event_type, correlation_id, earliest_at)
  WHERE status = 'waiting' AND correlation_id IS NOT NULL;

CREATE INDEX work_event_waits_resource_match_idx
  ON finnor_os.work_event_waits (tenant_id, expected_event_type, resource_id, earliest_at)
  WHERE status = 'waiting' AND correlation_id IS NULL AND resource_id IS NOT NULL;

CREATE INDEX work_event_waits_unanchored_match_idx
  ON finnor_os.work_event_waits (tenant_id, expected_event_type, earliest_at)
  WHERE status = 'waiting' AND correlation_id IS NULL AND resource_id IS NULL;

-- The same fenced claim is one database call. Its writes remain ordered so the
-- existing operational delta, job and Work event ledgers observe the same cut.
CREATE FUNCTION finnor_os.claim_work_event_wake(
  p_tenant uuid, p_wait uuid, p_event uuid, p_event_type text, p_cause text, p_mark_event boolean
) RETURNS uuid
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = pg_catalog, finnor_os
AS $$
DECLARE
  wait_row finnor_os.work_event_waits%ROWTYPE;
  loop_row record;
  work_status text;
  work_seq integer;
  terminal_at timestamptz;
  wake_job uuid;
  claim_id uuid;
BEGIN
  IF p_tenant IS DISTINCT FROM finnor_os.request_tenant_id() OR p_cause IS NULL
    OR p_cause NOT IN ('event', 'deadline') OR p_event_type IS NULL THEN
    RAISE EXCEPTION 'Invalid canonical event wake scope or cause';
  END IF;

  PERFORM pg_advisory_xact_lock(hashtextextended('v3-material-cut:' || p_tenant::text, 0));
  SELECT * INTO STRICT wait_row FROM finnor_os.work_event_waits WHERE tenant_id = p_tenant AND id = p_wait;
  SELECT revision, state, step_count INTO loop_row FROM finnor_os.work_objective_loops
    WHERE tenant_id = p_tenant AND id = wait_row.objective_loop_id FOR NO KEY UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'Event wait Objective Loop disappeared'; END IF;

  IF loop_row.state IN ('blocked', 'completed', 'failed', 'cancelled')
    OR (wait_row.objective_revision IS NOT NULL AND wait_row.objective_revision <> loop_row.revision)
    OR (wait_row.plan_revision_id IS NOT NULL AND NOT EXISTS (
      SELECT 1 FROM finnor_os.work_plan_revisions
      WHERE tenant_id = p_tenant AND id = wait_row.plan_revision_id AND work_id = wait_row.work_id AND status = 'active'
    ))
  THEN
    terminal_at := clock_timestamp();
    UPDATE finnor_os.work_event_waits SET status = 'cancelled', cancelled_at = terminal_at, updated_at = terminal_at
      WHERE tenant_id = p_tenant AND id = p_wait AND status = 'waiting';
    RETURN NULL;
  END IF;

  terminal_at := clock_timestamp();
  UPDATE finnor_os.work_event_waits
    SET status = CASE WHEN p_cause = 'event' THEN 'satisfied' ELSE 'timed_out' END,
      matched_event_id = p_event, updated_at = terminal_at,
      satisfied_at = CASE WHEN p_cause = 'event' THEN terminal_at ELSE satisfied_at END,
      timed_out_at = CASE WHEN p_cause = 'deadline' THEN terminal_at ELSE timed_out_at END
    WHERE tenant_id = p_tenant AND id = p_wait AND status = 'waiting';
  IF NOT FOUND THEN RETURN NULL; END IF;

  INSERT INTO finnor_os.jobs (tenant_id, type, payload, idempotency_key, lane, priority)
    VALUES (p_tenant, 'run_objective_iteration', jsonb_build_object(
      'tenantId', p_tenant, 'workId', wait_row.work_id, 'objectiveLoopId', wait_row.objective_loop_id,
      'expectedRevision', loop_row.revision, 'expectedStepNumber', loop_row.step_count + 1,
      'wakeWaitId', p_wait, 'wakeEventId', p_event, 'wakeCause', p_cause, '_correlationId', wait_row.work_id
    ), 'objective-wake:' || p_wait::text, 'interactive', 100)
    ON CONFLICT (idempotency_key) DO NOTHING RETURNING id INTO wake_job;
  IF NOT FOUND THEN RAISE EXCEPTION 'A wake job already exists without its semantic wake claim'; END IF;

  UPDATE finnor_os.work_objective_loops
    SET state = 'continue', next_run_at = clock_timestamp(),
      reason = CASE WHEN p_cause = 'event' THEN 'Matched ' || p_event_type || '; canonical state must be re-inspected.'
        ELSE 'The durable wait deadline was reached; canonical state must be re-inspected.' END,
      next_step = 'Reload current Work, authority, and bounded matched-event evidence; choose one next step.',
      lease_owner = NULL, lease_until = NULL, updated_at = clock_timestamp()
    WHERE tenant_id = p_tenant AND id = wait_row.objective_loop_id AND revision = loop_row.revision;
  IF NOT FOUND THEN RAISE EXCEPTION 'Objective revision changed while claiming an event wake'; END IF;

  INSERT INTO finnor_os.work_wake_claims (tenant_id, wait_id, integration_event_id, objective_loop_id,
    work_id, cause, objective_revision, job_id)
    VALUES (p_tenant, p_wait, p_event, wait_row.objective_loop_id, wait_row.work_id, p_cause, loop_row.revision, wake_job)
    RETURNING id INTO claim_id;

  SELECT status INTO work_status FROM finnor_os.works
    WHERE tenant_id = p_tenant AND id = wait_row.work_id FOR NO KEY UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'Event wait Work disappeared while claiming wake'; END IF;
  SELECT coalesce(max(seq), 0) + 1 INTO work_seq FROM finnor_os.work_events WHERE work_id = wait_row.work_id;
  UPDATE finnor_os.works SET status = 'executing', updated_at = clock_timestamp()
    WHERE tenant_id = p_tenant AND id = wait_row.work_id;
  INSERT INTO finnor_os.work_events (tenant_id, work_id, seq, event_type, from_status, to_status, payload)
    VALUES (p_tenant, wait_row.work_id, work_seq, 'objective_' || p_cause || '_wake_claimed', work_status, 'executing',
      jsonb_build_object('objectiveLoopId', wait_row.objective_loop_id, 'waitId', p_wait,
        'integrationEventId', p_event, 'eventType', p_event_type, 'cause', p_cause));

  IF p_mark_event THEN
    UPDATE finnor_os.integration_events SET status = 'matched', matched_at = clock_timestamp(), processed_at = clock_timestamp()
      WHERE tenant_id = p_tenant AND id = p_event;
  END IF;
  RETURN claim_id;
END
$$;

REVOKE ALL ON FUNCTION finnor_os.claim_work_event_wake(uuid, uuid, uuid, text, text, boolean) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION finnor_os.claim_work_event_wake(uuid, uuid, uuid, text, text, boolean) TO finnor_app, finnor_worker;

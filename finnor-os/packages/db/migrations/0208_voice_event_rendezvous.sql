-- Registrations/timers share SHARE locks with each other. Publications share
-- ROW EXCLUSIVE locks with each other. The modes conflict across the two groups.
-- Empty relations give PostgreSQL both modes without creating a row per key.
DO $$
DECLARE slot int;
DECLARE relation text;
BEGIN
  FOR slot IN 0..127 LOOP
    relation := 'voice_event_rendezvous_' || slot;
    EXECUTE format('CREATE TABLE finnor_os.%I (unused boolean CHECK (false))',relation);
    EXECUTE format('REVOKE ALL ON finnor_os.%I FROM finnor_app,PUBLIC',relation);
    EXECUTE format('GRANT UPDATE ON finnor_os.%I TO finnor_app',relation);
  END LOOP;
END $$;

-- Ordinary writers keep immediate deltas. A scoped fabric transaction may
-- append them at commit, after its exact state and job writes have settled.
DROP TRIGGER integration_events_operational_delta ON finnor_os.integration_events;
CREATE CONSTRAINT TRIGGER integration_events_operational_delta
  AFTER INSERT OR UPDATE OF status ON finnor_os.integration_events
  DEFERRABLE INITIALLY IMMEDIATE FOR EACH ROW EXECUTE FUNCTION finnor_os.append_operational_delta(
    '', 'agents,work,activity,queries', 'work_id', '');

DROP TRIGGER work_event_waits_operational_delta ON finnor_os.work_event_waits;
CREATE CONSTRAINT TRIGGER work_event_waits_operational_delta
  AFTER INSERT OR UPDATE OF status, matched_event_id, satisfied_at, timed_out_at,
    cancelled_at, earliest_at, deadline_at, updated_at ON finnor_os.work_event_waits
  DEFERRABLE INITIALLY IMMEDIATE FOR EACH ROW EXECUTE FUNCTION finnor_os.append_operational_delta(
    'work_event_wait', 'work,actions,approvals,workflows,receipts,activity,queries', 'work_id', '');

DROP TRIGGER work_wake_claims_operational_delta ON finnor_os.work_wake_claims;
CREATE CONSTRAINT TRIGGER work_wake_claims_operational_delta
  AFTER INSERT OR UPDATE OF consumed_at ON finnor_os.work_wake_claims
  DEFERRABLE INITIALLY IMMEDIATE FOR EACH ROW EXECUTE FUNCTION finnor_os.append_operational_delta(
    'work_wake_claim', 'work,actions,approvals,workflows,receipts,activity,queries', 'work_id', '');

DROP TRIGGER work_objective_loops_operational_delta ON finnor_os.work_objective_loops;
CREATE CONSTRAINT TRIGGER work_objective_loops_operational_delta
  AFTER INSERT OR UPDATE OF state,revision,step_count,action_count,query_count,
    node_attempt_count,wait_count,reserved_estimated_cost_micros,planner_failure_count,
    consecutive_no_progress,next_run_at,reason,next_step,last_observation,
    success_verification,success_verified_at,completed_at,cancelled_at ON finnor_os.work_objective_loops
  DEFERRABLE INITIALLY IMMEDIATE FOR EACH ROW EXECUTE FUNCTION finnor_os.append_operational_delta(
    'objective_loop', 'work,actions,approvals,workflows,receipts,activity,queries', 'work_id', '');

DROP TRIGGER works_operational_delta ON finnor_os.works;
CREATE CONSTRAINT TRIGGER works_operational_delta
  AFTER INSERT OR UPDATE OF status,active_context,final_outcome,failure ON finnor_os.works
  DEFERRABLE INITIALLY IMMEDIATE FOR EACH ROW EXECUTE FUNCTION finnor_os.append_operational_delta(
    'work', 'work,actions,approvals,workflows,receipts,activity,queries', 'id', '');

DROP TRIGGER jobs_compute_tenant_state ON finnor_os.jobs;
CREATE CONSTRAINT TRIGGER jobs_compute_tenant_state AFTER INSERT ON finnor_os.jobs
  DEFERRABLE INITIALLY IMMEDIATE FOR EACH ROW EXECUTE FUNCTION finnor_os.register_compute_tenant_state();

DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname='finnor_voice_wake_writer') THEN
    CREATE ROLE finnor_voice_wake_writer NOLOGIN NOINHERIT;
  END IF;
  IF EXISTS (SELECT FROM pg_roles WHERE rolname='finnor_voice_wake_writer' AND (rolcanlogin OR rolsuper OR rolbypassrls OR rolinherit))
    OR pg_has_role('finnor_app','finnor_voice_wake_writer','MEMBER') THEN
    RAISE EXCEPTION 'The voice wake writer must remain a private, restricted role';
  END IF;
  GRANT finnor_voice_wake_writer TO CURRENT_USER;
END $$;
GRANT USAGE ON SCHEMA finnor_os TO finnor_voice_wake_writer;
GRANT SELECT ON finnor_os.works, finnor_os.work_objective_loops, finnor_os.work_event_waits,
  finnor_os.work_plan_revisions, finnor_os.integration_events, finnor_os.jobs,
  finnor_os.work_wake_claims, finnor_os.work_events TO finnor_voice_wake_writer;
GRANT SELECT ON finnor_os.work_objective_steps, finnor_os.pe_closing_programmes,
  finnor_os.pe_closing_evidence_bindings, finnor_os.evidence_source_versions TO finnor_voice_wake_writer;
GRANT SELECT (tenant_id,id) ON finnor_os.users TO finnor_voice_wake_writer;
GRANT EXECUTE ON FUNCTION finnor_os.assert_employee_ref_tenant(uuid,uuid,text) TO finnor_voice_wake_writer;
CREATE POLICY voice_event_wake_job_read ON finnor_os.jobs FOR SELECT TO finnor_voice_wake_writer
  USING (tenant_id=(SELECT finnor_os.request_tenant_id()) AND type='run_objective_iteration');
GRANT UPDATE (status,updated_at) ON finnor_os.works TO finnor_voice_wake_writer;
GRANT UPDATE (state,next_run_at,reason,next_step,lease_owner,lease_until,updated_at)
  ON finnor_os.work_objective_loops TO finnor_voice_wake_writer;
GRANT INSERT ON finnor_os.work_wake_claims, finnor_os.work_events TO finnor_voice_wake_writer;
GRANT SELECT (tenant_id,key) ON finnor_os.p4_dependencies TO finnor_voice_wake_writer;
CREATE POLICY voice_event_wake_dependency_read ON finnor_os.p4_dependencies FOR SELECT TO finnor_voice_wake_writer
  USING (tenant_id=(SELECT finnor_os.request_tenant_id()));
GRANT SELECT (tenant_id,key,revision), INSERT (tenant_id,key,revision), UPDATE (revision,changed_at)
  ON finnor_os.p4_source_revisions TO finnor_voice_wake_writer;

-- The closing cut reads Work cancellation and whether the Objective is
-- fenced. The private wake writer can only change the listed operational
-- fields while those projections stay equal. Other writers retain the
-- existing statement-before-row fence, including any material state change.
CREATE OR REPLACE FUNCTION finnor_os.pe_v3_material_write_fence() RETURNS trigger
LANGUAGE plpgsql SET search_path=pg_catalog,finnor_os AS $$
DECLARE t uuid;
BEGIN
  IF current_user='finnor_voice_wake_writer' AND TG_TABLE_SCHEMA='finnor_os'
     AND TG_TABLE_NAME='p4_source_revisions' AND TG_OP IN ('INSERT','UPDATE') THEN
    IF TG_LEVEL='STATEMENT' THEN RETURN NULL; END IF;
    IF NEW.tenant_id IS DISTINCT FROM finnor_os.request_tenant_id() OR left(NEW.key,8)<>'r4:work:'
      OR (TG_OP='INSERT' AND NEW.revision<>1)
      OR (TG_OP='UPDATE' AND (NEW.tenant_id,NEW.key,NEW.revision) IS DISTINCT FROM (OLD.tenant_id,OLD.key,OLD.revision+1)) THEN
      RAISE EXCEPTION 'voice wake cannot change another source revision';
    END IF;
    RETURN NEW;
  END IF;
  IF current_user='finnor_voice_wake_writer' AND TG_OP='UPDATE'
     AND TG_TABLE_SCHEMA='finnor_os' AND TG_TABLE_NAME IN ('works','work_objective_loops') THEN
    IF TG_LEVEL='STATEMENT' THEN RETURN NULL; END IF;
    IF TG_TABLE_NAME='works' THEN
      IF (OLD.status='cancelled') IS DISTINCT FROM (NEW.status='cancelled')
        OR (to_jsonb(OLD)-ARRAY['status','updated_at']) IS DISTINCT FROM (to_jsonb(NEW)-ARRAY['status','updated_at']) THEN
        RAISE EXCEPTION 'voice wake cannot change the Work material cut';
      END IF;
    ELSE
      IF (OLD.state IN ('blocked','failed','cancelled')) IS DISTINCT FROM (NEW.state IN ('blocked','failed','cancelled'))
        OR (to_jsonb(OLD)-ARRAY['state','next_run_at','reason','next_step','lease_owner','lease_until','updated_at'])
          IS DISTINCT FROM (to_jsonb(NEW)-ARRAY['state','next_run_at','reason','next_step','lease_owner','lease_until','updated_at']) THEN
        RAISE EXCEPTION 'voice wake cannot change the Objective material cut';
      END IF;
    END IF;
    RETURN NEW;
  END IF;
  IF TG_LEVEL='STATEMENT' THEN
    t:=finnor_os.request_tenant_id();
    IF t IS NOT NULL THEN
      PERFORM pg_advisory_xact_lock(hashtextextended('v3-material-cut:'||t::text,0));
    END IF;
    RETURN NULL;
  END IF;
  t:=CASE WHEN TG_OP='DELETE' THEN OLD.tenant_id ELSE NEW.tenant_id END;
  PERFORM pg_advisory_xact_lock(hashtextextended('v3-material-cut:'||t::text,0));
  IF TG_OP='DELETE' THEN RETURN OLD; END IF;
  RETURN NEW;
END $$;

-- Bump the same Work source revision inside its wake transaction. The wake
-- function below sends dependency invalidation back through the ordinary R4
-- trigger. P4 publication takes the material fence before pinning a revision.
CREATE FUNCTION finnor_os.voice_wake_work_revision() RETURNS trigger
LANGUAGE plpgsql SET search_path=pg_catalog,finnor_os AS $$
BEGIN
  INSERT INTO finnor_os.p4_source_revisions(tenant_id,key,revision) VALUES(NEW.tenant_id,'r4:work:'||NEW.id::text,1)
    ON CONFLICT(tenant_id,key) DO UPDATE SET revision=p4_source_revisions.revision+1,changed_at=clock_timestamp();
  RETURN NULL;
END $$;
DROP TRIGGER r4_owner_revision_change ON finnor_os.works;
CREATE TRIGGER r4_owner_revision_change AFTER INSERT OR UPDATE OR DELETE ON finnor_os.works
  FOR EACH ROW WHEN (CURRENT_USER <> 'finnor_voice_wake_writer') EXECUTE FUNCTION finnor_os.r4_owner_revision_change();
CREATE TRIGGER voice_wake_work_revision AFTER UPDATE ON finnor_os.works
  FOR EACH ROW WHEN (CURRENT_USER = 'finnor_voice_wake_writer') EXECUTE FUNCTION finnor_os.voice_wake_work_revision();

CREATE FUNCTION finnor_os.publish_voice_event_wake(
  p_tenant uuid, p_wait uuid, p_event uuid, p_job uuid, p_revision integer, p_cause text
) RETURNS uuid LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,finnor_os AS $$
DECLARE wait_row finnor_os.work_event_waits%ROWTYPE;
DECLARE event_kind text;
DECLARE work_status text;
DECLARE work_revision_key text;
DECLARE wake uuid;
BEGIN
  IF p_tenant IS DISTINCT FROM finnor_os.request_tenant_id() THEN
    RAISE EXCEPTION 'voice wake tenant mismatch';
  END IF;
  PERFORM pg_advisory_xact_lock_shared(hashtextextended('v3-material-cut:'||p_tenant::text,0));
  SELECT * INTO STRICT wait_row FROM finnor_os.work_event_waits
    WHERE id=p_wait AND tenant_id=p_tenant AND expected_event_type='voice.call_completed'
      AND matched_event_id=p_event
      AND ((p_cause='event' AND status='satisfied') OR (p_cause='deadline' AND status='timed_out'));
  work_revision_key:='r4:work:'||wait_row.work_id::text;
  IF EXISTS (SELECT FROM finnor_os.p4_dependencies d WHERE d.tenant_id=p_tenant AND d.key=work_revision_key)
    OR EXISTS (SELECT FROM finnor_os.pe_closing_programmes p WHERE p.tenant_id=p_tenant
      AND p.dependency_pins @> jsonb_build_array(jsonb_build_object('key',work_revision_key))) THEN
    RETURN NULL;
  END IF;
  SELECT event_type INTO STRICT event_kind FROM finnor_os.integration_events
    WHERE id=p_event AND tenant_id=p_tenant
      AND ((p_cause='event' AND event_type='voice.call_completed') OR (p_cause='deadline' AND event_type='deadline.reached'));
  IF NOT EXISTS (
    SELECT FROM finnor_os.jobs j WHERE j.id=p_job AND j.tenant_id=p_tenant AND j.type='run_objective_iteration'
      AND j.idempotency_key='objective-wake:'||p_wait::text AND j.status='queued'
      AND j.payload @> jsonb_build_object('tenantId',p_tenant,'workId',wait_row.work_id,
        'objectiveLoopId',wait_row.objective_loop_id,'expectedRevision',p_revision,
        'wakeWaitId',p_wait,'wakeEventId',p_event,'wakeCause',p_cause)
  ) THEN RAISE EXCEPTION 'voice wake job does not match the settled wait'; END IF;
  IF (wait_row.objective_revision IS NOT NULL AND wait_row.objective_revision<>p_revision)
    OR (wait_row.plan_revision_id IS NOT NULL AND NOT EXISTS (
      SELECT FROM finnor_os.work_plan_revisions p WHERE p.id=wait_row.plan_revision_id
        AND p.tenant_id=p_tenant AND p.work_id=wait_row.work_id AND p.status='active'
    )) THEN RAISE EXCEPTION 'voice wake generation changed'; END IF;

  UPDATE finnor_os.work_objective_loops SET state='continue',next_run_at=clock_timestamp(),
    reason=CASE WHEN p_cause='event' THEN 'Matched '||event_kind||'; canonical state must be re-inspected.'
      ELSE 'The durable wait deadline was reached; canonical state must be re-inspected.' END,
    next_step='Reload current Work, authority, and bounded matched-event evidence; choose one next step.',
    lease_owner=NULL,lease_until=NULL,updated_at=clock_timestamp()
    WHERE id=wait_row.objective_loop_id AND tenant_id=p_tenant AND work_id=wait_row.work_id
      AND revision=p_revision AND state NOT IN ('blocked','completed','failed','cancelled');
  IF NOT FOUND THEN RAISE EXCEPTION 'voice wake Objective changed'; END IF;

  INSERT INTO finnor_os.work_wake_claims(tenant_id,wait_id,integration_event_id,objective_loop_id,work_id,cause,objective_revision,job_id)
    VALUES(p_tenant,p_wait,p_event,wait_row.objective_loop_id,wait_row.work_id,p_cause,p_revision,p_job)
    RETURNING id INTO wake;
  SELECT status INTO STRICT work_status FROM finnor_os.works
    WHERE id=wait_row.work_id AND tenant_id=p_tenant AND status<>'cancelled' FOR NO KEY UPDATE;
  UPDATE finnor_os.works SET status='executing',updated_at=clock_timestamp() WHERE id=wait_row.work_id AND tenant_id=p_tenant;
  INSERT INTO finnor_os.work_events(tenant_id,work_id,seq,event_type,from_status,to_status,payload)
    VALUES(p_tenant,wait_row.work_id,(SELECT coalesce(max(seq),0)+1 FROM finnor_os.work_events WHERE work_id=wait_row.work_id),
      CASE WHEN p_cause='event' THEN 'objective_event_wake_claimed' ELSE 'objective_deadline_wake_claimed' END,
      work_status,'executing',jsonb_build_object('objectiveLoopId',wait_row.objective_loop_id,
        'waitId',p_wait,'integrationEventId',p_event,'eventType',event_kind,'cause',p_cause));
  RETURN wake;
END $$;
GRANT CREATE ON SCHEMA finnor_os TO finnor_voice_wake_writer;
ALTER FUNCTION finnor_os.publish_voice_event_wake(uuid,uuid,uuid,uuid,integer,text) OWNER TO finnor_voice_wake_writer;
REVOKE CREATE ON SCHEMA finnor_os FROM finnor_voice_wake_writer;
REVOKE ALL ON FUNCTION finnor_os.publish_voice_event_wake(uuid,uuid,uuid,uuid,integer,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION finnor_os.publish_voice_event_wake(uuid,uuid,uuid,uuid,integer,text) TO finnor_app;

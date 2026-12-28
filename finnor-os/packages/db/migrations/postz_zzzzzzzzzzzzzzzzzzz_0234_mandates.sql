-- The accepted WorkInput is permanent. Only the wake cursor is mutable.
CREATE TABLE finnor_os.work_mandate_revisions (
  tenant_id uuid NOT NULL, work_id uuid NOT NULL, loop_id uuid NOT NULL,
  work_input_id uuid NOT NULL, owner_id uuid NOT NULL, revision integer NOT NULL CHECK (revision>0),
  generation integer NOT NULL, body jsonb NOT NULL CHECK (octet_length(body::text)<=262144),
  PRIMARY KEY(tenant_id,work_id,revision),
  FOREIGN KEY(tenant_id,work_id) REFERENCES finnor_os.works(tenant_id,id),
  FOREIGN KEY(tenant_id,loop_id) REFERENCES finnor_os.work_objective_loops(tenant_id,id),
  FOREIGN KEY(tenant_id,work_input_id) REFERENCES finnor_os.work_inputs(tenant_id,id),
  FOREIGN KEY(tenant_id,owner_id) REFERENCES finnor_os.users(tenant_id,id),
  CHECK ((body @> jsonb_build_object('version',1,'revision',revision,'generation',generation,
    'ownerId',owner_id,'mandate',jsonb_build_object('tenantId',tenant_id,'workId',work_id,
    'loopId',loop_id,'workInputId',work_input_id))))
);
CREATE TRIGGER immutable_mandate BEFORE UPDATE OR DELETE ON finnor_os.work_mandate_revisions
  FOR EACH ROW EXECUTE FUNCTION finnor_os.economic_record_immutable();

CREATE TABLE finnor_os.work_mandate_watches (
  tenant_id uuid NOT NULL, work_id uuid NOT NULL, revision integer NOT NULL,
  principal_id uuid NOT NULL, registration_id text, dirty boolean NOT NULL DEFAULT false,
  PRIMARY KEY (tenant_id,work_id),
  FOREIGN KEY(tenant_id,work_id,revision) REFERENCES finnor_os.work_mandate_revisions(tenant_id,work_id,revision)
);
CREATE INDEX mandate_ledger_watch ON finnor_os.work_mandate_watches(tenant_id,principal_id,registration_id);
CREATE INDEX mandate_dirty ON finnor_os.work_mandate_watches(tenant_id,work_id) WHERE dirty;

DO $$
DECLARE relation text;
BEGIN
  FOREACH relation IN ARRAY ARRAY['work_mandate_revisions','work_mandate_watches'] LOOP
    EXECUTE format('ALTER TABLE finnor_os.%I ENABLE ROW LEVEL SECURITY',relation);
    EXECUTE format('ALTER TABLE finnor_os.%I FORCE ROW LEVEL SECURITY',relation);
    EXECUTE format('CREATE POLICY tenant_scope ON finnor_os.%I USING (tenant_id=finnor_os.request_tenant_id()) WITH CHECK (tenant_id=finnor_os.request_tenant_id())', relation);
    EXECUTE format('REVOKE ALL ON finnor_os.%I FROM PUBLIC, finnor_app, finnor_worker',relation);
    EXECUTE format('GRANT SELECT, INSERT ON finnor_os.%I TO finnor_app, finnor_worker',relation);
  END LOOP;
END $$;
GRANT UPDATE(revision,principal_id,registration_id,dirty) ON finnor_os.work_mandate_watches TO finnor_app,finnor_worker;
-- Protect the accepted generation even if a caller reaches a different
-- continuation path. Consumption may only move forward. The server must
-- append the verified revision before publishing a completed controller.
CREATE FUNCTION finnor_os.guard_mandate_loop() RETURNS trigger
LANGUAGE plpgsql SET search_path=pg_catalog AS $$
BEGIN
  IF (NEW.tenant_id, NEW.work_id, NEW.id, NEW.objective, NEW.success_condition,
      NEW.deadline_at, NEW.max_estimated_cost_micros, NEW.max_steps, NEW.max_queries,
      NEW.max_actions, NEW.max_waits, NEW.max_node_attempts, NEW.max_parallel_nodes)
     IS DISTINCT FROM
     (OLD.tenant_id, OLD.work_id, OLD.id, OLD.objective, OLD.success_condition,
      OLD.deadline_at, OLD.max_estimated_cost_micros, OLD.max_steps, OLD.max_queries,
      OLD.max_actions, OLD.max_waits, OLD.max_node_attempts, OLD.max_parallel_nodes)
     OR NEW.revision < OLD.revision OR NEW.step_count < OLD.step_count
     OR NEW.query_count < OLD.query_count OR NEW.action_count < OLD.action_count
     OR NEW.wait_count < OLD.wait_count OR NEW.node_attempt_count < OLD.node_attempt_count
     OR NEW.reserved_estimated_cost_micros < OLD.reserved_estimated_cost_micros THEN
    RAISE EXCEPTION 'Accepted mandate and consumed budget cannot be reset' USING ERRCODE='23514';
  END IF;
  IF NEW.state='completed' AND NOT EXISTS (
    SELECT 1 FROM finnor_os.work_mandate_watches w
    JOIN finnor_os.work_mandate_revisions r USING(tenant_id,work_id,revision)
    WHERE w.tenant_id=NEW.tenant_id AND w.work_id=NEW.work_id AND NOT w.dirty
      AND r.loop_id=NEW.id AND r.generation=NEW.revision AND r.body->>'event'='verified'
      AND r.body#>>'{measures,gap}'='0' AND r.body#>>'{measures,netProfit,lower}' IS NOT NULL
      AND r.body->'source'=NEW.success_verification#>'{results,2,observed,source}'
      AND NEW.success_verification->>'state'='verified' AND NEW.success_verified_at IS NOT NULL
  ) THEN
    RAISE EXCEPTION 'Current independent mandate verification required' USING ERRCODE='23514';
  END IF;
  RETURN NEW;
END $$;
REVOKE EXECUTE ON FUNCTION finnor_os.guard_mandate_loop() FROM PUBLIC;
CREATE TRIGGER accepted_mandate BEFORE UPDATE ON finnor_os.work_objective_loops
  FOR EACH ROW WHEN (OLD.success_condition ? 'economic') EXECUTE FUNCTION finnor_os.guard_mandate_loop();

-- A wake conveys no authority or score. Re-read the originating owner, including
-- any intervening revisions, even when NOTIFY was lost or a timer is queued.
CREATE FUNCTION finnor_os.signal_mandate_change() RETURNS trigger
LANGUAGE plpgsql SET search_path=pg_catalog AS $$
BEGIN
  IF TG_TABLE_NAME='s7_economic_records' THEN
    UPDATE finnor_os.work_mandate_watches SET dirty=true WHERE tenant_id=NEW.tenant_id
      AND principal_id=NEW.principal_id AND registration_id=coalesce(NEW.estimand_id,NEW.record_id);
  ELSIF TG_TABLE_NAME='pe_funds' THEN
    UPDATE finnor_os.work_mandate_watches AS w SET dirty=true
      FROM finnor_os.work_mandate_revisions r
      WHERE w.tenant_id=coalesce(NEW.tenant_id,OLD.tenant_id)
        AND w.tenant_id=r.tenant_id AND w.work_id=r.work_id AND w.revision=r.revision
        AND r.body#>>'{mandate,root,entityType}'='pe_fund'
        AND r.body#>>'{mandate,root,entityId}'=coalesce(NEW.id,OLD.id)::text;
  ELSIF TG_TABLE_NAME='evidence_chunks' THEN
    UPDATE finnor_os.work_mandate_watches AS w SET dirty=true
      FROM finnor_os.work_mandate_revisions r
      WHERE w.tenant_id=NEW.tenant_id AND w.tenant_id=r.tenant_id AND w.work_id=r.work_id AND w.revision=r.revision
        AND NEW.entity_refs @> jsonb_build_array(jsonb_build_object(
          'type',r.body#>>'{mandate,root,entityType}', 'id',r.body#>>'{mandate,root,entityId}'));
  ELSIF TG_TABLE_NAME='users' THEN
    UPDATE finnor_os.work_mandate_watches SET dirty=true WHERE tenant_id=NEW.tenant_id AND principal_id=NEW.id;
  ELSIF TG_TABLE_NAME='works' THEN
    UPDATE finnor_os.work_mandate_watches SET dirty=true WHERE tenant_id=NEW.tenant_id AND work_id=NEW.id;
  ELSE
    UPDATE finnor_os.work_mandate_watches SET dirty=true WHERE tenant_id=coalesce(NEW.tenant_id,OLD.tenant_id);
  END IF;
  IF FOUND THEN PERFORM pg_notify('finnor_scheduler_deadline',''); END IF;
  RETURN NULL;
END $$;
REVOKE EXECUTE ON FUNCTION finnor_os.signal_mandate_change() FROM PUBLIC;
CREATE TRIGGER mandate_fund AFTER INSERT OR UPDATE OF version,base_currency,valid_from,valid_to OR DELETE ON finnor_os.pe_funds
  FOR EACH ROW EXECUTE FUNCTION finnor_os.signal_mandate_change();
CREATE TRIGGER mandate_memory AFTER INSERT ON finnor_os.evidence_chunks
  FOR EACH ROW WHEN (NEW.scope='tenant' AND NEW.entity_refs <> '[]'::jsonb)
  EXECUTE FUNCTION finnor_os.signal_mandate_change();
CREATE TRIGGER mandate_principal AFTER UPDATE OF status,role ON finnor_os.users
  FOR EACH ROW WHEN (NEW.status IS DISTINCT FROM OLD.status OR NEW.role IS DISTINCT FROM OLD.role)
  EXECUTE FUNCTION finnor_os.signal_mandate_change();
CREATE TRIGGER mandate_finance AFTER INSERT ON finnor_os.s7_economic_records
  FOR EACH ROW EXECUTE FUNCTION finnor_os.signal_mandate_change();
CREATE TRIGGER mandate_profile AFTER INSERT OR UPDATE OF business_facts OR DELETE ON finnor_os.tenant_operating_profiles
  FOR EACH ROW EXECUTE FUNCTION finnor_os.signal_mandate_change();
CREATE TRIGGER mandate_authority AFTER UPDATE OF revision ON finnor_os.authority_states
  FOR EACH ROW EXECUTE FUNCTION finnor_os.signal_mandate_change();
CREATE TRIGGER mandate_handoff AFTER UPDATE OF current_owner_id ON finnor_os.works
  FOR EACH ROW WHEN (NEW.current_owner_id IS DISTINCT FROM OLD.current_owner_id)
  EXECUTE FUNCTION finnor_os.signal_mandate_change();

-- Keep the existing scheduler/recovery path, including its tenant scan leases.
GRANT SELECT(tenant_id,work_id,dirty) ON finnor_os.work_mandate_watches TO finnor_scheduler_due;
CREATE POLICY scheduler_read ON finnor_os.work_mandate_watches FOR SELECT TO finnor_scheduler_due USING (true);
GRANT SELECT(work_id) ON finnor_os.work_objective_loops TO finnor_scheduler_due;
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
 WHERE w.dirty AND l.state IN ('waiting','completed');

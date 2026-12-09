-- The cross-tenant frontier works with FORCE ROW LEVEL SECURITY even when the
-- migration login is not a superuser. The two runtime logins only execute the
-- existing tenant-scoped handlers and the worker's lease-fenced enqueue.
DO $role$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname='finnor_scheduler_due') THEN
    CREATE ROLE finnor_scheduler_due NOLOGIN NOSUPERUSER NOINHERIT NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS;
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname='finnor_scheduler_due'
    AND (rolcanlogin OR rolsuper OR rolinherit OR rolcreatedb OR rolcreaterole OR rolreplication OR rolbypassrls))
    OR pg_has_role('finnor_app','finnor_scheduler_due','MEMBER')
    OR pg_has_role('finnor_worker','finnor_scheduler_due','MEMBER') THEN
    RAISE EXCEPTION 'Unsafe scheduler definer role';
  END IF;
END $role$;
GRANT finnor_scheduler_due TO CURRENT_USER;
GRANT USAGE,CREATE ON SCHEMA finnor_os TO finnor_scheduler_due;

GRANT SELECT(tenant_id,vertical_key,source_system) ON finnor_os.tenant_vertical_assignments TO finnor_scheduler_due;
GRANT SELECT(key,active) ON finnor_os.vertical_definitions TO finnor_scheduler_due;
GRANT SELECT(tenant_id,id,policy_id,policy_version,status,created_at) ON finnor_os.domain_actions TO finnor_scheduler_due;
GRANT SELECT(tenant_id,id,confirmation_timeout_hours), UPDATE(confirmation_timeout_hours)
  ON finnor_os.domain_policies TO finnor_scheduler_due;
GRANT SELECT(tenant_id,policy_id,version,confirmation_timeout_hours) ON finnor_os.domain_policy_revisions TO finnor_scheduler_due;
GRANT SELECT(tenant_id,id,state,revision,step_count,next_run_at,lease_until)
  ON finnor_os.work_objective_loops TO finnor_scheduler_due;
GRANT SELECT(tenant_id,objective_loop_id,step_number,execution_role,completed_at)
  ON finnor_os.work_objective_steps TO finnor_scheduler_due;
GRANT SELECT(tenant_id,objective_loop_id,status,deadline_at) ON finnor_os.work_event_waits TO finnor_scheduler_due;
GRANT SELECT(tenant_id,graph_version_id,next_freshness_at) ON finnor_os.epistemic_current TO finnor_scheduler_due;
GRANT SELECT(tenant_id,graph_version_id,baseline_completed_at,mode,shadow_verified_at,graph_structure_epoch,staged_structure_epoch)
  ON finnor_os.epistemic_runtime_controls TO finnor_scheduler_due;
GRANT SELECT(tenant_id,id,status) ON finnor_os.epistemic_changes TO finnor_scheduler_due;
GRANT SELECT(tenant_id,id,status,deadline_at,created_at,limits,provider_session_ref,business_effect_id,domain_action_id)
  ON finnor_os.computer_runs TO finnor_scheduler_due;
GRANT SELECT(tenant_id,status) ON finnor_os.workflow_runs,finnor_os.dead_letters TO finnor_scheduler_due;
GRANT SELECT(tenant_id,status,business_effect_id,domain_action_id,evidence) ON finnor_os.workflow_steps TO finnor_scheduler_due;
GRANT SELECT(tenant_id,finalized_at) ON finnor_os.decision_receipts TO finnor_scheduler_due;
GRANT SELECT(tenant_id,status,execution_state) ON finnor_os.external_operations TO finnor_scheduler_due;
GRANT SELECT(tenant_id,id,capability,binding,mode) ON finnor_os.tenant_integrations TO finnor_scheduler_due;
GRANT SELECT(tenant_id,status,connection_required) ON finnor_os.auth_profiles TO finnor_scheduler_due;
GRANT SELECT(tenant_id,id,integration_id,provider,source_kind,scope_key,enabled,permission_verified_at)
  ON finnor_os.integration_source_scopes TO finnor_scheduler_due;
GRANT SELECT(tenant_id,source_scope_id,id,status,renew_at,expiration_at,lease_expires_at)
  ON finnor_os.integration_subscriptions TO finnor_scheduler_due;
GRANT SELECT(lease_name,owner_id,lease_token,fence,expires_at), UPDATE(heartbeat_at)
  ON finnor_os.compute_control_leases TO finnor_scheduler_due;
-- The existing compute-classification trigger reads the complete policy rows.
GRANT SELECT ON finnor_os.compute_job_type_policies,finnor_os.compute_plane_cutover TO finnor_scheduler_due;
GRANT UPDATE(activated_at) ON finnor_os.compute_plane_cutover TO finnor_scheduler_due;

DO $frontier$
DECLARE source text;
BEGIN
  FOREACH source IN ARRAY ARRAY['tenant_vertical_assignments','domain_actions','domain_policies',
    'domain_policy_revisions','work_objective_loops','work_objective_steps','work_event_waits','epistemic_current',
    'epistemic_runtime_controls','epistemic_changes','computer_runs','workflow_runs','workflow_steps','decision_receipts',
    'dead_letters','external_operations','tenant_integrations','auth_profiles','integration_source_scopes',
    'integration_subscriptions'] LOOP
    EXECUTE format('CREATE POLICY scheduler_frontier_read ON finnor_os.%I FOR SELECT TO finnor_scheduler_due USING (true)',source);
  END LOOP;
END $frontier$;
-- The frontier reads action identity and timing to decide when to enqueue.
-- Its column grants exclude action contents. Delivery retains the principal
-- policy under finnor_worker.
GRANT EXECUTE ON FUNCTION finnor_os.y4_s6_effect_visible(uuid,uuid) TO finnor_scheduler_due;
ALTER POLICY y4_s6_action_privacy ON finnor_os.domain_actions
  USING (current_user='finnor_scheduler_due' OR finnor_os.y4_s6_effect_visible(tenant_id,business_effect_id));
CREATE POLICY scheduler_policy_lock ON finnor_os.domain_policies FOR UPDATE TO finnor_scheduler_due USING (true) WITH CHECK (false);
GRANT SELECT(tenant_id,type,status,idempotency_key,lease_expires_at,payload),
  INSERT(tenant_id,type,payload,idempotency_key,lane,priority,protocol_version)
  ON finnor_os.jobs TO finnor_scheduler_due;
CREATE POLICY scheduler_delivery_read ON finnor_os.jobs FOR SELECT TO finnor_scheduler_due
  USING (idempotency_key LIKE 'scan:%' OR type IN ('run_computer_task','run_objective_iteration','process_epistemic_change_v2'));
CREATE POLICY scheduler_scan_enqueue ON finnor_os.jobs FOR INSERT TO finnor_scheduler_due WITH CHECK (
  tenant_id IS NOT NULL AND lane='batch' AND payload->>'tenantId'=tenant_id::text
  AND idempotency_key LIKE 'scan:'||type||':'||tenant_id::text||':%'
  AND type IN ('scan_approval_expiry','recover_objectives','scan_epistemic_freshness_v2','recover_computer_tasks',
    'recover_epistemic_changes_v2','refresh_epistemic_graph_v2','scan_dlq_triage','scan_watchdog','scan_integration_health',
    'scan_connection_health','sync_sources','maintain_integration_subscriptions','scan_reliability_alerts','learning_digest',
    'purge_retention','daily_scorecard','project_read_models'));

-- Approval deadlines are maintained in the action's transaction, including
-- writes from runtimes that predate the scheduler. Later decisions still
-- acquire the action row and resolve its current timeout.
CREATE TABLE finnor_os.scheduler_approval_due (
  tenant_id uuid NOT NULL,
  action_id uuid PRIMARY KEY,
  due_at timestamptz NOT NULL,
  FOREIGN KEY (tenant_id, action_id) REFERENCES finnor_os.domain_actions(tenant_id, id) ON DELETE CASCADE
);
CREATE INDEX scheduler_approval_due_at_idx ON finnor_os.scheduler_approval_due(due_at, tenant_id, action_id);
CREATE INDEX scheduler_approval_tenant_due_idx ON finnor_os.scheduler_approval_due(tenant_id, due_at, action_id);
CREATE INDEX scheduler_pending_action_policy_idx ON finnor_os.domain_actions(policy_id, policy_version, id)
  WHERE status='pending';
CREATE INDEX scheduler_wait_deadline_idx ON finnor_os.work_event_waits(deadline_at, tenant_id)
  WHERE status='waiting' AND deadline_at IS NOT NULL;
CREATE INDEX scheduler_objective_next_idx ON finnor_os.work_objective_loops(next_run_at, tenant_id)
  WHERE state='waiting';
CREATE INDEX scheduler_objective_open_idx ON finnor_os.work_objective_loops(state, tenant_id)
  WHERE state IN ('continue','waiting','awaiting_approval');
CREATE INDEX scheduler_objective_lease_idx ON finnor_os.work_objective_loops(lease_until,tenant_id)
  WHERE state='continue' AND lease_until IS NOT NULL;
CREATE INDEX scheduler_freshness_due_idx ON finnor_os.epistemic_current(next_freshness_at, tenant_id, graph_version_id)
  WHERE next_freshness_at IS NOT NULL;
CREATE INDEX scheduler_computer_active_idx ON finnor_os.computer_runs(tenant_id,id)
  WHERE status NOT IN ('succeeded','blocked','failed','timed_out','cancelled');
CREATE INDEX scheduler_computer_orphans_idx ON finnor_os.computer_runs(tenant_id,id)
  WHERE provider_session_ref IS NOT NULL AND status IN ('succeeded','blocked','failed','timed_out','cancelled');
CREATE INDEX scheduler_delivery_computer_idx ON finnor_os.jobs((payload->>'runId'))
  WHERE type='run_computer_task' AND status IN ('queued','running');
CREATE INDEX scheduler_delivery_epistemic_idx ON finnor_os.jobs(tenant_id,(payload->>'changeId'))
  WHERE type='process_epistemic_change_v2' AND status IN ('queued','running');
CREATE INDEX scheduler_delivery_objective_idx ON finnor_os.jobs((payload->>'objectiveLoopId'),(payload->>'expectedRevision'))
  WHERE type='run_objective_iteration' AND status IN ('queued','running');
CREATE INDEX scheduler_active_scan_idx ON finnor_os.jobs(tenant_id,type)
  WHERE status IN ('queued','running') AND idempotency_key LIKE 'scan:%';

ALTER TABLE finnor_os.scheduler_approval_due ENABLE ROW LEVEL SECURITY;
ALTER TABLE finnor_os.scheduler_approval_due FORCE ROW LEVEL SECURITY;
REVOKE ALL ON finnor_os.scheduler_approval_due FROM PUBLIC, finnor_app, finnor_worker;
GRANT SELECT ON finnor_os.scheduler_approval_due TO finnor_worker;
GRANT SELECT,INSERT,UPDATE,DELETE ON finnor_os.scheduler_approval_due TO finnor_scheduler_due;
CREATE POLICY scheduler_approval_due_maintain ON finnor_os.scheduler_approval_due TO finnor_scheduler_due
  USING (true) WITH CHECK (true);
CREATE POLICY scheduler_approval_due_read ON finnor_os.scheduler_approval_due FOR SELECT TO finnor_worker
  USING (tenant_id=finnor_os.request_tenant_id());

CREATE FUNCTION finnor_os.approval_expiry_at(p_created timestamptz, p_revision integer, p_legacy integer)
RETURNS timestamptz LANGUAGE sql STABLE SET search_path=pg_catalog AS $$
  SELECT p_created + coalesce(p_revision,p_legacy,24)*interval '1 hour'
$$;

CREATE VIEW finnor_os.scheduler_approval_deadlines AS
SELECT a.tenant_id, a.id AS action_id, a.policy_id, a.policy_version,
       finnor_os.approval_expiry_at(a.created_at,r.confirmation_timeout_hours,p.confirmation_timeout_hours) AS due_at
  FROM finnor_os.domain_actions a
  LEFT JOIN finnor_os.domain_policy_revisions r
    ON (r.tenant_id,r.policy_id,r.version)=(a.tenant_id,a.policy_id,a.policy_version)
  LEFT JOIN finnor_os.domain_policies p ON (p.tenant_id,p.id)=(a.tenant_id,a.policy_id)
 WHERE a.status='pending';
REVOKE ALL ON finnor_os.scheduler_approval_deadlines FROM PUBLIC, finnor_app, finnor_worker;

CREATE FUNCTION finnor_os.sync_scheduler_approval_action()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,finnor_os AS $$
BEGIN
  IF TG_OP='UPDATE' THEN
    IF (OLD.tenant_id, OLD.status, OLD.created_at, OLD.policy_id, OLD.policy_version)
       IS NOT DISTINCT FROM (NEW.tenant_id, NEW.status, NEW.created_at, NEW.policy_id, NEW.policy_version) THEN
      RETURN NULL;
    END IF;
  END IF;
  IF NEW.status='pending' THEN
    INSERT INTO finnor_os.scheduler_approval_due AS due(tenant_id,action_id,due_at)
    SELECT tenant_id,action_id,due_at FROM finnor_os.scheduler_approval_deadlines WHERE action_id=NEW.id
    ON CONFLICT(action_id) DO UPDATE SET tenant_id=excluded.tenant_id,due_at=excluded.due_at
    WHERE (due.tenant_id,due.due_at) IS DISTINCT FROM (excluded.tenant_id,excluded.due_at);
  ELSIF TG_OP='UPDATE' THEN
    IF OLD.status='pending' THEN
      DELETE FROM finnor_os.scheduler_approval_due WHERE action_id=NEW.id;
    END IF;
  END IF;
  RETURN NULL;
END;
$$;
REVOKE ALL ON FUNCTION finnor_os.sync_scheduler_approval_action() FROM PUBLIC, finnor_app, finnor_worker;
CREATE TRIGGER scheduler_approval_action AFTER INSERT OR UPDATE OF status,created_at,policy_id,policy_version,tenant_id
  ON finnor_os.domain_actions FOR EACH ROW EXECUTE FUNCTION finnor_os.sync_scheduler_approval_action();

CREATE FUNCTION finnor_os.sync_scheduler_approval_policy()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,finnor_os AS $$
DECLARE
  changed_policy uuid;
  changed_version integer;
BEGIN
  IF TG_TABLE_NAME='domain_policies' THEN
    changed_policy := NEW.id;
  ELSE
    changed_policy := NEW.policy_id;
    changed_version := NEW.version;
    -- Serialize a newly available revision with a decision that has locked
    -- the parent policy to use the supported legacy timeout.
    PERFORM id FROM finnor_os.domain_policies WHERE id=changed_policy FOR NO KEY UPDATE;
  END IF;
  INSERT INTO finnor_os.scheduler_approval_due AS due(tenant_id,action_id,due_at)
  SELECT d.tenant_id,d.action_id,d.due_at FROM finnor_os.scheduler_approval_deadlines d
   WHERE d.policy_id=changed_policy AND d.tenant_id=NEW.tenant_id
     AND (changed_version IS NOT NULL AND d.policy_version=changed_version
       OR changed_version IS NULL AND NOT EXISTS (
         SELECT 1 FROM finnor_os.domain_policy_revisions r
          WHERE (r.tenant_id,r.policy_id,r.version)=(d.tenant_id,d.policy_id,d.policy_version)
            AND r.confirmation_timeout_hours IS NOT NULL))
   ORDER BY d.action_id
  ON CONFLICT(action_id) DO UPDATE SET due_at=excluded.due_at
  WHERE due.due_at IS DISTINCT FROM excluded.due_at;
  RETURN NULL;
END;
$$;
REVOKE ALL ON FUNCTION finnor_os.sync_scheduler_approval_policy() FROM PUBLIC, finnor_app, finnor_worker;
CREATE TRIGGER scheduler_approval_policy AFTER UPDATE OF confirmation_timeout_hours ON finnor_os.domain_policies
  FOR EACH ROW WHEN (OLD.confirmation_timeout_hours IS DISTINCT FROM NEW.confirmation_timeout_hours)
  EXECUTE FUNCTION finnor_os.sync_scheduler_approval_policy();
CREATE TRIGGER scheduler_approval_revision AFTER INSERT ON finnor_os.domain_policy_revisions
  FOR EACH ROW EXECUTE FUNCTION finnor_os.sync_scheduler_approval_policy();

-- This eligibility test mirrors the controller step identity used by
-- scheduleIterationTx. An old revision or a finished delivery does not cover
-- a runnable objective's next step.
CREATE VIEW finnor_os.scheduler_objectives_needing_delivery AS
SELECT loop.tenant_id,loop.state,loop.next_run_at,loop.lease_until
  FROM finnor_os.work_objective_loops loop
 WHERE loop.state IN ('continue','waiting','awaiting_approval')
   AND (loop.state='continue' OR NOT EXISTS (
     SELECT 1 FROM finnor_os.work_event_waits w WHERE w.tenant_id=loop.tenant_id
       AND w.objective_loop_id=loop.id AND w.status='waiting'))
   AND NOT EXISTS (
     SELECT 1 FROM finnor_os.jobs j WHERE j.type='run_objective_iteration'
       AND j.status IN ('queued','running') AND j.payload->>'objectiveLoopId'=loop.id::text
       AND j.payload->>'expectedRevision'=loop.revision::text
       AND j.payload->>'expectedStepNumber'=coalesce((
         SELECT max(s.step_number) FROM finnor_os.work_objective_steps s
          WHERE s.tenant_id=loop.tenant_id AND s.objective_loop_id=loop.id
            AND s.completed_at IS NULL AND (s.execution_role IS NULL OR s.execution_role='controller')
       ),loop.step_count+1)::text);
REVOKE ALL ON finnor_os.scheduler_objectives_needing_delivery FROM PUBLIC, finnor_app, finnor_worker;

-- Discovery and scheduling share the same due predicate. The underlying
-- renewal, expiry, and lease values belong to the subscription owner.
CREATE VIEW finnor_os.microsoft_subscription_deadlines WITH (security_invoker=true) AS
SELECT scope.tenant_id,scope.id,scope.integration_id,scope.scope_key,
       greatest(coalesce(subscription.lease_expires_at,'-infinity'),
         CASE WHEN NOT scope.enabled OR subscription.id IS NULL OR subscription.expiration_at IS NULL
           OR subscription.status IN ('provisioning','degraded','reauthorization_required')
              THEN '-infinity'::timestamptz
              ELSE least(subscription.expiration_at,subscription.renew_at) END) AS due_at
  FROM finnor_os.integration_source_scopes scope
  JOIN finnor_os.tenant_integrations integration
    ON (integration.tenant_id,integration.id)=(scope.tenant_id,scope.integration_id)
  LEFT JOIN LATERAL (
    SELECT s.id,s.status,s.expiration_at,s.renew_at,s.lease_expires_at
      FROM finnor_os.integration_subscriptions s
     WHERE s.tenant_id=scope.tenant_id AND s.source_scope_id=scope.id
       AND s.status IN ('provisioning','active','renewing','degraded','reauthorization_required','deleting')
     LIMIT 1
  ) subscription ON true
 WHERE scope.provider='microsoft_graph' AND integration.binding='microsoft_graph' AND integration.mode='real'
   AND scope.source_kind IN ('outlook_mail_folder','outlook_calendar_view','teams_channel','teams_chat',
     'teams_user_chat_feed','sharepoint_drive','sharepoint_list')
   AND ((scope.enabled AND scope.permission_verified_at IS NOT NULL) OR (NOT scope.enabled AND subscription.id IS NOT NULL));
REVOKE ALL ON finnor_os.microsoft_subscription_deadlines FROM PUBLIC, finnor_app, finnor_worker;
GRANT SELECT ON finnor_os.microsoft_subscription_deadlines TO finnor_worker,finnor_scheduler_due;

-- The only cross-tenant operation in this scheduler. The calling worker must
-- present the existing control lease. The view, source rows and arbitrary
-- job payloads are never exposed across tenants.
CREATE FUNCTION finnor_os.enqueue_scheduler_due(
  p_owner text, p_token uuid, p_fence bigint, p_clock timestamptz,
  p_types text[], p_due_only boolean, p_batch integer, p_repair boolean, p_source_bindings text[]
) RETURNS integer LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,finnor_os AS $$
DECLARE
  enqueued integer;
  due_before timestamptz := clock_timestamp();
BEGIN
  IF p_due_only THEN
    IF NOT EXISTS (
      SELECT 1 FROM finnor_os.compute_control_leases l
       WHERE l.lease_name='proactive-scheduler' AND l.owner_id=p_owner AND l.lease_token=p_token
         AND l.fence=p_fence AND l.expires_at>clock_timestamp()
    ) THEN RETURN -1; END IF;
    -- The common idle poll is read-only. The enqueue still takes the real
    -- lease lock and rechecks eligibility if a frontier is ready.
    IF NOT (
      ('scan_approval_expiry'=ANY(p_types) AND EXISTS (
        SELECT 1 FROM finnor_os.scheduler_approval_due WHERE due_at<=due_before))
      OR ('recover_objectives'=ANY(p_types) AND (
        EXISTS (SELECT 1 FROM finnor_os.work_event_waits
                 WHERE status='waiting' AND deadline_at<=due_before-interval '2 seconds')
        OR EXISTS (SELECT 1 FROM finnor_os.scheduler_objectives_needing_delivery
                    WHERE (state='waiting' AND next_run_at<=due_before)
                       OR (state='continue' AND lease_until<=due_before))))
      OR ('scan_epistemic_freshness_v2'=ANY(p_types) AND EXISTS (
        SELECT 1 FROM finnor_os.epistemic_current c JOIN finnor_os.epistemic_runtime_controls ctl
          ON (ctl.tenant_id,ctl.graph_version_id)=(c.tenant_id,c.graph_version_id)
         WHERE c.next_freshness_at<=due_before AND ctl.baseline_completed_at IS NOT NULL))
    ) THEN RETURN 0; END IF;
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM finnor_os.compute_control_leases l
    WHERE l.lease_name='proactive-scheduler' AND l.owner_id=p_owner AND l.lease_token=p_token
      AND l.fence=p_fence AND l.expires_at>clock_timestamp() FOR UPDATE
  ) THEN RETURN -1; END IF;
  IF NOT EXISTS (SELECT 1 FROM finnor_os.compute_plane_cutover WHERE singleton AND state='authoritative' FOR SHARE)
  THEN RETURN -1; END IF;

  IF p_repair AND 'scan_approval_expiry'=ANY(p_types) THEN
    -- A bounded backfill and repair pass also handles any update missed during
    -- a mixed-version rollout. A stale record can never authorize an expiry.
    INSERT INTO finnor_os.scheduler_approval_due AS target(tenant_id,action_id,due_at)
    SELECT source.tenant_id,source.action_id,source.due_at
      FROM finnor_os.scheduler_approval_deadlines source
      LEFT JOIN finnor_os.scheduler_approval_due saved USING(action_id)
     WHERE saved.due_at IS DISTINCT FROM source.due_at
     ORDER BY source.due_at,source.action_id LIMIT 512
    ON CONFLICT(action_id) DO UPDATE SET due_at=excluded.due_at
    WHERE target.due_at IS DISTINCT FROM excluded.due_at;
    DELETE FROM finnor_os.scheduler_approval_due stale
     USING (SELECT d.action_id FROM finnor_os.scheduler_approval_due d
             JOIN finnor_os.domain_actions a ON a.id=d.action_id
             WHERE a.status<>'pending' ORDER BY d.action_id LIMIT 512) closed
     WHERE stale.action_id=closed.action_id;
  END IF;

  WITH tenants_in_scope AS NOT MATERIALIZED (
    SELECT a.tenant_id FROM finnor_os.tenant_vertical_assignments a
      JOIN finnor_os.vertical_definitions v ON v.key=a.vertical_key
     WHERE v.active AND (a.vertical_key='private_equity'
       OR (a.vertical_key='none' AND a.source_system LIKE 'certification:%'))
  ), due_targets AS (
    SELECT tenant_id,'scan_approval_expiry' AS scan_type,false AS repair
      FROM finnor_os.scheduler_approval_due
     WHERE 'scan_approval_expiry'=ANY(p_types) AND due_at<=due_before
    UNION ALL
    -- Serve overdue records during backfill without waiting for the index to
    -- catch up. This path runs at the regular sweep cadence.
    SELECT source.tenant_id,'scan_approval_expiry',true
      FROM finnor_os.scheduler_approval_deadlines source
      LEFT JOIN finnor_os.scheduler_approval_due saved USING(action_id)
     WHERE NOT p_due_only AND 'scan_approval_expiry'=ANY(p_types)
       AND source.due_at<=due_before AND (saved.due_at IS NULL OR saved.due_at>due_before)
    UNION ALL
    SELECT tenant_id,'recover_objectives',false FROM finnor_os.work_event_waits
     WHERE 'recover_objectives'=ANY(p_types) AND status='waiting'
       AND deadline_at<=due_before-interval '2 seconds'
    UNION ALL
    SELECT loop.tenant_id,'recover_objectives',false FROM finnor_os.scheduler_objectives_needing_delivery loop
     WHERE 'recover_objectives'=ANY(p_types)
       AND ((loop.state='waiting' AND loop.next_run_at<=due_before)
         OR (loop.state='continue' AND loop.lease_until<=due_before)
         OR (NOT p_due_only AND (loop.state IN ('continue','awaiting_approval')
           OR (loop.state='waiting' AND loop.next_run_at IS NULL))))
    UNION ALL
    SELECT c.tenant_id,'scan_epistemic_freshness_v2',false FROM finnor_os.epistemic_current c
      JOIN finnor_os.epistemic_runtime_controls ctl
        ON (ctl.tenant_id,ctl.graph_version_id)=(c.tenant_id,c.graph_version_id)
     WHERE 'scan_epistemic_freshness_v2'=ANY(p_types) AND c.next_freshness_at<=due_before
       AND ctl.baseline_completed_at IS NOT NULL
    UNION ALL
    SELECT c.tenant_id,'recover_computer_tasks',false FROM finnor_os.computer_runs c
     WHERE NOT p_due_only AND 'recover_computer_tasks'=ANY(p_types)
       AND c.status NOT IN ('succeeded','blocked','failed','timed_out','cancelled')
       AND (coalesce(c.deadline_at,c.created_at+
             coalesce((c.limits->>'timeoutMs')::integer,300000)*interval '1 millisecond')<=due_before
         OR NOT EXISTS (SELECT 1 FROM finnor_os.jobs j
             WHERE j.type='run_computer_task' AND j.status IN ('queued','running') AND j.payload->>'runId'=c.id::text))
    UNION ALL
    SELECT c.tenant_id,'recover_computer_tasks',false FROM finnor_os.computer_runs c
     WHERE NOT p_due_only AND 'recover_computer_tasks'=ANY(p_types)
       AND c.provider_session_ref IS NOT NULL AND c.status IN ('succeeded','blocked','failed','timed_out','cancelled')
    UNION ALL
    SELECT s.tenant_id,'recover_computer_tasks',false FROM finnor_os.workflow_steps s
      JOIN finnor_os.computer_runs c
        ON (s.tenant_id,s.business_effect_id,s.domain_action_id)=(c.tenant_id,c.business_effect_id,c.domain_action_id)
     WHERE NOT p_due_only AND 'recover_computer_tasks'=ANY(p_types)
       AND s.status='waiting_observation' AND s.evidence->'delegatedRuntime'->>'kind'='computer'
       AND s.evidence->'delegatedRuntime'->>'id'=c.id::text
       AND c.status IN ('succeeded','blocked','failed','timed_out','cancelled')
    UNION ALL
    SELECT c.tenant_id,'recover_epistemic_changes_v2',false FROM finnor_os.epistemic_changes c
     WHERE NOT p_due_only AND 'recover_epistemic_changes_v2'=ANY(p_types) AND c.status<>'processed'
       AND NOT EXISTS (SELECT 1 FROM finnor_os.jobs j WHERE j.tenant_id=c.tenant_id
         AND j.type='process_epistemic_change_v2' AND j.payload->>'changeId'=c.id::text AND j.status IN ('queued','running'))
    UNION ALL
    SELECT tenant_id,'refresh_epistemic_graph_v2',false FROM finnor_os.epistemic_runtime_controls
     WHERE NOT p_due_only AND 'refresh_epistemic_graph_v2'=ANY(p_types)
       AND (graph_structure_epoch IS DISTINCT FROM staged_structure_epoch OR (mode='refreshing' AND shadow_verified_at IS NULL))
    UNION ALL
    SELECT tenant_id,'scan_dlq_triage',false FROM finnor_os.dead_letters
     WHERE NOT p_due_only AND 'scan_dlq_triage'=ANY(p_types) AND status='open'
    UNION ALL
    SELECT t.tenant_id,'scan_watchdog',false FROM tenants_in_scope t
     WHERE NOT p_due_only AND 'scan_watchdog'=ANY(p_types) AND (
       EXISTS (SELECT 1 FROM finnor_os.workflow_runs WHERE tenant_id=t.tenant_id AND status='running')
       OR EXISTS (SELECT 1 FROM finnor_os.workflow_steps WHERE tenant_id=t.tenant_id AND status='pending')
       OR EXISTS (SELECT 1 FROM finnor_os.decision_receipts WHERE tenant_id=t.tenant_id AND finalized_at IS NULL)
       OR EXISTS (SELECT 1 FROM finnor_os.external_operations WHERE tenant_id=t.tenant_id AND status='running'
                   AND execution_state IN ('claimed','provider_in_flight','provider_acknowledged'))
       OR EXISTS (SELECT 1 FROM finnor_os.domain_actions WHERE tenant_id=t.tenant_id AND status='pending')
     )
    UNION ALL
    SELECT tenant_id,'scan_integration_health',false FROM finnor_os.tenant_integrations
     WHERE NOT p_due_only AND 'scan_integration_health'=ANY(p_types)
       AND capability='communications' AND binding IN ('vapi','resend','native')
    UNION ALL
    SELECT tenant_id,'scan_connection_health',false FROM finnor_os.auth_profiles
     WHERE NOT p_due_only AND 'scan_connection_health'=ANY(p_types) AND status='active' AND connection_required
    UNION ALL
    SELECT tenant_id,'sync_sources',false FROM finnor_os.tenant_integrations
     WHERE NOT p_due_only AND 'sync_sources'=ANY(p_types) AND binding=ANY(p_source_bindings)
    UNION ALL
    SELECT tenant_id,'maintain_integration_subscriptions',false FROM finnor_os.microsoft_subscription_deadlines
     WHERE NOT p_due_only AND 'maintain_integration_subscriptions'=ANY(p_types) AND due_at<=due_before
    UNION ALL
    SELECT t.tenant_id,checks.scan_type,false FROM tenants_in_scope t
     CROSS JOIN (VALUES ('scan_reliability_alerts'),('learning_digest'),('purge_retention'),
                        ('daily_scorecard'),('project_read_models')) checks(scan_type)
     WHERE NOT p_due_only AND checks.scan_type=ANY(p_types)
  ), targets AS (
    SELECT d.tenant_id,d.scan_type,bool_or(d.repair) AS repair,
           CASE WHEN d.scan_type IN ('learning_digest','purge_retention','daily_scorecard')
                  THEN to_char(p_clock AT TIME ZONE 'UTC','YYYY-MM-DD')
                WHEN d.scan_type IN ('scan_reliability_alerts','scan_dlq_triage','project_read_models')
                  THEN to_char(p_clock AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24')
                ELSE to_char(p_clock AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI') END AS bucket
      FROM due_targets d JOIN tenants_in_scope t USING(tenant_id) GROUP BY d.tenant_id,d.scan_type
  ), dispatch AS (
    SELECT t.*, 'scan:'||scan_type||':'||tenant_id::text||':'||bucket AS job_key FROM targets t
     WHERE NOT EXISTS (SELECT 1 FROM finnor_os.jobs j
       WHERE j.idempotency_key='scan:'||t.scan_type||':'||t.tenant_id::text||':'||t.bucket)
       AND (t.scan_type NOT IN ('scan_approval_expiry','recover_objectives','scan_epistemic_freshness_v2')
         OR NOT EXISTS (SELECT 1 FROM finnor_os.jobs pending
           WHERE pending.tenant_id=t.tenant_id AND pending.type=t.scan_type
             AND pending.idempotency_key LIKE 'scan:%' AND pending.status IN ('queued','running')
             AND (pending.status='queued' OR pending.lease_expires_at>due_before)
             AND (NOT t.repair OR coalesce(pending.payload->>'deadlineIndex','false')='false')))
     ORDER BY scan_type,tenant_id LIMIT least(greatest(p_batch,1),1024)
  )
  INSERT INTO finnor_os.jobs(tenant_id,type,payload,idempotency_key,lane,priority,protocol_version)
  SELECT tenant_id,scan_type,jsonb_build_object('tenantId',tenant_id)
      || CASE WHEN scan_type='scan_approval_expiry' AND NOT repair
         THEN '{"deadlineIndex":true}'::jsonb ELSE '{}'::jsonb END,
      job_key,'batch',0,CASE WHEN scan_type IN ('scan_epistemic_freshness_v2','recover_epistemic_changes_v2',
        'refresh_epistemic_graph_v2') THEN 2 ELSE 1 END
    FROM dispatch
  ON CONFLICT(idempotency_key) DO NOTHING;
  GET DIAGNOSTICS enqueued=ROW_COUNT;
  RETURN enqueued;
END;
$$;
REVOKE ALL ON FUNCTION finnor_os.enqueue_scheduler_due(text,uuid,bigint,timestamptz,text[],boolean,integer,boolean,text[])
  FROM PUBLIC, finnor_app, finnor_worker;
GRANT EXECUTE ON FUNCTION finnor_os.enqueue_scheduler_due(text,uuid,bigint,timestamptz,text[],boolean,integer,boolean,text[])
  TO finnor_worker;

ALTER VIEW finnor_os.scheduler_approval_deadlines OWNER TO finnor_scheduler_due;
ALTER VIEW finnor_os.scheduler_objectives_needing_delivery OWNER TO finnor_scheduler_due;
ALTER FUNCTION finnor_os.sync_scheduler_approval_action() OWNER TO finnor_scheduler_due;
ALTER FUNCTION finnor_os.sync_scheduler_approval_policy() OWNER TO finnor_scheduler_due;
ALTER FUNCTION finnor_os.enqueue_scheduler_due(text,uuid,bigint,timestamptz,text[],boolean,integer,boolean,text[])
  OWNER TO finnor_scheduler_due;
REVOKE CREATE ON SCHEMA finnor_os FROM finnor_scheduler_due;

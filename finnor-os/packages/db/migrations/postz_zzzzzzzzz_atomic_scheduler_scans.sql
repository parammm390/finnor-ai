-- In a background worker, finish bounded database-only scans in the same
-- transaction that admits their original queue keys. Every completed job
-- has a real claim and delivery row. Unproven cases stay on the normal queue.
ALTER TABLE finnor_os.job_delivery_attempts
  ADD COLUMN executor text NOT NULL DEFAULT 'queue' CHECK (executor IN ('queue','scheduler_database')),
  ADD COLUMN scheduler_fence bigint CHECK (scheduler_fence>0),
  ADD CONSTRAINT scheduled_delivery_fence_shape CHECK ((executor='scheduler_database')=(scheduler_fence IS NOT NULL));

-- PostgreSQL's transaction identity is a system column. The existing RLS
-- delivery policy limits which rows this non-login role can examine.
GRANT SELECT, UPDATE(status,attempts,claim_fence,completed_at,retry_safety)
  ON finnor_os.jobs TO finnor_scheduler_due;
CREATE POLICY scheduler_fast_job_record ON finnor_os.jobs FOR UPDATE TO finnor_scheduler_due USING (
  workload_class='BACKGROUND' AND idempotency_key LIKE 'scan:%'
  AND type IN ('scan_reliability_alerts','project_read_models','scan_integration_health','daily_scorecard','learning_digest')
) WITH CHECK (
  workload_class='BACKGROUND' AND idempotency_key LIKE 'scan:%'
  AND type IN ('scan_reliability_alerts','project_read_models','scan_integration_health','daily_scorecard','learning_digest')
);
GRANT SELECT(job_id), INSERT(job_id,tenant_id,claim_token,claim_fence,worker_id,protocol_version,retry_safety,outcome,started_at,
  heartbeat_at,finished_at,executor,scheduler_fence) ON finnor_os.job_delivery_attempts TO finnor_scheduler_due;
CREATE POLICY scheduler_fast_delivery_read ON finnor_os.job_delivery_attempts FOR SELECT TO finnor_scheduler_due
  USING (executor='scheduler_database');
CREATE POLICY scheduler_fast_delivery_record ON finnor_os.job_delivery_attempts FOR INSERT TO finnor_scheduler_due
  WITH CHECK (executor='scheduler_database' AND outcome='completed' AND EXISTS (
    SELECT 1 FROM finnor_os.jobs j WHERE j.id=job_id AND j.tenant_id=job_delivery_attempts.tenant_id
    AND j.xmin=pg_current_xact_id()::xid AND j.status='queued' AND j.attempts=0
    AND j.claim_fence+1=job_delivery_attempts.claim_fence
    AND j.workload_class='BACKGROUND' AND j.idempotency_key LIKE 'scan:%'
    AND j.type IN ('scan_reliability_alerts','project_read_models','scan_integration_health','daily_scorecard','learning_digest'))
    AND EXISTS (SELECT 1 FROM finnor_os.compute_control_leases l WHERE l.lease_name='proactive-scheduler'
      AND l.owner_id=job_delivery_attempts.worker_id AND l.fence=job_delivery_attempts.scheduler_fence
      AND l.expires_at>clock_timestamp()));

GRANT SELECT(workload_class,tenant_id,tenant_key,claim_count,last_claimed_at,updated_at),
  UPDATE(last_claimed_at,claim_count,updated_at) ON finnor_os.compute_tenant_claim_state TO finnor_scheduler_due;
CREATE POLICY scheduler_background_claim_budget ON finnor_os.compute_tenant_claim_state
  TO finnor_scheduler_due USING (workload_class='BACKGROUND') WITH CHECK (workload_class='BACKGROUND');

GRANT SELECT(tenant_id,created_at) ON finnor_os.workflow_runs,finnor_os.decision_receipts TO finnor_scheduler_due;
GRANT SELECT(tenant_id) ON finnor_os.computer_steps TO finnor_scheduler_due;
GRANT SELECT(tenant_id,id,domain_action_id,step,output,timestamp) ON finnor_os.action_log TO finnor_scheduler_due;
GRANT SELECT(action_type,payload,business_effect_id,prediction_diff) ON finnor_os.domain_actions TO finnor_scheduler_due;
GRANT SELECT(tenant_id,status) ON finnor_os.reconciliation_cases TO finnor_scheduler_due;
GRANT SELECT(tenant_id,occurred_at,verified) ON finnor_os.learning_observations TO finnor_scheduler_due;
GRANT SELECT(tenant_id,created_at) ON finnor_os.llm_calls TO finnor_scheduler_due;
GRANT SELECT(provider,state,consecutive_failures), INSERT(provider) ON finnor_os.provider_circuit_state TO finnor_scheduler_due;
GRANT SELECT(tenant_id,view,data,updated_at), INSERT(tenant_id,view,data,updated_at), UPDATE(data,updated_at)
  ON finnor_os.read_model_projections TO finnor_scheduler_due;
GRANT SELECT(tenant_id,log_date,workflow_success_rate,human_intervention_rate),
  INSERT(tenant_id,log_date,workflow_success_rate,step_latency_p95_ms,retry_rate,human_intervention_rate,
    reconciliation_backlog,dlq_depth,receipt_completeness,llm_spend_usd,llm_calls),
  UPDATE(workflow_success_rate,step_latency_p95_ms,retry_rate,human_intervention_rate,
    reconciliation_backlog,dlq_depth,receipt_completeness,llm_spend_usd,llm_calls)
  ON finnor_os.readiness_log TO finnor_scheduler_due;
GRANT SELECT(freshness_state, freshness_policy,last_successful_sync_at,outcome_packs,sync_status,reconciliation_status),
  UPDATE(health,unresolved_conflicts,last_error,last_check_at,updated_at)
  ON finnor_os.tenant_integrations TO finnor_scheduler_due;
DO $$ DECLARE source text; BEGIN
  FOREACH source IN ARRAY ARRAY['action_log','computer_steps','reconciliation_cases','learning_observations','llm_calls'] LOOP
    EXECUTE format('CREATE POLICY scheduler_needs_source_presence ON finnor_os.%I FOR SELECT TO finnor_scheduler_due USING (true)',source);
  END LOOP;
END $$;
CREATE POLICY scheduler_projection_write ON finnor_os.read_model_projections TO finnor_scheduler_due
  USING (view IN ('reliability','activity-snapshot')) WITH CHECK (view IN ('reliability','activity-snapshot'));
CREATE POLICY scheduler_readiness_write ON finnor_os.readiness_log TO finnor_scheduler_due USING (true) WITH CHECK (true);
CREATE POLICY scheduler_native_health_write ON finnor_os.tenant_integrations FOR UPDATE TO finnor_scheduler_due
  USING (capability='communications' AND binding='native' AND mode='real')
  WITH CHECK (capability='communications' AND binding='native' AND mode='real');

-- An unbound integration has no autonomy grants to demote. Keep that case
-- entirely inside the native health owner without granting autonomy writes.
CREATE OR REPLACE FUNCTION finnor_os.suspend_outcome_autonomy_on_source_regression()
RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF cardinality(NEW.outcome_packs)>0 AND (NEW.health<>'ok' OR NEW.sync_status<>'synced' OR NEW.freshness_state<>'fresh'
     OR NEW.reconciliation_status<>'healthy' OR NEW.unresolved_conflicts>0) THEN
    UPDATE finnor_os.autonomy_grants
      SET status='suspended', reason='source_or_provider_health_regression', updated_at=now()
      WHERE tenant_id=NEW.tenant_id AND status='active' AND pack_id=ANY(NEW.outcome_packs);
  END IF;
  RETURN NEW;
END;
$$;

CREATE FUNCTION finnor_os.execute_scheduler_database_scans(
  p_owner text, p_token uuid, p_fence bigint, p_epoch integer, p_env_secrets boolean
) RETURNS integer LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,finnor_os AS $$
DECLARE
  observation_at timestamptz := clock_timestamp();
  observed_text text := to_char(observation_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"');
  utc_day date := (observation_at AT TIME ZONE 'UTC')::date;
  claimed_ids uuid[];
  claimed_types text[];
  projection_observations jsonb;
  n_claimed integer;
  n_finished integer;
BEGIN
  IF NOT EXISTS (SELECT 1 FROM finnor_os.compute_control_leases
    WHERE lease_name='proactive-scheduler' AND owner_id=p_owner AND lease_token=p_token
      AND fence=p_fence AND expires_at>clock_timestamp() FOR UPDATE)
    OR NOT EXISTS (SELECT 1 FROM finnor_os.compute_plane_cutover
      WHERE singleton AND state='authoritative' AND minimum_claim_epoch<=p_epoch FOR SHARE)
  THEN RETURN 0; END IF;

  WITH fresh AS MATERIALIZED (
    SELECT j.id,j.tenant_id,j.type,j.tenant_key FROM finnor_os.jobs j
     WHERE j.xmin=pg_current_xact_id()::xid AND j.status='queued' AND j.workload_class='BACKGROUND'
       AND j.protocol_version=1 AND j.required_compute_epoch<=p_epoch AND j.attempts=0 AND j.max_attempts>0
       AND j.run_at<=observation_at AND j.idempotency_key LIKE 'scan:%'
       AND j.type IN ('scan_reliability_alerts','project_read_models','scan_integration_health','daily_scorecard','learning_digest')
     ORDER BY j.run_at,j.id LIMIT 512
  ), unlocked AS MATERIALIZED (
    -- Existing tenant fairness lock. Yield to any older delivery in the same
    -- tenant, even when a coalesced database operation would fit its capacity.
    SELECT s.tenant_id FROM finnor_os.compute_tenant_claim_state s
     JOIN finnor_os.tenant_vertical_assignments a ON a.tenant_id=s.tenant_id
     JOIN finnor_os.vertical_definitions v ON v.key=a.vertical_key
     WHERE s.workload_class='BACKGROUND' AND s.tenant_key IN (SELECT tenant_key FROM fresh)
       AND v.active AND (a.vertical_key='private_equity' OR (a.vertical_key='none' AND a.source_system LIKE 'certification:%'))
       AND NOT EXISTS (SELECT 1 FROM finnor_os.jobs other
         WHERE other.tenant_key=s.tenant_key AND other.workload_class='BACKGROUND'
           AND other.status IN ('queued','running') AND other.xmin<>pg_current_xact_id()::xid)
     ORDER BY s.tenant_key FOR UPDATE OF s SKIP LOCKED
  ), quiet AS MATERIALIZED (
    SELECT u.tenant_id FROM unlocked u
     WHERE EXISTS (SELECT 1 FROM fresh j WHERE j.tenant_id=u.tenant_id
            AND j.type IN ('scan_reliability_alerts','project_read_models','daily_scorecard'))
       AND NOT EXISTS (SELECT 1 FROM finnor_os.workflow_runs WHERE tenant_id=u.tenant_id AND created_at>=observation_at-interval '24 hours')
       AND NOT EXISTS (SELECT 1 FROM finnor_os.workflow_steps WHERE tenant_id=u.tenant_id)
       AND NOT EXISTS (SELECT 1 FROM finnor_os.reconciliation_cases WHERE tenant_id=u.tenant_id AND status='open')
       AND NOT EXISTS (SELECT 1 FROM finnor_os.dead_letters WHERE tenant_id=u.tenant_id AND status='open')
  ), simple_metrics AS MATERIALIZED (
    -- Only ordinary, shared action rows may contribute to the set-based
    -- projection. Principal-restricted actions and prediction inputs keep
    -- the existing tenant-scoped read model and queue execution.
    SELECT q.tenant_id,stats.human_rate FROM quiet q CROSS JOIN LATERAL (
      SELECT count(*) FILTER (WHERE a.status='needs_human_review')::float8/nullif(count(*),0) AS human_rate,
        count(*)>256 OR coalesce(bool_or(a.prediction_diff IS NOT NULL OR a.business_effect_id IS NOT NULL
          OR a.action_type='capital_provider_request' OR a.payload ? 'financingBinding'),false) AS needs_owner
       FROM (SELECT status,prediction_diff,business_effect_id,action_type,payload FROM finnor_os.domain_actions
          WHERE tenant_id=q.tenant_id AND created_at>=date_trunc('milliseconds',observation_at)-interval '24 hours'
          LIMIT 257) a
    ) stats WHERE NOT coalesce(stats.needs_owner,false)
      AND NOT EXISTS (SELECT 1 FROM finnor_os.decision_receipts WHERE tenant_id=q.tenant_id
        AND created_at>=date_trunc('milliseconds',observation_at)-interval '24 hours')
  ), simple_activity AS MATERIALIZED (
    SELECT m.tenant_id,coalesce(entries.items,'[]'::jsonb) AS items
    FROM simple_metrics m CROSS JOIN LATERAL (
      SELECT jsonb_agg(jsonb_build_object('source','action_log','id',entry.id,
        'occurredAt',to_char(entry.timestamp AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
        'detail',jsonb_build_object('domainActionId',entry.domain_action_id,'step',entry.step,'output',entry.output))
        ORDER BY entry.timestamp DESC) FILTER (WHERE entry.position<=50) AS items,
        count(*)=count(DISTINCT entry.timestamp) AND coalesce(bool_and(isfinite(entry.timestamp)),true) AS unambiguous
      FROM (SELECT l.id,l.domain_action_id,l.step,l.output,l.timestamp,row_number() OVER (ORDER BY l.timestamp DESC) AS position
        FROM finnor_os.action_log l WHERE l.tenant_id=m.tenant_id ORDER BY l.timestamp DESC LIMIT 51) entry
    ) entries WHERE entries.unambiguous
      AND EXISTS (SELECT 1 FROM fresh j WHERE j.tenant_id=m.tenant_id AND j.type='project_read_models')
      AND NOT EXISTS (SELECT 1 FROM finnor_os.computer_steps WHERE tenant_id=m.tenant_id)
  ), native AS MATERIALIZED (
    SELECT i.tenant_id FROM finnor_os.tenant_integrations i
     JOIN fresh j ON j.tenant_id=i.tenant_id AND j.type='scan_integration_health'
     JOIN unlocked u ON u.tenant_id=i.tenant_id
     WHERE i.capability='communications' AND i.binding='native' AND i.mode='real'
       AND i.freshness_state IN ('fresh','unknown') AND i.last_successful_sync_at IS NULL
       AND cardinality(i.outcome_packs)=0
       AND i.sync_status<>'blocked' AND i.reconciliation_status<>'blocked'
       AND NOT EXISTS (SELECT 1 FROM finnor_os.reconciliation_cases r WHERE r.tenant_id=i.tenant_id AND r.status='open')
     FOR NO KEY UPDATE OF i SKIP LOCKED
  ), eligible AS (
    SELECT j.id,j.type,j.tenant_id,m.human_rate,a.items FROM fresh j JOIN unlocked u ON u.tenant_id=j.tenant_id
      LEFT JOIN simple_metrics m ON m.tenant_id=j.tenant_id
      LEFT JOIN simple_activity a ON a.tenant_id=j.tenant_id
     WHERE CASE j.type
       WHEN 'scan_integration_health' THEN EXISTS (SELECT 1 FROM native n WHERE n.tenant_id=j.tenant_id)
       WHEN 'scan_reliability_alerts' THEN p_env_secrets AND EXISTS (SELECT 1 FROM quiet q WHERE q.tenant_id=j.tenant_id)
         AND NOT EXISTS (SELECT 1 FROM finnor_os.provider_circuit_state b
           WHERE b.provider IN ('tenant:'||j.tenant_id::text||':vapi','tenant:'||j.tenant_id::text||':resend')
             AND (b.state='open' OR b.consecutive_failures>=3))
         AND NOT EXISTS (SELECT 1 FROM finnor_os.readiness_log WHERE tenant_id=j.tenant_id AND workflow_success_rate IS NOT NULL)
       WHEN 'project_read_models' THEN a.tenant_id IS NOT NULL
       WHEN 'daily_scorecard' THEN m.tenant_id IS NOT NULL
         AND NOT EXISTS (SELECT 1 FROM finnor_os.llm_calls WHERE tenant_id=j.tenant_id AND created_at>=utc_day::timestamp AT TIME ZONE 'UTC')
       WHEN 'learning_digest' THEN
         NOT EXISTS (SELECT 1 FROM finnor_os.domain_actions WHERE tenant_id=j.tenant_id AND created_at>=observation_at-interval '2160 hours')
         AND NOT EXISTS (SELECT 1 FROM finnor_os.learning_observations WHERE tenant_id=j.tenant_id
           AND verified AND occurred_at>=observation_at-interval '2160 hours')
       ELSE false END
  ) SELECT array_agg(id),array_agg(DISTINCT type),count(*),jsonb_object_agg(tenant_id,
      jsonb_build_object('humanRate',human_rate,'activity',items)) FILTER (WHERE type IN ('project_read_models','daily_scorecard'))
    INTO claimed_ids,claimed_types,n_claimed,projection_observations FROM eligible;
  IF n_claimed=0 THEN RETURN 0; END IF;

  -- Missing closed breakers are initialized just as in circuitSnapshot. A
  -- concurrent failure wins the original key and can never be reset here.
  IF 'scan_reliability_alerts'=ANY(claimed_types) THEN
  INSERT INTO finnor_os.provider_circuit_state(provider)
  SELECT 'tenant:'||j.tenant_id::text||':'||p.provider
    FROM finnor_os.jobs j CROSS JOIN (VALUES ('vapi'),('resend')) p(provider)
   WHERE j.id=ANY(claimed_ids) AND j.type='scan_reliability_alerts'
  ON CONFLICT(provider) DO NOTHING;
  END IF;

  -- These are the query-time read-models for the bounded inputs above. Concurrent dirty
  -- refresh can publish a later observation and wins over this snapshot.
  IF 'project_read_models'=ANY(claimed_types) THEN
  WITH projected AS (
    INSERT INTO finnor_os.read_model_projections(tenant_id,view,data,updated_at)
    SELECT j.tenant_id,view,CASE view WHEN 'reliability' THEN
      jsonb_build_object('tenantId',j.tenant_id,'windowDays',1,'workflowSuccessRate',NULL,
        'stepLatencyMs',jsonb_build_object('p50',NULL,'p95',NULL,'sampleSize',0),'retryRate',NULL,
        'humanInterventionRate',projection_observations->j.tenant_id::text->'humanRate',
        'reconciliationBacklog',0,'dlqDepth',0,'receiptCompleteness',NULL,'predictionAccuracy','[]'::jsonb,'asOf',observed_text)
      ELSE jsonb_build_object('items',projection_observations->j.tenant_id::text->'activity','asOf',observed_text) END,observation_at
      FROM finnor_os.jobs j CROSS JOIN (VALUES ('reliability'),('activity-snapshot')) v(view)
     WHERE j.id=ANY(claimed_ids) AND j.type='project_read_models'
    ON CONFLICT(tenant_id,view) DO UPDATE SET data=excluded.data,updated_at=excluded.updated_at
      WHERE read_model_projections.updated_at<=excluded.updated_at
    RETURNING tenant_id,view
  ) SELECT count(pg_notify('jarvis_events',jsonb_build_object('tenantId',tenant_id,'kind','projection','id',view,'ts',observed_text)::text))
      INTO n_finished FROM projected;
  END IF;

  IF 'daily_scorecard'=ANY(claimed_types) THEN
  INSERT INTO finnor_os.readiness_log(tenant_id,log_date,human_intervention_rate,reconciliation_backlog,dlq_depth,llm_calls)
  SELECT tenant_id,utc_day,(projection_observations->tenant_id::text->>'humanRate')::real,0,0,0
   FROM finnor_os.jobs WHERE id=ANY(claimed_ids) AND type='daily_scorecard'
  ON CONFLICT(tenant_id,log_date) DO UPDATE SET workflow_success_rate=NULL,step_latency_p95_ms=NULL,retry_rate=NULL,
    human_intervention_rate=excluded.human_intervention_rate,reconciliation_backlog=0,dlq_depth=0,
    receipt_completeness=NULL,llm_spend_usd=NULL,llm_calls=0;
  END IF;

  IF 'scan_integration_health'=ANY(claimed_types) THEN
  UPDATE finnor_os.tenant_integrations i SET health='ok',unresolved_conflicts=0,last_error=NULL,
    last_check_at=observation_at,updated_at=observation_at
   FROM finnor_os.jobs j WHERE j.id=ANY(claimed_ids) AND j.type='scan_integration_health'
     AND i.tenant_id=j.tenant_id AND i.capability='communications' AND i.binding='native' AND i.mode='real';
  END IF;

  -- All keys still belong to this transaction. The original queue cannot
  -- observe or claim one until this result, receipt, and fence all commit.
  WITH delivered AS (
    INSERT INTO finnor_os.job_delivery_attempts(job_id,tenant_id,claim_token,claim_fence,worker_id,protocol_version,
      retry_safety,outcome,started_at,heartbeat_at,finished_at,executor,scheduler_fence)
    SELECT id,tenant_id,gen_random_uuid(),claim_fence+1,p_owner,protocol_version,'locally_idempotent','completed',observation_at,
      clock_timestamp(),clock_timestamp(),'scheduler_database',p_fence FROM finnor_os.jobs
     WHERE id=ANY(claimed_ids) AND status='queued' AND xmin=pg_current_xact_id()::xid RETURNING job_id
  ), finished AS (
    UPDATE finnor_os.jobs j SET status='completed',completed_at=clock_timestamp(),attempts=attempts+1,
      claim_fence=claim_fence+1,retry_safety='locally_idempotent'
     FROM delivered d WHERE j.id=d.job_id AND j.status='queued' AND j.xmin=pg_current_xact_id()::xid
    RETURNING j.tenant_key
  ), budget AS (
    UPDATE finnor_os.compute_tenant_claim_state s SET last_claimed_at=clock_timestamp(),updated_at=clock_timestamp(),
       claim_count=s.claim_count+finished_counts.n
     FROM (SELECT tenant_key,count(*) AS n FROM finished GROUP BY tenant_key) finished_counts
    WHERE s.workload_class='BACKGROUND' AND s.tenant_key=finished_counts.tenant_key
  ) SELECT count(*) INTO n_finished FROM finished;
  IF n_finished<>n_claimed THEN RAISE EXCEPTION 'Scheduler job completion fence changed'; END IF;
  RETURN n_claimed;
END;
$$;

GRANT CREATE ON SCHEMA finnor_os TO finnor_scheduler_due;
ALTER FUNCTION finnor_os.execute_scheduler_database_scans(text,uuid,bigint,integer,boolean) OWNER TO finnor_scheduler_due;
REVOKE CREATE ON SCHEMA finnor_os FROM finnor_scheduler_due;
REVOKE ALL ON FUNCTION finnor_os.execute_scheduler_database_scans(text,uuid,bigint,integer,boolean) FROM PUBLIC, finnor_app;
GRANT EXECUTE ON FUNCTION finnor_os.execute_scheduler_database_scans(text,uuid,bigint,integer,boolean) TO finnor_worker;

-- A regular sweep can prove that only unconditional periodic checks and
-- configured native health are due. Any state that could matter routes the
-- sweep through the complete deadline and discovery query.
CREATE FUNCTION finnor_os.enqueue_idle_scheduler_periodic(
  p_owner text,p_token uuid,p_fence bigint,p_clock timestamptz,p_types text[],p_batch integer,p_source_bindings text[]
) RETURNS integer LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,finnor_os AS $$
DECLARE n integer;
BEGIN
  IF NOT EXISTS (SELECT 1 FROM finnor_os.compute_control_leases
      WHERE lease_name='proactive-scheduler' AND owner_id=p_owner AND lease_token=p_token
        AND fence=p_fence AND expires_at>clock_timestamp() FOR UPDATE)
    OR NOT EXISTS (SELECT 1 FROM finnor_os.compute_plane_cutover WHERE singleton AND state='authoritative' FOR SHARE)
  THEN RETURN -1; END IF;

  IF EXISTS (SELECT 1 FROM finnor_os.domain_actions WHERE status='pending')
    OR EXISTS (SELECT 1 FROM finnor_os.scheduler_approval_due)
    OR EXISTS (SELECT 1 FROM finnor_os.scheduler_objectives_needing_delivery)
    OR EXISTS (SELECT 1 FROM finnor_os.work_event_waits WHERE status='waiting')
    OR EXISTS (SELECT 1 FROM finnor_os.computer_runs WHERE status NOT IN ('succeeded','blocked','failed','timed_out','cancelled')
          OR provider_session_ref IS NOT NULL)
    OR EXISTS (SELECT 1 FROM finnor_os.workflow_runs WHERE status='running')
    OR EXISTS (SELECT 1 FROM finnor_os.workflow_steps WHERE status IN ('pending','waiting_observation'))
    OR EXISTS (SELECT 1 FROM finnor_os.epistemic_runtime_controls)
    OR EXISTS (SELECT 1 FROM finnor_os.epistemic_changes WHERE status<>'processed')
    OR EXISTS (SELECT 1 FROM finnor_os.dead_letters WHERE status='open')
    OR EXISTS (SELECT 1 FROM finnor_os.decision_receipts WHERE finalized_at IS NULL)
    OR EXISTS (SELECT 1 FROM finnor_os.external_operations WHERE status='running'
          AND execution_state IN ('claimed','provider_in_flight','provider_acknowledged'))
    OR EXISTS (SELECT 1 FROM finnor_os.tenant_integrations WHERE binding=ANY(p_source_bindings)
          OR (capability='communications' AND binding IN ('vapi','resend')))
    OR EXISTS (SELECT 1 FROM finnor_os.auth_profiles WHERE status='active' AND connection_required)
    OR EXISTS (SELECT 1 FROM finnor_os.integration_source_scopes)
  THEN RETURN NULL; END IF;

  WITH eligible AS MATERIALIZED (
    SELECT a.tenant_id FROM finnor_os.tenant_vertical_assignments a
    JOIN finnor_os.vertical_definitions v ON v.key=a.vertical_key
    WHERE v.active AND (a.vertical_key='private_equity' OR (a.vertical_key='none' AND a.source_system LIKE 'certification:%'))
  ), checks AS (
    SELECT tenant_id,scan_type,CASE period WHEN 'hour' THEN to_char(p_clock AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24')
      ELSE to_char(p_clock AT TIME ZONE 'UTC','YYYY-MM-DD') END AS bucket
      FROM eligible CROSS JOIN (VALUES ('scan_reliability_alerts','hour'),('project_read_models','hour'),
        ('learning_digest','day'),('purge_retention','day'),('daily_scorecard','day')) types(scan_type,period)
     WHERE scan_type=ANY(p_types)
    UNION ALL
    SELECT i.tenant_id,'scan_integration_health',to_char(p_clock AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI')
      FROM finnor_os.tenant_integrations i JOIN eligible e USING(tenant_id)
     WHERE 'scan_integration_health'=ANY(p_types) AND i.capability='communications' AND i.binding='native'
  ), due AS (
    SELECT tenant_id,scan_type,'scan:'||scan_type||':'||tenant_id::text||':'||bucket AS key FROM checks
  )
  INSERT INTO finnor_os.jobs(tenant_id,type,payload,idempotency_key,lane,priority,protocol_version)
  SELECT tenant_id,scan_type,jsonb_build_object('tenantId',tenant_id),key,'batch',0,1 FROM due
   WHERE NOT EXISTS (SELECT 1 FROM finnor_os.jobs j WHERE j.idempotency_key=due.key)
   ORDER BY scan_type,tenant_id LIMIT least(greatest(p_batch,1),1024)
  ON CONFLICT(idempotency_key) DO NOTHING;
  GET DIAGNOSTICS n=ROW_COUNT;
  RETURN n;
END;
$$;
GRANT CREATE ON SCHEMA finnor_os TO finnor_scheduler_due;
ALTER FUNCTION finnor_os.enqueue_idle_scheduler_periodic(text,uuid,bigint,timestamptz,text[],integer,text[])
  OWNER TO finnor_scheduler_due;
REVOKE CREATE ON SCHEMA finnor_os FROM finnor_scheduler_due;
REVOKE ALL ON FUNCTION finnor_os.enqueue_idle_scheduler_periodic(text,uuid,bigint,timestamptz,text[],integer,text[])
  FROM PUBLIC, finnor_app;
GRANT EXECUTE ON FUNCTION finnor_os.enqueue_idle_scheduler_periodic(text,uuid,bigint,timestamptz,text[],integer,text[])
  TO finnor_worker;

CREATE FUNCTION finnor_os.schedule_database_scans(
  p_owner text,p_token uuid,p_fence bigint,p_clock timestamptz,p_types text[],p_due_only boolean,p_batch integer,
  p_repair boolean,p_source_bindings text[],p_epoch integer,p_env_secrets boolean
) RETURNS integer LANGUAGE plpgsql SET search_path=pg_catalog,finnor_os AS $$
DECLARE queued integer; quiet_queue boolean;
BEGIN
  IF NOT p_due_only THEN
    SELECT NOT EXISTS (SELECT 1 FROM finnor_os.jobs WHERE workload_class='BACKGROUND'
      AND (status='running' OR (status='queued' AND run_at<=now()))) INTO quiet_queue;
    queued:=finnor_os.enqueue_idle_scheduler_periodic(p_owner,p_token,p_fence,p_clock,p_types,p_batch,p_source_bindings);
  END IF;
  IF queued IS NULL THEN
    queued := finnor_os.enqueue_scheduler_due(p_owner,p_token,p_fence,p_clock,p_types,p_due_only,p_batch,p_repair,p_source_bindings);
  END IF;
  IF queued>0 AND NOT p_due_only AND quiet_queue AND EXISTS (SELECT 1 FROM finnor_os.jobs
      WHERE status='queued' AND workload_class='BACKGROUND' AND xmin=pg_current_xact_id()::xid) THEN
    BEGIN
      PERFORM finnor_os.execute_scheduler_database_scans(p_owner,p_token,p_fence,p_epoch,p_env_secrets);
    EXCEPTION WHEN OTHERS THEN
      RAISE WARNING 'Atomic scheduler scan deferred to queue (%): %',SQLSTATE,SQLERRM;
    END;
  END IF;
  RETURN queued;
END;
$$;
REVOKE ALL ON FUNCTION finnor_os.schedule_database_scans(text,uuid,bigint,timestamptz,text[],boolean,integer,boolean,text[],integer,boolean)
  FROM PUBLIC, finnor_app;
GRANT EXECUTE ON FUNCTION finnor_os.schedule_database_scans(text,uuid,bigint,timestamptz,text[],boolean,integer,boolean,text[],integer,boolean)
  TO finnor_worker;

-- Wake messages carry no tenant data and are delivered only after commit.
-- The durable deadlines and the regular repair sweep are authoritative.
CREATE FUNCTION finnor_os.signal_scheduler_deadline() RETURNS trigger LANGUAGE plpgsql SET search_path=pg_catalog AS $$
BEGIN
  PERFORM pg_notify('finnor_scheduler_deadline','');
  RETURN NULL;
END;
$$;
REVOKE ALL ON FUNCTION finnor_os.signal_scheduler_deadline() FROM PUBLIC;
CREATE TRIGGER scheduler_approval_wake AFTER INSERT ON finnor_os.scheduler_approval_due
  FOR EACH ROW EXECUTE FUNCTION finnor_os.signal_scheduler_deadline();
CREATE TRIGGER scheduler_approval_earlier_wake AFTER UPDATE OF due_at ON finnor_os.scheduler_approval_due
  FOR EACH ROW WHEN (NEW.due_at<OLD.due_at) EXECUTE FUNCTION finnor_os.signal_scheduler_deadline();
CREATE TRIGGER scheduler_objective_wake AFTER INSERT ON finnor_os.work_objective_loops
  FOR EACH ROW WHEN (NEW.state IN ('continue','waiting')) EXECUTE FUNCTION finnor_os.signal_scheduler_deadline();
CREATE TRIGGER scheduler_objective_earlier_wake AFTER UPDATE OF state,next_run_at,lease_until ON finnor_os.work_objective_loops
  FOR EACH ROW WHEN (NEW.state IN ('continue','waiting') AND (NEW.state IS DISTINCT FROM OLD.state
    OR NEW.next_run_at<coalesce(OLD.next_run_at,'infinity') OR NEW.lease_until<coalesce(OLD.lease_until,'infinity')))
  EXECUTE FUNCTION finnor_os.signal_scheduler_deadline();
CREATE TRIGGER scheduler_event_wait_wake AFTER INSERT ON finnor_os.work_event_waits
  FOR EACH ROW WHEN (NEW.status='waiting' AND NEW.deadline_at IS NOT NULL) EXECUTE FUNCTION finnor_os.signal_scheduler_deadline();
CREATE TRIGGER scheduler_event_wait_earlier_wake AFTER UPDATE OF status,deadline_at ON finnor_os.work_event_waits
  FOR EACH ROW WHEN (NEW.status='waiting' AND NEW.deadline_at IS NOT NULL
    AND (NEW.status IS DISTINCT FROM OLD.status OR NEW.deadline_at<coalesce(OLD.deadline_at,'infinity')))
  EXECUTE FUNCTION finnor_os.signal_scheduler_deadline();
CREATE TRIGGER scheduler_epistemic_wake AFTER INSERT ON finnor_os.epistemic_current
  FOR EACH ROW WHEN (NEW.next_freshness_at IS NOT NULL) EXECUTE FUNCTION finnor_os.signal_scheduler_deadline();
CREATE TRIGGER scheduler_epistemic_earlier_wake AFTER UPDATE OF next_freshness_at ON finnor_os.epistemic_current
  FOR EACH ROW WHEN (NEW.next_freshness_at<coalesce(OLD.next_freshness_at,'infinity')) EXECUTE FUNCTION finnor_os.signal_scheduler_deadline();

CREATE FUNCTION finnor_os.next_scheduler_deadline(p_owner text,p_token uuid,p_fence bigint,p_types text[])
RETURNS timestamptz LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,finnor_os AS $$
  SELECT least(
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
GRANT CREATE ON SCHEMA finnor_os TO finnor_scheduler_due;
ALTER FUNCTION finnor_os.next_scheduler_deadline(text,uuid,bigint,text[]) OWNER TO finnor_scheduler_due;
REVOKE CREATE ON SCHEMA finnor_os FROM finnor_scheduler_due;
REVOKE ALL ON FUNCTION finnor_os.next_scheduler_deadline(text,uuid,bigint,text[]) FROM PUBLIC, finnor_app;
GRANT EXECUTE ON FUNCTION finnor_os.next_scheduler_deadline(text,uuid,bigint,text[]) TO finnor_worker;

-- Between due events the direct listening connection elects the scheduler.
-- This short database transaction owns the original durable fence from
-- admission through commit. Older workers still contend on the same row.
CREATE FUNCTION finnor_os.run_scheduler_event(
  p_owner text,p_clock timestamptz,p_types text[],p_due_only boolean,p_batch integer,p_repair boolean,p_sources text[],
  p_epoch integer,p_env_secrets boolean,p_background boolean
) RETURNS TABLE(enqueued integer,next_deadline timestamptz,acquired boolean)
LANGUAGE plpgsql SET search_path=pg_catalog,finnor_os AS $$
DECLARE own_token uuid := gen_random_uuid(); own_fence bigint; n integer; frontier timestamptz;
BEGIN
  INSERT INTO finnor_os.compute_control_leases(lease_name,owner_id,lease_token,fence,expires_at)
  VALUES('proactive-scheduler',p_owner,own_token,1,clock_timestamp()+interval '90 seconds')
  ON CONFLICT(lease_name) DO UPDATE SET owner_id=excluded.owner_id,lease_token=excluded.lease_token,
    fence=compute_control_leases.fence+1,acquired_at=clock_timestamp(),heartbeat_at=clock_timestamp(),expires_at=excluded.expires_at
  WHERE compute_control_leases.expires_at<=clock_timestamp()
  RETURNING fence INTO own_fence;
  IF own_fence IS NULL THEN RETURN QUERY SELECT -1,NULL::timestamptz,false; RETURN; END IF;

  IF p_background AND NOT p_due_only THEN
    n:=finnor_os.schedule_database_scans(p_owner,own_token,own_fence,p_clock,p_types,p_due_only,p_batch,p_repair,p_sources,p_epoch,p_env_secrets);
  ELSE
    n:=finnor_os.enqueue_scheduler_due(p_owner,own_token,own_fence,p_clock,p_types,p_due_only,p_batch,p_repair,p_sources);
  END IF;
  IF n>=0 THEN frontier:=finnor_os.next_scheduler_deadline(p_owner,own_token,own_fence,p_types); END IF;
  UPDATE finnor_os.compute_control_leases
     SET expires_at=greatest(clock_timestamp(),acquired_at+interval '1 microsecond'),heartbeat_at=clock_timestamp()
   WHERE lease_name='proactive-scheduler' AND owner_id=p_owner AND lease_token=own_token AND fence=own_fence;
  RETURN QUERY SELECT n,frontier,true;
END;
$$;
REVOKE ALL ON FUNCTION finnor_os.run_scheduler_event(text,timestamptz,text[],boolean,integer,boolean,text[],integer,boolean,boolean)
  FROM PUBLIC, finnor_app;
GRANT EXECUTE ON FUNCTION finnor_os.run_scheduler_event(text,timestamptz,text[],boolean,integer,boolean,text[],integer,boolean,boolean)
  TO finnor_worker;

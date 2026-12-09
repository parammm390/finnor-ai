-- The Work and exact reviewed effect own the commitment. Scheduling state is
-- disposable. The original exposure, deadline and observation history are durable.
CREATE TABLE finnor_os.standing_settlement_commitments (
  tenant_id uuid NOT NULL,
  effect_id uuid NOT NULL,
  work_id uuid NOT NULL,
  action_id uuid NOT NULL,
  plan_revision_id uuid NOT NULL REFERENCES finnor_os.work_plan_revisions(id),
  original_owner_id uuid NOT NULL REFERENCES finnor_os.users(id),
  material_event_id uuid REFERENCES finnor_os.integration_events(id),
  source_version_id uuid NOT NULL REFERENCES finnor_os.document_versions(id),
  decision_digest text NOT NULL CHECK (decision_digest ~ '^sha256:[0-9a-f]{64}$'),
  responsibility_version integer NOT NULL DEFAULT 1 CHECK (responsibility_version = 1),
  original_deadline_at timestamptz NOT NULL,
  currency text NOT NULL CHECK (currency ~ '^[A-Z]{3}$'),
  exposure_minor numeric(30,0) NOT NULL CHECK (exposure_minor >= 0),
  recorded_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  command_id uuid REFERENCES finnor_os.commands(id),
  approved_at timestamptz,
  settled_at timestamptz,
  next_check_at timestamptz,
  delivery_generation integer NOT NULL DEFAULT 0 CHECK (delivery_generation >= 0),
  PRIMARY KEY (tenant_id, effect_id),
  FOREIGN KEY (tenant_id, work_id) REFERENCES finnor_os.works(tenant_id, id),
  FOREIGN KEY (tenant_id, effect_id) REFERENCES finnor_os.business_effects(tenant_id, id),
  UNIQUE (tenant_id, action_id),
  UNIQUE (tenant_id, work_id, source_version_id),
  CHECK ((command_id IS NULL) = (approved_at IS NULL)),
  CHECK (settled_at IS NULL OR approved_at IS NOT NULL)
);
CREATE INDEX settlement_commitment_due_idx ON finnor_os.standing_settlement_commitments(next_check_at, tenant_id, effect_id)
  WHERE next_check_at IS NOT NULL;
CREATE INDEX settlement_commitment_work_idx ON finnor_os.standing_settlement_commitments(tenant_id, work_id, recorded_at, effect_id);

CREATE TABLE finnor_os.standing_settlement_readbacks (
  tenant_id uuid NOT NULL,
  effect_id uuid NOT NULL,
  operation_id uuid NOT NULL,
  checked_at timestamptz NOT NULL,
  recorded_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  classification text NOT NULL CHECK (classification IN ('present', 'divergent', 'unknown')),
  evidence jsonb NOT NULL,
  PRIMARY KEY (tenant_id, effect_id, operation_id, checked_at, classification),
  FOREIGN KEY (tenant_id, effect_id) REFERENCES finnor_os.standing_settlement_commitments(tenant_id, effect_id),
  FOREIGN KEY (tenant_id, operation_id) REFERENCES finnor_os.external_operations(tenant_id, id)
);

INSERT INTO finnor_os.compute_job_type_policies
  (job_type,default_class,allowed_classes,classification_rule,tenant_scope,obligation_kind,policy_revision,rationale)
VALUES ('recover_standing_settlement','BACKGROUND',ARRAY['BACKGROUND'],'fixed','tenant','required',1,
  'Recover exact approved effect delivery or independently observe the original provider operation.');

-- Bind exact source and approved command from the native owners. The same
-- transaction creates this row at material staging or attaches the final approval.
-- Existing rows preserve their deadline and original ownership through redelivery.
CREATE FUNCTION finnor_os.track_portfolio_rebate_settlement(p_tenant uuid, p_effect uuid)
RETURNS boolean LANGUAGE sql SET search_path=pg_catalog,finnor_os AS $$
  WITH registered AS (
    INSERT INTO standing_settlement_commitments (
      tenant_id,effect_id,work_id,action_id,plan_revision_id,original_owner_id,material_event_id,
      source_version_id,decision_digest,original_deadline_at,currency,exposure_minor,command_id,approved_at,next_check_at
    )
    SELECT e.tenant_id,e.id,a.work_id,a.id,p.id,a.initiated_by,src.id,v.id,
      bound.effect_values->>'decisionDigest',least(o.deadline_at,(bound.effect_values->>'latestSafeDate')::timestamptz),
      bound.effect_values->>'currency',(bound.effect_values->>'grossMinor')::numeric,
      c.id,c.authorized_at,CASE WHEN c.id IS NOT NULL THEN clock_timestamp()+interval '2 seconds' END
    FROM business_effects e
    JOIN domain_actions a ON a.tenant_id=e.tenant_id AND a.id=e.domain_action_id AND a.business_effect_id=e.id
    CROSS JOIN LATERAL (SELECT e.effect #> '{delta,values}' AS effect_values) bound
    JOIN work_plan_revisions p ON p.tenant_id=a.tenant_id AND p.work_id=a.work_id
      AND p.id::text=bound.effect_values->>'planRevisionId'
    JOIN work_objective_loops o ON o.tenant_id=p.tenant_id AND o.work_id=p.work_id AND o.id=p.objective_loop_id
      AND o.id::text=bound.effect_values->>'objectiveLoopId'
    JOIN document_versions v ON v.tenant_id=e.tenant_id AND v.id::text=bound.effect_values->>'versionId'
      AND v.document_id::text=bound.effect_values->>'documentId' AND v.byte_sha256=bound.effect_values->>'sourceByteSha256'
    LEFT JOIN integration_events src ON src.tenant_id=e.tenant_id
      AND src.id::text=p.planning_snapshot #>> '{eligibilityDecision,eventId}'
      AND src.resource_id=v.document_id AND src.trust_class='trusted_runtime'
    LEFT JOIN commands c ON c.tenant_id=e.tenant_id AND c.business_effect_id=e.id
      AND c.idempotency_key='business-effect:'||e.id::text||':'||e.semantic_hash
      AND c.authorized_effect_hash=e.semantic_hash AND c.authorized_at IS NOT NULL
    WHERE e.tenant_id=p_tenant AND e.id=p_effect AND a.action_type='exercise_eligibility_distribution'
      AND a.initiated_by IS NOT NULL AND e.effect #>> '{operation,name}'=a.action_type
      AND e.effect #>> '{bindings,0,provider}'='eligibility_distribution_test'
      AND jsonb_typeof(bound.effect_values->'rebateScope')='object'
      AND p.planning_snapshot #>> '{eligibilityDecision,digest}'=bound.effect_values->>'decisionDigest'
      AND e.effect #>> '{expected,state,status}'='credit_posted'
      AND e.effect #>> '{expected,state,postedCreditMinor}'=bound.effect_values->>'grossMinor'
      AND (src.id IS NOT NULL OR c.id IS NOT NULL)
      AND NOT EXISTS (SELECT FROM standing_settlement_commitments earlier
        WHERE earlier.tenant_id=e.tenant_id AND earlier.work_id=a.work_id
          AND earlier.source_version_id=v.id AND earlier.effect_id<>e.id)
    ON CONFLICT (tenant_id,effect_id) DO UPDATE SET
      command_id=excluded.command_id,approved_at=excluded.approved_at,next_check_at=excluded.next_check_at
    WHERE standing_settlement_commitments.command_id IS NULL AND excluded.command_id IS NOT NULL
    RETURNING tenant_id,effect_id,work_id,next_check_at
  ), first_check AS (
    INSERT INTO jobs(tenant_id,type,payload,idempotency_key,lane,priority,protocol_version,run_at)
    SELECT tenant_id,'recover_standing_settlement',
      jsonb_build_object('tenantId',tenant_id,'effectId',effect_id,'workId',work_id,'generation',0),
      'scan:recover_standing_settlement:'||tenant_id::text||':'||effect_id::text||':0','batch',0,1,next_check_at
    FROM registered WHERE next_check_at IS NOT NULL
    ON CONFLICT(idempotency_key) DO NOTHING
  )
  SELECT EXISTS (SELECT 1 FROM registered);
$$;

-- Retain commitments already in progress on an upgrade. Historical verified
-- operations keep their original, independently recorded readbacks.
DO $backfill$
BEGIN
  PERFORM finnor_os.track_portfolio_rebate_settlement(e.tenant_id,e.id)
  FROM finnor_os.domain_actions a JOIN finnor_os.business_effects e
    ON e.tenant_id=a.tenant_id AND e.id=a.business_effect_id
  WHERE a.action_type='exercise_eligibility_distribution'
    AND jsonb_typeof(e.effect #> '{delta,values,rebateScope}')='object'
  ORDER BY e.created_at,e.id;
END $backfill$;

ALTER TABLE finnor_os.standing_settlement_commitments ENABLE ROW LEVEL SECURITY;
ALTER TABLE finnor_os.standing_settlement_commitments FORCE ROW LEVEL SECURITY;
ALTER TABLE finnor_os.standing_settlement_readbacks ENABLE ROW LEVEL SECURITY;
ALTER TABLE finnor_os.standing_settlement_readbacks FORCE ROW LEVEL SECURITY;
CREATE POLICY settlement_commitment_tenant ON finnor_os.standing_settlement_commitments TO finnor_app,finnor_worker
  USING (tenant_id=finnor_os.request_tenant_id()) WITH CHECK (tenant_id=finnor_os.request_tenant_id());
CREATE POLICY settlement_readback_tenant ON finnor_os.standing_settlement_readbacks TO finnor_app,finnor_worker
  USING (tenant_id=finnor_os.request_tenant_id()) WITH CHECK (tenant_id=finnor_os.request_tenant_id());

REVOKE ALL ON finnor_os.standing_settlement_commitments,finnor_os.standing_settlement_readbacks FROM PUBLIC,finnor_app,finnor_worker;
GRANT SELECT,INSERT,UPDATE(command_id,approved_at,next_check_at) ON finnor_os.standing_settlement_commitments TO finnor_app,finnor_worker;
GRANT UPDATE(settled_at) ON finnor_os.standing_settlement_commitments TO finnor_worker;
GRANT SELECT ON finnor_os.standing_settlement_readbacks TO finnor_app,finnor_worker;
GRANT INSERT ON finnor_os.standing_settlement_readbacks TO finnor_worker;
REVOKE ALL ON FUNCTION finnor_os.track_portfolio_rebate_settlement(uuid,uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION finnor_os.track_portfolio_rebate_settlement(uuid,uuid) TO finnor_app,finnor_worker;

GRANT SELECT(tenant_id,effect_id,work_id,original_deadline_at,next_check_at,delivery_generation),
  UPDATE(next_check_at,delivery_generation) ON finnor_os.standing_settlement_commitments TO finnor_scheduler_due;
CREATE POLICY settlement_scheduler_read ON finnor_os.standing_settlement_commitments FOR SELECT TO finnor_scheduler_due
  USING (next_check_at IS NOT NULL);
CREATE POLICY settlement_scheduler_update ON finnor_os.standing_settlement_commitments FOR UPDATE TO finnor_scheduler_due
  USING (next_check_at IS NOT NULL) WITH CHECK (next_check_at IS NOT NULL);
CREATE POLICY settlement_scheduler_delivery ON finnor_os.jobs FOR INSERT TO finnor_scheduler_due WITH CHECK (
  tenant_id IS NOT NULL AND type='recover_standing_settlement' AND lane='batch' AND protocol_version=1
  AND payload->>'tenantId'=tenant_id::text
  AND idempotency_key='scan:recover_standing_settlement:'||tenant_id::text||':'||(payload->>'effectId')||':'||(payload->>'generation')
);
CREATE TRIGGER standing_settlement_wake AFTER INSERT ON finnor_os.standing_settlement_commitments
  FOR EACH ROW WHEN (NEW.next_check_at IS NOT NULL) EXECUTE FUNCTION finnor_os.signal_scheduler_deadline();
CREATE TRIGGER standing_settlement_earlier_wake AFTER UPDATE OF next_check_at ON finnor_os.standing_settlement_commitments
  FOR EACH ROW WHEN (NEW.next_check_at<coalesce(OLD.next_check_at,'infinity')) EXECUTE FUNCTION finnor_os.signal_scheduler_deadline();

-- Reuse the #306 proactive scheduler fence and queue. Advancing the due time
-- and inserting a physical delivery are one transaction. A lost or dead-lettered
-- delivery is found again from this index, including after a restore.
CREATE FUNCTION finnor_os.enqueue_standing_settlement_due(p_owner text,p_token uuid,p_fence bigint,p_batch integer)
RETURNS integer LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,finnor_os AS $$
DECLARE admitted integer; due_before timestamptz := clock_timestamp();
BEGIN
  IF NOT EXISTS (SELECT FROM standing_settlement_commitments WHERE next_check_at<=due_before) THEN RETURN 0; END IF;
  IF NOT EXISTS (
    SELECT FROM compute_control_leases WHERE lease_name='proactive-scheduler' AND owner_id=p_owner
      AND lease_token=p_token AND fence=p_fence AND expires_at>clock_timestamp() FOR UPDATE
  ) OR NOT EXISTS (
    SELECT FROM compute_plane_cutover WHERE singleton AND state='authoritative' FOR SHARE
  ) THEN RETURN -1; END IF;

  WITH due AS MATERIALIZED (
    SELECT c.tenant_id,c.effect_id,c.original_deadline_at, EXISTS (
      SELECT FROM jobs j WHERE j.tenant_id=c.tenant_id AND j.type='recover_standing_settlement'
        AND j.idempotency_key='scan:recover_standing_settlement:'||c.tenant_id::text||':'||c.effect_id::text||':'||c.delivery_generation::text
        AND (j.status='queued' OR (j.status='running' AND j.lease_expires_at>due_before))
    ) AS already_delivering
    FROM standing_settlement_commitments c
    WHERE c.next_check_at<=due_before
    ORDER BY c.next_check_at,c.tenant_id,c.effect_id
    LIMIT least(greatest(p_batch,1),512) FOR UPDATE OF c SKIP LOCKED
  ), advanced AS (
    UPDATE standing_settlement_commitments c SET
      next_check_at=due_before+CASE
        WHEN due.already_delivering OR due.original_deadline_at>due_before THEN interval '2 seconds'
        ELSE interval '30 seconds' END,
      delivery_generation=c.delivery_generation+CASE WHEN due.already_delivering THEN 0 ELSE 1 END
    FROM due WHERE c.tenant_id=due.tenant_id AND c.effect_id=due.effect_id
    RETURNING c.tenant_id,c.effect_id,c.work_id,c.delivery_generation,due.already_delivering
  )
  INSERT INTO jobs(tenant_id,type,payload,idempotency_key,lane,priority,protocol_version)
  SELECT tenant_id,'recover_standing_settlement',
    jsonb_build_object('tenantId',tenant_id,'effectId',effect_id,'workId',work_id,'generation',delivery_generation),
    'scan:recover_standing_settlement:'||tenant_id::text||':'||effect_id::text||':'||delivery_generation::text,
    'batch',0,1 FROM advanced WHERE NOT already_delivering
  ON CONFLICT(idempotency_key) DO NOTHING;
  GET DIAGNOSTICS admitted=ROW_COUNT;
  RETURN admitted;
END $$;

CREATE FUNCTION finnor_os.next_standing_settlement_check(p_owner text,p_token uuid,p_fence bigint)
RETURNS timestamptz LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,finnor_os AS $$
  SELECT next_check_at FROM standing_settlement_commitments
  WHERE next_check_at IS NOT NULL AND EXISTS (
    SELECT FROM compute_control_leases WHERE lease_name='proactive-scheduler'
      AND owner_id=p_owner AND lease_token=p_token AND fence=p_fence AND expires_at>statement_timestamp()
  )
  ORDER BY next_check_at LIMIT 1;
$$;
GRANT CREATE ON SCHEMA finnor_os TO finnor_scheduler_due;
ALTER FUNCTION finnor_os.enqueue_standing_settlement_due(text,uuid,bigint,integer) OWNER TO finnor_scheduler_due;
ALTER FUNCTION finnor_os.next_standing_settlement_check(text,uuid,bigint) OWNER TO finnor_scheduler_due;
REVOKE CREATE ON SCHEMA finnor_os FROM finnor_scheduler_due;
REVOKE ALL ON FUNCTION finnor_os.enqueue_standing_settlement_due(text,uuid,bigint,integer),
  finnor_os.next_standing_settlement_check(text,uuid,bigint) FROM PUBLIC,finnor_app;
GRANT EXECUTE ON FUNCTION finnor_os.enqueue_standing_settlement_due(text,uuid,bigint,integer),
  finnor_os.next_standing_settlement_check(text,uuid,bigint) TO finnor_worker;

CREATE OR REPLACE FUNCTION finnor_os.run_scheduler_event(
  p_owner text,p_clock timestamptz,p_types text[],p_due_only boolean,p_batch integer,p_repair boolean,p_sources text[],
  p_epoch integer,p_env_secrets boolean,p_background boolean
) RETURNS TABLE(enqueued integer,next_deadline timestamptz,acquired boolean)
LANGUAGE plpgsql SET search_path=pg_catalog,finnor_os AS $$
DECLARE own_token uuid := gen_random_uuid(); own_fence bigint; n integer; commitments integer; frontier timestamptz;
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
  IF n>=0 THEN
    frontier:=finnor_os.next_scheduler_deadline(p_owner,own_token,own_fence,p_types);
    IF 'recover_standing_settlement'=ANY(p_types) THEN
      commitments:=finnor_os.enqueue_standing_settlement_due(p_owner,own_token,own_fence,p_batch);
      IF commitments>=0 THEN n:=n+commitments; END IF;
      frontier:=least(frontier,finnor_os.next_standing_settlement_check(p_owner,own_token,own_fence));
    END IF;
  END IF;
  UPDATE finnor_os.compute_control_leases
     SET expires_at=greatest(clock_timestamp(),acquired_at+interval '1 microsecond'),heartbeat_at=clock_timestamp()
   WHERE lease_name='proactive-scheduler' AND owner_id=p_owner AND lease_token=own_token AND fence=own_fence;
  RETURN QUERY SELECT n,frontier,true;
END;
$$;

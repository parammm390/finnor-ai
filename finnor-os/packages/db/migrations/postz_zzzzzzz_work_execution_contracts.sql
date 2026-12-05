-- Bind accepted work and physical deliveries to admitted execution artifacts.
CREATE DOMAIN finnor_os.execution_digest AS text CHECK (VALUE ~ '^sha256:[0-9a-f]{64}$');

CREATE TABLE finnor_os.execution_contracts (
  id finnor_os.execution_digest PRIMARY KEY,
  job_type text NOT NULL,
  protocol_version integer NOT NULL CHECK (protocol_version BETWEEN 1 AND 1000),
  retry_safety text NOT NULL CHECK (retry_safety IN
    ('pure','locally_idempotent','durably_effect_guarded','reconcilable','unsafe_legacy')),
  descriptor jsonb NOT NULL,
  UNIQUE (id, job_type, protocol_version, retry_safety)
);
CREATE TABLE finnor_os.execution_contract_sets (
  id finnor_os.execution_digest PRIMARY KEY,
  descriptor jsonb NOT NULL
);
CREATE TABLE finnor_os.execution_contract_set_members (
  set_id finnor_os.execution_digest REFERENCES finnor_os.execution_contract_sets(id),
  contract_id finnor_os.execution_digest REFERENCES finnor_os.execution_contracts(id),
  PRIMARY KEY (set_id, contract_id)
);
CREATE TABLE finnor_os.execution_artifacts (
  digest finnor_os.execution_digest PRIMARY KEY,
  release_sha text NOT NULL CHECK (release_sha ~ '^[0-9a-f]{40}$'),
  manifest jsonb NOT NULL,
  install_receipt jsonb NOT NULL,
  conformance_receipt jsonb NOT NULL,
  admitted_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
CREATE TABLE finnor_os.execution_artifact_contracts (
  artifact_digest finnor_os.execution_digest REFERENCES finnor_os.execution_artifacts(digest),
  contract_id finnor_os.execution_digest REFERENCES finnor_os.execution_contracts(id),
  capabilities text[] NOT NULL CHECK (capabilities <@ ARRAY['produce','execute','finish','readback','result','continue']),
  receipt_digest finnor_os.execution_digest NOT NULL,
  PRIMARY KEY (artifact_digest, contract_id)
);
CREATE TABLE finnor_os.execution_runtime_instances (
  instance_id text PRIMARY KEY,
  artifact_digest finnor_os.execution_digest NOT NULL REFERENCES finnor_os.execution_artifacts(digest),
  launch_receipt jsonb NOT NULL,
  expires_at timestamptz NOT NULL
);
CREATE TABLE finnor_os.execution_artifact_retirements (
  artifact_digest finnor_os.execution_digest PRIMARY KEY REFERENCES finnor_os.execution_artifacts(digest),
  receipt jsonb NOT NULL,
  retired_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
CREATE TABLE finnor_os.execution_release_policy (
  singleton boolean PRIMARY KEY CHECK (singleton),
  intake_set_id finnor_os.execution_digest REFERENCES finnor_os.execution_contract_sets(id),
  producer_artifact_digest finnor_os.execution_digest REFERENCES finnor_os.execution_artifacts(digest),
  require_adopted_jobs boolean NOT NULL DEFAULT false,
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  CHECK (NOT require_adopted_jobs OR (intake_set_id IS NOT NULL AND producer_artifact_digest IS NOT NULL))
);
INSERT INTO finnor_os.execution_release_policy(singleton) VALUES (true);
CREATE TABLE finnor_os.work_execution_contract_bindings (
  tenant_id uuid NOT NULL,
  work_id uuid NOT NULL,
  contract_set_id finnor_os.execution_digest NOT NULL REFERENCES finnor_os.execution_contract_sets(id),
  provenance text NOT NULL CHECK (provenance IN ('accepted','legacy_adopted')),
  adoption_receipt jsonb,
  PRIMARY KEY (tenant_id, work_id),
  FOREIGN KEY (tenant_id, work_id) REFERENCES finnor_os.works(tenant_id, id),
  CHECK ((provenance = 'legacy_adopted') = (adoption_receipt IS NOT NULL))
);

ALTER TABLE finnor_os.jobs
  ADD COLUMN execution_contract_id finnor_os.execution_digest,
  ADD COLUMN execution_contract_set_id finnor_os.execution_digest,
  ADD COLUMN original_work_id uuid,
  ADD COLUMN accepted_payload_digest finnor_os.execution_digest,
  ADD COLUMN contract_provenance text NOT NULL DEFAULT 'legacy_unknown',
  ADD COLUMN execution_adoption_receipt jsonb,
  ADD CONSTRAINT jobs_execution_contract_membership_fk
    FOREIGN KEY (execution_contract_set_id, execution_contract_id)
    REFERENCES finnor_os.execution_contract_set_members(set_id, contract_id) MATCH FULL,
  ADD CONSTRAINT jobs_execution_contract_route_fk
    FOREIGN KEY (execution_contract_id, type, protocol_version, retry_safety)
    REFERENCES finnor_os.execution_contracts(id, job_type, protocol_version, retry_safety),
  ADD CONSTRAINT jobs_execution_original_work_fk
    FOREIGN KEY (tenant_id, original_work_id) REFERENCES finnor_os.works(tenant_id, id),
  ADD CONSTRAINT jobs_execution_contract_provenance_check CHECK (
    (execution_contract_id IS NULL AND contract_provenance = 'legacy_unknown' AND execution_adoption_receipt IS NULL)
    OR (execution_contract_id IS NOT NULL AND accepted_payload_digest IS NOT NULL AND (
      (contract_provenance = 'accepted' AND execution_adoption_receipt IS NULL) OR
      (contract_provenance = 'legacy_adopted' AND execution_adoption_receipt IS NOT NULL))));

ALTER TABLE finnor_os.job_delivery_attempts
  ADD COLUMN execution_artifact_digest finnor_os.execution_digest REFERENCES finnor_os.execution_artifacts(digest),
  ADD COLUMN continuation_evidence jsonb NOT NULL DEFAULT '{}',
  DROP CONSTRAINT job_delivery_attempts_outcome_check,
  ADD CONSTRAINT job_delivery_attempts_outcome_check CHECK (outcome IN
    ('claimed','running','completed','known_failed','lease_lost','reconciliation_required',
     'dead_lettered','capacity_deferred','drained_before_dispatch','continuation_deferred'));

CREATE FUNCTION finnor_os.execution_evidence_immutable() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog AS $$
BEGIN
  RAISE EXCEPTION 'Execution evidence is immutable: %', TG_TABLE_NAME;
END $$;
DO $$
DECLARE relation text;
BEGIN
  FOREACH relation IN ARRAY ARRAY[
    'execution_contracts','execution_contract_sets','execution_contract_set_members',
    'execution_artifacts','execution_artifact_contracts','execution_runtime_instances',
    'execution_artifact_retirements','work_execution_contract_bindings'
  ] LOOP
    EXECUTE format('REVOKE ALL ON finnor_os.%I FROM PUBLIC, finnor_app, finnor_worker', relation);
    EXECUTE format('CREATE TRIGGER immutable_execution_evidence BEFORE UPDATE OR DELETE ON finnor_os.%I
      FOR EACH ROW EXECUTE FUNCTION finnor_os.execution_evidence_immutable()', relation);
  END LOOP;
END $$;
REVOKE ALL ON finnor_os.execution_release_policy FROM PUBLIC, finnor_app, finnor_worker;
ALTER TABLE finnor_os.work_execution_contract_bindings ENABLE ROW LEVEL SECURITY;
CREATE POLICY execution_work_tenant_read ON finnor_os.work_execution_contract_bindings FOR SELECT
  TO finnor_app, finnor_worker USING (tenant_id = finnor_os.request_tenant_id());
GRANT SELECT ON finnor_os.work_execution_contract_bindings TO finnor_app, finnor_worker;

CREATE FUNCTION finnor_os.execution_set_route_insert() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, finnor_os AS $$
BEGIN
  PERFORM 1 FROM execution_contract_sets WHERE id = NEW.set_id FOR UPDATE;
  IF EXISTS (
    SELECT 1 FROM execution_contract_set_members m
    JOIN execution_contracts other ON other.id = m.contract_id
    JOIN execution_contracts incoming ON incoming.id = NEW.contract_id
    WHERE m.set_id = NEW.set_id AND other.id <> incoming.id
      AND (other.job_type, other.protocol_version) = (incoming.job_type, incoming.protocol_version)
  ) THEN
    RAISE EXCEPTION 'EXECUTION_CONTRACT_SET_AMBIGUOUS_ROUTE';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER execution_set_route BEFORE INSERT ON finnor_os.execution_contract_set_members
  FOR EACH ROW EXECUTE FUNCTION finnor_os.execution_set_route_insert();

CREATE FUNCTION finnor_os.execution_job_work(p_tenant uuid, p_payload jsonb) RETURNS uuid
LANGUAGE sql STABLE SET search_path = pg_catalog, finnor_os AS $$
  WITH candidates(work_id) AS (
    SELECT CASE WHEN pg_input_is_valid(p_payload->>'workId', 'uuid') THEN (p_payload->>'workId')::uuid END
    UNION
    SELECT i.work_id FROM work_inputs i WHERE i.tenant_id = p_tenant
      AND i.id = CASE WHEN pg_input_is_valid(p_payload->>'workInputId', 'uuid') THEN (p_payload->>'workInputId')::uuid END
    UNION
    SELECT coalesce(r.work_id, a.work_id) FROM workflow_steps s
      JOIN workflow_runs r ON r.tenant_id = s.tenant_id AND r.id = s.workflow_run_id
      LEFT JOIN domain_actions a ON a.tenant_id = s.tenant_id AND a.id = s.domain_action_id
      WHERE s.tenant_id = p_tenant
        AND s.id = CASE WHEN pg_input_is_valid(p_payload->>'workflowStepId', 'uuid') THEN (p_payload->>'workflowStepId')::uuid END
    UNION
    SELECT a.work_id FROM domain_actions a WHERE a.tenant_id = p_tenant
      AND a.id = CASE WHEN pg_input_is_valid(p_payload->>'domainActionId', 'uuid') THEN (p_payload->>'domainActionId')::uuid END
  )
  SELECT CASE WHEN count(*) = 1 THEN min(w.id::text)::uuid END
  FROM candidates c JOIN works w ON w.tenant_id = p_tenant AND w.id = c.work_id
$$;

CREATE FUNCTION finnor_os.execution_instance_serves(p_instance text, p_contract text, p_capability text, p_class text)
RETURNS boolean LANGUAGE sql STABLE SET search_path = pg_catalog, finnor_os AS $$
  SELECT EXISTS (
    SELECT 1 FROM execution_runtime_instances i
    JOIN execution_artifact_contracts a ON a.artifact_digest = i.artifact_digest AND a.contract_id = p_contract
    WHERE i.instance_id = p_instance AND i.expires_at > statement_timestamp()
      AND i.launch_receipt->>'runtimeKind' = CASE WHEN p_capability = 'produce' THEN 'producer' ELSE 'worker' END
      AND (i.launch_receipt->>'workloadClass') IS NOT DISTINCT FROM p_class
      AND p_capability = ANY(a.capabilities)
      AND NOT EXISTS (SELECT 1 FROM execution_artifact_retirements r WHERE r.artifact_digest = i.artifact_digest)
  )
$$;

CREATE FUNCTION finnor_os.execution_job_claimable(
  p_contract text, p_type text, p_instance text, p_attempts integer, p_payload jsonb, p_tenant uuid, p_class text
) RETURNS boolean LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, finnor_os AS $$
DECLARE active execution_release_policy%ROWTYPE;
BEGIN
  IF p_contract IS NULL THEN
    SELECT * INTO STRICT active FROM execution_release_policy WHERE singleton;
    RETURN NOT active.require_adopted_jobs OR (
      execution_job_work(p_tenant, p_payload) IS NULL AND NOT EXISTS (
        SELECT 1 FROM execution_contract_set_members m JOIN execution_contracts c ON c.id = m.contract_id
        WHERE m.set_id = active.intake_set_id AND c.job_type = p_type
      ));
  END IF;
  RETURN p_instance IS NOT DISTINCT FROM current_setting('finnor.execution_instance_id', true)
    AND execution_instance_serves(p_instance, p_contract, CASE WHEN p_attempts = 0 THEN 'execute' ELSE 'continue' END, p_class)
    AND execution_instance_serves(p_instance, p_contract, 'finish', p_class)
    AND execution_instance_serves(p_instance, p_contract, 'result', p_class);
END $$;

CREATE FUNCTION finnor_os.execution_accept_job() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, finnor_os AS $$
DECLARE
  active execution_release_policy%ROWTYPE;
  prior jobs%ROWTYPE;
  work_set text;
  selected_set text;
  route execution_contracts%ROWTYPE;
  v_instance_id text := current_setting('finnor.execution_instance_id', true);
BEGIN
  SELECT * INTO STRICT active FROM execution_release_policy WHERE singleton FOR SHARE;
  IF NEW.idempotency_key IS NOT NULL THEN
    IF active.require_adopted_jobs THEN
      PERFORM pg_advisory_xact_lock(hashtextextended('execution-accept:' || NEW.idempotency_key, 0));
    END IF;
    SELECT * INTO prior FROM jobs WHERE idempotency_key = NEW.idempotency_key;
    IF FOUND THEN
      IF (active.require_adopted_jobs OR prior.execution_contract_id IS NOT NULL)
        AND ROW(prior.tenant_id,prior.type,prior.payload,prior.protocol_version,prior.lane,prior.priority)
          IS DISTINCT FROM ROW(NEW.tenant_id,NEW.type,NEW.payload,NEW.protocol_version,NEW.lane,NEW.priority) THEN
        RAISE EXCEPTION 'JOB_ACCEPTANCE_IDEMPOTENCY_CONFLICT';
      END IF;
      NEW.execution_contract_id := prior.execution_contract_id;
      NEW.execution_contract_set_id := prior.execution_contract_set_id;
      NEW.original_work_id := prior.original_work_id;
      NEW.accepted_payload_digest := prior.accepted_payload_digest;
      NEW.contract_provenance := prior.contract_provenance;
      NEW.execution_adoption_receipt := prior.execution_adoption_receipt;
      NEW.retry_safety := prior.retry_safety;
      RETURN NEW;
    END IF;
  END IF;
  NEW.execution_contract_id := NULL;
  NEW.execution_contract_set_id := NULL;
  NEW.original_work_id := NULL;
  NEW.accepted_payload_digest := NULL;
  NEW.contract_provenance := 'legacy_unknown';
  NEW.execution_adoption_receipt := NULL;
  IF NOT active.require_adopted_jobs THEN RETURN NEW; END IF;

  NEW.original_work_id := execution_job_work(NEW.tenant_id, NEW.payload);
  SELECT b.contract_set_id INTO work_set FROM work_execution_contract_bindings b
    WHERE b.tenant_id = NEW.tenant_id AND b.work_id = NEW.original_work_id;
  selected_set := coalesce(work_set, active.intake_set_id);
  SELECT c.* INTO route FROM execution_contract_set_members m JOIN execution_contracts c ON c.id = m.contract_id
    WHERE m.set_id = selected_set AND c.job_type = NEW.type AND c.protocol_version = NEW.protocol_version;
  IF NOT FOUND THEN
    IF NEW.original_work_id IS NOT NULL OR EXISTS (
      SELECT 1 FROM execution_contract_set_members m JOIN execution_contracts c ON c.id = m.contract_id
      WHERE m.set_id = selected_set AND c.job_type = NEW.type
    ) THEN RAISE EXCEPTION 'EXECUTION_ACCEPTANCE_ROUTE_UNAVAILABLE'; END IF;
    RETURN NEW;
  END IF;
  IF NOT (
    execution_instance_serves(v_instance_id, route.id, 'produce', NULL)
    AND EXISTS (SELECT 1 FROM execution_runtime_instances i
                WHERE i.instance_id = v_instance_id AND i.artifact_digest = active.producer_artifact_digest)
  ) AND NOT (
    work_set IS NOT NULL AND EXISTS (
      SELECT 1 FROM job_delivery_attempts d JOIN jobs j ON j.id = d.job_id
      WHERE d.id::text = current_setting('app.job_delivery_attempt_id', true)
        AND d.claim_token::text = current_setting('app.job_claim_token', true)
        AND d.claim_fence::text = current_setting('app.job_claim_fence', true)
        AND d.finished_at IS NULL AND d.worker_id = v_instance_id
        AND j.tenant_id = NEW.tenant_id AND j.original_work_id = NEW.original_work_id
        AND j.execution_contract_set_id = work_set AND j.status = 'running' AND j.lease_expires_at > clock_timestamp()
        AND (j.claim_token, j.claim_fence, j.lease_owner) = (d.claim_token, d.claim_fence, d.worker_id)
        AND execution_instance_serves(v_instance_id, route.id, 'continue', j.workload_class)
    )
  ) THEN
    RAISE EXCEPTION 'EXECUTION_PRODUCER_NOT_QUALIFIED';
  END IF;
  IF NEW.original_work_id IS NOT NULL AND work_set IS NULL THEN
    INSERT INTO work_execution_contract_bindings(tenant_id, work_id, contract_set_id, provenance)
    VALUES (NEW.tenant_id, NEW.original_work_id, selected_set, 'accepted')
    ON CONFLICT DO NOTHING;
    IF NOT EXISTS (SELECT 1 FROM work_execution_contract_bindings b
      WHERE b.tenant_id = NEW.tenant_id AND b.work_id = NEW.original_work_id AND b.contract_set_id = selected_set) THEN
      RAISE EXCEPTION 'EXECUTION_ACCEPTANCE_PARENT_CONFLICT';
    END IF;
  END IF;
  NEW.execution_contract_set_id := selected_set;
  NEW.execution_contract_id := route.id;
  NEW.retry_safety := route.retry_safety;
  NEW.accepted_payload_digest := 'sha256:' || encode(sha256(convert_to(NEW.payload::text, 'UTF8')), 'hex');
  NEW.contract_provenance := 'accepted';
  RETURN NEW;
END $$;
CREATE TRIGGER jobs_execution_acceptance BEFORE INSERT ON finnor_os.jobs
  FOR EACH ROW EXECUTE FUNCTION finnor_os.execution_accept_job();

CREATE FUNCTION finnor_os.execution_pin_job() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, finnor_os AS $$
DECLARE route execution_contracts%ROWTYPE;
BEGIN
  IF OLD.execution_contract_id IS NULL AND NEW.execution_contract_id IS NOT NULL THEN
    IF NOT pg_has_role(session_user, current_user, 'MEMBER') OR NEW.contract_provenance <> 'legacy_adopted'
      OR NEW.execution_adoption_receipt->>'schema' IS DISTINCT FROM 'finnor.legacy-execution-adoption.v1' THEN
      RAISE EXCEPTION 'EXECUTION_ADOPTION_AUTHORITY_REQUIRED';
    END IF;
    SELECT * INTO STRICT route FROM execution_contracts WHERE id = NEW.execution_contract_id;
    IF OLD.retry_safety <> route.retry_safety AND (OLD.attempts <> 0 OR OLD.claim_fence <> 0
       OR EXISTS (SELECT 1 FROM job_delivery_attempts d WHERE d.job_id = OLD.id)) THEN
      RAISE EXCEPTION 'EXECUTION_ADOPTION_CANNOT_REINTERPRET_CLAIMED_DELIVERY';
    END IF;
    NEW.original_work_id := execution_job_work(NEW.tenant_id, NEW.payload);
    IF NEW.original_work_id IS NOT NULL AND NOT EXISTS (
      SELECT 1 FROM work_execution_contract_bindings b
      WHERE b.tenant_id = NEW.tenant_id AND b.work_id = NEW.original_work_id AND b.contract_set_id = NEW.execution_contract_set_id
    ) THEN RAISE EXCEPTION 'EXECUTION_ADOPTION_PARENT_CONFLICT'; END IF;
    NEW.retry_safety := route.retry_safety;
    NEW.accepted_payload_digest := 'sha256:' || encode(sha256(convert_to(NEW.payload::text, 'UTF8')), 'hex');
  ELSIF OLD.execution_contract_id IS NULL THEN
    IF ROW(OLD.original_work_id,OLD.accepted_payload_digest,OLD.execution_adoption_receipt)
       IS DISTINCT FROM ROW(NEW.original_work_id,NEW.accepted_payload_digest,NEW.execution_adoption_receipt) THEN
      RAISE EXCEPTION 'EXECUTION_ACCEPTANCE_IMMUTABLE';
    END IF;
  ELSIF
    ROW(OLD.execution_contract_id,OLD.execution_contract_set_id,OLD.original_work_id,OLD.contract_provenance,
        OLD.accepted_payload_digest,OLD.execution_adoption_receipt,OLD.tenant_id,OLD.type,OLD.payload,
        OLD.idempotency_key,OLD.protocol_version,OLD.retry_safety,OLD.accepted_at) IS DISTINCT FROM
    ROW(NEW.execution_contract_id,NEW.execution_contract_set_id,NEW.original_work_id,NEW.contract_provenance,
        NEW.accepted_payload_digest,NEW.execution_adoption_receipt,NEW.tenant_id,NEW.type,NEW.payload,
        NEW.idempotency_key,NEW.protocol_version,NEW.retry_safety,NEW.accepted_at) THEN
    RAISE EXCEPTION 'EXECUTION_ACCEPTANCE_IMMUTABLE';
  END IF;
  IF NEW.status = 'running' AND OLD.claim_fence IS DISTINCT FROM NEW.claim_fence THEN
    PERFORM 1 FROM execution_release_policy WHERE singleton FOR SHARE;
    IF NOT execution_job_claimable(NEW.execution_contract_id, NEW.type, NEW.lease_owner,
        OLD.attempts, NEW.payload, NEW.tenant_id, NEW.workload_class) THEN
      RAISE EXCEPTION 'EXECUTION_WORKER_NOT_QUALIFIED';
    END IF;
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER jobs_execution_custody BEFORE UPDATE ON finnor_os.jobs
  FOR EACH ROW EXECUTE FUNCTION finnor_os.execution_pin_job();

CREATE FUNCTION finnor_os.execution_pin_delivery_artifact() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, finnor_os AS $$
DECLARE owner jobs%ROWTYPE;
BEGIN
  SELECT * INTO STRICT owner FROM jobs WHERE id = NEW.job_id;
  NEW.execution_artifact_digest := NULL;
  IF owner.execution_contract_id IS NOT NULL THEN
    IF ROW(owner.tenant_id,owner.claim_token,owner.claim_fence,owner.lease_owner,owner.protocol_version,owner.retry_safety)
       IS DISTINCT FROM ROW(NEW.tenant_id,NEW.claim_token,NEW.claim_fence,NEW.worker_id,NEW.protocol_version,NEW.retry_safety)
      OR owner.status <> 'running' OR owner.lease_expires_at IS NULL OR owner.lease_expires_at <= clock_timestamp()
      OR NOT execution_job_claimable(owner.execution_contract_id, owner.type, NEW.worker_id,
          owner.attempts - 1, owner.payload, owner.tenant_id, owner.workload_class) THEN
      RAISE EXCEPTION 'EXECUTION_WORKER_NOT_QUALIFIED';
    END IF;
    SELECT artifact_digest INTO STRICT NEW.execution_artifact_digest
    FROM execution_runtime_instances WHERE instance_id = NEW.worker_id;
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER delivery_execution_artifact BEFORE INSERT ON finnor_os.job_delivery_attempts
  FOR EACH ROW EXECUTE FUNCTION finnor_os.execution_pin_delivery_artifact();
CREATE TRIGGER delivery_execution_artifact_immutable BEFORE UPDATE OF execution_artifact_digest ON finnor_os.job_delivery_attempts
  FOR EACH ROW WHEN (OLD.execution_artifact_digest IS DISTINCT FROM NEW.execution_artifact_digest)
  EXECUTE FUNCTION finnor_os.execution_evidence_immutable();

REVOKE ALL ON FUNCTION finnor_os.execution_job_work(uuid, jsonb),
  finnor_os.execution_instance_serves(text,text,text,text),
  finnor_os.execution_job_claimable(text,text,text,integer,jsonb,uuid,text),
  finnor_os.execution_accept_job(), finnor_os.execution_pin_job(),
  finnor_os.execution_pin_delivery_artifact(), finnor_os.execution_set_route_insert(),
  finnor_os.execution_evidence_immutable() FROM PUBLIC, finnor_app, finnor_worker;
GRANT EXECUTE ON FUNCTION finnor_os.execution_job_claimable(text,text,text,integer,jsonb,uuid,text) TO finnor_worker;

-- Current materialization for read-only compute advice. No inference or spending rights.
CREATE TABLE IF NOT EXISTS finnor_os.mission_compute_observations (
  tenant_id uuid NOT NULL,
  work_id uuid NOT NULL,
  work_input_id uuid NOT NULL,
  document jsonb NOT NULL CHECK (jsonb_typeof(document)='object' AND octet_length(document::text)<=131072),
  PRIMARY KEY(tenant_id,work_input_id),
  FOREIGN KEY(tenant_id,work_id) REFERENCES finnor_os.works(tenant_id,id),
  FOREIGN KEY(tenant_id,work_input_id) REFERENCES finnor_os.work_inputs(tenant_id,id)
);
ALTER TABLE finnor_os.mission_compute_observations ENABLE ROW LEVEL SECURITY;
ALTER TABLE finnor_os.mission_compute_observations FORCE ROW LEVEL SECURITY;
REVOKE ALL ON finnor_os.mission_compute_observations FROM PUBLIC, finnor_app, finnor_worker;
GRANT SELECT ON finnor_os.mission_compute_observations TO finnor_app, finnor_worker;
DO $owner$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_policies WHERE schemaname='finnor_os' AND
    tablename='mission_compute_observations' AND policyname='tenant_read') THEN
    CREATE POLICY tenant_read ON finnor_os.mission_compute_observations FOR SELECT
      USING(tenant_id=finnor_os.request_tenant_id());
  END IF;
END
$owner$;

-- Provision a dedicated login per independent issuer. Its only write access
-- is EXECUTE on the function below, granted separately by the administrator.
-- A tenant GUC or SET ROLE alone must never confer publisher status.
CREATE TABLE finnor_os.mission_compute_publishers (
  tenant_id uuid NOT NULL REFERENCES finnor_os.tenants(id),
  login_oid oid NOT NULL,
  login_name name NOT NULL,
  PRIMARY KEY (tenant_id,login_oid)
);
CREATE TABLE finnor_os.mission_compute_history (
  tenant_id uuid NOT NULL,
  work_id uuid NOT NULL,
  work_input_id uuid NOT NULL,
  revision integer NOT NULL,
  issued_ms bigint NOT NULL,
  published_by name NOT NULL,
  accepted_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  document jsonb NOT NULL CHECK (octet_length(document::text)<=131072),
  PRIMARY KEY(tenant_id,work_input_id,revision,issued_ms),
  FOREIGN KEY(tenant_id,work_id) REFERENCES finnor_os.works(tenant_id,id),
  FOREIGN KEY(tenant_id,work_input_id) REFERENCES finnor_os.work_inputs(tenant_id,id)
);
REVOKE ALL ON finnor_os.mission_compute_history, finnor_os.mission_compute_publishers
  FROM PUBLIC, finnor_app, finnor_worker;
ALTER TABLE finnor_os.mission_compute_history ENABLE ROW LEVEL SECURITY;
ALTER TABLE finnor_os.mission_compute_history FORCE ROW LEVEL SECURITY;
ALTER TABLE finnor_os.mission_compute_publishers ENABLE ROW LEVEL SECURITY;
ALTER TABLE finnor_os.mission_compute_publishers FORCE ROW LEVEL SECURITY;

-- The reader independently validates Ed25519, the live scope, policy and
-- pricebook at use time. A malformed newer observation never revives an old one.
CREATE FUNCTION finnor_os.publish_mission_compute_observation(envelope jsonb)
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $publish$
DECLARE
  body jsonb := envelope->'body';
  scope jsonb := body->'scope';
  tenant uuid := (scope->>'tenantId')::uuid;
  subject uuid := (scope->>'workId')::uuid;
  input_id uuid := (scope->>'workInputId')::uuid;
  rev integer := (scope->>'revision')::integer;
  issued bigint := (body->>'issuedAt')::bigint;
  prior jsonb;
  now_ms bigint;
BEGIN
  PERFORM 1 FROM finnor_os.mission_compute_publishers p
    JOIN pg_catalog.pg_roles r ON r.oid=p.login_oid AND r.rolname=p.login_name
    WHERE p.tenant_id=tenant AND r.rolname=session_user AND r.rolcanlogin
      AND r.rolname NOT IN ('finnor_app','finnor_worker') FOR SHARE OF p;
  IF NOT FOUND THEN RAISE EXCEPTION 'COMPUTE_PUBLISHER_DENIED' USING ERRCODE='42501'; END IF;
  IF (octet_length(envelope::text)<=131072 AND jsonb_typeof(envelope->'signature')='string'
      AND body->>'schema'='centropy.compute.assessment.v1' AND body->>'purpose'='mission_investigation'
      AND issued>0 AND rev>0) IS NOT TRUE THEN RAISE EXCEPTION 'COMPUTE_BAD_ENVELOPE'; END IF;
  -- Same lock order as the native controller. A publication never mutates
  -- a Work revision, consumes an attempt or changes evidence eligibility.
  PERFORM 1 FROM finnor_os.work_objective_loops l WHERE l.tenant_id=tenant AND l.work_id=subject
    AND l.id=(scope->>'objectiveLoopId')::uuid AND l.revision=(scope->>'generation')::int
    AND l.success_condition#>>'{economic,workInputId}'=input_id::text
    AND l.state IN ('continue','waiting','awaiting_approval') AND l.deadline_at>clock_timestamp() FOR SHARE;
  IF NOT FOUND THEN RAISE EXCEPTION 'COMPUTE_STALE_LOOP'; END IF;
  PERFORM 1 FROM finnor_os.works w WHERE w.tenant_id=tenant AND w.id=subject
    AND coalesce(w.current_owner_id,w.created_by)=(scope->>'principalId')::uuid FOR UPDATE;
  IF NOT FOUND OR finnor_os.current_work_input_id(tenant,subject) IS DISTINCT FROM input_id
    THEN RAISE EXCEPTION 'COMPUTE_STALE_WORK'; END IF;
  PERFORM 1 FROM finnor_os.work_mandate_watches w WHERE w.tenant_id=tenant AND w.work_id=subject
    AND w.revision=rev AND NOT w.dirty FOR SHARE;
  IF NOT FOUND THEN RAISE EXCEPTION 'COMPUTE_STALE_REVISION'; END IF;
  now_ms := floor(extract(epoch FROM clock_timestamp())*1000)::bigint;
  IF (issued<=now_ms AND (body->>'expiresAt')::bigint>now_ms) IS NOT TRUE
    THEN RAISE EXCEPTION 'COMPUTE_STALE_TIME'; END IF;
  SELECT document INTO prior FROM finnor_os.mission_compute_observations
    WHERE tenant_id=tenant AND work_input_id=input_id FOR UPDATE;
  IF FOUND THEN
    IF prior=envelope THEN RETURN false; END IF;
    IF (rev,issued)<=((prior#>>'{body,scope,revision}')::integer,(prior#>>'{body,issuedAt}')::bigint)
      THEN RAISE EXCEPTION 'COMPUTE_CONFLICT'; END IF;
  END IF;
  INSERT INTO finnor_os.mission_compute_history(tenant_id,work_id,work_input_id,revision,issued_ms,published_by,document)
    VALUES(tenant,subject,input_id,rev,issued,session_user,envelope);
  INSERT INTO finnor_os.mission_compute_observations(tenant_id,work_id,work_input_id,document)
    VALUES(tenant,subject,input_id,envelope) ON CONFLICT (tenant_id,work_input_id)
    DO UPDATE SET document=excluded.document;
  RETURN true;
END
$publish$;
REVOKE ALL ON FUNCTION finnor_os.publish_mission_compute_observation(jsonb) FROM PUBLIC, finnor_app, finnor_worker;

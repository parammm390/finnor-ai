-- Candidate discovery follows the existing retention predicate. These indexes
-- carry no new deletion authority and retain all historical payload matching.
CREATE INDEX calls_pending_retention_idx
  ON finnor_os.calls(tenant_id,created_at,id)
  WHERE transcript IS NOT NULL OR from_number IS NOT NULL OR to_number IS NOT NULL
     OR recording_url IS NOT NULL OR raw <> '{}'::jsonb;

CREATE INDEX computer_artifacts_pending_retention_idx
  ON finnor_os.computer_artifacts(tenant_id,created_at,id)
  WHERE content IS NOT NULL OR storage_ref IS NOT NULL;

CREATE INDEX jobs_completed_payload_retention_idx
  ON finnor_os.jobs((payload->>'tenantId'),completed_at,id)
  WHERE status='completed';

CREATE INDEX data_retention_active_holds_idx
  ON finnor_os.data_retention_holds(tenant_id,resource_type,resource_id)
  WHERE released_at IS NULL;

-- The referenced job stays alive even when the referencing record is private to
-- an employee. Index all currently unindexed recovery-reference probes; existing
-- wake-claim, delivery-attempt and legacy-disposition keys already cover theirs.
CREATE INDEX compute_resource_leases_retention_job_idx
  ON finnor_os.compute_resource_leases(job_id) WHERE job_id IS NOT NULL;
CREATE INDEX p3_requests_retention_job_idx
  ON finnor_os.p3_requests(job_id) WHERE job_id IS NOT NULL;
CREATE INDEX p3_resource_intents_retention_job_idx
  ON finnor_os.p3_resource_intents(job_id);
CREATE INDEX capability_runs_retention_job_idx
  ON finnor_os.capability_runs(job_id) WHERE job_id IS NOT NULL;

-- A tenant worker must not gain SELECT on another employee's private recovery
-- records to discover this boundary. The helper reveals only retention refusal
-- for a job already bound to the exact current tenant. Unknown/mismatched jobs
-- fail closed. PostgreSQL's FKs remain the independent last barrier if a new
-- referencing owner is added or a reference races this transaction.
CREATE FUNCTION finnor_os.retention_job_is_referenced(p_tenant uuid,p_job uuid)
RETURNS boolean LANGUAGE plpgsql STABLE SECURITY DEFINER
SET search_path=pg_catalog,finnor_os SET row_security=off AS $$
BEGIN
  IF p_tenant IS DISTINCT FROM finnor_os.request_tenant_id() THEN
    RAISE EXCEPTION 'retention tenant mismatch';
  END IF;
  IF NOT EXISTS(SELECT 1 FROM finnor_os.jobs j WHERE j.id=p_job
    AND j.payload->>'tenantId'=p_tenant::text
    AND (j.tenant_id IS NULL OR j.tenant_id=p_tenant)) THEN
    RETURN true;
  END IF;
  RETURN EXISTS(SELECT 1 FROM finnor_os.work_wake_claims r WHERE r.job_id=p_job)
    OR EXISTS(SELECT 1 FROM finnor_os.job_delivery_attempts r WHERE r.job_id=p_job)
    OR EXISTS(SELECT 1 FROM finnor_os.compute_resource_leases r WHERE r.job_id=p_job)
    OR EXISTS(SELECT 1 FROM finnor_os.p3_requests r WHERE r.job_id=p_job)
    OR EXISTS(SELECT 1 FROM finnor_os.p3_resource_intents r WHERE r.job_id=p_job)
    OR EXISTS(SELECT 1 FROM finnor_os.capability_runs r WHERE r.job_id=p_job)
    OR EXISTS(SELECT 1 FROM finnor_os.legacy_provider_job_retirement_dispositions r WHERE r.job_id=p_job);
END $$;
REVOKE ALL ON FUNCTION finnor_os.retention_job_is_referenced(uuid,uuid) FROM PUBLIC,finnor_app,finnor_worker;
GRANT EXECUTE ON FUNCTION finnor_os.retention_job_is_referenced(uuid,uuid) TO finnor_app,finnor_worker;

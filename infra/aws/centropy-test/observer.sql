-- Disposable reference DDL. The release migration is owned by LEAD.
-- The independent observer publishes a current signed assessment per input.
-- Only the isolated admin fixture writes in local tests. Runtime roles cannot.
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

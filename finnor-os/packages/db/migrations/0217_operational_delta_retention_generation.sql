-- A deletion of a retained delta must invalidate every gateway's cached replay
-- interval, including when DELETE removes a middle row and min(seq) is unchanged.
-- The revision is advanced transactionally with the DELETE, not by NOTIFY.
CREATE TABLE finnor_os.operational_delta_retention_revision (
  tenant_id uuid PRIMARY KEY REFERENCES finnor_os.tenants(id) ON DELETE CASCADE,
  revision bigint NOT NULL DEFAULT 0 CHECK (revision >= 0)
);
ALTER TABLE finnor_os.operational_delta_retention_revision ENABLE ROW LEVEL SECURITY;
CREATE POLICY operational_delta_retention_revision_read
  ON finnor_os.operational_delta_retention_revision
  FOR SELECT TO finnor_app
  USING (tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid);
GRANT SELECT ON finnor_os.operational_delta_retention_revision TO finnor_app;

CREATE FUNCTION finnor_os.bump_operational_delta_retention_revision()
RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, finnor_os
AS $$
BEGIN
  INSERT INTO finnor_os.operational_delta_retention_revision(tenant_id, revision)
    SELECT DISTINCT tenant_id, 1 FROM deleted_deltas
    ON CONFLICT (tenant_id) DO UPDATE
      SET revision = finnor_os.operational_delta_retention_revision.revision + 1;
  RETURN NULL;
END
$$;
REVOKE ALL ON FUNCTION finnor_os.bump_operational_delta_retention_revision() FROM PUBLIC;
CREATE TRIGGER operational_delta_retention_revision_delete
  AFTER DELETE ON finnor_os.operational_deltas
  REFERENCING OLD TABLE AS deleted_deltas
  FOR EACH STATEMENT EXECUTE FUNCTION finnor_os.bump_operational_delta_retention_revision();

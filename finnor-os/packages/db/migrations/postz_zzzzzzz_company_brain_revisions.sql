CREATE TABLE finnor_os.company_brain_graph_heads (
  tenant_id uuid NOT NULL REFERENCES finnor_os.tenants(id) ON DELETE CASCADE,
  subject text NOT NULL,
  projection_key text NOT NULL,
  revision text NOT NULL CHECK (revision ~ '^[0-9a-f]{64}$'),
  manifest text NOT NULL,
  PRIMARY KEY (tenant_id, subject, projection_key)
);

CREATE TABLE finnor_os.company_brain_graph_fragments (
  tenant_id uuid NOT NULL,
  subject text NOT NULL,
  projection_key text NOT NULL,
  fragment_key text NOT NULL,
  fingerprint text NOT NULL CHECK (fingerprint ~ '^[0-9a-f]{64}$'),
  body text NOT NULL,
  dependencies text[] NOT NULL,
  PRIMARY KEY (tenant_id, subject, projection_key, fragment_key),
  FOREIGN KEY (tenant_id, subject, projection_key)
    REFERENCES finnor_os.company_brain_graph_heads(tenant_id, subject, projection_key)
    ON DELETE CASCADE DEFERRABLE INITIALLY DEFERRED
);

CREATE INDEX company_brain_graph_reverse_dependencies
  ON finnor_os.company_brain_graph_fragments USING gin (dependencies);

DO $policy$
DECLARE relation text;
BEGIN
  FOREACH relation IN ARRAY ARRAY['company_brain_graph_heads', 'company_brain_graph_fragments'] LOOP
    EXECUTE format('ALTER TABLE finnor_os.%I ENABLE ROW LEVEL SECURITY', relation);
    EXECUTE format('ALTER TABLE finnor_os.%I FORCE ROW LEVEL SECURITY', relation);
    EXECUTE format($sql$ CREATE POLICY projection_owner ON finnor_os.%I
      USING (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid
        AND subject = current_setting('app.user_id', true)) $sql$, relation);
    EXECUTE format('REVOKE ALL ON finnor_os.%I FROM PUBLIC', relation);
    EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON finnor_os.%I TO finnor_app', relation);
  END LOOP;
END $policy$;

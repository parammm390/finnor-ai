-- Keys and irreversible revocations are provisioned by the tenant's trusted
-- administrator, never by the Work writer. A key has one purpose and matter.
CREATE TABLE finnor_os.commercial_signers (
  tenant_id uuid NOT NULL,
  key_id uuid NOT NULL,
  principal_id uuid NOT NULL,
  work_id uuid NOT NULL,
  evidence_work_id uuid NOT NULL CHECK (evidence_work_id<>work_id),
  entity_id uuid NOT NULL,
  kind text NOT NULL CHECK (kind IN ('mandate','custodian','register','seller','lender')),
  owner_id uuid NOT NULL CHECK (owner_id<>principal_id),
  public_key bytea NOT NULL CHECK (octet_length(public_key)=32),
  valid_from timestamptz NOT NULL DEFAULT clock_timestamp(),
  valid_until timestamptz NOT NULL CHECK (valid_until>valid_from),
  PRIMARY KEY (tenant_id,key_id),
  UNIQUE (tenant_id,work_id,owner_id),
  UNIQUE (tenant_id,work_id,public_key),
  UNIQUE (tenant_id,work_id,kind,key_id),
  FOREIGN KEY (tenant_id,principal_id) REFERENCES finnor_os.users(tenant_id,id),
  FOREIGN KEY (tenant_id,work_id) REFERENCES finnor_os.works(tenant_id,id),
  FOREIGN KEY (tenant_id,evidence_work_id) REFERENCES finnor_os.works(tenant_id,id),
  FOREIGN KEY (tenant_id,entity_id) REFERENCES finnor_os.external_organizations(tenant_id,id)
);
CREATE TABLE finnor_os.commercial_revocations (
  tenant_id uuid NOT NULL,
  key_id uuid NOT NULL,
  revoked_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (tenant_id,key_id),
  FOREIGN KEY (tenant_id,key_id) REFERENCES finnor_os.commercial_signers(tenant_id,key_id)
);
CREATE TABLE finnor_os.commercial_records (
  tenant_id uuid NOT NULL,
  work_id uuid NOT NULL,
  kind text NOT NULL,
  revision int NOT NULL CHECK (revision>0),
  key_id uuid NOT NULL,
  envelope jsonb NOT NULL CHECK (octet_length(envelope::text)<=98304),
  pins jsonb CHECK (octet_length(pins::text)<=16384),
  authority_decision_id uuid NOT NULL UNIQUE REFERENCES finnor_os.authority_decisions(id),
  recorded_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (tenant_id,work_id,kind,revision),
  FOREIGN KEY (tenant_id,work_id,kind,key_id) REFERENCES finnor_os.commercial_signers(tenant_id,work_id,kind,key_id)
);
CREATE INDEX commercial_evidence_lookup ON finnor_os.commercial_signers(tenant_id,principal_id,evidence_work_id,kind);
DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['commercial_signers','commercial_revocations','commercial_records'] LOOP
    EXECUTE format('ALTER TABLE finnor_os.%I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE finnor_os.%I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format('CREATE POLICY tenant_isolation ON finnor_os.%I USING (tenant_id=(SELECT finnor_os.request_tenant_id())) WITH CHECK (tenant_id=(SELECT finnor_os.request_tenant_id()))', t);
    EXECUTE format('CREATE TRIGGER immutable_record BEFORE UPDATE OR DELETE ON finnor_os.%I FOR EACH ROW EXECUTE FUNCTION finnor_os.reject_ic_history_mutation()', t);
    EXECUTE format('REVOKE ALL ON finnor_os.%I FROM PUBLIC,finnor_app', t);
    EXECUTE format('GRANT SELECT ON finnor_os.%I TO finnor_app', t);
  END LOOP;
END $$;
GRANT INSERT ON finnor_os.commercial_records TO finnor_app;

CREATE FUNCTION finnor_os.guard_commercial_append() RETURNS trigger
LANGUAGE plpgsql SET search_path=pg_catalog,finnor_os AS $$
DECLARE k finnor_os.commercial_signers%ROWTYPE;
BEGIN
  SELECT * INTO STRICT k FROM finnor_os.commercial_signers
    WHERE tenant_id=NEW.tenant_id AND key_id=NEW.key_id;
  PERFORM pg_advisory_xact_lock(hashtextextended('commercial:' || k.work_id::text,0));
  IF TG_TABLE_NAME='commercial_revocations' THEN RETURN NEW; END IF;
  IF clock_timestamp() NOT BETWEEN k.valid_from AND k.valid_until
     OR EXISTS (SELECT 1 FROM finnor_os.commercial_revocations
       WHERE tenant_id=k.tenant_id AND key_id=k.key_id)
     OR NOT EXISTS (SELECT 1 FROM finnor_os.authority_decisions d
       WHERE d.id=NEW.authority_decision_id AND d.tenant_id=k.tenant_id AND d.employee_id=k.principal_id
         AND d.operation='durable_operation' AND d.capability='private_equity:record_commercial_financing'
         AND d.work_id=CASE WHEN k.kind IN ('custodian','register') THEN k.evidence_work_id ELSE k.work_id END
         AND d.outcome='allowed' AND d.reason_code='grant_allows'
         AND d.authority_revision=(NEW.envelope->'statement'->>'rightsRevision')::int) THEN
    RAISE EXCEPTION 'Commercial record requires current, scoped authority';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER guard_commercial_record BEFORE INSERT ON finnor_os.commercial_records
  FOR EACH ROW EXECUTE FUNCTION finnor_os.guard_commercial_append();
CREATE TRIGGER guard_commercial_revocation BEFORE INSERT ON finnor_os.commercial_revocations
  FOR EACH ROW EXECUTE FUNCTION finnor_os.guard_commercial_append();
REVOKE EXECUTE ON FUNCTION finnor_os.guard_commercial_append() FROM PUBLIC;

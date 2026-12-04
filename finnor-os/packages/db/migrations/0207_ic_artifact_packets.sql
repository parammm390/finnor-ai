CREATE TABLE finnor_os.pe_ic_packet_edits (
  tenant_id uuid NOT NULL,
  ic_case_id uuid NOT NULL,
  case_version integer NOT NULL CHECK (case_version > 0),
  id uuid NOT NULL,
  author_id uuid NOT NULL,
  basis_hash text NOT NULL CHECK (basis_hash ~ '^[0-9a-f]{64}$'),
  basis jsonb NOT NULL CHECK (octet_length(basis::text) <= 4096),
  edit jsonb NOT NULL CHECK (octet_length(edit::text) <= 65536),
  staged_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (tenant_id, ic_case_id, case_version, id),
  FOREIGN KEY (tenant_id, ic_case_id) REFERENCES finnor_os.pe_ic_cases(tenant_id, id),
  FOREIGN KEY (tenant_id, author_id) REFERENCES finnor_os.users(tenant_id, id)
);

CREATE TABLE finnor_os.pe_ic_artifact_packets (
  tenant_id uuid NOT NULL,
  ic_case_id uuid NOT NULL,
  case_version integer NOT NULL CHECK (case_version > 0),
  request_hash text NOT NULL CHECK (request_hash ~ '^[0-9a-f]{64}$'),
  workbook_document_id uuid NOT NULL,
  workbook_version_id uuid NOT NULL,
  deck_document_id uuid NOT NULL,
  deck_version_id uuid NOT NULL,
  prepared_by uuid NOT NULL,
  receipt jsonb NOT NULL CHECK (octet_length(receipt::text) <= 1048576),
  prepared_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (tenant_id, ic_case_id, case_version),
  UNIQUE (tenant_id, deck_version_id),
  FOREIGN KEY (tenant_id, ic_case_id) REFERENCES finnor_os.pe_ic_cases(tenant_id, id),
  FOREIGN KEY (tenant_id, workbook_document_id, workbook_version_id)
    REFERENCES finnor_os.document_versions(tenant_id, document_id, id),
  FOREIGN KEY (tenant_id, deck_document_id, deck_version_id)
    REFERENCES finnor_os.document_versions(tenant_id, document_id, id),
  FOREIGN KEY (tenant_id, prepared_by) REFERENCES finnor_os.users(tenant_id, id)
);

DO $$
DECLARE relation text;
BEGIN
  FOREACH relation IN ARRAY ARRAY['pe_ic_packet_edits', 'pe_ic_artifact_packets'] LOOP
    EXECUTE format('ALTER TABLE finnor_os.%I ENABLE ROW LEVEL SECURITY', relation);
    EXECUTE format('ALTER TABLE finnor_os.%I FORCE ROW LEVEL SECURITY', relation);
    EXECUTE format('CREATE POLICY tenant_scope ON finnor_os.%I USING (tenant_id = nullif(current_setting(''app.tenant_id'', true), '''')::uuid) WITH CHECK (tenant_id = nullif(current_setting(''app.tenant_id'', true), '''')::uuid)', relation);
    EXECUTE format('REVOKE ALL ON finnor_os.%I FROM PUBLIC, finnor_app, finnor_worker', relation);
    EXECUTE format('GRANT SELECT, INSERT ON finnor_os.%I TO finnor_app', relation);
    EXECUTE format('CREATE TRIGGER immutable_packet_history BEFORE UPDATE OR DELETE ON finnor_os.%I FOR EACH ROW EXECUTE FUNCTION finnor_os.reject_artifact_history_mutation()', relation);
  END LOOP;
END $$;

-- The existing governed IC selection can also run from a Work worker.
GRANT SELECT ON finnor_os.pe_ic_artifact_packets TO finnor_worker;

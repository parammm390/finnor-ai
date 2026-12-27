-- An owner can supply scoped facts or references, never post a finance assessment.
CREATE TABLE finnor_os.work_mandate_evidence (
  tenant_id uuid NOT NULL, work_id uuid NOT NULL, work_input_id uuid NOT NULL,
  revision integer NOT NULL, generation integer NOT NULL CHECK (generation > 0),
  sequence integer NOT NULL CHECK (sequence > 0), submitted_by uuid NOT NULL,
  recorded_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  body jsonb NOT NULL CHECK (octet_length(body::text)<=131072),
  PRIMARY KEY (tenant_id,work_id,sequence),
  FOREIGN KEY (tenant_id,work_id,revision) REFERENCES finnor_os.work_mandate_revisions(tenant_id,work_id,revision),
  FOREIGN KEY (tenant_id,work_input_id) REFERENCES finnor_os.work_inputs(tenant_id,id),
  FOREIGN KEY (tenant_id,submitted_by) REFERENCES finnor_os.users(tenant_id,id),
  CHECK (body @> jsonb_build_object('version',1,'workInputId',work_input_id))
);
ALTER TABLE finnor_os.work_mandate_evidence ENABLE ROW LEVEL SECURITY;
ALTER TABLE finnor_os.work_mandate_evidence FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_scope ON finnor_os.work_mandate_evidence
  USING (tenant_id=finnor_os.request_tenant_id()) WITH CHECK (tenant_id=finnor_os.request_tenant_id());
REVOKE ALL ON finnor_os.work_mandate_evidence FROM PUBLIC,finnor_app,finnor_worker;
GRANT SELECT ON finnor_os.work_mandate_evidence TO finnor_app,finnor_worker;
GRANT INSERT ON finnor_os.work_mandate_evidence TO finnor_app;
CREATE TRIGGER immutable_mandate_evidence BEFORE UPDATE OR DELETE ON finnor_os.work_mandate_evidence
  FOR EACH ROW EXECUTE FUNCTION finnor_os.economic_record_immutable();

CREATE FUNCTION finnor_os.signal_mandate_evidence() RETURNS trigger
LANGUAGE plpgsql SET search_path=pg_catalog AS $$
BEGIN
  UPDATE finnor_os.work_mandate_watches w SET dirty=true FROM finnor_os.work_mandate_revisions r
    WHERE w.tenant_id=NEW.tenant_id AND w.work_id=NEW.work_id AND w.revision=NEW.revision
      AND (r.tenant_id,r.work_id,r.revision)=(w.tenant_id,w.work_id,w.revision)
      AND r.work_input_id=NEW.work_input_id AND r.generation=NEW.generation AND r.owner_id=NEW.submitted_by;
  IF NOT FOUND THEN RAISE EXCEPTION 'No current mandate for evidence' USING ERRCODE='23514'; END IF;
  PERFORM pg_notify('finnor_scheduler_deadline','');
  RETURN NULL;
END $$;
REVOKE EXECUTE ON FUNCTION finnor_os.signal_mandate_evidence() FROM PUBLIC;
CREATE TRIGGER mandate_evidence AFTER INSERT ON finnor_os.work_mandate_evidence
  FOR EACH ROW EXECUTE FUNCTION finnor_os.signal_mandate_evidence();

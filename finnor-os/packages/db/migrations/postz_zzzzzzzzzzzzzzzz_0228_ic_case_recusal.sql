CREATE TABLE finnor_os.pe_ic_case_recusals (
  revision bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  tenant_id uuid NOT NULL,
  ic_case_id uuid NOT NULL,
  employee_id uuid NOT NULL,
  recused boolean NOT NULL,
  recorded_by uuid NOT NULL,
  authority_decision_id uuid NOT NULL REFERENCES finnor_os.authority_decisions(id),
  recorded_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  FOREIGN KEY (tenant_id,ic_case_id) REFERENCES finnor_os.pe_ic_cases(tenant_id,id),
  FOREIGN KEY (tenant_id,employee_id) REFERENCES finnor_os.users(tenant_id,id),
  FOREIGN KEY (tenant_id,recorded_by) REFERENCES finnor_os.users(tenant_id,id)
);
CREATE INDEX pe_ic_case_recusal_current ON finnor_os.pe_ic_case_recusals(tenant_id,ic_case_id,employee_id,revision DESC);
ALTER TABLE finnor_os.pe_ic_case_recusals ENABLE ROW LEVEL SECURITY;
ALTER TABLE finnor_os.pe_ic_case_recusals FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON finnor_os.pe_ic_case_recusals
  USING (tenant_id=(SELECT finnor_os.request_tenant_id()))
  WITH CHECK (tenant_id=(SELECT finnor_os.request_tenant_id()));
GRANT SELECT,INSERT ON finnor_os.pe_ic_case_recusals TO finnor_app;
REVOKE UPDATE,DELETE ON finnor_os.pe_ic_case_recusals FROM finnor_app;
CREATE TRIGGER immutable_ic_recusal BEFORE UPDATE OR DELETE ON finnor_os.pe_ic_case_recusals
  FOR EACH ROW EXECUTE FUNCTION finnor_os.reject_ic_history_mutation();

CREATE FUNCTION finnor_os.lock_ic_recusal_case() RETURNS trigger
LANGUAGE plpgsql SET search_path=pg_catalog,finnor_os AS $$
BEGIN
  PERFORM 1 FROM finnor_os.pe_ic_cases WHERE tenant_id=NEW.tenant_id AND id=NEW.ic_case_id FOR UPDATE;
  IF NOT EXISTS (SELECT 1 FROM finnor_os.authority_decisions d
     WHERE d.id=NEW.authority_decision_id AND d.tenant_id=NEW.tenant_id
       AND d.employee_id=NEW.recorded_by AND d.capability='ic:record_recusal' AND d.outcome='allowed'
       AND d.resource_type='pe_ic_case' AND d.resource_id=NEW.ic_case_id) THEN
    RAISE EXCEPTION 'IC recusal requires case-scoped authority';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER lock_ic_recusal_case BEFORE INSERT ON finnor_os.pe_ic_case_recusals
  FOR EACH ROW EXECUTE FUNCTION finnor_os.lock_ic_recusal_case();
CREATE TRIGGER pe_ic_recusal_case_version AFTER INSERT ON finnor_os.pe_ic_case_recusals
  FOR EACH ROW EXECUTE FUNCTION finnor_os.bump_ic_case_for_child();
REVOKE EXECUTE ON FUNCTION finnor_os.lock_ic_recusal_case() FROM PUBLIC;

CREATE OR REPLACE FUNCTION finnor_os.sync_ic_owner_authority() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,finnor_os AS $$
BEGIN
  IF NEW.legacy_role='owner' THEN
    INSERT INTO finnor_os.role_authority_grants(tenant_id,role_id,capability,resource_type,effect,max_risk,approval_required)
    SELECT NEW.tenant_id,NEW.id,capability,'pe_ic_case','allow','high',false
      FROM unnest(ARRAY['ic:configure_committee','ic:open_case','ic:open_voting','ic:close_voting','ic:waive_question',
        'ic:waive_condition','ic:finalize_decision','ic:record_vote','ic:record_recusal']) capability
    ON CONFLICT(role_id,capability,resource_type) DO NOTHING;
  END IF;
  RETURN NEW;
END $$;
INSERT INTO finnor_os.role_authority_grants(tenant_id,role_id,capability,resource_type,effect,max_risk,approval_required)
SELECT role.tenant_id,role.id,capability,'pe_ic_case','allow','high',false
FROM finnor_os.employee_roles role CROSS JOIN unnest(ARRAY['ic:record_vote','ic:record_recusal']) capability
WHERE role.legacy_role='owner'
ON CONFLICT(role_id,capability,resource_type) DO NOTHING;

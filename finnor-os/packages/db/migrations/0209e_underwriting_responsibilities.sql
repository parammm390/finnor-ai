CREATE TABLE finnor_os.underwriting_responsibilities (
  tenant_id uuid NOT NULL REFERENCES finnor_os.tenants(id),
  id uuid NOT NULL DEFAULT gen_random_uuid(),
  revision integer NOT NULL CHECK (revision > 0),
  state text NOT NULL CHECK (state IN ('active','paused','revoked')),
  PRIMARY KEY (tenant_id,id)
);

CREATE TABLE finnor_os.underwriting_responsibility_revisions (
  tenant_id uuid NOT NULL,
  responsibility_id uuid NOT NULL,
  revision integer NOT NULL CHECK (revision > 0),
  owner_id uuid NOT NULL REFERENCES finnor_os.users(id),
  investment_case_id uuid NOT NULL,
  model_id uuid NOT NULL,
  baseline_run_id uuid NOT NULL,
  deadline_seconds integer NOT NULL CHECK (deadline_seconds BETWEEN 60 AND 604800),
  trigger_kind text NOT NULL CHECK (trigger_kind = 'canonical_underwriting_input_cut'),
  verifier text NOT NULL CHECK (verifier = 'underwriting_replay_v1'),
  grant_mode text NOT NULL CHECK (grant_mode = 'owner_scoped_read_only'),
  pause_policy text NOT NULL CHECK (pause_policy = 'hold_until_original_deadline'),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (tenant_id,responsibility_id,revision),
  FOREIGN KEY (tenant_id,responsibility_id) REFERENCES finnor_os.underwriting_responsibilities(tenant_id,id),
  FOREIGN KEY (tenant_id,investment_case_id,model_id) REFERENCES finnor_os.underwriting_models(tenant_id,investment_case_id,id),
  FOREIGN KEY (tenant_id,investment_case_id,baseline_run_id) REFERENCES finnor_os.underwriting_runs(tenant_id,investment_case_id,id)
);

CREATE TABLE finnor_os.underwriting_obligations (
  tenant_id uuid NOT NULL,
  id uuid NOT NULL DEFAULT gen_random_uuid(),
  responsibility_id uuid NOT NULL,
  responsibility_revision integer NOT NULL,
  source_run_id uuid NOT NULL,
  source_model_version_id uuid NOT NULL,
  source_input_hash text NOT NULL,
  deadline_at timestamptz NOT NULL,
  PRIMARY KEY (tenant_id,id),
  UNIQUE (tenant_id,responsibility_id,source_model_version_id,source_input_hash),
  FOREIGN KEY (tenant_id,responsibility_id,responsibility_revision)
    REFERENCES finnor_os.underwriting_responsibility_revisions(tenant_id,responsibility_id,revision),
  FOREIGN KEY (tenant_id,source_model_version_id,source_run_id)
    REFERENCES finnor_os.underwriting_runs(tenant_id,model_version_id,id)
);

ALTER TABLE finnor_os.outcome_pack_runs ADD COLUMN underwriting_obligation_id uuid,
  ADD CONSTRAINT outcome_pack_underwriting_obligation_fk FOREIGN KEY (tenant_id,underwriting_obligation_id)
    REFERENCES finnor_os.underwriting_obligations(tenant_id,id),
  ADD CONSTRAINT outcome_pack_underwriting_obligation_unique UNIQUE (tenant_id,underwriting_obligation_id),
  ADD CONSTRAINT outcome_pack_underwriting_shadow CHECK (
    underwriting_obligation_id IS NULL OR (mode='shadow' AND pack_id='general_operator_objective')
  );

CREATE TABLE finnor_os.underwriting_acceptance_receipts (
  tenant_id uuid NOT NULL,
  obligation_id uuid NOT NULL,
  pack_run_id uuid NOT NULL,
  objective_step_id uuid NOT NULL REFERENCES finnor_os.work_objective_steps(id),
  verification jsonb NOT NULL CHECK (jsonb_typeof(verification)='object'),
  accepted_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (tenant_id,obligation_id),
  FOREIGN KEY (tenant_id,obligation_id) REFERENCES finnor_os.underwriting_obligations(tenant_id,id),
  FOREIGN KEY (tenant_id,pack_run_id) REFERENCES finnor_os.outcome_pack_runs(tenant_id,id)
);

DO $$
DECLARE tbl text;
BEGIN
  FOREACH tbl IN ARRAY ARRAY['underwriting_responsibilities','underwriting_responsibility_revisions',
    'underwriting_obligations','underwriting_acceptance_receipts']
  LOOP
    EXECUTE format('ALTER TABLE finnor_os.%I ENABLE ROW LEVEL SECURITY', tbl);
    EXECUTE format('ALTER TABLE finnor_os.%I FORCE ROW LEVEL SECURITY', tbl);
    EXECUTE format('CREATE POLICY tenant_isolation ON finnor_os.%I USING (tenant_id = finnor_os.request_tenant_id()) WITH CHECK (tenant_id = finnor_os.request_tenant_id())', tbl);
    EXECUTE format('REVOKE ALL ON finnor_os.%I FROM PUBLIC, finnor_app', tbl);
    EXECUTE format('GRANT SELECT, INSERT ON finnor_os.%I TO finnor_app', tbl);
  END LOOP;
END $$;
GRANT UPDATE (revision,state) ON finnor_os.underwriting_responsibilities TO finnor_app;

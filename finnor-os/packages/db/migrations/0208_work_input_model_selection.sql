-- Routing preferences are not part of the canonical Work input evidence.
CREATE TABLE finnor_os.work_input_model_selections (
  tenant_id uuid NOT NULL,
  work_input_id uuid NOT NULL,
  model_selection text NOT NULL,
  PRIMARY KEY (tenant_id, work_input_id),
  FOREIGN KEY (tenant_id, work_input_id) REFERENCES finnor_os.work_inputs(tenant_id, id)
);

ALTER TABLE finnor_os.work_input_model_selections ENABLE ROW LEVEL SECURITY;
ALTER TABLE finnor_os.work_input_model_selections FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON finnor_os.work_input_model_selections
  USING (tenant_id = finnor_os.request_tenant_id())
  WITH CHECK (tenant_id = finnor_os.request_tenant_id());

REVOKE ALL ON finnor_os.work_input_model_selections FROM PUBLIC, finnor_app;
GRANT SELECT, INSERT ON finnor_os.work_input_model_selections TO finnor_app;

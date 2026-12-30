-- An employee's responsibility survives multiple conversations. Each thread
-- keeps the revision it began with, including after edits or archiving.
CREATE TABLE finnor_os.employee_bot_revisions (
  tenant_id uuid NOT NULL,
  owner_employee_id uuid NOT NULL,
  bot_id uuid NOT NULL,
  revision integer NOT NULL CHECK (revision > 0),
  definition jsonb NOT NULL CHECK (jsonb_typeof(definition) = 'object' AND octet_length(definition::text) <= 32768),
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, owner_employee_id, bot_id, revision),
  FOREIGN KEY (tenant_id, owner_employee_id) REFERENCES finnor_os.users(tenant_id, id) ON DELETE CASCADE
);
ALTER TABLE finnor_os.employee_bot_revisions ENABLE ROW LEVEL SECURITY;
ALTER TABLE finnor_os.employee_bot_revisions FORCE ROW LEVEL SECURITY;
CREATE POLICY employee_self_only ON finnor_os.employee_bot_revisions
  USING (tenant_id = finnor_os.request_tenant_id() AND owner_employee_id = nullif(current_setting('app.user_id',true),'')::uuid)
  WITH CHECK (tenant_id = finnor_os.request_tenant_id() AND owner_employee_id = nullif(current_setting('app.user_id',true),'')::uuid);
REVOKE ALL ON finnor_os.employee_bot_revisions FROM PUBLIC, finnor_app, finnor_worker;
GRANT SELECT, INSERT ON finnor_os.employee_bot_revisions TO finnor_app;

ALTER TABLE finnor_os.employee_conversation_threads
  ADD COLUMN bot_id uuid,
  ADD COLUMN bot_revision integer,
  ADD CONSTRAINT employee_conversation_bot_pair CHECK ((bot_id IS NULL) = (bot_revision IS NULL)),
  ADD CONSTRAINT employee_conversation_bot_fkey FOREIGN KEY (tenant_id, owner_employee_id, bot_id, bot_revision)
    REFERENCES finnor_os.employee_bot_revisions(tenant_id, owner_employee_id, bot_id, revision);
CREATE INDEX employee_conversation_bot_activity ON finnor_os.employee_conversation_threads
  (tenant_id, owner_employee_id, bot_id, last_activity_at DESC, id DESC) WHERE bot_id IS NOT NULL;

-- Source epoch reads and writes use the existing owner functions.
ALTER TABLE finnor_os.company_brain_source_epochs ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON finnor_os.company_brain_source_epochs FROM PUBLIC, finnor_app, finnor_worker;

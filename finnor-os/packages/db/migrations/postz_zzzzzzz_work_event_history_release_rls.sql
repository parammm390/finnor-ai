-- Archive readers reach locators through the existing tenant-checked owner functions.
ALTER TABLE finnor_os.work_event_archive_manifest ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON finnor_os.work_event_archive_manifest FROM PUBLIC, finnor_app, finnor_worker;

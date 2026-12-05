-- Administrative snapshot integrity receipts stay with the live recovery
-- authority. They are excluded from the logical data snapshot/restore set.
CREATE TABLE finnor_os.source_snapshot_seals (
 snapshot_id uuid PRIMARY KEY,
 sha256 text NOT NULL CHECK(sha256 ~ '^[0-9a-f]{64}$'),
 tenant_ids uuid[] NOT NULL,
 created_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
REVOKE ALL ON finnor_os.source_snapshot_seals FROM PUBLIC,finnor_app,finnor_worker;
CREATE TRIGGER immutable_snapshot_seal BEFORE UPDATE OR DELETE ON finnor_os.source_snapshot_seals
 FOR EACH ROW EXECUTE FUNCTION finnor_os.immutable_disposition_evidence();

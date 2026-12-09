-- Existing votes remain immutable historical facts; do not assign them a
-- packet revision reconstructed from the current case.
ALTER TABLE finnor_os.pe_ic_votes ADD COLUMN packet_revision_id text
  CHECK (packet_revision_id ~ '^sha256:[0-9a-f]{64}$');

ALTER TABLE finnor_os.pe_ic_source_links ADD COLUMN expires_at timestamptz;

CREATE FUNCTION finnor_os.assert_ic_vote_packet_revision() RETURNS trigger
LANGUAGE plpgsql SET search_path=pg_catalog,finnor_os AS $$
DECLARE opened_revision text;
BEGIN
  SELECT receipt.actual_result->>'packetRevisionId' INTO opened_revision
    FROM pe_ic_cases process
    JOIN decision_receipts receipt ON receipt.tenant_id=process.tenant_id AND receipt.id=process.voting_open_receipt_id
   WHERE process.tenant_id=NEW.tenant_id AND process.id=NEW.ic_case_id FOR UPDATE OF process;
  IF NEW.packet_revision_id IS NULL OR NEW.packet_revision_id IS DISTINCT FROM opened_revision THEN
    RAISE EXCEPTION 'IC Vote requires the exact packet revision of the open voting round';
  END IF;
  RETURN NEW;
END $$;

CREATE TRIGGER pe_ic_vote_packet_revision_guard BEFORE INSERT ON finnor_os.pe_ic_votes
  FOR EACH ROW EXECUTE FUNCTION finnor_os.assert_ic_vote_packet_revision();

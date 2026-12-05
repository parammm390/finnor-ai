-- The state change, triggers and checksum become visible together. Do the
-- bookkeeping before attaching capture to minimize time holding the table lock.
UPDATE finnor_os.work_event_evidence_upgrade SET capture_attached = true WHERE singleton;

-- NOWAIT avoids queuing a writer-blocking lock behind existing requests. Keep
-- this attachment last so the migration only holds it through its checksum commit.
LOCK TABLE finnor_os.work_events IN SHARE ROW EXCLUSIVE MODE NOWAIT;
CREATE TRIGGER capture_work_event_evidence AFTER INSERT ON finnor_os.work_events
FOR EACH ROW WHEN (NEW.event_type IN ('evidence_version_cited', 'evidence_version_observed'))
EXECUTE FUNCTION finnor_os.capture_work_event_evidence();
CREATE TRIGGER update_work_event_evidence AFTER UPDATE ON finnor_os.work_events
FOR EACH ROW WHEN ((OLD.event_type IN ('evidence_version_cited', 'evidence_version_observed')
    OR NEW.event_type IN ('evidence_version_cited', 'evidence_version_observed'))
  AND (OLD.id, OLD.tenant_id, OLD.work_id, OLD.seq, OLD.event_type, OLD.payload)
    IS DISTINCT FROM (NEW.id, NEW.tenant_id, NEW.work_id, NEW.seq, NEW.event_type, NEW.payload))
EXECUTE FUNCTION finnor_os.capture_work_event_evidence();
CREATE TRIGGER delete_work_event_evidence AFTER DELETE ON finnor_os.work_events
FOR EACH ROW WHEN (OLD.event_type IN ('evidence_version_cited', 'evidence_version_observed'))
EXECUTE FUNCTION finnor_os.capture_work_event_evidence();

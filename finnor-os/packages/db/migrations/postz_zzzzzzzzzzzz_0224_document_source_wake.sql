-- A document revision can match only its exact document and application binding.
-- Index that registered owner path without adding a write to the event transaction.
CREATE INDEX integration_events_document_source_wake_idx
  ON finnor_os.integration_events(tenant_id,resource_id,application_ref,occurred_at,received_at)
  WHERE event_type='document.source_revision' AND resource_type='document'
    AND source='artifact_custody' AND trust_class='trusted_runtime';

CREATE INDEX work_event_waits_document_source_wake_idx
  ON finnor_os.work_event_waits(tenant_id,resource_id,application_ref,earliest_at,created_at)
  WHERE status='waiting' AND expected_event_type='document.source_revision' AND resource_type='document';

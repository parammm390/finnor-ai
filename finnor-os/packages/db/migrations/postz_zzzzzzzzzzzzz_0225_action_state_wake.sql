-- Action transitions are the registered wake for approval, execution and
-- settlement. Keep the NULL wait entries for resource and other valid matches.
CREATE INDEX integration_events_action_state_wake_idx
  ON finnor_os.integration_events(tenant_id,domain_action_id,occurred_at,received_at)
  WHERE event_type='action.state_changed' AND status<>'ignored' AND domain_action_id IS NOT NULL;

CREATE INDEX work_event_waits_action_state_wake_idx
  ON finnor_os.work_event_waits(tenant_id,domain_action_id,earliest_at,created_at)
  WHERE status='waiting' AND expected_event_type='action.state_changed';

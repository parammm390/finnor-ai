-- Each sparse index answers a necessary equality in the exact wait matcher.
-- The two timestamps retain the canonical winning-event order within the key.
CREATE INDEX integration_events_wait_resource_idx
  ON finnor_os.integration_events(tenant_id,event_type,resource_type,resource_id,occurred_at,received_at)
  WHERE resource_id IS NOT NULL;

DO $$
DECLARE anchor text;
BEGIN
  FOREACH anchor IN ARRAY ARRAY[
    'acknowledgement_request_id','computer_run_id','domain_action_id','task_id','delegation_id'
  ] LOOP
    EXECUTE format(
      'CREATE INDEX %I ON finnor_os.integration_events(tenant_id,event_type,%I,occurred_at,received_at) WHERE %I IS NOT NULL',
      'integration_events_wait_' || anchor || '_idx', anchor, anchor);
  END LOOP;
  -- Canonical text anchors are at most 500 UTF-16 code units. Bound the
  -- indexed bytes so imported history cannot overflow a B-tree tuple.
  -- Plain column equality allows these indexes under tenant RLS.
  FOREACH anchor IN ARRAY ARRAY[
    'provider_message_id','provider_conversation_id','application_ref','correlation_id'
  ] LOOP
    EXECUTE format(
      'CREATE INDEX %I ON finnor_os.integration_events(tenant_id,event_type,%I,occurred_at,received_at) WHERE octet_length(%I) <= 1500',
      'integration_events_wait_' || anchor || '_idx', anchor, anchor);
  END LOOP;
END $$;

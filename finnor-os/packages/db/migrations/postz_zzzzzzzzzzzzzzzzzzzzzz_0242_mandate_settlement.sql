-- A settled task, verification or recovery case can change after the finance
-- review. Invalidate just the affected Work, including the old owner of a
-- moved row. This is only a wake. The owner still has to reread every source.
CREATE FUNCTION finnor_os.signal_mandate_settlement() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE
  image record;
  subject uuid;
  side integer;
BEGIN
  FOR side IN 1..2 LOOP
    IF side=1 THEN
      IF TG_OP='INSERT' THEN CONTINUE; END IF;
      image := OLD;
    ELSE
      IF TG_OP='DELETE' THEN CONTINUE; END IF;
      image := NEW;
    END IF;
    CASE TG_ARGV[0]
      WHEN 'work' THEN subject := image.work_id;
      WHEN 'action' THEN
        SELECT a.work_id INTO subject FROM finnor_os.domain_actions a
          WHERE a.tenant_id=image.tenant_id AND a.id=image.domain_action_id;
      WHEN 'event' THEN
        IF image.entity_type<>'task' OR image.event_type<>'task_updated' THEN CONTINUE; END IF;
        SELECT t.work_id INTO subject FROM finnor_os.tasks t WHERE t.tenant_id=image.tenant_id AND t.id=image.entity_id;
      WHEN 'step' THEN
        SELECT r.work_id INTO subject FROM finnor_os.workflow_steps s
          JOIN finnor_os.workflow_runs r ON r.tenant_id=s.tenant_id AND r.id=s.workflow_run_id
          WHERE s.tenant_id=image.tenant_id AND s.id=image.workflow_step_id;
      WHEN 'recovery' THEN
        SELECT r.work_id INTO subject FROM finnor_os.workflow_steps s
          JOIN finnor_os.workflow_runs r ON r.tenant_id=s.tenant_id AND r.id=s.workflow_run_id
          WHERE s.tenant_id=image.tenant_id AND s.id=image.related_step_id;
      WHEN 'command' THEN
        SELECT r.work_id INTO subject FROM finnor_os.workflow_runs r
          WHERE r.tenant_id=image.tenant_id AND r.command_id=image.id;
    END CASE;
    IF TG_ARGV[0] IN ('recovery','step') THEN
      UPDATE finnor_os.work_mandate_watches w SET dirty=true FROM finnor_os.domain_actions a
        WHERE w.tenant_id=image.tenant_id AND w.registration_id IS NOT NULL AND a.tenant_id=w.tenant_id
          AND a.work_id=w.work_id AND a.business_effect_id=image.business_effect_id;
      IF FOUND THEN PERFORM pg_notify('finnor_scheduler_deadline',''); END IF;
    END IF;
    IF subject IS NOT NULL AND TG_TABLE_NAME='workforce_assignments' THEN
      -- The active investigator advances its own assignment under this
      -- loop. Its lease and completion already wake the next native step.
      -- Wait behind a concurrent close before deciding to skip this signal.
      PERFORM 1 FROM finnor_os.work_mandate_watches
        WHERE tenant_id=image.tenant_id AND work_id=subject FOR UPDATE;
      IF NOT FOUND THEN CONTINUE; END IF;
      IF EXISTS (SELECT FROM finnor_os.work_objective_loops l
        WHERE l.tenant_id=image.tenant_id AND l.work_id=subject
          AND l.id=image.objective_loop_id AND l.state='continue') THEN CONTINUE; END IF;
    END IF;
    IF subject IS NOT NULL THEN
      UPDATE finnor_os.work_mandate_watches SET dirty=true
        WHERE tenant_id=image.tenant_id AND work_id=subject AND registration_id IS NOT NULL;
      IF FOUND THEN PERFORM pg_notify('finnor_scheduler_deadline',''); END IF;
    END IF;
  END LOOP;
  RETURN NULL;
END $$;
REVOKE EXECUTE ON FUNCTION finnor_os.signal_mandate_settlement() FROM PUBLIC;

DO $$
DECLARE
  item record;
BEGIN
  FOR item IN SELECT * FROM (VALUES
    ('domain_actions','work'), ('tasks','work'), ('standing_settlement_commitments','work'),
    ('workforce_assignments','work'), ('business_operations','work'), ('work_event_waits','work'),
    ('delegations','work'), ('computer_runs','work'), ('workflow_runs','work'), ('decision_receipts','work'),
    ('business_effects','action'), ('workflow_steps','action'), ('authority_approval_requests','action'),
    ('compensation_cases','step'), ('integration_operations','step'), ('reconciliation_cases','recovery'),
    ('commands','command'), ('business_events','event')
  ) AS edges(relation,route) LOOP
    EXECUTE format('CREATE TRIGGER mandate_settlement AFTER INSERT OR UPDATE OR DELETE ON finnor_os.%I
      FOR EACH ROW EXECUTE FUNCTION finnor_os.signal_mandate_settlement(%L)',item.relation,item.route);
  END LOOP;
END $$;

CREATE INDEX mandate_credit_origin ON finnor_os.work_mandate_revisions
  (tenant_id,(body#>>'{source,registration,id}'),work_id) WHERE body#>>'{source,registration,id}' IS NOT NULL;
-- Re-evaluate pre-upgrade acceptances from their original, immutable text.
UPDATE finnor_os.work_mandate_watches SET dirty=true;
SELECT pg_notify('finnor_scheduler_deadline','');

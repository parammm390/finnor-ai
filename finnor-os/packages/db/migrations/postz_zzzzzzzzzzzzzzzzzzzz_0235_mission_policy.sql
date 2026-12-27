-- The accepted objective and an owner's later limits have independent identities.
-- An instruction may narrow the grant. A replay cannot silently remove a freeze.
CREATE FUNCTION finnor_os.guard_mission_policy() RETURNS trigger
LANGUAGE plpgsql SET search_path=pg_catalog AS $$
DECLARE
  prior jsonb;
  policy jsonb := NEW.body->'policy';
  redirected boolean := NEW.body->>'event'='redirect';
BEGIN
  SELECT body->'policy' INTO prior FROM finnor_os.work_mandate_revisions
    WHERE tenant_id=NEW.tenant_id AND work_id=NEW.work_id AND revision=NEW.revision-1;
  IF NEW.revision=1 OR redirected THEN
    IF NOT EXISTS (
      SELECT 1 FROM finnor_os.work_inputs i
      WHERE i.tenant_id=NEW.tenant_id AND i.work_id=NEW.work_id AND i.created_by=NEW.owner_id
        AND i.id::text=policy->>'inputId' AND i.instruction_text=policy->>'instruction'
        AND CASE WHEN NEW.revision=1 THEN i.id=NEW.work_input_id AND policy->>'epoch'='1'
          ELSE i.id<>NEW.work_input_id AND (policy->>'epoch')::int=coalesce((prior->>'epoch')::int,1)+1 END
        AND policy->'frozen' @> coalesce(prior->'frozen','[]'::jsonb)
    ) THEN RAISE EXCEPTION 'Mission instruction, epoch or retained restrictions changed' USING ERRCODE='23514'; END IF;
  ELSIF policy IS DISTINCT FROM prior THEN
    RAISE EXCEPTION 'Policy change requires an authenticated instruction' USING ERRCODE='23514';
  END IF;
  RETURN NEW;
END $$;
REVOKE EXECUTE ON FUNCTION finnor_os.guard_mission_policy() FROM PUBLIC;
CREATE TRIGGER mission_policy BEFORE INSERT ON finnor_os.work_mandate_revisions
  FOR EACH ROW EXECUTE FUNCTION finnor_os.guard_mission_policy();

-- Bind the exact decision to the physical reservation, including replacement
-- assignments. Joining by the latest Work alone would re-authorize stale jobs.
CREATE TABLE finnor_os.work_mandate_attempts (
  tenant_id uuid NOT NULL, work_id uuid NOT NULL, revision integer NOT NULL,
  assignment_id uuid NOT NULL, agent_revision_id uuid NOT NULL, step_id uuid NOT NULL,
  plan_id uuid NOT NULL, node_id text NOT NULL, generation integer NOT NULL,
  policy_epoch integer NOT NULL CHECK (policy_epoch>0),
  activity text NOT NULL, proposal_key text, evidence_digest text NOT NULL,
  reserved_micros bigint NOT NULL CHECK (reserved_micros>=0), deadline_at timestamptz NOT NULL,
  PRIMARY KEY(tenant_id,assignment_id),
  FOREIGN KEY(tenant_id,assignment_id) REFERENCES finnor_os.workforce_assignments(tenant_id,id),
  FOREIGN KEY(tenant_id,work_id,revision) REFERENCES finnor_os.work_mandate_revisions(tenant_id,work_id,revision)
);
CREATE INDEX mandate_attempt_step ON finnor_os.work_mandate_attempts(tenant_id,work_id,step_id);
ALTER TABLE finnor_os.work_mandate_attempts ENABLE ROW LEVEL SECURITY;
ALTER TABLE finnor_os.work_mandate_attempts FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_scope ON finnor_os.work_mandate_attempts USING (tenant_id=finnor_os.request_tenant_id())
  WITH CHECK (tenant_id=finnor_os.request_tenant_id());
REVOKE ALL ON finnor_os.work_mandate_attempts FROM PUBLIC, finnor_app, finnor_worker;
GRANT SELECT,INSERT ON finnor_os.work_mandate_attempts TO finnor_app,finnor_worker;
CREATE TRIGGER immutable_attempt BEFORE UPDATE OR DELETE ON finnor_os.work_mandate_attempts
  FOR EACH ROW EXECUTE FUNCTION finnor_os.economic_record_immutable();

CREATE FUNCTION finnor_os.bind_mission_attempt() RETURNS trigger
LANGUAGE plpgsql SET search_path=pg_catalog AS $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM finnor_os.work_objective_loops l WHERE l.tenant_id=NEW.tenant_id
    AND l.work_id=NEW.work_id AND l.success_condition ? 'economic') THEN RETURN NEW; END IF;
  INSERT INTO finnor_os.work_mandate_attempts
  SELECT r.tenant_id,r.work_id,r.revision,NEW.id,NEW.agent_revision_id,s.id,s.plan_revision_id,s.plan_node_id,
    r.generation,coalesce((r.body#>>'{policy,epoch}')::int,1),
    coalesce(r.body#>>'{next,activity}',r.body#>>'{next,kind}'),r.body#>>'{next,proposalKey}',
    r.body->>'evidenceDigest',s.estimated_cost_reservation_micros,l.deadline_at
  FROM finnor_os.work_mandate_watches w JOIN finnor_os.work_mandate_revisions r USING(tenant_id,work_id,revision)
    JOIN finnor_os.work_objective_loops l ON l.tenant_id=r.tenant_id AND l.id=r.loop_id AND l.work_id=r.work_id
    JOIN finnor_os.work_objective_steps s ON s.tenant_id=r.tenant_id AND s.objective_loop_id=l.id AND s.work_id=r.work_id
    JOIN finnor_os.work_plan_revisions p ON p.tenant_id=r.tenant_id AND p.id=s.plan_revision_id AND p.work_id=r.work_id
  WHERE r.tenant_id=NEW.tenant_id AND r.work_id=NEW.work_id AND r.loop_id=NEW.objective_loop_id
    AND r.generation=NEW.objective_revision AND r.generation=l.revision AND s.objective_revision=l.revision
    AND s.id=NEW.objective_step_id AND s.plan_revision_id=NEW.plan_revision_id AND s.plan_node_id=NEW.plan_node_id
    AND p.status='active' AND s.completed_at IS NULL AND l.state='continue' AND l.deadline_at>clock_timestamp()
    AND ((NEW.node_kind='query' AND NEW.capability='query:pe_world_state' AND r.body#>>'{next,kind}'='investigate')
      OR (NEW.node_kind='check' AND NEW.capability='check:objective_success' AND r.body#>>'{next,kind}' IN ('recover','learn','invent')))
    AND NOT coalesce(r.body#>'{policy,frozen}' ? (r.body#>>'{next,activity}'),false);
  IF NOT FOUND THEN RAISE EXCEPTION 'No matching mandate decision for reservation' USING ERRCODE='23514'; END IF;
  RETURN NEW;
END $$;
REVOKE EXECUTE ON FUNCTION finnor_os.bind_mission_attempt() FROM PUBLIC;
CREATE TRIGGER bind_mission_attempt AFTER INSERT ON finnor_os.workforce_assignments
  FOR EACH ROW WHEN (NEW.objective_loop_id IS NOT NULL) EXECUTE FUNCTION finnor_os.bind_mission_attempt();

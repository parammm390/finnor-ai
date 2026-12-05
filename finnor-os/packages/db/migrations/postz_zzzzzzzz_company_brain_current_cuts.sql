-- The current Deal reader can prove an unchanged non-document source cut
-- without scanning retained history. Tokens are replaced in write order for
-- each owner relation. MAX(transaction id) would lose a late commit.
CREATE TABLE finnor_os.company_brain_source_epochs (
  tenant_id uuid NOT NULL,
  relation_name name NOT NULL,
  write_token xid8 NOT NULL,
  PRIMARY KEY (tenant_id, relation_name)
);

CREATE FUNCTION finnor_os.mark_company_brain_source() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, finnor_os AS $$
DECLARE
  shared_scope CONSTANT uuid := '00000000-0000-0000-0000-000000000000';
  before_scope uuid;
  after_scope uuid;
BEGIN
  IF TG_OP = 'TRUNCATE' OR TG_NARGS > 0 THEN
    INSERT INTO finnor_os.company_brain_source_epochs VALUES (shared_scope, TG_TABLE_NAME, pg_current_xact_id())
    ON CONFLICT (tenant_id, relation_name) DO UPDATE SET write_token=EXCLUDED.write_token;
    RETURN NULL;
  END IF;
  IF TG_OP <> 'INSERT' THEN before_scope := OLD.tenant_id; END IF;
  IF TG_OP <> 'DELETE' THEN after_scope := NEW.tenant_id; END IF;
  INSERT INTO finnor_os.company_brain_source_epochs
  SELECT scope, TG_TABLE_NAME, pg_current_xact_id()
  FROM (SELECT DISTINCT scope FROM unnest(ARRAY[before_scope, after_scope]) scope WHERE scope IS NOT NULL ORDER BY scope) affected
  ON CONFLICT (tenant_id, relation_name) DO UPDATE SET write_token=EXCLUDED.write_token
  WHERE company_brain_source_epochs.write_token <> EXCLUDED.write_token;
  RETURN NULL;
END $$;

REVOKE ALL ON FUNCTION finnor_os.mark_company_brain_source() FROM PUBLIC, finnor_app;
REVOKE ALL ON finnor_os.company_brain_source_epochs FROM PUBLIC, finnor_app;

-- Company Brain current-cut closure. Canonical PE subtypes are represented by
-- canonical_entity_versions. The Deal ownership lookup also reads pe_deals.
-- Document bytes, immutable artifact versions/lineage and current heads are
-- read as separately versioned leaves. They do not change the compiled base.
DO $triggers$
DECLARE relation text;
BEGIN
  FOREACH relation IN ARRAY ARRAY[
    'canonical_entity_versions', 'pe_deals', 'documents', 'tasks', 'business_events',
    'integration_source_scopes', 'integration_source_coverage_history', 'external_ref_observations',
    'evidence_sources', 'evidence_source_versions', 'authority_decisions', 'authority_approval_requests',
    'authority_approval_request_steps', 'decision_receipts', 'pe_decision_effect_links',
    'works', 'work_entity_links', 'work_inputs', 'work_events', 'work_plan_revisions', 'work_planner_attempts',
    'domain_actions', 'business_effects', 'workflow_runs', 'workflow_steps', 'plan_repairs',
    'work_query_executions', 'business_operations', 'business_operation_targets', 'business_operation_events',
    'work_objective_loops', 'work_objective_steps', 'work_objective_planner_attempts',
    'workforce_assignments', 'work_recovery_decisions', 'work_event_waits', 'work_wake_claims',
    'integration_events', 'agent_profiles', 'agent_profile_revisions', 'learning_observations',
    'learning_revisions', 'learning_proposals', 'pe_ic_cases', 'pe_ic_questions', 'pe_ic_votes',
    'pe_ic_conditions', 'pe_ic_committee_membership_versions', 'pe_ic_decision_proposals',
    'users', 'tenant_vertical_assignments', 'employee_role_assignments', 'employee_roles', 'role_authority_grants'
  ] LOOP
    EXECUTE format('CREATE TRIGGER company_brain_source_change AFTER INSERT OR UPDATE OR DELETE ON finnor_os.%I FOR EACH ROW EXECUTE FUNCTION finnor_os.mark_company_brain_source()', relation);
    EXECUTE format('CREATE TRIGGER company_brain_source_truncate AFTER TRUNCATE ON finnor_os.%I FOR EACH STATEMENT EXECUTE FUNCTION finnor_os.mark_company_brain_source()', relation);
  END LOOP;
  FOREACH relation IN ARRAY ARRAY['canonical_truth_registry','canonical_history_coverage','vertical_definitions','action_log'] LOOP
    EXECUTE format('CREATE TRIGGER company_brain_source_change AFTER INSERT OR UPDATE OR DELETE OR TRUNCATE ON finnor_os.%I FOR EACH STATEMENT EXECUTE FUNCTION finnor_os.mark_company_brain_source(''shared'')', relation);
  END LOOP;
END $triggers$;

CREATE FUNCTION finnor_os.company_brain_source_stamp(p_tenant uuid) RETURNS text
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, finnor_os AS $$
  SELECT encode(sha256(convert_to(coalesce(string_agg(tenant_id::text || '/' || relation_name || '/' || write_token::text, ',' ORDER BY tenant_id, relation_name), ''),'UTF8')), 'hex')
  FROM finnor_os.company_brain_source_epochs
  WHERE tenant_id IN (p_tenant,'00000000-0000-0000-0000-000000000000')
$$;
REVOKE ALL ON FUNCTION finnor_os.company_brain_source_stamp(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION finnor_os.company_brain_source_stamp(uuid) TO finnor_app;

CREATE FUNCTION finnor_os.company_brain_cut_body_hash(body text) RETURNS text
LANGUAGE sql IMMUTABLE STRICT PARALLEL SAFE SET search_path = pg_catalog AS $$
  SELECT encode(sha256(convert_to(body, 'UTF8')), 'hex')
$$;

CREATE TABLE finnor_os.company_brain_deal_cuts (
  tenant_id uuid NOT NULL,
  subject text NOT NULL,
  projection_key text NOT NULL,
  deal_id uuid NOT NULL,
  format text NOT NULL,
  base_revision text NOT NULL,
  source_stamp text NOT NULL,
  rights_revision integer NOT NULL,
  recognized_at timestamptz NOT NULL,
  recheck_at timestamptz,
  document_ids uuid[] NOT NULL,
  work_ids uuid[] NOT NULL,
  body text NOT NULL,
  expected_body_hash text NOT NULL,
  body_hash text GENERATED ALWAYS AS (finnor_os.company_brain_cut_body_hash(body)) STORED,
  document_cut jsonb,
  current_revision text,
  PRIMARY KEY (tenant_id, subject, projection_key),
  FOREIGN KEY (tenant_id, subject, projection_key)
    REFERENCES finnor_os.company_brain_graph_heads(tenant_id, subject, projection_key) ON DELETE CASCADE
);

CREATE INDEX company_brain_deal_cut_documents ON finnor_os.company_brain_deal_cuts USING gin(document_ids);
ALTER TABLE finnor_os.company_brain_deal_cuts ENABLE ROW LEVEL SECURITY;
ALTER TABLE finnor_os.company_brain_deal_cuts FORCE ROW LEVEL SECURITY;
CREATE POLICY projection_owner ON finnor_os.company_brain_deal_cuts
  USING (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid
    AND subject = current_setting('app.user_id', true));
REVOKE ALL ON finnor_os.company_brain_deal_cuts FROM PUBLIC;
GRANT SELECT, INSERT, UPDATE, DELETE ON finnor_os.company_brain_deal_cuts TO finnor_app;

-- Invalidating a parent fragment also invalidates the compiled response.
CREATE FUNCTION finnor_os.invalidate_company_brain_deal_cut() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, finnor_os AS $$
BEGIN
  DELETE FROM finnor_os.company_brain_deal_cuts c WHERE
    (c.tenant_id,c.subject,c.projection_key)=(OLD.tenant_id,OLD.subject,OLD.projection_key);
  RETURN NULL;
END $$;
CREATE TRIGGER company_brain_parent_fragment_change AFTER UPDATE OR DELETE
ON finnor_os.company_brain_graph_fragments FOR EACH ROW EXECUTE FUNCTION finnor_os.invalidate_company_brain_deal_cut();

-- Next observable time boundary for the admitted source shapes. Evidence,
-- source coverage and interpreted claims have their own clock contracts and
-- are handled by the canonical reader. This is computed only at compilation.
CREATE FUNCTION finnor_os.company_brain_next_boundary(p_tenant uuid, p_employee uuid, p_cut timestamptz)
RETURNS timestamptz LANGUAGE sql STABLE SET search_path = pg_catalog, finnor_os SET timezone = 'UTC' AS $$
  SELECT min(boundary) FROM (
    SELECT recorded_at AS boundary FROM canonical_entity_versions WHERE tenant_id=p_tenant AND recorded_at>p_cut
    UNION ALL
    SELECT horizon.boundary FROM canonical_entity_versions v
    CROSS JOIN LATERAL (VALUES
      ((v.snapshot->>'valid_from')::timestamptz), ((v.snapshot->>'valid_to')::timestamptz),
      ((v.snapshot->>'due_at')::timestamptz), ((v.snapshot->>'target_at')::timestamptz),
      ((v.snapshot->>'entry_date')::date::timestamp AT TIME ZONE 'UTC'),
      ((v.snapshot->>'exit_date')::date::timestamp AT TIME ZONE 'UTC')
    ) horizon(boundary) WHERE v.tenant_id=p_tenant AND horizon.boundary>p_cut
    UNION ALL SELECT coverage_started_at FROM canonical_history_coverage
    UNION ALL SELECT created_at FROM documents WHERE tenant_id=p_tenant
    UNION ALL SELECT created_at FROM tasks WHERE tenant_id=p_tenant
    UNION ALL SELECT updated_at FROM tasks WHERE tenant_id=p_tenant
    UNION ALL SELECT occurred_at FROM business_events WHERE tenant_id=p_tenant
    UNION ALL SELECT created_at FROM authority_decisions WHERE tenant_id=p_tenant
    UNION ALL SELECT created_at FROM authority_approval_requests WHERE tenant_id=p_tenant
    UNION ALL SELECT resolved_at FROM authority_approval_requests WHERE tenant_id=p_tenant
    UNION ALL SELECT created_at FROM decision_receipts WHERE tenant_id=p_tenant
    UNION ALL SELECT finalized_at FROM decision_receipts WHERE tenant_id=p_tenant
    UNION ALL SELECT created_at FROM pe_decision_effect_links WHERE tenant_id=p_tenant
    UNION ALL SELECT received_at FROM external_ref_observations WHERE tenant_id=p_tenant
    UNION ALL SELECT retrieved_at FROM external_ref_observations WHERE tenant_id=p_tenant
    UNION ALL SELECT configured_at FROM integration_source_scopes WHERE tenant_id=p_tenant
    UNION ALL SELECT updated_at FROM integration_source_scopes WHERE tenant_id=p_tenant
    UNION ALL SELECT recorded_at FROM integration_source_coverage_history WHERE tenant_id=p_tenant
    UNION ALL SELECT effective_from FROM integration_source_coverage_history WHERE tenant_id=p_tenant
    UNION ALL SELECT effective_to FROM integration_source_coverage_history WHERE tenant_id=p_tenant
    UNION ALL SELECT deadline_at FROM work_objective_loops WHERE tenant_id=p_tenant
    UNION ALL SELECT deadline_at FROM work_event_waits WHERE tenant_id=p_tenant
    UNION ALL SELECT effective_from FROM pe_ic_committee_membership_versions WHERE tenant_id=p_tenant
    UNION ALL SELECT effective_until FROM pe_ic_committee_membership_versions WHERE tenant_id=p_tenant
    UNION ALL SELECT effective_from FROM employee_role_assignments WHERE tenant_id=p_tenant AND employee_id=p_employee AND active
    UNION ALL SELECT expires_at FROM employee_role_assignments WHERE tenant_id=p_tenant AND employee_id=p_employee AND active
  ) times WHERE boundary>p_cut
$$;
REVOKE ALL ON FUNCTION finnor_os.company_brain_next_boundary(uuid,uuid,timestamptz) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION finnor_os.company_brain_next_boundary(uuid,uuid,timestamptz) TO finnor_app;

-- Compile only a straightforward tenant-scoped grant. Reads revalidate this
-- decision through the authority revision, the guarded tables and the first
-- activation or expiry boundary. Scoped allow grants keep the canonical path.
CREATE FUNCTION finnor_os.company_brain_seal_deal_rights(
  p_tenant uuid, p_employee uuid, p_deal uuid, p_cut timestamptz, p_work_ids uuid[]
) RETURNS boolean LANGUAGE sql STABLE SET search_path = pg_catalog, finnor_os AS $$
  SELECT (SELECT coalesce(bool_or(
        r.resource_scope->>'kind'='tenant' AND t.resource_type='*' AND t.effect='allow'
        AND t.capability IN ('*','query:*','query:pe_world_state') AND NOT t.approval_required),false)
      AND NOT coalesce(bool_or(t.effect='deny' AND (t.capability='*' OR t.capability LIKE 'query:%')),false)
      FROM employee_role_assignments r
      JOIN employee_roles e ON e.tenant_id=r.tenant_id AND e.id=r.role_id AND e.active
      JOIN role_authority_grants t ON t.tenant_id=r.tenant_id AND t.role_id=r.role_id
      WHERE r.tenant_id=p_tenant AND r.employee_id=p_employee AND r.active
        AND r.effective_from<=p_cut AND (r.expires_at IS NULL OR r.expires_at>p_cut))
    AND NOT EXISTS (SELECT 1 FROM integration_source_scopes s WHERE s.tenant_id=p_tenant
      AND s.root_binding_type='pe_deal' AND s.root_binding_id=p_deal
      AND (NOT s.enabled OR NOT s.effective_permissions @> s.required_permissions))
    AND (SELECT count(*) FROM works w WHERE w.tenant_id=p_tenant AND w.id=ANY(p_work_ids)
      AND p_employee IN (w.created_by,w.current_owner_id,w.assigned_to))=cardinality(p_work_ids)
$$;
REVOKE ALL ON FUNCTION finnor_os.company_brain_seal_deal_rights(uuid,uuid,uuid,timestamptz,uuid[]) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION finnor_os.company_brain_seal_deal_rights(uuid,uuid,uuid,timestamptz,uuid[]) TO finnor_app;

-- One statement observes the current authority, source stamp and document
-- heads. A changed head publishes the new leaf inputs and pointer together.
-- Other authority models use the ordinary full-resource verifier.
CREATE FUNCTION finnor_os.read_company_brain_deal_cut(
  p_tenant uuid, p_employee uuid, p_deal uuid, p_key text, p_format text, p_known_body text
) RETURNS TABLE (
  body text, body_hash text, observed_at timestamptz, heads jsonb, changed boolean, revision text
)
LANGUAGE plpgsql SET search_path = pg_catalog, finnor_os SET app.tenant_id = '' SET app.user_id = '' AS $$
BEGIN
  IF p_deal IS NULL THEN RETURN; END IF;
  PERFORM set_config('app.tenant_id',p_tenant::text,true), set_config('app.user_id',p_employee::text,true);
  RETURN QUERY
  WITH candidate AS MATERIALIZED (
    SELECT c.*, statement_timestamp() AS checked_at, leaf.heads AS next_cut
    FROM company_brain_deal_cuts c
    JOIN company_brain_graph_heads g USING (tenant_id,subject,projection_key)
    JOIN authority_states a ON a.tenant_id=c.tenant_id AND a.revision=c.rights_revision
    JOIN users u ON u.tenant_id=c.tenant_id AND u.id=p_employee AND u.status='active' AND u.role='owner'
    CROSS JOIN LATERAL (
      SELECT count(*)::int AS found, jsonb_agg(jsonb_build_object(
        'id', h.document_id, 'currentVersionId', v.id, 'currentVersionNumber', v.version_ordinal,
        'currentContentHash', v.byte_sha256, 'currentVersionCreatedAt', v.created_at
      ) ORDER BY h.document_id) AS heads
      FROM document_version_heads h JOIN document_versions v
        ON v.tenant_id=h.tenant_id AND v.document_id=h.document_id AND v.id=h.version_id
      WHERE h.tenant_id=c.tenant_id AND h.document_id=ANY(c.document_ids) AND h.kind='current' AND h.head_key='default'
    ) leaf
    WHERE c.tenant_id=p_tenant AND c.subject=p_employee::text AND c.deal_id=p_deal
      AND c.projection_key=coalesce(p_key,
        encode(sha256(convert_to('["pe_deal","'||p_deal::text||'","'||p_employee::text||'"]','UTF8')),'hex'))
      AND c.format=p_format AND g.revision=c.base_revision
      AND c.body_hash=c.expected_body_hash
      AND statement_timestamp()>=c.recognized_at AND (c.recheck_at IS NULL OR statement_timestamp()<c.recheck_at)
      AND c.source_stamp=finnor_os.company_brain_source_stamp(p_tenant)
      AND leaf.found=cardinality(c.document_ids)
  ), advanced AS (
    UPDATE company_brain_deal_cuts d SET document_cut=c.next_cut,
      current_revision=encode(sha256(convert_to(c.base_revision||c.expected_body_hash||c.next_cut::text,'UTF8')),'hex')
    FROM candidate c WHERE (d.tenant_id,d.subject,d.projection_key)=(c.tenant_id,c.subject,c.projection_key)
      AND d.document_cut IS NOT DISTINCT FROM c.document_cut AND d.base_revision=c.base_revision
      AND c.next_cut IS DISTINCT FROM c.document_cut
    RETURNING d.current_revision
  )
  SELECT CASE WHEN c.expected_body_hash IS DISTINCT FROM p_known_body THEN c.body END, c.expected_body_hash, c.checked_at, c.next_cut,
    c.next_cut IS DISTINCT FROM c.document_cut,
    coalesce((SELECT a.current_revision FROM advanced a),c.current_revision)
  FROM candidate c WHERE c.next_cut IS NOT DISTINCT FROM c.document_cut OR EXISTS (SELECT 1 FROM advanced);
END $$;
REVOKE ALL ON FUNCTION finnor_os.read_company_brain_deal_cut(uuid,uuid,uuid,text,text,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION finnor_os.read_company_brain_deal_cut(uuid,uuid,uuid,text,text,text) TO finnor_app;

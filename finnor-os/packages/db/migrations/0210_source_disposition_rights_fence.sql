-- A logical snapshot may not restore an older grant or Work participant. The
-- source fence protects this small current-rights epoch until restore commits;
-- it does not make an epoch, a receipt, or possession of an ID an authorization.
-- Existing authority/identity/source owners remain the only permission writers.
-- The table's presence is the snapshot format gate. Existing tenants begin at
-- zero without a scan/backfill of retained Work, source or receipt history.
CREATE TABLE finnor_os.source_rights_epochs (
  tenant_id uuid PRIMARY KEY REFERENCES finnor_os.tenants(id),
  revision bigint NOT NULL DEFAULT 0 CHECK(revision>=0),
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
ALTER TABLE finnor_os.source_rights_epochs ENABLE ROW LEVEL SECURITY;
ALTER TABLE finnor_os.source_rights_epochs FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON finnor_os.source_rights_epochs
  USING(tenant_id=finnor_os.request_tenant_id())
  WITH CHECK(tenant_id=finnor_os.request_tenant_id());
-- Local/default schema privileges can include DML; SELECT grants alone would
-- not remove them and would let a caller reset its own recovery epoch.
REVOKE ALL ON finnor_os.source_rights_epochs FROM PUBLIC,finnor_app,finnor_worker;
GRANT SELECT ON finnor_os.source_rights_epochs TO finnor_app,finnor_worker;

CREATE FUNCTION finnor_os.source_rights_changed() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,finnor_os AS $$
DECLARE
  prior jsonb; next_row jsonb; column_name text; changed boolean:=false;
  prior_tenant uuid; next_tenant uuid; affected_tenant uuid;
BEGIN
  -- JSON extraction avoids referring to a field absent from another trigger's
  -- row type. Arguments are fixed column names installed by this migration.
  IF TG_OP<>'INSERT' THEN prior:=to_jsonb(OLD); END IF;
  IF TG_OP<>'DELETE' THEN next_row:=to_jsonb(NEW); END IF;
  IF TG_OP='UPDATE' THEN
    FOREACH column_name IN ARRAY TG_ARGV LOOP
      IF prior->column_name IS DISTINCT FROM next_row->column_name THEN
        changed:=true; EXIT;
      END IF;
    END LOOP;
    IF NOT changed THEN RETURN NEW; END IF;
  END IF;
  -- An observation changes source authorization only when it binds evidence
  -- to a provider scope. Other immutable provider history is not a grant.
  IF TG_TABLE_NAME='external_ref_observations'
     AND NOT (coalesce(prior->>'source_scope_id','')<>'' AND coalesce(prior->>'evidence_source_id','')<>'')
     AND NOT (coalesce(next_row->>'source_scope_id','')<>'' AND coalesce(next_row->>'evidence_source_id','')<>'')
  THEN
    IF TG_OP='DELETE' THEN RETURN OLD; ELSE RETURN NEW; END IF;
  END IF;
  prior_tenant:=(prior->>'tenant_id')::uuid;
  next_tenant:=(next_row->>'tenant_id')::uuid;
  IF coalesce(prior_tenant,next_tenant) IS NULL THEN
    RAISE EXCEPTION 'SOURCE_RIGHTS_TENANT_REQUIRED';
  END IF;
  -- Handle an administrative tenant reassignment too. Sorted acquisition avoids
  -- a cross-tenant inversion; ordinary mutations touch only one tenant.
  FOR affected_tenant IN
    SELECT DISTINCT value FROM unnest(ARRAY[prior_tenant,next_tenant]) AS value
    WHERE value IS NOT NULL ORDER BY value
  LOOP
    PERFORM pg_advisory_xact_lock(hashtextextended('source-disposition:'||affected_tenant::text,0));
    INSERT INTO finnor_os.source_rights_epochs(tenant_id,revision)
      VALUES(affected_tenant,1)
      ON CONFLICT(tenant_id) DO UPDATE
        SET revision=source_rights_epochs.revision+1,updated_at=clock_timestamp();
  END LOOP;
  IF TG_OP='DELETE' THEN RETURN OLD; ELSE RETURN NEW; END IF;
END $$;
REVOKE ALL ON FUNCTION finnor_os.source_rights_changed() FROM PUBLIC,finnor_app,finnor_worker;

-- Only named current authorization inputs are tracked. Routine Work progress,
-- summaries, source freshness observations, and retained payload history do not
-- increment an epoch. INSERT/DELETE must participate to fence new deny grants
-- and source-scope bindings, not just changes to already observed rows.
DO $$
DECLARE owner record; column_list text; arguments text;
BEGIN
  FOR owner IN SELECT * FROM (VALUES
    -- Canonical identity and the native authority revision are separate owners.
    ('users', ARRAY['id','tenant_id','email','phone_number','role','status','technician_id','primary_location_id']),
    ('authority_states', ARRAY['tenant_id','revision']),
    ('employee_roles', ARRAY['id','tenant_id','key','legacy_role','active']),
    ('employee_role_assignments', ARRAY['id','tenant_id','employee_id','role_id','resource_scope','active','effective_from','expires_at']),
    ('role_authority_grants', ARRAY['id','tenant_id','role_id','capability','resource_type','effect','max_amount_usd','max_risk','approval_required','approval_chain_id']),
    ('role_permissions', ARRAY['id','tenant_id','role','action_type','can_approve']),
    ('approval_chains', ARRAY['id','tenant_id','key','active']),
    ('approval_chain_steps', ARRAY['id','tenant_id','approval_chain_id','sequence','approver_capability','min_approvals']),
    -- The three explicit Work participant relationships govern evidence reads.
    ('works', ARRAY['id','tenant_id','created_by','current_owner_id','assigned_to']),
    ('instruction_sessions', ARRAY['id','tenant_id','user_id','work_id']),
    ('domain_actions', ARRAY['id','tenant_id','work_id']),
    ('decision_receipts', ARRAY['id','tenant_id','work_id','domain_action_id']),
    ('computer_runs', ARRAY['id','tenant_id','work_id']),
    ('work_entity_links', ARRAY['id','tenant_id','work_id','entity_type','entity_id','relationship']),
    ('employee_conversation_threads', ARRAY['id','tenant_id','owner_employee_id','visibility']),
    -- Identity access resolves current team/location and application bindings.
    ('tenant_locations', ARRAY['id','tenant_id','active']),
    ('org_units', ARRAY['id','tenant_id','location_id','active']),
    ('org_unit_memberships', ARRAY['id','tenant_id','org_unit_id','employee_id','active']),
    ('application_accounts', ARRAY['id','tenant_id','account_key','application','provider','provider_account_ref','status','capabilities','metadata']),
    ('auth_profiles', ARRAY['id','tenant_id','auth_profile_ref','principal_type','principal_id','application_account_id','purpose','priority','scope','credential_provider','credential_ref','credential_version','status','auth_method','connection_required','connection_status','required_scopes','granted_scopes','provider_subject_ref','token_expires_at','reauth_required_at','revoked_at','connection_revision','capabilities','restrictions']),
    ('communication_identities', ARRAY['id','tenant_id','identity_key','provider','channel','address','provider_identity_ref','status','capabilities','credential_provider','credential_ref','credential_version']),
    ('communication_identity_bindings', ARRAY['id','tenant_id','communication_identity_id','principal_type','principal_id','purpose','priority','status']),
    ('tenant_vertical_assignments', ARRAY['tenant_id','vertical_key','version','effective_from']),
    -- Source scope revocation also applies to historical provider evidence.
    ('tenant_integrations', ARRAY['id','tenant_id','capability','binding','mode','config','credential_provider','credential_ref','credential_version','application_account_id','auth_profile_id','source_policy','sync_scopes']),
    ('integration_source_scopes', ARRAY['id','tenant_id','integration_id','provider','source_kind','provider_scope_type','provider_resource_id','provider_parent_id','scope_key','enabled','root_binding_type','root_binding_id','permission_mode','required_permissions','effective_permissions','provider_restriction_method','disabled_at']),
    ('external_ref_observations', ARRAY['id','tenant_id','source_scope_id','evidence_source_id']),
    -- Generated committee/calculation exports require their current PE source
    -- link and committee resource scope, not only a readable document version.
    ('pe_document_links', ARRAY['id','tenant_id','deal_id','entity_type','entity_id','document_id','link_role','archived_at']),
    ('pe_evidence_links', ARRAY['id','tenant_id','deal_id','entity_type','entity_id','evidence_source_id','evidence_version_id','relationship','archived_at']),
    ('pe_ic_cases', ARRAY['id','tenant_id','deal_id','investment_case_id']),
    -- X1 source/subject consent is explicit, versioned and time bounded.
    ('x1_source_grants', ARRAY['id','tenant_id','work_id','principal_id','institution_id','source_id','source_class','purpose','acquisition_kind','document_id','document_version_id','integration_id','provider','adapter_scope','external_object_type','external_id','protocol','revision','original_sha256','expected_object_ids','expected_subject_registrations','version','valid_from','expires_at','revoked_at']),
    ('x1_work_mandates', ARRAY['id','tenant_id','work_id','principal_id','institution_id','standing_id','revision','rules','valid_from','expires_at','revoked_at']),
    ('x1_subject_identity_bindings', ARRAY['id','tenant_id','institution_id','source_id','registration_id','subject_user_id','evidence_source_id','evidence_version_id','valid_from','expires_at','revoked_at','revision']),
    ('x1_subject_consents', ARRAY['id','tenant_id','subject_user_id','institution_id','source_class','purpose','granted_at','expires_at','revoked_at','revision']),
    -- Archive and current-head rules have the disposition journal. Ownership
    -- and provider identity are separate inputs to exact-source authority.
    ('documents', ARRAY['id','tenant_id','created_by','source_system','external_id'])
  ) AS owners(table_name,columns)
  LOOP
    SELECT string_agg(quote_ident(c),','),string_agg(quote_literal(c),',')
      INTO column_list,arguments FROM unnest(owner.columns) AS c;
    EXECUTE format('CREATE TRIGGER source_rights_fence BEFORE INSERT OR DELETE OR UPDATE OF %s ON finnor_os.%I
      FOR EACH ROW EXECUTE FUNCTION finnor_os.source_rights_changed(%s)',column_list,owner.table_name,arguments);
  END LOOP;
END $$;

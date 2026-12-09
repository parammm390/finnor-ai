CREATE OR REPLACE FUNCTION finnor_os.assert_ic_condition_mutation() RETURNS trigger
LANGUAGE plpgsql SET search_path=pg_catalog,finnor_os AS $$
DECLARE prior jsonb:=CASE WHEN TG_OP='INSERT' THEN '{}'::jsonb ELSE to_jsonb(OLD) END; body jsonb:=to_jsonb(NEW);
DECLARE process_state text;
BEGIN
  IF TG_OP='INSERT' THEN
    SELECT state INTO process_state FROM finnor_os.pe_ic_cases WHERE tenant_id=NEW.tenant_id AND id=NEW.ic_case_id;
    IF process_state IN ('DECIDED','WITHDRAWN','SUPERSEDED') OR process_state IS NULL THEN
      RAISE EXCEPTION 'terminal or missing ICCase cannot receive a new IC Condition';
    END IF;
    IF NEW.state<>'PROPOSED' OR NEW.version<>1 THEN RAISE EXCEPTION 'IC Condition must start PROPOSED at version 1'; END IF;
    IF (SELECT count(*) FROM finnor_os.pe_ic_conditions WHERE tenant_id=NEW.tenant_id AND ic_case_id=NEW.ic_case_id AND state IN ('PROPOSED','ACTIVE'))>=50 THEN
      RAISE EXCEPTION 'IC active Condition limit exceeded (50)';
    END IF;
  ELSE
    IF (prior-ARRAY['state','version','verified_by','waiver_reason','waiver_authority_decision_id','waiver_decision_receipt_id','source_decision_id','resolved_at','updated_at'])
      IS DISTINCT FROM (body-ARRAY['state','version','verified_by','waiver_reason','waiver_authority_decision_id','waiver_decision_receipt_id','source_decision_id','resolved_at','updated_at']) THEN
      RAISE EXCEPTION 'IC Condition identity/meaning cannot be patched';
    END IF;
    IF NEW.version<>OLD.version+1 THEN RAISE EXCEPTION 'stale IC Condition version'; END IF;
    IF NOT (
      (OLD.state='PROPOSED' AND NEW.state IN ('ACTIVE','SUPERSEDED')) OR
      (OLD.state='ACTIVE' AND NEW.state IN ('SATISFIED','WAIVED','FAILED','SUPERSEDED')) OR
      (OLD.state IN ('SATISFIED','WAIVED','FAILED') AND NEW.state='SUPERSEDED') OR
      (OLD.state='SATISFIED' AND NEW.state='SATISFIED' AND OLD.required AND OLD.condition_type='PRE_DECISION'
       AND NEW.resolved_at>OLD.resolved_at AND EXISTS (
         SELECT 1 FROM finnor_os.pe_ic_cases ic
          WHERE ic.tenant_id=NEW.tenant_id AND ic.id=NEW.ic_case_id AND ic.state NOT IN ('DECIDED','WITHDRAWN','SUPERSEDED')
       ) AND EXISTS (
         SELECT 1 FROM finnor_os.pe_ic_source_links fresh
          WHERE fresh.tenant_id=NEW.tenant_id AND fresh.ic_case_id=NEW.ic_case_id
            AND fresh.owner_kind='CONDITION' AND fresh.owner_id=NEW.id AND fresh.relationship='VERIFIES'
            AND fresh.created_by=NEW.verified_by AND fresh.created_at>OLD.resolved_at AND fresh.created_at<=NEW.resolved_at
            AND (fresh.expires_at IS NULL OR fresh.expires_at>NEW.resolved_at)
            AND EXISTS (
              SELECT 1 FROM finnor_os.pe_ic_source_links previous
               WHERE previous.tenant_id=fresh.tenant_id AND previous.ic_case_id=fresh.ic_case_id
                 AND previous.owner_kind='CONDITION' AND previous.owner_id=fresh.owner_id AND previous.relationship='VERIFIES'
                 AND previous.created_at<=OLD.resolved_at
            )
            AND NOT EXISTS (
              SELECT 1 FROM finnor_os.pe_ic_source_links previous
               WHERE previous.tenant_id=fresh.tenant_id AND previous.ic_case_id=fresh.ic_case_id
                 AND previous.owner_kind='CONDITION' AND previous.owner_id=fresh.owner_id AND previous.relationship='VERIFIES'
                 AND previous.id<>fresh.id
                 AND (previous.expires_at IS NULL OR previous.expires_at>fresh.created_at)
            )
       ))
    ) THEN RAISE EXCEPTION 'invalid IC Condition transition % -> %',OLD.state,NEW.state; END IF;
  END IF;
  IF NEW.state='SATISFIED' AND NEW.evidence_required AND NOT EXISTS (
    SELECT 1 FROM finnor_os.pe_ic_source_links WHERE tenant_id=NEW.tenant_id AND owner_kind='CONDITION' AND owner_id=NEW.id AND relationship='VERIFIES'
  ) THEN RAISE EXCEPTION 'IC Condition satisfaction requires exact verification source'; END IF;
  IF NEW.state='WAIVED' AND (
    NOT finnor_os.ic_authority_allows(NEW.tenant_id,NEW.waiver_authority_decision_id,NEW.verified_by,ARRAY['ic:waive_condition'])
    OR NOT EXISTS (SELECT 1 FROM finnor_os.decision_receipts WHERE tenant_id=NEW.tenant_id AND id=NEW.waiver_decision_receipt_id AND finalized_at IS NOT NULL)
  ) THEN RAISE EXCEPTION 'IC Condition waiver requires exact Core Authority and finalized DecisionReceipt'; END IF;
  NEW.updated_at:=clock_timestamp();
  RETURN NEW;
END $$;

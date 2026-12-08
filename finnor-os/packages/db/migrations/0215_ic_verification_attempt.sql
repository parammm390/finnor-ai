ALTER TABLE finnor_os.pe_ic_source_links ADD COLUMN verification_attempt integer NOT NULL DEFAULT 1
  CHECK (verification_attempt = 1 OR (verification_attempt > 1 AND owner_kind = 'CONDITION' AND relationship = 'VERIFIES'));

DROP INDEX finnor_os.pe_ic_source_links_semantic_identity_idx;
CREATE UNIQUE INDEX pe_ic_source_links_semantic_identity_idx ON finnor_os.pe_ic_source_links(
  tenant_id,owner_kind,owner_id,source_kind,evidence_version_id,document_id,document_version_id,
  anchor_id,anchor_hash,underwriting_run_id,world_entity_type,world_entity_id,question_id,pe_risk_id,
  condition_id,relationship,verification_attempt
) NULLS NOT DISTINCT;

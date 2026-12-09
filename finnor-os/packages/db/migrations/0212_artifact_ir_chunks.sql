-- Large snapshots keep the same semantic identity and store their ordered nodes
-- in bounded chunks. Existing snapshots retain their original inline layout.
ALTER TABLE finnor_os.artifact_ir_snapshots
  ADD COLUMN chunked_node_count integer,
  ADD COLUMN inspection_directory jsonb,
  ADD CHECK ((chunked_node_count IS NULL AND inspection_directory IS NULL) OR
    (chunked_node_count > 0 AND inspection_directory IS NOT NULL AND jsonb_typeof(inspection_directory) = 'object'
      AND jsonb_typeof(ir) = 'object' AND NOT (ir ? 'nodes')));

CREATE TABLE finnor_os.artifact_ir_snapshot_chunks (
  tenant_id uuid NOT NULL,
  version_id uuid NOT NULL,
  parser_schema text NOT NULL,
  start_ordinal integer NOT NULL CHECK (start_ordinal >= 0 AND start_ordinal % 128 = 0),
  nodes jsonb NOT NULL CHECK (jsonb_typeof(nodes) = 'array'),
  node_ids jsonb GENERATED ALWAYS AS (jsonb_path_query_array(nodes, '$[*].id')) STORED,
  node_count integer GENERATED ALWAYS AS (jsonb_array_length(nodes)) STORED CHECK (node_count BETWEEN 1 AND 128),
  payload_bytes integer GENERATED ALWAYS AS (octet_length(nodes::text) - 2) STORED,
  PRIMARY KEY (tenant_id, version_id, parser_schema, start_ordinal),
  FOREIGN KEY (tenant_id, version_id, parser_schema)
    REFERENCES finnor_os.artifact_ir_snapshots (tenant_id, version_id, parser_schema)
);
CREATE INDEX artifact_ir_chunk_ids_idx ON finnor_os.artifact_ir_snapshot_chunks USING gin(node_ids);

ALTER TABLE finnor_os.artifact_ir_snapshot_chunks ENABLE ROW LEVEL SECURITY;
ALTER TABLE finnor_os.artifact_ir_snapshot_chunks FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON finnor_os.artifact_ir_snapshot_chunks
  USING (tenant_id = finnor_os.request_tenant_id())
  WITH CHECK (tenant_id = finnor_os.request_tenant_id());
REVOKE UPDATE, DELETE, TRUNCATE ON finnor_os.artifact_ir_snapshot_chunks FROM finnor_app;
GRANT SELECT, INSERT ON finnor_os.artifact_ir_snapshot_chunks TO finnor_app;
CREATE TRIGGER immutable_artifact_history BEFORE UPDATE OR DELETE ON finnor_os.artifact_ir_snapshot_chunks
  FOR EACH ROW EXECUTE FUNCTION finnor_os.reject_artifact_history_mutation();

CREATE FUNCTION finnor_os.assert_artifact_ir_chunk() RETURNS trigger
LANGUAGE plpgsql SET search_path=pg_catalog,finnor_os AS $$
DECLARE
  expected_count integer;
BEGIN
  SELECT chunked_node_count INTO expected_count FROM finnor_os.artifact_ir_snapshots
    WHERE tenant_id=NEW.tenant_id AND version_id=NEW.version_id AND parser_schema=NEW.parser_schema;
  IF expected_count IS NULL OR NEW.start_ordinal >= expected_count
    OR jsonb_array_length(NEW.nodes) <> least(128, expected_count - NEW.start_ordinal) THEN
    RAISE EXCEPTION 'Artifact snapshot chunk does not match its sealed position';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER artifact_ir_chunk_position BEFORE INSERT ON finnor_os.artifact_ir_snapshot_chunks
  FOR EACH ROW EXECUTE FUNCTION finnor_os.assert_artifact_ir_chunk();

CREATE FUNCTION finnor_os.assert_complete_artifact_ir_snapshot() RETURNS trigger
LANGUAGE plpgsql SET search_path=pg_catalog,finnor_os AS $$
DECLARE
  actual_nodes bigint;
  payload_bytes bigint;
BEGIN
  SELECT sum(node_count), sum(chunk.payload_bytes) + 2 * (count(*) - 1)
    INTO actual_nodes, payload_bytes
    FROM finnor_os.artifact_ir_snapshot_chunks AS chunk
    WHERE tenant_id=NEW.tenant_id AND version_id=NEW.version_id AND parser_schema=NEW.parser_schema;
  IF actual_nodes IS DISTINCT FROM NEW.chunked_node_count::bigint THEN
    RAISE EXCEPTION 'Artifact snapshot is missing node chunks';
  END IF;
  -- The sum restores the original JSONB separators and empty nodes array.
  IF octet_length((NEW.ir || '{"nodes":[]}'::jsonb)::text) + payload_bytes > 16777216 THEN
    RAISE EXCEPTION 'Artifact snapshot exceeds the 16 MiB IR bound';
  END IF;
  RETURN NEW;
END $$;

CREATE CONSTRAINT TRIGGER complete_artifact_ir_snapshot AFTER INSERT ON finnor_os.artifact_ir_snapshots
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW WHEN (NEW.chunked_node_count IS NOT NULL)
  EXECUTE FUNCTION finnor_os.assert_complete_artifact_ir_snapshot();

CREATE FUNCTION finnor_os.artifact_ir_anchor(
  snapshot finnor_os.artifact_ir_snapshots, anchor_id text, anchor_hash text
) RETURNS jsonb LANGUAGE plpgsql STABLE SET search_path=pg_catalog,finnor_os AS $$
DECLARE
  match_path constant jsonpath := 'strict $[*] ? (@.id == $id && @.hash == $hash)';
  match_values jsonb := jsonb_build_object('id', anchor_id, 'hash', anchor_hash);
  chunk_nodes jsonb;
  matched jsonb;
BEGIN
  IF snapshot.chunked_node_count IS NULL THEN
    RETURN jsonb_path_query_first(snapshot.ir->'nodes', match_path, match_values, true);
  END IF;
  FOR chunk_nodes IN SELECT nodes FROM finnor_os.artifact_ir_snapshot_chunks
    WHERE tenant_id=snapshot.tenant_id AND version_id=snapshot.version_id AND parser_schema=snapshot.parser_schema
      AND node_ids ? anchor_id
    ORDER BY start_ordinal
  LOOP
    matched := jsonb_path_query_first(chunk_nodes, match_path, match_values, true);
    IF matched IS NOT NULL THEN RETURN matched; END IF;
  END LOOP;
  RETURN NULL;
END $$;

CREATE FUNCTION finnor_os.materialize_artifact_ir(snapshot finnor_os.artifact_ir_snapshots)
RETURNS jsonb LANGUAGE plpgsql STABLE SET search_path=pg_catalog,finnor_os AS $$
DECLARE node_array jsonb;
BEGIN
  IF snapshot.chunked_node_count IS NULL THEN RETURN snapshot.ir; END IF;
  SELECT jsonb_agg(node.value ORDER BY chunk.start_ordinal, node.ordinality) INTO node_array
    FROM finnor_os.artifact_ir_snapshot_chunks AS chunk
    CROSS JOIN LATERAL jsonb_array_elements(chunk.nodes) WITH ORDINALITY AS node
    WHERE chunk.tenant_id=snapshot.tenant_id AND chunk.version_id=snapshot.version_id
      AND chunk.parser_schema=snapshot.parser_schema;
  RETURN snapshot.ir || jsonb_build_object('nodes', node_array);
END $$;

REVOKE EXECUTE ON FUNCTION finnor_os.assert_artifact_ir_chunk(), finnor_os.assert_complete_artifact_ir_snapshot() FROM PUBLIC;
REVOKE EXECUTE ON FUNCTION finnor_os.artifact_ir_anchor(finnor_os.artifact_ir_snapshots,text,text),
  finnor_os.materialize_artifact_ir(finnor_os.artifact_ir_snapshots) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION finnor_os.artifact_ir_anchor(finnor_os.artifact_ir_snapshots,text,text),
  finnor_os.materialize_artifact_ir(finnor_os.artifact_ir_snapshots) TO finnor_app;

CREATE OR REPLACE FUNCTION finnor_os.assert_underwriting_input_binding() RETURNS trigger
LANGUAGE plpgsql SET search_path=pg_catalog,finnor_os AS $$
DECLARE model_body jsonb; source_row record; BEGIN
  SELECT model_definition INTO model_body FROM finnor_os.underwriting_model_versions
   WHERE tenant_id=NEW.tenant_id AND investment_case_id=NEW.investment_case_id AND id=NEW.model_version_id;
  IF NOT EXISTS (SELECT 1 FROM jsonb_array_elements(model_body->'nodes') node WHERE node->>'id'=NEW.input_node_id AND node->>'kind'='input') THEN
    RAISE EXCEPTION 'underwriting input binding target is not an InputNode'; END IF;
  IF NEW.source_kind='evidence_version' THEN
    SELECT scope,tenant_id INTO source_row FROM finnor_os.evidence_source_versions WHERE id=NEW.evidence_version_id;
    IF NOT FOUND OR (source_row.scope='tenant' AND source_row.tenant_id IS DISTINCT FROM NEW.tenant_id) THEN
      RAISE EXCEPTION 'underwriting EvidenceVersion binding crosses tenant or is missing'; END IF;
  ELSIF NEW.source_kind='artifact_anchor' THEN
    IF NOT EXISTS (SELECT 1 FROM finnor_os.artifact_ir_snapshots snapshot
      WHERE snapshot.tenant_id=NEW.tenant_id AND snapshot.version_id=NEW.document_version_id
        AND finnor_os.artifact_ir_anchor(snapshot, NEW.anchor_id, NEW.anchor_hash) IS NOT NULL)
    THEN RAISE EXCEPTION 'underwriting ArtifactAnchor binding is stale, missing or crosses tenant'; END IF;
  END IF; RETURN NEW;
END $$;

CREATE OR REPLACE FUNCTION finnor_os.assert_underwriting_artifact_binding() RETURNS trigger
LANGUAGE plpgsql SET search_path=pg_catalog,finnor_os AS $$
DECLARE model_body jsonb; prior record; BEGIN
  SELECT model_definition INTO model_body FROM finnor_os.underwriting_model_versions
   WHERE tenant_id=NEW.tenant_id AND investment_case_id=NEW.investment_case_id AND id=NEW.model_version_id;
  IF NOT EXISTS (SELECT 1 FROM jsonb_array_elements(model_body->'nodes') node WHERE node->>'id'=NEW.model_node_id
    AND ((NEW.direction='input' AND node->>'kind'='input') OR (NEW.direction='output' AND node->>'kind'='output'))) THEN
    RAISE EXCEPTION 'underwriting artifact binding direction does not match model node'; END IF;
  IF NOT EXISTS (SELECT 1 FROM finnor_os.artifact_ir_snapshots snapshot
    WHERE snapshot.tenant_id=NEW.tenant_id AND snapshot.version_id=NEW.document_version_id
      AND snapshot.kind IN ('xlsx','xlsm') AND finnor_os.artifact_ir_anchor(snapshot, NEW.anchor_id, NEW.anchor_hash) IS NOT NULL)
  THEN RAISE EXCEPTION 'underwriting artifact binding requires an exact current SpreadsheetIR anchor'; END IF;
  IF NEW.supersedes_binding_id IS NOT NULL THEN
    SELECT * INTO prior FROM finnor_os.underwriting_artifact_bindings WHERE tenant_id=NEW.tenant_id AND id=NEW.supersedes_binding_id;
    IF NOT FOUND OR prior.investment_case_id<>NEW.investment_case_id OR prior.model_node_id<>NEW.model_node_id OR prior.direction<>NEW.direction THEN
      RAISE EXCEPTION 'underwriting artifact binding supersession crosses identity'; END IF;
    IF NEW.binding_version<>prior.binding_version+1 THEN RAISE EXCEPTION 'underwriting artifact binding revision must increment exactly once'; END IF;
  ELSIF NEW.binding_version<>1 THEN RAISE EXCEPTION 'initial underwriting artifact binding version must be one'; END IF;
  RETURN NEW;
END $$;

CREATE OR REPLACE FUNCTION finnor_os.assert_ic_source_link() RETURNS trigger
LANGUAGE plpgsql SET search_path=pg_catalog,finnor_os AS $$
DECLARE owner_case uuid; owner_state text; source_row record; anchor_found boolean; process_state text;
BEGIN
  IF NEW.owner_kind='QUESTION' THEN SELECT ic_case_id,state INTO owner_case,owner_state FROM finnor_os.pe_ic_questions WHERE tenant_id=NEW.tenant_id AND id=NEW.owner_id;
  ELSIF NEW.owner_kind='RECOMMENDATION' THEN SELECT ic_case_id INTO owner_case FROM finnor_os.pe_ic_recommendations WHERE tenant_id=NEW.tenant_id AND id=NEW.owner_id;
  ELSIF NEW.owner_kind='DISSENT' THEN SELECT ic_case_id INTO owner_case FROM finnor_os.pe_ic_dissents WHERE tenant_id=NEW.tenant_id AND id=NEW.owner_id;
  ELSE SELECT ic_case_id INTO owner_case FROM finnor_os.pe_ic_conditions WHERE tenant_id=NEW.tenant_id AND id=NEW.owner_id; END IF;
  IF owner_case IS DISTINCT FROM NEW.ic_case_id THEN RAISE EXCEPTION 'IC source-link owner is missing or crosses process root'; END IF;
  IF NEW.owner_kind='QUESTION' AND owner_state NOT IN ('OPEN','ANSWERED') THEN
    RAISE EXCEPTION 'resolved, waived or superseded IC Question evidence is immutable';
  END IF;
  SELECT state INTO process_state FROM finnor_os.pe_ic_cases WHERE tenant_id=NEW.tenant_id AND id=NEW.ic_case_id;
  IF NEW.owner_kind='RECOMMENDATION' AND EXISTS (
    SELECT 1 FROM finnor_os.pe_ic_votes WHERE tenant_id=NEW.tenant_id AND recommendation_id=NEW.owner_id
  ) THEN RAISE EXCEPTION 'IC Recommendation support cannot change after an official Vote; append a new Recommendation revision'; END IF;
  IF NEW.owner_kind='DISSENT' AND process_state<>'VOTING' THEN
    RAISE EXCEPTION 'IC Dissent support may be attached only while voting is open';
  END IF;
  IF (SELECT count(*) FROM finnor_os.pe_ic_source_links
       WHERE tenant_id=NEW.tenant_id AND owner_kind=NEW.owner_kind AND owner_id=NEW.owner_id)>=100 THEN
    RAISE EXCEPTION 'IC owner source-link limit exceeded (100)';
  END IF;
  IF NEW.source_kind='EVIDENCE_VERSION' THEN
    SELECT scope,tenant_id,retrieved_at INTO source_row FROM finnor_os.evidence_source_versions WHERE id=NEW.evidence_version_id;
    IF NOT FOUND OR (source_row.scope='tenant' AND source_row.tenant_id<>NEW.tenant_id) THEN RAISE EXCEPTION 'IC EvidenceVersion crosses tenant or is missing'; END IF;
  ELSIF NEW.source_kind='ARTIFACT_ANCHOR' THEN
    SELECT EXISTS (SELECT 1 FROM finnor_os.artifact_ir_snapshots snapshot
      WHERE snapshot.tenant_id=NEW.tenant_id AND snapshot.version_id=NEW.document_version_id
        AND finnor_os.artifact_ir_anchor(snapshot, NEW.anchor_id, NEW.anchor_hash) IS NOT NULL) INTO anchor_found;
    IF NOT anchor_found THEN RAISE EXCEPTION 'IC ArtifactAnchor is stale, missing or crosses tenant'; END IF;
  ELSIF NEW.source_kind='P1_WORLD' THEN
    IF finnor_os.canonical_entity_tenant(NEW.world_entity_type,NEW.world_entity_id) IS DISTINCT FROM NEW.tenant_id
       OR finnor_os.pe_entity_deal(NEW.world_entity_type,NEW.world_entity_id) IS DISTINCT FROM NEW.deal_id THEN
      RAISE EXCEPTION 'IC P1 world reference crosses tenant/Deal or is missing';
    END IF;
  ELSIF NEW.source_kind='PE_RISK' THEN
    IF finnor_os.canonical_entity_tenant('pe_deal_risk',NEW.pe_risk_id) IS DISTINCT FROM NEW.tenant_id
       OR finnor_os.pe_entity_deal('pe_deal_risk',NEW.pe_risk_id) IS DISTINCT FROM NEW.deal_id THEN
      RAISE EXCEPTION 'IC Risk reference crosses tenant/Deal or is missing';
    END IF;
  END IF;
  RETURN NEW;
END $$;

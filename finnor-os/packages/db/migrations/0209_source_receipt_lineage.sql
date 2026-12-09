ALTER TABLE finnor_os.source_version_consumers DROP CONSTRAINT source_version_consumers_consumer_kind_check;
ALTER TABLE finnor_os.source_version_consumers ADD CONSTRAINT source_version_consumers_consumer_kind_check
 CHECK(consumer_kind IN('memory_chunk','embedding_cache','artifact_bytes','artifact_ir','artifact_binding','artifact_lineage','artifact_comment','artifact_publication','decision_receipt'));

-- Only explicitly versioned receipt citations count. A Work link or a source title
-- alone never acquires an invented historical version. Ordinals are part keys.
CREATE FUNCTION finnor_os.receipt_document_versions(p_tenant uuid,p_evidence jsonb)
RETURNS TABLE(document_id uuid,version_id uuid,part_key text) LANGUAGE sql STABLE
SET search_path=pg_catalog,finnor_os AS $$
 WITH refs AS (
  SELECT entry,ordinal,coalesce(entry->>'documentVersionId',
   CASE WHEN entry ? 'documentId' THEN entry->>'versionId' END,
   CASE WHEN entry->>'type'='document_version' THEN entry->>'id' END) AS version
  FROM jsonb_array_elements(CASE WHEN jsonb_typeof(p_evidence)='array' THEN p_evidence ELSE '[]' END)
   WITH ORDINALITY AS items(entry,ordinal)
 )
 SELECT v.document_id,v.id,'evidence:'||refs.ordinal::text
 FROM refs JOIN finnor_os.document_versions v
  ON v.tenant_id=p_tenant AND v.id=CASE WHEN refs.version ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' THEN refs.version::uuid END
 WHERE NOT(refs.entry ? 'documentId') OR refs.entry->>'documentId'=v.document_id::text
$$;
CREATE FUNCTION finnor_os.track_receipt_source_consumers() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,finnor_os AS $$
BEGIN
 DELETE FROM finnor_os.source_version_consumers
  WHERE tenant_id=NEW.tenant_id AND consumer_kind='decision_receipt' AND consumer_id=NEW.id;
 INSERT INTO finnor_os.source_version_consumers(tenant_id,document_id,version_id,consumer_kind,consumer_id,part_key)
 SELECT NEW.tenant_id,ref.document_id,ref.version_id,'decision_receipt',NEW.id,ref.part_key
 FROM finnor_os.receipt_document_versions(NEW.tenant_id,NEW.evidence) ref;
 RETURN NEW;
END $$;
CREATE TRIGGER source_consumers AFTER INSERT OR UPDATE OF evidence ON finnor_os.decision_receipts
 FOR EACH ROW EXECUTE FUNCTION finnor_os.track_receipt_source_consumers();
INSERT INTO finnor_os.source_version_consumers(tenant_id,document_id,version_id,consumer_kind,consumer_id,part_key)
 SELECT r.tenant_id,ref.document_id,ref.version_id,'decision_receipt',r.id,ref.part_key
 FROM finnor_os.decision_receipts r CROSS JOIN LATERAL finnor_os.receipt_document_versions(r.tenant_id,r.evidence) ref
 ON CONFLICT DO NOTHING;

CREATE FUNCTION finnor_os.track_publication_source_consumers() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,finnor_os AS $$
BEGIN
 INSERT INTO finnor_os.source_version_consumers(tenant_id,document_id,version_id,consumer_kind,consumer_id,part_key)
 SELECT NEW.tenant_id,NEW.document_id,ref.id,'artifact_publication',NEW.id,ref.part
 FROM (VALUES(NEW.local_version_id,'local'),(NEW.base_version_id,'base'),(NEW.readback_version_id,'readback')) ref(id,part)
 WHERE ref.id IS NOT NULL ON CONFLICT DO NOTHING;
 RETURN NEW;
END $$;
CREATE TRIGGER source_consumers AFTER INSERT OR UPDATE OF readback_version_id ON finnor_os.artifact_publications
 FOR EACH ROW EXECUTE FUNCTION finnor_os.track_publication_source_consumers();
INSERT INTO finnor_os.source_version_consumers(tenant_id,document_id,version_id,consumer_kind,consumer_id,part_key)
 SELECT p.tenant_id,p.document_id,ref.id,'artifact_publication',p.id,ref.part
 FROM finnor_os.artifact_publications p
 CROSS JOIN LATERAL (VALUES(p.local_version_id,'local'),(p.base_version_id,'base'),(p.readback_version_id,'readback')) ref(id,part)
 WHERE ref.id IS NOT NULL ON CONFLICT DO NOTHING;
REVOKE ALL ON FUNCTION finnor_os.receipt_document_versions(uuid,jsonb),finnor_os.track_receipt_source_consumers(),
 finnor_os.track_publication_source_consumers() FROM PUBLIC,finnor_app,finnor_worker;

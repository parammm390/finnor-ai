-- Source archive/supersession is a current-use rule, NOT byte erasure. Immutable
-- versions, receipts, citations and reconciliation remain under their owners.
-- Retention tombstones describe only rows the existing purge actually disposed.
CREATE TABLE finnor_os.source_disposition_epochs (
 tenant_id uuid PRIMARY KEY REFERENCES finnor_os.tenants(id),
 revision bigint NOT NULL DEFAULT 0 CHECK(revision>=0),
 updated_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
CREATE TABLE finnor_os.source_disposition_events (
 tenant_id uuid NOT NULL REFERENCES finnor_os.tenants(id), revision bigint NOT NULL,
 kind text NOT NULL CHECK(kind IN('document_archive','document_head','retention_policy','retention_hold','retention_purge')),
 document_id uuid, version_id uuid, payload jsonb NOT NULL DEFAULT '{}',
 effective_at timestamptz NOT NULL DEFAULT clock_timestamp(),
 PRIMARY KEY(tenant_id,revision), CHECK(octet_length(payload::text)<=16384)
);
CREATE INDEX source_disposition_document_idx ON finnor_os.source_disposition_events(tenant_id,document_id,revision)
 WHERE document_id IS NOT NULL;
CREATE TABLE finnor_os.retention_disposition_tombstones (
 tenant_id uuid NOT NULL, resource_type text NOT NULL CHECK(resource_type IN('call','message','job','computer_artifact','model_record','operational_delta')),
 resource_id uuid NOT NULL, operation text NOT NULL CHECK(operation IN('scrub','delete')),
 revision bigint NOT NULL, disposed_at timestamptz NOT NULL DEFAULT clock_timestamp(),
 PRIMARY KEY(tenant_id,resource_type,resource_id,revision),
 FOREIGN KEY(tenant_id,revision) REFERENCES finnor_os.source_disposition_events(tenant_id,revision)
);
CREATE INDEX retention_tombstones_revision_idx ON finnor_os.retention_disposition_tombstones(tenant_id,revision);

-- Part boundaries preserve mixed-source ownership, including shared hash caches.
-- These are locators; payload access still goes through the original owner.
CREATE TABLE finnor_os.source_version_consumers (
 tenant_id uuid NOT NULL, document_id uuid NOT NULL, version_id uuid NOT NULL,
 consumer_kind text NOT NULL CHECK(consumer_kind IN('memory_chunk','embedding_cache','artifact_bytes','artifact_ir','artifact_binding','artifact_lineage','artifact_comment','artifact_publication')),
 consumer_id uuid NOT NULL, part_key text NOT NULL DEFAULT '', content_hash text,
 PRIMARY KEY(tenant_id,document_id,version_id,consumer_kind,consumer_id,part_key),
 FOREIGN KEY(tenant_id,document_id,version_id) REFERENCES finnor_os.document_versions(tenant_id,document_id,id),
 CHECK(length(part_key)<=4096), CHECK(content_hash IS NULL OR content_hash ~ '^[0-9a-f]{64}$')
);
CREATE INDEX source_consumers_reverse_idx ON finnor_os.source_version_consumers(tenant_id,consumer_kind,consumer_id);
CREATE INDEX source_consumers_cache_part_idx ON finnor_os.source_version_consumers(tenant_id,part_key)
 WHERE consumer_kind='embedding_cache';
CREATE INDEX embeddings_source_cache_hash_idx ON finnor_os.embeddings(tenant_id,content_hash,document_id,document_version_id)
 WHERE document_version_id IS NOT NULL;

CREATE FUNCTION finnor_os.lock_source_disposition(p_tenant uuid,p_write boolean DEFAULT false)
RETURNS void LANGUAGE plpgsql SET search_path=pg_catalog,finnor_os AS $$
BEGIN
 IF p_tenant IS DISTINCT FROM finnor_os.request_tenant_id() THEN
  RAISE EXCEPTION 'SOURCE_DISPOSITION_TENANT_REQUIRED';
 END IF;
 IF p_write THEN PERFORM pg_advisory_xact_lock(hashtextextended('source-disposition:'||p_tenant::text,0));
 ELSE PERFORM pg_advisory_xact_lock_shared(hashtextextended('source-disposition:'||p_tenant::text,0)); END IF;
END $$;

-- Trigger-only writer. It does not expose an unscoped mutation RPC.
CREATE FUNCTION finnor_os.record_source_disposition(p_tenant uuid,p_kind text,p_document uuid,p_version uuid,p_payload jsonb)
RETURNS bigint LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,finnor_os AS $$
DECLARE r bigint;
BEGIN
 PERFORM pg_advisory_xact_lock(hashtextextended('source-disposition:'||p_tenant::text,0));
 INSERT INTO finnor_os.source_disposition_epochs(tenant_id,revision) VALUES(p_tenant,1)
 ON CONFLICT(tenant_id) DO UPDATE SET revision=source_disposition_epochs.revision+1,updated_at=clock_timestamp()
 RETURNING revision INTO r;
 INSERT INTO finnor_os.source_disposition_events(tenant_id,revision,kind,document_id,version_id,payload)
 VALUES(p_tenant,r,p_kind,p_document,p_version,p_payload);
 RETURN r;
END $$;
CREATE FUNCTION finnor_os.begin_retention_disposition(p_tenant uuid)
RETURNS TABLE(revision bigint,cutoff timestamptz) LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,finnor_os AS $$
BEGIN
 IF p_tenant IS DISTINCT FROM finnor_os.request_tenant_id() THEN RAISE EXCEPTION 'SOURCE_DISPOSITION_TENANT_REQUIRED'; END IF;
 -- The TypeScript retention owner uses Date cutoffs (millisecond precision).
 -- Capture that exact server instant before journaling so restore's seven-day
 -- delta window matches the original deletes, even at a cutoff boundary.
 cutoff:=date_trunc('milliseconds',clock_timestamp());
 revision:=finnor_os.record_source_disposition(p_tenant,'retention_purge',NULL,NULL,jsonb_build_object('cutoffAt',cutoff));
 PERFORM set_config('app.retention_revision',revision::text,true);
 RETURN NEXT;
END $$;
CREATE FUNCTION finnor_os.source_disposition_changed() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,finnor_os AS $$
DECLARE r jsonb; t uuid;
BEGIN
 r:=CASE WHEN TG_OP='DELETE' THEN to_jsonb(OLD) ELSE to_jsonb(NEW) END;
 t:=(r->>'tenant_id')::uuid;
 IF TG_TABLE_NAME='documents' THEN
  IF NEW.archived_at IS NOT DISTINCT FROM OLD.archived_at THEN RETURN NEW; END IF;
  PERFORM finnor_os.record_source_disposition(t,'document_archive',NEW.id,NULL,jsonb_build_object('archivedAt',NEW.archived_at));
 ELSIF TG_TABLE_NAME='document_version_heads' THEN
  IF r->>'kind'<>'current' OR r->>'head_key'<>'default' THEN RETURN COALESCE(NEW,OLD); END IF;
  IF TG_OP='UPDATE' AND NEW.version_id=OLD.version_id THEN RETURN NEW; END IF;
  PERFORM finnor_os.record_source_disposition(t,'document_head',(r->>'document_id')::uuid,
   CASE WHEN TG_OP='DELETE' THEN NULL ELSE (r->>'version_id')::uuid END,
   jsonb_build_object('headKind','current','headKey','default','operation',TG_OP));
 ELSIF TG_TABLE_NAME='data_retention_holds' THEN
  PERFORM finnor_os.record_source_disposition(t,'retention_hold',NULL,NULL,
   jsonb_build_object('resourceType',r->>'resource_type','resourceId',r->>'resource_id','active',TG_OP<>'DELETE' AND r->>'released_at' IS NULL));
 ELSE
  PERFORM finnor_os.record_source_disposition(t,'retention_policy',NULL,NULL,
   jsonb_build_object('table',TG_TABLE_NAME,'operation',TG_OP,'dataClass',r->>'data_class','days',r->'retention_days','held',r->'legal_hold'));
 END IF;
 RETURN COALESCE(NEW,OLD);
END $$;
CREATE TRIGGER source_disposition_archive BEFORE UPDATE OF archived_at ON finnor_os.documents
 FOR EACH ROW EXECUTE FUNCTION finnor_os.source_disposition_changed();
CREATE TRIGGER source_disposition_head BEFORE INSERT OR UPDATE OR DELETE ON finnor_os.document_version_heads
 FOR EACH ROW EXECUTE FUNCTION finnor_os.source_disposition_changed();
CREATE TRIGGER source_disposition_hold BEFORE INSERT OR UPDATE OR DELETE ON finnor_os.data_retention_holds
 FOR EACH ROW EXECUTE FUNCTION finnor_os.source_disposition_changed();
CREATE TRIGGER source_disposition_policy BEFORE INSERT OR UPDATE OR DELETE ON finnor_os.tenant_data_retention_policies
 FOR EACH ROW EXECUTE FUNCTION finnor_os.source_disposition_changed();
CREATE TRIGGER source_disposition_class_policy BEFORE INSERT OR UPDATE OR DELETE ON finnor_os.tenant_retention_policies
 FOR EACH ROW EXECUTE FUNCTION finnor_os.source_disposition_changed();

CREATE FUNCTION finnor_os.record_retention_tombstone() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,finnor_os AS $$
DECLARE r bigint; t uuid; k text; op text;
BEGIN
 r:=nullif(current_setting('app.retention_revision',true),'')::bigint;
 IF r IS NULL THEN RETURN COALESCE(NEW,OLD); END IF;
 IF TG_TABLE_NAME='jobs' THEN t:=nullif(OLD.payload->>'tenantId','')::uuid;
 ELSE t:=OLD.tenant_id; END IF;
 IF t IS DISTINCT FROM finnor_os.request_tenant_id() THEN RAISE EXCEPTION 'RETENTION_TOMBSTONE_TENANT_MISMATCH'; END IF;
 IF NOT EXISTS(SELECT 1 FROM finnor_os.source_disposition_events e WHERE e.tenant_id=t AND e.revision=r AND e.kind='retention_purge')
  THEN RAISE EXCEPTION 'RETENTION_TOMBSTONE_REVISION_MISMATCH'; END IF;
 IF TG_TABLE_NAME='calls' THEN
  IF NEW.transcript IS NOT NULL OR NEW.from_number IS NOT NULL OR NEW.to_number IS NOT NULL OR NEW.recording_url IS NOT NULL OR NEW.raw<>'{}'::jsonb THEN RETURN NEW; END IF;
 ELSIF TG_TABLE_NAME='computer_artifacts' THEN
  IF NEW.content IS NOT NULL OR NEW.storage_ref IS NOT NULL THEN RETURN NEW; END IF;
 END IF;
 k:=CASE TG_TABLE_NAME WHEN 'calls' THEN 'call' WHEN 'messages' THEN 'message' WHEN 'jobs' THEN 'job'
  WHEN 'computer_artifacts' THEN 'computer_artifact' WHEN 'llm_calls' THEN 'model_record' ELSE 'operational_delta' END;
 op:=CASE WHEN TG_OP='DELETE' THEN 'delete' ELSE 'scrub' END;
 INSERT INTO finnor_os.retention_disposition_tombstones(tenant_id,resource_type,resource_id,operation,revision)
 VALUES(t,k,OLD.id,op,r) ON CONFLICT(tenant_id,resource_type,resource_id,revision) DO NOTHING;
 RETURN COALESCE(NEW,OLD);
END $$;
CREATE TRIGGER retention_tombstone AFTER UPDATE OF transcript,from_number,to_number,recording_url,raw ON finnor_os.calls
 FOR EACH ROW EXECUTE FUNCTION finnor_os.record_retention_tombstone();
CREATE TRIGGER retention_tombstone AFTER DELETE ON finnor_os.messages FOR EACH ROW EXECUTE FUNCTION finnor_os.record_retention_tombstone();
CREATE TRIGGER retention_tombstone AFTER DELETE ON finnor_os.jobs FOR EACH ROW EXECUTE FUNCTION finnor_os.record_retention_tombstone();
CREATE TRIGGER retention_tombstone AFTER UPDATE OF content,storage_ref ON finnor_os.computer_artifacts FOR EACH ROW EXECUTE FUNCTION finnor_os.record_retention_tombstone();
CREATE TRIGGER retention_tombstone AFTER DELETE ON finnor_os.llm_calls FOR EACH ROW EXECUTE FUNCTION finnor_os.record_retention_tombstone();

CREATE FUNCTION finnor_os.track_source_version_consumer() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,finnor_os AS $$
DECLARE v uuid; d uuid; k text; p text; h text; t uuid; consumer uuid;
BEGIN
 t:=COALESCE(NEW.tenant_id,OLD.tenant_id);
 IF TG_TABLE_NAME='embedding_cache' THEN
  IF TG_OP='DELETE' THEN
   DELETE FROM finnor_os.source_version_consumers WHERE tenant_id=t AND consumer_kind='embedding_cache' AND consumer_id=OLD.id;
   RETURN OLD;
  END IF;
  INSERT INTO finnor_os.source_version_consumers(tenant_id,document_id,version_id,consumer_kind,consumer_id,part_key,content_hash)
  SELECT t,e.document_id,e.document_version_id,'embedding_cache',NEW.id,e.id::text,e.content_hash
   FROM finnor_os.embeddings e WHERE e.tenant_id=t AND e.content_hash=NEW.content_hash AND e.document_version_id IS NOT NULL
  ON CONFLICT DO NOTHING;
  RETURN NEW;
 END IF;
 IF TG_TABLE_NAME='embeddings' THEN
  IF TG_OP IN('UPDATE','DELETE') THEN
   DELETE FROM finnor_os.source_version_consumers WHERE tenant_id=t AND consumer_kind='memory_chunk' AND consumer_id=OLD.id;
   DELETE FROM finnor_os.source_version_consumers WHERE tenant_id=t AND consumer_kind='embedding_cache' AND part_key=OLD.id::text;
  END IF;
  IF TG_OP='DELETE' THEN RETURN OLD; END IF;
  IF NEW.document_version_id IS NULL THEN RETURN NEW; END IF;
  v:=NEW.document_version_id; d:=NEW.document_id; k:='memory_chunk'; p:=''; h:=NEW.content_hash; consumer:=NEW.id;
 ELSIF TG_TABLE_NAME='document_version_contents' THEN v:=NEW.version_id;k:='artifact_bytes';p:='';h:=NEW.sha256;consumer:=v;
 ELSIF TG_TABLE_NAME='artifact_ir_snapshots' THEN v:=NEW.version_id;k:='artifact_ir';p:=NEW.parser_schema;h:=NEW.semantic_hash;consumer:=v;
 ELSIF TG_TABLE_NAME='artifact_bindings' THEN v:=NEW.version_id;k:='artifact_binding';p:=NEW.anchor_id;h:=NEW.anchor_hash;consumer:=NEW.id;
 ELSIF TG_TABLE_NAME='artifact_comments' THEN v:=NEW.version_id;k:='artifact_comment';p:=NEW.anchor_id;h:=NEW.anchor_hash;consumer:=NEW.id;
 ELSIF TG_TABLE_NAME='artifact_lineage_edges' THEN v:=NEW.source_version_id;k:='artifact_lineage';p:=NEW.relation;consumer:=NEW.id;
 ELSE RETURN NEW;
 END IF;
 SELECT document_id INTO d FROM finnor_os.document_versions WHERE tenant_id=t AND id=v;
 IF d IS NULL THEN RAISE EXCEPTION 'SOURCE_CONSUMER_VERSION_MISSING'; END IF;
 INSERT INTO finnor_os.source_version_consumers(tenant_id,document_id,version_id,consumer_kind,consumer_id,part_key,content_hash)
 VALUES(t,d,v,k,consumer,p,h) ON CONFLICT DO NOTHING;
 IF TG_TABLE_NAME='embeddings' THEN
  INSERT INTO finnor_os.source_version_consumers(tenant_id,document_id,version_id,consumer_kind,consumer_id,part_key,content_hash)
  SELECT t,d,v,'embedding_cache',c.id,NEW.id::text,NEW.content_hash
  FROM finnor_os.embedding_cache c WHERE c.tenant_id=t AND c.content_hash=NEW.content_hash ON CONFLICT DO NOTHING;
 ELSIF TG_TABLE_NAME='artifact_bindings' THEN
  IF NEW.target_kind='document_version' THEN
   INSERT INTO finnor_os.source_version_consumers(tenant_id,document_id,version_id,consumer_kind,consumer_id,part_key,content_hash)
   SELECT t,version.document_id,version.id,'artifact_binding',NEW.id,'target:'||coalesce(NEW.target_anchor,''),NULL
   FROM finnor_os.document_versions version WHERE version.tenant_id=t AND version.id=NEW.target_id ON CONFLICT DO NOTHING;
  END IF;
 END IF;
 RETURN NEW;
END $$;

CREATE FUNCTION finnor_os.immutable_disposition_evidence() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN RAISE EXCEPTION 'SOURCE_DISPOSITION_EVIDENCE_IMMUTABLE'; END $$;
CREATE TRIGGER immutable_disposition BEFORE UPDATE OR DELETE ON finnor_os.source_disposition_events
 FOR EACH ROW EXECUTE FUNCTION finnor_os.immutable_disposition_evidence();
CREATE TRIGGER immutable_disposition BEFORE UPDATE OR DELETE ON finnor_os.retention_disposition_tombstones
 FOR EACH ROW EXECUTE FUNCTION finnor_os.immutable_disposition_evidence();
CREATE TRIGGER source_consumer AFTER INSERT OR DELETE OR UPDATE OF document_id,document_version_id,content_hash ON finnor_os.embeddings
 FOR EACH ROW EXECUTE FUNCTION finnor_os.track_source_version_consumer();
CREATE TRIGGER source_consumer AFTER INSERT OR DELETE ON finnor_os.embedding_cache
 FOR EACH ROW EXECUTE FUNCTION finnor_os.track_source_version_consumer();
DO $$ DECLARE t text; BEGIN
 FOREACH t IN ARRAY ARRAY['document_version_contents','artifact_ir_snapshots','artifact_bindings','artifact_comments','artifact_lineage_edges'] LOOP
  EXECUTE format('CREATE TRIGGER source_consumer AFTER INSERT ON finnor_os.%I FOR EACH ROW EXECUTE FUNCTION finnor_os.track_source_version_consumer()',t);
 END LOOP;
END $$;

-- One charged migration/backfill, never repeated by a disposition change.
INSERT INTO finnor_os.source_version_consumers(tenant_id,document_id,version_id,consumer_kind,consumer_id,part_key,content_hash)
 SELECT e.tenant_id,e.document_id,e.document_version_id,'memory_chunk',e.id,'',e.content_hash FROM finnor_os.embeddings e WHERE e.document_version_id IS NOT NULL
 UNION ALL SELECT e.tenant_id,e.document_id,e.document_version_id,'embedding_cache',c.id,e.id::text,e.content_hash FROM finnor_os.embeddings e JOIN finnor_os.embedding_cache c ON c.tenant_id=e.tenant_id AND c.content_hash=e.content_hash WHERE e.document_version_id IS NOT NULL
 UNION ALL SELECT c.tenant_id,v.document_id,c.version_id,'artifact_bytes',c.version_id,'',c.sha256 FROM finnor_os.document_version_contents c JOIN finnor_os.document_versions v ON v.tenant_id=c.tenant_id AND v.id=c.version_id
 UNION ALL SELECT c.tenant_id,v.document_id,c.version_id,'artifact_ir',c.version_id,c.parser_schema,c.semantic_hash FROM finnor_os.artifact_ir_snapshots c JOIN finnor_os.document_versions v ON v.tenant_id=c.tenant_id AND v.id=c.version_id
 UNION ALL SELECT c.tenant_id,v.document_id,c.version_id,'artifact_binding',c.id,c.anchor_id,c.anchor_hash FROM finnor_os.artifact_bindings c JOIN finnor_os.document_versions v ON v.tenant_id=c.tenant_id AND v.id=c.version_id
 UNION ALL SELECT c.tenant_id,v.document_id,c.target_id,'artifact_binding',c.id,'target:'||coalesce(c.target_anchor,''),NULL FROM finnor_os.artifact_bindings c JOIN finnor_os.document_versions v ON v.tenant_id=c.tenant_id AND v.id=c.target_id WHERE c.target_kind='document_version'
 UNION ALL SELECT c.tenant_id,v.document_id,c.version_id,'artifact_comment',c.id,c.anchor_id,c.anchor_hash FROM finnor_os.artifact_comments c JOIN finnor_os.document_versions v ON v.tenant_id=c.tenant_id AND v.id=c.version_id
 UNION ALL SELECT c.tenant_id,v.document_id,c.source_version_id,'artifact_lineage',c.id,c.relation,NULL FROM finnor_os.artifact_lineage_edges c JOIN finnor_os.document_versions v ON v.tenant_id=c.tenant_id AND v.id=c.source_version_id
 ON CONFLICT DO NOTHING;

DO $$ DECLARE t text; BEGIN
 FOREACH t IN ARRAY ARRAY['source_disposition_epochs','source_disposition_events','retention_disposition_tombstones','source_version_consumers'] LOOP
  EXECUTE format('ALTER TABLE finnor_os.%I ENABLE ROW LEVEL SECURITY',t);
  EXECUTE format('ALTER TABLE finnor_os.%I FORCE ROW LEVEL SECURITY',t);
  EXECUTE format('CREATE POLICY tenant_isolation ON finnor_os.%I USING(tenant_id=finnor_os.request_tenant_id()) WITH CHECK(tenant_id=finnor_os.request_tenant_id())',t);
  -- SELECT does not revoke permissive schema defaults. Only the fenced owner
  -- functions/triggers may create journal, epoch, tombstone or lineage rows.
  EXECUTE format('REVOKE ALL ON finnor_os.%I FROM PUBLIC,finnor_app,finnor_worker',t);
  EXECUTE format('GRANT SELECT ON finnor_os.%I TO finnor_app,finnor_worker',t);
 END LOOP;
END $$;
REVOKE ALL ON FUNCTION finnor_os.record_source_disposition(uuid,text,uuid,uuid,jsonb),
 finnor_os.source_disposition_changed(),finnor_os.record_retention_tombstone(),finnor_os.track_source_version_consumer(),
 finnor_os.begin_retention_disposition(uuid),finnor_os.lock_source_disposition(uuid,boolean),finnor_os.immutable_disposition_evidence() FROM PUBLIC,finnor_app,finnor_worker;
GRANT EXECUTE ON FUNCTION finnor_os.lock_source_disposition(uuid,boolean),finnor_os.begin_retention_disposition(uuid) TO finnor_app,finnor_worker;

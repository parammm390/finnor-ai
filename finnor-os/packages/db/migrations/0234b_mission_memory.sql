-- Original commitments stay on WorkInput. Only explicitly recorded, source-pinned
-- decisions live here. Neither employee messages nor generated checkpoints are copied.
CREATE TABLE finnor_os.mission_records (
  tenant_id uuid NOT NULL,
  id uuid NOT NULL DEFAULT gen_random_uuid(),
  work_id uuid NOT NULL,
  input_id uuid NOT NULL,
  observer_id uuid NOT NULL,
  entity_type text NOT NULL,
  entity_id uuid NOT NULL,
  kind text NOT NULL CHECK (kind IN ('verified_observation','inference','rejected_alternative','negative_result','obligation','lesson')),
  purpose text NOT NULL CHECK (purpose IN ('planning','learning','planning_and_learning')),
  subject text NOT NULL CHECK (length(subject) BETWEEN 1 AND 160),
  decision_at timestamptz NOT NULL,
  effective_at timestamptz NOT NULL,
  known_at timestamptz NOT NULL DEFAULT date_trunc('milliseconds',clock_timestamp()),
  expires_at timestamptz,
  supersedes uuid,
  body jsonb NOT NULL CHECK (jsonb_typeof(body)='object' AND octet_length(body::text)<=32768),
  PRIMARY KEY (tenant_id,id),
  FOREIGN KEY (tenant_id,work_id) REFERENCES finnor_os.works(tenant_id,id),
  FOREIGN KEY (tenant_id,input_id) REFERENCES finnor_os.work_inputs(tenant_id,id),
  FOREIGN KEY (tenant_id,observer_id) REFERENCES finnor_os.users(tenant_id,id),
  FOREIGN KEY (tenant_id,supersedes) REFERENCES finnor_os.mission_records(tenant_id,id),
  UNIQUE (tenant_id,supersedes),
  CHECK (decision_at <= known_at AND (expires_at IS NULL OR expires_at > greatest(known_at,effective_at))),
  CHECK ((kind='obligation')=(expires_at IS NULL))
);
CREATE INDEX mission_scope ON finnor_os.mission_records(tenant_id,entity_type,entity_id,work_id,kind);

CREATE TABLE finnor_os.mission_sources (
  tenant_id uuid NOT NULL,
  record_id uuid NOT NULL,
  document_id uuid NOT NULL,
  version_id uuid NOT NULL,
  PRIMARY KEY (tenant_id,record_id,document_id),
  FOREIGN KEY (tenant_id,record_id) REFERENCES finnor_os.mission_records(tenant_id,id),
  FOREIGN KEY (tenant_id,document_id,version_id) REFERENCES finnor_os.document_versions(tenant_id,document_id,id)
);
CREATE INDEX mission_source_dependents ON finnor_os.mission_sources(tenant_id,version_id);
CREATE TABLE finnor_os.mission_source_invalidations (
  tenant_id uuid NOT NULL,
  version_id uuid NOT NULL,
  invalidated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (tenant_id,version_id),
  FOREIGN KEY (tenant_id,version_id) REFERENCES finnor_os.document_versions(tenant_id,id)
);

-- This is a receipt for the human promotion of one immutable record, under
-- the exact latest P3 source review. It grants no general access or capability.
CREATE TABLE finnor_os.mission_lesson_promotions (
  tenant_id uuid NOT NULL,
  record_id uuid NOT NULL,
  reviewed_by uuid NOT NULL,
  promoted_at timestamptz NOT NULL DEFAULT date_trunc('milliseconds',clock_timestamp()),
  review_ids uuid[] NOT NULL CHECK (cardinality(review_ids) BETWEEN 1 AND 8),
  PRIMARY KEY (tenant_id,record_id),
  FOREIGN KEY (tenant_id,record_id) REFERENCES finnor_os.mission_records(tenant_id,id),
  FOREIGN KEY (tenant_id,reviewed_by) REFERENCES finnor_os.users(tenant_id,id)
);
-- Only the native plan selection transaction writes these receipts. The
-- generic plan graph and model cache never store the recommendation.
CREATE TABLE finnor_os.mission_decisions (
  tenant_id uuid NOT NULL,
  plan_id uuid NOT NULL,
  work_id uuid NOT NULL,
  input_id uuid NOT NULL,
  observer_id uuid NOT NULL,
  policy_revision bigint NOT NULL,
  record_id uuid NOT NULL,
  quote_document_id uuid NOT NULL,
  quote_version_id uuid NOT NULL,
  decided_at timestamptz NOT NULL DEFAULT date_trunc('milliseconds',clock_timestamp()),
  decision jsonb NOT NULL CHECK (jsonb_typeof(decision)='object' AND octet_length(decision::text)<=8192),
  PRIMARY KEY (tenant_id,plan_id),
  FOREIGN KEY (tenant_id,plan_id) REFERENCES finnor_os.work_plan_revisions(tenant_id,id),
  FOREIGN KEY (tenant_id,work_id) REFERENCES finnor_os.works(tenant_id,id),
  FOREIGN KEY (tenant_id,input_id) REFERENCES finnor_os.work_inputs(tenant_id,id),
  FOREIGN KEY (tenant_id,observer_id) REFERENCES finnor_os.users(tenant_id,id),
  FOREIGN KEY (tenant_id,record_id) REFERENCES finnor_os.mission_records(tenant_id,id),
  FOREIGN KEY (tenant_id,quote_document_id,quote_version_id) REFERENCES finnor_os.document_versions(tenant_id,document_id,id)
);
CREATE INDEX mission_decision_work ON finnor_os.mission_decisions(tenant_id,work_id,decided_at DESC);
CREATE INDEX mission_decision_quote ON finnor_os.mission_decisions(tenant_id,quote_version_id);

DO $$
DECLARE relation text;
BEGIN
  FOREACH relation IN ARRAY ARRAY['mission_records','mission_sources','mission_source_invalidations','mission_lesson_promotions','mission_decisions'] LOOP
    EXECUTE format('ALTER TABLE finnor_os.%I ENABLE ROW LEVEL SECURITY',relation);
    EXECUTE format('ALTER TABLE finnor_os.%I FORCE ROW LEVEL SECURITY',relation);
    EXECUTE format('CREATE POLICY tenant_scope ON finnor_os.%I USING (tenant_id=finnor_os.request_tenant_id()) WITH CHECK (tenant_id=finnor_os.request_tenant_id())',relation);
    EXECUTE format('REVOKE ALL ON finnor_os.%I FROM PUBLIC,finnor_app,finnor_worker',relation);
    EXECUTE format('GRANT SELECT,INSERT ON finnor_os.%I TO finnor_app',relation);
    EXECUTE format('CREATE TRIGGER immutable_mission_history BEFORE UPDATE OR DELETE ON finnor_os.%I FOR EACH ROW EXECUTE FUNCTION finnor_os.reject_artifact_history_mutation()',relation);
  END LOOP;
END $$;

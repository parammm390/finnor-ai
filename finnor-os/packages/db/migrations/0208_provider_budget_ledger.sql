-- Submission quotas remain hard quotas. Each dispatch has its own journal entry;
-- one logical run debit can be cited by several physical operations. No timeout
-- or UTC rollover releases a possible provider consumption.
-- Legacy counters do not contain provider receipts. Preserve their known amount
-- as an opening balance, without inventing an attempt, owner or billed money.
-- The migration is transactional and READ COMMITTED. Wait for legacy counter
-- writers before taking the opening snapshot, then retain this exclusion through
-- trigger installation and commit. Rollout must still drain legacy binaries.
LOCK TABLE finnor_os.api_rate_limits IN SHARE ROW EXCLUSIVE MODE;
CREATE TABLE finnor_os.provider_budget_opening_balances (
  tenant_id uuid NOT NULL REFERENCES finnor_os.tenants(id),
  provider text NOT NULL,
  metric text NOT NULL CHECK (metric='capability_submissions'),
  unit text NOT NULL DEFAULT 'submissions' CHECK (unit='submissions'),
  accepted_day date NOT NULL,
  quantity bigint NOT NULL CHECK (quantity>=0),
  source_bucket_key text NOT NULL,
  observed_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY(tenant_id,provider,metric,accepted_day)
);
INSERT INTO finnor_os.provider_budget_opening_balances(tenant_id,provider,metric,accepted_day,quantity,source_bucket_key)
  SELECT t.id,split_part(a.bucket_key,':',3),'capability_submissions',(a.window_started_at AT TIME ZONE 'UTC')::date,a.count,a.bucket_key
  FROM finnor_os.api_rate_limits a JOIN finnor_os.tenants t
    ON a.bucket_key LIKE 'budget:'||t.id::text||':%:capability_submissions:%'
  WHERE split_part(a.bucket_key,':',4)='capability_submissions';
CREATE TABLE finnor_os.provider_budget_dispatches (
  tenant_id uuid NOT NULL REFERENCES finnor_os.tenants(id),
  attempt_id text NOT NULL CHECK (length(attempt_id) BETWEEN 1 AND 1024),
  owner_kind text NOT NULL,
  owner_id text NOT NULL,
  work_id uuid,
  accepted_day date NOT NULL,
  provider text NOT NULL,
  operation text NOT NULL,
  request_digest text NOT NULL,
  evidence jsonb NOT NULL,
  state text NOT NULL DEFAULT 'reserved' CHECK (state IN ('reserved','accepted','not_dispatched')),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  settled_at timestamptz,
  PRIMARY KEY (tenant_id,attempt_id)
);
CREATE INDEX provider_budget_dispatches_owner_idx ON finnor_os.provider_budget_dispatches(tenant_id,owner_kind,owner_id,created_at);
CREATE INDEX provider_budget_dispatches_unresolved_idx ON finnor_os.provider_budget_dispatches(tenant_id,accepted_day,created_at) WHERE state='reserved';

-- Escrow is already charged to the existing api_rate_limits hard quota. Workers
-- consume disjoint grant rows, rather than writing that counter per dispatch.
-- Unspent credit is available to any worker; it is not a process-local cache.
CREATE TABLE finnor_os.provider_budget_grants (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES finnor_os.tenants(id),
  provider text NOT NULL,
  metric text NOT NULL,
  unit text NOT NULL CHECK (unit IN ('submissions','tokens','usd_micros')),
  accepted_day date NOT NULL,
  cap bigint NOT NULL CHECK (cap>=0),
  capacity bigint NOT NULL CHECK (capacity>0),
  remaining bigint NOT NULL CHECK (remaining>=0 AND remaining<=capacity),
  reclaimed bigint NOT NULL DEFAULT 0 CHECK (reclaimed>=0 AND remaining+reclaimed<=capacity),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  UNIQUE (tenant_id,id)
);
CREATE INDEX provider_budget_grants_available_idx ON finnor_os.provider_budget_grants(tenant_id,provider,metric,accepted_day,cap,id) WHERE remaining>0;

CREATE TABLE finnor_os.provider_budget_reservations (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES finnor_os.tenants(id),
  owner_kind text NOT NULL,
  owner_id text NOT NULL,
  work_id uuid,
  first_attempt_id text NOT NULL,
  provider text NOT NULL,
  metric text NOT NULL,
  unit text NOT NULL CHECK (unit IN ('submissions','tokens','usd_micros')),
  accepted_day date NOT NULL,
  reservation_key text NOT NULL CHECK (length(reservation_key) BETWEEN 1 AND 1024),
  cap bigint NOT NULL CHECK (cap>=0),
  quantity bigint NOT NULL CHECK (quantity>0),
  state text NOT NULL DEFAULT 'reserved' CHECK (state IN ('reserved','settled','released')),
  grant_id uuid,
  -- Adoption overlaps the opening balance. Its current cap is observed at
  -- adoption, not evidence of the unavailable historical admission policy.
  legacy_adopted boolean NOT NULL DEFAULT false,
  cap_source text NOT NULL DEFAULT 'dispatch_admission'
    CHECK (cap_source IN ('dispatch_admission','current_policy_at_legacy_adoption')),
  CHECK (legacy_adopted = (cap_source='current_policy_at_legacy_adoption')),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  settled_at timestamptz,
  UNIQUE (tenant_id,id),
  -- Accepted day is an immutable binding, not a way to reuse an identity tomorrow.
  UNIQUE (tenant_id,provider,metric,reservation_key),
  FOREIGN KEY (tenant_id,first_attempt_id) REFERENCES finnor_os.provider_budget_dispatches(tenant_id,attempt_id),
  FOREIGN KEY (tenant_id,grant_id) REFERENCES finnor_os.provider_budget_grants(tenant_id,id)
);
CREATE INDEX provider_budget_reservations_day_idx ON finnor_os.provider_budget_reservations(tenant_id,provider,metric,accepted_day,state);
CREATE INDEX provider_budget_reservations_owner_idx ON finnor_os.provider_budget_reservations(tenant_id,owner_kind,owner_id);
CREATE TABLE finnor_os.provider_budget_dispatch_debits (
  tenant_id uuid NOT NULL,
  attempt_id text NOT NULL,
  reservation_id uuid NOT NULL,
  PRIMARY KEY (tenant_id,attempt_id,reservation_id),
  FOREIGN KEY (tenant_id,attempt_id) REFERENCES finnor_os.provider_budget_dispatches(tenant_id,attempt_id),
  FOREIGN KEY (tenant_id,reservation_id) REFERENCES finnor_os.provider_budget_reservations(tenant_id,id)
);
CREATE TABLE finnor_os.provider_budget_settlements (
  tenant_id uuid NOT NULL,
  evidence_key text NOT NULL CHECK (length(evidence_key) BETWEEN 1 AND 2048),
  attempt_id text NOT NULL,
  disposition text NOT NULL CHECK (disposition IN ('accepted','not_dispatched')),
  evidence_digest text NOT NULL,
  evidence jsonb NOT NULL,
  reservation_ids uuid[] NOT NULL,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (tenant_id,evidence_key),
  FOREIGN KEY (tenant_id,attempt_id) REFERENCES finnor_os.provider_budget_dispatches(tenant_id,attempt_id)
);

DO $rls$
DECLARE relation text;
BEGIN
  FOREACH relation IN ARRAY ARRAY['provider_budget_opening_balances','provider_budget_dispatches','provider_budget_grants','provider_budget_reservations','provider_budget_dispatch_debits','provider_budget_settlements'] LOOP
    EXECUTE format('ALTER TABLE finnor_os.%I ENABLE ROW LEVEL SECURITY',relation);
    EXECUTE format('ALTER TABLE finnor_os.%I FORCE ROW LEVEL SECURITY',relation);
    EXECUTE format('CREATE POLICY tenant_isolation ON finnor_os.%I USING (tenant_id=(SELECT finnor_os.request_tenant_id())) WITH CHECK (tenant_id=(SELECT finnor_os.request_tenant_id()))',relation);
    EXECUTE format('GRANT SELECT,INSERT,UPDATE ON finnor_os.%I TO finnor_app',relation);
  END LOOP;
END $rls$;
-- Migration 0032 grants DELETE on future tables to finnor_app by default, and
-- finnor_worker inherits that role. RLS scopes a delete; it does not preserve
-- the attempt, debit or evidence. Runtime accounting never deletes these rows.
REVOKE DELETE ON finnor_os.provider_budget_opening_balances,
  finnor_os.provider_budget_dispatches,finnor_os.provider_budget_grants,
  finnor_os.provider_budget_reservations,finnor_os.provider_budget_dispatch_debits,
  finnor_os.provider_budget_settlements FROM PUBLIC,finnor_app,finnor_worker;
-- Settlements and links are append-only for runtime roles. A late acknowledgement
-- can settle an old reservation but cannot edit its original authority evidence.
REVOKE UPDATE ON finnor_os.provider_budget_settlements,finnor_os.provider_budget_dispatch_debits FROM finnor_app;
REVOKE INSERT,UPDATE ON finnor_os.provider_budget_opening_balances FROM finnor_app;

CREATE FUNCTION finnor_os.protect_provider_budget_binding() RETURNS trigger
LANGUAGE plpgsql SET search_path=pg_catalog,finnor_os AS $$
BEGIN
  IF TG_TABLE_NAME='provider_budget_reservations' THEN
    IF (to_jsonb(NEW)-ARRAY['state','settled_at']) IS DISTINCT FROM (to_jsonb(OLD)-ARRAY['state','settled_at'])
      OR (OLD.state<>'reserved' AND NEW.state<>OLD.state) THEN
      RAISE EXCEPTION 'PROVIDER_BUDGET_BINDING_IMMUTABLE';
    END IF;
  ELSIF TG_TABLE_NAME='provider_budget_dispatches' THEN
    IF (to_jsonb(NEW)-ARRAY['state','settled_at']) IS DISTINCT FROM (to_jsonb(OLD)-ARRAY['state','settled_at'])
      OR (OLD.state<>'reserved' AND NEW.state<>OLD.state) THEN
      RAISE EXCEPTION 'PROVIDER_BUDGET_ATTEMPT_IMMUTABLE';
    END IF;
  ELSE
    IF (to_jsonb(NEW)-ARRAY['remaining','reclaimed']) IS DISTINCT FROM (to_jsonb(OLD)-ARRAY['remaining','reclaimed'])
      OR NEW.remaining>OLD.remaining OR NEW.reclaimed<OLD.reclaimed THEN
      RAISE EXCEPTION 'PROVIDER_BUDGET_GRANT_IMMUTABLE';
    END IF;
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER provider_budget_reservation_binding BEFORE UPDATE ON finnor_os.provider_budget_reservations
  FOR EACH ROW EXECUTE FUNCTION finnor_os.protect_provider_budget_binding();
CREATE TRIGGER provider_budget_dispatch_binding BEFORE UPDATE ON finnor_os.provider_budget_dispatches
  FOR EACH ROW EXECUTE FUNCTION finnor_os.protect_provider_budget_binding();
CREATE TRIGGER provider_budget_grant_binding BEFORE UPDATE ON finnor_os.provider_budget_grants
  FOR EACH ROW EXECUTE FUNCTION finnor_os.protect_provider_budget_binding();

-- A previous worker binary can still call the compatibility release function.
-- Its aggregate/marker writes must not release a new ledger-owned reservation.
-- This trigger only enforces an invariant on the row already being written. Its
-- narrow definer boundary also covers old writers without a tenant GUC.
CREATE FUNCTION finnor_os.protect_provider_budget_legacy_release() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,finnor_os SET row_security=off AS $$
DECLARE parts text[]; tenant uuid; day date; minimum bigint; replacement integer;
BEGIN
  IF TG_OP='UPDATE' AND NEW.bucket_key=OLD.bucket_key AND NEW.window_started_at=OLD.window_started_at AND NEW.count>=OLD.count THEN RETURN NEW; END IF;
  parts=string_to_array(OLD.bucket_key,':');
  IF array_length(parts,1)<5 OR parts[1] NOT IN ('budget','budget-reservation')
     OR parts[2]!~'^[0-9a-fA-F-]{36}$' OR parts[5]!~'^\d{4}-\d{2}-\d{2}$' THEN
    IF TG_OP='DELETE' THEN RETURN OLD; END IF; RETURN NEW;
  END IF;
  tenant=parts[2]::uuid; day=parts[5]::date;
  replacement=CASE WHEN TG_OP='DELETE' THEN 0 ELSE NEW.count END;
  IF TG_OP='UPDATE' AND (NEW.bucket_key<>OLD.bucket_key OR NEW.window_started_at<>OLD.window_started_at) THEN replacement=0; END IF;
  IF parts[1]='budget' THEN
    SELECT coalesce(sum(quantity),0) INTO minimum FROM finnor_os.provider_budget_reservations
      WHERE tenant_id=tenant AND provider=parts[3] AND metric=parts[4] AND accepted_day=day AND state<>'released';
    SELECT minimum+coalesce(sum(remaining),0) INTO minimum FROM finnor_os.provider_budget_grants
      WHERE tenant_id=tenant AND provider=parts[3] AND metric=parts[4] AND accepted_day=day;
  ELSE
    SELECT coalesce(sum(quantity),0) INTO minimum FROM finnor_os.provider_budget_reservations
      WHERE tenant_id=tenant AND provider=parts[3] AND metric=parts[4] AND accepted_day=day
        AND reservation_key=array_to_string(parts[6:array_length(parts,1)],':') AND state<>'released';
  END IF;
  IF replacement<minimum THEN RAISE EXCEPTION 'PROVIDER_BUDGET_EVIDENCE_REQUIRED'; END IF;
  IF TG_OP='DELETE' THEN RETURN OLD; END IF; RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION finnor_os.protect_provider_budget_legacy_release() FROM PUBLIC;
CREATE TRIGGER provider_budget_legacy_release BEFORE UPDATE OR DELETE ON finnor_os.api_rate_limits
  FOR EACH ROW EXECUTE FUNCTION finnor_os.protect_provider_budget_legacy_release();

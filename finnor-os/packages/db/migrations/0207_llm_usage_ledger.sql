-- Preserve the completed-token threshold policy while removing its history scan.
-- A day's token count, submission count and money are never interchangeable.
CREATE TABLE IF NOT EXISTS finnor_os.llm_usage_daily (
  tenant_id uuid NOT NULL REFERENCES finnor_os.tenants(id),
  accepted_day date NOT NULL,
  completed_tokens bigint NOT NULL DEFAULT 0 CHECK (completed_tokens >= 0),
  completed_unknown bigint NOT NULL DEFAULT 0 CHECK (completed_unknown >= 0),
  completed_calls bigint NOT NULL DEFAULT 0 CHECK (completed_calls >= 0),
  PRIMARY KEY (tenant_id, accepted_day)
);

-- This is the actual logical model invocation, not a Work/workflow authority or
-- a claim of business success. It owns physical attempts only when the caller
-- has no existing Work/run (for example, recall before Work intake). Its outcome
-- is derived from immutable attempt and settlement evidence, never a new clock.
CREATE TABLE IF NOT EXISTS finnor_os.llm_invocation_runs (
  id uuid PRIMARY KEY,
  tenant_id uuid NOT NULL REFERENCES finnor_os.tenants(id),
  accepted_at timestamptz NOT NULL,
  accepted_day date GENERATED ALWAYS AS ((accepted_at AT TIME ZONE 'UTC')::date) STORED,
  applicable_token_cap bigint CHECK (applicable_token_cap >= 0),
  urgent boolean NOT NULL,
  purpose text NOT NULL,
  domain_action_id uuid REFERENCES finnor_os.domain_actions(id),
  trace_id text,
  source_kind text NOT NULL CHECK (source_kind IN ('UNSCOPED_MODEL_CALL','CONVERSATION_RECALL','CONVERSATION_COMPACTION')),
  source_digest text CHECK (source_digest ~ '^[0-9a-f]{64}$'),
  UNIQUE (tenant_id, id),
  FOREIGN KEY (tenant_id, domain_action_id) REFERENCES finnor_os.domain_actions (tenant_id, id),
  CHECK ((source_kind = 'UNSCOPED_MODEL_CALL') = (source_digest IS NULL))
);
CREATE INDEX IF NOT EXISTS llm_invocation_runs_day_idx ON finnor_os.llm_invocation_runs (tenant_id, accepted_day, id);

CREATE TABLE IF NOT EXISTS finnor_os.llm_usage_attempts (
  id uuid PRIMARY KEY,
  tenant_id uuid NOT NULL REFERENCES finnor_os.tenants(id),
  call_id uuid NOT NULL,
  attempt_ordinal integer NOT NULL CHECK (attempt_ordinal > 0),
  work_id uuid,
  run_id uuid,
  invocation_run_id uuid,
  owner_attempt_id uuid,
  domain_action_id uuid REFERENCES finnor_os.domain_actions(id),
  trace_id text,
  accepted_at timestamptz NOT NULL,
  accepted_day date GENERATED ALWAYS AS ((accepted_at AT TIME ZONE 'UTC')::date) STORED,
  applicable_token_cap bigint CHECK (applicable_token_cap >= 0),
  urgent boolean NOT NULL,
  purpose text NOT NULL,
  provider text NOT NULL,
  model text NOT NULL,
  boundary text NOT NULL CHECK (boundary IN ('NATIVE_TRANSPORT','CUSTOM_ADAPTER_DELIVERY_UNKNOWN')),
  disposition text NOT NULL DEFAULT 'RESERVED' CHECK (disposition IN ('RESERVED','COMPLETED','UNKNOWN','NOT_SENT')),
  input_tokens bigint CHECK (input_tokens >= 0),
  output_tokens bigint CHECK (output_tokens >= 0),
  money_usd numeric(38,12) CHECK (money_usd >= 0),
  provider_request_id text,
  settled_at timestamptz,
  UNIQUE (tenant_id, call_id, attempt_ordinal),
  UNIQUE (tenant_id, id),
  CHECK (work_id IS NOT NULL OR run_id IS NOT NULL),
  CHECK (invocation_run_id IS NULL OR (run_id IS NOT NULL AND work_id IS NULL
    AND run_id = invocation_run_id AND call_id = invocation_run_id)),
  FOREIGN KEY (tenant_id, work_id) REFERENCES finnor_os.works (tenant_id, id),
  FOREIGN KEY (tenant_id, domain_action_id) REFERENCES finnor_os.domain_actions (tenant_id, id),
  FOREIGN KEY (tenant_id, invocation_run_id) REFERENCES finnor_os.llm_invocation_runs (tenant_id, id)
);
CREATE INDEX IF NOT EXISTS llm_usage_attempts_unresolved_idx
  ON finnor_os.llm_usage_attempts (tenant_id, accepted_day, id)
  WHERE disposition IN ('RESERVED','UNKNOWN') OR input_tokens IS NULL OR output_tokens IS NULL OR money_usd IS NULL;
CREATE INDEX IF NOT EXISTS llm_usage_attempts_work_idx ON finnor_os.llm_usage_attempts (tenant_id, work_id, accepted_at);

CREATE TABLE IF NOT EXISTS finnor_os.llm_usage_settlements (
  tenant_id uuid NOT NULL,
  attempt_id uuid NOT NULL,
  evidence_key text NOT NULL,
  evidence_hash text NOT NULL,
  disposition text NOT NULL CHECK (disposition IN ('COMPLETED','UNKNOWN','NOT_SENT')),
  input_tokens bigint CHECK (input_tokens >= 0),
  output_tokens bigint CHECK (output_tokens >= 0),
  money_usd numeric(38,12) CHECK (money_usd >= 0),
  provider_request_id text,
  evidence jsonb NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, attempt_id, evidence_key),
  FOREIGN KEY (tenant_id, attempt_id) REFERENCES finnor_os.llm_usage_attempts (tenant_id, id)
);

CREATE OR REPLACE FUNCTION finnor_os.maintain_llm_usage_daily() RETURNS trigger
LANGUAGE plpgsql SET search_path = finnor_os, public AS $function$
BEGIN
  IF TG_OP <> 'INSERT' AND OLD.status = 'completed' THEN
    UPDATE finnor_os.llm_usage_daily SET
      completed_tokens = completed_tokens - coalesce(OLD.input_tokens::bigint + OLD.output_tokens::bigint, 0),
      completed_unknown = completed_unknown - CASE WHEN OLD.input_tokens IS NULL OR OLD.output_tokens IS NULL THEN 1 ELSE 0 END,
      completed_calls = completed_calls - 1
    WHERE tenant_id = OLD.tenant_id AND accepted_day = (OLD.created_at AT TIME ZONE 'UTC')::date;
  END IF;
  IF TG_OP <> 'DELETE' AND NEW.status = 'completed' THEN
    INSERT INTO finnor_os.llm_usage_daily (tenant_id, accepted_day, completed_tokens, completed_unknown, completed_calls)
    VALUES (NEW.tenant_id, (NEW.created_at AT TIME ZONE 'UTC')::date,
      coalesce(NEW.input_tokens::bigint + NEW.output_tokens::bigint, 0),
      CASE WHEN NEW.input_tokens IS NULL OR NEW.output_tokens IS NULL THEN 1 ELSE 0 END, 1)
    ON CONFLICT (tenant_id, accepted_day) DO UPDATE SET
      completed_tokens = llm_usage_daily.completed_tokens + EXCLUDED.completed_tokens,
      completed_unknown = llm_usage_daily.completed_unknown + EXCLUDED.completed_unknown,
      completed_calls = llm_usage_daily.completed_calls + 1;
  END IF;
  RETURN NULL;
END
$function$;

-- Migration runner holds one transaction. Lock excludes legacy writes between
-- the canonical backfill and installing the maintenance trigger.
LOCK TABLE finnor_os.llm_calls IN SHARE ROW EXCLUSIVE MODE;
INSERT INTO finnor_os.llm_usage_daily (tenant_id, accepted_day, completed_tokens, completed_unknown, completed_calls)
SELECT tenant_id, (created_at AT TIME ZONE 'UTC')::date,
  coalesce(sum(input_tokens::bigint + output_tokens::bigint), 0),
  count(*) FILTER (WHERE input_tokens IS NULL OR output_tokens IS NULL), count(*)
FROM finnor_os.llm_calls WHERE status = 'completed' GROUP BY tenant_id, (created_at AT TIME ZONE 'UTC')::date
ON CONFLICT (tenant_id, accepted_day) DO UPDATE SET completed_tokens = EXCLUDED.completed_tokens,
  completed_unknown = EXCLUDED.completed_unknown, completed_calls = EXCLUDED.completed_calls;
DROP TRIGGER IF EXISTS llm_usage_daily_maintenance ON finnor_os.llm_calls;
CREATE TRIGGER llm_usage_daily_maintenance AFTER INSERT OR UPDATE OR DELETE ON finnor_os.llm_calls
FOR EACH ROW EXECUTE FUNCTION finnor_os.maintain_llm_usage_daily();

CREATE OR REPLACE FUNCTION finnor_os.protect_llm_usage_attempt_identity() RETURNS trigger
LANGUAGE plpgsql AS $function$
BEGIN
  IF ROW(NEW.id, NEW.tenant_id, NEW.call_id, NEW.attempt_ordinal, NEW.work_id, NEW.run_id, NEW.invocation_run_id,
      NEW.owner_attempt_id, NEW.domain_action_id, NEW.trace_id, NEW.accepted_at, NEW.applicable_token_cap,
      NEW.urgent, NEW.purpose, NEW.provider, NEW.model, NEW.boundary)
    IS DISTINCT FROM ROW(OLD.id, OLD.tenant_id, OLD.call_id, OLD.attempt_ordinal, OLD.work_id, OLD.run_id, OLD.invocation_run_id,
      OLD.owner_attempt_id, OLD.domain_action_id, OLD.trace_id, OLD.accepted_at, OLD.applicable_token_cap,
      OLD.urgent, OLD.purpose, OLD.provider, OLD.model, OLD.boundary) THEN
    RAISE EXCEPTION 'LLM_USAGE_ATTEMPT_IDENTITY_IMMUTABLE';
  END IF;
  IF (OLD.input_tokens IS NOT NULL AND NEW.input_tokens IS DISTINCT FROM OLD.input_tokens)
    OR (OLD.output_tokens IS NOT NULL AND NEW.output_tokens IS DISTINCT FROM OLD.output_tokens)
    OR (OLD.money_usd IS NOT NULL AND NEW.money_usd IS DISTINCT FROM OLD.money_usd)
    OR (OLD.provider_request_id IS NOT NULL AND NEW.provider_request_id IS DISTINCT FROM OLD.provider_request_id)
    OR (OLD.disposition IN ('COMPLETED','NOT_SENT') AND NEW.disposition IS DISTINCT FROM OLD.disposition) THEN
    RAISE EXCEPTION 'LLM_USAGE_SETTLED_EVIDENCE_IMMUTABLE';
  END IF;
  RETURN NEW;
END
$function$;
CREATE TRIGGER llm_usage_attempt_identity BEFORE UPDATE ON finnor_os.llm_usage_attempts
FOR EACH ROW EXECUTE FUNCTION finnor_os.protect_llm_usage_attempt_identity();

CREATE OR REPLACE FUNCTION finnor_os.protect_llm_invocation_run() RETURNS trigger
LANGUAGE plpgsql AS $function$
BEGIN
  RAISE EXCEPTION 'LLM_INVOCATION_RUN_IMMUTABLE';
END
$function$;
CREATE TRIGGER llm_invocation_run_identity BEFORE UPDATE OR DELETE ON finnor_os.llm_invocation_runs
FOR EACH ROW EXECUTE FUNCTION finnor_os.protect_llm_invocation_run();

CREATE OR REPLACE FUNCTION finnor_os.protect_llm_accounting_history() RETURNS trigger
LANGUAGE plpgsql AS $function$
BEGIN
  RAISE EXCEPTION 'LLM_ACCOUNTING_HISTORY_IMMUTABLE';
END
$function$;
CREATE TRIGGER llm_attempt_no_delete BEFORE DELETE ON finnor_os.llm_usage_attempts
FOR EACH ROW EXECUTE FUNCTION finnor_os.protect_llm_accounting_history();
CREATE TRIGGER llm_settlement_immutable BEFORE UPDATE OR DELETE ON finnor_os.llm_usage_settlements
FOR EACH ROW EXECUTE FUNCTION finnor_os.protect_llm_accounting_history();

DO $do$
DECLARE tab text;
BEGIN
  FOREACH tab IN ARRAY ARRAY['llm_usage_daily','llm_usage_attempts','llm_usage_settlements','llm_invocation_runs'] LOOP
    EXECUTE format('ALTER TABLE finnor_os.%I ENABLE ROW LEVEL SECURITY', tab);
    EXECUTE format('ALTER TABLE finnor_os.%I FORCE ROW LEVEL SECURITY', tab);
    EXECUTE format('CREATE POLICY %I ON finnor_os.%I USING (tenant_id = finnor_os.request_tenant_id()) WITH CHECK (tenant_id = finnor_os.request_tenant_id())', tab || '_tenant_isolation', tab);
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'finnor_app') THEN
      EXECUTE format('GRANT SELECT, INSERT ON finnor_os.%I TO finnor_app', tab);
      IF tab NOT IN ('llm_usage_settlements','llm_invocation_runs') THEN
        EXECUTE format('GRANT UPDATE ON finnor_os.%I TO finnor_app', tab);
      END IF;
      EXECUTE format('REVOKE DELETE ON finnor_os.%I FROM finnor_app', tab);
      IF tab IN ('llm_usage_settlements','llm_invocation_runs') THEN
        EXECUTE format('REVOKE UPDATE ON finnor_os.%I FROM finnor_app', tab);
      END IF;
    END IF;
  END LOOP;
  -- Defaults and inherited runtime grants are additive; GRANT SELECT/INSERT
  -- alone does not remove an earlier UPDATE/DELETE privilege.
  REVOKE UPDATE, DELETE ON finnor_os.llm_invocation_runs FROM PUBLIC;
  REVOKE DELETE ON finnor_os.llm_usage_attempts FROM PUBLIC;
  REVOKE UPDATE, DELETE ON finnor_os.llm_usage_settlements FROM PUBLIC;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'finnor_worker') THEN
    REVOKE UPDATE, DELETE ON finnor_os.llm_invocation_runs FROM finnor_worker;
    REVOKE DELETE ON finnor_os.llm_usage_attempts FROM finnor_worker;
    REVOKE UPDATE, DELETE ON finnor_os.llm_usage_settlements FROM finnor_worker;
  END IF;
END
$do$;


-- Derived data for immutable Work events. Prepare every index on the empty
-- relation before the separately checksummed capture attachment.
CREATE TABLE finnor_os.work_event_evidence (
  event_id uuid PRIMARY KEY,
  tenant_id uuid NOT NULL,
  work_id uuid NOT NULL,
  seq integer NOT NULL,
  event_type text NOT NULL CHECK (event_type IN ('evidence_version_cited', 'evidence_version_observed')),
  source_id text,
  version_number bigint,
  version jsonb,
  CHECK ((source_id IS NULL AND version_number IS NULL AND version IS NULL)
      OR (source_id IS NOT NULL AND version_number IS NOT NULL AND version IS NOT NULL))
);

ALTER TABLE finnor_os.work_event_evidence ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON finnor_os.work_event_evidence
  USING (tenant_id = finnor_os.request_tenant_id());
REVOKE ALL ON finnor_os.work_event_evidence FROM PUBLIC, finnor_app, finnor_worker;
GRANT SELECT ON finnor_os.work_event_evidence TO finnor_app;

CREATE INDEX work_event_evidence_citation_idx
  ON finnor_os.work_event_evidence (tenant_id, work_id, source_id, seq DESC)
  WHERE event_type = 'evidence_version_cited' AND source_id IS NOT NULL;
CREATE INDEX work_event_evidence_current_idx
  ON finnor_os.work_event_evidence (tenant_id, work_id, source_id, version_number DESC, seq)
  WHERE source_id IS NOT NULL;
CREATE INDEX work_event_evidence_gap_idx
  ON finnor_os.work_event_evidence (tenant_id, work_id) WHERE source_id IS NULL;

CREATE TABLE finnor_os.work_event_evidence_upgrade (
  singleton boolean PRIMARY KEY DEFAULT true CHECK (singleton),
  capture_attached boolean NOT NULL DEFAULT false,
  cursor_id uuid,
  scanned bigint NOT NULL DEFAULT 0,
  locked bigint NOT NULL DEFAULT 0,
  backfilled bigint NOT NULL DEFAULT 0,
  scan_finished boolean NOT NULL DEFAULT false,
  certified_at timestamptz,
  certified_snapshot text,
  certified_event_count bigint
);
INSERT INTO finnor_os.work_event_evidence_upgrade DEFAULT VALUES;
REVOKE ALL ON finnor_os.work_event_evidence_upgrade FROM PUBLIC, finnor_app, finnor_worker;
GRANT SELECT (singleton, certified_at) ON finnor_os.work_event_evidence_upgrade TO finnor_app;

-- Same input rules as the canonical Desk reader. Invalid evidence keeps its
-- event identity and gap signal without retaining its untrusted payload.
CREATE FUNCTION finnor_os.project_work_event_evidence(payload jsonb)
RETURNS TABLE (source_id text, version_number bigint, version jsonb)
LANGUAGE sql IMMUTABLE PARALLEL SAFE SET search_path = pg_catalog
AS $function$
  WITH patterns(uuid, instant) AS (VALUES (
    $uuid$^([0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[1-8][0-9a-fA-F]{3}-[89abAB][0-9a-fA-F]{3}-[0-9a-fA-F]{12}|00000000-0000-0000-0000-000000000000|ffffffff-ffff-ffff-ffff-ffffffffffff)$$uuid$,
    $date$^(?:(?:[0-9]{2}[2468][048]|[0-9]{2}[13579][26]|[0-9]{2}0[48]|[02468][048]00|[13579][26]00)-02-29|$date$ ||
    $date$[0-9]{4}-(?:(?:0[13578]|1[02])-(?:0[1-9]|[12][0-9]|3[01])|(?:0[469]|11)-(?:0[1-9]|[12][0-9]|30)|02-(?:0[1-9]|1[0-9]|2[0-8])))$date$ ||
    $time$T(?:[01][0-9]|2[0-3]):[0-5][0-9]:[0-5][0-9](?:[.][0-9]+)?Z$$time$
  )), shape AS (
    SELECT CASE WHEN jsonb_typeof(payload->'versionNumber') = 'number'
      THEN (payload->>'versionNumber')::numeric END AS number
  ), checked AS (
    SELECT number, (number BETWEEN 1 AND 9007199254740991 AND number = trunc(number)
      AND (payload->>'sourceId') COLLATE "C" ~ patterns.uuid
      AND (payload->>'id') COLLATE "C" ~ patterns.uuid
      AND (payload->>'contentHash') COLLATE "C" ~ '^[0-9a-fA-F]{64}$'
      AND (payload->>'asOf') COLLATE "C" ~ patterns.instant) IS TRUE AS valid
    FROM patterns CROSS JOIN shape
  )
  SELECT CASE WHEN valid THEN payload->>'sourceId' END,
    CASE WHEN valid THEN number::bigint END,
    CASE WHEN valid THEN jsonb_build_object('sourceId', payload->'sourceId', 'id', payload->'id',
      'versionNumber', payload->'versionNumber', 'contentHash', payload->'contentHash', 'asOf', payload->'asOf') END
  FROM checked;
$function$;
REVOKE ALL ON FUNCTION finnor_os.project_work_event_evidence(jsonb) FROM PUBLIC, finnor_app, finnor_worker;

-- The trigger owner can write the side table. The app and worker retain their
-- canonical INSERT rights and gain no direct writes to this projection.
CREATE FUNCTION finnor_os.capture_work_event_evidence()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog
AS $function$
BEGIN
  IF TG_OP <> 'INSERT' THEN
    DELETE FROM finnor_os.work_event_evidence WHERE event_id = OLD.id;
  END IF;
  IF TG_OP <> 'DELETE' AND NEW.event_type IN ('evidence_version_cited', 'evidence_version_observed') THEN
    INSERT INTO finnor_os.work_event_evidence (event_id, tenant_id, work_id, seq, event_type, source_id, version_number, version)
    SELECT NEW.id, NEW.tenant_id, NEW.work_id, NEW.seq, NEW.event_type, projection.*
    FROM finnor_os.project_work_event_evidence(NEW.payload) projection;
  END IF;
  RETURN NULL;
END;
$function$;
REVOKE ALL ON FUNCTION finnor_os.capture_work_event_evidence() FROM PUBLIC, finnor_app, finnor_worker;

-- A batch and its cursor commit together. Scanning the canonical PK also bounds
-- work when evidence is sparse. New UUIDs below the cursor are covered by capture.
-- row_security=off rejects a caller that cannot see every canonical event.
CREATE FUNCTION finnor_os.backfill_work_event_evidence(batch_limit integer)
RETURNS finnor_os.work_event_evidence_upgrade
LANGUAGE plpgsql SET search_path = pg_catalog SET row_security = off
AS $function$
DECLARE
  state finnor_os.work_event_evidence_upgrade;
  next_cursor uuid;
  batch_rows integer;
  locked_rows integer;
  inserted_rows integer;
BEGIN
  IF batch_limit IS NULL OR batch_limit < 1 OR batch_limit > 4096 THEN
    RAISE EXCEPTION 'Evidence backfill batch size must be between 1 and 4096';
  END IF;
  SELECT * INTO STRICT state FROM finnor_os.work_event_evidence_upgrade WHERE singleton FOR UPDATE;
  IF NOT state.capture_attached THEN RAISE EXCEPTION 'Evidence capture is not attached'; END IF;
  IF state.scan_finished THEN RETURN state; END IF;

  WITH batch AS MATERIALIZED (
    SELECT id FROM finnor_os.work_events
    WHERE id >= COALESCE(state.cursor_id, '00000000-0000-0000-0000-000000000000'::uuid)
      AND id IS DISTINCT FROM state.cursor_id
    ORDER BY id LIMIT batch_limit
  ), missing AS MATERIALIZED (
    -- Serialize only missing evidence with canonical edits/deletes the existing
    -- role may perform. This prevents reviving an old projection after a delete.
    SELECT event.* FROM batch CROSS JOIN LATERAL (
      SELECT canonical.id, canonical.tenant_id, canonical.work_id, canonical.seq, canonical.event_type, canonical.payload
      FROM finnor_os.work_events canonical
      WHERE canonical.id = batch.id AND canonical.event_type IN ('evidence_version_cited', 'evidence_version_observed')
        AND NOT EXISTS (SELECT 1 FROM finnor_os.work_event_evidence stored WHERE stored.event_id = batch.id)
      FOR SHARE OF canonical
    ) event
  ), written AS (
    INSERT INTO finnor_os.work_event_evidence (event_id, tenant_id, work_id, seq, event_type, source_id, version_number, version)
    SELECT missing.id, missing.tenant_id, missing.work_id, missing.seq, missing.event_type, projection.*
    FROM missing CROSS JOIN LATERAL finnor_os.project_work_event_evidence(missing.payload) projection
    ON CONFLICT (event_id) DO NOTHING RETURNING event_id
  ) SELECT (SELECT id FROM batch ORDER BY id DESC LIMIT 1), (SELECT count(*) FROM batch),
      (SELECT count(*) FROM missing), (SELECT count(*) FROM written)
    INTO next_cursor, batch_rows, locked_rows, inserted_rows;

  UPDATE finnor_os.work_event_evidence_upgrade SET
    cursor_id = COALESCE(next_cursor, state.cursor_id), scanned = state.scanned + batch_rows,
    locked = state.locked + locked_rows, backfilled = state.backfilled + inserted_rows, scan_finished = batch_rows < batch_limit
  WHERE singleton RETURNING * INTO state;
  RETURN state;
END;
$function$;
REVOKE ALL ON FUNCTION finnor_os.backfill_work_event_evidence(integer) FROM PUBLIC, finnor_app, finnor_worker;

-- Retain the attested snapshot with activation. The same snapshot sees both
-- halves of every concurrently committed append. Neither scan locks out writers.
CREATE FUNCTION finnor_os.certify_work_event_evidence()
RETURNS finnor_os.work_event_evidence_upgrade
LANGUAGE plpgsql SET search_path = pg_catalog SET row_security = off
AS $function$
DECLARE
  state finnor_os.work_event_evidence_upgrade;
  canonical_count bigint;
  mismatches bigint;
BEGIN
  IF current_setting('transaction_isolation') NOT IN ('repeatable read', 'serializable') THEN
    RAISE EXCEPTION 'Evidence certification requires a consistent transaction snapshot';
  END IF;
  SELECT * INTO STRICT state FROM finnor_os.work_event_evidence_upgrade WHERE singleton FOR UPDATE;
  IF NOT state.capture_attached THEN RAISE EXCEPTION 'Evidence capture is not attached'; END IF;
  IF state.certified_at IS NOT NULL THEN RETURN state; END IF;
  IF NOT state.scan_finished THEN RAISE EXCEPTION 'Evidence backfill has not reached the end of the canonical keys'; END IF;
  IF (SELECT count(*) FROM pg_index WHERE indisvalid AND indisready AND indislive AND indexrelid IN (
    'finnor_os.work_event_evidence_citation_idx'::regclass,
    'finnor_os.work_event_evidence_current_idx'::regclass,
    'finnor_os.work_event_evidence_gap_idx'::regclass
  )) <> 3 THEN RAISE EXCEPTION 'Evidence lookup indexes are not ready'; END IF;

  SELECT count(*), count(*) FILTER (WHERE stored.event_id IS NULL OR
    (stored.tenant_id, stored.work_id, stored.seq, stored.event_type, stored.source_id, stored.version_number, stored.version)
      IS DISTINCT FROM (event.tenant_id, event.work_id, event.seq, event.event_type, projection.source_id, projection.version_number, projection.version))
  INTO canonical_count, mismatches
  FROM finnor_os.work_events event
  LEFT JOIN finnor_os.work_event_evidence stored ON stored.event_id = event.id
  CROSS JOIN LATERAL finnor_os.project_work_event_evidence(event.payload) projection
  WHERE event.event_type IN ('evidence_version_cited', 'evidence_version_observed');

  IF mismatches <> 0 OR canonical_count <> (SELECT count(*) FROM finnor_os.work_event_evidence) THEN
    RAISE EXCEPTION 'Evidence coverage does not match the canonical event keys and projections at this cut';
  END IF;
  UPDATE finnor_os.work_event_evidence_upgrade SET certified_at = clock_timestamp(),
    certified_snapshot = pg_current_snapshot()::text, certified_event_count = canonical_count
  WHERE singleton RETURNING * INTO state;
  RETURN state;
END;
$function$;
REVOKE ALL ON FUNCTION finnor_os.certify_work_event_evidence() FROM PUBLIC, finnor_app, finnor_worker;

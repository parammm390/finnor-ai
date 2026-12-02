-- Keep this validation aligned with versionRecord in employee-desk.ts. Validate
-- the UTC calendar without casts that could reject malformed historical events.
CREATE FUNCTION finnor_os.employee_desk_evidence_is_valid(payload jsonb)
RETURNS boolean
LANGUAGE sql IMMUTABLE PARALLEL SAFE
SET search_path = pg_catalog
AS $function$
  WITH patterns(uuid, instant) AS (VALUES (
    $uuid$^([0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[1-8][0-9a-fA-F]{3}-[89abAB][0-9a-fA-F]{3}-[0-9a-fA-F]{12}|00000000-0000-0000-0000-000000000000|ffffffff-ffff-ffff-ffff-ffffffffffff)$$uuid$,
    $date$^(?:(?:[0-9]{2}[2468][048]|[0-9]{2}[13579][26]|[0-9]{2}0[48]|[02468][048]00|[13579][26]00)-02-29|$date$ ||
    $date$[0-9]{4}-(?:(?:0[13578]|1[02])-(?:0[1-9]|[12][0-9]|3[01])|(?:0[469]|11)-(?:0[1-9]|[12][0-9]|30)|02-(?:0[1-9]|1[0-9]|2[0-8])))$date$ ||
    $time$T(?:[01][0-9]|2[0-3]):[0-5][0-9]:[0-5][0-9](?:[.][0-9]+)?Z$$time$
  ))
  SELECT (CASE WHEN jsonb_typeof(payload->'versionNumber') = 'number' THEN
    (payload->>'versionNumber')::numeric BETWEEN 1 AND 9007199254740991
    AND (payload->>'versionNumber')::numeric = trunc((payload->>'versionNumber')::numeric)
    AND (payload->>'sourceId') COLLATE "C" ~ patterns.uuid
    AND (payload->>'id') COLLATE "C" ~ patterns.uuid
    AND jsonb_typeof(payload->'contentHash') = 'string'
    AND (payload->>'contentHash') COLLATE "C" ~ '^[0-9a-fA-F]{64}$'
    AND (payload->>'asOf') COLLATE "C" ~ patterns.instant
  END) IS TRUE FROM patterns;
$function$;

-- Plain columns let employee-role queries seek and order under row-level
-- security. PostgreSQL fills the keys for existing rows and maintains them in
-- the event transaction.
ALTER TABLE finnor_os.work_events
  ADD COLUMN desk_evidence_source_id text GENERATED ALWAYS AS (CASE
    WHEN event_type IN ('evidence_version_cited', 'evidence_version_observed')
      AND finnor_os.employee_desk_evidence_is_valid(payload)
    THEN payload->>'sourceId'
  END) STORED,
  ADD COLUMN desk_evidence_version numeric GENERATED ALWAYS AS (CASE
    WHEN event_type IN ('evidence_version_cited', 'evidence_version_observed')
      AND jsonb_typeof(payload->'versionNumber') = 'number'
    THEN (payload->>'versionNumber')::numeric
  END) STORED;

CREATE INDEX work_events_desk_citation_idx
  ON finnor_os.work_events (tenant_id, work_id, desk_evidence_source_id, seq DESC)
  WHERE event_type = 'evidence_version_cited' AND desk_evidence_source_id IS NOT NULL;

CREATE INDEX work_events_desk_current_idx
  ON finnor_os.work_events (tenant_id, work_id, desk_evidence_source_id, desk_evidence_version DESC, seq)
  WHERE desk_evidence_source_id IS NOT NULL;

CREATE INDEX work_events_desk_gap_idx
  ON finnor_os.work_events (tenant_id, work_id)
  WHERE event_type IN ('evidence_version_cited', 'evidence_version_observed') AND desk_evidence_source_id IS NULL;

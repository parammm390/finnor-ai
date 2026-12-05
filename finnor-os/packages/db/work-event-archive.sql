-- Run on the isolated archive database. The archive login roles receive
-- read or seal function privileges only, with no table mutation grants.
CREATE SCHEMA finnor_work_history;
REVOKE ALL ON SCHEMA finnor_work_history FROM PUBLIC;

CREATE TABLE finnor_work_history.segments (
  id uuid PRIMARY KEY,
  tenant_id uuid NOT NULL,
  row_count int NOT NULL CHECK (row_count > 0),
  sha256 text NOT NULL CHECK (sha256 ~ '^[0-9a-f]{64}$')
);

CREATE TABLE finnor_work_history.events (
  id uuid NOT NULL,
  tenant_id uuid NOT NULL,
  work_id uuid NOT NULL,
  seq int NOT NULL,
  event_type text NOT NULL,
  from_status text,
  to_status text NOT NULL,
  payload jsonb NOT NULL,
  created_at timestamptz NOT NULL,
  segment_id uuid NOT NULL REFERENCES finnor_work_history.segments(id),
  PRIMARY KEY (segment_id, id),
  UNIQUE (segment_id, work_id, seq)
);
CREATE INDEX archive_events_id_idx ON finnor_work_history.events (id);
CREATE INDEX archive_events_work_seq_idx ON finnor_work_history.events (work_id, seq);
CREATE INDEX archive_events_activity_idx ON finnor_work_history.events (tenant_id, created_at, id);

CREATE FUNCTION finnor_work_history.store_segment(p_id uuid, p_tenant uuid, p_count int, p_sha text, p_records jsonb)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, finnor_work_history AS $$
BEGIN
  IF jsonb_array_length(p_records) IS DISTINCT FROM p_count THEN RAISE EXCEPTION 'Work event segment row count mismatch'; END IF;
  INSERT INTO finnor_work_history.segments (id, tenant_id, row_count, sha256)
    VALUES (p_id, p_tenant, p_count, p_sha) ON CONFLICT (id) DO NOTHING;
  IF NOT FOUND THEN
    IF NOT EXISTS (
      SELECT 1 FROM finnor_work_history.segments
      WHERE id = p_id AND tenant_id = p_tenant AND row_count = p_count AND sha256 = p_sha
    ) THEN RAISE EXCEPTION 'Conflicting Work event segment identity'; END IF;
    RETURN;
  END IF;
  INSERT INTO finnor_work_history.events
    (id, tenant_id, work_id, seq, event_type, from_status, to_status, payload, created_at, segment_id)
  SELECT (e->>0)::uuid, (e->>1)::uuid, (e->>2)::uuid, (e->>3)::int, e->>4, e->>5, e->>6,
         e->7, (e->>8)::timestamptz, p_id
    FROM jsonb_array_elements(p_records) e
    WHERE (e->>1)::uuid = p_tenant;
  IF NOT FOUND OR (SELECT count(*) FROM finnor_work_history.events WHERE segment_id = p_id) <> p_count THEN
    RAISE EXCEPTION 'Work event segment tenant or row count mismatch';
  END IF;
END;
$$;

CREATE FUNCTION finnor_work_history.require_segments(p_tenant uuid, p_ids uuid[])
RETURNS void LANGUAGE plpgsql STABLE
SET search_path = pg_catalog, finnor_work_history AS $$
BEGIN
  IF (SELECT count(*) FROM finnor_work_history.segments WHERE tenant_id = p_tenant AND id = ANY(p_ids))
     IS DISTINCT FROM cardinality(p_ids)::bigint THEN RAISE EXCEPTION 'Published Work event segment unavailable'; END IF;
END;
$$;

CREATE FUNCTION finnor_work_history.read_events(p_tenant uuid, p_ids uuid[], p_works uuid[], p_types text[],
  p_limit int, p_newest boolean, p_exclude text, p_input uuid, p_after int, p_before int)
RETURNS TABLE (id uuid, tenant_id uuid, work_id uuid, seq int, event_type text,
               from_status text, to_status text, payload jsonb, created_at timestamptz)
LANGUAGE plpgsql STABLE SECURITY DEFINER
SET search_path = pg_catalog, finnor_work_history AS $$
BEGIN
  PERFORM finnor_work_history.require_segments(p_tenant, p_ids);
  RETURN QUERY SELECT e.id, e.tenant_id, e.work_id, e.seq, e.event_type, e.from_status, e.to_status, e.payload, e.created_at
  FROM finnor_work_history.events e
  WHERE e.tenant_id = p_tenant AND e.work_id = ANY(p_works) AND e.segment_id = ANY(p_ids)
    AND (p_types IS NULL OR e.event_type = ANY(p_types))
    AND (p_exclude IS NULL OR e.event_type <> p_exclude)
    AND (p_input IS NULL OR e.payload->>'workInputId' = p_input::text)
    AND (p_after IS NULL OR e.seq > p_after)
    AND (p_before IS NULL OR e.seq < p_before)
  ORDER BY CASE WHEN NOT p_newest THEN e.seq END ASC, CASE WHEN NOT p_newest THEN e.id END ASC,
    CASE WHEN p_newest THEN e.seq END DESC, CASE WHEN p_newest THEN e.id END DESC LIMIT p_limit;
END;
$$;

CREATE FUNCTION finnor_work_history.read_activity(p_tenant uuid, p_ids uuid[], p_after_at timestamptz, p_after_id uuid,
    p_through_at timestamptz, p_through_id uuid, p_limit int)
RETURNS TABLE (id uuid, tenant_id uuid, work_id uuid, seq int, event_type text,
               from_status text, to_status text, payload jsonb, created_at timestamptz)
LANGUAGE plpgsql STABLE SECURITY DEFINER
SET search_path = pg_catalog, finnor_work_history AS $$
BEGIN
  PERFORM finnor_work_history.require_segments(p_tenant, p_ids);
  RETURN QUERY SELECT e.id, e.tenant_id, e.work_id, e.seq, e.event_type, e.from_status, e.to_status, e.payload, e.created_at
  FROM finnor_work_history.events e
  WHERE e.tenant_id = p_tenant AND e.segment_id = ANY(p_ids)
    AND (p_after_at IS NULL OR (e.created_at, e.id) > (p_after_at, p_after_id))
    AND (p_through_at IS NULL OR (e.created_at, e.id) <= (p_through_at, p_through_id))
  ORDER BY e.created_at, e.id LIMIT p_limit;
END;
$$;

CREATE FUNCTION finnor_work_history.event_key_exists(p_id uuid,p_work uuid,p_seq int)
RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = pg_catalog, finnor_work_history
RETURN EXISTS (SELECT 1 FROM finnor_work_history.events WHERE id = p_id)
  OR (p_seq IS NOT NULL AND EXISTS (SELECT 1 FROM finnor_work_history.events WHERE work_id = p_work AND seq = p_seq));

CREATE FUNCTION finnor_work_history.segment_records(p_id uuid, p_tenant uuid)
RETURNS TABLE(record text) LANGUAGE sql STABLE SECURITY DEFINER
SET DateStyle = 'ISO, YMD' SET TimeZone = 'UTC'
SET search_path = pg_catalog, finnor_work_history AS $$
  SELECT jsonb_build_array(e.id, e.tenant_id, e.work_id, e.seq, e.event_type, e.from_status,
    e.to_status, e.payload, e.created_at::text)::text FROM finnor_work_history.events e
  WHERE e.segment_id = p_id AND e.tenant_id = p_tenant ORDER BY e.created_at, e.id
$$;

REVOKE ALL ON ALL FUNCTIONS IN SCHEMA finnor_work_history FROM PUBLIC;

-- The hot table remains the insert owner. A segment becomes visible only with
-- the manifest and hot deletion in the same primary commit.
CREATE SCHEMA finnor_work_history;
REVOKE ALL ON SCHEMA finnor_work_history FROM PUBLIC;

CREATE TABLE finnor_os.work_event_archive_manifest (
  id uuid PRIMARY KEY,
  tenant_id uuid NOT NULL REFERENCES finnor_os.tenants(id),
  first_at timestamptz NOT NULL,
  first_id uuid NOT NULL,
  last_at timestamptz NOT NULL,
  last_id uuid NOT NULL,
  first_work_id uuid NOT NULL,
  last_work_id uuid NOT NULL,
  row_count int NOT NULL CHECK (row_count > 0),
  sha256 text NOT NULL CHECK (sha256 ~ '^[0-9a-f]{64}$'),
  CHECK ((first_at, first_id) <= (last_at, last_id)),
  CHECK (first_work_id <= last_work_id)
);
CREATE INDEX work_event_archive_activity_idx
  ON finnor_os.work_event_archive_manifest (tenant_id, last_at, last_id);
CREATE INDEX work_event_archive_work_idx
  ON finnor_os.work_event_archive_manifest (tenant_id, first_work_id, last_work_id);

-- Sparse and independent of the serialized Work record. The receipt arrays
-- retain the exact native intake order for the SQL authority owners.
CREATE TABLE finnor_os.work_event_archive_bounds (
  work_id uuid PRIMARY KEY REFERENCES finnor_os.works(id),
  tenant_id uuid NOT NULL REFERENCES finnor_os.tenants(id),
  high_water int NOT NULL,
  intake_sequences int[] NOT NULL DEFAULT '{}',
  intake_ids uuid[] NOT NULL DEFAULT '{}',
  CHECK (cardinality(intake_sequences) = cardinality(intake_ids))
);
CREATE INDEX work_event_archive_bounds_tenant_idx ON finnor_os.work_event_archive_bounds (tenant_id, work_id);

ALTER TABLE finnor_os.work_event_archive_bounds ENABLE ROW LEVEL SECURITY;
ALTER TABLE finnor_os.work_event_archive_bounds FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON finnor_os.work_event_archive_bounds
  USING (tenant_id = (SELECT finnor_os.request_tenant_id()));
GRANT SELECT (work_id, tenant_id, high_water) ON finnor_os.work_event_archive_bounds TO finnor_app;

CREATE INDEX work_events_activity_cursor_idx ON finnor_os.work_events (tenant_id, created_at, id);

CREATE FUNCTION finnor_os.work_event_sequence(p_tenant uuid, p_work uuid)
RETURNS integer LANGUAGE sql STABLE SECURITY INVOKER
RETURN COALESCE(GREATEST(
  (SELECT max(seq) FROM finnor_os.work_events WHERE tenant_id = p_tenant AND work_id = p_work),
  (SELECT high_water FROM finnor_os.work_event_archive_bounds WHERE tenant_id = p_tenant AND work_id = p_work)
), 0);
REVOKE ALL ON FUNCTION finnor_os.work_event_sequence(uuid,uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION finnor_os.work_event_sequence(uuid,uuid) TO finnor_app;

-- Provision the foreign server and a reader mapping for this function's owner
-- before the first copy. The named connection runs each read in its own
-- remote transaction so a READ COMMITTED primary caller cannot reuse an older
-- archive snapshot after observing a newly committed manifest.
CREATE FUNCTION finnor_work_history.archive_connection()
RETURNS text LANGUAGE plpgsql
SET search_path = pg_catalog, finnor_work_history AS $$
BEGIN
  IF NOT ('finnor_work_history' = ANY(COALESCE(finnor_work_history.dblink_get_connections(), '{}'::text[]))) THEN
    PERFORM finnor_work_history.dblink_connect('finnor_work_history', 'finnor_work_history_archive');
  END IF;
  RETURN 'finnor_work_history';
END;
$$;

CREATE FUNCTION finnor_work_history.assert_tenant(p_tenant uuid)
RETURNS void LANGUAGE plpgsql STABLE
SET search_path = pg_catalog, finnor_os AS $$
BEGIN
  IF p_tenant IS DISTINCT FROM finnor_os.request_tenant_id() AND NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = session_user AND rolbypassrls
  ) THEN
    RAISE EXCEPTION 'Work history tenant scope mismatch' USING ERRCODE = '42501';
  END IF;
END;
$$;

CREATE FUNCTION finnor_work_history.remote_events(statement text)
RETURNS SETOF finnor_os.work_events LANGUAGE plpgsql
SET search_path = pg_catalog, finnor_work_history AS $$
BEGIN
  RETURN QUERY SELECT e.* FROM finnor_work_history.dblink(finnor_work_history.archive_connection(), statement)
    AS e(id uuid, tenant_id uuid, work_id uuid, seq int, event_type text,
         from_status text, to_status text, payload jsonb, created_at timestamptz);
END;
$$;

CREATE FUNCTION finnor_os.archived_work_events(
  p_tenant uuid, p_works uuid[], p_types text[] DEFAULT NULL, p_limit int DEFAULT NULL,
  p_newest boolean DEFAULT false, p_exclude text DEFAULT NULL, p_input uuid DEFAULT NULL,
  p_after int DEFAULT NULL, p_before int DEFAULT NULL
)
RETURNS SETOF finnor_os.work_events LANGUAGE plpgsql STABLE SECURITY DEFINER
SET search_path = pg_catalog, finnor_os, finnor_work_history AS $$
DECLARE locators uuid[];
BEGIN
  IF p_tenant IS NULL OR cardinality(p_works) = 0 THEN RETURN; END IF;
  PERFORM finnor_work_history.assert_tenant(p_tenant);
  SELECT array_agg(m.id) INTO locators FROM finnor_os.work_event_archive_manifest m
    WHERE m.tenant_id = p_tenant AND EXISTS (
      SELECT 1 FROM finnor_os.work_event_archive_bounds b
      WHERE b.tenant_id = p_tenant AND b.work_id = ANY(p_works)
        AND b.work_id BETWEEN m.first_work_id AND m.last_work_id
    );
  IF locators IS NULL THEN RETURN; END IF;
  RETURN QUERY SELECT e.* FROM finnor_work_history.remote_events(format(
    'SELECT * FROM finnor_work_history.read_events(%L::uuid,%L::uuid[],%L::uuid[],%L::text[],%L::int,%L::boolean,%L::text,%L::uuid,%L::int,%L::int)',
    p_tenant, locators, p_works, p_types, p_limit, p_newest, p_exclude, p_input, p_after, p_before)) e;
END;
$$;

CREATE FUNCTION finnor_os.archived_work_activity(
  p_tenant uuid, p_after_at timestamptz, p_after_id uuid, p_through_at timestamptz, p_through_id uuid, p_limit int
)
RETURNS SETOF finnor_os.work_events LANGUAGE plpgsql STABLE SECURITY DEFINER
SET search_path = pg_catalog, finnor_os, finnor_work_history AS $$
DECLARE locators uuid[];
BEGIN
  PERFORM finnor_work_history.assert_tenant(p_tenant);
  IF p_limit < 1 OR p_limit > 50 THEN RAISE EXCEPTION 'Invalid Activity limit'; END IF;
  SELECT array_agg(m.id) INTO locators FROM finnor_os.work_event_archive_manifest m
  WHERE m.tenant_id = p_tenant
    AND (p_after_at IS NULL OR (m.last_at, m.last_id) > (p_after_at, p_after_id))
    AND (p_through_at IS NULL OR (m.first_at, m.first_id) <= (p_through_at, p_through_id));
  IF locators IS NULL THEN RETURN; END IF;
  RETURN QUERY SELECT e.* FROM finnor_work_history.remote_events(format(
    'SELECT * FROM finnor_work_history.read_activity(%L::uuid,%L::uuid[],%L::timestamptz,%L::uuid,%L::timestamptz,%L::uuid,%L::int)',
    p_tenant, locators, p_after_at, p_after_id, p_through_at, p_through_id, p_limit)) e;
END;
$$;

CREATE FUNCTION finnor_os.work_history_rows(
  p_tenant uuid, p_works uuid[], p_types text[] DEFAULT NULL, p_limit int DEFAULT NULL,
  p_newest boolean DEFAULT false, p_exclude text DEFAULT NULL, p_input uuid DEFAULT NULL,
  p_after int DEFAULT NULL, p_before int DEFAULT NULL
)
RETURNS SETOF finnor_os.work_events LANGUAGE sql STABLE SECURITY INVOKER AS $$
  (SELECT e.* FROM finnor_os.work_events e
    WHERE e.tenant_id = p_tenant AND e.work_id = ANY(p_works)
      AND (p_types IS NULL OR e.event_type = ANY(p_types))
      AND (p_exclude IS NULL OR e.event_type <> p_exclude)
      AND (p_input IS NULL OR e.payload->>'workInputId' = p_input::text)
      AND (p_after IS NULL OR e.seq > p_after)
      AND (p_before IS NULL OR e.seq < p_before)
    ORDER BY CASE WHEN NOT p_newest THEN e.seq END ASC, CASE WHEN NOT p_newest THEN e.id END ASC,
      CASE WHEN p_newest THEN e.seq END DESC, CASE WHEN p_newest THEN e.id END DESC
    LIMIT p_limit)
  UNION ALL
  SELECT e.* FROM finnor_os.archived_work_events(p_tenant, p_works, p_types, p_limit, p_newest, p_exclude, p_input, p_after, p_before) e
$$;
REVOKE ALL ON FUNCTION finnor_os.archived_work_events(uuid,uuid[],text[],int,boolean,text,uuid,int,int),
  finnor_os.archived_work_activity(uuid,timestamptz,uuid,timestamptz,uuid,int),
  finnor_os.work_history_rows(uuid,uuid[],text[],int,boolean,text,uuid,int,int) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION finnor_os.archived_work_events(uuid,uuid[],text[],int,boolean,text,uuid,int,int),
  finnor_os.archived_work_activity(uuid,timestamptz,uuid,timestamptz,uuid,int),
  finnor_os.work_history_rows(uuid,uuid[],text[],int,boolean,text,uuid,int,int) TO finnor_app;

-- Compatibility for scoped SQL consumers. Select a Work key where possible so
-- only its archive candidates are opened. Inserts continue through work_events.
CREATE VIEW finnor_os.work_event_history WITH (security_invoker = true) AS
  SELECT * FROM finnor_os.work_events
  UNION ALL
  SELECT e.id, b.tenant_id, b.work_id, e.seq, e.event_type, e.from_status, e.to_status, e.payload, e.created_at
    FROM finnor_os.work_event_archive_bounds b
    CROSS JOIN LATERAL finnor_os.archived_work_events(b.tenant_id, ARRAY[b.work_id]) e;
GRANT SELECT ON finnor_os.work_event_history TO finnor_app;

CREATE OR REPLACE VIEW finnor_os.work_input_receipts AS
  SELECT e.tenant_id, e.work_id, e.seq, i.id AS work_input_id, i.instruction_id
  FROM finnor_os.work_events e JOIN finnor_os.work_inputs i
    ON i.tenant_id = e.tenant_id AND i.work_id = e.work_id AND i.id::text = e.payload->>'workInputId'
  WHERE e.event_type IN ('input_received', 'recovery_input_received')
  UNION ALL
  SELECT b.tenant_id, b.work_id, r.seq, i.id, i.instruction_id
  FROM finnor_os.work_event_archive_bounds b
  CROSS JOIN LATERAL unnest(b.intake_sequences, b.intake_ids) r(seq, input_id)
  JOIN finnor_os.work_inputs i ON i.tenant_id = b.tenant_id AND i.work_id = b.work_id AND i.id = r.input_id;

-- Preserve the two unique keys across physical stores. A staged copy may reserve
-- its original id because that event still exists in hot history. The sealer
-- takes these same id fences before removing the hot rows.
CREATE FUNCTION finnor_work_history.guard_append()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, finnor_os, finnor_work_history AS $$
DECLARE duplicate boolean;
DECLARE boundary int;
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_foreign_server WHERE srvname = 'finnor_work_history_archive') THEN
    IF EXISTS (SELECT 1 FROM finnor_os.work_event_archive_manifest) THEN
      RAISE EXCEPTION 'Published Work history archive is unconfigured';
    END IF;
    RETURN NEW;
  END IF;
  PERFORM finnor_work_history.assert_tenant(NEW.tenant_id);
  PERFORM 1 FROM finnor_os.works w WHERE w.tenant_id = NEW.tenant_id AND w.id = NEW.work_id FOR NO KEY UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'Work event parent mismatch' USING ERRCODE = '23503'; END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended(NEW.id::text, 842701));
  SELECT high_water INTO boundary FROM finnor_os.work_event_archive_bounds
    WHERE tenant_id = NEW.tenant_id AND work_id = NEW.work_id;
  SELECT hit INTO duplicate FROM finnor_work_history.dblink(finnor_work_history.archive_connection(), format(
    'SELECT finnor_work_history.event_key_exists(%L::uuid,%L::uuid,%L::int)',
    NEW.id, NEW.work_id, CASE WHEN NEW.seq <= boundary THEN NEW.seq END)) AS check_key(hit boolean);
  IF duplicate THEN RAISE EXCEPTION 'Duplicate retained Work event key' USING ERRCODE = '23505'; END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER work_event_archive_append_guard BEFORE INSERT ON finnor_os.work_events
  FOR EACH ROW EXECUTE FUNCTION finnor_work_history.guard_append();

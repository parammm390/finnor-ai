-- Exact compute-pressure inputs. Jobs remain the authority. These tables contain
-- only additive queue/running contributions. An exact canonical-job time index
-- supplies the next due/minimum row. Compatibility, cutover, readiness and authority stay with
-- their existing owners. Nothing here claims a job or changes its disposition.
--
-- A job transition and its contributions commit together. The 4 shard locks
-- serialize only colliding transitions and the short publication advance. A
-- publisher advances every shard to one source cut before reading its rollups.
-- No sequence allocated before commit is used as a continuity watermark.

LOCK TABLE finnor_os.jobs IN SHARE ROW EXCLUSIVE MODE;

CREATE FUNCTION finnor_os.compute_telemetry_shard(p_id uuid) RETURNS smallint
LANGUAGE sql IMMUTABLE STRICT PARALLEL SAFE AS $$
  -- The final UUID byte stays well distributed for both random and time-ordered
  -- UUIDs and, unlike a server hash function, has no major-version dependency.
  SELECT (pg_catalog.get_byte(pg_catalog.uuid_send(p_id),15) OPERATOR(pg_catalog.&) 3)::pg_catalog.int2
$$;

CREATE TABLE finnor_os.compute_telemetry_shards (
  workload_class text NOT NULL CHECK (workload_class IN ('REALTIME','INTERACTIVE','BACKGROUND','HEAVY')),
  shard smallint NOT NULL CHECK (shard BETWEEN 0 AND 3),
  format_version integer NOT NULL DEFAULT 1 CHECK (format_version=1),
  eligible_through timestamptz NOT NULL DEFAULT '-infinity',
  initialized boolean NOT NULL DEFAULT false,
  generation bigint NOT NULL DEFAULT 0 CHECK (generation>=0),
  reconciled_at timestamptz,
  invalidation_reason text,
  PRIMARY KEY(workload_class,shard)
);

INSERT INTO finnor_os.compute_telemetry_shards(workload_class,shard)
SELECT c,s FROM unnest(ARRAY['REALTIME','INTERACTIVE','BACKGROUND','HEAVY']) c
CROSS JOIN generate_series(0,3) s;

CREATE TABLE finnor_os.compute_telemetry_job_rollups (
  workload_class text NOT NULL,
  shard smallint NOT NULL,
  job_type text NOT NULL,
  protocol_version integer NOT NULL,
  required_compute_epoch integer NOT NULL,
  eligible_queued bigint NOT NULL DEFAULT 0 CHECK (eligible_queued>=0),
  running_jobs bigint NOT NULL DEFAULT 0 CHECK (running_jobs>=0),
  oldest_run_at timestamptz,
  next_due_at timestamptz,
  PRIMARY KEY(workload_class,shard,job_type,protocol_version,required_compute_epoch),
  FOREIGN KEY(workload_class,shard) REFERENCES finnor_os.compute_telemetry_shards(workload_class,shard),
  CHECK ((eligible_queued=0 AND oldest_run_at IS NULL)
      OR (eligible_queued>0 AND oldest_run_at IS NOT NULL))
);

-- The canonical jobs table is the time directory; duplicating a million queued
-- rows in a projection would merely move scan cost into writes and repair. The
-- existing jobs_class_claim_idx bounds the due range by class/status/run_at.
-- This one additional index finds an exact minimum for one contribution key
-- after its previous minimum is cancelled, claimed, rescheduled or deleted.
CREATE INDEX jobs_compute_telemetry_min_idx ON finnor_os.jobs
  (workload_class,type,protocol_version,required_compute_epoch,
   finnor_os.compute_telemetry_shard(id),run_at)
  WHERE status='queued' AND tenant_key<>'__missing_tenant__';

-- Readiness expires, but an old/draining/stale positive socket observation does
-- not prove that its clients have disconnected. Retain that evidence without
-- rescanning historical zero-connection worker rows on every publication.
CREATE INDEX worker_heartbeat_unresolved_realtime_idx ON finnor_os.worker_heartbeat(id)
  WHERE meta->>'serviceClass'='REALTIME'
    AND CASE WHEN jsonb_typeof(meta->'activeSseConnections')='number'
      THEN (meta->>'activeSseConnections')::numeric>0 ELSE false END;

-- Specialize the three statement triggers at migration time, keeping one
-- auditable template. Runtime SQL is STATIC: PostgreSQL caches its plans instead
-- of planning the same transition query several times for every individual claim.
-- Transition tables retain set-based behavior for bulk enqueue/update/delete.
DO $install_transition_functions$
DECLARE
  operation text;
  delta_sql text;
BEGIN
  FOREACH operation IN ARRAY ARRAY['INSERT','DELETE','UPDATE'] LOOP
  IF operation='INSERT' THEN
    delta_sql := $q$
      SELECT n.workload_class,finnor_os.compute_telemetry_shard(n.id) AS shard,
             n.type AS job_type,n.protocol_version,n.required_compute_epoch,
             n.run_at,n.status,n.tenant_key,1::bigint AS delta
      FROM telemetry_new_jobs n WHERE n.status IN ('queued','running')
    $q$;
  ELSIF operation='DELETE' THEN
    delta_sql := $q$
      SELECT o.workload_class,finnor_os.compute_telemetry_shard(o.id) AS shard,
             o.type AS job_type,o.protocol_version,o.required_compute_epoch,
             o.run_at,o.status,o.tenant_key,(-1)::bigint AS delta
      FROM telemetry_old_jobs o WHERE o.status IN ('queued','running')
    $q$;
  ELSE
    -- Materialize one full identity join before filtering either side. A plan
    -- cached by a one-row claim must not turn a later bulk UPDATE into a nested
    -- scan of both transition tables (quadratic work). Only contributing fields
    -- enter the change set, never payload, output, or other large job columns.
    delta_sql := $q$
      WITH changed AS MATERIALIZED (
        SELECT o.id AS old_id,o.workload_class AS old_class,o.type AS old_type,
               o.protocol_version AS old_protocol,o.required_compute_epoch AS old_epoch,
               o.run_at AS old_run_at,o.status AS old_status,o.tenant_key AS old_tenant,
               n.id AS new_id,n.workload_class AS new_class,n.type AS new_type,
               n.protocol_version AS new_protocol,n.required_compute_epoch AS new_epoch,
               n.run_at AS new_run_at,n.status AS new_status,n.tenant_key AS new_tenant
          FROM telemetry_old_jobs o FULL JOIN telemetry_new_jobs n ON n.id=o.id
         WHERE o.id IS NULL OR n.id IS NULL OR
           ROW(o.workload_class,o.type,o.protocol_version,o.required_compute_epoch,o.run_at,o.status,o.tenant_key)
             IS DISTINCT FROM
           ROW(n.workload_class,n.type,n.protocol_version,n.required_compute_epoch,n.run_at,n.status,n.tenant_key)
      )
      SELECT old_class AS workload_class,finnor_os.compute_telemetry_shard(old_id) AS shard,
             old_type AS job_type,old_protocol AS protocol_version,old_epoch AS required_compute_epoch,
             old_run_at AS run_at,old_status AS status,old_tenant AS tenant_key,(-1)::bigint AS delta
        FROM changed WHERE old_id IS NOT NULL AND old_status IN ('queued','running')
      UNION ALL
      SELECT new_class AS workload_class,finnor_os.compute_telemetry_shard(new_id) AS shard,
             new_type AS job_type,new_protocol AS protocol_version,new_epoch AS required_compute_epoch,
             new_run_at AS run_at,new_status AS status,new_tenant AS tenant_key,1::bigint AS delta
        FROM changed WHERE new_id IS NOT NULL AND new_status IN ('queued','running')
    $q$;
  END IF;
    EXECUTE format($generated_function$
CREATE FUNCTION finnor_os.%I() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,finnor_os AS $body$
BEGIN
  IF NOT EXISTS(SELECT 1 FROM (%s) d) THEN RETURN NULL; END IF;
  -- Identical deterministic lock order for writers, timers and publication.
  -- Invalidated shards stay unproven while ordinary jobs continue to commit.
  PERFORM locked.workload_class FROM (
    SELECT s.workload_class FROM finnor_os.compute_telemetry_shards s
    JOIN (SELECT DISTINCT workload_class,shard FROM (%s) d) affected
      USING(workload_class,shard)
    ORDER BY s.workload_class,s.shard FOR UPDATE OF s
  ) locked;
  WITH delta AS MATERIALIZED (
      SELECT d.workload_class,d.shard,d.job_type,d.protocol_version,d.required_compute_epoch,
        sum(CASE WHEN d.status='queued' AND d.tenant_key<>'__missing_tenant__'
                  AND d.run_at<=s.eligible_through THEN d.delta ELSE 0 END)::bigint AS queued_delta,
        sum(CASE WHEN d.status='running' THEN d.delta ELSE 0 END)::bigint AS running_delta,
        s.eligible_through
      FROM (%s) d JOIN finnor_os.compute_telemetry_shards s USING(workload_class,shard)
      WHERE s.initialized
      GROUP BY d.workload_class,d.shard,d.job_type,d.protocol_version,d.required_compute_epoch,s.eligible_through
    ), next_values AS MATERIALIZED (
      SELECT d.*, (SELECT t.run_at FROM finnor_os.jobs t
        WHERE (t.workload_class,finnor_os.compute_telemetry_shard(t.id),t.type,t.protocol_version,t.required_compute_epoch)
            =(d.workload_class,d.shard,d.job_type,d.protocol_version,d.required_compute_epoch)
          AND t.status='queued' AND t.tenant_key<>'__missing_tenant__'
          AND t.run_at<=d.eligible_through
        ORDER BY t.run_at LIMIT 1) AS oldest,
        (SELECT t.run_at FROM finnor_os.jobs t
        WHERE (t.workload_class,finnor_os.compute_telemetry_shard(t.id),t.type,t.protocol_version,t.required_compute_epoch)
            =(d.workload_class,d.shard,d.job_type,d.protocol_version,d.required_compute_epoch)
          AND t.status='queued' AND t.tenant_key<>'__missing_tenant__'
          AND t.run_at>d.eligible_through
        ORDER BY t.run_at LIMIT 1) AS next_due
      FROM delta d
    ), updated AS (
      UPDATE finnor_os.compute_telemetry_job_rollups r
      SET eligible_queued=r.eligible_queued+d.queued_delta,
          running_jobs=r.running_jobs+d.running_delta,oldest_run_at=d.oldest,next_due_at=d.next_due
      FROM next_values d
      WHERE (r.workload_class,r.shard,r.job_type,r.protocol_version,r.required_compute_epoch)
          =(d.workload_class,d.shard,d.job_type,d.protocol_version,d.required_compute_epoch)
      RETURNING r.workload_class,r.shard,r.job_type,r.protocol_version,r.required_compute_epoch
    )
    INSERT INTO finnor_os.compute_telemetry_job_rollups
      (workload_class,shard,job_type,protocol_version,required_compute_epoch,eligible_queued,running_jobs,oldest_run_at,next_due_at)
    SELECT d.workload_class,d.shard,d.job_type,d.protocol_version,d.required_compute_epoch,
           d.queued_delta,d.running_delta,d.oldest,d.next_due FROM next_values d
    WHERE NOT EXISTS (SELECT 1 FROM updated u
      WHERE (u.workload_class,u.shard,u.job_type,u.protocol_version,u.required_compute_epoch)
          =(d.workload_class,d.shard,d.job_type,d.protocol_version,d.required_compute_epoch));
  RETURN NULL;
END $body$
$generated_function$,
      'apply_compute_telemetry_job_'||lower(operation),delta_sql,delta_sql,delta_sql);
  END LOOP;
END $install_transition_functions$;

CREATE FUNCTION finnor_os.invalidate_compute_telemetry_truncate() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,finnor_os AS $$
BEGIN
  UPDATE finnor_os.compute_telemetry_shards
     SET initialized=false,invalidation_reason='jobs_truncated';
  RETURN NULL;
END $$;

CREATE TRIGGER jobs_compute_telemetry_insert AFTER INSERT ON finnor_os.jobs
REFERENCING NEW TABLE AS telemetry_new_jobs FOR EACH STATEMENT
EXECUTE FUNCTION finnor_os.apply_compute_telemetry_job_insert();
CREATE TRIGGER jobs_compute_telemetry_update AFTER UPDATE ON finnor_os.jobs
REFERENCING OLD TABLE AS telemetry_old_jobs NEW TABLE AS telemetry_new_jobs FOR EACH STATEMENT
EXECUTE FUNCTION finnor_os.apply_compute_telemetry_job_update();
CREATE TRIGGER jobs_compute_telemetry_delete AFTER DELETE ON finnor_os.jobs
REFERENCING OLD TABLE AS telemetry_old_jobs FOR EACH STATEMENT
EXECUTE FUNCTION finnor_os.apply_compute_telemetry_job_delete();
CREATE TRIGGER jobs_compute_telemetry_truncate AFTER TRUNCATE ON finnor_os.jobs
FOR EACH STATEMENT EXECUTE FUNCTION finnor_os.invalidate_compute_telemetry_truncate();

ALTER TABLE finnor_os.jobs ENABLE ALWAYS TRIGGER jobs_compute_telemetry_insert;
ALTER TABLE finnor_os.jobs ENABLE ALWAYS TRIGGER jobs_compute_telemetry_update;
ALTER TABLE finnor_os.jobs ENABLE ALWAYS TRIGGER jobs_compute_telemetry_delete;
ALTER TABLE finnor_os.jobs ENABLE ALWAYS TRIGGER jobs_compute_telemetry_truncate;

CREATE FUNCTION finnor_os.assert_compute_telemetry_transition_contract() RETURNS void
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path=pg_catalog,finnor_os AS $$
BEGIN
  IF (SELECT count(*) FROM pg_trigger
       WHERE tgrelid='finnor_os.jobs'::regclass AND tgenabled='A' AND NOT tgisinternal
         AND ((tgname='jobs_compute_telemetry_insert' AND tgfoid='finnor_os.apply_compute_telemetry_job_insert()'::regprocedure)
           OR (tgname='jobs_compute_telemetry_update' AND tgfoid='finnor_os.apply_compute_telemetry_job_update()'::regprocedure)
           OR (tgname='jobs_compute_telemetry_delete' AND tgfoid='finnor_os.apply_compute_telemetry_job_delete()'::regprocedure)
           OR (tgname='jobs_compute_telemetry_truncate'
               AND tgfoid='finnor_os.invalidate_compute_telemetry_truncate()'::regprocedure)))<>4 THEN
    RAISE EXCEPTION 'COMPUTE_TELEMETRY_CONTINUITY: durable transition capture is unavailable';
  END IF;
END $$;

CREATE FUNCTION finnor_os.advance_compute_telemetry(
  p_workload_class text,p_cut timestamptz,p_max_due_rows integer DEFAULT 16384
) RETURNS integer
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,finnor_os
SET plan_cache_mode=force_generic_plan AS $$
DECLARE
  shard_count integer;
  valid boolean;
  latest_cut timestamptz;
  earliest_cut timestamptz;
  due_count integer;
BEGIN
  IF p_workload_class IS NULL OR p_workload_class NOT IN ('REALTIME','INTERACTIVE','BACKGROUND','HEAVY')
     OR p_cut IS NULL OR NOT isfinite(p_cut) OR p_cut>clock_timestamp()
     OR p_max_due_rows IS NULL OR p_max_due_rows<1 OR p_max_due_rows>1000000 THEN
    RAISE EXCEPTION 'Invalid compute telemetry advance envelope';
  END IF;
  -- READ COMMITTED is part of this owner contract. After waiting for all shard
  -- locks, each volatile PL/pgSQL statement takes a fresh snapshot. A previously
  -- established REPEATABLE READ snapshot could miss a just-committed job whose
  -- writer only locked (and did not rewrite) its shard row.
  IF current_setting('transaction_isolation')<>'read committed' THEN
    RAISE EXCEPTION 'COMPUTE_TELEMETRY_ISOLATION: READ COMMITTED is required';
  END IF;
  PERFORM finnor_os.assert_compute_telemetry_transition_contract();
  PERFORM shard FROM finnor_os.compute_telemetry_shards
   WHERE workload_class=p_workload_class ORDER BY shard FOR UPDATE;
  SELECT count(*),bool_and(initialized AND format_version=1),max(eligible_through),min(eligible_through)
    INTO shard_count,valid,latest_cut,earliest_cut FROM finnor_os.compute_telemetry_shards
   WHERE workload_class=p_workload_class;
  IF shard_count<>4 OR valid IS DISTINCT FROM true OR latest_cut IS DISTINCT FROM earliest_cut THEN
    RAISE EXCEPTION 'COMPUTE_TELEMETRY_CONTINUITY: canonical reconciliation is required';
  END IF;
  IF latest_cut>p_cut THEN
    RAISE EXCEPTION 'COMPUTE_TELEMETRY_CUT_REVERSED: source cut precedes maintained eligibility';
  END IF;
  SELECT count(*) INTO due_count FROM (
    SELECT 1 FROM finnor_os.jobs
     WHERE workload_class=p_workload_class AND status='queued' AND tenant_key<>'__missing_tenant__'
       AND run_at>latest_cut AND run_at<=p_cut
     LIMIT p_max_due_rows+1
  ) due;
  IF due_count>p_max_due_rows THEN
    -- Do not expose a partly advanced time cut. The caller retains the existing
    -- degraded signal and may reconcile from one canonical snapshot instead.
    RAISE EXCEPTION 'COMPUTE_TELEMETRY_DUE_BUDGET: canonical reconciliation is required';
  END IF;
  -- Time itself changes no job row. Read only newly due canonical rows through
  -- the existing time index, add grouped contributions, and move the durable
  -- cut. No per-due-row rewrite or second queue copy is required. All class
  -- transition writers are fenced by the shard locks held through publication.
  -- The due census above bounds this range. Reuse its generic index plan instead
  -- of paying for a new custom UPDATE plan at every exact timestamp. This setting
  -- is function-local and is restored before the worker returns to job claiming.
  WITH additions AS (
    SELECT workload_class,finnor_os.compute_telemetry_shard(id) AS shard,type AS job_type,
           protocol_version,required_compute_epoch,count(*) AS amount,min(run_at) AS oldest
      FROM finnor_os.jobs
     WHERE workload_class=p_workload_class AND status='queued' AND tenant_key<>'__missing_tenant__'
       AND run_at>latest_cut AND run_at<=p_cut
     GROUP BY workload_class,finnor_os.compute_telemetry_shard(id),type,protocol_version,required_compute_epoch
  )
  UPDATE finnor_os.compute_telemetry_job_rollups r
     SET eligible_queued=r.eligible_queued+a.amount,oldest_run_at=least(r.oldest_run_at,a.oldest),
         next_due_at=(SELECT j.run_at FROM finnor_os.jobs j
           WHERE (j.workload_class,finnor_os.compute_telemetry_shard(j.id),j.type,j.protocol_version,j.required_compute_epoch)
               =(a.workload_class,a.shard,a.job_type,a.protocol_version,a.required_compute_epoch)
             AND j.status='queued' AND j.tenant_key<>'__missing_tenant__' AND j.run_at>p_cut
           ORDER BY j.run_at LIMIT 1)
    FROM additions a
   WHERE (r.workload_class,r.shard,r.job_type,r.protocol_version,r.required_compute_epoch)
       =(a.workload_class,a.shard,a.job_type,a.protocol_version,a.required_compute_epoch);
  UPDATE finnor_os.compute_telemetry_shards SET eligible_through=p_cut
   WHERE workload_class=p_workload_class;
  RETURN due_count;
END $$;

CREATE FUNCTION finnor_os.reconcile_compute_telemetry(p_workload_class text,p_cut timestamptz)
RETURNS bigint
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,finnor_os AS $$
DECLARE next_generation bigint;
BEGIN
  IF p_workload_class IS NULL OR p_workload_class NOT IN ('REALTIME','INTERACTIVE','BACKGROUND','HEAVY')
     OR p_cut IS NULL OR NOT isfinite(p_cut) OR p_cut>clock_timestamp() THEN
    RAISE EXCEPTION 'Invalid compute telemetry reconciliation envelope';
  END IF;
  IF current_setting('transaction_isolation')<>'read committed' THEN
    RAISE EXCEPTION 'COMPUTE_TELEMETRY_ISOLATION: READ COMMITTED is required';
  END IF;
  -- This explicit, charged repair is the only whole-queue operation. Take the
  -- source relation lock before shard locks, so an in-flight job transaction can
  -- finish its transition trigger. Caller sets a short lock/statement timeout;
  -- inability to repair must leave publication degraded, not block job claims.
  LOCK TABLE finnor_os.jobs IN SHARE MODE;
  PERFORM finnor_os.assert_compute_telemetry_transition_contract();
  INSERT INTO finnor_os.compute_telemetry_shards(workload_class,shard)
  SELECT p_workload_class,s FROM generate_series(0,3) s ON CONFLICT DO NOTHING;
  PERFORM shard FROM finnor_os.compute_telemetry_shards
   WHERE workload_class=p_workload_class ORDER BY shard FOR UPDATE;
  SELECT coalesce(max(generation),0)+1 INTO next_generation
    FROM finnor_os.compute_telemetry_shards WHERE workload_class=p_workload_class;
  DELETE FROM finnor_os.compute_telemetry_job_rollups WHERE workload_class=p_workload_class;
  INSERT INTO finnor_os.compute_telemetry_job_rollups
    (workload_class,shard,job_type,protocol_version,required_compute_epoch,eligible_queued,running_jobs,oldest_run_at,next_due_at)
  SELECT workload_class,finnor_os.compute_telemetry_shard(id),type,protocol_version,required_compute_epoch,
         count(*) FILTER(WHERE status='queued' AND tenant_key<>'__missing_tenant__' AND run_at<=p_cut),
         count(*) FILTER(WHERE status='running'),
         min(run_at) FILTER(WHERE status='queued' AND tenant_key<>'__missing_tenant__' AND run_at<=p_cut),
         min(run_at) FILTER(WHERE status='queued' AND tenant_key<>'__missing_tenant__' AND run_at>p_cut)
    FROM finnor_os.jobs WHERE workload_class=p_workload_class AND status IN ('queued','running')
   GROUP BY workload_class,finnor_os.compute_telemetry_shard(id),type,protocol_version,required_compute_epoch;
  UPDATE finnor_os.compute_telemetry_shards
     SET initialized=true,format_version=1,eligible_through=p_cut,generation=next_generation,
         reconciled_at=clock_timestamp(),invalidation_reason=NULL
   WHERE workload_class=p_workload_class;
  RETURN next_generation;
END $$;

-- Bootstrap is atomic with transition capture installation. Migration/repair
-- CPU belongs in the paired ledger; it is not hidden as a free warm cache.
-- Fresh installation only. Runtime repair remains its original class-scoped
-- owner function; this block adds no callable maintenance API or privileges.
DO $bootstrap_compute_telemetry$
DECLARE
  p_cut timestamptz := pg_catalog.transaction_timestamp();
BEGIN
  IF pg_catalog.current_setting('transaction_isolation')<>'read committed' THEN
    RAISE EXCEPTION 'COMPUTE_TELEMETRY_ISOLATION: READ COMMITTED is required';
  END IF;
  IF NOT pg_catalog.isfinite(p_cut) OR p_cut>pg_catalog.clock_timestamp() THEN
    RAISE EXCEPTION 'Invalid compute telemetry bootstrap envelope';
  END IF;
  -- The migration already holds the stronger SHARE ROW EXCLUSIVE source lock.
  -- Keep source-before-shards order explicit and preserve capture validation.
  LOCK TABLE finnor_os.jobs IN SHARE MODE;
  PERFORM finnor_os.assert_compute_telemetry_transition_contract();
  PERFORM shard FROM finnor_os.compute_telemetry_shards
   ORDER BY workload_class,shard FOR UPDATE;
  IF (SELECT count(*) FROM finnor_os.compute_telemetry_shards)<>16
     OR EXISTS(SELECT 1 FROM finnor_os.compute_telemetry_shards
       WHERE initialized OR format_version<>1 OR generation<>0
         OR eligible_through<>'-infinity'::timestamptz)
     OR EXISTS(SELECT 1 FROM finnor_os.compute_telemetry_job_rollups) THEN
    RAISE EXCEPTION 'COMPUTE_TELEMETRY_BOOTSTRAP: a new empty projection is required';
  END IF;
  INSERT INTO finnor_os.compute_telemetry_job_rollups
    (workload_class,shard,job_type,protocol_version,required_compute_epoch,eligible_queued,running_jobs,oldest_run_at,next_due_at)
  SELECT workload_class,finnor_os.compute_telemetry_shard(id),type,protocol_version,required_compute_epoch,
         count(*) FILTER(WHERE status='queued' AND tenant_key<>'__missing_tenant__' AND run_at<=p_cut),
         count(*) FILTER(WHERE status='running'),
         min(run_at) FILTER(WHERE status='queued' AND tenant_key<>'__missing_tenant__' AND run_at<=p_cut),
         min(run_at) FILTER(WHERE status='queued' AND tenant_key<>'__missing_tenant__' AND run_at>p_cut)
    FROM finnor_os.jobs WHERE status IN ('queued','running')
   GROUP BY workload_class,finnor_os.compute_telemetry_shard(id),type,protocol_version,required_compute_epoch;
  UPDATE finnor_os.compute_telemetry_shards
     SET initialized=true,format_version=1,eligible_through=p_cut,generation=1,
         reconciled_at=pg_catalog.clock_timestamp(),invalidation_reason=NULL;
END $bootstrap_compute_telemetry$;

REVOKE ALL ON finnor_os.compute_telemetry_shards,finnor_os.compute_telemetry_job_rollups FROM PUBLIC;
REVOKE ALL ON FUNCTION finnor_os.compute_telemetry_shard(uuid),
  finnor_os.apply_compute_telemetry_job_insert(),
  finnor_os.apply_compute_telemetry_job_update(),
  finnor_os.apply_compute_telemetry_job_delete(),
  finnor_os.invalidate_compute_telemetry_truncate(),
  finnor_os.assert_compute_telemetry_transition_contract(),
  finnor_os.advance_compute_telemetry(text,timestamptz,integer),
  finnor_os.reconcile_compute_telemetry(text,timestamptz) FROM PUBLIC;

DO $permissions$
BEGIN
  -- Explicit revocation is necessary: historical default privileges granted
  -- broad app writes. Only the trigger/maintainer owner may change this state.
  IF EXISTS(SELECT 1 FROM pg_roles WHERE rolname='finnor_app') THEN
    REVOKE ALL ON finnor_os.compute_telemetry_shards,finnor_os.compute_telemetry_job_rollups FROM finnor_app;
    -- Migration 0032 also grants default EXECUTE to the app role. Revoking
    -- PUBLIC alone would leave global SECURITY DEFINER maintenance callable.
    REVOKE ALL ON FUNCTION finnor_os.compute_telemetry_shard(uuid),
      finnor_os.apply_compute_telemetry_job_insert(),finnor_os.apply_compute_telemetry_job_update(),
      finnor_os.apply_compute_telemetry_job_delete(),finnor_os.invalidate_compute_telemetry_truncate(),
      finnor_os.assert_compute_telemetry_transition_contract(),
      finnor_os.advance_compute_telemetry(text,timestamptz,integer),
      finnor_os.reconcile_compute_telemetry(text,timestamptz) FROM finnor_app;
    GRANT EXECUTE ON FUNCTION finnor_os.compute_telemetry_shard(uuid) TO finnor_app;
  END IF;
  IF EXISTS(SELECT 1 FROM pg_roles WHERE rolname='finnor_worker') THEN
    REVOKE ALL ON finnor_os.compute_telemetry_shards,finnor_os.compute_telemetry_job_rollups FROM finnor_worker;
    REVOKE ALL ON FUNCTION finnor_os.compute_telemetry_shard(uuid),
      finnor_os.apply_compute_telemetry_job_insert(),finnor_os.apply_compute_telemetry_job_update(),
      finnor_os.apply_compute_telemetry_job_delete(),finnor_os.invalidate_compute_telemetry_truncate(),
      finnor_os.assert_compute_telemetry_transition_contract(),
      finnor_os.advance_compute_telemetry(text,timestamptz,integer),
      finnor_os.reconcile_compute_telemetry(text,timestamptz) FROM finnor_worker;
    GRANT SELECT ON finnor_os.compute_telemetry_shards,finnor_os.compute_telemetry_job_rollups TO finnor_worker;
    GRANT EXECUTE ON FUNCTION finnor_os.compute_telemetry_shard(uuid),
      finnor_os.advance_compute_telemetry(text,timestamptz,integer),
      finnor_os.reconcile_compute_telemetry(text,timestamptz) TO finnor_worker;
  END IF;
END $permissions$;

COMMENT ON TABLE finnor_os.compute_telemetry_shards IS
  'Durable eligibility source cuts, generation and continuity proof; invalid state must reconcile or publish degraded.';
COMMENT ON TABLE finnor_os.compute_telemetry_job_rollups IS
  'Exact job contributions keyed by workload class, stable shard, type/protocol compatibility and compute epoch.';

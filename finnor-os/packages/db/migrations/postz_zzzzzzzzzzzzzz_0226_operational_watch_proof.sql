-- Return only proof positions for server-verified viewers and their known
-- cursors. Stream payloads and replay still use the tenant-scoped readers.
CREATE FUNCTION finnor_os.prove_operational_watch(p_viewers jsonb, p_checkpoints jsonb)
RETURNS TABLE(active_positions int[], unchanged_positions int[])
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = pg_catalog, finnor_os
AS $$
  WITH requested AS (
    SELECT * FROM jsonb_to_recordset(p_viewers)
      AS v(position int, tenant_id uuid, principal_id uuid, email text, session_id uuid, subject text)
  ), active AS MATERIALIZED (
    SELECT v.position,v.tenant_id
    FROM requested v
    JOIN LATERAL finnor_os.resolve_authenticated_identity(v.email) actor
      ON actor.user_id=v.principal_id AND actor.tenant_id=v.tenant_id
    WHERE actor.employee_status='active' AND actor.user_role IN ('owner','participant')
      AND NOT EXISTS (
        SELECT 1 FROM finnor_os.auth_delivery_sessions session
        WHERE session.tenant_id=v.tenant_id AND session.session_id=v.session_id
          AND (session.revoked_at IS NOT NULL OR session.principal_id<>v.principal_id
            OR session.subject IS DISTINCT FROM v.subject)
      )
  )
  SELECT ARRAY(SELECT position FROM active), ARRAY(
    SELECT expected.position
    FROM jsonb_to_recordset(p_checkpoints)
      AS expected(position int, tenant_id uuid, scope uuid, high_water bigint, retention_revision text)
    JOIN finnor_os.tenant_operational_delta_cursors cursor_state USING(tenant_id)
    LEFT JOIN finnor_os.operational_delta_retention_revision retention USING(tenant_id)
    WHERE cursor_state.scope=expected.scope AND cursor_state.last_seq=expected.high_water
      AND coalesce(retention.revision::text,'0')=expected.retention_revision
      AND EXISTS (SELECT 1 FROM active WHERE active.tenant_id=expected.tenant_id)
  );
$$;
REVOKE ALL ON FUNCTION finnor_os.prove_operational_watch(jsonb,jsonb) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION finnor_os.prove_operational_watch(jsonb,jsonb) TO finnor_app;

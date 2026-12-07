#!/usr/bin/env bash
set -euo pipefail

admin() {
  docker exec -i "${POSTGRES_CONTAINER:?}" psql -X --set ON_ERROR_STOP=1 -U supabase_admin "$@"
}

admin -d supabase_admin <<'SQL'
CREATE ROLE postgres LOGIN NOSUPERUSER CREATEROLE BYPASSRLS PASSWORD 'local-fixture-only';
GRANT pg_monitor TO postgres;
CREATE DATABASE finnor_parity OWNER postgres;
SQL

admin -d finnor_parity <<'SQL'
CREATE EXTENSION vector;
SQL

docker exec -i -e PGPASSWORD=local-fixture-only "$POSTGRES_CONTAINER" \
  psql -X --set ON_ERROR_STOP=1 -h 127.0.0.1 -U postgres -d finnor_parity <<'SQL'
DO $$
BEGIN
  IF current_setting('server_version_num')::int / 10000 <> 17
    OR current_setting('createrole_self_grant') <> ''
    OR NOT EXISTS (SELECT FROM pg_roles WHERE rolname = current_user
      AND NOT rolsuper AND rolcreaterole AND rolbypassrls)
    OR NOT EXISTS (SELECT FROM pg_roles WHERE rolname = 'supabase_admin' AND rolsuper)
    OR EXISTS (
      SELECT FROM unnest(ARRAY['pg_catalog.pg_control_system()', 'pg_catalog.pg_control_checkpoint()']) AS f(signature)
      JOIN pg_proc p ON p.oid = f.signature::regprocedure
      WHERE p.proowner <> 'supabase_admin'::regrole
        OR NOT has_function_privilege(p.oid, 'EXECUTE')
        OR has_function_privilege(p.oid, 'EXECUTE WITH GRANT OPTION')
    ) THEN
    RAISE EXCEPTION 'Supabase migration owner privileges do not match production';
  END IF;
END
$$;
SQL

export DATABASE_URL="postgresql://postgres:local-fixture-only@127.0.0.1:${POSTGRES_PORT:?}/finnor_parity"
export FINNOR_TEST_MANAGED_EXTENSIONS=omit
npm run db:migrate
test "$(npm run --silent db:migrate)" = "Already up to date"

admin -d finnor_parity <<'SQL'
DO $$
BEGIN
  IF pg_has_role('postgres', 'finnor_specialist_owner', 'SET')
    OR pg_has_role('postgres', 'finnor_specialist_owner', 'USAGE')
    OR has_function_privilege('finnor_app', 'finnor_specialist.primary_identity()', 'EXECUTE')
    OR has_function_privilege('finnor_worker', 'finnor_specialist.primary_identity()', 'EXECUTE')
  THEN
    RAISE EXCEPTION 'Unexpected specialist migration or runtime privileges';
  END IF;
  IF EXISTS (SELECT FROM pg_proc
    WHERE pronamespace = 'finnor_specialist'::regnamespace AND proowner <> 'finnor_specialist_owner'::regrole)
  THEN
    RAISE EXCEPTION 'Specialist definitions violate database custody';
  END IF;
  IF NOT EXISTS (SELECT FROM pg_proc
    WHERE oid = 'finnor_os.specialist_primary_control()'::regprocedure AND proowner = 'postgres'::regrole AND prosecdef)
    OR NOT has_function_privilege('finnor_specialist_owner', 'finnor_os.specialist_primary_control()', 'EXECUTE')
    OR EXISTS (SELECT FROM pg_proc p CROSS JOIN LATERAL aclexplode(p.proacl) a
      WHERE p.oid = 'finnor_os.specialist_primary_control()'::regprocedure
        AND a.grantee NOT IN (p.proowner, 'finnor_specialist_owner'::regrole))
    OR has_function_privilege('finnor_specialist_candidate', 'finnor_os.specialist_primary_control()', 'EXECUTE')
  THEN
    RAISE EXCEPTION 'Specialist control helper escapes definer custody';
  END IF;
END
$$;
DO $$
BEGIN
  IF EXISTS (
    SELECT FROM unnest(ARRAY['finnor_app', 'finnor_worker']) AS runtime(role_name)
    WHERE NOT has_table_privilege(runtime.role_name, 'finnor_os._migrations', 'SELECT')
       OR has_table_privilege(runtime.role_name, 'finnor_os._migrations', 'INSERT,UPDATE,DELETE,TRUNCATE')
       OR has_any_column_privilege(runtime.role_name, 'finnor_os._migrations', 'INSERT,UPDATE')
  ) THEN
    RAISE EXCEPTION 'Unexpected migration ledger runtime privileges';
  END IF;
END
$$;
SET ROLE finnor_app;
SELECT name FROM finnor_os._migrations ORDER BY name COLLATE "C" DESC LIMIT 1;
RESET ROLE;
SET ROLE finnor_worker;
SELECT name FROM finnor_os._migrations ORDER BY name COLLATE "C" DESC LIMIT 1;
RESET ROLE;
SET ROLE finnor_specialist_reader;
DO $$
BEGIN
  IF ((finnor_specialist.primary_identity()->>'incarnation') ~ '^[0-9a-f]{64}$') IS NOT TRUE
  THEN
    RAISE EXCEPTION 'Specialist reader could not obtain a valid primary identity';
  END IF;
END
$$;
RESET ROLE;
SQL
echo "Supabase PostgreSQL 17 migration parity passed (fresh, replay, specialist ACL and identity)"

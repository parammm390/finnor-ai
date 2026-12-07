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
END
$$;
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

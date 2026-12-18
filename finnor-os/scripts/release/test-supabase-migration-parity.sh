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
# Exercise a populated upgrade as the managed login. A fresh database has
# no owners, so the 0228 backfill would never fire the source write guard.
node --import=tsx --input-type=module <<'JS'
import assert from "node:assert/strict"
import { migrate } from "./packages/db/migrate.ts"
import { MIGRATIONS } from "./packages/db/migrations-bundle.ts"
const end = MIGRATIONS.findIndex(({ name }) => name.endsWith("_0227_combined_work_wakes.sql"))
assert(end >= 0)
assert.equal((await migrate(process.env.DATABASE_URL, MIGRATIONS.slice(0, end + 1))).length, end + 1)
JS

admin -d finnor_parity <<'SQL'
WITH tenant AS (INSERT INTO finnor_os.tenants(name) VALUES ('Upgrade fixture') RETURNING id)
INSERT INTO finnor_os.employee_roles(tenant_id,key,name,legacy_role)
SELECT id,role_name,role_name,role_name FROM tenant CROSS JOIN unnest(ARRAY['owner','technician']) role_name;

INSERT INTO finnor_os.role_authority_grants(tenant_id,role_id,capability,resource_type,effect)
SELECT tenant_id,id,'ic:record_vote','pe_ic_case','deny' FROM finnor_os.employee_roles WHERE legacy_role='owner'
ON CONFLICT(role_id,capability,resource_type) DO UPDATE SET effect='deny';
SQL

npm run db:migrate
test "$(npm run --silent db:migrate)" = "Already up to date"

admin -d finnor_parity <<'SQL'
DO $$
BEGIN
  IF NOT pg_has_role('postgres','finnor_specialist_candidate','MEMBER')
    OR pg_has_role('postgres','finnor_specialist_candidate','USAGE')
    OR pg_has_role('postgres','finnor_specialist_candidate','SET')
    OR (SELECT array_agg(r.legacy_role || '/' || g.capability || '/' || g.effect ORDER BY g.capability)
        FROM finnor_os.role_authority_grants g JOIN finnor_os.employee_roles r ON r.id=g.role_id
        WHERE g.resource_type='pe_ic_case' AND g.capability IN ('ic:record_recusal','ic:record_vote'))
        IS DISTINCT FROM ARRAY['owner/ic:record_recusal/allow','owner/ic:record_vote/deny']
  THEN
    RAISE EXCEPTION 'Managed upgrade lost an explicit deny or assigned unexpected IC permissions';
  END IF;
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
-- Even a privileged definer must reject an actual candidate session. Also
-- exercise an extra indirect path on the otherwise ADMIN-only migration login.
BEGIN;
CREATE ROLE parity_candidate NOINHERIT LOGIN;
GRANT finnor_specialist_candidate TO parity_candidate;
CREATE FUNCTION public.parity_grant_probe() RETURNS void LANGUAGE plpgsql SECURITY DEFINER
SET search_path=pg_catalog AS $$
BEGIN
  INSERT INTO finnor_os.role_authority_grants(tenant_id,role_id,capability,resource_type,effect)
  SELECT tenant_id,id,'ic:record_recusal','pe_ic_case','allow' FROM finnor_os.employee_roles WHERE legacy_role='owner'
  ON CONFLICT DO NOTHING;
  RAISE EXCEPTION 'Candidate source write was accepted';
EXCEPTION WHEN raise_exception THEN
  IF SQLERRM <> 'SPECIALIST_SOURCE_ROW_LOCK_ONLY_NO_MUTATION' THEN RAISE; END IF;
END $$;
SET SESSION AUTHORIZATION parity_candidate;
SELECT public.parity_grant_probe();
RESET SESSION AUTHORIZATION;
GRANT parity_candidate TO postgres WITH INHERIT FALSE, SET FALSE;
SET SESSION AUTHORIZATION postgres;
SELECT public.parity_grant_probe();
RESET SESSION AUTHORIZATION;
ROLLBACK;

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
echo "Supabase PostgreSQL 17 migration parity passed (fresh, populated upgrade, replay, specialist ACL and identity)"

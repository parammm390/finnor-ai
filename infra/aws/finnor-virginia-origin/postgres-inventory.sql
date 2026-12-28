-- Source or restored cluster. Metadata only. No customer records or SQL text.
-- Use a trusted, read-only connection. Never infer an empty table from an estimate.
BEGIN TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY;
SET LOCAL statement_timeout='15s';
SET LOCAL lock_timeout='2s';
SET LOCAL search_path=pg_catalog;
WITH objects AS (
 SELECT n.nspname AS namespace, c.relkind, c.relrowsecurity, c.relforcerowsecurity,
        CASE WHEN c.relkind IN ('r','m') THEN pg_total_relation_size(c.oid) ELSE 0 END AS bytes,
        CASE WHEN c.relkind IN ('r','p') THEN has_table_privilege(c.oid,'SELECT') END AS readable
 FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
 WHERE n.nspname NOT LIKE 'pg\_%' AND n.nspname <> 'information_schema'
), inventory AS (
 SELECT namespace, count(*) FILTER (WHERE relkind IN ('r','p')) AS tables,
        count(*) FILTER (WHERE readable IS FALSE) AS inaccessible,
        count(*) FILTER (WHERE relkind='f') AS foreign_tables,
        count(*) FILTER (WHERE relkind='S') AS sequences,
        count(*) FILTER (WHERE relkind IN ('v','m')) AS views,
        count(*) FILTER (WHERE relrowsecurity) AS rls,
        count(*) FILTER (WHERE relforcerowsecurity) AS forced_rls, sum(bytes) AS bytes
 FROM objects GROUP BY namespace
)
SELECT json_build_object(
 'databaseBytes', pg_database_size(current_database()),
 'version', current_setting('server_version_num'),
 'schemas', (SELECT json_agg(inventory ORDER BY namespace) FROM inventory),
 'extensions', (SELECT json_object_agg(extname,extversion ORDER BY extname) FROM pg_extension),
 'largeObjects', (SELECT count(*) FROM pg_largeobject_metadata),
 'roles', (SELECT json_agg(rolname ORDER BY rolname) FROM pg_roles WHERE rolname IN ('finnor_app','finnor_worker')),
 'authUsersTable', to_regclass('auth.users') IS NOT NULL,
 'storageObjectsTable', to_regclass('storage.objects') IS NOT NULL,
 'publicLeadsTable', to_regclass('public.leads') IS NOT NULL,
 'migrationLedger', to_regclass('finnor_os._migrations') IS NOT NULL,
 'cutoverAuthorized', false
) AS inventory;
ROLLBACK;

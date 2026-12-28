-- Run twice, ten minutes apart. Only compare deltas if stats_reset is unchanged.
-- Calls and rows are indicators, not network byte counts. No SQL text is returned.
BEGIN READ ONLY;
SET LOCAL statement_timeout = '5s';
SET LOCAL search_path = pg_catalog, extensions, public;
SELECT now() AS observed_at, stats_reset, xact_commit, xact_rollback,
       tup_returned, tup_fetched, temp_bytes, numbackends
FROM pg_stat_database WHERE datname = current_database();
-- Requires pg_stat_statements already enabled. Never enable or reset it here.
SELECT now() AS observed_at, i.stats_reset, s.queryid::text AS statement_id,
       CASE
         WHEN s.query ILIKE '%compute_tenant_claim_state%' THEN 'queue'
         WHEN s.query ILIKE '%compute_plane_cutover%' THEN 'cutover'
         WHEN s.query ILIKE '%heartbeat%' THEN 'heartbeat'
         WHEN s.query ILIKE '%pg_catalog%' THEN 'catalog'
         ELSE 'other'
       END AS family,
       sum(s.calls) AS calls, sum(s.rows) AS rows_processed,
       round(sum(s.total_exec_time)::numeric, 1) AS execution_ms
FROM pg_stat_statements s CROSS JOIN pg_stat_statements_info i
WHERE s.dbid = (SELECT oid FROM pg_database WHERE datname = current_database())
  AND s.queryid IS NOT NULL AND s.query NOT ILIKE '%pg_stat_statements%'
GROUP BY i.stats_reset, s.queryid, family
ORDER BY calls DESC, statement_id
LIMIT 30;
COMMIT;

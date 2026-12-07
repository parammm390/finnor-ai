REVOKE INSERT, UPDATE, DELETE, TRUNCATE ON finnor_os._migrations FROM finnor_app;
GRANT SELECT ON finnor_os._migrations TO finnor_app;

DO $$
BEGIN
  IF EXISTS (
    SELECT FROM unnest(ARRAY['finnor_app', 'finnor_worker']) AS runtime(role_name)
    WHERE NOT has_table_privilege(runtime.role_name, 'finnor_os._migrations', 'SELECT')
       OR has_table_privilege(runtime.role_name, 'finnor_os._migrations', 'INSERT,UPDATE,DELETE,TRUNCATE')
       OR has_any_column_privilege(runtime.role_name, 'finnor_os._migrations', 'INSERT,UPDATE')
  ) THEN
    RAISE EXCEPTION 'Migration ledger must be read-only for runtime roles';
  END IF;
END
$$;

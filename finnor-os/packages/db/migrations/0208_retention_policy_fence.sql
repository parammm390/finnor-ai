-- Serialize retention policy writes and the tenant purge from its first
-- policy read through commit. Inserts must participate as well as updates.
CREATE FUNCTION finnor_os.lock_tenant_retention_policy(p_tenant_id uuid)
RETURNS void
LANGUAGE sql VOLATILE STRICT
SET search_path=pg_catalog
AS $$
  SELECT pg_advisory_xact_lock(hashtextextended('finnor-retention-policy:' || p_tenant_id::text, 0));
$$;
REVOKE ALL ON FUNCTION finnor_os.lock_tenant_retention_policy(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION finnor_os.lock_tenant_retention_policy(uuid) TO finnor_app, finnor_worker;

CREATE FUNCTION finnor_os.lock_retention_policy_write()
RETURNS trigger
LANGUAGE plpgsql
SET search_path=pg_catalog
AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    PERFORM finnor_os.lock_tenant_retention_policy(OLD.tenant_id);
    RETURN OLD;
  END IF;

  IF TG_OP = 'UPDATE' AND OLD.tenant_id <> NEW.tenant_id THEN
    PERFORM finnor_os.lock_tenant_retention_policy(least(OLD.tenant_id, NEW.tenant_id));
    PERFORM finnor_os.lock_tenant_retention_policy(greatest(OLD.tenant_id, NEW.tenant_id));
  ELSE
    PERFORM finnor_os.lock_tenant_retention_policy(NEW.tenant_id);
  END IF;
  RETURN NEW;
END;
$$;
REVOKE ALL ON FUNCTION finnor_os.lock_retention_policy_write() FROM PUBLIC;

CREATE TRIGGER retention_policy_write_fence
  BEFORE INSERT OR UPDATE OR DELETE ON finnor_os.tenant_data_retention_policies
  FOR EACH ROW EXECUTE FUNCTION finnor_os.lock_retention_policy_write();
CREATE TRIGGER retention_policy_write_fence
  BEFORE INSERT OR UPDATE OR DELETE ON finnor_os.tenant_retention_policies
  FOR EACH ROW EXECUTE FUNCTION finnor_os.lock_retention_policy_write();
CREATE TRIGGER retention_policy_write_fence
  BEFORE INSERT OR UPDATE OR DELETE ON finnor_os.data_retention_holds
  FOR EACH ROW EXECUTE FUNCTION finnor_os.lock_retention_policy_write();

-- PostgreSQL 16+ gives a non-superuser role creator an ADMIN-only membership.
-- That edge alone cannot inherit or SET the candidate role. Keep session_user
-- checks across SECURITY DEFINER calls, including for indirect candidate logins.
DO $roles$
BEGIN
  IF NOT (SELECT rolsuper FROM pg_roles WHERE rolname = current_user) THEN
    EXECUTE format('GRANT finnor_specialist_owner TO %I WITH INHERIT TRUE, SET TRUE', current_user);
  END IF;
END $roles$;

SET LOCAL ROLE finnor_specialist_owner;
CREATE OR REPLACE FUNCTION finnor_specialist.deny_candidate_source_write() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,finnor_specialist,pg_temp AS $guard$
DECLARE
  candidate CONSTANT oid := 'finnor_specialist_candidate'::regrole;
  login_role CONSTANT oid := (SELECT oid FROM pg_roles WHERE rolname = session_user);
BEGIN
  IF NOT (SELECT rolsuper FROM pg_roles WHERE oid = login_role)
    AND pg_has_role(login_role, candidate, 'MEMBER') THEN
    IF NOT EXISTS (
      SELECT FROM pg_auth_members creator
      JOIN pg_roles login ON login.oid = creator.member
      JOIN pg_class ledger ON ledger.relowner = login.oid
      WHERE ledger.oid = to_regclass('finnor_os._migrations')
        AND TG_TABLE_SCHEMA = 'finnor_os'
        AND ((TG_TABLE_NAME = 'role_authority_grants' AND TG_OP = 'INSERT')
          OR (TG_TABLE_NAME = 'authority_states' AND pg_trigger_depth() > 1 AND TG_OP IN ('INSERT','UPDATE')))
        AND login.oid = login_role AND login.rolcreaterole AND login.rolbypassrls
        AND creator.roleid = candidate AND creator.grantor = 10 -- bootstrap superuser
        AND creator.admin_option AND NOT creator.inherit_option AND NOT creator.set_option
        AND NOT EXISTS (
          SELECT FROM pg_auth_members other
          WHERE other.member = login_role AND other.oid <> creator.oid
            AND pg_has_role(other.roleid, candidate, 'MEMBER')
        )
    ) THEN
      RAISE EXCEPTION 'SPECIALIST_SOURCE_ROW_LOCK_ONLY_NO_MUTATION';
    END IF;
    -- The grant insert also advances the tenant's authority revision.
    IF TG_TABLE_NAME = 'role_authority_grants' THEN
      IF (NEW.resource_type = 'pe_ic_case' AND NEW.capability IN ('ic:record_vote','ic:record_recusal')
          AND NEW.effect = 'allow' AND NEW.max_risk = 'high' AND NOT NEW.approval_required) IS NOT TRUE THEN
        RAISE EXCEPTION 'SPECIALIST_SOURCE_ROW_LOCK_ONLY_NO_MUTATION';
      END IF;
    END IF;
  END IF;
  IF TG_OP = 'DELETE' THEN RETURN OLD; END IF;
  RETURN NEW;
END $guard$;
RESET ROLE;

DO $roles$
BEGIN
  IF NOT (SELECT rolsuper FROM pg_roles WHERE rolname = current_user) THEN
    EXECUTE format('GRANT finnor_specialist_owner TO %I WITH INHERIT FALSE, SET FALSE', current_user);
  END IF;
END $roles$;

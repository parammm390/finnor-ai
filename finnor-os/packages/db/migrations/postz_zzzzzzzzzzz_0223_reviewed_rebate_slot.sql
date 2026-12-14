-- The old P3 writer and direct RLS-permitted inserts must serialize with
-- decisions made from the latest review. An advisory key owns no data/rights.
-- Different tenants or versions do not share an intentional lock domain.
CREATE FUNCTION finnor_os.artifact_review_cut_key(tenant uuid, version uuid)
RETURNS bigint LANGUAGE sql IMMUTABLE STRICT PARALLEL SAFE SET search_path=pg_catalog
AS $$ SELECT hashtextextended('p3-review-version:' || tenant::text || ':' || version::text, 0) $$;

CREATE FUNCTION finnor_os.fence_artifact_review_insert() RETURNS trigger
LANGUAGE plpgsql SECURITY INVOKER SET search_path=pg_catalog AS $$
BEGIN
  PERFORM pg_advisory_xact_lock(finnor_os.artifact_review_cut_key(NEW.tenant_id,NEW.version_id));
  RETURN NEW;
END $$;
CREATE TRIGGER aa_version_review_insert_fence BEFORE INSERT ON finnor_os.artifact_reviews
FOR EACH ROW EXECUTE FUNCTION finnor_os.fence_artifact_review_insert();
REVOKE ALL ON FUNCTION finnor_os.fence_artifact_review_insert() FROM PUBLIC;

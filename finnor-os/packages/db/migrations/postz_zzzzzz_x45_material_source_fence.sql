-- Provider coverage is a material authorization predicate. Inserting the first
-- observation that links a source to a disabled scope can revoke existing
-- evidence access without writing any S1 source or version row.
-- Use the V3 gate before the existing Z1 provider-scope locks. P4 already
-- advances rights:tenant on scope edits, but that is an AFTER trigger.
DO $material_source_fence$
DECLARE tab text;
BEGIN
  FOREACH tab IN ARRAY ARRAY['integration_source_scopes','external_ref_observations'] LOOP
    EXECUTE format('CREATE TRIGGER aa_v3_material_statement_fence BEFORE INSERT OR UPDATE OR DELETE ON finnor_os.%I
      FOR EACH STATEMENT EXECUTE FUNCTION finnor_os.pe_v3_material_write_fence()',tab);
    EXECUTE format('CREATE TRIGGER aa_v3_material_write_fence BEFORE INSERT OR UPDATE OR DELETE ON finnor_os.%I
      FOR EACH ROW EXECUTE FUNCTION finnor_os.pe_v3_material_write_fence()',tab);
  END LOOP;
END;
$material_source_fence$;

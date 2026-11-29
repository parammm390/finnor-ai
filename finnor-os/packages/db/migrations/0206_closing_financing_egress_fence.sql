GRANT SELECT (tenant_id,principal_id,programme_id,revision,current_publication_id,status,deadline_at,waiting_until,cost_unknown)
 ON finnor_os.v4_programmes TO finnor_closing_broker;
GRANT SELECT (tenant_id,principal_id,programme_id,publication_id,revision,evidence_version_id)
 ON finnor_os.v4_publications TO finnor_closing_broker;
GRANT SELECT (tenant_id,principal_id,obligation_id,consumption_id,effect_id,domain_action_id,input_digest,body)
 ON finnor_os.s6_obligation_origins TO finnor_closing_broker;

CREATE TRIGGER aa_v3_financing_programme_statement_fence
 BEFORE UPDATE OF revision,current_publication_id,status,cost_unknown ON finnor_os.v4_programmes
 FOR EACH STATEMENT EXECUTE FUNCTION finnor_os.pe_v3_material_write_fence();
CREATE TRIGGER aa_v3_financing_programme_row_fence
 BEFORE UPDATE OF revision,current_publication_id,status,cost_unknown ON finnor_os.v4_programmes
 FOR EACH ROW EXECUTE FUNCTION finnor_os.pe_v3_material_write_fence();

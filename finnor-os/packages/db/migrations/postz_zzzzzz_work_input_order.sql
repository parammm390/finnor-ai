-- Each intake cites a persisted input. Its row owns the canonical instruction UUID.
CREATE VIEW finnor_os.work_input_receipts AS
SELECT e.tenant_id, e.work_id, e.seq, i.id AS work_input_id, i.instruction_id
FROM finnor_os.work_events e
JOIN finnor_os.work_inputs i ON i.tenant_id = e.tenant_id AND i.work_id = e.work_id
  AND i.id::text = e.payload->>'workInputId'
WHERE e.event_type IN ('input_received', 'recovery_input_received');

REVOKE ALL ON finnor_os.work_input_receipts FROM PUBLIC, finnor_app, finnor_worker;

-- A view can read the receipt ledger as its owner, while an invoker function
-- inside it applies the caller's existing Work input privileges and policies.
CREATE FUNCTION finnor_os.work_input_visible(p_tenant_id uuid, p_work_id uuid, p_work_input_id uuid)
RETURNS boolean
LANGUAGE sql STABLE STRICT SECURITY INVOKER
SET search_path = pg_catalog, finnor_os
AS $visible_input$
  SELECT EXISTS (
    SELECT 1 FROM finnor_os.work_inputs input
    WHERE input.tenant_id = p_tenant_id AND input.work_id = p_work_id AND input.id = p_work_input_id
  )
$visible_input$;

CREATE VIEW finnor_os.work_input_intakes WITH (security_barrier = true) AS
SELECT r.tenant_id, r.work_id, r.seq, r.work_input_id, r.instruction_id
FROM finnor_os.work_input_receipts r
WHERE finnor_os.work_input_visible(r.tenant_id, r.work_id, r.work_input_id);

-- Determine the current input before checking visibility, so a caller with
-- access to an older input never mistakes that input for the current one.
CREATE VIEW finnor_os.current_work_inputs WITH (security_barrier = true) AS
SELECT w.tenant_id, w.id AS work_id, selected.work_input_id
FROM finnor_os.works w
CROSS JOIN LATERAL (
  SELECT COALESCE(
    (SELECT r.work_input_id FROM finnor_os.work_input_receipts r
     WHERE r.tenant_id = w.tenant_id AND r.work_id = w.id
     ORDER BY r.seq DESC LIMIT 1),
    (SELECT input.id FROM finnor_os.work_inputs input
     WHERE input.tenant_id = w.tenant_id AND input.work_id = w.id
     ORDER BY input.created_at DESC, input.id DESC LIMIT 1)
  ) AS work_input_id
) selected
WHERE finnor_os.work_input_visible(w.tenant_id, w.id, selected.work_input_id);

CREATE FUNCTION finnor_os.current_work_input_id(p_tenant_id uuid, p_work_id uuid)
RETURNS uuid
LANGUAGE sql STABLE SECURITY INVOKER
SET search_path = pg_catalog, finnor_os
AS $current_input$
  SELECT input.work_input_id FROM finnor_os.current_work_inputs input
  WHERE input.tenant_id = p_tenant_id AND input.work_id = p_work_id
$current_input$;

REVOKE ALL ON finnor_os.work_input_intakes, finnor_os.current_work_inputs FROM PUBLIC, finnor_app, finnor_worker;
REVOKE ALL ON FUNCTION finnor_os.work_input_visible(uuid,uuid,uuid),
  finnor_os.current_work_input_id(uuid,uuid) FROM PUBLIC;
GRANT SELECT ON finnor_os.work_input_intakes TO finnor_app;
GRANT SELECT ON finnor_os.current_work_inputs TO finnor_app, finnor_closing_checker, finnor_closing_broker,
  finnor_v1_checker, finnor_specialist_candidate, finnor_specialist_owner;
GRANT EXECUTE ON FUNCTION finnor_os.work_input_visible(uuid,uuid,uuid),
  finnor_os.current_work_input_id(uuid,uuid) TO finnor_app, finnor_closing_checker, finnor_closing_broker,
  finnor_v1_checker, finnor_specialist_candidate, finnor_specialist_owner;

-- Advance each installed reader in place and preserve its other predicates,
-- calling convention and privileges. Each historical expression occurs once.
DO $migration$
DECLARE
  patch record;
  definition text;
BEGIN
  FOR patch IN SELECT * FROM (VALUES
    ('finnor_os.pe_closing_cut(uuid,uuid)',
      $old$w.tenant_id=t AND w.work_id=q.work_id ORDER BY w.created_at DESC,w.id DESC LIMIT 1$old$,
      $new$w.id=finnor_os.current_work_input_id(t,q.work_id)$new$),
    ('finnor_os.primary_evidence_scope_allowed(text,text)',
      $old$(SELECT w.id FROM finnor_os.work_inputs w
    WHERE w.tenant_id=p.tenant_id AND w.work_id=p.work_id ORDER BY w.created_at DESC,w.id DESC LIMIT 1)$old$,
      $new$finnor_os.current_work_input_id(p.tenant_id,p.work_id)$new$),
    ('finnor_os.x1_assert_effect_current(uuid,text)',
      $old$(SELECT id FROM finnor_os.work_inputs
    WHERE tenant_id=t AND work_id=a.work_id ORDER BY created_at DESC,id DESC LIMIT 1)$old$,
      $new$finnor_os.current_work_input_id(t,a.work_id)$new$),
    ('finnor_os.z0_s5_application_frame(jsonb,uuid,boolean)',
      $old$(SELECT i.id FROM finnor_os.work_inputs i WHERE i.tenant_id=t AND i.work_id=compiler.work_id
     ORDER BY i.created_at DESC,i.id DESC LIMIT 1)$old$,
      $new$finnor_os.current_work_input_id(t,compiler.work_id)$new$),
    ('finnor_os.z1_s5_reserve(jsonb,jsonb,jsonb,text,text,text)',
      $old$WHERE i.tenant_id=t AND i.work_id=v_work
  ORDER BY created_at DESC,id DESC LIMIT 1$old$,
      $new$WHERE i.id=finnor_os.current_work_input_id(t,v_work)$new$)
  ) AS patches(signature, previous, replacement)
  LOOP
    definition := pg_catalog.pg_get_functiondef(patch.signature::regprocedure);
    IF array_length(string_to_array(definition, patch.previous), 1) IS DISTINCT FROM 2 THEN
      RAISE EXCEPTION 'Unexpected installed Work input selector in %', patch.signature;
    END IF;
    EXECUTE replace(definition, patch.previous, patch.replacement);
  END LOOP;
END
$migration$;

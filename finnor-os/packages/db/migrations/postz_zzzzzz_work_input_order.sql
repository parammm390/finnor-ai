-- Each intake cites a persisted input. Its row owns the canonical instruction UUID.
CREATE VIEW finnor_os.work_input_intakes WITH (security_invoker = true) AS
SELECT e.tenant_id, e.work_id, e.seq, i.id AS work_input_id, i.instruction_id
FROM finnor_os.work_events e
JOIN finnor_os.work_inputs i ON i.tenant_id = e.tenant_id AND i.work_id = e.work_id
  AND i.id::text = e.payload->>'workInputId'
WHERE e.event_type IN ('input_received', 'recovery_input_received');

CREATE FUNCTION finnor_os.current_work_input_id(p_tenant_id uuid, p_work_id uuid)
RETURNS uuid
LANGUAGE sql STABLE SECURITY INVOKER
SET search_path = pg_catalog, finnor_os
AS $current_input$
  SELECT COALESCE(
    (SELECT receipt.work_input_id FROM finnor_os.work_input_intakes receipt
     WHERE receipt.tenant_id = p_tenant_id AND receipt.work_id = p_work_id
     ORDER BY receipt.seq DESC LIMIT 1),
    (SELECT input.id FROM finnor_os.work_inputs input
     WHERE input.tenant_id = p_tenant_id AND input.work_id = p_work_id
     ORDER BY input.created_at DESC, input.id DESC LIMIT 1)
  )
$current_input$;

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

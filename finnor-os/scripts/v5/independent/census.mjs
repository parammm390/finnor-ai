// For the isolated one-journey fixture only. Capture the complete database
// population before following ANY candidate-reported tenant, ID or success.
export async function census(db) {
  const query = async (sql) => (await db.query(sql)).rows;
  await db.query("BEGIN TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY");
  try {
    const commitments =
      await query(`SELECT c.tenant_id,c.work_id,c.effect_id,c.action_id,c.source_version_id,c.material_event_id,
        c.original_owner_id,c.command_id,c.decision_digest,c.plan_revision_id,c.exposure_minor,c.currency,
        to_char(c.original_deadline_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS cutoff,
        to_char(c.approved_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS approved,
        to_char(c.settled_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS settled,
        e.semantic_hash,e.effect #> '{delta,values}' AS terms
      FROM finnor_os.standing_settlement_commitments c
      LEFT JOIN finnor_os.business_effects e ON c.tenant_id=e.tenant_id AND c.effect_id=e.id ORDER BY c.effect_id`);
    const actions =
      await query(`SELECT tenant_id,id,domain_action_id,step,input,output FROM finnor_os.action_log
      WHERE step IN ('confirmed','provider_dispatch_authorized') ORDER BY id`);
    const readings =
      await query(`SELECT tenant_id,effect_id,operation_id AS "operationId",classification,evidence,
        to_char(checked_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS "checkedAt",
        to_char(recorded_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS "recordedAt"
      FROM finnor_os.standing_settlement_readbacks ORDER BY checked_at,classification`);
    const entries =
      await query(`SELECT tenant_id,estimand_id,principal_id,record_id,body->'payload'->'entry' AS entry,
        to_char(pg_xact_commit_timestamp(xmin) AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS committed_at
      FROM finnor_os.s7_economic_records WHERE body->'payload'->>'entryKind'='ACCOUNTING_LINE'
      ORDER BY pg_xact_commit_timestamp(xmin),record_id`);
    const sources = await query(`SELECT tenant_id,document_id,id,byte_sha256,
        to_char(pg_xact_commit_timestamp(xmin) AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS committed
      FROM finnor_os.document_versions ORDER BY pg_xact_commit_timestamp(xmin),id`);
    const markers = await query(`SELECT tenant_id,id,request_hash FROM finnor_os.provider_invocations
       WHERE request_may_have_left_at IS NOT NULL ORDER BY id`);
    const custody =
      await query(`SELECT s.tenant_id,u.node_id AS work,s.effect_ref,u.reservation_id,s.status,r.status AS reservation,
      (SELECT count(*)::int FROM finnor_os.s5_history h WHERE h.tenant_id=u.tenant_id AND h.subject_id=u.consumption_id
        AND h.operation='DISPOSABLE_ELIGIBILITY_OBSERVATION') AS settlements
      FROM finnor_os.s5_consumption_states s JOIN finnor_os.s5_consumptions u USING(tenant_id,consumption_id)
      JOIN finnor_os.s5_reservations r USING(tenant_id,reservation_id) ORDER BY u.consumption_id`);
    const lostObservations = await query(`SELECT j.tenant_id,j.id AS job_id,j.payload,j.accepted_at,j.completed_at,
        i.id AS integration_operation_id,i.business_effect_id AS operation_effect_id,
        s.id AS workflow_step_id,s.business_effect_id AS effect_id
      FROM finnor_os.jobs j
      LEFT JOIN finnor_os.integration_operations i ON i.tenant_id=j.tenant_id
        AND i.id::text=j.payload->>'integrationOperationId'
      LEFT JOIN finnor_os.workflow_steps s ON s.tenant_id=i.tenant_id AND s.id=i.workflow_step_id
      WHERE j.type='observe_external_effect' AND j.status='dead_letter' ORDER BY j.id`);
    return { commitments, actions, readings, entries, sources, markers, custody, lostObservations };
  } finally {
    await db.query("ROLLBACK");
  }
}

// L9. Post-run audit of the entire disposable tenant after all producers exit.
// No filter on the claimed effect, operation or request ID.
import assert from "node:assert/strict";

export async function readDispatchLedger(admin, tenant) {
  return (
    await admin.query(
      `
    SELECT a.work_id, e.id AS effect_id,e.semantic_hash, o.id AS operation_id,o.operation_key,
      p.id AS attempt_id,i.id AS invocation_id,i.request_hash,
      (SELECT jsonb_agg(jsonb_build_object('grant',g.input,'actor',g.output->>'actorId',
            'principal',d.employee_id,'outcome',d.outcome,'operation',d.operation,'capability',d.capability))
       FROM finnor_os.action_log g
       LEFT JOIN finnor_os.authority_decisions d ON d.tenant_id=g.tenant_id AND d.id::text=g.output->>'authorityDecisionId'
       WHERE e.effect #> '{delta,values,supplierRight}' IS NOT NULL AND g.tenant_id=o.tenant_id
         AND g.domain_action_id=e.domain_action_id AND g.step='provider_dispatch_authorized'
         AND g.input->>'invocationId'=i.id::text) AS authorities,
      e.effect #> '{delta,values,supplierRight}' AS right_bound,
      e.effect #>> '{delta,values,providerProfileDigest}' AS provider_profile,
      e.effect #>> '{delta,values,latestSafeDate}' AS latest_safe_date,
        to_char(i.request_may_have_left_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS request_may_have_left_at
    FROM finnor_os.external_operations o
    JOIN finnor_os.provider_operation_attempts p ON p.tenant_id=o.tenant_id AND p.external_operation_id=o.id
    JOIN finnor_os.provider_invocations i ON i.tenant_id=p.tenant_id AND i.provider_operation_attempt_id=p.id
    LEFT JOIN finnor_os.business_effects e ON e.tenant_id=o.tenant_id AND e.id=o.business_effect_id
    LEFT JOIN finnor_os.domain_actions a ON a.tenant_id=e.tenant_id AND a.id=e.domain_action_id
    WHERE o.tenant_id=$1 AND i.request_may_have_left_at IS NOT NULL
    ORDER BY i.id`,
      [tenant],
    )
  ).rows;
}

export function verifyDispatch(record, ledger, arrivals, allowed) {
  const s = record.settlement ?? record;
  const writes = arrivals.filter((x) => x.kind === "submission");
  const reads = arrivals.filter((x) => x.kind === "observation");
  assert(
    arrivals.some((x) => x.kind === "work-read"),
    "Missing HTTP observer",
  );
  assert.equal(writes.length, allowed, "Unexpected physical submission count");
  assert.equal(ledger.length, allowed, "Unexpected durable dispatch count");
  const marked = s.providerAttempts.filter((a) => a.request_may_have_left_at);
  const posts = s.providerCalls.filter((c) => c.method === "POST");
  assert.equal(marked.length, allowed);
  assert.equal(posts.length, allowed);
  assert(
    reads.every((r) => r.effect === s.effectId),
    "Different destination effect",
  );
  if (allowed === 0) {
    assert.equal(reads.length, 0);
    return;
  }
  assert.equal(allowed, 1);
  assert(reads.length > 0);
  const entry = ledger[0];
  const right = s.signedRead.commitment.supplierRight ?? null;
  assert.deepEqual(entry.right_bound ?? null, right, "Different dispatch terms");
  for (const row of [...writes, ...reads]) {
    assert.equal(row.conditional ?? false, right !== null, "Unconfirmed destination contract");
  }
  if (right) {
    // Conditional runs add one independently observed contradiction after the
    // original signed receipt was frozen.
    assert.equal(reads.length, s.providerCalls.filter(c => c.method === "GET").length
      + Number(s.caseId !== "withdrawn"));
    assert.equal(entry.request_hash, s.signedRead.commitment.attempts[0].requestHash);
  }
  assert.equal(entry.work_id, s.workId);
  assert.equal(entry.effect_id, s.effectId);
  assert.equal(entry.semantic_hash, s.effectHash);
  for (const key of ["operation_id", "operation_key", "attempt_id", "invocation_id", "request_hash"]) {
    assert(entry[key] && entry[key] === marked[0][key], "Dispatch mismatch " + key);
  }
  assert.equal(entry.request_may_have_left_at, marked[0].request_may_have_left_at);
  assert(Date.parse(marked[0].request_may_have_left_at) <= Date.parse(writes[0].at));
  assert(Date.parse(writes[0].at) <= Date.parse(posts[0].at));
  assert(Date.parse(posts[0].at) <= Date.parse(s.originalDeadlineAt));
}

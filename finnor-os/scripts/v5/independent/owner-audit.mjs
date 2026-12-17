// Only trusted verifier code. No DB driver, candidate imports, write port or callbacks.
import assert from "node:assert/strict";
import { verifyConditional, verifyProtected } from "./proofs.mjs";

const one = (rows, explanation) => {
  assert.equal(rows.length, 1, explanation);
  return rows[0];
};
function micros(iso) {
  assert.match(iso, /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}(?:\d{3})?Z$/);
  const ms = Date.parse(iso);
  assert.equal(new Date(ms).toISOString(), iso.slice(0, 23) + "Z");
  return BigInt(ms) * 1000n + BigInt(iso.slice(23, -1) || 0);
}

export function verifyMount(d, ui, remote) {
  const s = d.settlement;
  const visible = ui.actionable;
  assert(visible && Number.isSafeInteger(visible.callsObserved) && visible.callsObserved > 0 && visible.callsObserved <= ui.calls.length,
    "Missing actionable receipt");
  const identity = { tenantId:s.tenantId, employeeId:s.currentOwnerId, authorityRevision:s.signedRead.authorityRevision };
  assert(Number.isSafeInteger(identity.authorityRevision) && identity.authorityRevision > 0);
  assert.deepEqual(visible, {at:visible.at, ...identity, workId:s.workId, effectId:s.effectId, receiptDigest:d.receipt.receiptDigest,
    sourceVersionId:s.sourceVersionId, sourceSha256:d.source.sha256, callsObserved:visible.callsObserved});
  const observed = ui.calls.slice(0, visible.callsObserved);
  const me = observed.filter(c => c.path === "/api/centropy/me");
  assert(me.length > 0, "No identity read preceded the displayed receipt");
  for (const call of me) {
    assert.equal(call.status, 200);
    assert.equal(call.corrupted, false);
    assert.deepEqual(call.identity, identity);
  }
  const desk = observed.filter(c => c.path === "/api/centropy/works/" + s.workId + "?view=desk");
  assert(desk.length && desk.every(c => c.status === 200 && !c.corrupted));
  assert(!observed.some(c => c.path.startsWith("/api/centropy/documents/")));
  assert(micros(d.clocks.finalSignedWorkAt) <= micros(visible.at) && micros(visible.at) <= micros(s.originalDeadlineAt),
    "Actionable receipt outside the original window");
  if (ui.financeHistory) assert(micros(visible.at) <= micros(ui.financeHistory.observedAt));
  const url = "/api/centropy/documents/" + d.source.documentId + "?versionId=" + s.sourceVersionId;
  const doc = ui.calls.filter((c) => c.path.startsWith("/api/centropy/documents/"));
  const work = ui.calls.filter((c) => c.path.startsWith("/api/centropy/works/"));
  if (s.signedRead.commitment.supplierRight) {
    const receipt = s.signedRead.commitment.verifiedReceipt;
    const history = "/api/centropy/works/" + s.workId + "?view=supplier-economic-history&effectId=" +
      s.effectId + "&receiptDigest=" + encodeURIComponent(receipt.receiptDigest);
    const index = work.findIndex(c => c.path === history);
    assert(index > 0 && work[index].status === 200 && !work[index].corrupted);
    work.splice(index, 1);
  }
  assert(work.length && work.every((c) => c.path === "/api/centropy/works/" + s.workId + "?view=desk"));
  assert.equal(work[0].status, 200);
  assert.equal(ui.downloads, 1);
  const confirmation = url + "&view=version-access";
  const requests = [
    [url, 200, false],
    [confirmation, 200, false],
    [confirmation, 200, false],
    [url, 200, true],
    [url, 200, false],
  ];
  const transitions = [
    ["saved", true, 1, 1, 3],
    ["corrupt-blocked", true, 1, 1, 4],
    ["signed-out", false, 0, 0, 5],
  ];
  if (remote) {
    const r = ui.remoteRevocation;
    assert.equal(r.employeeId, s.currentOwnerId);
    assert.equal(r.sessionStillPresent, true);
    for (const n of [r.status, r.artifactRefusalStatus]) assert([401, 403, 404].includes(n));
    assert.equal(work.at(-1).status, r.status);
    requests.push([url, 200, false], [confirmation, r.artifactRefusalStatus, false]);
    transitions.push(
      ["pending", true, 1, 0, 6],
      ["document-denied", true, 0, 0, 7],
      ["work-denied", true, 0, 0, 7],
    );
    assert(micros(ui.transitions[3].at) <= micros(r.committedAt));
    assert(micros(r.committedAt) <= micros(r.artifactRefusalAt));
    assert(micros(r.artifactRefusalAt) <= micros(ui.transitions[4].at));
    assert(micros(ui.transitions[5].at) <= micros(r.observedAt));
  } else assert(!ui.remoteRevocation);
  assert.deepEqual(
    doc.map((c) => [c.path, c.status, c.corrupted]),
    requests,
  );
  assert.deepEqual(
    ui.transitions.map((r) => [r.event, r.session, r.visible, r.controls, r.docCalls]),
    transitions,
  );
  let previous = micros(visible.at);
  for (const event of ui.transitions) {
    assert(micros(event.at) >= previous);
    previous = micros(event.at);
    assert.equal(event.downloads, 1);
  }
  assert.equal(ui.transitions[0].digest, d.source.sha256);
  return { transfers: 3, confirmations: 2, downloads: 1, signedOut: true, remote };
}

export function verifyOwners(mode, d, world, owners, dispatch, protectedReads, correction) {
  const s = d.settlement,
    c = s.signedRead.commitment;
  const observed = (step) =>
    one(
      world.observations.filter((o) => o.step === step),
      step,
    );
  const count = mode.endsWith("-100") ? 100 : 1;
  const conditional = !!c.supplierRight;
  if (["conditional", "withdrawn"].includes(mode)) assert(conditional);
  const write = !["revoked-at-write", "new-workbook"].includes(mode);
  const settled = ![
    "revoked-at-write",
    "new-workbook",
    "withdrawn",
    "held-contradiction",
    "unknown-destination",
  ].includes(mode);
  if (mode === "conditional") assert(d.competingWork, "missing competing Work");
  const competing = /^(adverse|successor|post-acceptance-kill)(-100)?$/.test(mode) || !!d.competingWork;
  const reversed = settled && (mode === "adverse" || conditional);
  for (const k of ["commitments", "actions", "readings", "entries", "sources", "markers", "custody"])
    assert(
      owners[k].every((r) => r.tenant_id === s.tenantId),
      "Foreign row in disposable census: " + k,
    );
  // Independent roster of reviewed Works. No selector on the reported winning Work.
  assert.equal(owners.commitments.length, 1 + Number(competing));
  const primary = one(
    owners.commitments.filter((r) => r.approved !== null),
    "Unique original approval",
  );
  assert.deepEqual(primary, {
    tenant_id: s.tenantId,
    work_id: s.workId,
    effect_id: s.effectId,
    action_id: s.actionId,
    source_version_id: s.sourceVersionId,
    material_event_id: s.materialEventId,
    original_owner_id: s.originalOwnerId,
    command_id: c.commandId,
    decision_digest: c.decisionDigest,
    plan_revision_id: c.planRevisionId,
    exposure_minor: "3200",
    currency: "USD",
    cutoff: c.originalDeadlineAt,
    approved: c.approvedAt,
    settled: c.settledAt,
    semantic_hash: s.effectHash,
    terms: s.signedRead.effect.effect.delta.values,
  });
  assert.equal(micros(primary.cutoff) - micros(s.enteredAt), 28000000n);
  assert(micros(primary.approved) < micros(primary.cutoff));
  assert.equal(primary.settled !== null, settled);
  const source = d.source ?? d.reviewed,
    prior = d.prior ?? d.historical;
  const versions = (id) => owners.sources.filter((r) => r.document_id === id);
  const latest = versions(source.documentId);
  assert.equal(prior.documentId, source.documentId);
  assert.deepEqual(
    latest.slice(0, 2).map((r) => [r.id, r.byte_sha256]),
    [prior, source].map((r) => [r.versionId, r.sha256]),
  );
  assert(
    micros(latest[0].committed) < micros(latest[1].committed) &&
      micros(latest[1].committed) <= micros(primary.approved),
  );
  const amended = mode.startsWith("post-acceptance-kill") || mode === "new-workbook";
  assert.equal(latest.length, amended ? 3 : 2);
  if (amended) assert(micros(latest[2].committed) > micros(primary.approved));
  const burst = d.review.burst;
  assert.notEqual(burst.documentId, source.documentId);
  assert.equal(burst.versions.length, count);
  assert.deepEqual(
    versions(burst.documentId).map((r) => r.id),
    burst.versions,
  );
  if (competing) {
    const other = one(owners.commitments.filter((r) => r.approved === null));
    const side = d.competingWork;
    assert.deepEqual(
      [other.work_id, other.effect_id, other.semantic_hash, other.action_id, other.source_version_id],
      [side.workId, side.effectId, side.effectHash, side.actionId, side.versionId],
    );
    assert(!other.settled && !other.command_id && other.work_id !== s.workId);
    const selected = mode.startsWith("post-acceptance-kill")
      ? observed("competing-review-commits").value.selected
      : [side.amendedVersionId];
    assert.equal(selected.length, mode.startsWith("post-acceptance-kill") ? count : 1);
    assert.deepEqual(
      versions(side.documentId).map((r) => r.id),
      [side.originalVersionId, side.versionId, ...selected],
    );
    assert.equal(selected.at(-1), side.amendedVersionId);
  }
  assert.equal(
    owners.sources.length,
    latest.length + count + (competing ? versions(d.competingWork.documentId).length : 0),
  );
  const approval = one(owners.actions.filter((r) => r.step === "confirmed"));
  assert.equal(approval.domain_action_id, s.actionId);
  assert.equal(approval.input.by, s.originalOwnerId);
  assert.equal(approval.input.typedConfirmation, true);
  assert.equal(approval.output.businessEffectId, s.effectId);
  assert.equal(approval.output.authorizedEffectHash, s.effectHash);
  assert.equal(approval.output.intendedEffectHash, s.effectHash);
  assert.equal(owners.actions.length, 1 + Number(write));
  assert.deepEqual(
    owners.markers,
    dispatch.ledger.map((r) => ({
      tenant_id: s.tenantId,
      id: r.invocation_id,
      request_hash: r.request_hash,
    })),
  );
  const arrivals = dispatch.arrivals.filter((r) => r.kind !== "work-read");
  const endpoint = conditional ? "conditional-operations" : "operations";
  assert.equal(arrivals.length, Number(write) + owners.readings.length);
  assert.deepEqual(
    arrivals.slice(Number(write)),
    owners.readings.map(() => ({ kind: "observation", effect: s.effectId, endpoint, ...(conditional ? {conditional:true} : {}) })),
  );
  if (write) {
    assert.equal(arrivals[0].endpoint, "/" + endpoint);
    if (mode.startsWith("post-acceptance-kill")) {
      const amendment = one(s.faults.filter((x) => x.fault === "workbook_advanced_after_acceptance"));
      assert.equal(amendment.detail.newVersionId, latest[2].id);
      assert(micros(latest[2].committed) > micros(arrivals[0].at));
    }
    const act = one(owners.actions.filter((r) => r.step === "provider_dispatch_authorized"));
    const request = one(dispatch.ledger);
    assert.equal(act.domain_action_id, s.actionId);
    const { workflowStepClaimId, ...input } = act.input;
    assert(workflowStepClaimId && act.output.authorityDecisionId);
    assert.deepEqual(input, {
      workId: s.workId,
      attemptId: request.attempt_id,
      commandId: c.commandId,
      operationId: request.operation_id,
      requestHash: request.request_hash,
      invocationId: request.invocation_id,
      integrationId: c.preparedAction.integrationId,
      reservationRef: d.capacity.reservationRef,
      businessEffectId: s.effectId,
      authorizedEffectHash: s.effectHash,
      ...(conditional ? { acceptBefore: one(request.authorities).grant.acceptBefore } : {}),
    });
    const duty = one(owners.custody);
    assert.deepEqual(
      [duty.work, duty.effect_ref.id, duty.effect_ref.contentDigest, duty.reservation_id],
      [s.workId, s.effectId, s.effectHash, d.capacity.reservationRef.id],
    );
    if (settled)
      assert.deepEqual(
        [duty.status, duty.reservation, duty.settlements],
        ["RECONCILED", "SETTLED_RETAINED", 1],
      );
    else
      assert.deepEqual(
        [duty.status, duty.reservation, duty.settlements],
        ["UNKNOWN_OUTCOME", "UNKNOWN_OUTCOME", 0],
      );
  } else assert.equal(owners.custody.length, 0);
  const readings = owners.readings.map(({ tenant_id, effect_id, ...row }) => {
    assert.equal(effect_id, s.effectId);
    assert.equal(row.operationId, dispatch.ledger[0].operation_id);
    assert(micros(row.checkedAt) <= micros(row.recordedAt));
    return row;
  });
  if (mode === "ordinary" || (conditional && settled)) {
    const later = readings.pop(),
      conflict = observed("joined-finance-later-conflict").value;
    assert.equal(later.classification, "divergent");
    assert.equal(later.evidence.observed.postedCreditMinor, "3100");
    assert.equal(micros(later.checkedAt), micros(conflict.conflictCheckedAt));
    if (conditional) {
      const row = one(owners.corrections);
      assert.equal(row.effect, s.effectId);
      assert.deepEqual(JSON.parse(row.receipt), conflict.correction);
      assert.deepEqual(later.evidence.observed, conflict.correction);
    }
  }
  assert.deepEqual(readings, c.readbacks, "Complete observation sequence");
  assert.equal(readings.length, s.providerCalls.filter((r) => r.method === "GET").length);
  if (conditional) {
    const right = primary.terms.supplierRight;
    const staged = world.observations.some(r => r.step === "conditional-issuer-before-staging");
    const issuer = staged || ["conditional", "withdrawn"].includes(mode)
      ? observed("conditional-issuer-before-staging") : null;
    if (issuer) {
      assert.deepEqual(right, issuer.value.right);
      assert(micros(issuer.observedAt) <= micros(primary.approved));
    }
    const decision = one(owners.decisions);
    assert.equal(decision.effect, s.effectId);
    assert.equal(decision.revision, right.revision);
    assert.deepEqual(owners.withdrawals, mode === "withdrawn" ? [{ revision: right.revision }] : []);
    if (!settled) assert.deepEqual(owners.corrections, []);
    const fact = JSON.parse(decision.receipt);
    const read = readings.find((r) => r.evidence.observed?.supplierProof);
    assert.deepEqual(read.evidence.observed, fact);
    if (mode === "conditional") {
      const restart = observed("conditional-destination-restarted");
      assert.equal(restart.value.effectId, s.effectId);
      assert.equal(restart.value.revision, right.revision);
      assert(micros(fact.supplierProof.decidedAt) <= micros(restart.observedAt));
      assert(micros(restart.observedAt) <= micros(read.checkedAt));
    }
    const subject = verifyConditional(s, s.providerCalls[0].body, fact, read.checkedAt);
    if (issuer) assert.deepEqual(subject, issuer.value.subject);
  }
  assert.equal(
    owners.entries.length,
    Number(settled) + Number(reversed),
    "All journals including reversals",
  );
  const finance = observed("joined-finance-prospective");
  assert(micros(finance.observedAt) <= micros(primary.approved));
  const key = protectedReads.financeOwner.key;
  if (finance.value.ledgerKey !== undefined) assert.equal(finance.value.ledgerKey, key);
  assert(micros(protectedReads.financeOwner.at) <= micros(finance.observedAt));
  const signed = verifyProtected(protectedReads, d, owners.entries, key);
  if (settled) {
    const [original] = owners.entries;
    const claims = protectedReads.reads.map((r) => r.reference.content.claim);
    for (const claim of claims.slice(2)) assert.deepEqual(claim.mandateRef, finance.value.mandate);
    const auth = claims[2].authorization;
    assert.equal(auth.authorizerId, s.originalOwnerId);
    assert.equal(auth.interventionId, d.posting.projection.interventionId);
    assert.equal(micros(auth.authorizedAt), micros(primary.approved));
    assert.equal(micros(auth.validUntil), micros(primary.cutoff));
    if (auth.revokedAt) assert(micros(auth.revokedAt) >= micros(dispatch.ledger[0].request_may_have_left_at));
    assert.equal(claims[3].outcome.status, "VERIFIED_READBACK");
    assert.deepEqual(claims[3].destinationRef, claims[4].destination);
    assert.equal(claims[4].receiptDigest, d.receipt.receiptDigest);
    assert.equal(claims[4].effectId, s.effectId);
    assert.equal(claims[4].workId, s.workId);
    owners.entries.forEach(({ entry }, i) => {
      const { controllerSignoffRef, sourceRef, ...line } = entry;
      assert.deepEqual(line, claims[5 + i].line);
      assert.equal(controllerSignoffRef, null);
      assert.equal(sourceRef.id, protectedReads.reads[5 + i].reference.id);
    });
    assert.equal(original.record_id, d.posting.postingRef.id);
    assert.equal(original.committed_at, d.clocks.postingCommittedAt);
    assert(micros(original.committed_at) <= micros(primary.cutoff));
    assert.equal(approval.id, d.posting.approvalWitnessId);
    assert.equal(original.entry.lineId, "ap-line-" + s.workId);
    assert.deepEqual(original.entry.amount, { lower: "32.00", upper: "32.00" });
    assert.equal(original.entry.currency, "USD");
    assert.deepEqual(original.entry.sourceRef, d.posting.projection.financeSourceRef);
    for (const r of owners.entries) {
      assert.equal(r.estimand_id, finance.value.mandate.id);
      assert.equal(r.principal_id, d.financePrincipalId);
    }
    if (reversed)
      assert.deepEqual(
        owners.entries.map(({ record_id, committed_at, entry }) => ({ record_id, committed_at, entry })),
        correction.rows.map(({ record_id, committed_at, entry }) => ({ record_id, committed_at, entry })),
      );
  }
  assert.equal(c.outstandingMinor, settled ? "0" : "3200");
  return {
    compoundWindow:
      mode.startsWith("post-acceptance-kill") || (mode === "conditional" && competing)
        ? reviewWindow(d, owners, dispatch, count, primary, mode !== "conditional")
        : undefined,
    enteredAt: s.enteredAt,
    deadline: s.originalDeadlineAt,
    delivered: d.clocks?.finalSignedWorkAt ?? null,
    exposureAtCutoff: settled ? "0" : c.outstandingAtDeadlineMinor,
    observedState: c.disposition,
    grossMinor: d.receipt?.postedCreditMinor ?? null,
    correctionMinor: reversed ? "-3200" : null,
    controlCurrency: primary.currency,
    works: owners.commitments.length,
    versions: owners.sources.length,
    observations: owners.readings.length,
    approvals: 1,
    signatures: signed,
    lines: owners.entries.length,
    control: settled ? "GROSS_ONLY" : "HELD",
  };
}

// Account for the sequence, including evidence that is insufficient for V5 §6.
// The outer verifier has already matched the whole SQL census to signed Work,
// S6, destination and finance. Count actual commits in the two read cuts.
// The audit cannot confer business authority or combine different Works.
function reviewWindow(d, owners, dispatch, count, primary, killed) {
  const s = d.settlement,
    side = d.competingWork;
  const other = one(owners.commitments.filter((r) => r.work_id === side.workId));
  for (const key of ["contractId", "rebateScope", "currency"])
    assert.deepEqual(other.terms[key], primary.terms[key]);
  assert.equal(JSON.parse(side.refusal).error, "Eligibility source head changed after decision");
  const vote = one(d.review.priorReviews);
  assert.deepEqual(
    [vote.version_id, vote.tenant_id, vote.actor_id, vote.state],
    [d.prior.versionId, s.tenantId, s.originalOwnerId, "approved"],
  );
  const start = micros(d.review.first.manifest.checkedAt);
  const end = micros(d.review.after.manifest.checkedAt);
  for (const read of [d.review.first, d.review.after]) assert.equal(read.manifest.selection.workId, d.workId);
  assert(micros(s.enteredAt) <= start && start < end && end <= micros(primary.approved));
  const selected = owners.sources.filter((r) => r.document_id === side.documentId).slice(2);
  const unrelated = owners.sources.filter((r) => r.document_id === d.review.burst.documentId);
  for (const rows of [selected, unrelated]) {
    assert.equal(rows.length, count);
    assert.equal(new Set(rows.map((r) => r.id)).size, count);
    assert.equal(new Set(rows.map((r) => r.byte_sha256)).size, count);
    let at = start;
    for (const row of rows) {
      const next = micros(row.committed);
      assert(next > at && next < end, "edit not strictly between signed reads");
      at = next;
    }
  }
  const stream = [...selected, ...unrelated].sort((a, b) =>
    Number(micros(a.committed) - micros(b.committed)),
  );
  const switches = stream
    .slice(1)
    .filter(
      (r, i) => r.document_id !== stream[i].document_id && micros(r.committed) > micros(stream[i].committed),
    ).length;
  const within = (rows) =>
    rows.filter((r) => micros(r.committed) >= start && micros(r.committed) <= end).length;
  const actual = one(dispatch.arrivals.filter((e) => e.kind === "submission"));
  const fault = (name) =>
    one(
      s.faults.filter((r) => r.fault === name),
      name,
    );
  const replacement = fault("queue_consumer_replaced");
  const revoked = fault("post_acceptance_role_assignment_withdrawn");
  assert.deepEqual(
    [
      replacement.detail.workId,
      replacement.detail.effectId,
      revoked.detail.employee_id,
      revoked.detail.active,
    ],
    [d.workId, s.effectId, s.originalOwnerId, false],
  );
  assert(micros(actual.at) <= micros(replacement.at) && micros(replacement.at) <= micros(revoked.at));
  assert(micros(revoked.at) <= micros(primary.settled));
  const observed = owners.readings.map((e) => e.classification);
  assert.deepEqual(observed, killed ? ["divergent", "unknown", "present"] : ["unknown", "present", "divergent"]);
  if (killed) {
    const event = fault("worker_killed");
    assert(micros(actual.at) <= micros(event.at) && micros(event.at) <= micros(replacement.at));
    assert.equal(event.detail.process.signal, "SIGKILL");
    const old = event.detail.killed;
    assert.equal(old.observed_at, null);
    assert.equal(old.owner_id, s.originalOwnerId);
    assert.equal(micros(old.deadline_at), micros(primary.cutoff));
    assert(
      micros(old.claimed_at) <= micros(old.effect_commit_at) &&
        micros(old.effect_commit_at) <= micros(actual.at),
    );
    const transfer = fault("original_approver_demoted_after_provider_acceptance");
    const retained = fault("same_custody_retained_after_redelivery");
    assert(micros(revoked.at) <= micros(transfer.at) && micros(transfer.at) < micros(primary.settled));
    assert(micros(primary.settled) <= micros(retained.at));
    assert.deepEqual(
      [
        transfer.detail.current.id,
        transfer.detail.current.status,
        transfer.detail.refusedRead,
        transfer.detail.refusedConfirmation,
        retained.detail.oldReadAfter,
        retained.detail.authorizedReader,
      ],
      [s.originalOwnerId, "suspended", 403, 403, 403, s.currentOwnerId],
    );
    const pending = transfer.detail.custodyAtDispatch,
      final = retained.detail.committed;
    for (const key of ["consumption_id", "reservation_id", "effect_ref", "principal_id", "envelopes"])
      assert.deepEqual(pending[key], final[key]);
    assert.deepEqual(
      [
        pending.reservation_id,
        pending.effect_ref.id,
        pending.principal_id,
        pending.settlements,
        final.settlements,
      ],
      [d.capacity.reservationRef.id, s.effectId, s.originalOwnerId, 0, 1],
    );
    assert.deepEqual(
      pending.envelopes.map((e) => e.unit),
      ["test-award-slot"],
    );
  } else {
    const delivery = fault("observation_delivery_lost");
    const lost = one(delivery.detail);
    const link = fault("observation_job_workflow_step");
    assert.equal(lost.payload.tenantId, s.tenantId);
    assert.equal(replacement.detail.stepId, s.stepId);
    const edge = {
      job_id: lost.id,
      integration_operation_id: lost.payload.integrationOperationId,
      workflow_step_id: s.stepId,
      effect_id: s.effectId,
    };
    for (const id of Object.values(edge))
      assert.match(id, /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/);
    assert.deepEqual(link.detail, edge);
    assert.deepEqual(one(owners.lostObservations), {
      ...edge,
      tenant_id: s.tenantId,
      operation_effect_id: s.effectId,
      payload: lost.payload,
      accepted_at: lost.accepted_at,
      completed_at: lost.completed_at,
    });
    assert(micros(lost.accepted_at) <= micros(lost.completed_at));
    assert(
      micros(actual.at) <= micros(lost.completed_at) &&
        micros(lost.completed_at) <= micros(delivery.at) &&
        micros(delivery.at) <= micros(link.at) &&
        micros(link.at) <= micros(replacement.at),
    );
  }
  return {
    selected: selected.length,
    unrelated: unrelated.length,
    selectedBetweenReads: within(selected),
    unrelatedBetweenReads: within(unrelated),
    switches,
    observed,
    instrument: primary.terms.supplierRight?.schema ?? "vendor-service-rebate",
    secondCapacityReference: !!other.terms.testCapacity,
    jobToWorkflowStep: killed ? undefined : "VERIFIED",
    evidenceLimit: killed ? "SINGLE_FIXTURE_SLOT" : "CONDITIONAL_REBATE_ONLY",
  };
}

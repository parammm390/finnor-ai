import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Pool } from "pg";
import { expect, it, vi } from "vitest";
import { createNativeOwnerDatabase } from "../../scripts/s7/native-owner-database.mjs";
import { evaluateCausalTransfer, NegativeKnowledgeArchive, type TargetBusinessProfile,
  type TransferableMethod } from "../../packages/capability-evolution/src/causal-transfer";
import { IMMUTABLE_PROHIBITED_EFFECTS, VersionedSkillRuntime } from "../../packages/capability-evolution/src/skill-runtime";
import { mandateHeadTx } from "../../packages/db/mandate-revisions";
import { economicHash } from "../../packages/epistemic-runtime/src/economic-attribution";
import { BiTemporalEpistemicStore } from "../../packages/memory/src/bitemporal-epistemic-store";
import { ExecutionBroker, executionStoreDDL, PostgresEffectReader, PostgresExecutionStore, PostgresFencedWriter,
  type ExecutionBoundary, type ExecutionAuth, type ExecutionEnvelope, type ExecutionRequest } from "../../packages/orchestration/src/execution";
import { envelopeFor } from "../../packages/orchestration/src/execution/outbox";
import { computeAnytimeEValueConfidenceSequence, financeCustodyCloseDigest, financeCustodySubjectDigest,
  replayEconomicCustody, type EconomicCustodyCommand, type EconomicCustodyScope } from "../../packages/orchestration/src/mandate-finance";
import { addMonths, fixed, parseCommandersIntent } from "../../packages/orchestration/src/mandate-intake";
import { checkPolicySelection, revisePolicy } from "../../packages/orchestration/src/mission-policy";
import { startWorkObjective } from "../../packages/orchestration/src/objective-loop";
import { computeEvpi, createSealedIncumbentCommitment, rankByDeadlineSensitivity,
  verifySealedIncumbentCommitment } from "../../packages/orchestration/src/strategic-intelligence";
import { readOperations } from "../../packages/orchestration/src/strategy-operations";
import { analyzeProductionPortfolio } from "../../packages/orchestration/src/strategy-production";
import { readEnterpriseEconomicRecord } from "../../packages/private-equity/src/enterprise-economic-attribution";
import { registerEnterpriseFieldTestMandate } from "../../packages/private-equity/src/enterprise-field-test-ledger";
import type { FieldTestMandate } from "../../packages/shared-types/src/field-test-attribution";
import { MandateV1, type AcceptedMandate } from "../../packages/shared-types/src/mandate-v1";
import type { TenantContext } from "../../packages/shared-types/src";

const wording = "Generate INR 1 crore in additional net profit over the next twelve months. Keep prices fixed.";
const tenantId = "10000000-0000-4000-8000-000000000001";
const ownerId = "10000000-0000-4000-8000-000000000002";
const companyId = "10000000-0000-4000-8000-000000000003";
const workerId = "10000000-0000-4000-8000-000000000004";
const instructionId = "10000000-0000-4000-8000-000000000005";
const otherTenant = "10000000-0000-4000-8000-000000000006";
const version = "10000000-0000-4000-8000-000000000007";
const targetAnalyst = "10000000-0000-4000-8000-000000000008";
const ctx: TenantContext = { tenantId, userId: ownerId, employeeId: ownerId, role: "owner" };
const worker: ExecutionAuth = { auth: { tenantId, userId: workerId } };
const dayMs = 86_400_000;
const scorecard = { bounds: { lower: -10, upper: 10 }, nullMean: 0 };
const offset = (at: string, days: number) => new Date(Date.parse(at) + days * dayMs).toISOString();
const ref = (owner: string, id: string) => ({ owner, id, version: "v1", contentDigest: economicHash({ owner, id }) });

type Command<K extends EconomicCustodyCommand["kind"]> = Extract<EconomicCustodyCommand, { kind: K }>;

function operatingPortfolio(mandate: AcceptedMandate, policy: ReturnType<typeof revisePolicy>, memoryPath: string) {
  const start = mandate.period!.startAt;
  const now = Date.parse(offset(start, 2));
  const at = (n: number) => start.replace(/\.\d{3}Z$/, "." + String(n).padStart(9, "0") + "Z");
  const sourceScope = { tenantId, rootEntityId: companyId, allowedEntityIds: [companyId] };
  const read = { tenantId, requesterScope: sourceScope };
  const book = new BiTemporalEpistemicStore(memoryPath);
  const observer = new BiTemporalEpistemicStore(memoryPath);
  try {
    const initial = book.recordClaim({ tenantId, id: "capacity", subjectId: companyId, predicate: "inventory.available",
      value: 15, validAt: at(5), learnedAt: at(10), epistemicKind: "fact", sourceRef: "warehouse/1",
      sourceOriginHash: "warehouse", permittedScope: sourceScope, dependsOnCredentialIds: ["warehouse-grant"] });
    const artifact = (id: string, claimId: string) => book.registerDependentArtifact({
      tenantId, id, entityId: companyId, kind: "open_offer", claimIds: [claimId],
      credentialIds: [], permittedScope: sourceScope,
    });
    const stale = artifact("stale-book", initial.id);
    expect(observer.asOf({ ...read, validAt: at(5), learnedAt: at(9) })).toEqual([]);
    const corrected = book.correctClaim({ tenantId, claimId: initial.id, newValue: 16, newSourceRef: "warehouse/2",
      newSourceOriginHash: "warehouse", reason: "Cycle count", validAt: at(15), learnedAt: at(20), correctedBy: ownerId });
    const change = observer.whatChangedAndDisproved({ ...read, sinceZookie: stale.zookie });
    expect(change).toMatchObject({ currentZookie: stale.zookie + 1,
      invalidatedArtifacts: [{ id: stale.id }] });
    expect(observer.queryArtifacts(read)).toEqual([]);
    expect(observer.asOf({ ...read, validAt: at(15), learnedAt: at(19) })).toEqual([initial]);
    expect(observer.asOf({ ...read, validAt: at(14), learnedAt: at(20) })).toMatchObject([{ value: 15, validUntil: at(15) }]);
    const [fact] = observer.asOf({ ...read, validAt: at(15), learnedAt: at(20) });
    expect(fact).toEqual(corrected);
    if (typeof fact?.value !== "number") throw Error("Corrected capacity missing");
    const active = artifact("current-book", fact.id);

    const offers = Array.from({ length: 17 }, (_, i) => ({
      lever: i === 16 ? "Pricing" : "Capacity", id: "offer-" + String(i).padStart(2, "0"),
      proceeds: i === 16 ? "1000" : String(i + 2),
    }));
    const reviewed = offers.map(offer => checkPolicySelection(offer, mandate.basis?.reservedDecisions, policy));
    expect(reviewed.at(-1)).toMatchObject({ permitted: false, activity: "pricing" });
    const allowed = reviewed.flatMap(review => review.permitted ? [review.selection.selection] : []);
    expect(allowed).toHaveLength(16);
    const snapshot = { companyId, currency: "INR", validUntil: offset(start, 30), batches: [], movements: [],
      stock: [{ sku: "slot", free: fact.value }],
      terms: [{ id: "unchanged-sale", status: "open", expires: offset(start, 29) }],
      orders: allowed.map(({ id, proceeds }) => ({ id, proceeds, sku: "slot", units: 1, cost: "1",
        outlay: "2", ship: offset(start, 5), settle: offset(start, 10), term: "unchanged-sale" })),
    };
    const sealScope = { tenantId, principalId: ownerId, mandateId: mandate.workId };
    const seal = createSealedIncumbentCommitment({ ...sealScope, sealedAt: start, nonce: "01".repeat(32),
      incumbentDecision: { selectedIds: [], net: 0n } });
    const receipt = { ...sealScope, commitmentDigest: seal.commitmentDigest, recordedAt: offset(start, 1) };
    const solve = (orders: typeof snapshot.orders) => {
      const operations = readOperations(mandate, [{ version, snapshot: { ...snapshot, orders } }], now);
      expect(operations).toBeDefined();
      return analyzeProductionPortfolio(operations!, mandate, now, fixed("32"));
    };
    const portfolio = solve(snapshot.orders);
    const selectedIds = portfolio.best.jobs.map(job => job.id);
    expect(portfolio).toMatchObject({ status: "OPTIMAL", complete: true, optimalityGap: 0n,
      upperBound: fixed("136"), best: { net: fixed("136"), outlay: fixed("32") } });
    expect(selectedIds).toEqual(allowed.map(offer => offer.id));
    expect(solve([...snapshot.orders].reverse()).best.jobs.map(job => job.id)).toEqual(selectedIds);
    const evaluation = { ...sealScope, receipt, evaluatedAt: offset(start, 2),
      discoveredDecision: { net: portfolio.best.net, selectedIds } };
    expect(verifySealedIncumbentCommitment(seal, evaluation)).toMatchObject({ verified: true, netUplift: fixed("136") });
    expect(verifySealedIncumbentCommitment(seal, { ...evaluation, evaluatedAt: receipt.recordedAt }))
      .toMatchObject({ verified: false, reason: "NOT_PRECOMMITTED" });
    expect(computeEvpi({
      states: [{ id: "normal", probabilityBps: 5000 }, { id: "disruption", probabilityBps: 5000 }],
      decisions: [{ id: "run", values: { normal: portfolio.best.net, disruption: -fixed("20") } },
        { id: "hold", values: { normal: 0n, disruption: 0n } }],
    })).toMatchObject({ evpi: fixed("10"), bestPriorDecisionId: "run" });
    const decisions = [
      { id: selectedIds[0]!, value: fixed("1"), capacity: 1n, deadlineMs: now + 1 },
      { id: selectedIds[15]!, value: fixed("16"), capacity: 1n, deadlineMs: now + dayMs },
    ];
    expect(rankByDeadlineSensitivity(decisions, 2n, now)[0])
      .toMatchObject({ id: selectedIds[0], valueLostIfDelayed: fixed("1"), portfolioValue: fixed("17") });

    const revokedAt = offset(start, 6).replace(".000Z", ".000000000Z");
    const zookie = book.revokeCredential({ tenantId, credentialId: "warehouse-grant", reason: "Owner revoked old source",
      revokedAt, revokedBy: ownerId });
    expect(zookie).toBe(active.zookie + 1);
    expect(observer.whatChangedAndDisproved({ ...read, sinceZookie: active.zookie })).toMatchObject({
      currentZookie: zookie, disproved: expect.arrayContaining([expect.objectContaining({ claimId: fact.id, zookie })]),
      invalidatedArtifacts: [{ id: active.id, invalidatedAt: revokedAt }],
    });
    expect(observer.asOf({ ...read, validAt: at(15), learnedAt: at(24) })).toEqual([corrected]);
    expect(observer.asOf({ ...read, validAt: at(15), learnedAt: revokedAt })).toEqual([]);
    expect(observer.queryArtifacts(read)).toEqual([]);
    return { orders: portfolio.best.jobs, projectedMinor: portfolio.best.net / fixed("0.01") };
  } finally {
    observer.close();
    book.close();
  }
}

async function dispatchPortfolio(
  brokerPool: Pool, destinationPool: Pool, readerPool: Pool, mandate: AcceptedMandate,
  planned: ReturnType<typeof operatingPortfolio>,
) {
  const store = new PostgresExecutionStore(brokerPool);
  const destination = new PostgresExecutionStore(destinationPool);
  const adapter = "fulfillment", identity = { actorId: "warehouse-writer", accountId: companyId };
  const target = "schedule:" + mandate.workId;
  const clock = () => Date.parse(offset(mandate.period!.startAt, 3));
  const deadline = clock() + dayMs;
  const grantKey = worker.auth.userId + "/" + target;
  const boundary: ExecutionBoundary = {
    async control(tx, { auth }) {
      const { rowCount } = await tx.client.query("SELECT 1 FROM finnor_os.users WHERE tenant_id=$1 AND id=$2 AND role='owner' AND status='active'",
        [tx.tenantId, auth.userId]);
      return rowCount === 1;
    },
    async policyVersion(tx, resource) {
      const input = await tx.get<{ id: string; wording: string }>("policy", resource);
      if (!input) return undefined;
      const policy = revisePolicy(undefined, input.id, input.wording, true);
      const result = checkPolicySelection({ lever: "Capacity" }, [], policy);
      return result.permitted ? `${result.selection.activity.policyInputId}:${result.selection.activity.policyEpoch}` : undefined;
    },
    async grant(tx, { auth }, resource, scope) {
      const grant = await tx.get<typeof scope>("authority", auth.userId + "/" + resource);
      return !!grant && scope.allowedOperations.every(op => grant.allowedOperations.includes(op))
        && scope.maxExposure <= grant.maxExposure && scope.expiresAt <= grant.expiresAt;
    },
    async effect(tx, { auth }, envelope) {
      const authorized = await tx.get<{ principal: string; poolId: string }>("business-effect", envelope.requestDigest);
      return authorized?.principal === auth.userId ? { poolId: authorized.poolId } : undefined;
    },
  };
  let send: Promise<void> | undefined;
  const writer = new PostgresFencedWriter(destination, adapter, identity, async (tx, { target, payload }) => {
    const { rows: [effect] } = await tx.client.query<{ revision: string; operation_id: string }>(
      `INSERT INTO fulfillment_schedule (tenant_id, target, operation_id, orders, revision)
       SELECT $1, $2, $3::jsonb->>'operationId', $3::jsonb->'orders', latest.revision + 1
       FROM (SELECT coalesce(max(revision),0) revision FROM fulfillment_schedule WHERE tenant_id=$1 AND target=$2) latest
       RETURNING revision, operation_id`, [tx.tenantId, target, JSON.stringify(payload)]);
    return { version: String(effect!.revision), proofId: effect!.operation_id, destinationProof: "fulfillment-schedule" };
  }, clock);
  const reader = new PostgresEffectReader(new PostgresExecutionStore(readerPool), adapter, identity.accountId, "warehouse-auditor");
  function assemble() {
    const broker = new ExecutionBroker(store, boundary, Buffer.alloc(32, 22), clock);
    broker.registerAdapter(adapter, reader, { send(envelope: ExecutionEnvelope) { return send = writer.send(envelope); } });
    return broker;
  }
  const broker = assemble();
  const grantScope = { allowedOperations: ["modify", "observe"] as const, maxExposure: 32, expiresAt: deadline + dayMs };
  await store.transact({ auth: ctx }, async tx => {
    await tx.put("policy", target, { id: mandate.workInputId, wording: mandate.wording });
    await tx.put("authority", grantKey, grantScope);
  });
  await broker.qualifyAdapter({ auth: ctx }, adapter, ["modify"]);
  await broker.setExposureLimit({ auth: ctx }, target, 32);
  const grant = await broker.issueGrant(worker, target, grantScope);
  await expect(broker.acquireLease(worker, grant, adapter, "pay", deadline)).rejects.toThrow("OPERATION_NOT_GRANTED");
  const restarted = assemble();
  async function apply(id: string, epoch: number, expectedVersion: string, orders: string[]) {
    const request: ExecutionRequest = { idempotencyKey: id, actorId: identity.actorId, version: expectedVersion,
      target, adapterId: adapter, operation: "modify", action: "reserve-fulfillment",
      deadline, exposure: orders.length, payload: { operationId: id, orders },
      saga: { maxLossLimit: 32, compensationPolicy: "manual", remedyDeadline: deadline, cancelAction: null, remedyAction: null },
      evidence: { expectedAccount: identity.accountId, expectedActor: identity.actorId, expectedRequestId: id,
        expectedVersion, expectedEpoch: epoch, expectedDestinationProof: "fulfillment-schedule" },
    };
    const envelope = envelopeFor(tenantId, workerId, request);
    await expect(broker.prepare(worker, grant, request)).rejects.toThrow("BUSINESS_EFFECT_NOT_AUTHORIZED");
    await store.transact({ auth: ctx }, tx => tx.put("business-effect", envelope.requestDigest, { principal: workerId, poolId: target }));
    expect(await broker.prepare(worker, grant, request)).toMatchObject({ status: "READY", effectCredit: 0 });
    send = undefined;
    expect(await restarted.dispatch(worker, id)).toEqual({ status: "AMBIGUOUS_HOLD", effectCredit: 0 });
    if (!send) throw Error("Destination writer was not invoked");
    await send;
    const result = await restarted.reconcile(worker, grant, id);
    expect(await broker.dispatch(worker, id)).toEqual({ status: result.status, effectCredit: result.effectCredit });
    return result;
  }
  const first = await broker.acquireLease(worker, grant, adapter, "modify", deadline);
  const orders = planned.orders.map(job => job.id);
  const confirmed = await apply(mandate.workId + "/schedule", first, "1", orders);
  expect(confirmed).toMatchObject({ status: "CONFIRMED", effectCredit: 1, proof: { epoch: first, version: "1" } });
  const next = await restarted.acquireLease(worker, grant, adapter, "modify", deadline);
  expect(next).toBe(first + 1);
  const mismatched = await apply(mandate.workId + "/follow-on", next, "3", orders.slice(0, 1));
  expect(mismatched).toMatchObject({ status: "UNCREDITED_MISMATCH", effectCredit: 0 });
  expect(mismatched.proof).toBeUndefined();
  expect(await reader.read(mismatched.envelope)).toMatchObject({ kind: "PRESENT", proof: { epoch: next, version: "2" } });
  const { rows } = await readerPool.query("SELECT operation_id, orders FROM fulfillment_schedule ORDER BY revision");
  expect(rows).toEqual([{ operation_id: confirmed.proof!.proofId, orders },
    { operation_id: mismatched.envelope.request.idempotencyKey, orders: orders.slice(0, 1) }]);
  return confirmed.proof!;
}

async function preregister(mandate: AcceptedMandate, dbNow: string) {
  const period = mandate.period!;
  const registration: FieldTestMandate = {
    schema: "finnor.field-test-mandate.v1", version: "s7-field-test-net-profit-v1", semanticOwner: "S7",
    key: mandate.workId, episodeId: mandate.workId, reportingEntityId: companyId,
    reportingEntityRef: ref("BUSINESS_OWNER", companyId), accountingBasis: "INCREMENTAL_NET_PROFIT",
    currency: mandate.intent.currency!, annualRevenueBaseline: "100000000",
    targetAdditionalNetProfit: mandate.intent.target!, horizonMonths: 12,
    periodStartAt: period.startAt, periodEndAt: period.endAt, registeredAt: dbNow,
    rightsGrantRef: ref("BUSINESS_OWNER", "measurement-rights"),
    comparatorProtocolRef: ref("S2", "randomized-fulfillment-control"),
    eligiblePopulationRef: ref("BUSINESS_OWNER", "eligible-capacity-orders"),
    independentFinanceReviewerRef: ref("EXTERNAL_FINANCE", "finance-reviewer"),
    independentCausalReviewerRef: ref("EXTERNAL_CAUSAL", "causal-reviewer"),
    counterfactualMethod: "DESIGN_BASED_CLUSTER_CONTROL",
    excludedGainCategories: ["UNRELATED_ACQUISITION_GAIN", "MARKET_GAIN"], correctionOf: null,
  };
  const input = { mandate: registration, rightsRef: registration.rightsGrantRef.id, mode: "PROSPECTIVE" as const };
  await expect(registerEnterpriseFieldTestMandate({ auth: ctx }, {
    ...input, mandate: { ...registration, key: "late-" + registration.key, periodStartAt: offset(dbNow, -1) },
  })).rejects.toMatchObject({ code: "ECONOMIC_PREREGISTRATION_DEADLINE_PASSED" });
  const record = await registerEnterpriseFieldTestMandate({ auth: ctx }, input);
  expect(record).toMatchObject({ kind: "PREREGISTRATION", executionAuthorityGranted: false,
    payload: { mode: "PROSPECTIVE", fieldGateStatus: "OPEN", mandate: registration } });
  expect(Date.parse(record.knowledgeAt)).toBeGreaterThanOrEqual(Date.parse(dbNow));
  expect(Date.parse(record.knowledgeAt)).toBeLessThan(Date.parse(period.startAt));
  expect(await registerEnterpriseFieldTestMandate({ auth: ctx }, input)).toMatchObject({ ref: record.ref, semanticReplay: true });
  expect(await readEnterpriseEconomicRecord({ auth: ctx }, { id: record.ref.id }))
    .toMatchObject({ ref: record.ref, payload: record.payload });
  return record;
}

function recognizeAndReverse(
  mandate: AcceptedMandate, confirmation: Awaited<ReturnType<typeof dispatchPortfolio>>,
  planned: ReturnType<typeof operatingPortfolio>, registration: Awaited<ReturnType<typeof preregister>>,
) {
  const period = mandate.period!;
  const preregistered = registration.payload.mandate as FieldTestMandate;
  const scope: EconomicCustodyScope = { reportingEntityId: preregistered.reportingEntityId,
    currency: preregistered.currency, actingAgentId: workerId,
    periodStartAt: period.startAt, periodEndAt: period.endAt, tailEndExclusiveAt: offset(period.endAt, 90) };
  const observations = planned.orders.map((_, i) => i % 2 === 0 ? 8 : 7);
  const sample = { observations, ...scorecard };
  const sequential = computeAnytimeEValueConfidenceSequence(sample);
  expect(sequential).toMatchObject({ peekingSafe: true,
    latest: { blockCount: 16, mean: 7.5, eValue: expect.any(Number) } });
  expect(sequential.latest!.eValue).toBeGreaterThan(1);
  for (let n = 1; n <= observations.length; n++) {
    expect(computeAnytimeEValueConfidenceSequence({ ...sample, observations: observations.slice(0, n) }).latest)
      .toEqual(sequential.peekingHistory[n - 1]);
  }

  const amount = BigInt(observations.reduce((a, b) => a + b, 0)) * 100n;
  expect(amount).toBeLessThan(planned.projectedMinor);
  const strategyId = "fulfillment-capacity";
  const eventId = confirmation.proofId;
  const earnedAt = offset(period.startAt, 10);
  const post: Command<"POST"> = { kind: "POST", eventId, at: earnedAt,
    endorsements: { destination: "destination-review", journal: "finance-review", comparator: "causal-review" },
    journal: { entryId: eventId, reportingEntityId: scope.reportingEntityId, currency: scope.currency,
      actingAgentId: workerId, postingType: "EARNINGS", strategyId, interventionId: confirmation.requestId,
      accrualAt: earnedAt, lines: [
        { account: "receivable", classification: "BALANCE_SHEET", side: "DEBIT", amountMinor: String(amount) },
        { account: "incremental-profit", classification: "EARNINGS", side: "CREDIT", amountMinor: String(amount) },
      ] } };
  const endorse = (subject: Parameters<typeof financeCustodySubjectDigest>[1],
    purpose: Command<"ENDORSE">["purpose"], id: string): Command<"ENDORSE"> => ({
    kind: "ENDORSE", eventId: id, at: subject.at, purpose, subjectId: subject.eventId,
    subjectDigest: financeCustodySubjectDigest(scope, subject),
    endorserPrincipalId: purpose.toLowerCase() + "-independent",
  });
  const posted = [endorse(post, "DESTINATION", post.endorsements.destination),
    endorse(post, "JOURNAL", post.endorsements.journal), endorse(post, "COMPARATOR", post.endorsements.comparator), post];
  const beforeClose = replayEconomicCustody(scope, posted);
  expect(beforeClose.recognizedProfit).toBe("12000");
  const close: Command<"CLOSE"> = { kind: "CLOSE", eventId: "close", at: period.endAt,
    earningsDigest: financeCustodyCloseDigest(beforeClose.claims), endorsementId: "close-review",
    reserveBasis: { developmentAgeDays: 90, reportedMinor: "1000",
      matureCohorts: [{ cohortId: "previous", reportedAtSameAgeMinor: "1000", ultimateMinor: "2000" }] } };
  const closedHistory = [...posted, endorse(close, "CLOSE", close.endorsementId), close];
  const closed = replayEconomicCustody(scope, closedHistory);
  expect(closed.close).toMatchObject({ recognizedProfitMinor: "12000", ibnr: { reserveMinor: "1000" } });
  const reversal: Command<"REVERSE"> = { kind: "REVERSE", eventId: "late-refund", at: offset(period.endAt, 8),
    closeId: close.eventId, originalJournalId: eventId, externalReversalId: "customer-refund", postingType: "REFUND",
    amountMinor: "3000", endorsementId: "refund-review" };
  expect(() => replayEconomicCustody(scope, [...closedHistory, { ...post, eventId: "backfill", at: reversal.at }]))
    .toThrow("FINANCE_PERIOD_FROZEN");
  const after = replayEconomicCustody(scope, [...closedHistory, endorse(reversal, "JOURNAL", reversal.endorsementId), reversal]);
  expect(after.recognizedProfit).toBe("9000");
  expect(after.close).toEqual(closed.close);
  expect(after.journals[0]).toEqual(closed.journals[0]);
  expect(after.journals[1]).toMatchObject({ entryId: reversal.eventId, postingType: "REFUND", originalJournalId: eventId,
    closeId: close.eventId, lines: [
      { classification: "EARNINGS", side: "DEBIT", amountMinor: "3000" },
      { classification: "BALANCE_SHEET", side: "CREDIT", amountMinor: "3000" },
    ] });
  expect(after.currentAllocationReweightSignals).toEqual([{ strategyId, interventionId: confirmation.requestId,
    reversalAmount: "3000", cumulativeReversalRate: { numerator: "3000", denominator: "12000" },
    recommendedWeightMultiplier: 0.75, reason: "LATE_REFUND", compensatingJournalId: reversal.eventId,
    emittedAt: reversal.at, executionAuthorityGranted: false }]);
  return after;
}

function testTransfer(mandate: AcceptedMandate, evidence: ReturnType<typeof recognizeAndReverse>) {
  const effectiveAt = evidence.close!.closedAt;
  const learnedAt = evidence.currentAllocationReweightSignals[0]!.emittedAt;
  const evaluatedAt = offset(learnedAt, 1);
  const now = Date.parse(evaluatedAt);
  const fact = <T>(value: T) => ({ value, effectiveAt, learnedAt, epistemicStatus: "KNOWN" as const });
  const method: TransferableMethod = {
    methodId: "fulfillment-capacity", hypothesisKey: "fulfillment_v1", version: "1.0.0",
    sourceTenantId: tenantId, sourceCompanyId: companyId,
    provenanceDigest: economicHash({ workId: mandate.workId, evidence }), mechanismDigest: economicHash("spare capacity permits fulfillment"),
    purpose: "fulfill_at_unchanged_prices",
    variables: [{ name: "unused_slots", quantity: "spare_capacity", unit: "slots", role: "treatment" },
      { name: "incremental_profit", quantity: "net_profit_delta", unit: "inr_minor", role: "outcome" }],
    requiredEdges: [{ fromQuantity: "spare_capacity", toQuantity: "net_profit_delta", sign: "positive" }],
    preconditions: [{ id: "capacity_is_reallocatable", description: "The existing terms allow spare capacity to be reassigned.",
      predicate: { kind: "boolean_equals", key: "may_reallocate", expected: true } }],
    conformalCalibration: { calibrationDigest: economicHash("synthetic-fulfillment-calibration"),
      alphaBps: 500, quantileThresholdBps: 2500, featureQuantities: ["spare_capacity"], centroidScaled: [16], scaleInvBps: [100] },
    expiresAt: offset(evaluatedAt, 30),
  };
  const target: TargetBusinessProfile = {
    tenantId: otherTenant, companyId: "another-fulfillment-company", purpose: method.purpose, rightsVerified: true,
    effectiveAt, observedVariables: method.variables.map((variable, i) => ({
      ...variable, name: i ? "profit_delta" : "unassigned_loads", epistemicStatus: "KNOWN",
    })),
    causalEdges: method.requiredEdges, selectionNodes: [], invariants: { may_reallocate: fact(true) },
    incentives: {}, featureVectorScaled: { spare_capacity: fact(16) },
  };
  const archive = new NegativeKnowledgeArchive();
  const accepted = evaluateCausalTransfer(method, target, archive, { now, evaluatedAt });
  expect(accepted).toMatchObject({ decision: "PERMITTED_FOR_SHADOW_TRIAL",
    verifiedPreconditions: ["capacity_is_reallocatable"], executionAuthorityGranted: false });
  const rejected = evaluateCausalTransfer(method, { ...target, companyId: "near-copy",
    observedVariables: method.variables.map(variable => ({ ...variable, epistemicStatus: "KNOWN" })),
    invariants: { may_reallocate: fact(false) },
  }, archive, { now, evaluatedAt });
  expect(rejected).toMatchObject({ decision: "REJECTED", executionAuthorityGranted: false,
    reasonCodes: ["CAUSAL_PRECONDITION_FAILED"], failedPreconditions: [{ id: "capacity_is_reallocatable" }] });

  const boundary = { evalSuiteDigest: economicHash("fulfillment-eval"), permissionBoundaryDigest: economicHash("read-only"),
    maxAllowedWallMs: 5000, maxAllowedWorkerCalls: 8, maxAllowedSpendMicros: "500000", allowedToolUniverse: ["read_ledger"] };
  const runtime = new VersionedSkillRuntime(boundary);
  const auth = { tenantId: otherTenant, principalId: targetAnalyst, authorityRevision: 1,
    permissions: ["skill:propose", "skill:execute", "ledger:read"] };
  const manifest = { schema: "finnor.skill.v1", id: method.methodId, version: method.version,
    purpose: "Assess spare-capacity opportunities without changing the sale terms.",
    evalSuiteDigest: boundary.evalSuiteDigest, permissionBoundaryDigest: boundary.permissionBoundaryDigest,
    allowedTools: ["read_ledger"], prohibitedEffects: [...IMMUTABLE_PROHIBITED_EFFECTS], requiredPermissions: ["skill:execute", "ledger:read"],
    budget: { maxWallMs: 1000, maxWorkerCalls: 2, maxSpendMicros: "10000" },
    causalPreconditionIds: accepted.verifiedPreconditions, parentSkillDigest: null, effectiveAt, expiresAt: method.expiresAt };
  const markdown = (body: typeof manifest) => `---\n${JSON.stringify(body)}\n---\nRead the current capacity ledger.\n`;
  expect(() => runtime.registerCandidate(auth, markdown({ ...manifest, permissionBoundaryDigest: economicHash("write") }), evaluatedAt))
    .toThrow("SKILL_CANDIDATE_EVAL_OR_PERMISSION_TAMPER");
  const skill = runtime.registerCandidate(auth, markdown(manifest), evaluatedAt);
  const shadow = { skillDigest: skill.parsed.contentDigest, mode: "SHADOW" as const, priority: "P2_LAB_RESEARCH" as const,
    input: accepted, toolCalls: [], now };
  expect(runtime.executeInSandbox(auth, shadow)).toMatchObject({ executionAuthorityGranted: false });
  expect(() => runtime.executeInSandbox({ ...auth, permissions: ["skill:execute"] }, shadow)).toThrow("SKILL_PERMISSION_DENIED");
  expect(() => runtime.executeInSandbox(auth, { ...shadow, mode: "PRODUCTION" })).toThrow("SKILL_NOT_PROMOTED");
}

it("replays one owner mandate through governed fulfillment, finance reversal, and bounded transfer", async () => {
  const envKeys = ["NODE_ENV", "AUTH_DEV_BYPASS", "SECRETS_PROVIDER", "FINNOR_TEST_MANAGED_EXTENSIONS",
    "LOG_LEVEL", "FINNOR_CAPABILITY_WORKER_DATABASE_URL", "DATABASE_URL", "FINNOR_CAPABILITY_NATIVE_WORKER_ROLE"];
  for (const key of envKeys) vi.stubEnv(key, key === "FINNOR_CAPABILITY_NATIVE_WORKER_ROLE" ? "0" : process.env[key]);
  const scratch = mkdtempSync(join(tmpdir(), "c28-unified-dst-"));
  let database: Awaited<ReturnType<typeof createNativeOwnerDatabase>> | undefined;
  const pools: Pool[] = [];
  try {
    database = await createNativeOwnerDatabase();
    const { admin, port } = database;
    await admin.query("INSERT INTO finnor_os.tenants (id, name) VALUES ($1, 'DST Source'), ($2, 'DST Target')",
      [tenantId, otherTenant]);
    await admin.query(`INSERT INTO finnor_os.users (id, tenant_id, email, role, status)
      VALUES ($1, $3, 'owner@dst.invalid', 'owner', 'active'), ($2, $3, 'worker@dst.invalid', 'participant', 'active')`,
    [ownerId, workerId, tenantId]);
    await admin.query(`INSERT INTO finnor_os.tenant_vertical_assignments (tenant_id, vertical_key, source_system, created_by)
      VALUES ($1, 'private_equity', 'test:c28-dst', $2)`, [tenantId, ownerId]);
    const parsed = parseCommandersIntent(wording);
    expect(parsed).toMatchObject({ normalizedAmount: "10000000", minorUnits: "1000000000", currency: "INR",
      horizon: { horizon: "rolling_months", months: 12 } });
    const work = await startWorkObjective(wording, ctx, { channel: "text", instructionId });
    const head = await database.db.withTenantTransaction(tenantId, { userId: ownerId, readOnly: true },
      (_db, client) => mandateHeadTx(client, tenantId, work.workId));
    expect(head?.current.mandate).toMatchObject({ wording, tenantId, acceptedBy: ownerId,
      intent: { target: "10000000", months: 12, currency: "INR", metric: "incremental_net_profit" } });
    if (!head) throw Error("Accepted Work missing");
    const dbNow = (await admin.query<{ now: Date }>("SELECT clock_timestamp() AS now")).rows[0]!.now.toISOString();
    const startAt = offset(new Date(dbNow.slice(0, 10) + "T00:00:00.000Z").toISOString(), 7);
    const mandate = MandateV1.parse({ ...head.current.mandate, root: { entityType: "external_organization", entityId: companyId },
      period: { startAt, endAt: addMonths(new Date(startAt), 12).toISOString() }, reportingCurrency: "INR",
      basis: { companyId, reportingEntityId: companyId, perimeter: "fulfillment", accountingBasis: "INCREMENTAL_NET_PROFIT",
        currency: "INR", reservedDecisions: [] } });
    const policy = revisePolicy(undefined, mandate.workInputId, wording, true);
    expect(head.current.policy).toEqual(policy);
    const registration = await preregister(mandate, dbNow);
    const planned = operatingPortfolio(mandate, policy, join(scratch, "operating.sqlite"));

    await admin.query("CREATE DATABASE fulfillment");
    const makePool = (name: string, options?: string) => {
      const pool = new Pool({ host: "127.0.0.1", port, database: name, user: "finnor", password: "finnor", options });
      pools.push(pool);
      return pool;
    };
    const brokerPool = makePool("finnor"), destinationPool = makePool("fulfillment");
    const readerPool = makePool("fulfillment", "-c default_transaction_read_only=on");
    await brokerPool.query(executionStoreDDL);
    await destinationPool.query("CREATE SCHEMA finnor_os");
    await destinationPool.query(executionStoreDDL);
    await destinationPool.query(`CREATE TABLE fulfillment_schedule (
      tenant_id text NOT NULL, target text NOT NULL, operation_id text NOT NULL, orders jsonb NOT NULL, revision integer NOT NULL,
      PRIMARY KEY (tenant_id, target, revision), UNIQUE (tenant_id, target, operation_id)
    )`);
    const proof = await dispatchPortfolio(brokerPool, destinationPool, readerPool, mandate, planned);
    const economics = recognizeAndReverse(mandate, proof, planned, registration);
    testTransfer(mandate, economics);
  } finally {
    try {
      await Promise.all(pools.map(pool => pool.end()));
      await database?.stop();
    } finally {
      vi.unstubAllEnvs();
      rmSync(scratch, { recursive: true, force: true });
    }
  }
}, 120_000);

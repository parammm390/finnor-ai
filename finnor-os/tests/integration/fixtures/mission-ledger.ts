import type pg from "pg";
import { randomUUID } from "node:crypto";
import { fixture, money } from "../../fixtures/field-attribution";
import { canonicalEconomic } from "../../../packages/epistemic-runtime/src/economic-attribution";
import { reconcileFieldTestAttribution } from "../../../packages/epistemic-runtime/src/field-test-attribution";
import { ownerTransportHash as hash } from "../../../packages/governed-execution/src/owner-transport";
import { persistEconomicRecord } from "../../../packages/private-equity/src/economic-store";
import type { PeMutationContext } from "../../../packages/private-equity/src/types";

/** Import a prior-year preregistration into the disposable database. All later
 * records use the native S7 writer. No real financial or protected evidence. */
export async function archivedLedger(admin: pg.Client, ctx: PeMutationContext, target?: string) {
  const tenantId = ctx.auth.tenantId, principalId = ctx.auth.userId;
  const input: ReturnType<typeof fixture> = JSON.parse(JSON.stringify(fixture()).replaceAll("2026-", "2023-").replaceAll("2027-", "2024-"));
  const m = input.mandate;
  if (target) m.key = randomUUID();
  m.targetAdditionalNetProfit = target ?? "45";
  m.priceLeakagePilot!.sourceIssuers[0]!.principalId = principalId;
  const validAt = m.registeredAt;
  const content = { tenantId, principalId, validAt, knowledgeAt: validAt, kind: "PREREGISTRATION", estimandId: null, revisionOf: null,
    payload: { mandate: m, mode: "PROSPECTIVE", fieldGateStatus: "OPEN", sourceCut: [] } };
  const detail = { schema: "finnor.s7.semantic-content.v2", canonicalPayload: canonicalEconomic(content) };
  const contentDigest = hash(detail);
  const ref = { owner: "S7", id: "economic-record:" + contentDigest, version: "s7-economic-record-v2", contentDigest };
  const origin = { schema: "finnor.s7.experience.v1", semanticOwner: "S7", type: content.kind, episodeId: ref.id,
    tenantId, principalId, rightsRef: "test-fixture", preparedParentRefs: [], causalParents: [], revisionRef: ref.id, contentDigest,
    validAt, knowledgeAt: validAt, dependencyRefs: [], freshnessRef: ref.id, uncertainty: "SYNTHETIC", horizon: "H1",
    provenanceRefs: [], modelComputeRef: null, detail, protectedReceipt: null, appendAuthorityGranted: false, executionAuthorityGranted: false };
  const event = { ...origin, eventId: "s7-event:" + hash(origin) };
  const body = { ...content, ref, event, protectedReceipt: null, executionAuthorityGranted: false };
  await admin.query(`INSERT INTO finnor_os.s7_economic_records
    (tenant_id,principal_id,record_id,kind,idempotency_key,request_digest,content_digest,valid_at,knowledge_at,body,event)
    VALUES($1,$2,$3,'PREREGISTRATION',$4,$5,$5,$6,$6,$7,$8)`,
  [tenantId, principalId, ref.id, randomUUID(), contentDigest, validAt, body, event]);
  Object.assign(input, { tenantId, principalId, mandateRef: ref, asOf: m.periodEndAt, elapsedMonths: 12 });
  input.evidence.forEach(e => {
    e.tenantId = tenantId;
    if (e.ref.id === "mandate") e.ref = ref;
  });
  const period = { startAt: m.periodStartAt, endAt: m.periodEndAt };
  const basis = {
    reportingEntityRef: m.reportingEntityRef, eligiblePopulationRef: m.eligiblePopulationRef,
    reportingEntityId: m.reportingEntityId, accountingBasis: m.accountingBasis, perimeter: "Consolidated test entity",
    fiscalYears: [{ startAt: "2022-01-02T00:00:00.000Z", endAt: period.startAt }, period], currency: m.currency, ledger: ref,
    baseline: { annualRevenue: m.annualRevenueBaseline, comparatorProtocolRef: m.comparatorProtocolRef,
      matchedMetric: "incremental_net_profit", withoutProgramme: "20", period },
    liquidityFloor: "100", availableCash: "115", commitments: [{ amount: "10", dueAt: period.endAt, obligation: "Approved purchase" }],
    incrementalCosts: "Include all implementation, operating effort and lost business costs",
    approvalLimit: "5", fundingCap: "5", reservedDecisions: [],
  };
  const publish = { estimandId: ref.id, rightsRef: "test-fixture", horizon: "H1" as const, uncertainty: "SYNTHETIC", validAt: period.endAt };
  return {
    basis,
    async assess(revenue: string, implementationCost?: string) {
      if (implementationCost) input.accountingLines.find(line => line.lineId === "implementation")!.amount = money(implementationCost);
      input.accountingLines[0]!.amount = money(revenue);
      input.reconciledAt = new Date().toISOString();
      const reconciliation = reconcileFieldTestAttribution(input);
      const { record } = await persistEconomicRecord(ctx, { ...publish, kind: "ASSESSMENT",
        ...(input.priorReconciliationRef ? {revisionOf: input.priorReconciliationRef.id} : {}), idempotencyKey: randomUUID(), dependencies: [ref],
        payload: { historyKnowledgeAt: input.reconciledAt, historyComplete: true, fieldGateStatus: reconciliation.fieldGate.status,
          reconciliation, sourceCut: input.evidence } });
      input.priorReconciliationRef = record.ref;
      return { ref: record.ref, reconciliation };
    },
    async correct() {
      return persistEconomicRecord(ctx, { ...publish, kind: "CORRECTION", idempotencyKey: randomUUID(),
        payload: { entryKind: "RESTATEMENT", reason: "A lower eligible amount was independently reported" } });
    },
  };
}

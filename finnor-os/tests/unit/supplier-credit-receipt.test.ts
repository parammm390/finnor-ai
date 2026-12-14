import { describe, expect, it } from "vitest";
import { projectSupplierCredit } from "../../packages/db/supplier-credit-receipt";
import { sha256 } from "../../packages/planning/src/canonical";

// This is a projection test. The existing signed standing-settlement replay
// supplies independent destination/DB evidence rather than these object inputs.
const id = (n: number) => `62cc7271-b59d-43c1-889a-${String(n).padStart(12,"0")}`;
const row = {
  tenantId: id(1), workId: id(2), actionId: id(3), effectId: id(4), effectHash: "a".repeat(64),
  planRevisionId: id(5), originalDeadlineAt: "2026-12-09T20:00:00.000009Z",
  materialEventId: id(6), sourceVersionId: id(7), decisionDigest: `sha256:${"b".repeat(64)}`,
  approvedAt: "2026-12-09T19:59:55.000002Z", settledAt: "2026-12-09T20:00:13.001023Z",
  commandId: id(8), currency: "USD", exposureMinor: "3200",
};
const bound = {
  operationName: "exercise_eligibility_distribution", provider: "eligibility_distribution_test", integrationId: id(10),
  documentId: id(9), versionId: row.sourceVersionId, sourceByteSha256: "c".repeat(64), planRevisionId: row.planRevisionId,
  decisionDigest: row.decisionDigest, contractId: "supplier.A", currency: row.currency, grossMinor: "3200", costMinor: "100",
  rebateScope: { operatingEntityId: "portfolio-17", servicePeriodStart: "2026-07-01", servicePeriodEndExclusive: "2026-10-01" },
  testCapacity: { owner: "S5", id: id(11), version: "1", contentDigest: "d".repeat(64) },
};
const expected = {
  effectId: row.effectId, effectHash: row.effectHash, decisionDigest: row.decisionDigest, contractId: bound.contractId,
  currency: bound.currency, grossMinor: bound.grossMinor, costMinor: bound.costMinor, rebateScope: bound.rebateScope,
  status: "credit_posted", postedCreditMinor: "3200",
};
const evidence = {
  tenantId: row.tenantId, businessEffectId: row.effectId, integrationId: id(10), externalId: row.effectId,
  provider: "eligibility_distribution_test", externalObjectType: "portfolio_service_rebate_credit",
  classification: "present", observedAt: "2026-12-09T20:00:13.001Z", evidence: { mechanism: "read_after_write" }, mismatches: [],
  expected, observed: { ...expected, creditPostedOn: "2026-11-30" },
};
const proof = { operationId: id(12), operationKey: "original-op", integrationId: evidence.integrationId,
  checkedAt: "2026-12-09T20:00:13.001000Z", evidence };

describe("signed Work's projected supplier credit", () => {
  it("preserves the original deadline, cost, independent posting date and exact source even for a late verification", () => {
    const { preparedAction, verifiedReceipt } = projectSupplierCredit(row, bound, proof);
    expect(preparedAction).toMatchObject({ costMinor: "100", sourceByteSha256: bound.sourceByteSha256, allocation: bound.testCapacity });
    const { status, postedCreditMinor, ...request } = expected;
    expect(preparedAction?.requestDigest).toBe(sha256(request));
    expect(verifiedReceipt).toMatchObject({ classification: "present", operationId: proof.operationId,
      originalDeadlineAt: row.originalDeadlineAt, observedAt: proof.checkedAt, settledAt: row.settledAt,
      creditPostedOn: evidence.observed.creditPostedOn, postedCreditMinor: "3200", readbackDigest: sha256(evidence) });
    const { receiptDigest, ...body } = verifiedReceipt!;
    expect(receiptDigest).toBe(sha256(body));
    expect(verifiedReceipt).not.toHaveProperty("profit");
    expect(verifiedReceipt).not.toHaveProperty("cash");
  });

  it("cannot verify a future destination observation or backdate authorization", () => {
    for (const invalid of [{ ...row, settledAt: "2026-12-09T20:00:13.000999Z" },
      { ...row, approvedAt: row.originalDeadlineAt }]) {
      expect(projectSupplierCredit(invalid, bound, proof).verifiedReceipt).toBeNull();
    }
  });

  it("does not reinterpret a missing or changed material cut as an exact prepared action", () => {
    for (const incompatible of [{ ...row, materialEventId: null }, { ...row, sourceVersionId: id(20) }, { ...row, exposureMinor: "100" }]) {
      expect(projectSupplierCredit(incompatible, bound, proof)).toEqual({ preparedAction: null, verifiedReceipt: null });
    }
  });

  it("publishes a proposal but never a receipt from acknowledgment, divergent/absent evidence or a different source/operation", () => {
    const alternatives = [null, { acknowledged: true }, ...[
      { classification: "divergent" }, { observed: undefined }, { observed: { ...evidence.observed, postedCreditMinor: "3199" } },
      { evidence: { mechanism: "provider_event" } }, { integrationId: id(17) },
      { observedAt: "2026-12-09T20:00:13.001001Z" }, { expected: { ...expected, currency: "EUR" } },
      { observed: { ...evidence.observed, creditPostedOn: "2026-07-02" } },
      { observed: { ...evidence.observed, rebateScope: { ...bound.rebateScope, operatingEntityId: "portfolio-18" } } },
    ].map(override => ({ ...proof, evidence: { ...evidence, ...override } }))];
    for (const item of alternatives) {
      const result = projectSupplierCredit(row, bound, item);
      expect(result.preparedAction?.effectHash).toBe(row.effectHash);
      expect(result.verifiedReceipt).toBeNull();
    }
    expect(projectSupplierCredit({ ...row, commandId: null }, bound, proof).verifiedReceipt).toBeNull();
  });
});

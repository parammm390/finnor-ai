import { expect, it } from "vitest";
import { economicHistoryHasNewNotices, type StoredEconomicRecord } from "../../packages/private-equity/src/economic-store";

const at = "2026-07-01T12:00:00Z";
const ref = { owner: "S7" as const, id: "bill-1", contentDigest: "a".repeat(64), version: "1" };
const cost = { ref, kind: "COST" as const, knowledgeAt: at };
function assessment(records: typeof cost[]): StoredEconomicRecord {
  return {
    ref: { ...ref, id: "assessment" }, kind: "ASSESSMENT", estimandId: "programme", revisionOf: null,
    tenantId: "controlled", principalId: "owner", validAt: at, knowledgeAt: at,
    payload: { nativeHistory: { records, knowledgeAt: at } },
    event: {}, protectedReceipt: null, executionAuthorityGranted: false,
  };
}
it("requires a new review for a cost that committed after the original read even at the same stored time", () => {
  const included = assessment([cost]);
  expect(economicHistoryHasNewNotices({ records: [cost] }, included)).toBe(false);
  expect(economicHistoryHasNewNotices({ records: [{ ...cost, kind: "ASSESSMENT" }] }, assessment([]))).toBe(false);
  expect(economicHistoryHasNewNotices({ records: [cost] }, assessment([]))).toBe(true);
  expect(economicHistoryHasNewNotices({ records: [] }, included)).toBe(true);
  for (const kind of ["COST", "CORRECTION", "VALUATION"] as const) {
    const earlier = { ...cost, kind, knowledgeAt: "2026-06-30T10:00:00Z", ref: { ...ref, id: "bill-2" } };
    expect(economicHistoryHasNewNotices({ records: [earlier] }, included)).toBe(true);
  }
});

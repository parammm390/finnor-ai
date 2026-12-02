import { readFileSync } from "node:fs";
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { independentlyCheckInstitutionModel, type InstitutionCandidate, type OriginalInstitutionEvidence } from "../../packages/private-equity/src/institution-program/checker";
import type { DigitalInstitutionProfile } from "../../packages/private-equity/src/institution-program/contracts";
import { observeExactCreatedRequest } from "../../packages/private-equity/src/program-synthesis/request-observer";

function fixture<T>(path: string): T {
  return JSON.parse(readFileSync(new URL(path, import.meta.url), "utf8"));
}
const initial = fixture<OriginalInstitutionEvidence>("../../scripts/frontier5/x1/reference/original-input.json");
const base = fixture<InstitutionCandidate>("../../scripts/frontier5/x1/reference/base-candidate.json");
const profile = fixture<DigitalInstitutionProfile>("../../../scope-frontier5/x1-institutional-programme-compiler/profile.json");

describe("independent institution evidence", () => {
  // Regression: 1bf61ccf e415751a 3618a786
  it("native accounting identifiers retain their value while a numeric currency or unit cannot establish a quantity", async () => {
    await fc.assert(fc.asyncProperty(fc.integer({ min: 1, max: 999_999 }), fc.constantFrom("account", "description"), async (number, accountField) => {
      const original = structuredClone(initial);
      const proposed = structuredClone(base);
      const ledger = original.sources[1]!;
      const records: Record<string, unknown>[] = JSON.parse(ledger.rawUtf8);
      for (const row of records) {
        row.amount = row.value;
        row[accountField] = number;
        row.accountingBasis = row.basis;
        for (const key of ["kind", "value", "factKey", "basis"]) delete row[key];
      }
      for (const quantity of proposed.quantities) quantity.factKey = String(number);
      ledger.rawUtf8 = JSON.stringify(records);
      expect((await independentlyCheckInstitutionModel(original, proposed, profile)).disposition).toBe("ACCEPTED_DEVELOPMENT");
      for (const key of ["unit", "currency"] as const) {
        ledger.rawUtf8 = JSON.stringify(records.map(row => ({ ...row, [key]: number })));
        expect(await independentlyCheckInstitutionModel(original, proposed, profile)).toMatchObject({ disposition: "REJECTED", guard: "QUANTITY" });
      }
    }), { numRuns: 36, examples: [[123, "account"], [123, "description"]] });
  });

  // Regression: 2d4998b3
  it("request observation is independent of JSON key order and requires the original owner and creation deadline", () => {
    fc.assert(fc.property(fc.uuid(), fc.constantFrom("employee", "team"), fc.boolean(), fc.integer({ min: -2, max: 2 }),
      (partyId, partyType, reversed, delta) => {
        const owner = reversed ? { partyId, partyType } : { partyType, partyId };
        const deadline = "2030-01-02T00:00:00.000Z", requested = "2030-01-01T00:00:00.000Z";
        const wanted = { tenantId: "fixture", requestId: "request", dealId: "deal", workstreamId: "stream", requestedFromDealPartyId: "party",
          owner, requestText: "Review evidence", requestedAt: requested, dueAt: deadline, requiresAcceptedDeliverable: true, originalDeadline: deadline };
        const row = { tenant_id: wanted.tenantId, id: wanted.requestId, deal_id: wanted.dealId, workstream_id: wanted.workstreamId,
          requested_from_deal_party_id: wanted.requestedFromDealPartyId, owner_party_type: partyType, owner_party_id: partyId, request_text: wanted.requestText,
          requested_at: new Date(requested), due_at: new Date(deadline), requires_accepted_deliverable: true, state: "open", acknowledged_at: null,
          fulfilled_at: null, cancelled_at: null, archived_at: null, created_at: new Date(Date.parse(deadline) + delta) };
        const observation = observeExactCreatedRequest(wanted, row);
        expect(observation.observed).toBe(delta <= 0);
        expect(observeExactCreatedRequest({ ...wanted, owner: { partyId, partyType } }, row)).toEqual(observation);
        expect(observeExactCreatedRequest({ ...wanted, owner: { partyId: partyId + "changed", partyType } }, row).observed).toBe(false);
      }), { numRuns: 80 });
  });
});

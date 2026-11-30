import { describe, expect, it } from "vitest";
import type { DiligenceAssertion } from "@finnor/shared-types";
import { compareDiligenceEarnings } from "../../packages/private-equity/src/economic-orchestration/diligence-earnings";

const entity = "f7039394-616b-4bc5-a330-c53b392c6182";
const basisRef = { owner: "S2", id: "reported-earnings", revision: "1", contentDigest: "a".repeat(64) };
const semantics: DiligenceAssertion["semantics"] = {
  legalEntityId: entity, perimeter: [entity], accountOrParticipantIds: ["ledger"],
  periodStart: "2025-01-01T00:00:00Z", periodEnd: "2025-12-31T23:59:59Z", cutoff: "2026-01-15T00:00:00Z",
  currency: "USD", units: "dollars", scale: { numerator: "1", denominator: "1" }, signConvention: "AS_RECORDED",
  basisRef, grossNetTreatment: "net", recognitionRule: "accrual", calendarRef: "calendar-year",
  consolidationRef: "single-entity", timeBasis: "CUTOFF",
};
const assertion: DiligenceAssertion = {
  assertionId: "9ad751ae-200e-44f0-8984-f25a8c26c1d1", revision: 1,
  subject: { entityType: "external_organization", entityId: entity }, exactPredicate: "Reported earnings",
  predicateKind: "POPULATION_TOTAL", field: "earnings", economicRecordIds: [],
  amountOrState: { kind: "EXACT", quantity: { numerator: "5", denominator: "3" } },
  semantics, startingSupportRefs: [], knownGaps: ["PRIMARY_EARNINGS_LEDGER_MISSING"],
  materiality: { decisionRef: basisRef, rationale: "Input to underwriting", threshold: { numerator: "1", denominator: "1" }, dependencyRefs: [basisRef] },
  acceptableSourceClasses: ["EXTERNAL_AUTHORITATIVE_RECORD"], observationPredicates: ["SIGNED_LEDGER_CUTOFF"],
  requiredCoverage: {
    populationId: "ledger", populationRevision: "1", members: ["ledger"], requiredRecordKinds: ["LEDGER_ENTRY"],
    completePopulation: true, measurementDesignRef: null, minimumCoverage: { numerator: "1", denominator: "1" },
    errorTolerance: { numerator: "0", denominator: "1" },
  },
};

describe("diligence earnings comparison", () => {
  it("compares exact matched reported values without treating them as primary proof", () => {
    const revised = { ...assertion, revision: 2, amountOrState: { kind: "EXACT" as const, quantity: { numerator: "7", denominator: "6" } } };
    expect(compareDiligenceEarnings(assertion, revised)).toMatchObject({
      calculation: { difference: { numerator: "-1", denominator: "2" } },
      evidenceGap: { kind: "primary_earnings_source_required", assertionRef: { id: revised.assertionId, revision: "2" } },
    });
  });

  it("withholds arithmetic on a different period, definition, or economic scope", () => {
    const revised = { ...assertion, field: "adjusted_ebitda", semantics: {
      ...semantics, periodEnd: "2025-12-31T23:59:59.000001Z", recognitionRule: "cash",
    } };
    expect(compareDiligenceEarnings(assertion, revised)).toMatchObject({
      calculation: null,
      evidenceGap: { kind: "comparable_earnings_source_required", mismatches: ["period", "earnings_definition"] },
    });
  });

  it("preserves a missing amount as evidence to acquire, not zero", () => {
    const revised = { ...assertion, amountOrState: { kind: "UNKNOWN" as const, reason: "Missing ledger" } };
    expect(compareDiligenceEarnings(assertion, revised)).toMatchObject({
      calculation: null,
      evidenceGap: { kind: "primary_earnings_source_required" },
    });
  });
});

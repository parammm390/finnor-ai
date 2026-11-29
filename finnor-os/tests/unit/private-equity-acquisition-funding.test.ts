import { describe, expect, it } from "vitest";
import { compareAcquisitionFunding } from "../../packages/private-equity/src/economic-orchestration/acquisition-funding";

const pin = (id: string, digit: string) => ({ id, digest: digit.repeat(64) });
const original = pin("original", "1");
const amendment = pin("amendment", "2");
const filing = pin("filing", "3");
const funding = pin("funding", "4");
const readiness = pin("readiness", "5");
const basis = { dealId: "deal", legalEntityId: "buyer", shareClass: "common", currency: "USD", eligibleShares: "100" };
const input = {
  agreement: { source: original, basis, terms: {
    baseMinorPerShare: "5100", dailyIncrementNumerator: "100", dailyIncrementDenominator: "61",
    filingReferenceDate: "2027-07-05", feeStartDate: "2027-11-01", feeEndDate: "2027-12-31", outsideDate: "2028-01-31",
  } },
  amendment: { source: amendment, corrects: original, replaces: { baseMinorPerShare: "5600" } },
  funding: { source: funding, basis, maxAggregateMinor: "565000" },
  filing: { source: filing, dealId: "deal", initialFilingDate: "2027-07-05" },
  readiness: { source: readiness, dealId: "deal", earliestPermittedDate: "2027-11-02" },
  incumbentCloseDate: "2027-12-01",
  checkedOn: "2027-11-01",
};

describe("§17 acquisition funding under the operative amendment", () => {
  // Compare wrong-share-class cash, a partial document with the wrong predecessor,
  // and an independently reported filing milestone against the exact funding cap.
  it("preserves unchanged terms and finds the last affordable day by exact aggregate arithmetic", () => {
    const decision = compareAcquisitionFunding(input);
    expect(decision).toMatchObject({
      recommendation: "accelerate_subject_to_conditions",
      latestSafeDate: "2027-11-30",
      affectedConditions: ["baseMinorPerShare", "funding_limit"],
      evidenceGap: { kind: "independent_closing_and_disbursement_required" },
      calculation: {
        incumbent: { countedDays: 31, aggregateMinor: { numerator: "31420000", denominator: "61" } },
        revised: { countedDays: 31, aggregateMinor: { numerator: "34470000", denominator: "61" } },
        proposed: { date: "2027-11-30", countedDays: 30, aggregateMinor: { numerator: "34460000", denominator: "61" } },
        termSources: { baseMinorPerShare: amendment, feeStartDate: original },
        fundingSource: funding, filingSource: filing, readinessSource: readiness,
      },
    });
    const days = Array.from({ length: 31 }, (_, i) => i + 1);
    const affordable = days.filter(day => day === 1 || 560000n * 61n + BigInt(day) * 10000n <= 565000n * 61n);
    expect(affordable.at(-1)).toBe(30);
  });

  it("moves both window boundaries with the observed filing, and never calls the trigger date chargeable", () => {
    expect(compareAcquisitionFunding({ ...input, filing: { ...input.filing, initialFilingDate: "2027-07-12" },
      incumbentCloseDate: "2027-12-08" })).toMatchObject({
      latestSafeDate: "2027-12-07", calculation: { shiftedFeeStartDate: "2027-11-08", shiftedFeeEndDate: "2028-01-07",
        revised: { countedDays: 31 }, proposed: { countedDays: 30 } },
    });
    expect(compareAcquisitionFunding({ ...input, readiness: { ...input.readiness, earliestPermittedDate: "2027-11-01" },
      incumbentCloseDate: "2027-11-01" })).toMatchObject({
      recommendation: "keep_incumbent_schedule", calculation: { revised: { countedDays: 0 } },
    });
    expect(compareAcquisitionFunding({
      ...input, amendment: { ...input.amendment, replaces: { baseMinorPerShare: "5600", feeEndDate: "2027-11-01" } },
      funding: { ...input.funding, maxAggregateMinor: "560000" },
    })).toMatchObject({ recommendation: "hold", latestSafeDate: "2027-11-01", calculation: { revised: { countedDays: 1 } } });
  });

  it("holds missing evidence, rejects mismatched rights, and does not accelerate into an infeasible date", () => {
    expect(compareAcquisitionFunding({ ...input, filing: null })).toMatchObject({
      recommendation: "hold", evidenceGap: { kind: "initial_filing_date_required", source: original },
    });
    expect(compareAcquisitionFunding({ ...input, amendment: { ...input.amendment, corrects: amendment } })).toMatchObject({
      recommendation: "hold", evidenceGap: { kind: "operative_predecessor_required" },
    });
    expect(compareAcquisitionFunding({ ...input, funding: { ...input.funding, basis: { ...basis, shareClass: "preferred" } } })).toMatchObject({
      recommendation: "hold", evidenceGap: { kind: "comparable_funding_authority_required" },
    });
    expect(compareAcquisitionFunding({ ...input, readiness: { ...input.readiness, earliestPermittedDate: "2027-12-01" } })).toMatchObject({
      recommendation: "hold", latestSafeDate: "2027-11-30", evidenceGap: { kind: "revised_funding_or_earlier_readiness_required" },
    });
  });
});

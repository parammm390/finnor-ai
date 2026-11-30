import { createHash } from "node:crypto";
import { OfficePackage } from "@finnor/ooxml";
import { parseWorkbook } from "@finnor/spreadsheet-ir";
import { describe, expect, it } from "vitest";
import { compareEligibilityDistributions } from "../../packages/private-equity/src/economic-orchestration/eligibility-distribution";
import { eligibilityDistributionWorkbook } from "../artifact-corpus/eligibility-distribution";

function original(versionId: string, values: string[], formulaCell?: number) {
  const bytes = eligibilityDistributionWorkbook(values, formulaCell);
  return { documentId: "contract", versionId, bytes, byteSha256: createHash("sha256").update(bytes).digest("hex") };
}

describe("§17 eligibility distribution", () => {
  const deadline = "2027-01-01T14:00:00.000Z";
  const checkedAt = "2027-01-01T12:00:00.000Z";
  const initial = original("original", ["contract-a", "USD", "7", "10000000000000001", "60000000000000006", "20000000000000000", deadline, "30"]);
  const amendedTerms = ["contract-a", "USD", "9", "10000000000000001", "50000000000000005", "20000000000000000", deadline, "45"];
  const amended = original("amendment", amendedTerms);

  it("caps the exact distribution, subtracts costs and compares the incumbent cut", () => {
    const result = compareEligibilityDistributions(initial, amended, checkedAt);
    expect(result).toMatchObject({
      recommendation: "do_not_switch",
      calculation: {
        incumbent: { grossMinor: "60000000000000006", netMinor: "40000000000000006" },
        revised: { uncappedMinor: "90000000000000009", grossMinor: "50000000000000005", netMinor: "30000000000000005" },
        deltaMinor: "-10000000000000001",
      },
      affectedConditions: ["eligible_units", "cap_minor_units", "processing_minutes"],
      latestSafeDate: "2027-01-01T13:15:00.000Z",
      evidenceGap: { kind: "award_readback_required" },
    });
    const citation = result.calculation?.revised.citations.cap_minor_units;
    expect(citation).toMatchObject({
      documentId: "contract", versionId: "amendment", byteSha256: amended.byteSha256,
      labelAnchorId: "cell:1!A5", anchorId: "cell:1!B5",
    });
    const cited = parseWorkbook(new OfficePackage(amended.bytes)).nodes.find(node => node.id === citation?.anchorId);
    expect(cited?.data.value).toBe("50000000000000005");
    expect(cited?.hash).toBe(citation?.anchorHash);
  });

  it("does not turn a cached formula or a second contract into governing terms", () => {
    const formula = original("amendment", amendedTerms, 4);
    expect(compareEligibilityDistributions(initial, formula, checkedAt)).toMatchObject({
      recommendation: "hold", calculation: null, evidenceGap: { kind: "source_terms_required", versionId: "amendment" },
    });
    const unrelated = original("amendment", ["different-contract", ...amendedTerms.slice(1)]);
    expect(compareEligibilityDistributions(initial, unrelated, checkedAt)).toMatchObject({
      recommendation: "hold", calculation: null, evidenceGap: { kind: "comparable_terms_required" },
    });
  });

  it("does not recommend switching after the last safe exercise time", () => {
    expect(compareEligibilityDistributions(amended, initial, "2027-01-01T13:45:00.000Z")).toMatchObject({
      recommendation: "hold", evidenceGap: { kind: "deadline_elapsed" },
    });
    expect(compareEligibilityDistributions(amended, initial, "2027-01-01T13:29:59.999999Z").recommendation).toBe("switch_to_revised");
    expect(compareEligibilityDistributions(amended, initial, "2027-01-01T13:30:00.000000Z").recommendation).toBe("hold");
  });

  it("rejects byte content that does not match the retained source digest", () => {
    expect(compareEligibilityDistributions(initial, { ...amended, bytes: initial.bytes }, checkedAt)).toMatchObject({
      recommendation: "hold", evidenceGap: { kind: "source_terms_required", versionId: "amendment" },
    });
  });
});

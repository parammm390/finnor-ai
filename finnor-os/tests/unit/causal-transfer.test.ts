import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  NegativeKnowledgeArchive,
  diagnoseCausalError,
  evaluateCausalTransfer,
  type TargetBusinessProfile,
  type TransferableMethod,
} from "../../packages/capability-evolution/src/causal-transfer";

const EFFECTIVE_AT = "2027-06-01T00:00:00.000Z";
const LEARNED_AT = "2027-06-01T00:05:00.000Z";
const EVALUATED_AT = "2027-06-01T12:00:00.000Z";
const NOW = Date.parse(EVALUATED_AT);

function knownFact<T>(value: T) {
  return {
    value,
    effectiveAt: EFFECTIVE_AT,
    learnedAt: LEARNED_AT,
    epistemicStatus: "KNOWN" as const,
  };
}

function makeMethod(sourceTenantId: string): TransferableMethod {
  return {
    methodId: "tail-vendor-rebate-renegotiation",
    hypothesisKey: "tail_vendor_rebate_v1",
    version: "1.2.0",
    sourceTenantId,
    sourceCompanyId: "cedar-bay-mill",
    provenanceDigest: "1".repeat(64),
    mechanismDigest: "2".repeat(64),
    purpose: "recover_volume_rebate_leakage",
    variables: [
      { name: "order_volume", quantity: "annual_units", unit: "units", role: "treatment" },
      { name: "rebate_bps", quantity: "tier_discount", unit: "bps", role: "mediator" },
      { name: "net_margin", quantity: "net_profit_delta", unit: "usd_minor", role: "outcome" },
      { name: "supplier_tier", quantity: "vendor_size_class", unit: "rank", role: "confounder" },
    ],
    requiredEdges: [
      { fromQuantity: "annual_units", toQuantity: "tier_discount", sign: "positive" },
      { fromQuantity: "tier_discount", toQuantity: "net_profit_delta", sign: "positive" },
    ],
    preconditions: [
      {
        id: "contractual_rebate_discretion",
        description: "Supplier contracts include retroactive or tiered volume rebate clauses.",
        predicate: { kind: "boolean_equals", key: "has_volume_rebate_clause", expected: true },
      },
      {
        id: "settlement_lag_bounded",
        description: "Credit notes settle within 45 days so reversal tail is bounded.",
        predicate: { kind: "int_range", key: "settlement_lag_days", min: 1, max: 45 },
      },
      {
        id: "buyer_incentive_aligned",
        description: "Procurement lead is compensated on net landed cost reduction.",
        predicate: { kind: "incentive_aligned", actor: "procurement_lead", direction: "positive" },
      },
    ],
    conformalCalibration: {
      calibrationDigest: "3".repeat(64),
      alphaBps: 500,
      quantileThresholdBps: 2500,
      featureQuantities: ["annual_units", "vendor_size_class"],
      centroidScaled: [1000, 3],
      scaleInvBps: [1, 200],
    },
    expiresAt: "2027-12-31T23:59:59.000Z",
  };
}

function makeUnfamiliarTargetBusiness(tenantId: string): TargetBusinessProfile {
  // Different company, completely renamed & reordered columns, but causal quantities,
  // units, DAG edges, preconditions, incentives, and conformal support ALL hold.
  return {
    tenantId,
    companyId: "northstar-cold-logistics",
    purpose: "recover_volume_rebate_leakage",
    rightsVerified: true,
    effectiveAt: EFFECTIVE_AT,
    observedVariables: [
      { name: "ebitda_lift_cents", quantity: "net_profit_delta", unit: "usd_minor", role: "outcome", epistemicStatus: "KNOWN" },
      { name: "carrier_segment", quantity: "vendor_size_class", unit: "rank", role: "confounder", epistemicStatus: "KNOWN" },
      { name: "pallets_per_year", quantity: "annual_units", unit: "units", role: "treatment", epistemicStatus: "KNOWN" },
      { name: "retro_credit_rate", quantity: "tier_discount", unit: "bps", role: "mediator", epistemicStatus: "KNOWN" },
    ],
    causalEdges: [
      { fromQuantity: "annual_units", toQuantity: "tier_discount", sign: "positive" },
      { fromQuantity: "tier_discount", toQuantity: "net_profit_delta", sign: "positive" },
    ],
    selectionNodes: [
      // An adjustable population shift on the confounder (vendor_size_class) is transportable!
      {
        id: "S_vendor_mix",
        targetQuantity: "vendor_size_class",
        shiftKind: "POPULATION_SHIFT",
        adjustableViaQuantities: ["vendor_size_class"],
      },
    ],
    invariants: {
      has_volume_rebate_clause: knownFact(true),
      settlement_lag_days: knownFact(30),
    },
    incentives: {
      procurement_lead: knownFact("positive" as const),
    },
    featureVectorScaled: {
      annual_units: knownFact(1400), // |1400-1000|*1 = 400
      vendor_size_class: knownFact(5), // |5-3|*200 = 400 -> total 800 <= 2500
    },
  };
}

describe("Negative Knowledge Archive & Causal Error Diagnosis (C48, C72, C73)", () => {
  it("diagnoses dominant single-factor errors and remains UNCERTAIN when factors interact inseparably (C72)", () => {
    const dominant = diagnoseCausalError({
      baselineErrorMinor: 10_000n,
      factors: [
        { factor: "stale_tariff_table", residualAfterRemovingMinor: 1_500n }, // 85% reduction
        { factor: "rounding_drift", residualAfterRemovingMinor: 9_500n }, // 5% reduction
      ],
      jointResidualMinor: 1_000n, // interaction = 9000 - (8500+500) = 0
    });
    expect(dominant.classification).toBe("DOMINANT_FACTOR");
    expect(dominant.dominantFactor).toBe("stale_tariff_table");
    expect(dominant.interactionMinor).toBe("0");

    // Strong interaction where neither factor alone fixes the miss, only both together do
    const inseparable = diagnoseCausalError({
      baselineErrorMinor: 10_000n,
      factors: [
        { factor: "factor_a", residualAfterRemovingMinor: 8_000n }, // 20% alone
        { factor: "factor_b", residualAfterRemovingMinor: 8_000n }, // 20% alone
      ],
      jointResidualMinor: 500n, // joint reduction 9500 -> interaction = +5500 (55%)
    });
    expect(inseparable.classification).toBe("UNCERTAIN_INSEPARABLE");
    expect(inseparable.dominantFactor).toBeNull();
    expect(inseparable.interactionMinor).toBe("5500");
    expect(inseparable.uncertaintyReason).toContain("strong_factor_interaction");
  });

  it("retains disproved beliefs with zero speculative avoided-loss credit, requires citations, and logs decision changes (C48, C73)", () => {
    const archive = new NegativeKnowledgeArchive();
    const tenantId = randomUUID();
    const diagnosis = diagnoseCausalError({
      baselineErrorMinor: 50_000n,
      factors: [{ factor: "fixed_price_contracts", residualAfterRemovingMinor: 2_000n }],
      jointResidualMinor: 2_000n,
    });

    const entry = archive.recordDisprovedBelief({
      tenantId,
      sourceCompanyId: "maple-packaging",
      hypothesisKey: "tail_vendor_rebate_v1",
      parentEntryDigest: null,
      originalBelief: {
        statement: "All tail suppliers grant retroactive rebates once volume crosses tier 2.",
        predictedDeltaMinor: "50000",
      },
      observedDeltaMinor: "-5000",
      disproofEvidenceDigest: "9".repeat(64),
      failureMode: "CAUSAL_PRECONDITION_VIOLATED",
      violatedPreconditions: ["contractual_rebate_discretion"],
      causalPreconditions: [
        {
          id: "contractual_rebate_discretion",
          description: "Contracts must include a volume rebate clause.",
          predicate: { kind: "boolean_equals", key: "has_volume_rebate_clause", expected: true },
        },
      ],
      ablationDiagnosis: diagnosis,
      effectiveAt: EFFECTIVE_AT,
      learnedAt: LEARNED_AT,
      epistemicStatus: "KNOWN",
    });

    // C48: speculative avoided loss credit is strictly withheld ("0")
    expect(entry.speculativeAvoidedLossCreditMinor).toBe("0");

    // New proposal repeating the hypothesis without citing the failure is rejected
    const uncited = archive.validateCandidateProposal(tenantId, {
      hypothesisKey: "tail_vendor_rebate_v1",
      citedNegativeKnowledgeDigests: [],
      addressedPreconditions: [],
      regressionResults: [],
    });
    expect(uncited.allowed).toBe(false);
    expect(uncited.reasonCodes).toContain("NEGATIVE_KNOWLEDGE_REPEAT_FAILURE");
    expect(uncited.uncitedPriorFailures).toEqual([entry.contentDigest]);

    // Proposal citing the failure AND addressing the precondition AND passing regression is allowed
    const addressed = archive.validateCandidateProposal(tenantId, {
      hypothesisKey: "tail_vendor_rebate_v1",
      citedNegativeKnowledgeDigests: [entry.contentDigest],
      addressedPreconditions: ["contractual_rebate_discretion"],
      regressionResults: [{ negativeKnowledgeDigest: entry.contentDigest, passed: true }],
    });
    expect(addressed.allowed).toBe(true);

    // Record verifiable proof that a later decision changed because of this entry
    const change = archive.recordDecisionChange(
      tenantId,
      entry.contentDigest,
      "work-decision-42",
      "LAUNCH_REBATE_CLAIM",
      "SKIP_FIXED_PRICE_COHORT",
      EVALUATED_AT,
    );
    expect(change.priorAction).toBe("LAUNCH_REBATE_CLAIM");
    expect(change.revisedAction).toBe("SKIP_FIXED_PRICE_COHORT");
    expect(archive.getEntry(tenantId, entry.contentDigest)?.decisionChanges).toHaveLength(1);
  });
});

describe("Cross-Company Causal Transfer & Near-Copy Rejection Gate (C13, C46, C48)", () => {
  it("permits transfer to an unfamiliar second business with renamed/reordered schema when causal preconditions hold", () => {
    const archive = new NegativeKnowledgeArchive();
    const tenantId = randomUUID();
    const method = makeMethod(tenantId);
    const target = makeUnfamiliarTargetBusiness(tenantId);

    const receipt = evaluateCausalTransfer(method, target, archive, {
      now: NOW,
      evaluatedAt: EVALUATED_AT,
    });

    expect(receipt.decision).toBe("PERMITTED_FOR_SHADOW_TRIAL");
    expect(receipt.reasonCodes).toEqual([]);
    expect(receipt.executionAuthorityGranted).toBe(false);
    expect(receipt.alignedVariables).toHaveLength(4);
    expect(receipt.alignedVariables.find((v) => v.quantity === "annual_units")).toMatchObject({
      sourceName: "order_volume",
      targetName: "pallets_per_year",
    });
    expect(receipt.verifiedPreconditions).toEqual([
      "contractual_rebate_discretion",
      "settlement_lag_bounded",
      "buyer_incentive_aligned",
    ]);
    expect(receipt.conformalDistanceBps).toBe(800);
  });

  it("deterministically REJECTS transfer on a near-copy business where a single causal precondition fails", () => {
    const archive = new NegativeKnowledgeArchive();
    const tenantId = randomUUID();
    const method = makeMethod(tenantId);

    // Near-copy of source company: identical column names, identical conformal features,
    // identical causal edges, EXCEPT has_volume_rebate_clause is false!
    const nearCopy: TargetBusinessProfile = {
      ...makeUnfamiliarTargetBusiness(tenantId),
      companyId: "cedar-bay-twin-mill",
      observedVariables: method.variables.map((v) => ({ ...v, epistemicStatus: "KNOWN" as const })),
      invariants: {
        has_volume_rebate_clause: knownFact(false), // <-- the ONE causal precondition that fails
        settlement_lag_days: knownFact(25),
      },
      featureVectorScaled: {
        annual_units: knownFact(1000),
        vendor_size_class: knownFact(3),
      },
    };

    const receipt = evaluateCausalTransfer(method, nearCopy, archive, {
      now: NOW,
      evaluatedAt: EVALUATED_AT,
    });

    expect(receipt.decision).toBe("REJECTED");
    expect(receipt.reasonCodes).toContain("CAUSAL_PRECONDITION_FAILED");
    expect(receipt.failedPreconditions).toContainEqual(
      expect.objectContaining({ id: "contractual_rebate_discretion" }),
    );
    expect(receipt.executionAuthorityGranted).toBe(false);
  });

  it("deterministically REJECTS transfer on unadjustable Bareinboim-Pearl selection shift, incentive flip, epistemic STALE/CONFLICTING, and conformal out-of-support", () => {
    const archive = new NegativeKnowledgeArchive();
    const tenantId = randomUUID();
    const method = makeMethod(tenantId);

    // 1. Unadjustable MECHANISM_SHIFT S-node on outcome
    const shiftedTarget: TargetBusinessProfile = {
      ...makeUnfamiliarTargetBusiness(tenantId),
      companyId: "shifted-logistics",
      selectionNodes: [
        {
          id: "S_regulatory_cap",
          targetQuantity: "net_profit_delta",
          shiftKind: "MECHANISM_SHIFT",
          adjustableViaQuantities: [],
        },
      ],
    };
    const shiftedReceipt = evaluateCausalTransfer(method, shiftedTarget, archive, {
      now: NOW,
      evaluatedAt: EVALUATED_AT,
    });
    expect(shiftedReceipt.decision).toBe("REJECTED");
    expect(shiftedReceipt.reasonCodes).toContain("NON_TRANSPORTABLE_SELECTION_SHIFT");
    expect(shiftedReceipt.selectionShiftConflicts).toHaveLength(1);

    // 2. Flipped incentive direction
    const incentiveFlipped: TargetBusinessProfile = {
      ...makeUnfamiliarTargetBusiness(tenantId),
      companyId: "misaligned-buyers",
      incentives: {
        procurement_lead: knownFact("negative" as const),
      },
    };
    const incentiveReceipt = evaluateCausalTransfer(method, incentiveFlipped, archive, {
      now: NOW,
      evaluatedAt: EVALUATED_AT,
    });
    expect(incentiveReceipt.decision).toBe("REJECTED");
    expect(incentiveReceipt.reasonCodes).toContain("CAUSAL_PRECONDITION_FAILED");

    // 3. Stale / Conflicting epistemic fact fails closed
    const staleTarget: TargetBusinessProfile = {
      ...makeUnfamiliarTargetBusiness(tenantId),
      companyId: "stale-facts-co",
      invariants: {
        has_volume_rebate_clause: {
          value: true,
          effectiveAt: EFFECTIVE_AT,
          learnedAt: LEARNED_AT,
          epistemicStatus: "STALE",
        },
        settlement_lag_days: knownFact(30),
      },
    };
    const staleReceipt = evaluateCausalTransfer(method, staleTarget, archive, {
      now: NOW,
      evaluatedAt: EVALUATED_AT,
    });
    expect(staleReceipt.decision).toBe("REJECTED");
    expect(staleReceipt.reasonCodes).toContain("TRANSFER_EPISTEMIC_GAP");

    // 4. Out-of-support conformal abstention
    const oodTarget: TargetBusinessProfile = {
      ...makeUnfamiliarTargetBusiness(tenantId),
      companyId: "mega-enterprise-ood",
      featureVectorScaled: {
        annual_units: knownFact(50_000), // |50000 - 1000|*1 = 49000 > 2500
        vendor_size_class: knownFact(3),
      },
    };
    const oodReceipt = evaluateCausalTransfer(method, oodTarget, archive, {
      now: NOW,
      evaluatedAt: EVALUATED_AT,
    });
    expect(oodReceipt.decision).toBe("REJECTED");
    expect(oodReceipt.reasonCodes).toContain("CONFORMAL_ABSTENTION_OUT_OF_SUPPORT");
    expect(oodReceipt.conformalDistanceBps).toBe(49_000);
  });

  it("blocks transfer via negative-knowledge archive and records a verifiable decision change (C13 + C48)", () => {
    const archive = new NegativeKnowledgeArchive();
    const tenantId = randomUUID();
    const method = makeMethod(tenantId);

    const failureEntry = archive.recordDisprovedBelief({
      tenantId,
      sourceCompanyId: "maple-packaging",
      hypothesisKey: method.hypothesisKey,
      parentEntryDigest: null,
      originalBelief: {
        statement: "Rebate renegotiation works even without explicit rebate clauses.",
        predictedDeltaMinor: "40000",
      },
      observedDeltaMinor: "-8000",
      disproofEvidenceDigest: "7".repeat(64),
      failureMode: "CAUSAL_PRECONDITION_VIOLATED",
      violatedPreconditions: ["contractual_rebate_discretion"],
      causalPreconditions: method.preconditions,
      ablationDiagnosis: diagnoseCausalError({
        baselineErrorMinor: 48_000n,
        factors: [{ factor: "missing_rebate_clause", residualAfterRemovingMinor: 0n }],
        jointResidualMinor: 0n,
      }),
      effectiveAt: EFFECTIVE_AT,
      learnedAt: LEARNED_AT,
      epistemicStatus: "KNOWN",
    });

    const nearCopy: TargetBusinessProfile = {
      ...makeUnfamiliarTargetBusiness(tenantId),
      companyId: "oak-packaging-near-copy",
      invariants: {
        has_volume_rebate_clause: knownFact(false),
        settlement_lag_days: knownFact(20),
      },
    };

    const receipt = evaluateCausalTransfer(method, nearCopy, archive, {
      now: NOW,
      evaluatedAt: EVALUATED_AT,
    });
    expect(receipt.decision).toBe("REJECTED");
    expect(receipt.reasonCodes).toContain("NEGATIVE_KNOWLEDGE_CONTRAINDICATED");
    expect(receipt.negativeKnowledgeBlocks).toEqual([failureEntry.contentDigest]);

    // Decision change is automatically logged on the retained negative-knowledge entry!
    const updatedEntry = archive.getEntry(tenantId, failureEntry.contentDigest)!;
    expect(updatedEntry.decisionChanges).toHaveLength(1);
    expect(updatedEntry.decisionChanges[0]!.revisedAction).toBe("REJECT_TRANSFER");
  });
});

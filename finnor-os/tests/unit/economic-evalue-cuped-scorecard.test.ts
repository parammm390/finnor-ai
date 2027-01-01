import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  computeAnytimeEValueConfidenceSequence, computeCupedAdjustedBlocks, computeSdidEstimate,
  evaluateHundredXScorecard, type HundredXScorecardInput, type ScorecardEconomics,
} from "../../packages/orchestration/src/mandate-finance";
import { previewEnterpriseHundredXScorecard } from "../../packages/private-equity/src/enterprise-economic-attribution";

const unit = { lower: 0, upper: 1 };
const sequential = (observations: readonly number[], nullMean = .5, alpha = .05) =>
  computeAnytimeEValueConfidenceSequence({ observations, bounds: unit, alpha, nullMean });

describe("anytime-valid bounded e-values", () => {
  it("reports the mixture e-value and rejects invalid supports and alpha", () => {
    expect(sequential([])).toMatchObject({ latest: null, peekingHistory: [], peekingSafe: true });
    const expected = Array.from({ length: 28 }, (_, i) => {
      const lambda = 2 ** (2 - i);
      return Math.exp(-(lambda ** 2) / 8) * Math.cosh(lambda / 2);
    }).reduce((sum, x) => sum + x, 0) / 28;
    expect(sequential([1]).latest?.eValue).toBeCloseTo(expected, 13);
    expect(() => sequential([1.01])).toThrow("SCORECARD_OBSERVATION_OUT_OF_BOUNDS");
    expect(() => sequential([0], .5, 1)).toThrow("SCORECARD_INVALID_ALPHA");
    expect(() => computeAnytimeEValueConfidenceSequence({ observations: [], bounds: { lower: 1, upper: 1 } }))
      .toThrow("SCORECARD_INVALID_BOUNDS");
  });

  it("preserves every look on replay and excludes a false mean at the e-value stopping boundary", () => {
    fc.assert(fc.property(fc.array(fc.boolean(), { minLength: 1, maxLength: 70 }), fc.nat(), (bits, offset) => {
      const observations = bits.map(Number), cut = offset % observations.length + 1;
      expect(sequential(observations).peekingHistory.slice(0, cut))
        .toEqual(sequential(observations.slice(0, cut)).peekingHistory);
    }), { seed: 6406, numRuns: 40 });
    const result = sequential(Array.from({ length: 100 }, () => 1));
    const firstStop = result.peekingHistory.find(point => point.eValue >= 20);
    expect(firstStop?.lower).toBeGreaterThan(.5);
    expect(result.latest?.lower).toBeGreaterThan(.75);
  });

  it("keeps pathwise false exclusion below nominal even when stopping at the first rejection", () => {
    const horizon = 80, alpha = .05;
    for (const mean of [.2, .5, .8]) {
      // Traverse the full Bernoulli tree, combining surviving paths with the
      // same count. Probability mass leaves at the first confidence miss.
      let alive = [1], excluded = 0;
      const edge = sequential(Array.from({ length: horizon }, () => 0), mean, alpha).peekingHistory;
      for (let n = 1; n <= horizon; n++) {
        const children = Array<number>(n + 1).fill(0);
        alive.forEach((mass, k) => {
          children[k] = children[k]! + mass * (1 - mean);
          children[k + 1] = children[k + 1]! + mass * mean;
        });
        const radius = edge[n - 1]!.upper;
        alive = children.map((mass, k) => {
          if (Math.abs(k / n - mean) > radius + 1e-12) {
            excluded += mass;
            return 0;
          }
          return mass;
        });
      }
      expect(excluded).toBeGreaterThan(0);
      expect(excluded).toBeLessThanOrEqual(alpha);
      expect(excluded + alive.reduce((sum, mass) => sum + mass, 0)).toBeCloseTo(1, 12);
    }
    const paths = fc.sample(fc.array(fc.boolean(), { minLength: 64, maxLength: 64 }), { seed: 1706, numRuns: 160 });
    const stopped = paths.filter(path => sequential(path.map(Number)).peekingHistory
      .some(look => look.lower > .5 || look.upper < .5));
    expect(stopped.length / paths.length).toBeLessThanOrEqual(alpha);
  });
});

describe("economic counterfactual adjustments", () => {
  it("removes the correlated component, preserves the mean and handles empty and constant covariates", () => {
    const fit = computeCupedAdjustedBlocks([-2, -1, 0, 1, 2].map(covariate => ({
      covariate, outcome: 10 + 3 * covariate,
    })));
    expect(fit).toEqual({ theta: 3, covariateMean: 0, adjustedBlocks: [10, 10, 10, 10, 10],
      rawVariance: 22.5, adjustedVariance: 0, varianceReductionRatio: 1 });
    expect(computeCupedAdjustedBlocks([])).toMatchObject({ theta: 0, adjustedBlocks: [], rawVariance: 0 });
    expect(computeCupedAdjustedBlocks([{ covariate: 1, outcome: 2 }, { covariate: 1, outcome: 4 }]))
      .toMatchObject({ theta: 0, adjustedBlocks: [2, 4], varianceReductionRatio: 0 });
    expect(() => computeCupedAdjustedBlocks([{ covariate: NaN, outcome: 3 }])).toThrow("SCORECARD_INVALID_NUMBER");
  });

  it("recovers a known effect with an intercept and nonuniform simplex weights", () => {
    const controls = [[0, 2, 4, 6, 8], [6, 3, 0, -3, -6]];
    fc.assert(fc.property(fc.integer({ min: -40, max: 40 }), fc.integer({ min: -5, max: 5 }), (effect, baseline) => {
      const treated = [controls[0]!.map((value, i) =>
        .25 * value + .75 * controls[1]![i]! + baseline + (i >= 3 ? effect : 0))];
      const estimate = computeSdidEstimate({ prePeriodCount: 3, controls, treated });
      expect(estimate.omega[0]).toBeCloseTo(.25, 8);
      expect(estimate.omega.reduce((sum, x) => sum + x, 0)).toBeCloseTo(1, 12);
      expect(estimate.lambda).toEqual([0, 0, 1]);
      expect(estimate.treatmentEffect).toBeCloseTo(effect, 8);
    }), { seed: 6608, numRuns: 40 });
    expect(() => computeSdidEstimate({ prePeriodCount: 3, controls, treated: [[1, 2, 3]] })).toThrow("SDID_INVALID_PANEL");
    expect(() => computeSdidEstimate({ prePeriodCount: 2, controls: [], treated: [] })).toThrow("SDID_INVALID_PANEL");
  });
});

function economics(grossBenefit: number, programmeCost = 0, humanRescueCost = 0, reversals = 0): ScorecardEconomics {
  return { grossBenefit, programmeCost, humanRescueCost, reversals };
}
function fixture(count = 30, operatingDays = 90): HundredXScorecardInput {
  return {
    centropy: { id: "centropy", netProfitBounds: { lower: 1000, upper: 3500 } },
    eligibleRivals: [
      { id: "rival-a", netProfitBounds: { lower: 0, upper: 10 } },
      { id: "rival-b", netProfitBounds: { lower: 10, upper: 20 } },
    ],
    operatingDays, materialDenominatorFloor: 10,
    blocks: Array.from({ length: count }, (_, i) => ({
      blockId: String(i), centropy: economics(3700, 250, 100, 50),
      rivals: { "rival-a": economics(8, 1, 2), "rival-b": economics(17, 1, 1) },
    })),
  };
}

describe("100x live scorecard", () => {
  it("passes only the strongest simultaneous rival upper bound after reporting full costs", async () => {
    const input = fixture(), score = evaluateHundredXScorecard(input);
    expect(score).toMatchObject({
      status: "PASS", blockingReasons: [], blockCount: 30, operatingDays: 90,
      grossBenefit: 111000, programmeCosts: 7500, humanRescueCosts: 3000, reversals: 1500,
      netProfit: 99000, meanNetProfit: 3300, strongestRivalId: "rival-b", alpha: .05,
      peekingSafe: true, executionAuthorityGranted: false,
    });
    expect(score.perControllerAlpha).toBe(.05 / 3);
    expect(score.U_rival).toBe(Math.max(...score.rivals.map(rival => rival.latest!.upper)));
    expect(score.L_centropy).toBeGreaterThanOrEqual(100 * score.U_rival!);
    expect(score.achievedMultiple).toBe(score.L_centropy! / score.U_rival!);
    expect(score.peekingHistory).toHaveLength(30);
    expect(score.eValue).toBe(score.peekingHistory[29]?.eValue);
    expect(await previewEnterpriseHundredXScorecard(input)).toMatchObject({
      purpose: "DIAGNOSTIC_ONLY", scorecard: score, qualificationGranted: false, executionAuthorityGranted: false,
    });
  });

  it("fails each independent gate, including when either cost alone removes the 100x margin", () => {
    const input = fixture();
    expect(evaluateHundredXScorecard(fixture(29)).blockingReasons).toContain("MINIMUM_INDEPENDENT_BLOCKS_NOT_MET");
    expect(evaluateHundredXScorecard(fixture(30, 89)).blockingReasons).toContain("MINIMUM_OPERATING_DAYS_NOT_MET");
    const immaterial = evaluateHundredXScorecard({ ...input, materialDenominatorFloor: 21 });
    expect(immaterial.blockingReasons).toContain("IMMATERIAL_DENOMINATOR");
    const nonpositive = evaluateHundredXScorecard({
      ...input, eligibleRivals: [{ id: "rival-a", netProfitBounds: { lower: -8, upper: 0 } }],
      blocks: input.blocks.map(block => ({ ...block, rivals: { "rival-a": economics(0, 5) } })),
    });
    expect(nonpositive).toMatchObject({ status: "BLOCKED", achievedMultiple: null });
    expect(nonpositive.blockingReasons).toContain("NON_POSITIVE_OR_UNAVAILABLE_DENOMINATOR");
    for (const cost of ["programmeCost", "humanRescueCost", "reversals"] as const) {
      const costly = evaluateHundredXScorecard({ ...input, blocks: input.blocks.map(block => ({
        ...block, centropy: { ...block.centropy, [cost]: 2000 },
      })) });
      expect(costly.status).toBe("BLOCKED");
      expect(costly.blockingReasons).toEqual(["HUNDRED_X_THRESHOLD_NOT_MET"]);
    }
  });

  it("applies only prefix-fitted CUPED using a fixed mean, without rewriting earlier looks", () => {
    const input = fixture(36);
    const withCovariates: HundredXScorecardInput = {
      ...input, centropy: { ...input.centropy, cuped: { bounds: { lower: -1, upper: 1 }, knownMean: 0 } },
      blocks: input.blocks.map((block, i) => ({ ...block,
        centropy: { ...block.centropy, grossBenefit: 3500 + 100 * (-1) ** i, prePeriodCovariate: (-1) ** i },
      })),
    };
    const score = evaluateHundredXScorecard(withCovariates);
    expect(score.cuped?.coefficients.slice(0, 3)).toEqual([0, 0, expect.closeTo(100)]);
    expect(score.cuped?.adjustedBlocks.slice(2)).toEqual(Array(34).fill(3100));
    expect(score.cuped?.adjustedVariance).toBeLessThan(score.cuped!.rawVariance);
    const prefix = evaluateHundredXScorecard({ ...withCovariates, blocks: withCovariates.blocks.slice(0, 6) });
    expect(score.peekingHistory.slice(0, 6)).toEqual(prefix.peekingHistory);
  });

  it("blocks missing comparisons and rejects duplicate blocks, missing cost, or unmatched rivals", () => {
    const input = fixture(), first = input.blocks[0]!;
    expect(evaluateHundredXScorecard(fixture(0))).toMatchObject({ status: "BLOCKED", L_centropy: null, U_rival: null });
    expect(evaluateHundredXScorecard({ ...input, eligibleRivals: [], blocks: [{ ...first, rivals: {} }] }).blockingReasons)
      .toContain("NO_ELIGIBLE_RIVAL");
    expect(() => evaluateHundredXScorecard({ ...input, blocks: [first, first] })).toThrow("SCORECARD_BLOCK_IDS_INVALID");
    expect(() => evaluateHundredXScorecard({ ...input, blocks: [{ ...first, rivals: {} }] }))
      .toThrow("SCORECARD_INCOMPLETE_MATCHED_BLOCK");
    expect(() => evaluateHundredXScorecard({ ...input, blocks: [{
      ...first, centropy: { ...first.centropy, programmeCost: Number.NaN },
    }] })).toThrow("SCORECARD_INVALID_NUMBER");
  });
});

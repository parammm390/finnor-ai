import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { appendEvidenceAndRecompute } from "./belief-update";
import { budgetAllowsAction, createInformationAction, informationActionFingerprint } from "./information-actions";
import { initialAcquisitionUsage } from "./index";
import { TEST_NOW, testEvidence, testOption, testRequirement, testState } from "./test-support";
import { analyzeUncertainty } from "./uncertainty";

describe("historical evidence and decision bounds", () => {
  // Regression: 697f8e15
  it("reports every exhausted resource and duplicate condition independently at the exact admission boundary", () => {
    const reasons = ["DEADLINE_REACHED", "MAX_ACTIONS_EXCEEDED", "MAX_USER_INTERRUPTION_EXCEEDED", "MAX_LATENCY_EXCEEDED",
      "MAX_COST_EXCEEDED", "DUPLICATE_ACQUISITION_LOOP"];
    const state = testState(), requirement = testRequirement();
    const uncertainty = analyzeUncertainty(state, [requirement])[0]!;
    const number = fc.integer({ min: 1, max: 30_000 });
    fc.assert(fc.property(fc.tuple(number, number, number), ([latency, monetary, tools]) => {
      const ask = createInformationAction(state.scope, uncertainty, testOption("ASK", "CLARIFICATION_REQUEST", "USER_INTENT_OWNER"),
        { cost: { monetaryUnits: monetary, toolUnits: tools }, latency: { expectedMs: latency, maximumMs: latency } });
      for (let mask = 0; mask < 64; mask++) {
        const reached = (bit: number) => (mask & (1 << bit)) !== 0;
        const deadline = new Date(Date.parse(TEST_NOW) + (reached(0) ? 0 : 1)).toISOString();
        const limits = {
          deadline, maxActions: reached(1) ? 0 : 1, maxUserInterruptions: reached(2) ? 0 : 1,
          maxLatencyMs: latency - Number(reached(3)), maxCostUnits: monetary + tools - Number(reached(4)),
        };
        const usage = initialAcquisitionUsage();
        const selectedActionFingerprints = reached(5) ? [informationActionFingerprint(ask)] : [];
        expect(budgetAllowsAction(limits, { ...usage, selectedActionFingerprints }, ask, TEST_NOW))
          .toEqual({ allowed: mask === 0, reasonCodes: reasons.filter((_, bit) => reached(bit)) });
      }
    }), { numRuns: 20 });
  });

  // Regression: 181fbb03 70164f6e
  it("evidence retains its nested value after caller mutation and rejects any revision under the original identity", () => {
    const samples = fc.array(fc.integer(), { minLength: 1, maxLength: 15 });
    fc.assert(fc.property(samples, fc.nat(), (values, salt) => {
      const original = testState();
      const unchanged = { nested: values.map(value => ({ value })) };
      const mutable = structuredClone(unchanged);
      const record = testEvidence({ state: original, id: "fixture-evidence", value: mutable });
      const state = appendEvidenceAndRecompute(original, [record], TEST_NOW);
      const index = salt % values.length;
      mutable.nested[index]!.value++;
      expect(state.evidence[0]?.value).toEqual(unchanged);
      const stored = state.evidence[0]!.value as typeof unchanged;
      expect(Object.isFrozen(stored.nested[index])).toBe(true);
      const same = testEvidence({ state: original, id: record.id, value: unchanged });
      expect(appendEvidenceAndRecompute(state, [same], TEST_NOW).evidence).toEqual(state.evidence);
      for (const collision of [{ ...same, value: mutable }, { ...same, sensitivity: "PII" as const }]) {
        expect(() => appendEvidenceAndRecompute(state, [collision], TEST_NOW)).toThrow(/Immutable evidence id collision/);
      }
    }), { numRuns: 80 });
  });
});

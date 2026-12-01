import { describe, expect, it } from "vitest";
import { advanceEpistemicClock, appendEvidenceAndRecompute, appendEvidenceIncrementally, propositionSemanticFingerprint } from "./belief-update";
import { canonicalJson } from "./source-precedence";
import { requirementResolved } from "./state";
import { TEST_NOW, testDefinition, testEvidence, testRequirement, testState } from "./test-support";
import type { EpistemicState } from "./contracts";

const semantic = (state: EpistemicState) => canonicalJson({
  propositions: state.propositions.map(propositionSemanticFingerprint), canonicalTruth: state.canonicalTruth,
  conflicts: state.conflicts,
  provenance: [...state.provenance].sort((a, b) => a.propositionId.localeCompare(b.propositionId)),
  unknowns: [...state.unknowns].sort((a, b) => a.propositionId.localeCompare(b.propositionId)),
});

describe("evidence visibility clock boundaries", () => {
  it("invalidates selected evidence on expiry and either clock rewind through consequential readiness", () => {
    const initial = testState([testDefinition("root"), { ...testDefinition("ready"), dependencyRefs: ["root"] }]);
    const evidence = { ...testEvidence({ state: initial, id: "expiring", propositionId: "root", value: true, kind: "CANONICAL_DB" }), validTo: "2026-09-01T00:00:00.000Z" };
    const dependent = testEvidence({ state: initial, id: "dependent", propositionId: "ready", value: true, kind: "CANONICAL_DB" });
    const established = appendEvidenceIncrementally(initial, [evidence, dependent], TEST_NOW).state;
    expect(requirementResolved(established, testRequirement("root"))).toBe(true);
    const before = "2026-08-30T23:59:59.999Z";
    for (const time of [
      { validAt: evidence.validTo, knownAt: evidence.validTo },
      { validAt: "2026-09-02T00:00:00.000Z", knownAt: "2026-09-02T00:00:00.000Z" },
      { validAt: TEST_NOW, knownAt: before }, { validAt: before, knownAt: TEST_NOW },
    ]) {
      const next = appendEvidenceIncrementally(established, [], time.knownAt, time);
      const full = appendEvidenceAndRecompute(established, [], time.knownAt, time);
      expect(semantic(next.state)).toBe(semantic(full));
      expect(next.evaluatedPropositionIds).toContain("root");
      expect(requirementResolved(next.state, testRequirement("root"))).toBe(false);
      expect(requirementResolved(next.state, testRequirement("ready"))).toBe(false);
      const restored = appendEvidenceIncrementally(next.state, [], TEST_NOW);
      expect(semantic(restored.state)).toBe(semantic(appendEvidenceAndRecompute(next.state, [], TEST_NOW)));
    }
    expect(requirementResolved(advanceEpistemicClock(established, evidence.validTo), testRequirement("root"))).toBe(false);
  });

  it("reselects remaining evidence when the selected record leaves its valid interval", () => {
    const initial = testState();
    const baseline = testEvidence({ state: initial, id: "baseline", value: "old", kind: "CANONICAL_DB", observedAt: "2026-08-01T00:00:00Z" });
    const expiring = { ...testEvidence({ state: initial, id: "expiring", value: "new", kind: "CANONICAL_DB" }), validTo: "2026-09-01T00:00:00Z" };
    const established = appendEvidenceIncrementally(initial, [baseline, expiring], TEST_NOW).state;
    const next = appendEvidenceIncrementally(established, [], expiring.validTo).state;
    expect(semantic(next)).toBe(semantic(appendEvidenceAndRecompute(established, [], expiring.validTo)));
    expect(next.propositions[0]?.value).toEqual({ kind: "DETERMINISTIC", value: "old" });
    expect(next.provenance[0]?.selectedEvidenceRefs).toEqual([baseline.id]);
  });
});

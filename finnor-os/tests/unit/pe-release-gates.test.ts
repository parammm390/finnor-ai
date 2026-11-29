import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { assessRelease, frozenBaseline, registerRelease, type RegistrationInput, type ResultsInput } from "../../scripts/pe-acceptance/release-gates";

const resources = {
  sourceCut: "cut-v1", authority: "grant-v1", budget: "500 USD", deadlineSeconds: 300,
  staffing: "one expert", difficulty: "complex held-out",
};
const effort = (seconds: number) => ({
  setup: seconds, execution: seconds, review: seconds, repair: seconds, approvals: seconds,
  exceptions: seconds, verification: seconds,
});
const hash = (char: string) => char.repeat(64);

function trial(size: number, capabilities = ["diligence"]) {
  const registration: RegistrationInput = {
    schema: "pe-release-registration-v1",
    runId: "new-unseen-v1", registeredAt: "2026-11-28T10:00:00.000Z",
    heldOutDesignEvidence: hash("a"),
    sampling: "independent-complex-unseen",
    verifierTeam: "independent-audit",
    failurePenaltySeconds: 600,
    capabilities: capabilities.map(id => ({
      id, finnorTeam: "finnor-operators",
      comparator: { team: "expert-operators", tools: "expert + strongest authorized agents", selectionEvidence: hash("b") },
    })),
    strata: capabilities.map(id => ({ id, capability: id, stage: "diligence", role: "associate", operatingModel: "thin sponsor" })),
    assignments: capabilities.flatMap(id => Array.from({ length: size }, (_, index) => ({
      id: `${id}-${index}`, samplingUnit: `${id}-${index}`, stratum: id,
      requestedPredicate: `deliver-verified-adjustments-${id}-${index}`, proofKind: "independent-recomputation", resources,
    }))),
  };
  const { digest } = registerRelease(registration);
  const results: ResultsInput = {
    schema: "pe-release-results-v1",
    registrationDigest: digest, startedAt: "2026-11-29T10:00:00.000Z",
    rows: registration.assignments.flatMap(assignment => (["finnor", "alternative"] as const).map(arm => ({
      assignmentId: assignment.id, arm, resources, intake: "accepted",
      intakeEvidence: { ownerId: "work-owner", lifecycleId: "authorized-work", artifactDigest: hash("c") },
      outcome: "completed", effort: effort(arm === "finnor" ? 1 : 100), timeEvidence: hash("d"),
      proof: {
        assignmentId: assignment.id, arm, requestedPredicate: assignment.requestedPredicate,
        verifierTeam: "independent-audit", blinded: true, kind: "independent-recomputation",
        evidenceDigest: hash("e"), verifiedElapsedSeconds: 100,
      },
    }))),
  };
  return { registration, digest, results };
}

describe("PE release gate", () => {
  it.each([[59, 59, true], [59, 58, false], [200, 196, true], [200, 195, false]])(
    "requires exact one-sided evidence for %i assigned and %i successful",
    (size, successful, passed) => {
      const { registration, digest, results } = trial(size);
      results.rows = results.rows.filter((row, index) => row.arm === "alternative" || index / 2 < successful);
      const report = assessRelease(registration, digest, results);
      expect(report.strata[0]).toMatchObject({
        intake: { successes: successful, assigned: size, passed },
        verified: { successes: successful, assigned: size, passed },
      });
    },
  );

  it("counts receipt-only, refusal, partial, handoff, missing, and self-graded outcomes conservatively", () => {
    const { registration, digest, results } = trial(13);
    const rows = results.rows.filter(row => row.arm === "finnor");
    rows[0]!.intake = "receipt-only";
    rows[0]!.outcome = "partial";
    rows[1]!.intake = "refused";
    rows[1]!.outcome = "unresolved";
    rows[2]!.outcome = "gated-handoff";
    rows[3]!.outcome = "abstained";
    rows[4]!.proof!.verifierTeam = registration.capabilities[0]!.finnorTeam;
    rows[5]!.proof!.requestedPredicate = "other-predicate";
    rows[6]!.proof!.blinded = false;
    delete rows[7]!.proof;
    rows[8]!.proof!.assignmentId = rows[7]!.assignmentId;
    delete rows[9]!.intakeEvidence;
    rows[10]!.proof!.verifiedElapsedSeconds = 301;
    rows[11]!.proof!.verifierTeam = registration.capabilities[0]!.comparator.team;
    results.rows = results.rows.filter(row => row !== rows[12]);
    const report = assessRelease(registration, digest, results);
    expect(report.strata[0]).toMatchObject({
      intake: { successes: 9, assigned: 13 },
      verified: { successes: 1, assigned: 13 },
      verifiedAmongAccepted: { successes: 1, assigned: 9 },
      outcomes: { "gated-handoff": 1, abstained: 1, partial: 1, missing: 1 },
      deadline: { finnor: { successes: 0, assigned: 13 }, alternative: { successes: 13, assigned: 13 } },
    });
    expect(report.capabilities[0]!.humanTime.passed).toBe(false);
    expect(report.passed).toBe(false);
  });

  it("does not credit completed outcomes with independent proof after intake refusal", () => {
    const { registration, digest, results } = trial(1);
    for (const row of results.rows) row.intake = "refused";
    const report = assessRelease(registration, digest, results);
    expect(report.strata[0]).toMatchObject({
      intake: { successes: 0, assigned: 1 },
      verified: { successes: 0, assigned: 1 },
      alternativeVerified: { successes: 0, assigned: 1 },
      deadline: { finnor: { successes: 0 }, alternative: { successes: 0 } },
    });
    expect(report.capabilities[0]!.humanTime.paired.cases).toBe(0);
  });

  it.each(["sourceCut", "authority", "budget", "deadlineSeconds", "staffing", "difficulty"] as const)(
    "rejects a mismatch in %s",
    key => {
      const { registration, digest, results } = trial(1);
      results.rows[1]!.resources = { ...resources, [key]: key === "deadlineSeconds" ? 999 : "changed" };
      expect(() => assessRelease(registration, digest, results)).toThrow(/resources/i);
    },
  );

  it("rejects changed registrations, post-start registration, duplicate units, and unassigned or duplicate rows", () => {
    const { registration, digest, results } = trial(2);
    expect(() => assessRelease({ ...registration, failurePenaltySeconds: 42 }, digest, results)).toThrow(/digest/i);
    expect(() => assessRelease(registration, digest, { ...results, registrationDigest: hash("f") })).toThrow(/digest/i);
    expect(() => assessRelease(registration, digest, { ...results, startedAt: registration.registeredAt })).toThrow(/before/i);
    expect(() => registerRelease({ ...registration, assignments: [registration.assignments[0]!, {
      ...registration.assignments[1]!, samplingUnit: registration.assignments[0]!.samplingUnit,
    }] })).toThrow(/sampling unit/i);
    expect(() => assessRelease(registration, digest, { ...results, rows: [...results.rows, results.rows[0]!] })).toThrow(/duplicate/i);
    expect(() => assessRelease(registration, digest, {
      ...results, rows: [{ ...results.rows[0]!, assignmentId: "outside" }],
    })).toThrow(/unassigned/i);
  });

  it("does not accept a calculation in lieu of the registered proof of external state", () => {
    const { registration, results } = trial(1);
    registration.assignments[0]!.proofKind = "external-after-state";
    const { digest } = registerRelease(registration);
    results.registrationDigest = digest;
    expect(assessRelease(registration, digest, results).strata[0]!.verified.successes).toBe(0);
  });

  it("does not count a proof reused across arms or issued outside the registered verifier team", () => {
    const { registration, digest, results } = trial(1);
    results.rows[0]!.proof!.verifierTeam = "unregistered-verifier";
    results.rows[1]!.proof!.arm = "finnor";
    expect(assessRelease(registration, digest, results).strata[0]).toMatchObject({
      verified: { successes: 0 }, alternativeVerified: { successes: 0 },
    });
  });

  it("passes a qualified run and fails a weak capability despite a strong pooled ratio", () => {
    const { registration, digest, results } = trial(59, ["strong", "weak"]);
    expect(assessRelease(registration, digest, results).passed).toBe(true);
    for (const row of results.rows) {
      if (row.assignmentId.startsWith("weak") && row.arm === "finnor") row.effort = effort(11);
    }
    expect((1 + 11) / (100 + 100)).toBeLessThan(0.1);
    const report = assessRelease(registration, digest, results);
    expect(report.capabilities.map(row => row.humanTime.passed)).toEqual([true, false]);
    expect(report.passed).toBe(false);
  });

  it("includes failed and late time, penalizes failure, and separates the deadline report", () => {
    const { registration, digest, results } = trial(59);
    results.rows[0]!.proof!.verifiedElapsedSeconds = 301;
    results.rows[0]!.effort = effort(10);
    results.rows[2]!.outcome = "partial";
    delete results.rows[2]!.proof;
    results.rows[2]!.effort = effort(1000);
    const report = assessRelease(registration, digest, results);
    expect(report.capabilities[0]!.humanTime).toMatchObject({
      paired: { cases: 58 },
      failureAware: {
        assigned: 59, finnor: { timed: 59, activeSeconds: 7469, failedOrLateSeconds: 7070, penalizedSeconds: 8669 },
      },
      passed: false,
    });
    expect(report.strata[0]).toMatchObject({ verified: { successes: 58 }, deadline: { finnor: { successes: 57 } } });
  });

  it("does not turn unlogged time or a zero comparator denominator into a pass", () => {
    const { registration, digest, results } = trial(59);
    delete results.rows[0]!.timeEvidence;
    for (const row of results.rows) if (row.arm === "alternative") row.effort = effort(0);
    const gate = assessRelease(registration, digest, results).capabilities[0]!.humanTime;
    expect(gate.failureAware.ratio).toBeNull();
    expect(gate.passed).toBe(false);
  });

  it("replays only the digest-pinned historical counts and never includes them in a new run", () => {
    expect(frozenBaseline()).toMatchObject({
      cohort: "historical-frozen-eight-job", passed: false,
      intake: { successes: 2, assigned: 8, passed: false },
      verified: { successes: 0, assigned: 8, passed: false },
      humanTime: null, deadline: null,
    });
    const { registration, digest, results } = trial(59);
    expect(assessRelease(registration, digest, results).strata[0]!.intake.assigned).toBe(59);
  });

  it("replays CRLF historical checkouts without accepting substantive changes", () => {
    const fixture = readFileSync(new URL("../../scripts/pe-acceptance/frozen-eight-job.v1.json", import.meta.url), "utf8");
    const crlf = fixture.replace(/\r?\n/g, "\r\n");
    expect(crlf).toContain("\r\n");
    expect(frozenBaseline(crlf)).toEqual(frozenBaseline());
    expect(() => frozenBaseline(crlf.replace('"accepted": 2', '"accepted": 3'))).toThrow(/digest mismatch/);
  });
});

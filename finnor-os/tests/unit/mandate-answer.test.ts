import { describe, expect, it } from "vitest";
import { answerMandate, type MandateBrief, type MandateEvent } from "../../packages/orchestration/src/mandate-answer";
import { mandateQuestion } from "../../packages/shared-types/src/mandate-question";
import { MissionRevision } from "../../packages/shared-types/src/mission-ports";

const id = (i: number) => "12310000-0000-4000-8000-" + String(i).padStart(12,"0");
const instant = "2025-01-01T00:00:00Z";
const end = "2026-01-01T00:00:00Z";
const ref = (c: string) => ({ id: "economic-record:" + c.repeat(64), contentDigest: c.repeat(64),
  owner: "S7", version: "s7-economic-record-v2" });
const current = MissionRevision.parse({
  version: 1, revision: 4, generation: 1, observedAt: instant, event: "review", ownerId: id(1), evidenceDigest: null,
  mandate: { version: 1, workId: id(2), loopId: id(3), workInputId: id(4), instructionId: id(5), tenantId: id(6),
    acceptedBy: id(1), acceptedAt: instant, wording: "Earn additional profit", root: null,
    intent: { target: "7000", currency: "CAD", metric: "incremental_net_profit", multiple: null, horizon: "rolling_months", months: 12 },
    basis: { companyId: id(7), reportingEntityId: "Business A", perimeter: "A", currency: "CAD", accountingBasis: "accrual", ledger: ref("a") },
    reportingCurrency: "CAD", period: { startAt: instant, endAt: end },
    grant: { controllerDeadline: end, maxActions: 0, maxQueries: 4, maxEstimatedCostMicros: 100, maxSteps: 16 } },
  source: { tenantId: id(6), workId: id(2), loopId: id(3), workInputId: id(4), principalId: id(1), registration: ref("a"), assessment: ref("b") },
  measures: { netProfit: { lower: "-0.000000000001", upper: "0" }, gap: "7000.000000000001", incrementalCosts: null,
    ownerDistributions: null, postings: null, collectedCash: null, projected: null, recognizedGrossBenefit: null, verifiedOperatingProfit: null },
  unknowns: [], proposals: [], selected: [], uncovered: null, bindingConstraint: null, readId: null, pending: [],
  next: { kind: "review", dueAt: end, reason: "Check again.", root: null },
});
const view: MandateBrief = { current, now: new Date("2025-03-10T08:00:00Z"), timezone: "America/New_York", events: [] };

describe("mandate conversation", () => {
  it("does not absorb mixed instructions, unrelated scopes or a new financial objective", () => {
    for (const input of ["Send the revised profit forecast.", "Which decision matters most? Approve it.",
      "What is our cash for this deal?", "Earn CAD 50m additional net profit."]) expect(mandateQuestion(input)).toBeNull();
    expect(mandateQuestion("What blocked us and how much did we earn?")).toBe("clarify");
    expect(mandateQuestion("What changed since yesterday?")).toBe("since");
    expect(mandateQuestion("How do our rivals react?")).toBe("competition");
    expect(mandateQuestion("How much cash and profit did we earn?")).toBe("earnings");
  });

  it("distinguishes loss, zero, unknown and a differently denominated challenge without binary rounding", () => {
    expect(answerMandate(view, "earnings", "")).toContain("CAD -0.000000000001 to CAD 0");
    expect(answerMandate(view, "challenge", "Why CAD 7,000.000000000001?")).toContain("Gap after subtracting");
    expect(answerMandate(view, "challenge", "Why CAD 7k?")).toContain("Original target");
    expect(answerMandate(view, "challenge", "Why EUR 7000?")).not.toContain("Original target");
    expect(answerMandate(view, "challenge", "Why CAD 7,000 million?")).toContain("No current figure");
    expect(answerMandate(view, "challenge", "Why CAD 0?")).toContain("attributed profit boundary");
    const unknown = { ...current, source: null, measures: { ...current.measures, netProfit: null, gap: "7000" } };
    const answer = answerMandate({ ...view, current: unknown }, "earnings", "");
    expect(answer).toContain("profit unverified");
    expect(answer).not.toContain("CAD 0");
    expect(answer).not.toContain(ref("b").id);
  });

  it.each([
    ["2025-03-10T08:00:00Z", "2025-03-09T05:00:00Z"],
    ["2025-11-03T08:00:00Z", "2025-11-02T04:00:00Z"],
  ])("uses local calendar midnight and excludes the future at %s", (now, cutoff) => {
    const ticks = [Date.parse(now) + 1, Date.parse(cutoff), Date.parse(cutoff) - 1];
    const events: MandateEvent[] = ticks.map((time,i) => ({ revision: 3-i, event: "read", at: new Date(time).toISOString(),
      selected: i, assessmentChanged: false, decisionChanged: false }));
    const answer = answerMandate({ ...view, now: new Date(now), events }, "since", "");
    expect(answer).toContain(cutoff.slice(0,10) + " 00:00 America/New_York");
    expect(answer).toContain("1 recorded investigation");
    expect(answer).toContain("Previously 2 options");
    expect(answerMandate({ ...view, events: events.slice(2), now: new Date(now) }, "since", "")).toContain("No new mandate revisions");
  });

  it("gives the same urgent choice as dispatch and separates quote sensitivity from the group counterfactual", () => {
    const first = { key: "A", lever: "Repair", source: "estimate 1", exposure: "workshop", projectedNet: "80",
      cashRequired: "10", experiment: "Measure returns", objections: [],
      allocation: { foregoneNet: "30", alternative: [1], alternativeNet: "120", latestStartAt: end } };
    const selected = MissionRevision.parse({ ...current, readId: id(9), evidenceDigest: "e".repeat(64),
      proposals: [first, { ...first, key: "B", lever: "Delivery", projectedNet: "70", source: "estimate 2",
        allocation: { foregoneNet: "10", alternative: [0,2], alternativeNet: "140", latestStartAt: "2025-03-11T00:00:00Z" } },
        { ...first, key: "C", lever: "Collection", projectedNet: "60", allocation: undefined }],
      selected: ["A","B"], organization: { mode: "pooled", readId: id(9), ownerId: id(1), generation: 1,
        evidenceDigest: "e".repeat(64), reason: "One shared review.", groups: [{ keys: ["A","B"], latestStartAt: "2025-03-11T00:00:00Z",
          fallback: "Reassess", status: "checked", stepId: id(8), exposedNet: "90", substituteNet: "60", substitute: [2],
          findings: [{ key:"A", downside:null, breakEvenBps:null, switchBps:null, nextEvidence:"Inspect"},
            { key:"B", downside:"-30", breakEvenBps:3000, switchBps:9000, nextEvidence:"Check paid invoices" }] }] } });
    const answer = answerMandate({ ...view, current: selected }, "decisions", "");
    expect(answerMandate({ ...view, current: selected }, "decisions", "Why choose Repair?")).toContain("review · Repair");
    expect(answerMandate({ ...view, current: selected }, "decisions", "Why reject Collection?")).toContain("Collection was not selected");
    for (const term of ["review · Delivery", "90% of gross benefit", "CAD -30", "CAD 90 at risk", "forecast of CAD 60", "Check paid invoices"])
      expect(answer).toContain(term);
  });
});

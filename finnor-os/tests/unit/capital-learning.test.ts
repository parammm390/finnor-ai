import { referenceTerms, sensitivity } from "../../packages/shared-types/src/capital-sensitivity";
import { describe, expect, it } from "vitest";
import { parseForecast, type CapitalForecast } from "../../packages/private-equity/src/capital-learning/forecast";
import { resolveObservation, type LedgerRow } from "../../packages/private-equity/src/capital-learning/ledger";
import { review } from "../../packages/private-equity/src/capital-learning/review";
import { replay, type Episode } from "../../packages/private-equity/src/capital-learning/replay";
import { asksForCapitalReview } from "../../packages/shared-types/src/workspace-questions";

const date = (d: number) => "2025-01-" + String(d).padStart(2, "0") + "T00:00:00.000000Z";
const forecast: CapitalForecast = {
  horizon: date(3).replace("000000Z","000Z"), benchmark: "Industry", currency: "USD",
  expectedTargetReturnBps: 150, probabilityTargetBeatsBenchmark: 0.9, lowReturnBps: -100, highReturnBps: 500,
  regime: "stress", risk: "execution", thesis: "Accelerating retention", criticalAssumption: "Durable price increases",
  reversalCondition: "Contract cancellations", competingExplanation: "Sector recovery",
  alternatives: [{ action: "retain_cash", terms: "Demand deposit", expectedReturnBps: 20, downsideBps: 0 }],
};
function row(id: string): LedgerRow {
  return { id, entity: id, kind: "decision", title: id, action: "DECLINE", rationale: "Execution risk",
    decidedAt: date(1), knownAt: date(2), caseId: null, actor: null, authority: null, receipt: null, packet: null,
    earlier: null, versions: null, forecast, outcomes: [{
      id: id+"-result", source: "source", version: "version", knownAt: date(5), validAt: date(3),
      observed: date(4), sourceAsOf: date(4), current: true,
      value: { benchmark: "Industry", currency: "USD", targetReturnBps: 50, benchmarkReturnBps: 100 },
    }] };
}

describe("institutional capital review", () => {
  it("matches a read request precisely and cannot swallow a financial instruction", () => {
    const query = "What have we learned from the last 100 decisions that should fundamentally change how we deploy our next billion dollars?";
    expect(asksForCapitalReview(query)).toBe(true);
    expect(asksForCapitalReview(query+" Wire the money.")).toBe(false);
  });
  it("rejects inverted ranges, impossible beliefs and horizons with hidden precision", () => {
    for (const patch of [{ highReturnBps: 149 }, { probabilityTargetBeatsBenchmark: 1.1 },
      { horizon: "2025-01-03T00:00:00.000001Z" }, { alternatives: [] }, { realizedReturn: 1 }])
      expect(() => parseForecast({ ...forecast, ...patch })).toThrow();
  });
  it("refuses stale, premature, misaligned and competing labels", () => {
    const d = row("a"), result = d.outcomes[0]!;
    expect(resolveObservation(d,date(2)).state).toBe("PENDING");
    expect(resolveObservation({ ...d, knownAt: date(3) },date(5)).state).toBe("UNVERIFIED_CLOCK");
    for (const patch of [{ current: false }, { knownAt: null }, { knownAt: date(6) }, { validAt: date(4) },
      { observed: date(1) }, { sourceAsOf: date(1) }, { value: { ...result.value as object, benchmark: "Cash" } },
      { value: { ...result.value as object, currency: "EUR" } }])
      expect(resolveObservation({ ...d, outcomes: [{ ...result, ...patch }] }, date(5)).state).toBe("UNVERIFIED_BASIS");
    expect(resolveObservation({ ...d, outcomes: [result,result] },date(5)).state).toBe("CONFLICT");
    expect(resolveObservation(d,date(5))).toMatchObject({ state: "OBSERVED", excess: -50, hit: 0 });
  });
  it("keeps unresolved declines in bounds and requires distinct target misses before a probe", () => {
    const a = row("a"), b = row("b"), unknown = { ...row("c"), outcomes: [] };
    const duplicate = { ...b, entity: a.entity };
    expect(review([a,duplicate],date(7)).hypotheses).toHaveLength(0);
    const report = review([a,b,unknown],date(7));
    expect(report.hypotheses[0]).toMatchObject({ cases: ["a","b"], status: "SHADOW_ONLY", possibleRate: [0, 1/3] });
    expect(report.coverage).toMatchObject({ offered: 3, declined: 3, rejectedScored: 2 });
    expect(report.economics.remainingMultiple).toBeNull();
    expect(report.audit.executionAuthorityGranted).toBe(false);
    expect(report.scorecards.live).toBeNull();
  });
  it("retains what an earlier vote knew without treating a later dispute as truth", () => {
    const a = row("a"), b = { ...row("b"), decidedAt: date(6), outcomes: [] };
    const c = { ...b, id: "c", entity: "c", decidedAt: date(8) };
    a.outcomes.push({ ...a.outcomes[0]!, id: "disputed", knownAt: date(7) });
    const audit = review([a,b,c],date(9)).audit;
    expect(audit.rows.map(r => r.history)).toEqual([0,1,0]);
    expect(audit.rows[0]!.result).toBeNull();
    expect(audit.scores.A).toBeNull();
  });
  it("cannot use a same-instant release or a future result and splits before missing labels", () => {
    const tape: Episode[] = [1,2,3,4].map(n => ({ at: date(n), id: String(n), regime:"stress", risk:"pricing",
      p:0.75, result: n === 3 ? null : { known: date(n+1), marginBps: -100 } }));
    const before = replay(tape);
    expect(before.rows.map(r => r.history)).toEqual([0,0,1,2]);
    expect(before.rows[2]!.predictions.C).toBeCloseTo(6/9);
    expect(before.holdout).toBe(2);
    expect(before.scores.A).toMatchObject({ count:1, brier:0.5625, proxy:{ regretBps:100 } });
    tape[3]!.result!.marginBps = 300;
    expect(replay(tape).rows.map(r => r.predictions)).toEqual(before.rows.map(r => r.predictions));
    expect(() => replay([...tape,tape[3]!])).toThrow();
    expect(() => replay(tape.reverse())).toThrow();
  });
});


describe("conditional deal terms", () => {
  it("reproduces a debt waterfall and independently solves the maximum fixed-debt purchase price", () => {
    const result = sensitivity({ terms: { ...referenceTerms, debt: 50, financingBps: 1000, exitPayment: 5, upfront: 2 },
      referenceBps: 2000, competingBps: 1000, years: 1 })!;
    // 120 less 55 debt less 5 deferred payment leaves 60. The next best
    // investment of 52 earns 57.2, giving 2.8 of conditional headroom.
    expect(result.residual).toBeCloseTo(60);
    expect(result.incremental).toBeCloseTo(2.8);
    expect(result.parityPrice).toBeCloseTo(48 + 60/1.1);
    const shock = sensitivity({ terms: { ...referenceTerms, debt: 80, compressionBps: 5000,
      financingBps: 1000, extensionMonths: 12 }, referenceBps: 0, competingBps: 0, years: 1 })!;
    expect(shock.equityReturnBps).toBe(-10000);
    expect(shock.claimsShortfall).toBeCloseTo(46.8);
    expect(shock.parityPrice).toBeNull();
    expect(sensitivity({ terms: { ...referenceTerms, debt: 100 }, referenceBps: 0, competingBps: 0, years: 1 })).toBeNull();
  });
});

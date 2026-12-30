import { icSemanticHash } from "../ic-aggregation";
import type { PeMutationContext } from "../types";
import { readLedger, resolveObservation, withdrawnSignal, type LedgerRow } from "./ledger";
import { replay, type Episode } from "./replay";

const probes = {
  underwriting: "Rebuild the downside case with a second analyst before the next vote.",
  pricing: "Rebid at the downside value and compare the bid with keeping cash.",
  diligence: "Require an independent customer or supplier check before paying for growth.",
  timing: "Compare a deferred entry with an immediate bid using the same horizon.",
  execution: "Stage follow-on capital against a verified operating milestone.",
  financing: "Reprice the refinancing date under simultaneous liquidity stress.",
  negotiation: "Test a contingent payment against the original fixed-price offer.",
};

export function review(rows: LedgerRow[], cut: string) {
  const decisions = rows.map(({ outcomes, ...d }) => ({
    ...d, observation: resolveObservation({ ...d, outcomes }, cut),
  }));
  const seen = new Set<string>();
  const tape: Episode[] = [];
  for (const [index,d] of decisions.entries()) {
    if (!d.forecast || !d.knownAt || seen.has(d.entity)) continue;
    // Count one initial forecast per target, including unresolved cases.
    // Subsequent votes still appear in the ledger and coverage accounting.
    seen.add(d.entity);
    tape.push({ id: d.id, at: d.decidedAt, withdrawn: withdrawnSignal(rows[index]!, cut), p: d.forecast.probabilityTargetBeatsBenchmark,
      regime: d.forecast.regime, risk: d.forecast.risk, result: d.observation.state === "OBSERVED"
        ? { known: d.observation.knownAt, marginBps: d.observation.excess } : null });
  }
  const audit = replay(tape);
  const observations = decisions.flatMap(d => d.forecast && d.observation.state === "OBSERVED" ? [{
    id: d.id, action: d.action, actual: d.observation.hit, margin: d.observation.excess,
    p: d.forecast.probabilityTargetBeatsBenchmark, risk: d.forecast.risk,
    outside: d.observation.targetReturnBps < d.forecast.lowReturnBps || d.observation.targetReturnBps > d.forecast.highReturnBps,
  }] : []);
  const scored = observations.length;
  const declined = decisions.filter(d => d.action === "DECLINE" || d.kind === "screen");
  const rejectedWinners = observations.filter(o => o.action === "DECLINE" && o.actual);
  const hypotheses = Object.entries(probes).flatMap(([risk, change]) => {
    const group = tape.filter(r => r.risk === risk);
    const known = group.filter(r => r.result);
    const misses = known.filter(r => r.p >= 0.8 && r.result!.marginBps <= 0);
    if (misses.length < 2) return [];
    const hits = known.filter(r => r.result!.marginBps > 0).length;
    const meanForecast = known.reduce((n, r) => n + r.p, 0) / known.length;
    // Partial identification: assign every missing label first to a loss,
    // then to a win. This is a sensitivity bound, not a confidence interval.
    return [{ risk, change, cases: misses.map(r => r.id), meanForecast, observedRate: hits/known.length,
      possibleRate: [hits/group.length, (hits+group.length-known.length)/group.length],
      proposedProbability: (8*meanForecast+hits)/(8+known.length), status: "SHADOW_ONLY" as const }];
  });
  const reasons = decisions.reduce<Record<string, number>>((counts, d) => {
    counts[d.observation.state] = (counts[d.observation.state] ?? 0) + 1;
    return counts;
  }, {});
  const first = hypotheses[0];
  const recommendation = first
    ? `Test a change in ${first.risk} before the next commitment. ${first.change} ${first.cases.length} distinct targets missed despite at least 80% confidence.`
    : rejectedWinners.length
      ? `Reopen the screening rationale for ${rejectedWinners.length} declined target(s) that beat their benchmark. Purchase terms and ownership effects remain unknown.`
      : scored === 0 ? "There is no scored basis for changing deployment. Record forecasts when finalizing decisions and match later target returns to the frozen benchmark."
        : "The observed sample does not establish a repeatable change in allocation. Keep the current mandate and compare new forecasts in shadow.";
  return {
    cut, digest: icSemanticHash({ decisions, protocol: audit.protocol }), recommendation,
    coverage: { offered: decisions.length, declined: declined.length, scored, states: reasons,
      rejectedScored: observations.filter(o => o.action === "DECLINE").length,
      rejectedWinners: rejectedWinners.map(o => o.id), outsideRange: observations.filter(o => o.outside).map(o => o.id) },
    decisions, hypotheses, audit,
    scorecards: { historical: { source: "RECORDED_DECISIONS", matched: scored }, controlled: null, shadow: null, live: null },
    economics: { targetMultiple: 100, verifiedMultiple: null, remainingMultiple: null,
      blockers: ["Matched finance-approved baseline", "Attributable realized value with reversals", "Complete operating cost in both periods"] },
  };
}
export type Review = ReturnType<typeof review>;
export async function readReview(ctx: PeMutationContext, asOf?: string) {
  const history = await readLedger(ctx, asOf);
  return review(history.rows, history.cut);
}

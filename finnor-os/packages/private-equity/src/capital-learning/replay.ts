// The only inputs to a policy are the current features and already released
// observations. No IDs, future returns, final holdings or progress callbacks.
export interface Features {
  p: number;
  regime: string;
  risk: string;
}
export interface Episode extends Features {
  id: string;
  at: string;
  result: { known: string; marginBps: number } | null;
  withdrawn?: { known: string; marginBps: number; until: string };
}
export const protocol = Object.freeze({
  version: "capital-replay-1", memory: 256, priorMass: 8, bins: 5,
  developmentFraction: 0.5, minHoldout: 30, minGain: 0.005, alpha: 0.05,
  tailFraction: 0.05, maxPeriods: 2000, maxRegimeDamage: 0.02,
  promotion: "DISABLED" as const,
});
type Released = Features & { y: number; bin: number };
const bin = (p: number) => Math.min(protocol.bins - 1, Math.floor(p * protocol.bins));
const avg = (xs: number[]) => xs.reduce((s, x) => s + x, 0) / xs.length;
const posterior = (p: number, rows: Released[]) =>
  (protocol.priorMass * p + rows.reduce((s, r) => s + r.y, 0)) / (protocol.priorMass + rows.length);

function forecasts(x: Features, history: Released[]) {
  const band = history.filter(h => h.bin === bin(x.p));
  const local = band.filter(h => h.regime === x.regime);
  const matched = local.filter(h => h.risk === x.risk);
  // A is the as-recorded forecast. B applies a fixed prior/base-rate rule.
  // C shrinks sparse conditional experience toward the original judgment.
  // D is an independent rolling empirical benchmark with Laplace smoothing.
  const recent = history.slice(-24);
  return {
    A: x.p, B: posterior(x.p, history), C: posterior(x.p, matched),
    D: (1 + recent.reduce((s, h) => s + h.y, 0)) / (recent.length + 2),
    withoutRisk: posterior(x.p, local), withoutRegimeAndRisk: posterior(x.p, band),
  };
}
type Arm = keyof ReturnType<typeof forecasts>;
type Scored = { id: string; regime: string; risk: string; p: number; y: number; margin: number };
const arms: Arm[] = ["A", "B", "C", "D", "withoutRisk", "withoutRegimeAndRisk"];
const loss = (r: Scored) => (r.p - r.y) ** 2;

function score(rows: Scored[]) {
  if (!rows.length) return null;
  const taken = rows.map(r => r.p > 0.5 ? r.margin : 0);
  const tail = [...taken].sort((a,b) => a - b).slice(0, Math.ceil(rows.length * protocol.tailFraction));
  let repeated = 0;
  const priorFailures = new Set<string>();
  const bins = Array.from({ length: protocol.bins }, (_, i) => rows.filter(r => bin(r.p) === i));
  const brier = avg(rows.map(loss));
  // Independent identity y²=y catches aggregation / denominator drift.
  const check = avg(rows.map(r => r.p*r.p + r.y*(1-2*r.p)));
  if (Math.abs(check - brier) > 1e-10) throw new Error("Forecast score failed recomputation");
  for (const r of rows) {
    if (Math.abs(r.p - r.y) < 0.8) continue;
    const key = JSON.stringify([r.regime, r.risk, r.y]);
    if (priorFailures.has(key)) repeated++;
    priorFailures.add(key);
  }
  const deployed = rows.filter(r => r.p > 0.5).length;
  const downside = Math.sqrt(avg(taken.map(t => Math.min(t, 0) ** 2)));
  const half = Math.floor(rows.length / 2);
  return {
    count: rows.length, brier, meanBias: avg(rows.map(r => r.p-r.y)),
    calibrationError: bins.reduce((sum, group) => sum + Math.abs(group.reduce((s, r) => s+r.p-r.y,0)),0) / rows.length,
    repeatedHighConfidenceErrors: repeated,
    // One unit versus retaining the benchmark. This is an observable proxy,
    // never an imputation of acquisition returns or causal intervention value.
    proxy: { meanMarginBps: avg(taken), downsideRmsBps: downside, worstFivePercentBps: avg(tail),
      regretBps: avg(rows.map((r,i) => Math.max(0,r.margin)-taken[i]!)),
      deployed, marginPerDeployedUnitBps: deployed ? taken.reduce((s,x) => s+x,0)/deployed : null,
      downsideAdjusted: downside > 0 ? avg(taken)/downside : null },
    secondHalfLossChange: half ? avg(rows.slice(half).map(loss)) - avg(rows.slice(0,half).map(loss)) : null,
  };
}

export function replay(input: readonly Episode[]) {
  if (input.length > protocol.maxPeriods || new Set(input.map(x => x.id)).size !== input.length)
    throw new Error("Invalid replay census");
  let prior = "";
  const rows = input.map((item, i) => {
    if (!item.at || prior > item.at || !(item.p >= 0 && item.p <= 1)
        || item.withdrawn && (item.result || item.withdrawn.known <= item.at || item.withdrawn.known >= item.withdrawn.until
          || !Number.isSafeInteger(item.withdrawn.marginBps))
        || item.result && (item.result.known <= item.at || !Number.isSafeInteger(item.result.marginBps)))
      throw new Error("Invalid chronological record");
    prior = item.at;
    const visible = input.slice(Math.max(0, i-protocol.memory), i).flatMap<Released>(h => {
      const signal = h.result ?? (h.withdrawn && item.at <= h.withdrawn.until ? h.withdrawn : null);
      return signal && signal.known < item.at
        ? [{ p: h.p, bin: bin(h.p), regime: h.regime, risk: h.risk, y: Number(signal.marginBps > 0) }] : [];
    });
    const { p, risk, regime } = item;
    return { ...item, history: visible.length, predictions: forecasts({ p, risk, regime }, visible) };
  });
  // Split the offered population before filtering unresolved outcomes.
  const split = Math.floor(input.length * protocol.developmentFraction);
  const holdout = rows.slice(split);
  const scored = (arm: Arm) => holdout.flatMap<Scored>(r => r.result ? [{
    id: r.id, p: r.predictions[arm], risk: r.risk, regime: r.regime,
    y: Number(r.result.marginBps > 0), margin: r.result.marginBps,
  }] : []);
  const measures = (subset?: string) => Object.fromEntries(arms.map(arm =>
    [arm, score(scored(arm).filter(r => !subset || r.regime === subset))])) as Record<Arm, ReturnType<typeof score>>;
  const scores = measures();
  const regimes = [...new Set(holdout.map(r => r.regime))].map(regime => ({ regime, scores: measures(regime) }));
  const comparison = (arm: Exclude<Arm, "A">) => {
    const base = scored("A"), candidate = scored(arm);
    if (!base.length) return { arm, verdict: "UNSCORED" as const, gain: null };
    const gain = avg(base.map((r,i) => loss(r) - loss(candidate[i]!)));
    // Union bound across the entire fixed family, one terminal look. A
    // bounded paired difference lies in [-1,1]. No iid claim for deal data.
    const radius = Math.sqrt(2 * Math.log(2 * (arms.length-1) / protocol.alpha) / base.length);
    const regression = regimes.some(g => g.scores[arm] && g.scores.A
      && g.scores[arm]!.brier > g.scores.A.brier + protocol.maxRegimeDamage);
    const worseTail = scores[arm]!.proxy.worstFivePercentBps < scores.A!.proxy.worstFivePercentBps;
    const worseRegret = scores[arm]!.proxy.regretBps > scores.A!.proxy.regretBps;
    const verdict = regression || worseTail || worseRegret || gain <= 0 ? "REJECT"
      : gain-radius < protocol.minGain || base.length < protocol.minHoldout || base.length !== holdout.length
        ? "INCONCLUSIVE" : "INDEPENDENT_REVIEW_REQUIRED";
    return { arm, verdict, gain, simultaneousLowerBoundIfIndependent: gain-radius, regression, worseTail, worseRegret };
  };
  return { protocol, offered: input.length, holdout: holdout.length, scores, regimes,
    learningVsInformation: scores.B && scores.C ? scores.B.brier - scores.C.brier : null,
    comparisons: [comparison("B"), comparison("C"), comparison("D"), comparison("withoutRisk"), comparison("withoutRegimeAndRisk")],
    rows, economicCredit: null, executionAuthorityGranted: false as const };
}

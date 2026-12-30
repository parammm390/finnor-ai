import { add, cmp, div, max, min, mul, pow, sub, round } from "@finnor/underwriting";
import { z } from "zod";
import { valueInformation } from "./information";

export const money = z.string().regex(/^(?:0|[1-9]\d{0,15})(?:\.\d{1,4})?$/);
const positive = money.refine(x => /[1-9]/.test(x));
const multiple = z.string().regex(/^(?:0|[1-9]\d?)(?:\.\d{1,4})?$/);
const bps = z.number().int().min(0).max(10000);
const year = z.number().int().min(1).max(3);
const regime = z.strictObject({
  name: z.string().trim().min(1).max(60), weightBps: bps.min(1), startYear: year,
  churnBps: bps, competitionBps: bps, spreadBps: bps, claim: money, exitCut: multiple,
});
type Regime = z.infer<typeof regime>;
const axes = ["churnBps", "competitionBps", "spreadBps", "claim", "exitCut"] as const;
export const modelSchema = z.strictObject({
  cohorts: z.array(z.strictObject({ sales: positive, retentionBps: bps })).min(1).max(12),
  priceBps: bps, priceResponseBps: z.number().int().min(0).max(50000), newSales: money,
  grossMarginBps: bps, fixedCosts: money, workingCapitalBps: bps, capex: money, taxBps: bps,
  ask: positive, cash: money, minCash: money, debt: money, interestBps: bps, maturityYear: year,
  maxLeverage: multiple, refinanceMultiple: multiple, exitMultiple: multiple, alternativeBps: bps,
  failureRecoveryBps: bps, budget: money,
  regimes: z.array(regime).min(2).max(6),
  tests: z.array(z.strictObject({
    question: z.string().trim().min(1).max(160), cost: money, positiveBps: z.array(bps).min(2).max(6),
  })).max(12),
}).superRefine((m, ctx) => {
  const fail = (message: string) => ctx.addIssue({ code: "custom", message });
  if (new Set(m.regimes.map(r => r.name)).size !== m.regimes.length ||
    m.regimes.reduce((n, r) => n + r.weightBps, 0) !== 10000 ||
    axes.some(k => Number(m.regimes[0]?.[k]) !== 0)) fail("Start with an unshocked case and use distinct states totaling 10,000 bp.");
  if (m.tests.some(t => t.positiveBps.length !== m.regimes.length)) fail("Supply a signal likelihood for every state.");
  if (money.safeParse(m.ask).success && money.safeParse(m.debt).success && cmp(m.ask, m.debt) <= 0)
    fail("Entry value must exceed acquisition debt.");
});
export type Model = z.infer<typeof modelSchema>;
const rate = (bp: number) => mul(String(bp), "0.0001");
const equity = (m: Model) => add(sub(m.ask, m.debt), m.cash);
const hurdle = (m: Model) => pow(add("1", rate(m.alternativeBps)), "3");

/** Constant annual spend supports new bookings. One entry price reset, persistent
 * commercial pressure, one legal payment, bullet maturity, then equity exit. */
function project(m: Model, r: Regime) {
  let cohorts = m.cohorts.map(c => c.sales);
  let prior = add(...cohorts);
  let debt = m.debt, cash = m.cash;
  let failure: string | null = cmp(cash, m.minCash) < 0 ? "Opening liquidity" : null;
  const response = mul(rate(m.priceBps), rate(m.priceResponseBps));
  const years = [];
  for (let t = 1; t <= 3; t++) {
    const active = t >= r.startYear;
    const competition = rate(active ? r.competitionBps : 0);
    const churn = rate(active ? r.churnBps : 0);
    const price = t === 1 ? add("1", rate(m.priceBps)) : "1";
    // New vintages renew at the final cohort's stated rate, beginning next year.
    cohorts = cohorts.map((v, i) => {
      const renewal = rate(m.cohorts[Math.min(i, m.cohorts.length - 1)]!.retentionBps);
      return mul(v, price, max("0", sub(renewal, add(churn, t === 1 ? response : "0"))));
    });
    const newSales = mul(m.newSales, max("0", sub("1", add(response, competition))));
    cohorts.push(newSales);
    const revenue = add(...cohorts);
    const ebitda = sub(mul(revenue, rate(m.grossMarginBps)), m.fixedCosts);
    const interest = mul(debt, rate(m.interestBps + (active ? r.spreadBps : 0)));
    const taxes = mul(max("0", sub(ebitda, interest)), rate(m.taxBps));
    const wcChange = mul(sub(revenue, prior), rate(m.workingCapitalBps));
    const claim = t === r.startYear ? r.claim : "0";
    const capacity = mul(max("0", ebitda), m.maxLeverage);
    const paydown = t === m.maturityYear ? max("0", sub(debt, mul(max("0", ebitda), m.refinanceMultiple))) : "0";
    const beforeRefi = sub(add(cash, ebitda), add(interest, taxes, wcChange, m.capex, claim));
    cash = sub(beforeRefi, paydown);
    debt = sub(debt, paydown);
    const headroom = sub(capacity, debt);
    const breach = cmp(beforeRefi, m.minCash) < 0 ? "liquidity" :
      cmp(cash, m.minCash) < 0 ? "refinancing" : cmp(headroom, "0") < 0 ? "covenant" : null;
    if (breach) failure ??= `Year ${t} ${breach}`;
    years.push({ year: t, cohorts, revenue, newSales, ebitda, interest, taxes, wcChange, claim, paydown, cash, debt, capacity, headroom });
    prior = revenue;
  }
  const last = years[2]!;
  const exitEv = mul(max("0", last.ebitda), max("0", sub(m.exitMultiple, r.exitCut)));
  // Any breach locks the assumed recovery. Later model years are diagnostic only.
  const exitEquity = failure ? mul(equity(m), rate(m.failureRecoveryBps)) : max("0", sub(add(exitEv, cash), debt));
  return { name: r.name, weightBps: r.weightBps, years, failure, exitEv, exitEquity,
    npv: sub(div(exitEquity, hurdle(m)), equity(m)) };
}

type Path = ReturnType<typeof project>;
/** Separately reconcile from the opening capital stack and cumulative operations.
 * Debt paydown cancels out of net debt. Never rely on the sign of a rounded return. */
function verify(m: Model, r: Regime, path: Path) {
  const sum = (key: "ebitda" | "interest" | "taxes" | "claim") => add(...path.years.map(y => y[key]));
  const final = path.years[2]!;
  const initialRevenue = add(...m.cohorts.map(c => c.sales));
  const uses = add(sum("taxes"), sum("interest"), sum("claim"), mul("3", m.capex),
    mul(rate(m.workingCapitalBps), sub(final.revenue, initialRevenue)));
  const net = sub(add(m.cash, sum("ebitda")), add(m.debt, uses));
  const value = mul(max("0", sub(m.exitMultiple, r.exitCut)), max("0", sub(
    mul(add(...final.cohorts), rate(m.grossMarginBps)), m.fixedCosts)));
  const recovered = path.failure ? mul(rate(m.failureRecoveryBps), equity(m)) : max("0", add(net, value));
  const close = (a: string, b: string) => cmp(max(sub(a,b), sub(b,a)), "0.00000001") <= 0;
  if (!close(sub(final.cash, final.debt), net) || !close(recovered, path.exitEquity))
    throw Error("Capital reconciliation failed");
}

function reverse(m: Model, paths: Path[], signal?: AbortSignal) {
  const breakOf = (p: Path) => p.failure ?? (cmp(p.npv, "0") < 0 ? "Below alternative" : null);
  const initial = breakOf(paths[0]!);
  if (initial) return { distance: 0, shocks: [] as string[], failure: initial, state: paths[0]!.name, tested: 1 };
  // Search only within one declared joint envelope at a time. No synthetic
  // probabilities or cross-regime combinations. Distance = sum of shock fractions.
  const grid = m.regimes.slice(1).flatMap(state => {
    const active = axes.filter(axis => Number(state[axis]) !== 0);
    return Array.from({ length: 3 ** active.length - 1 }, (_, k) => {
      const shifts = active.map((key, i) => ({ key, fraction: (Math.floor((k + 1) / 3 ** i) % 3) / 2 }))
        .filter(x => x.fraction > 0);
      return { state, shifts, distance: shifts.reduce((s, x) => s + x.fraction, 0) };
    });
  }).sort((a, b) => a.distance - b.distance || a.shifts.length - b.shifts.length);
  let tested = 1;
  for (const { state, shifts, distance } of grid) {
    signal?.throwIfAborted();
    const r = { ...state, churnBps: 0, competitionBps: 0, spreadBps: 0, claim: "0", exitCut: "0" };
    const shocks = shifts.map(({ key, fraction }) => {
      const amount = mul(String(state[key]), String(fraction));
      if (key === "claim" || key === "exitCut") r[key] = amount;
      else r[key] = Number(amount);
      const label = { churnBps: "Added churn", competitionBps: "Lost bookings", spreadBps: "Rate increase",
        claim: "Cash payment", exitCut: "Exit multiple cut" }[key];
      return label + " " + (key === "claim" ? "$" + amount : amount + (key === "exitCut" ? "×" : " bp"));
    });
    const p = project(m, r);
    tested++;
    const failure = breakOf(p);
    if (failure) {
      verify(m, r, p);
      return { distance, shocks, failure, state: state.name, tested };
    }
  }
  return null;
}

export function analyzeModel(m: Model, signal?: AbortSignal) {
  const paths = m.regimes.map(r => {
    const p = project(m, r);
    verify(m, r, p);
    return p;
  });
  const tests = valueInformation(paths, m.tests, m.budget);
  const expectedNpv = add(...paths.map(p => mul(rate(p.weightBps), p.npv)));
  const breakPoint = reverse(m, paths, signal);
  const worst = paths.reduce((a,b) => cmp(a.npv, b.npv) <= 0 ? a : b);
  const best = paths.reduce((a,b) => cmp(a.npv, b.npv) >= 0 ? a : b);
  // Downside attribution holds the other supplied shocks in place.
  // These are interventions on the equations, not empirical causal estimates.
  const stress = m.regimes.find(r => r.name === worst.name)!;
  const sensitivity = axes.filter(key => Number(stress[key]) !== 0).map(key => {
    const state = { ...stress, [key]: typeof stress[key] === "string" ? "0" : 0 };
    const alternative = project(m, state);
    verify(m, state, alternative);
    return { omitted: key, npvChange: round(sub(alternative.npv, worst.npv), 4), remainingFailure: alternative.failure };
  });
  const check = tests.find(t => t.eligible);
  const decision = cmp(best.npv, "0") <= 0 ? "Reject current terms" : check ? "Investigate" :
    cmp(expectedNpv, "0") <= 0 || breakPoint ? "Negotiate" : "Review with committee";
  const next = decision === "Reject current terms" ? "Reopen only on lower entry terms or verified improvement in sustainable cash generation." :
    check ? check.question : decision === "Negotiate" ? "Seek a price reduction or binding downside protection and rerun the stressed case." :
      "Send the assumptions and break tests for independent committee review.";
  const survivors = paths.filter(p => !p.failure);
  const recovery = add(...paths.filter(p => p.failure).map(p => mul(rate(p.weightBps), rate(m.failureRecoveryBps))));
  const pv = div(add(...survivors.map(p => mul(rate(p.weightBps), p.exitEquity))), hurdle(m));
  const slope = sub("1", div(recovery, hurdle(m)));
  const priceLimit = cmp(slope, "0") > 0 && survivors.length ? sub(add(div(pv, slope), m.debt), m.cash) : null;
  return { decision, next, paths, tests, expectedNpv, priceLimit, breakPoint, sensitivity, worst: worst.name, best: best.name,
    openingEquity: equity(m), alternativeProceeds: mul(equity(m), hurdle(m)),
    downside: min("0", worst.npv), inputs: m };
}

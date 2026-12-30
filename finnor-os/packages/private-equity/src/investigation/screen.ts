import { cmp, sub } from "@finnor/underwriting";
import { exactBinary } from "../evidence-execution/exact";
import calibration from "./cash-calibration.json";
import type { Facts, Reconciled, Metric } from "./evidence";

function difference(a?: string, b?: string) {
  if (a === undefined || b === undefined) return null;
  const delta = sub(a,b);
  if (exactBinary("add", delta, b) !== exactBinary("add", a, "0")) throw Error("Statement bridge failed");
  return delta;
}

// This is a historical cash-sign screen. No issuer ID, signal from a later
// filing, PE loss, fraud inference or investment action enters the fit.
export function screen(f: Facts) {
  const cashGap = difference(f.netIncome, f.operatingCash);
  const wc = difference(f.currentAssets, f.currentLiabilities);
  const fundingGap = difference(f.dueWithinYear, f.cash);
  const growth = difference(f.sales, f.priorSales);
  let probability: number | null = null;
  if (f.assets && cmp(f.assets, "0") > 0 && f.liabilities && cashGap !== null && wc !== null) {
    // Number is confined to statistical features. Monetary comparisons remain decimal.
    const assets = Number(f.assets);
    const c = Number(f.operatingCash), n = Number(f.netIncome);
    const features = [c, n, Number(wc), Number(f.liabilities), Number(cashGap)]
      .map(x => Math.max(-2, Math.min(2, x / assets)))
      .concat([Number(c < 0), Number(n < 0), Number(Number(wc) < 0), Math.log10(assets)]);
    const logOdds = features.reduce((sum, x, i) => sum + x * calibration.coefficients[i]!, calibration.intercept);
    probability = 1 / (1 + Math.exp(-logOdds));
  }
  return { cashGap, wc, fundingGap, growth, probability };
}

export type Hypothesis = {
  id: string; claim: string; dependsOn: string[]; status: "missing" | "conflict" | "adverse" | "supported";
  supporting: string[]; opposing: string[]; uncertainty: string; materiality: string; falsify: string;
};
export function hypotheses(r: Reconciled, result: ReturnType<typeof screen>) {
  const graph: Hypothesis[] = [];
  function test(id: string, claim: string, keys: Metric[], compare: (data: Required<Facts>) => boolean,
    materiality: string, falsify: string, dependsOn: string[] = []) {
    const conflict = keys.some(k => r.conflicts.includes(k));
    const missing = keys.filter(k => r.facts[k] === undefined);
    const ok = !missing.length && compare(r.facts as Required<Facts>);
    const status = conflict ? "conflict" : missing.length ? "missing" : ok ? "supported" : "adverse";
    const sources = r.evidence.filter(e => keys.includes(e.metric));
    const refs = sources.flatMap(e => e.claims.map(c => c.ref + " · " + e.metric + " " + c.value));
    const supporting: string[] = [], opposing: string[] = [];
    if (conflict) {
      // Evaluate each complete version on its own terms. Do not combine a
      // disputed numerator with a convenient denominator from another exhibit.
      const byRef = new Map<string,Facts>();
      for (const e of sources) for (const c of e.claims)
        byRef.set(c.ref, { ...byRef.get(c.ref), [e.metric]: c.value });
      for (const [ref, data] of byRef) if (keys.every(k => data[k] !== undefined))
        (compare(data as Required<Facts>) ? supporting : opposing).push(ref);
    } else if (!missing.length) (ok ? supporting : opposing).push(...refs);
    graph.push({ id, claim, dependsOn, status, supporting, opposing, materiality, falsify,
      uncertainty: conflict ? "Definitions or values disagree." : missing.length ? "Missing " + missing.join(", ") :
        "Reported or assumed values only. Independent confirmation remains open." });
  }
  test("conversion", "Operations generate positive cash", ["operatingCash"], f => cmp(f.operatingCash, "0") > 0,
    "Cash available for service and reinvestment", "Rebuild operating cash from bank settlements and the cash-flow statement.");
  test("quality", "Operating cash covers reported profit", ["operatingCash","netIncome"],
    f => cmp(f.operatingCash,f.netIncome) >= 0, "Profit less operating cash in USD " + (result.cashGap ?? "unknown"),
    "Trace period-end sales to deliveries, subsequent receipts, returns and manual journals.", ["conversion"]);
  test("liquidity", "Current assets cover current liabilities", ["currentAssets","currentLiabilities"],
    f => cmp(f.currentAssets,f.currentLiabilities) >= 0, "Working capital in USD " + (result.wc ?? "unknown"),
    "Age receivables, test collections and reconcile the vendor due-date schedule.");
  test("maturity", "Cash covers debt due within a year", ["cash","dueWithinYear"],
    f => cmp(f.cash,f.dueWithinYear) >= 0, "Due less cash in USD " + (result.fundingGap ?? "unknown"),
    "Obtain lender payoff letters, restricted cash detail and committed refinancing terms.", ["liquidity","conversion"]);
  test("growth", "Growing sales are accompanied by positive cash", ["sales","priorSales","operatingCash"],
    f => cmp(f.sales,f.priorSales) > 0 && cmp(f.operatingCash,"0") > 0, "Sales change in USD " + (result.growth ?? "unknown"),
    "Bridge volume, price and churn by cohort to invoices and cash.", ["conversion"]);
  test("customer", "Largest customer is below the 20% review threshold", ["sales","topCustomerSales"],
    f => cmp(f.topCustomerSales, exactBinary("multiply", f.sales, "0.2")) < 0, "Largest account sales in USD " + (r.facts.topCustomerSales ?? "unknown"),
    "Verify common ownership, renewal date, termination rights and collections directly with the customer.");
  test("claims", "No disputed payment is reported", ["disputedClaim"], f => cmp(f.disputedClaim,"0") === 0,
    "Disputed USD " + (r.facts.disputedClaim ?? "unknown"), "Reconcile counsel confirmations to reserves, guarantees and side letters.");
  return graph;
}

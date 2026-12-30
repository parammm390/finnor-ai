import { add, cmp, div, max, mul, sub } from "@finnor/underwriting";

export type Check = { question: string; cost: string; positiveBps: number[] };
type Outcome = { weightBps: number; npv: string };
const weighted = (row: Outcome) => mul(row.npv, String(row.weightBps), "0.0001");

/** Binary signal, two actions (invest or take the alternative). Use unnormalized
 * joint payoffs: impossible signals then contribute zero without dividing by zero. */
export function valueInformation(states: Outcome[], checks: Check[], budget: string) {
  const now = add(...states.map(weighted));
  return checks.map(check => {
    const yes = add(...states.map((s, i) => mul(weighted(s), String(check.positiveBps[i]), "0.0001")));
    const no = sub(now, yes);
    const gross = sub(add(max("0", yes), max("0", no)), max("0", now));
    const net = sub(gross, check.cost);
    const probability = add(...states.map((s, i) => mul(String(s.weightBps), String(check.positiveBps[i]), "0.00000001")));
    const action = (joint: string, mass: string) => cmp(mass, "0") === 0 ? "Impossible" :
      cmp(joint, "0") > 0 ? "Review entry" : "Prefer alternative";
    const posterior = (positive: boolean) => {
      const mass = positive ? probability : sub("1", probability);
      if (cmp(mass, "0") === 0) return null;
      const weights = states.map((s,i) => {
        const likelihood = positive ? check.positiveBps[i]! : 10000 - check.positiveBps[i]!;
        return div(mul(String(s.weightBps), String(likelihood), "0.00000001"), mass);
      });
      return { weights, expectedNpv: div(positive ? yes : no, mass) };
    };
    return {
      ...check, gross, net, probability, ifPositive: posterior(true), ifNegative: posterior(false),
      eligible: cmp(check.cost, budget) <= 0 && cmp(net, "0") > 0,
      positive: action(yes, probability), negative: action(no, sub("1", probability)),
      netPerDollar: cmp(check.cost, "0") === 0 ? null : div(net, check.cost),
    };
  }).sort((a, b) => Number(b.eligible) - Number(a.eligible)
    || cmp(b.net, a.net) || cmp(a.cost, b.cost) || a.question.localeCompare(b.question));
}

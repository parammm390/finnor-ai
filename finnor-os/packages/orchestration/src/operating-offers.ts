import { z } from "zod";

// Parallel assignment is not a pair of outcomes on the same subject.
// Each arm must include the non-buyers and the control must be untreated.
// All money is in USD cents. Cells, eligibility and bounds precede outcomes.
const id = z.string().regex(/^[a-zA-Z0-9_-]{1,32}$/);
const units = z.number().int().min(0).max(1_000_000);
const arm = z.strictObject({ n: z.number().int().min(2).max(10_000_000),
  total: z.number().int().min(-1e13).max(1e13) });
const cell = z.strictObject({ key: id, arms: z.tuple([arm, arm, arm]) });
const outcomes = z.strictObject({
  kind: z.literal("parallel-randomized"), cohort: id,
  population: z.number().int().positive().max(10_000_000),
  cells: z.array(cell).min(1).max(24),
});
const limits = z.strictObject({
  unit: z.literal("USD"), offers: z.tuple([id, id]), capacity: units.positive(),
  lower: z.number().int().min(-1_000_000).max(0), upper: units.positive(),
  days: z.number().int().min(1).max(366),
  outcome: z.discriminatedUnion("basis", [
    z.strictObject({ basis: z.literal("spend") }),
    z.strictObject({ basis: z.literal("contribution"), contactCost: units,
      fixedCost: z.number().int().nonnegative().max(1e12) }),
  ]),
}).refine(t => t.offers[0] !== t.offers[1] && (t.outcome.basis !== "spend" || t.lower === 0));
type Panel = z.infer<typeof outcomes>;
type Terms = z.infer<typeof limits>;
type Cell = Panel["cells"][number];
type Mix = [number, number, number];
type Plan = { key: string; mix: Mix }[];

const sum = (v: number[]) => v.reduce((a, b) => a + b, 0);
const volume = (c: Cell) => sum(c.arms.map(a => a.n));
function readPanel(t: Terms, raw: unknown) {
  const result = outcomes.safeParse(raw);
  if (!result.success) return null;
  const p = result.data;
  if (new Set(p.cells.map(c => c.key)).size !== p.cells.length ||
      p.population !== sum(p.cells.map(volume)) ||
      p.cells.some(c => c.arms.some(a => a.total < t.lower * a.n || a.total > t.upper * a.n))) return null;
  p.cells.sort((a,b) => a.key < b.key ? -1 : a.key > b.key ? 1 : 0);
  return p;
}
function cost(t: Terms, plan: Plan) {
  const v = t.outcome;
  const touches = sum(plan.map(c => c.mix[1] + c.mix[2]));
  return v.basis === "spend" || !touches ? 0 : v.fixedCost + touches * v.contactCost;
}

/** A fixed number of interchangeable contact slots. Rank the difference
 * from no action, not the observed size of an order. A partial cell means
 * uniform selection within the cell. No recipient or dispatch rights here. */
export function designOfferTest(terms: unknown, history: unknown) {
  const parsed = limits.safeParse(terms);
  if (!parsed.success) return null;
  const t = parsed.data, h = readPanel(t, history);
  if (!h || t.capacity > h.population || h.population > 1_000_000) return null;
  const { cells } = h;
  const charge = t.outcome.basis === "contribution" ? t.outcome.contactCost : 0;
  const means = [0,1,2].map(i =>
    sum(cells.map(c => volume(c) * c.arms[i]!.total / c.arms[i]!.n)) / h.population);
  const defaults = (): Plan => cells.map(c => ({ key: c.key, mix: [volume(c),0,0] }));
  function rank(incremental: boolean) {
    const order = cells.map((c, i) => {
      const [untreated, first, second] = c.arms.map((v, a) =>
        (v.total + 256 * means[a]!) / (v.n + 256));
      const j = first! >= second! ? 1 : 2;
      return { i, j, value: Math.max(first!, second!) - charge - (incremental ? untreated! : 0) } as const;
    }).sort((a,b) => b.value - a.value || a.i - b.i);
    const plan = defaults();
    let left = t.capacity;
    for (const { i, j, value } of order) {
      if (!left || value <= 0) break;
      const m = plan[i]!.mix;
      m[j] = Math.min(left, m[0]);
      m[0] -= m[j];
      left -= m[j];
    }
    return plan;
  }
  // A uniform lottery has fractional expected exposure but uses precisely
  // the same number of slots in total. Price its fee from that integer.
  const uniform = (j: 1 | 2): Plan => cells.map(c => {
    const n = volume(c), k = n * t.capacity / h.population;
    return { key: c.key, mix: [n - k, j === 1 ? k : 0, j === 2 ? k : 0] };
  });
  const policy = rank(true);
  const rivals = { hold: defaults(), first: uniform(1), second: uniform(2), response: rank(false) };
  return { terms: t, history: h, policy, rivals, cost: cost(t, policy),
    touches: sum(policy.map(r => r.mix[1] + r.mix[2])) };
}

export type OfferTest = NonNullable<ReturnType<typeof designOfferTest>>;

// Bonferroni over both later panels, both tails and every cell-arm mean.
// Conditional on independent bounded sampling and valid random assignment.
// Reuse one interval for a shared control. A constant effect within a cell
// is not required. These are conditional review bounds, never ledger facts.
export function evaluateOfferTest(test: OfferTest, validation: unknown, replication: unknown) {
  const { terms: t, history: h, rivals, policy } = test;
  const a = readPanel(t, validation), b = readPanel(t, replication);
  if (!a || !b) return null;
  const panels = [h,a,b];
  if (new Set(panels.map(p => p.cohort)).size !== 3 ||
      new Set(panels.map(p => JSON.stringify(p.cells.map(c => c.arms)))).size !== 3 ||
      [a,b].some(p => p.cells.length !== h.cells.length ||
        p.cells.some((c,i) => c.key !== h.cells[i]!.key))) return null;
  const log = Math.log(4 * 3 * h.cells.length / 0.05);
  function score(p: Panel) {
    const compare = (other: Plan) => {
      let point = Math.round(cost(t, other)) - test.cost, radius = 0;
      for (const [i,c] of p.cells.entries()) {
        for (const [j,u] of c.arms.entries()) {
          const weight = policy[i]!.mix[j]! - other[i]!.mix[j]!;
          point += weight * (u.total / u.n);
          radius += Math.abs(weight) * (t.upper - t.lower) * Math.sqrt(log / (2 * u.n));
        }
      }
      // Round conservatively. A tie cannot establish a strict improvement.
      return { point: Math.round(point), lower: Math.floor(point - radius - 0.01) };
    };
    return { hold: compare(rivals.hold), first: compare(rivals.first),
      second: compare(rivals.second), response: compare(rivals.response) };
  }
  const left = score(a), right = score(b);
  const floor = Math.min(left.hold.lower, right.hold.lower);
  const clears = test.touches > 0 && [left, right].every(z => Object.values(z).every(v => v.lower > 0));
  return { left, right, clears, forecastCents: clears && t.outcome.basis === "contribution" ? floor : null };
}

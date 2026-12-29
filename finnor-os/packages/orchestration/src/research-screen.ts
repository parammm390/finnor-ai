import { designOperatingTest, lower, pairedCosts, signature, useAlternative,
  type OperatingTest, type OperatingRule } from "./operating-experiment";
import type { Meter, ProbeFrame } from "./active-measurement";

type Point = { x: number[]; margin: number; damaged: boolean };
type Clause = NonNullable<OperatingRule["branches"]>[number];
type Fit = { score: number; paths: Clause[] };
const no: Fit = { score: 0, paths: [] };

// This score allocates measurement effort only. Favor broad, stable
// regions. Never call the search score a confidence bound or a forecast.
function value(rows: Point[]): number {
  if (rows.length < 3) return 0;
  let sum = 0, squares = 0, high = 0, wins = 0;
  for (const { margin, damaged } of rows) {
    if (damaged) return 0;
    if (margin > 0) wins++;
    sum += margin;
    squares += margin * margin;
    high = Math.max(high, margin);
  }
  if (wins * 5 < rows.length * 4) return 0;
  return Math.max(0, sum - high - Math.sqrt(Math.max(0, squares - sum * sum / rows.length)));
}

// Two decisions in series can express exceptions or two different cut
// points either side of a split. In particular there need not be one
// monotone ordering of operating categories. Keep the entire fitted rule.
function fit(points: Point[]) {
  let examined = 0;
  function search(rows: Point[], depth: number): Fit {
    const whole = value(rows);
    let best: Fit = whole ? { score: whole, paths: [[]] } : no;
    if (!depth || rows.length < 4) return best;
    for (let k = 0; k < rows[0]!.x.length; k++) {
      const levels = [...new Set(rows.map(p => p.x[k]!))].sort((a, b) => a - b);
      for (let i = 0; i < levels.length - 1; i++) {
        const cut = levels[i]!;
        for (const equal of [false, true]) {
          if (equal && (i === 0 || levels.length > 16)) continue;
          const left: Point[] = [], right: Point[] = [];
          for (const p of rows) ((equal ? p.x[k] === cut : p.x[k]! <= cut) ? left : right).push(p);
          examined++;
          const a = search(left, depth - 1), b = search(right, depth - 1);
          const score = a.score + b.score;
          if (score > best.score || (score > 0 && score === best.score &&
              a.paths.length + b.paths.length < best.paths.length)) {
            best = { score, paths: [
              ...a.paths.map(path => [{ k, cut, equal, left: true }, ...path]),
              ...b.paths.map(path => [{ k, cut, equal, left: false }, ...path]),
            ] };
          }
        }
      }
    }
    return best;
  }
  const model = search(points, 2);
  return { ...model, examined };
}

export function designScreen(terms: unknown, history: unknown, questions = 1) {
  const base = designOperatingTest(terms, history, questions);
  if (!base) return null;
  const batch = pairedCosts.parse(history);
  const points = batch.rows.map(r => ({
    x: r.x, margin: r.control - r.alternative - Math.max(r.placebo, 0) - 4 * batch.error, damaged: !r.intact,
  }));
  const fitResult = fit(points);
  const old = points.filter(p => useAlternative(base.rule, p.x));
  const oldValue = value(old);
  const rule: OperatingRule = fitResult.score > oldValue ? {
    domain: base.rule.domain, combinations: base.rule.combinations, cuts: [], mask: 1, branches: fitResult.paths,
  } : base.rule;
  const selected = points.filter(p => useAlternative(rule, p.x));
  const sum = selected.reduce((n, p) => n + p.margin, 0);
  const predicted = BigInt(sum) * BigInt(base.terms.volume) / BigInt(points.length);
  const floor = BigInt(base.terms.fixedCost) + BigInt(base.terms.materiality);
  const test: OperatingTest = { ...base, partitions: base.partitions + fitResult.examined, rule, predicted: String(predicted),
    viable: predicted > floor && Math.max(oldValue, fitResult.score) > 0 };
  return { test, history: batch };
}

type Screen = NonNullable<ReturnType<typeof designScreen>>;
type Cut = { frame: ProbeFrame; meter: Meter };
type Budget = { maxProbes: number; probeCost: number; reservedCost: bigint; displacedTicks?: bigint };

// Choose the most separated originals for early attempts at falsification.
// A pilot can justify *requesting* independent verification. Its values
// are never a payout, release authorization, or estimate on the proposal.
export function screenForReplication(screen: Screen, first: Cut, repeat: Cut, budget: Budget) {
  const { test, history } = screen;
  const { rule, terms } = test;
  const { maxProbes, probeCost, reservedCost, displacedTicks = 0n } = budget;
  let probes = 0;
  const paid = () => BigInt(probes) * BigInt(probeCost);
  const hold = (reason: string) => ({ status: "hold" as const, probes, cost: String(paid()), reason });
  if (!test.viable || !Number.isSafeInteger(maxProbes) || maxProbes < 2 || !Number.isSafeInteger(probeCost) ||
      probeCost < 0 || reservedCost < 0n || first.frame.instrument === repeat.frame.instrument ||
      repeat.frame.instrument === history.instrument) return { status: "hold" as const, probes: 0, cost: "0", reason: "no eligible test" };
  const selected = history.rows.filter(row => useAlternative(rule, row.x));
  const trained = selected.reduce((sum, row) => sum + lower(row, history.error), 0) / selected.length;
  if (!(trained > 0)) return hold("no positive discovery margin");
  const charge = BigInt(terms.fixedCost) + reservedCost +
    (displacedTicks > BigInt(terms.materiality) ? displacedTicks : BigInt(terms.materiality));
  const ids = new Set(test.history.ids);
  const seen = new Set(test.history.readings);
  const cuts = [];
  for (const { frame, meter } of [first, repeat]) {
    const rows: number[] = [];
    if (!Number.isSafeInteger(frame.error) || frame.error < 0 || frame.error > 1e12 || frame.cases.length > 100000)
      return hold("invalid measurement frame");
    for (const [i, job] of frame.cases.entries()) {
      if (ids.has(job.id) || job.x.length !== terms.features.length || !Number.isSafeInteger(job.control) ||
          job.control < 0 || job.control > 1e12) return hold("invalid or overlapping originals");
      ids.add(job.id);
      if (useAlternative(rule, job.x)) rows.push(i);
    }
    if (!rows.length) return hold("no supported route in both populations");
    const exposure = terms.volume * rows.length / frame.cases.length;
    if (trained * exposure <= Number(charge + 2n * BigInt(probeCost))) return hold("operating mix cannot cover confirmation");
    cuts.push({ frame, meter, rows, exposure });
  }

  for (const { frame, meter, rows, exposure } of cuts) {
    const pool = rows.map(i => frame.cases[i]!);
    const distance = new Float64Array(pool.length).fill(Infinity);
    const widths = rule.domain.map(d => Math.max(1, "values" in d ? d.values.at(-1)! - d.values[0]! : d.max - d.min));
    let next = 0;
    for (let i = 1; i < rows.length; i++) if (pool[i]!.control > pool[next]!.control) next = i;
    let sum = 0, n = 0, wins = 0, largest = 0;
    const risk = history.rows.some(row => !row.intact);
    const limit = Math.min(rows.length, risk ? 24 : 12);
    while (n < limit) {
      if (probes >= maxProbes) return hold("pilot ceiling");
      const r = pool[next]!;
      probes++;
      let result: ReturnType<Meter>;
      try { result = meter([rows[next]!]) } catch { return hold("interrupted pilot, reconcile before retry") }
      const receipt = result?.[0];
      if (result?.length !== 1 || receipt?.intact !== true || !Number.isSafeInteger(receipt.alternative) ||
          receipt.alternative < 0 || receipt.alternative > 1e12 || !Number.isSafeInteger(receipt.placebo) ||
          Math.abs(receipt.placebo) > 1e12) return hold("incomplete or damaged pilot");
      const pair = { ...r, alternative: receipt.alternative, intact: true, placebo: receipt.placebo };
      const id = signature(pair);
      const margin = lower(pair, frame.error);
      const gain = seen.has(id) ? Math.min(0, margin) : margin;
      seen.add(id);
      n++;
      if (gain > 0) wins++;
      largest = Math.max(largest, gain);
      sum += gain;
      if (n >= 2 && wins * 2 < n) return hold("pilot contradicted the expected direction");
      const breakEven = Number(charge + paid()) / exposure;
      if (n >= (risk ? 12 : 2) && wins * 5 >= 4 * n &&
          (sum - largest) / (n - 1) > Math.max(breakEven, 0.55 * trained)) break;
      if (n === limit) return hold("inconclusive pilot");
      let best = -1;
      for (let i = 0; i < pool.length; i++) {
        const item = pool[i]!;
        if (item === r) distance[i] = -1;
        if (distance[i]! < 0) continue;
        let d = 0;
        for (let k = 0; k < widths.length; k++) d += ((r.x[k]! - item.x[k]!) / widths[k]!) ** 2;
        distance[i] = Math.min(distance[i]!, d);
        if (distance[i]! > best) { next = i; best = distance[i]! }
      }
    }
  }
  return { status: "request_verification" as const, probes, cost: String(paid()) };
}

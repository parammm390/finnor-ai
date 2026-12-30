import type { MarginProgram } from "../../capability-evolution/src/search-process";
import { z } from "zod";

// Paired digital replays only. No model output, script, reported "pass",
// price of an effect, grant or physical claim enters the search space.
const token = z.string().regex(/^[A-Za-z0-9_.-]{1,48}$/);
const integer = z.number().int().min(-1e12).max(1e12);
const ticks = integer.nonnegative();
export const pairedCosts = z.strictObject({
  instrument: token, operator: token, error: ticks,
  rows: z.array(z.strictObject({
    id: token, x: z.array(integer).min(1).max(6),
    control: ticks, alternative: ticks, placebo: integer, intact: z.boolean(),
  })).min(16).max(256),
});
// Keep discovery and the quadratic threshold search at their old limit.
// Independent replay is linear. Rare changes need larger fresh panels.
export const marginPanel = pairedCosts.extend({ rows: z.array(pairedCosts.shape.rows.element).min(16).max(768) });
export const operatingTerms = z.strictObject({
  id: token, features: z.array(token).min(1).max(6), unit: token,
  ticksPerUnit: ticks.positive(), volume: ticks.positive().max(1e6),
  fixedCost: ticks, materiality: ticks,
}).refine(t => new Set(t.features).size === t.features.length);
export type OperatingTerms = z.infer<typeof operatingTerms>;
export type CostBatch = z.infer<typeof pairedCosts>;
type Pair = CostBatch["rows"][number];
type Cut = { feature: number; above: number };
type Domain = { values: number[] } | { min: number; max: number };
type Condition = { k: number; cut: number; equal: boolean; left: boolean };
type Stratum = { value: number; side: "all" | "below" | "above"; boundary: number };
type Segments = { group: number; scale: number; routes: Stratum[] };
type ThresholdRule = { domain: Domain[]; combinations: string[]; cuts: Cut[]; mask: number; segments?: Segments; lookup?: string[]; branches?: Condition[][] };

export type Margin = {
  program: MarginProgram;
  parent: MarginProgram | null;
  inheritedFrom: string | null;
  rival: ThresholdRule;
  misses: number;
  firstMiss: number;
  regret: string;
  attempts: number[];
};
export type OperatingRule = ThresholdRule & { margin?: Margin };

// Independent rational interpreter. Never use a fitted dollar amount as
// an observation. Keep the sign exact even when products exceed 2^53.
export function marginValue(m: Margin, x: number[]) {
  const inputs = [1n, ...x.map(BigInt)];
  function evaluate(p: MarginProgram, unit: bigint) {
    let numerator = p.terms.reduce((n, [c, i, j]) => n + BigInt(c) * inputs[i]! * inputs[j]!, 0n);
    if (p.hinge) {
      const [index,knot,slope] = p.hinge;
      const delta = inputs[index]! - BigInt(knot)*unit;
      if (delta > 0n) numerator += BigInt(slope)*delta*unit;
    }
    return { numerator, denominator: BigInt(p.scale) * unit * unit };
  }
  if (!m.parent) return evaluate(m.program, 1n);
  const { numerator, denominator } = evaluate(m.parent, 1n);
  for (let i = 0; i < inputs.length; i++) inputs[i] = inputs[i]! * denominator;
  inputs.push(numerator);
  return evaluate(m.program, denominator);
}

function cell(row: Pair, cuts: Cut[]) {
  let k = 0;
  for (let i = 0; i < cuts.length; i++)
    if (row.x[cuts[i]!.feature]! > cuts[i]!.above) k |= 1 << i;
  return k;
}

// Marginal support can be identical even when the set of operating
// combinations changes completely. Never assume a Cartesian product.
const combination = (domain: Domain[], x: number[]) =>
  domain.flatMap((d, i) => "values" in d ? [x[i]!] : []).join(",");

/** Run the emitted truth table on pre-action attributes only. */
export function useAlternative(rule: OperatingRule, x: number[]) {
  if (x.length !== rule.domain.length || !rule.domain.every((d, i) => {
    const value = x[i]!;
    return Number.isSafeInteger(value) && ("values" in d ? d.values.includes(value) : value >= d.min && value <= d.max);
  }) || !rule.combinations.includes(combination(rule.domain, x))) return false;
  if (rule.margin) return marginValue(rule.margin, x).numerator > 0n;
  if (rule.branches) return rule.branches.some(path => path.every(c =>
    (c.equal ? x[c.k] === c.cut : x[c.k]! <= c.cut) === c.left));
  if (rule.lookup) return rule.lookup.includes(x.join(","));
  if (rule.segments) {
    const { group, scale, routes } = rule.segments;
    const row = routes.find(r => r.value === x[group]);
    return !!row && (row.side === "all" || (row.side === "above" ? x[scale]! > row.boundary : x[scale]! <= row.boundary));
  }
  let k = 0;
  for (const [i, cut] of rule.cuts.entries()) {
    if (!Number.isSafeInteger(x[cut.feature])) return false;
    if (x[cut.feature]! > cut.above) k += 2 ** i;
  }
  return Boolean(rule.mask & (1 << k));
}

export function describeRule(rule: OperatingRule, features: string[]) {
  if (rule.margin) {
    const names = ["", ...features.map(name => "[" + name + "]"), "prior"];
    const show = (p: MarginProgram) => {
      const linear = p.terms.map(([c, i, j]) =>
        [String(c), names[i], names[j]].filter(Boolean).join(" × ")).join(" + ").replaceAll("+ -", "− ");
      const sum = p.hinge ? linear + " + " + p.hinge[2] + " × max(0, " + names[p.hinge[0]] + " − (" + p.hinge[1] + "))" : linear;
      return p.scale === 1 ? sum : "(" + sum + ") / " + p.scale;
    };
    const { parent, program } = rule.margin;
    return (parent ? "prior = " + show(parent) + ". " : "") + "switch only when the predicted margin is positive. Margin in ticks = " + show(program);
  }
  if (rule.branches) return "switch only when " + rule.branches.map(path => path.map(c =>
    features[c.k] + (c.equal ? c.left ? " = " : " != " : c.left ? " <= " : " > ") + c.cut).join(" and ")).join(" or ");
  if (rule.lookup) {
    if (rule.lookup.join().length <= 260) return "switch only for combinations " +
      rule.lookup.map(k => "(" + k + ")").join(", ") + " in original feature order";
    // At most floor(256/3) selected rows. Reconstruct from the exact
    // evidence version without truncating or rounding any attribute.
    return "sort unique history tuples as comma-joined decimal integers in lexicographic order. " +
      "Switch only at 1-based positions " + rule.lookup.map(k => 1 + rule.combinations.indexOf(k)).join(",");
  }
  if (rule.segments) {
    const { group, scale, routes } = rule.segments;
    return "switch by " + features[group] + " at these values of " + features[scale] + " — " +
      routes.map(r => r.value + " → " + (r.side === "all" ? "all" : (r.side === "above" ? "> " : "<= ") + r.boundary)).join(", ");
  }
  if (!rule.mask) return "retain the control";
  if (!rule.cuts.length) return "switch every case";
  const clauses: string[] = [];
  for (let i = 0; i < 2 ** rule.cuts.length; i++) {
    if (rule.mask & (1 << i)) clauses.push(rule.cuts.map((c, j) =>
      features[c.feature] + (i & (1 << j) ? " > " : " <= ") + c.above).join(" and "));
  }
  return "switch only when " + clauses.join(" or ");
}

// The placebo is a paired difference on identical material. Two readings
// per pair plus two per placebo. Add absolute bounds even for shared errors.
// At the replay limit, 768 * 7e12 and every partial sum are safe integers.
// Scale by the operating volume only after switching to integer arithmetic.
// A negative placebo is not a credit. Require the advantage under BOTH
// no drift transfer and full additive transfer. Their minimum also bounds
// every convex mixture. Drift beyond this interval remains unidentified.
export const lower = (r: Pair, error: number) =>
  r.control - r.alternative - Math.max(2 * error, r.placebo + 4 * error);
export const signature = (r: Pair) => JSON.stringify([r.x, r.control, r.alternative, r.placebo, r.intact]);
function gross(sum: number, n: number, t: OperatingTerms) {
  const value = BigInt(sum) * BigInt(t.volume);
  return (value < 0n ? value - BigInt(n - 1) : value) / BigInt(n);
}
function checkBatch(terms: OperatingTerms, raw: unknown, panel = pairedCosts) {
  const parsed = panel.safeParse(raw);
  if (!parsed.success) return null;
  const { rows } = parsed.data;
  if (rows.some(r => r.x.length !== terms.features.length) || new Set(rows.map(r => r.id)).size !== rows.length ||
      new Set(rows.map(signature)).size < 2) return null;
  return parsed.data;
}

// A global threshold can hide opposite slopes in two operating regimes.
// Compare separate thresholds within each repeated low-cardinality value.
// The sweep never splits a tie. Unsupported strata retain the control.
function segment(rows: Pair[], savings: number[], group: number, values: number[], scale: number) {
  const routes: Stratum[] = [];
  let gain = 0, partitions = 0;
  for (const value of values) {
    const indices = rows.map((_, i) => i).filter(i => rows[i]!.x[group] === value)
      .sort((i, j) => rows[i]!.x[scale]! - rows[j]!.x[scale]!);
    const sum = indices.reduce((s, i) => s + savings[i]!, 0);
    const damage = indices.filter(i => !rows[i]!.intact).length;
    let best = 0, left = 0, bad = 0;
    let route: Stratum | undefined;
    if (!damage && sum > 0 && indices.length >= 3) {
      best = sum;
      route = { value, side: "all", boundary: 0 };
    }
    for (let i = 0; i < indices.length - 1; i++) {
      const index = indices[i]!, row = rows[index]!;
      left += savings[index]!;
      if (!row.intact) bad++;
      const boundary = row.x[scale]!;
      if (boundary === rows[indices[i + 1]!]!.x[scale]) continue;
      partitions++;
      if (i + 1 >= 3 && !bad && left > best) {
        best = left;
        route = { value, side: "below", boundary };
      }
      if (indices.length - i - 1 >= 3 && bad === damage && sum - left > best) {
        best = sum - left;
        route = { value, side: "above", boundary };
      }
    }
    gain += best;
    if (route) routes.push(route);
  }
  return { gain, partitions, segments: { group, scale, routes } };
}

/** Learn from one cut only. The constant decision is the simplest rival.
 * A single threshold cannot explain all sign reversals (including XOR).
 * Search two-cut partitions jointly without greedy first-split pruning.
 * At most 1 + 6*255 + C(48,2) joint partitions and 30 segmented sweeps. */
export function designOperatingTest(rawTerms: unknown, history: unknown, questions = 1) {
  const parsed = operatingTerms.safeParse(rawTerms);
  if (!parsed.success || !Number.isInteger(questions) || questions < 1 || questions > 16) return null;
  const terms = parsed.data, batch = checkBatch(terms, history);
  if (!batch) return null;
  const { rows, error } = batch;
  const savings = rows.map(r => lower(r, error));
  const simple = rows.every(r => r.intact) ? savings.reduce((s, x) => s + x, 0) : null;
  let best = 0, partitions = 0;
  const ranges = terms.features.map((_, i) => [...new Set(rows.map(r => r.x[i]!))].sort((a, b) => a - b));
  // No policy using only x can distinguish two jobs with identical x.
  // When every observed setting has repeated support, a pointwise choice
  // maximizes admissible historical gain. Skip the interaction search.
  const groups = new Map<string, { total: number; count: number; safe: boolean }>();
  for (const [i, r] of rows.entries()) {
    const key = r.x.join(",");
    const g = groups.get(key) ?? { total: 0, count: 0, safe: true };
    g.count++;
    g.total += savings[i]!;
    g.safe &&= r.intact;
    groups.set(key, g);
  }
  const covered = [...groups.values()].every(g => g.count >= 3);
  const domain = ranges.map(values => covered || values.length <= 8 ? { values } : { min: values[0]!, max: values.at(-1)! });
  const combinations = [...new Set(rows.map(r => combination(domain, r.x)))].sort();
  let rule: OperatingRule = { domain, combinations, cuts: [], mask: 0 };
  function compete(cuts: Cut[]) {
    partitions++;
    const amounts = [0, 0, 0, 0], count = [0, 0, 0, 0];
    let unsafe = 0;
    for (let i = 0; i < rows.length; i++) {
      const r = rows[i]!, k = cell(r, cuts);
      amounts[k] = amounts[k]! + savings[i]!;
      count[k] = count[k]! + 1;
      if (!r.intact) unsafe |= 1 << k;
    }
    let mask = 0, gain = 0;
    for (let k = 0; k < 1 << cuts.length; k++) {
      if (count[k]! >= 3 && amounts[k]! > 0 && !(unsafe & (1 << k))) {
        mask |= 1 << k;
        gain += amounts[k]!;
      }
    }
    if (gain > best) { best = gain; rule = { domain, combinations, cuts, mask } }
  }
  compete([]);
  const joint: Cut[] = [];
  for (let feature = 0; feature < terms.features.length; feature++) {
    const values = ranges[feature]!;
    const cuts = values.slice(0, -1).map(above => ({ feature, above }));
    for (const c of cuts) compete([c]);
    for (let i = 1; i <= 8 && cuts.length; i++) {
      const cut = cuts[Math.ceil(i * cuts.length / 9) - 1]!;
      if (joint.at(-1) !== cut) joint.push(cut);
    }
  }
  const oneCut = { rule, gross: gross(best, rows.length, terms).toString() };
  if (!covered) {
    for (let i = 0; i < joint.length; i++) for (let j = i + 1; j < joint.length; j++) compete([joint[i]!, joint[j]!]);
    for (let group = 0; group < ranges.length; group++) {
      const values = ranges[group]!;
      if (values.length < 2 || values.length > 8) continue;
      for (let scale = 0; scale < ranges.length; scale++) {
        if (scale === group) continue;
        const trial = segment(rows, savings, group, values, scale);
        partitions += trial.partitions;
        if (trial.gain > best) {
          best = trial.gain;
          rule = { domain, combinations, cuts: [], mask: 1, segments: trial.segments };
        }
      }
    }
  }
  if (domain.every(d => "values" in d)) {
    const lookup: string[] = [];
    let gain = 0;
    for (const key of combinations) {
      const g = groups.get(key)!;
      if (g.count >= 3 && g.safe && g.total > 0) {
        gain += g.total;
        lookup.push(key);
      }
    }
    partitions++;
    if (gain > best) {
      best = gain;
      rule = { domain, combinations, cuts: [], mask: 1, lookup };
    }
  }
  const predicted = gross(best, rows.length, terms);
  const floor = BigInt(terms.fixedCost) + BigInt(terms.materiality);
  return {
    terms, rule, partitions, oneCut, questions, signDenominator: 40 * questions,
    predicted: predicted.toString(), viable: predicted > floor && Boolean(rule.mask),
    global: simple === null ? null : gross(simple, rows.length, terms).toString(),
    residuals: rows.filter((r, i) => !r.intact || (savings[i]! > 0) !== (simple !== null && simple > 0)).length,
    placebo: rows.reduce((s, r) => s + Math.abs(r.placebo), 0),
    history: { ids: rows.map(r => r.id), readings: rows.map(signature), instrument: batch.instrument, operator: batch.operator },
  };
}
export type OperatingTest = NonNullable<ReturnType<typeof designOperatingTest>>;

// Exact upper binomial tail under independent fair signs, ties against
// switching. Selection on the separate discovery sample spends no test
// alpha. Allocate .05 across both cuts and every eligible question.
// This is a sign check, never a confidence interval for a monetary mean.
export function signGate(wins: number, n: number, denominator: number) {
  if (wins * 2 <= n) return false;
  if (wins === n) return BigInt(denominator) <= (1n << BigInt(n));
  // For large exact frames first use Hoeffding only in the direction
  // that proves the original inequality. e^k > 2^k, no float rounding.
  if ((2 * wins - n) ** 2 >= 2 * n * Math.ceil(Math.log2(denominator))) return true;
  let ways = 1n, tail = 0n;
  // Symmetry avoids constructing coefficients beyond the smaller tail.
  for (let i = 0; i <= n - wins; i++) {
    tail += ways;
    ways = ways * BigInt(n - i) / BigInt(i + 1);
  }
  return tail * BigInt(denominator) <= (1n << BigInt(n));
}

function replay(test: OperatingTest, batch: CostBatch, seen: Set<string>) {
  const { terms, rule } = test;
  const { rows, error } = batch;
  let active = 0, wins = 0, total = 0, largest = 0, universal = 0, damage = 0, placebo = 0;
  let universalSafe = true, repeated = 0;
  let errors = 0, changed = 0, better = 0, improvement = 0, biggest = 0;
  const groups = new Map<string, number>();
  if (rule.domain.every(d => "values" in d)) {
    for (const key of rule.combinations) if (useAlternative(rule, key.split(",").map(Number))) groups.set(key, 0);
  }
  for (const r of rows) {
    // Distinct originals can legitimately quantize to the same readings.
    // Repetitions stay in all denominators and can hurt, but a repeated
    // favourable tuple cannot buy another win, even under a new row ID.
    // An exact predictor asserts one value per input. A common surcharge
    // changes both readings but provides no new information about the margin.
    const key = rule.margin ? JSON.stringify(r.x) : signature(r);
    const duplicate = seen.has(key);
    seen.add(key);
    if (duplicate) repeated++;
    const value = lower(r, error);
    const gain = duplicate ? Math.min(0, value) : value;
    const route = useAlternative(rule, r.x);
    // On skipped rows the rival alone receives the outcome. A copy cannot
    // supply additional evidence that our choice to skip saved money.
    universal += !route && duplicate ? Math.max(0,value) : gain;
    universalSafe &&= r.intact;
    if (rule.margin) {
      const { numerator, denominator } = marginValue(rule.margin, r.x);
      if (numerator !== BigInt(value) * denominator) errors++;
      const old = useAlternative(rule.margin.rival, r.x);
      if (old !== route) {
        // Even a duplicated loss must not buy another vote for avoiding it.
        const delta = route ? value : -value;
        const credit = duplicate ? Math.min(0, delta) : delta;
        changed++;
        improvement += credit;
        biggest = Math.max(biggest, credit);
        if (credit > 0) better++;
      }
    }
    if (!route) continue;
    active++;
    const keyX = r.x.join(",");
    if (groups.has(keyX)) groups.set(keyX, groups.get(keyX)! + gain);
    if (!r.intact) damage++;
    if (gain > 0) wins++;
    total += gain;
    largest = Math.max(largest, gain);
    placebo += Math.abs(r.placebo);
  }
  // Include inactive cases at zero and remove the largest favourable
  // observation without shrinking the denominator. No outlier deletion.
  const stressed = gross(total - largest, rows.length, terms);
  const lift = gross(improvement - biggest, rows.length, terms);
  const failure = damage ? "output mismatch"
    : rule.margin && errors ? "predicted margin contradicted"
    : rule.margin && (!signGate(better, changed, test.signDenominator) || lift <= BigInt(terms.materiality))
      ? "unconfirmed improvement over the original rule"
    : !signGate(wins, active, test.signDenominator) ? "insufficient positive signs"
    : stressed <= BigInt(terms.fixedCost) + BigInt(terms.materiality) ? "below materiality after costs"
    : [...groups.values()].some(n => n <= 0) ? "unconfirmed operating context"
    : (active < rows.length || rule.cuts.length || rule.segments || rule.lookup || rule.branches || rule.margin) && universalSafe && total <= universal ? "unconditional switch is as good or better" : null;
  return { pairs: rows.length, active, wins, damage, placebo, error, repeated,
    ...(rule.margin && { comparison: { errors, changed, better, lift: String(lift) } }),
    global: universalSafe ? gross(universal, rows.length, terms).toString() : null,
    gross: gross(total, rows.length, terms).toString(), stressed: stressed.toString(), failure };
}

export function evaluateOperatingTest(test: OperatingTest, first: unknown, second: unknown) {
  const panel = test.rule.margin ? marginPanel : pairedCosts;
  const a = checkBatch(test.terms, first, panel), b = checkBatch(test.terms, second, panel);
  if (!a || !b || !test.viable) return { status: "hold" as const, reason: "missing or invalid pairs or no viable test" };
  const ids = [...test.history.ids, ...a.rows.map(r => r.id), ...b.rows.map(r => r.id)];
  if (new Set(ids).size !== ids.length || a.instrument === b.instrument || b.instrument === test.history.instrument)
    return { status: "hold" as const, reason: "overlapping cases or repeated instrument" };
  const seen = new Set(test.history.readings);
  const validation = replay(test, a, seen), replication = replay(test, b, seen);
  if (validation.repeated === a.rows.length || replication.repeated === b.rows.length)
    return { status: "hold" as const, reason: "no new measurements" };
  const distinctOperatorLabels = b.operator !== a.operator && b.operator !== test.history.operator;
  const smaller = BigInt(validation.stressed) < BigInt(replication.stressed) ? validation : replication;
  const failure = validation.failure ?? replication.failure;
  return { status: failure ? "rejected" as const : "supported" as const,
    validation, replication, distinctOperatorLabels, reason: failure,
    forecastTicks: failure ? null : (BigInt(smaller.stressed) - BigInt(test.terms.fixedCost)).toString() };
}

/** After a failed prediction use the original validation sample to look
 * for a different mechanism. This spends the sample. A single new result
 * on the repeat instrument can only inform the next investigation. */
export function reviseOperatingTest(test: OperatingTest, first: unknown) {
  const a = checkBatch(test.terms, first);
  if (!a || a.rows.some(r => test.history.ids.includes(r.id))) return null;
  const observed = replay(test, a, new Set(test.history.readings));
  if (!observed.failure || observed.repeated || observed.damage) return null;
  const next = designOperatingTest(test.terms, a, test.questions);
  if (!next?.viable || !a.rows.some(r => useAlternative(next.rule, r.x) !== useAlternative(test.rule, r.x))) return null;
  return { next, failed: observed.failure };
}

export function testRevision(original: OperatingTest, revised: OperatingTest, second: unknown) {
  const b = checkBatch(revised.terms, second);
  const ids = new Set([...original.history.ids, ...revised.history.ids]);
  if (!b || b.instrument === original.history.instrument || b.instrument === revised.history.instrument ||
      b.rows.some(r => ids.has(r.id))) return null;
  return replay(revised, b, new Set([...original.history.readings, ...revised.history.readings]));
}

import { lower, signGate, signature, useAlternative, type CostBatch, type OperatingTest } from "./operating-experiment";

type Pair = CostBatch["rows"][number];
type Receipt = Pick<Pair, "alternative" | "placebo" | "intact">;
type Original = Pick<Pair, "id" | "control" | "x">;
export type ProbeFrame = Omit<CostBatch, "rows"> & {
  cases: Original[];
};
export type Meter = (indices: number[]) => Receipt[];
// Only the local instrument can supply a stronger physical cost floor.
// Never read a claimed lower bound from a source record.
export type ProbeCut = { frame: ProbeFrame; meter: Meter; minimum?: (i: number) => number };
type Limits = { maxProbes: number; probeCost: number; alreadySpent?: number; minAlternative?: number; displacedTicks?: bigint };
const token = (s: unknown) => typeof s === "string" && /^[a-zA-Z0-9_.-]{1,48}$/.test(s);
const integral = (n: number, min = 0, max = 1e12) => Number.isSafeInteger(n) && n >= min && n <= max;

function prepare(test: OperatingTest, { frame, minimum: bound }: ProbeCut, ids: Set<string>, floor: number) {
  if (!frame || !token(frame.instrument) || !token(frame.operator) || !integral(frame.error) ||
      !Array.isArray(frame.cases) || !integral(frame.cases.length, 16, 100000)) return null;
  const routed: number[] = [], outside: number[] = [], floors: number[] = [];
  const groups = new Set<string>();
  const discrete = test.rule.domain.every(d => "values" in d);
  if (discrete) for (const key of test.rule.combinations) {
    if (useAlternative(test.rule, key.split(",").map(Number))) groups.add(key);
  }
  let potential = 0n, rival = 0n, largest = 0n;
  const missing = new Set(groups);
  for (const [index, row] of frame.cases.entries()) {
    if (!row || !token(row.id) || ids.has(row.id) || !integral(row.control) || !Array.isArray(row.x) ||
        row.x.length !== test.terms.features.length || !row.x.every(v => integral(v, -1e12))) return null;
    ids.add(row.id);
    // No outcome, calibration or quality flag can raise the saving above
    // this amount, even if the corresponding probe is never made.
    floors[index] = floor;
    const ceiling = BigInt(row.control - floor - 2 * frame.error);
    if (useAlternative(test.rule, row.x)) {
      routed.push(index);
      missing.delete(row.x.join(","));
      potential += ceiling;
      if (ceiling > largest) largest = ceiling;
    } else {
      outside.push(index);
      const low = bound ? bound(index) : floor;
      if (!integral(low, floor)) return null;
      floors[index] = low;
      rival += BigInt(row.control - low - 2 * frame.error);
    }
  }
  const minimum = Math.ceil(Math.log2(test.signDenominator));
  const needed = Math.max(minimum - routed.length, missing.size, 0);
  return { frame, routed, outside, floors, groups, needed, rival, potential: potential - largest };
}
type Panel = NonNullable<ReturnType<typeof prepare>>;
const project = (test: OperatingTest, value: bigint, panel: Panel) => {
  const sum = value * BigInt(test.terms.volume), count = BigInt(panel.frame.cases.length);
  return (sum < 0n ? sum - count + 1n : sum) / count;
};
type Report = {
  pairs: number; active: number; probes: number; wins: number; damage: number; repeated: number;
  gross: string; stressed: string; globalCeiling: string | null; error: number; placebo: string;
};

/** Both frames contain pre-action facts only. Their membership is frozen
 * before the first measurement. A supported result requires every routed
 * outcome. Unmeasured items stay in the economic denominator and receive
 * their best physically possible result for the universal competitor.
 * A denied, exhausted or failed attempt is never retried in this call. */
export function runActiveTest(test: OperatingTest, validation: ProbeCut, replication: ProbeCut, limits: Limits,
  shouldStop?: () => string | null) {
  const { maxProbes, probeCost, alreadySpent = 0, minAlternative = 0, displacedTicks = 0n } = limits;
  let probes = 0;
  const panels: Report[] = [];
  const cost = () => BigInt(probes) * BigInt(probeCost) + BigInt(alreadySpent);
  const refuse = (reason: string, need?: number[]) => ({
    status: "hold" as const, reason, need, panels, probes, forecastTicks: null,
    cost: integral(probeCost) && integral(alreadySpent) ? String(cost()) : null,
  });
  if (!test.viable || !integral(maxProbes, 0, 200000) || !integral(probeCost) ||
      !integral(alreadySpent) || !integral(minAlternative)) return refuse("invalid limits or no viable prediction");
  const ids = new Set(test.history.ids);
  const a = prepare(test, validation, ids, minAlternative);
  const b = prepare(test, replication, ids, minAlternative);
  if (!a || !b || b.frame.instrument === a.frame.instrument || b.frame.instrument === test.history.instrument)
    return refuse("overlap, invalid frame or repeated instrument");
  if (a.needed || b.needed) return refuse("insufficient fresh support", [a.needed, b.needed]);
  const required = a.routed.length + b.routed.length;
  const fixed = BigInt(test.terms.fixedCost), margin = BigInt(test.terms.materiality);
  const threshold = fixed + (displacedTicks > margin ? displacedTicks : margin);
  const unavoidable = cost() + BigInt(required) * BigInt(probeCost);
  if (required > maxProbes || [a, b].some(p => project(test, p.potential, p) <= threshold + unavoidable))
    return refuse("even perfect remaining outcomes cannot clear the budget or materiality");
  const stopped = shouldStop?.();
  if (stopped) return refuse(stopped);
  const seen = new Set(test.history.readings);
  const selective = Boolean(test.rule.cuts.length || test.rule.segments || test.rule.lookup || test.rule.branches);
  let best: bigint | undefined;
  for (const [panel, cut] of [[a, validation], [b, replication]] as const) {
    const { frame, routed, outside } = panel;
    const report: Report = { pairs: frame.cases.length, active: routed.length, probes: 0, wins: 0, damage: 0,
      repeated: 0, gross: "0", stressed: "0", globalCeiling: null, error: frame.error, placebo: "0" };
    const cells = new Map([...panel.groups].map(k => [k, 0n]));
    let total = 0n, largest = 0n, drift = 0n, rival = panel.rival, safe = true;
    const read = (indices: number[], active: boolean) => {
      // Book the entire request before delivery, even on partial response.
      probes += indices.length;
      report.probes += indices.length;
      const rows = cut.meter(indices.slice());
      if (!Array.isArray(rows) || rows.length !== indices.length) return false;
      for (const [i, index] of indices.entries()) {
        const row = rows[i], original = frame.cases[index]!;
        if (!row || !integral(row.alternative, panel.floors[index]!) || !integral(row.placebo, -1e12) ||
            typeof row.intact !== "boolean") return false;
        const pair = { ...original, alternative: row.alternative, placebo: row.placebo, intact: row.intact };
        const key = signature(pair), repeat = seen.has(key);
        seen.add(key);
        if (repeat) report.repeated++;
        const amount = lower(pair, frame.error);
        const gain = BigInt(repeat ? Math.min(0, amount) : amount);
        if (!active) {
          // The direction of advantage reverses off-route. A duplicate loss
          // cannot buy a win for avoiding a switch, and gains still count.
          const rivalGain = repeat ? BigInt(Math.max(0,amount)) : gain;
          rival += rivalGain - BigInt(original.control - panel.floors[index]! - 2 * frame.error);
          safe &&= pair.intact;
          continue;
        }
        if (!pair.intact) report.damage++;
        if (gain > 0n) report.wins++;
        if (gain > largest) largest = gain;
        total += gain;
        drift += BigInt(Math.abs(pair.placebo));
        const context = pair.x.join(",");
        if (cells.has(context)) cells.set(context, cells.get(context)! + gain);
      }
      return true;
    };
    try {
      for (let offset = 0; offset < routed.length; offset += 32) {
        if (!read(routed.slice(offset, offset + 32), true)) return refuse("incomplete measurement");
        if (report.damage) return refuse("output mismatch");
        const unmeasured = Math.max(0, routed.length - offset - 32);
        if (!signGate(report.wins + unmeasured, routed.length, test.signDenominator))
          return refuse("insufficient positive signs");
      }
      const stressed = project(test, total - largest, panel);
      if ([...cells.values()].some(v => v <= 0n)) return refuse("unconfirmed operating context");
      best = best === undefined || stressed < best ? stressed : best;
      const remainingActive = panel === a ? b.routed.length : 0;
      if (best <= threshold + cost() + BigInt(remainingActive) * BigInt(probeCost))
        return refuse("below materiality after measurement and conversion costs");
      if ((selective || outside.length) && rival >= 0n) {
        // Attack the largest unresolved contribution first. Smaller batches
        // near the boundary avoid paying for an already settled contest.
        outside.sort((i, j) => frame.cases[j]!.control - frame.cases[i]!.control);
        for (let i = 0; i < outside.length && safe && rival >= 0n;) {
          const room = maxProbes - probes - remainingActive;
          const affordable = probeCost ? Number((best - threshold - cost() - 1n) / BigInt(probeCost)) - remainingActive : room;
          const count = Math.min(room, affordable, outside.length - i, rival < BigInt(frame.cases[outside[i]!]!.control) ? 1 : 32);
          if (count < 1) return refuse("unresolved alternative within remaining budget");
          if (!read(outside.slice(i, i + count), false)) return refuse("incomplete measurement");
          i += count;
        }
        if (safe && rival >= 0n) return refuse("unconditional switch is as good or better");
      }
      panels.push({ ...report, gross: String(project(test, total, panel)), stressed: String(stressed),
        globalCeiling: safe ? String(project(test, total + rival, panel)) : null, placebo: String(drift) });
    } catch {
      return refuse("measurement interrupted, reconcile the charged attempt");
    }
  }
  if (best === undefined || best <= threshold + cost()) return refuse("below materiality after all probes");
  return { status: "supported" as const, panels, probes, cost: String(cost()), forecastTicks: String(best - fixed - cost()) };
}

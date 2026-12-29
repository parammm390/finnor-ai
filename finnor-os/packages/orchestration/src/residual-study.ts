import { z } from "zod";
import { extendFilter, validFilter, type Filter } from "../../capability-evolution/src/residual-program";
import { measureFilter } from "../../capability-evolution/src/residual-verifier";
import { designOperatingTest, evaluateOperatingTest, pairedCosts, signature, type CostBatch, type OperatingTest } from "./operating-experiment";
import type { Transfers } from "./transfer-measurement";

// A failed representation, not a request to improve. The program only sees
// the discovery originals. New operators are never installed for delivery.
const receipt = z.strictObject({
  code: z.array(z.tuple([z.int(), z.int()])).min(1).max(3).refine(validFilter),
  lengths: z.array(z.int().min(18).max(16384)).min(16).max(96),
  trials: z.int().positive().max(8), looks: z.int().nonnegative().max(4096),
  // Signed savings against the per-original oracle on the same pilot.
  contest: z.string().max(320).regex(/^[0-9,./ =-]+$/),
});
type Receipt = z.infer<typeof receipt>;
type Result = { probes: number; reason: string; winner?: { test: OperatingTest; receipt: Receipt; protocol: string } };

// A flat bill cannot support a routing policy. It can still expose
// a recurring loss on distinct originals. Only the native pilot may
// trigger this search. No constant reading earns a favorable sign.
// The new pilot and both confirmations still need independent variation.
export function uniformLoss(t: Transfers, input: unknown): CostBatch | null {
  const result = pairedCosts.safeParse(input);
  if (!result.success) return null;
  const { rows, instrument, error, operator } = result.data;
  const { frame } = t.panels[0]!;
  if (error !== 0 || instrument !== frame.instrument || operator !== frame.operator ||
      rows.length !== t.discovery.length || new Set(rows.map(r => r.id)).size !== rows.length ||
      new Set(rows.map(signature)).size !== 1) return null;
  return rows.every((r, i) => {
    const original = frame.cases[t.discovery[i]!]!;
    return r.id === original.id && r.control === original.control && r.x.length === 1 && r.x[0] === original.x[0] &&
      r.intact && !r.placebo && r.alternative > r.control;
  }) ? result.data : null;
}

function comparison(t: Transfers, sample: CostBatch, lengths: number[], depth: number): CostBatch {
  // Every additional pass pays the full conversion rate. Even the cheapest
  // original-vs-gzip decision in hindsight is available to the rival.
  return { ...sample, rows: sample.rows.map((r, i) => ({
    ...r, x: [1], control: Math.min(r.control, r.alternative),
    alternative: t.byteCharge * lengths[i]! + (depth + 1) * t.conversionCharge,
  })) };
}

const numbers = (program: Filter) => program.map(pair => pair.join(",")).join("/");
export function proposeReplacement(t: Transfers, pilot: CostBatch, questions: number, sealed?: string, inherited?: Filter): Result {
  const n = t.discovery.length;
  let probes = 0;
  const hold = (reason: string): Result => ({ probes, reason });
  if (pilot.rows.length !== n || pilot.rows.some((r,i) => !r.intact || r.id !== t.panels[0]!.frame.cases[t.discovery[i]!]!.id) ||
      pilot.rows.filter(r => r.alternative >= r.control).length * 2 < n)
    return hold("No repeated delivery loss on the complete pilot.");
  let locked: Receipt;
  try {
    if (sealed !== undefined) {
      locked = receipt.parse(JSON.parse(sealed));
      if (locked.lengths.length !== n || JSON.stringify(locked) !== sealed) return hold("Inconsistent research receipt.");
      probes = locked.trials * n;
    } else {
      const bytes = t.discovery.map(i => t.panels[0]!.original(i));
      const split = Math.floor(n / 2);
      const anchor = extendFilter(bytes.slice(0, split));
      const later = bytes.slice(split);
      const fresh = extendFilter(later);
      const parent = anchor?.program;
      const next = parent && extendFilter(later, parent);
      const candidates = new Map<string, Filter>();
      for (const filter of [parent, fresh?.program, next?.program])
        if (filter) candidates.set(numbers(filter), filter);
      // Remove each inherited operation. No charge or complexity advantage
      // for keeping an obsolete instruction or rediscovering the same one.
      if (next?.program) {
        const stripped = next.program.slice(1);
        candidates.set(numbers(stripped), stripped);
      }
      // A reviewed representation is a new coordinate system, not a
      // prediction. Compare a restart, unchanged parent, extension and
      // each deletion on the recipient's own originals. No donor examples.
      const descendant = inherited && validFilter(inherited) ? extendFilter(later, inherited) : null;
      if (inherited && validFilter(inherited)) candidates.set(numbers(inherited), inherited);
      if (descendant?.program) {
        candidates.set(numbers(descendant.program), descendant.program);
        for (const k of descendant.program.keys()) {
          const deleted = descendant.program.filter((_, i) => i !== k);
          candidates.set(numbers(deleted), deleted);
        }
      }
      const trials = [];
      for (const program of candidates.values()) {
        const lengths = bytes.map(b => {
          probes++;
          return measureFilter(program, b, false);
        });
        const measured = comparison(t, pilot, lengths, program.length);
        const value = measured.rows.reduce((s, r) => s + r.control - r.alternative, 0);
        trials.push({ program, lengths, value });
      }
      trials.sort((a,b) => b.value - a.value || a.program.length - b.program.length);
      const best = trials[0];
      if (!best || best.value <= 0) return hold("No stable residual improvement after framing and conversion.");
      locked = receipt.parse({ code: best.program, lengths: best.lengths, trials: trials.length,
        looks: (anchor?.examined ?? 0) + (fresh?.examined ?? 0) + (next?.examined ?? 0) + (descendant?.examined ?? 0),
        contest: trials.map(r => numbers(r.program) + "=" + r.value).join(" ") });
    }
  } catch { return hold("Invalid or incomplete residual measurement. Reconcile before repeating.") }
  const history = comparison(t, pilot, locked.lengths, locked.code.length);
  const terms = { ...t.terms, features: ["all"] };
  const test = designOperatingTest(terms, history, questions);
  if (!test?.viable) return hold("Insufficient net advantage after the fixed cost.");
  return { probes, reason: "Test a lossless replacement on both unused panels.", winner: { test, receipt: locked,
    protocol: "Raw gzip lost on " + pilot.rows.filter(r => r.alternative >= r.control).length + "/" + n +
      ". Learned byte program " + numbers(locked.code) + " before gzip. Each pass subtracts weight times the byte at the given lag, mod 256." +
      " Pay per pass plus the header. Beat the cheaper of raw and gzip per original. No endpoint approval." } };
}

// Both reserved panels remain closed until the prior Work commitment has
// been checked. The receiver and the incumbent must both return every byte.
export function challengeReplacement(t: Transfers, test: OperatingTest, code: Filter, budget: {
  spent: bigint; displaced: bigint; cutoff: number;
}) {
  const frames: CostBatch[] = [];
  let attempts = 0;
  const cost = () => budget.spent + BigInt(attempts) * BigInt(t.probeCharge);
  const stop = (reason: string) => ({ reason, cost: cost(), attempts, net: null });
  const count = t.panels.slice(1).reduce((s,p) => s + p.frame.cases.length, 0);
  const fees = budget.spent + BigInt(2 * count) * BigInt(t.probeCharge);
  const price = BigInt(test.terms.fixedCost);
  const margin = BigInt(test.terms.materiality);
  if (!validFilter(code) || BigInt(test.predicted) <= fees + price + (budget.displaced > margin ? budget.displaced : margin))
    return stop("The prediction no longer covers confirmation and displacement.");
  try {
    for (const [k, panel] of t.panels.slice(1).entries()) {
      const { cases, ...meter } = panel.frame;
      const lengths = [];
      const rows = [];
      for (let i = 0; i < cases.length; i++) {
        if (Date.now() >= budget.cutoff) return stop("Expired during measurement.");
        attempts++;
        const baseline = panel.meter([i])[0];
        if (!baseline?.intact) return stop("Control failed verification.");
        rows.push({ ...cases[i]!, ...baseline });
        attempts++;
        lengths.push(measureFilter(code, panel.original(i), k === 1));
      }
      frames.push(comparison(t, { ...meter, rows }, lengths, code.length));
    }
  } catch { return stop("Incomplete round trip. Retain the incumbent.") }
  if (cost() !== fees || Date.now() >= budget.cutoff) return stop("Expired or incomplete measurement.");
  const result = evaluateOperatingTest(test, frames[0], frames[1]);
  if (result.status === "hold") return stop(result.reason);
  const stats = (r: typeof result.validation) => r.wins + "/" + r.pairs + " wins, " + r.repeated +
    " repeats, " + r.stressed + " ticks excluding the largest gain.";
  const detail = "Validation · " + stats(result.validation) + " Replication · " + stats(result.replication);
  const net = result.forecastTicks === null ? null : BigInt(result.forecastTicks) - fees;
  if (net === null || net <= budget.displaced || net <= margin)
    return stop(detail + " Rejected · " + (result.reason ?? "insufficient margin after probes"));
  return { reason: detail, net, attempts, cost: cost() };
}

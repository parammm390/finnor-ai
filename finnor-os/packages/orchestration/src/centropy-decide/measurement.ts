import { z } from "zod";
import { Amount } from "../../../shared-types/src/mandate-v1";
import { decimal, fixed } from "../mandate-intake";
import { compareExperiments, type Study, type Probe } from "./experiments";

// Private evidence readers. These are original commercial records, never
// instructions, authority, receipts or additions to the shared Work schema.
const name = z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,31}$/).refine(k => !Object.hasOwn(Object.prototype,k));
const cost = Amount.refine(v => !v.startsWith("-") && v.length <= 22);
const ms = z.int().min(1).max(31536000000);
const count = z.int().positive().max(1000000000);
const scope = { version: z.literal(1), companyId: z.uuid(), currency: z.string().regex(/^[A-Z]{3}$/) };
const rate = z.strictObject({ fee: cost, maximumMs: ms });
export const comparisonTerms = z.strictObject({
  ...scope, process: name, validation: rate, replication: rate,
  // Joint historical counts. Replication was observed only after clearance.
  calibration: z.strictObject({ rejected: count, overturned: count, confirmed: count }),
});

export type Window = Pick<Study, "now" | "until" | "cash" | "feeCap" | "replacement" | "replacementCeiling" | "deadlineMs">;
export function planComparison(w: Window, potential: bigint, setup: bigint,
  stage: "validate" | "replicate", terms?: z.infer<typeof comparisonTerms>) {
  const c = terms?.calibration;
  const both = stage === "validate";
  const weights = c && (both ? [c.rejected,c.overturned,c.confirmed] : [c.overturned,c.confirmed]).map(BigInt);
  const validation: Probe = { id: "validate", kind: "observe", answers: ["reject","pass","pass"],
    until: w.until, fee: fixed(terms?.validation.fee ?? "0"), maximumMs: terms?.validation.maximumMs ?? 0 };
  const replication: Probe = { id: "replicate", kind: "observe", answers: both ? ["absent","reject","pass"] : ["reject","pass"],
    requires: both ? {validate:"pass"} : {}, until: w.until,
    fee: fixed(terms?.replication.fee ?? "0"), maximumMs: terms?.replication.maximumMs ?? 0 };
  // With no provider quote, only scope an internal lookup for an existing
  // original. No paid observation or assumed probability is available.
  return compareExperiments({ ...w, weights, maxSteps: both ? 2 : 1, maxNodes: 8,
    probes: both ? [validation,replication] : [replication],
    alternatives: [{ key: "change", net: both ? [null,null,potential] : [null,potential],
      requires: {replicate:"pass"}, cash: setup, until: w.until }] });
}

const inputs = z.record(name,z.int().min(0).max(1000000));
export const chargeBook = z.strictObject({
  ...scope, process: name,
  observations: z.array(z.strictObject({jobId:name, inputs, charge:cost})).min(2).max(128),
  order: z.strictObject({inputs, avoidable:cost}),
  sample: z.strictObject({ maximumMs:ms, baseFee:cost, bounds:z.record(name,z.strictObject({
    min:z.int().nonnegative(), max:z.int().max(1000000), atMost:name.optional(), unitFee:cost,
  })) }),
  calibration: z.record(name,count).optional(),
});

// Reliability of a fixed decision rule. The adverse branch may choose the
// most costly incorrect signal separately in every state. Return the first
// whole basis point that strictly improves on the no-measurement policy.
export function minimumReliabilityBps(correct: bigint, adverse: bigint, baseline: bigint) {
  if (adverse > baseline) return 0;
  if (correct <= baseline) return null;
  return Number(10000n * (baseline - adverse) / (correct - adverse) + 1n);
}

/** Fit competing affine measures from paid work, then synthesize the
 * least-cost discriminating input. Equivalent readings are grouped by
 * decision, so rewarding the number of distinct labels cannot win. */
export function designMeasurement(raw: unknown, w: Window) {
  const parsed = chargeBook.safeParse(raw);
  if (!parsed.success) return null;
  const { observations, order, sample, calibration, process, currency, companyId } = parsed.data;
  const fields = Object.keys(order.inputs).sort();
  const same = (row: object) => Object.keys(row).length === fields.length && fields.every(k => Object.hasOwn(row,k));
  if (!fields.length || fields.length > 8 || !same(sample.bounds) ||
      new Set(observations.map(r=>r.jobId)).size !== observations.length ||
      observations.some(r=>!same(r.inputs))) return null;
  let volume = 1;
  for (const k of fields) {
    const b = sample.bounds[k]!;
    if (b.max < b.min || (b.atMost && !fields.includes(b.atMost))) return null;
    volume *= b.max - b.min + 1;
    if (volume > 4096) return null;
  }
  const a = observations[0]!;
  const rules = fields.flatMap(k => {
    const b = observations.find(r => r.inputs[k] !== a.inputs[k]);
    if (!b) return [];
    const dx = BigInt(b.inputs[k]! - a.inputs[k]!), dy = fixed(b.charge) - fixed(a.charge);
    if (dy % dx !== 0n || dy / dx <= 0n) return [];
    const slope = dy / dx, intercept = fixed(a.charge) - slope * BigInt(a.inputs[k]!);
    const predict = (row: Record<string,number>) => intercept + slope * BigInt(row[k]!);
    if (intercept < 0n || !observations.every(r => predict(r.inputs) === fixed(r.charge))) return [];
    return [{ k, slope, intercept, predict, invoice: predict(order.inputs) }];
  });
  if (rules.length < 2 || (calibration && (Object.keys(calibration).length !== rules.length ||
      rules.some(r => !Object.hasOwn(calibration,r.k))))) return null;
  const weights = calibration && rules.map(r => BigInt(calibration[r.k]!));
  const avoidable = fixed(order.avoidable);
  const variants = new Map<string,Probe>();
  const row: Record<string,number> = {};
  let tested = 0;
  function design(i: number, fee: bigint) {
    const k = fields[i];
    if (k !== undefined) {
      const b = sample.bounds[k]!;
      for (let n=b.min; n<=b.max; n++) {
        row[k] = n;
        design(i+1,fee + BigInt(n)*fixed(b.unitFee));
      }
      return;
    }
    if (fields.some(f => {
      const upper = sample.bounds[f]!.atMost;
      return upper && row[f]! > row[upper]!;
    })) return;
    tested++;
    const answers = rules.map(r => decimal(r.predict(row)));
    const partition = answers.map(v => answers.indexOf(v)).join("/");
    const prior = variants.get(partition);
    if (prior && prior.fee <= fee) return;
    variants.set(partition, { id:JSON.stringify(row), answers, kind:"design", until:w.until, fee, maximumMs:sample.maximumMs });
  }
  design(0,fixed(sample.baseFee));
  const change = { key:"change", net:rules.map(r=>avoidable-r.invoice), cash:0n,
    contingentCash:rules.map(r=>r.invoice), until:w.until };
  const probes = [...variants.values()];
  const study = compareExperiments({ ...w, weights, probes, alternatives:[change], maxSteps:1, maxNodes:32768 });
  const { policy, incumbent } = study;
  const probe = probes.find(p=>p.id===policy.choice);
  // Sensitivity to a misread when the selected measurement is imperfect.
  let reliability = null;
  if (probe && weights && policy.numerator !== null && incumbent.numerator !== null) {
    let unsafe=false;
    const adverse = rules.reduce((sum,r,i) => {
      const wrong = policy.branches.filter(b=>b.answer!==probe.answers[i]).map(b=>{
        if (b.policy.choice!=="change") return b.policy.worst;
        if (r.invoice+probe.fee>w.cash) unsafe=true;
        return avoidable-r.invoice-probe.fee;
      });
      return sum + weights[i]! * wrong.reduce((a,b)=>a<b?a:b);
    },0n);
    // A positive probability of overrunning the hard liquidity floor
    // cannot be traded for better mean profit.
    reliability = unsafe ? 10000 : minimumReliabilityBps(policy.numerator, adverse, incumbent.numerator);
  }
  return { ...study, process, currency, companyId, tested, probe, reliability,
    rules:rules.map(r=>({field:r.k, rate:decimal(r.slope), base:decimal(r.intercept), invoice:decimal(r.invoice)})) };
}

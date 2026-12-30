import { z } from "zod";
import { sha256 } from "../../../planning/src/canonical";

// All economic quantities are integral ticks of the one charter currency.
// A missing path is unknown. It must never be silently priced at zero.
export const label = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/);
export const hash = z.string().regex(/^sha256:[a-f0-9]{64}$/);
export const ticks = z.number().int().min(0).max(1e12);
const paths = ["without","build","buy","partner","hire","terms","substitute","stop"] as const;
const price = z.strictObject({
  development:ticks,access:ticks,adoption:ticks,rights:ticks,replication:ticks,maintenance:ticks,compute:ticks,
  verification:ticks,delay:ticks,displacement:ticks,
});
const offer = z.strictObject({
  route:z.enum(paths), evidence:hash, leadMs:ticks, adoptionMs:ticks,
  rights:z.enum(["verified","unresolved","refused"]), usableUntil:z.number().int().positive(),
  // Conservative incremental gross upon success and loss upon failure. Cost
  // line items are disjoint, incurred on either outcome, and paid up front.
  successBps:z.number().int().min(0).max(10000), gross:ticks, failureLoss:ticks, cost:price,
  funding:z.strictObject({committed:ticks,milestones:hash,rights:hash,failureOwner:label,
    legalReview:hash,independentAcceptance:hash}).optional(),
});
export const CapabilityNeed = z.strictObject({
  threshold:ticks, cashLimit:ticks, deadline:z.number().int().positive(),
  alternatives:z.array(offer).length(paths.length),
});

/** Measured operating gains can still fail to translate into adoption.
 * Loss on failure is separate from all up-front costs. Round toward loss. */
export function adoptionNet(terms:{successBps:number;failureLoss:number},gross:bigint,cost:bigint) {
  const p=BigInt(terms.successBps);
  const scaled=p*gross-(10000n-p)*BigInt(terms.failureLoss);
  return (scaled<0n ? scaled-9999n : scaled)/10000n-cost;
}

/** Rank only. A feasible third-party route needs a fresh decision via ACT.
 * No grant, expense, revenue recognition or effect is created here. */
export function compareCapability(input:unknown,now:number) {
  const need=CapabilityNeed.parse(input);
  if (!Number.isSafeInteger(now) || new Set(need.alternatives.map(q=>q.route)).size!==paths.length)
    throw Error("LAB_INCOMPLETE_ALTERNATIVES");
  const values=need.alternatives.map(q=>{
    const cash=Object.entries(q.cost).reduce((v,[k,n])=>k==="delay" || k==="displacement" ? v : v+BigInt(n),0n);
    const total=cash+BigInt(q.cost.delay)+BigInt(q.cost.displacement);
    const reserve=cash+BigInt(q.failureLoss);
    const net=adoptionNet(q,BigInt(q.gross),total);
    const readyAt=now+q.leadMs+q.adoptionMs;
    const reason=q.rights!=="verified" ? "rights" :
      !Number.isSafeInteger(readyAt) || readyAt>=Math.min(q.usableUntil,need.deadline) ? "time" :
      reserve>BigInt(need.cashLimit) ? "cash" :
      q.funding && BigInt(q.funding.committed)<reserve ? "funding" : null;
    if(q.route==="stop" && (q.gross || reserve || total || reason)) throw Error("LAB_UNSAFE_STOP");
    return {route:q.route, net, total, reserve, readyAt, reason, evidence:q.evidence};
  });
  // Exact ties protect the incumbent, then prefer less committed cash.
  const order=(q:typeof values[number])=>q.route==="without"?0:q.route==="stop"?1:2;
  const eligible=values.filter(q=>!q.reason).sort((a,b)=>a.net===b.net?
    order(a)-order(b)||Number(a.reserve-b.reserve)||paths.indexOf(a.route)-paths.indexOf(b.route):a.net>b.net?-1:1);
  const outside=eligible.find(a=>a.route!=="build")!;
  const incumbent=eligible.find(a=>a.route==="without")??eligible.find(a=>a.route==="stop")!;
  const winner=eligible[0]!.net>incumbent.net+BigInt(need.threshold) ? eligible[0]! : incumbent;
  const build=values.find(a=>a.route==="build")!;
  return {winner:winner.route, build, outside, requiredNet:outside.net+BigInt(need.threshold),
    alternatives:values.map(a=>({...a,total:String(a.total),reserve:String(a.reserve),net:String(a.net)})),
    executionAuthorityGranted:false as const};
}

// A mapping is explicit by causal quantity, not a similarity of column
// names. Keep units and incentive direction fixed even under translation.
const feature=z.strictObject({name:label,quantity:label,unit:label});
export const Mechanism=z.strictObject({mechanism:hash,incentive:hash,purpose:label,
  features:z.array(feature).min(1).max(6)});
type MechanismInput=z.infer<typeof Mechanism>;
export function alignMechanisms(source:MechanismInput,target:MechanismInput) {
  if(source.mechanism!==target.mechanism || source.incentive!==target.incentive ||
      source.purpose!==target.purpose || source.features.length!==target.features.length) return null;
  for(const m of [source,target]) {
    if(new Set(m.features.map(f=>f.quantity)).size!==m.features.length ||
       new Set(m.features.map(f=>f.name)).size!==m.features.length) return null;
  }
  const indices=source.features.map(f=>target.features.findIndex(t=>t.quantity===f.quantity&&t.unit===f.unit));
  return indices.includes(-1) ? null : indices;
}

const reading=z.number().int().min(-1e12).max(1e12);
const correction=z.strictObject({id:label,cluster:label,predicted:reading,original:reading,
  reference:reading,referenceError:ticks,instrumentError:ticks});
export const Recheck=z.strictObject({repeated:z.array(correction).min(1).max(256),
  fresh:z.array(correction).min(1).max(256),reference:label,instrument:label,
  referenceSource:hash,selection:hash});
type RecheckInput=z.infer<typeof Recheck>;

/** Paired contrasts on the same items and a separate prospective cut.
 * This is a diagnostic, never a new independent vote in validation. */
export function diagnoseMiss(raw:RecheckInput) {
  const x=Recheck.parse(raw);
  const items=[...x.repeated,...x.fresh];
  if(x.reference===x.instrument || new Set(items.map(i=>i.id)).size!==items.length ||
      new Set(items.map(i=>i.cluster)).size!==items.length)
    return {finding:"unresolved" as const,newVotes:0};
  const evidence=(r:typeof items[number])=>{
    const sensor=Math.abs(r.original-r.reference)>r.referenceError+r.instrumentError;
    const process=Math.abs(r.reference-r.predicted)>r.referenceError;
    return sensor && process ? "both" : sensor ? "instrument" : process ? "process" : "neither";
  };
  const diagnoses=items.map(evidence);
  const common=diagnoses.every(y=>y===diagnoses[0]) ? diagnoses[0]! : "mixed";
  const finding=common==="instrument"||common==="process" ? common : "unresolved";
  // Reconstruct the original squared residual, then replace one component
  // at a time. A negative interaction means the errors partly cancelled.
  // Keep point contrasts separate from uncertainty and never infer dollars.
  const decompose=(panel:typeof items)=>{
    let observed=0n, process=0n, sensor=0n, interaction=0n;
    for(const row of panel){
      const a=BigInt(row.original)-BigInt(row.reference);
      const b=BigInt(row.reference)-BigInt(row.predicted);
      observed+=(a+b)**2n;
      sensor+=a*a;
      process+=b*b;
      interaction+=2n*a*b;
    }
    return {observed:String(observed),sensorOnly:String(sensor),processOnly:String(process),interaction:String(interaction)};
  };
  return {finding,contrast:common,repeated:x.repeated.length,fresh:x.fresh.length,
    squaredResiduals:{disputed:decompose(x.repeated),fresh:decompose(x.fresh)},
    reference:x.referenceSource,diagnosticDigest:sha256(x),newVotes:0};
}

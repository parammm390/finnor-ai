import {createPublicKey, verify} from "node:crypto";
import {z} from "zod";
import {canonicalJson,sha256} from "../../../planning/src/canonical";
import type {MandateRevision} from "../../../shared-types/src/mission-ports";
import {operatingTerms,marginPanel,type CostBatch,type OperatingTest} from "../operating-experiment";
import {CapabilityNeed,Mechanism,alignMechanisms,compareCapability,Recheck,diagnoseMiss,hash,label,ticks} from "./capability";

const instant=z.number().int().positive();
const signature=z.string().regex(/^[A-Za-z0-9_-]{86}$/);
const selection=z.strictObject({id:label,original:label,cluster:label});
const sample=z.strictObject({
  site:label, acquiredAt:instant, cohort:z.array(selection).min(16).max(768),
  // Calibrate against known, independently identified controls. Unknown
  // error is not equivalent to a zero-error meter.
  reference:label, calibration:hash,
  controls:z.array(z.strictObject({truth:ticks,reading:ticks})).min(3).max(64),
});
const charter=z.strictObject({
  question:hash, priorArt:z.array(hash).min(1).max(16), rivals:z.array(hash).min(2).max(8),
  prediction:hash, falsifier:hash, fallback:hash, selection:hash, registeredAt:instant,
  validationRoster:hash, replicationRoster:hash, eligibility:Mechanism, need:CapabilityNeed,
  // The only thing carried across businesses is a numeric operand. It is
  // freshly fitted on the recipient's history and checked against its rival.
  transfer:z.strictObject({origin:hash,source:Mechanism,program:z.strictObject({
    scale:z.number().int().min(1).max(1e6),
    terms:z.array(z.tuple([z.number().int().min(-1e9).max(1e9),z.number().int().min(0).max(6),
      z.number().int().min(0).max(6)])).min(1).max(12)}),rights:hash,expiresAt:instant,
    reviewerSignature:signature}).optional(),
});
const gate=z.strictObject({sourceVersion:z.number().int().positive(),decision:z.enum(["shadow","canary","released","rollback"]),
  issuedAt:instant, expiresAt:instant, maxVolume:ticks, users:z.array(z.uuid()).min(1).max(32),
  decisionDigest:hash, signature,fieldReview:z.strictObject({canary:hash,independentReceipt:hash,
    adoption:hash,netEffect:hash,rollback:hash}).optional()});
const common={
  schema:z.literal("finnor.paired-costs.v2"),workInputId:z.uuid(),opportunity:z.string().min(1).max(256),
  terms:operatingTerms,measurements:marginPanel,sample,signature,
};
const log=z.discriminatedUnion("stage",[
  z.strictObject({...common,stage:z.literal("history"),charter}),
  z.strictObject({...common,stage:z.literal("validation"),registration:hash}),
  z.strictObject({...common,stage:z.literal("replication"),registration:hash,gate:gate.optional(),recheck:Recheck.optional()}),
]);
type RecordV2=z.infer<typeof log>;
type History=Extract<RecordV2,{stage:"history"}>;
type Replication=Extract<RecordV2,{stage:"replication"}>;
type Scope=ReturnType<typeof researchScope>;
type Subjects={sources:{source:string;version:string;cutoff:number}[];pending?:string[]};
const names=["history","validation","replication","approval"] as const;
type Purpose=typeof names[number];

export function researchScope(r:MandateRevision,ids:string[]){
  const m=r.mandate;
  return {schema:"centropy.research.scope.v2",tenant:m.tenantId,work:m.workId,input:m.workInputId,
    owner:r.ownerId,company:m.basis?.companyId,entity:m.basis?.reportingEntityId,epoch:r.policy?.epoch,
    authority:r.authorityRevision,generation:r.generation,sources:ids};
}
function authentic(purpose:Purpose,scope:Scope,content:unknown,encoded:string) {
  try {
    const pins=JSON.parse(process.env.FINNOR_LAB_VERIFIERS??"{}") as Record<Purpose,string>;
    const keys=names.map(n=>{
      if(!pins[n]?.startsWith("-----BEGIN PUBLIC KEY-----")) throw Error("missing key");
      return createPublicKey(pins[n]);
    });
    if(keys.some((k,i)=>k.asymmetricKeyType!=="ed25519"||keys.slice(0,i).some(p=>k.equals(p)))) return false;
    return verify(null, Buffer.from(canonicalJson({purpose,scope,content})), keys[names.indexOf(purpose)]!,
      Buffer.from(encoded,"base64url"));
  } catch {return false}
}

// Explicitly remove the separate approval before verifying the observer's
// evidence. The approval covers the two exact observations, not vice versa.
export function observerContent(record:RecordV2) {
  if(record.stage==="replication"){
    const {gate:unused,signature:ignored,...data}=record;
    return data;
  }
  const {signature:ignored,...data}=record;
  return data;
}
export function roster(sample:Pick<RecordV2["sample"],"site"|"cohort">) {
  return sha256({site:sample.site,cohort:sample.cohort});
}
function calibrated(record:RecordV2) {
  const {rows,instrument,error}=record.measurements;
  const {reference,controls,cohort}=record.sample;
  const charges=rows.flatMap(r=>[r.control,r.alternative]);
  if(reference===instrument || new Set(controls.map(c=>c.truth)).size<3 ||
     Math.min(...controls.map(c=>c.truth))>Math.min(...charges) ||
     Math.max(...controls.map(c=>c.truth))<Math.max(...charges) ||
     controls.some(c=>Math.abs(c.truth-c.reading)>error)) return false;
  return cohort.length===rows.length && rows.every((r,i)=>r.id===cohort[i]?.id) &&
    (["id","cluster","original"] as const).every(k=>new Set(cohort.map(r=>r[k])).size===cohort.length);
}

export function readStudy(raw:unknown,r:MandateRevision,study:Subjects,index:number,now:number,sourceVersion:number) {
  const result=log.safeParse(raw);
  if(!result.success || !r.policy || !r.authorityRevision || !r.mandate.basis) return null;
  const record=result.data;
  const scope=researchScope(r,study.pending??study.sources.map(s=>s.source));
  if(scope.sources.length!==3 || new Set(scope.sources).size!==3 || record.stage!==names[index] ||
      record.workInputId!==scope.input || record.terms.unit!==r.mandate.reportingCurrency ||
      record.sample.acquiredAt>now || !calibrated(record) ||
      !authentic(record.stage,scope,observerContent(record),record.signature)) return null;
  // A rotation, correction or rollback creates a new immutable source
  // version. Re-encoding an older approval cannot grant the next version.
  if(record.stage==="replication" && record.gate && record.gate.sourceVersion!==sourceVersion) return null;
  if(record.stage!=="history") return record;
  const x=record.charter;
  if(x.registeredAt<record.sample.acquiredAt || x.registeredAt>now || x.need.deadline<=now ||
      new Set(x.rivals).size!==x.rivals.length || x.validationRoster===x.replicationRoster ||
      sha256(record.terms.features)!==sha256(x.eligibility.features.map(f=>f.name)) ||
      !alignMechanisms(x.eligibility,x.eligibility)) return null;
  return record;
}
export function planStudy(history:History,scope:Scope,now:number) {
  const x=history.charter;
  const terms=history.terms;
  let assessment:ReturnType<typeof compareCapability>;
  try { assessment=compareCapability(x.need,now) } catch {return null}
  const {build,requiredNet}=assessment;
  if(build.total!==BigInt(terms.fixedCost) || build.reason || assessment.winner!=="build" ||
     build.net<=requiredNet) return {decision:"hold" as const,reason:
       "Keep the fallback. Capability comparison favors "+assessment.winner+
       ". Verify costs, rights, funding and adoption before any procurement. Comparison "+sha256(assessment.alternatives)};
  let prior: {origin:string;program:NonNullable<typeof x.transfer>["program"]}|undefined;
  if(x.transfer){
    const {reviewerSignature,...transfer}=x.transfer;
    const order=alignMechanisms(transfer.source,x.eligibility);
    if(!order || transfer.expiresAt<=now ||
       !authentic("approval",scope,{transfer,eligibility:x.eligibility},reviewerSignature)) return null;
    const renumber=(axis:number)=>axis===0?0:order[axis-1]===undefined?-1:order[axis-1]!+1;
    const terms=transfer.program.terms.map(([v,i,j]):[number,number,number]=>{
      const a=renumber(i),b=renumber(j);
      return [v,Math.min(a,b),Math.max(a,b)];
    });
    if(terms.some(([v,i])=>!v || i<0)) return null;
    prior={origin:transfer.origin.slice(7),program:{...transfer.program,terms}};
  }
  const deadline=Math.min(x.need.deadline,x.transfer?.expiresAt??Infinity,
    x.need.alternatives.find(a=>a.route==="build")!.usableUntil);
  return {decision:"study" as const,history,scope,prior,deadline,requiredNet,
    statement:"Registered "+sha256(x)+". Full cost "+build.total+" ticks. Beat "+assessment.outside.route+
      " plus threshold, net > "+requiredNet+" ticks. Maximum exposure "+x.need.cashLimit+
      ". Require preselected independent sites, calibrated instruments and separate release."};
}
export type Protocol=Extract<NonNullable<ReturnType<typeof planStudy>>,{decision:"study"}>;
export type Registration={registration:string;predictor:string;validation:string|null;replication:string|null;
  commitment:string|null;committed:number|null};

export function assessChallenge(plan:Protocol,test:OperatingTest,first:RecordV2,second:RecordV2,
  prereg:Registration,now:number) {
  const h=plan.history;
  const reject=(reason:string)=>({accepted:false as const,reason});
  if(first.stage!=="validation" || second.stage!=="replication" || now>=plan.deadline ||
      !prereg.committed || !prereg.commitment || prereg.validation || prereg.replication ||
      prereg.commitment!==first.registration || prereg.commitment!==second.registration ||
      h.charter.registeredAt>prereg.committed || first.sample.acquiredAt<=prereg.committed ||
      second.sample.acquiredAt<=first.sample.acquiredAt || second.sample.acquiredAt>now ||
      first.sample.site===second.sample.site || second.sample.site===h.sample.site ||
      first.measurements.operator===second.measurements.operator ||
      h.measurements.operator===second.measurements.operator ||
      first.sample.calibration===second.sample.calibration ||
      roster(first.sample)!==h.charter.validationRoster || roster(second.sample)!==h.charter.replicationRoster)
    return reject("No independently registered prospective replication.");
  const all=[...h.sample.cohort,...first.sample.cohort,...second.sample.cohort];
  for(const key of ["id","cluster","original"] as const) {
    if(new Set(all.map(i=>i[key])).size!==all.length) return reject("Shared origins or causes. Require new independent cases.");
  }
  // Verify each attestation again on use so a rotated signer cannot leave
  // an old approval effective in a pending Work decision.
  for(const r of [h,first,second]){
    if(!authentic(r.stage,plan.scope,observerContent(r),r.signature) || !calibrated(r) ||
       sha256(r.terms)!==sha256(test.terms) || r.opportunity!==h.opportunity)
      return reject("Evidence or verifier changed.");
  }
  const digest=decisionIdentity(prereg.commitment,first,second);
  const decision=second.gate;
  if(!decision) return reject("Shadow only. Independent approval pending. "+digest);
  const {signature:sig,...fields}=decision;
  if(decision.decisionDigest!==digest || !authentic("approval",plan.scope,fields,sig) ||
     !decision.users.includes(plan.scope.owner) || decision.issuedAt<second.sample.acquiredAt ||
     decision.issuedAt>now || now>=decision.expiresAt)
    return reject("No current independent release for this evidence and principal.");
  if(decision.decision==="rollback" || decision.decision==="shadow")
    return reject("Use the prior fallback. Review state "+decision.decision+". "+digest);
  if(decision.decision==="released" && (!decision.fieldReview || decision.fieldReview.canary!==digest))
    return reject("Require independent on-site use and rollback evidence for this bounded candidate.");
  if(test.terms.volume>decision.maxVolume ||
      (decision.decision==="canary" && decision.maxVolume>Math.min(first.measurements.rows.length,second.measurements.rows.length)))
    return reject("Rollout exceeds the authorized population.");
  return {accepted:true as const,decision:decision.decision,digest,expiresAt:Math.min(plan.deadline,decision.expiresAt)};
}

export function decisionIdentity(commitment:string,first:RecordV2,second:Replication) {
  return sha256({commitment,validation:observerContent(first),replication:observerContent(second)});
}

/** References are strictly diagnostic and never enter fit or replay. */
export function unexpectedEvidence(second:RecordV2,validation:CostBatch) {
  if(second.stage!=="replication" || !second.recheck) return "";
  const check=second.recheck;
  const disputed=new Map(validation.rows.map(row=>[row.id,row]));
  const used=new Set(second.measurements.rows.map(r=>r.id));
  if(check.instrument!==validation.instrument ||
     !check.repeated.every(p=>disputed.has(p.id) && p.original===disputed.get(p.id)!.control-disputed.get(p.id)!.alternative) ||
     check.fresh.some(p=>disputed.has(p.id)||used.has(p.id))) return " Unresolved reference identity.";
  const result=diagnoseMiss(check);
  return " Independent recheck: "+result.finding+". No new votes. "+sha256(check);
}

import {createPublicKey,verify} from "node:crypto";
import {z} from "zod";
import {scanFindings,type Db} from "@finnor/db";
import {canonicalJson,sha256} from "../../../planning/src/canonical";
import {hash,label,ticks} from "./capability";

const basisPoints=z.number().int().min(0).max(10000);
const source=z.strictObject({document:hash,publishedAt:z.iso.datetime(),
  level:z.enum(["claim","independent_replication","local_replay","field"])});
const signed=z.string().regex(/^[A-Za-z0-9_-]{86}$/);
const Forecast=z.strictObject({
  schema:z.literal("centropy.technology-watch.v1"),tenantId:z.uuid(),id:label,domain:label,
  registeredAt:z.iso.datetime(),resolvesAt:z.iso.datetime(),source,
  incumbent:hash,candidate:hash,bottleneck:label,probabilityBps:basisPoints,baseRateBps:basisPoints,
  event:hash,customerEffect:hash,interface:hash,permission:hash,thesis:hash,fallback:hash,
  evaluationBudgetMicros:ticks,expectedEvaluationMicros:ticks,
});
const item=z.strictObject({forecast:Forecast,signature:signed,
  resolution:z.strictObject({forecastDigest:hash,observedAt:z.iso.datetime(),eventOccurred:z.boolean(),
    source,signature:signed}).optional()});
const horizons=[3,6,12] as const;
function dueAt(timestamp:string,months:number) {
  const t=new Date(timestamp), day=t.getUTCDate();
  t.setUTCDate(1);
  t.setUTCMonth(t.getUTCMonth()+months);
  const end=new Date(t);end.setUTCMonth(end.getUTCMonth()+1,0);
  t.setUTCDate(Math.min(day,end.getUTCDate()));
  return t.getTime();
}
function valid(key:ReturnType<typeof createPublicKey>,body:unknown,sig:string) {
  return key.asymmetricKeyType==="ed25519" &&
    verify(null,Buffer.from(canonicalJson(body)),key,Buffer.from(sig,"base64url"));
}

/** Verify a pinned, versioned feed. Neither a web page nor a generated
 * recommendation is allowed to resolve its own prediction. */
export function dueResearchReviews(tenantId:string,now:number,env:Readonly<Record<string,string|undefined>>=process.env) {
  const entries:Array<{id:string;tenantId:string;scanType:string;summary:string;details:Record<string,unknown>}>=[];
  const raw=env.FINNOR_LAB_WATCH;
  if(!raw || raw.length>131072 || !Number.isSafeInteger(now))return entries;
  const feed=z.array(z.unknown()).max(64).parse(JSON.parse(raw));
  const keys=[env.FINNOR_LAB_FORECAST_KEY,env.FINNOR_LAB_RESOLUTION_KEY].map(p=>{
    if(!p?.startsWith("-----BEGIN PUBLIC KEY-----"))throw Error("LAB_WATCH_KEYS");
    return createPublicKey(p);
  });
  if(keys[0]!.equals(keys[1]!))throw Error("LAB_WATCH_SEPARATION");
  const ids=new Set<string>();
  for(const raw of feed){
    const result=item.safeParse(raw);
    if(!result.success)continue;
    const {forecast:f,signature,resolution}=result.data;
    if(f.tenantId!==tenantId || !valid(keys[0]!,f,signature) || f.candidate===f.incumbent ||
       Date.parse(f.registeredAt)>now || Date.parse(f.source.publishedAt)>Date.parse(f.registeredAt) ||
       Date.parse(f.resolvesAt)<=Date.parse(f.registeredAt))continue;
    if(ids.has(f.id))throw Error("LAB_WATCH_CONFLICT");
    ids.add(f.id);
    const digest=sha256(f);
    const key=(token:string)=>sha256([tenantId,digest,token]).slice(7,39);
    const propose=(token:string,summary:string,details:Record<string,unknown>)=>entries.push({
      id:key(token),tenantId,scanType:"technology_review",summary,details:{...details,forecast:f,
        forecastDigest:digest,executionAuthorityGranted:false}});
    let resolved=false;
    if(resolution){
      const {signature:proof,...value}=resolution;
      const observed=Date.parse(value.observedAt);
      if(valid(keys[1]!,value,proof) && value.forecastDigest===digest &&
          observed>=Date.parse(f.resolvesAt) && observed<=now &&
          Date.parse(value.source.publishedAt)<=observed && Date.parse(value.source.publishedAt)>=Date.parse(f.registeredAt) &&
          value.source.document!==f.source.document && value.source.level!=="claim"){
        const outcome=value.eventOccurred ? 10000:0;
        const brier=(p:number)=>(p-outcome)**2/1e8;
        propose("resolved","Resolve the technology forecast against its independent reference.",{
          resolution:value,brier:brier(f.probabilityBps),baseBrier:brier(f.baseRateBps),
          recommendation:value.eventOccurred?"review_evidence":"retain_fallback"});
        resolved=true;
      }
    }
    if(resolved)continue;
    if(now>=Date.parse(f.resolvesAt)){
      propose("missing","Independent evidence is overdue. Keep this forecast unscored.",{decision:"await_reference"});
      continue;
    }
    const months=[...horizons].reverse().find(h=>now>=dueAt(f.registeredAt,h));
    if(!months)continue;
    const affordable=f.expectedEvaluationMicros<=f.evaluationBudgetMicros;
    const decision=!affordable?"hold_budget":months===3?"compare_bottleneck":months===6?"prepare_interface_and_permission":"test_thesis_and_fallback";
    const summary=!affordable?"Hold the technology review until a study fits its budget.":
      months===3?"Compare the new method with the incumbent on the current bottleneck.":
      months===6?"Review the required interface, data and permission before adoption.":
      "Challenge the business thesis against its fallback before retiring any method.";
    propose(String(months),summary,{months,decision,dueAt:new Date(dueAt(f.registeredAt,months)).toISOString()});
  }
  return entries;
}

// Same owner-digest staging table as learning_digest. A deterministic row
// identity makes concurrent scheduler retries idempotent, even after delivery.
export async function stageResearchReviews(db:Db,tenantId:string,now:number) {
  let rows:ReturnType<typeof dueResearchReviews>;
  try {rows=dueResearchReviews(tenantId,now)}
  catch {return {state:"invalid_feed" as const,staged:0}}
  if(!rows.length)return {state:"idle" as const,staged:0};
  const inserted=await db.insert(scanFindings).values(rows).onConflictDoNothing().returning({id:scanFindings.id});
  return {state:"review" as const,staged:inserted.length};
}

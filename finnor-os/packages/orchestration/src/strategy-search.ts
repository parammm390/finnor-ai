import { ExperimentRational } from "../../epistemic-runtime/src/experiment-numerics";
import { allocationRef, parseAllocationResource, sameAllocationRef } from "../../epistemic-runtime/src/allocation-contracts";
import { allocationSchedule, verifyCanonicalResourceSchedules } from "../../epistemic-runtime/src/allocation-resource-check";
import { epistemicHash } from "../../epistemic-runtime/src/source-precedence";
import type { Payment } from "./strategy-trade";
import type { StrategyContext, StrategyGoal, StrategyMethod } from "./strategy-records";

export type SharedLot = {
  activity:string; resource:string; quantity:string; maxUses:number;
  committedMinor:string; costMinor:string; displacedMinor:string; evidence:string; right:string;
};
export type Candidate = {
  reuse?:SharedLot;
  id: string; method: string; need: string; kind: StrategyMethod["kind"]; economicUnit: string; units: number;
  netMinor: string; costMinor: string; committedMinor: string; opportunityCostMinor: string; unitBenefitMinor: string;
  earliest: number; latest: number; duration: number; validUntil: number; receiptDelay: number;
  resources: StrategyMethod["resources"]; blockers: string[]; payment: Payment | null;
};

type Slot = { option: Candidate; start: number };
export type FieldLimits = {
  frontier?:Plan[];
  certain?:(id:string)=>boolean;
  limits: Map<string,number[]>;
  extra?: { resource:string; available:number[]; feeMinor:string; validUntil:string; id:string };
};
export type Plan = {
  totalCostMinor?:string;
  reuseCredits?:{activity:string;order:string;original:string;quantity:string;asset:string;costMinor:string;start:number}[];
  supplement?:{ id:string; at:string; feeMinor:string }; netMinor: string; minimumCashMinor: string; exposureMinor: string; key: string;
  schedule: { id: string; method: string; start: number; endExclusive: number; debitAt: string;
    forecastReceiptAt: string; debitMinor: string }[] };
const stamp = (ms: number) => new Date(ms).toISOString();
const order = (a: string, b: string) => a < b ? -1 : a > b ? 1 : 0;
const difference = (a: string, b: string) => BigInt(a) < BigInt(b) ? -1 : BigInt(a) > BigInt(b) ? 1 : 0;
export const rank = (a: Plan, b: Plan) => difference(b.netMinor, a.netMinor)
  || difference(a.exposureMinor, b.exposureMinor) || a.schedule.length - b.schedule.length || order(a.key, b.key);

/** Reconstruct the resource vector from starts for every plan, including
 * doing nothing. Never infer a free resource from a missing snapshot row.
 * No expected sale releases cash, even when collection is forecast early. */
function checker(goal: StrategyGoal, ctx: StrategyContext) {
  const { resources, outstanding, snapshotDigest } = ctx.allocation;
  const { horizon } = goal, first = Date.parse(horizon.startAt);
  const at = (period: number) => first + period * horizon.periodMs;
  if (!resources.length || resources.length > 16 || epistemicHash({ resources, outstanding }) !== snapshotDigest)
    throw Error("incomplete-allocation-cut");
  for (const { ref, revision, priorRef, ...r } of resources) {
    parseAllocationResource(r);
    const expected = allocationRef("S5", "allocation-resource:" + r.resourceId + ":" + revision, { ...r, revision, priorRef });
    if (!sameAllocationRef(ref, expected) || r.tenantId !== ctx.tenantId || r.revoked || !r.permittedRoots.some(root =>
        root.entityId === goal.root.entityId && root.entityType === goal.root.entityType)
        || r.availability.some(a => a.amount === null || a.basis !== "REPORTED_AVAILABLE")
        || Date.parse(r.asOf) > ctx.now || !(Date.parse(r.knowledgeAt) <= ctx.now && ctx.now < Date.parse(r.validUntil)))
      throw Error("inapplicable-allocation-cut");
  }
  const index = new Map(resources.map(r => [r.resourceId, r]));
  const opening = BigInt(goal.openingMinor) - BigInt(goal.heldMinor);
  const prior = goal.commitments.map(c => ({ at: Date.parse(c.at), amount: BigInt(c.amountMinor) }));
  // Valid for this synchronous comparison only. Neither approvals nor the
  // financial outcome are cached. Distinct cash positions, rights, windows,
  // conditional units and commitments are checked on every path.
  const verified=new Map<string,Pick<ReturnType<typeof verifyCanonicalResourceSchedules>,"feasible"|"reasons">>();
  const clock=stamp(ctx.now);
  const expiry=new Map(resources.map(r=>[r.resourceId,Date.parse(r.validUntil)]));
  const dates=new Map<number,string>();
  const date=(ms:number)=>{
    const prior=dates.get(ms);
    if(prior!==undefined)return prior;
    const value=stamp(ms);
    if(dates.size<256)dates.set(ms,value);
    return value;
  };
  const unused=Array<bigint>(horizon.periods+1).fill(0n);
  const floor=BigInt(goal.liquidityFloorMinor),approval=BigInt(goal.approvalLimitMinor),loss=BigInt(goal.lossLimitMinor);
  return (slots: Slot[],field?:FieldLimits): Plan | string => {
    const units = new Set<string>(), methods = new Set<string>();
    const debits = prior.slice(), schedule: Plan["schedule"] = [];
    const consumed = new Map<string, bigint[]>();
    let supplement:Plan["supplement"];
    let lots:Map<string,{uses:number;original:string}>|undefined;
    const credits:NonNullable<Plan["reuseCredits"]>=[];
    let exposure = 0n, net = 0n, downside = 0n;
    for (const { option: o, start } of slots) {
      const end = start + o.duration;
      if (units.has(o.economicUnit)) return "overlap:" + o.economicUnit;
      if (methods.has(o.method)) return "shared-supply:" + o.method;
      units.add(o.economicUnit); methods.add(o.method);
      if (o.blockers.length || start < o.earliest || start > o.latest || at(start) < ctx.now
        || end > horizon.periods || at(end) >= o.validUntil) return "window:" + o.id;
      // Reconstruct the lot independently of the pruning path. Only the
      // same upstream event in exactly the same window is shareable.
      let credit:SharedLot|undefined;
      if(o.reuse) {
        const lot=o.reuse, key=JSON.stringify([lot.activity,start,end]);
        lots??=new Map();
        const prior=lots.get(key);
        if(prior){
          if(++prior.uses>lot.maxUses)return "lot-limit:"+lot.activity;
          credit=lot;
          credits.push({activity:lot.activity,order:o.id,original:prior.original,quantity:lot.quantity,
            asset:lot.resource,costMinor:lot.costMinor,start});
        } else lots.set(key,{uses:1,original:o.id});
      }
      for (const use of o.resources) {
        const r = index.get(use.id);
        if (!r || r.unit !== use.unit || at(end) >= expiry.get(r.resourceId)!) return "resource-unavailable:" + use.id;
        let usage=consumed.get(r.resourceId);
        if(!usage){usage=unused.slice();consumed.set(r.resourceId,usage);}
        const quantity=BigInt(use.amount)-(credit?.resource===use.id?BigInt(credit.quantity):0n);
        if(quantity<0n)throw Error("invalid-shared-load");
        for (let t = start; t < (use.timing === "start" ? start + 1 : end); t++) {
          usage[t]=usage[t]!+quantity;
          if (!field) continue;
          const base=field.limits.get(r.resourceId)?.[t];
          if(base===undefined) throw Error("missing-stock-cut");
          if (usage[t]!<=BigInt(base)) continue;
          const extra=field.extra;
          if(!extra || extra.resource!==r.resourceId || at(t+1)>=Date.parse(extra.validUntil)
            || usage[t]!>BigInt(base)+BigInt(extra.available[t]!)) return "RESOURCE_LIMIT:"+r.resourceId+":"+t;
          if(!supplement || date(at(t))<supplement.at)
            supplement={id:extra.id,feeMinor:extra.feeMinor,at:date(at(t))};
        }
      }
      const committed=BigInt(o.committedMinor)-BigInt(credit?.committedMinor??0);
      const saved=BigInt(credit?.costMinor??0);
      exposure+=committed; downside+=BigInt(o.costMinor)-saved; net+=BigInt(o.netMinor)+saved;
      // A receipt-conditioned transfer is matched atomically by the original
      // commercial checker. Keep its full exposure and absent-receipt debt.
      // Fixed and independently reserved sums remain withheld from entry.
      const conditional = o.payment?.trigger === "on-collection"
        ? BigInt(o.payment.deferred) - BigInt(o.payment.reserved) : 0n;
      const debit = committed - conditional;
      debits.push({ at: at(start), amount: debit });
      schedule.push({ id: o.id, method: o.method, start, endExclusive: end, debitAt: date(at(start)),
        forecastReceiptAt: o.payment?.late ?? date(at(end) + o.receiptDelay * 86400000), debitMinor: String(debit) });
    }
    if (supplement) {
      const cost=BigInt(supplement.feeMinor);
      exposure+=cost; downside+=cost; net-=cost;
      debits.push({at:Date.parse(supplement.at),amount:cost});
    }
    if (exposure > approval) return "approval-limit";
    if (downside > loss) return "loss-limit";
    let cash = opening;
    for (const debit of debits.sort((a, b) => a.at - b.at)) {
      cash -= debit.amount;
      if (cash < floor) return "liquidity:" + stamp(debit.at);
    }
    if (cash < floor) return "opening-liquidity";
    // Canonical quantities here are integers. Sum them exactly once.
    // Include every period and the terminal zero in original resource order.
    // Only a new physical vector needs conversion into S5 rationals.
    const vector=field?resources.map(r=>(consumed.get(r.resourceId)??unused).join(",")).join("|"):null;
    let checked=vector===null?undefined:verified.get(vector);
    if(!checked) {
      const increment=allocationSchedule(resources,horizon.periods);
      for(const [id,usage] of consumed) {
        const row=increment.get(id)!;
        for(let t=0;t<usage.length;t++)if(usage[t])row[t]=new ExperimentRational(usage[t]!);
      }
      const {feasible,reasons}=verifyCanonicalResourceSchedules({horizon,knowledgeAt:clock,resources,outstanding,
        paths:[{id:"strategy",increment}]});
      checked={feasible,reasons};
      if(vector!==null && verified.size<256)verified.set(vector,checked);
    }
    if (!checked.feasible) {
      if (!checked.reasons.length || checked.reasons.some(r => !/^(RESOURCE_LIMIT|COVENANT_LIMIT):/.test(r)))
        throw Error("incomplete-capacity-proof");
      return checked.reasons.find(r => r.startsWith("RESOURCE_LIMIT:")) ?? checked.reasons[0]!;
    }
    schedule.sort((a, b) => a.start - b.start || order(a.id, b.id));
    // Equivalent start permutations do not crowd the strongest different alternative out of the comparison.
    return { ...(supplement?{supplement}:{}), ...(field?{totalCostMinor:String(downside)}:{}),
      ...(credits.length?{reuseCredits:credits}:{}), netMinor: String(net), exposureMinor: String(exposure), minimumCashMinor: String(cash),
      schedule, key: JSON.stringify([...slots].map(s => s.option.id).sort()) };
  };
}

export function searchStrategies(goal:StrategyGoal,candidates:Candidate[],ctx:StrategyContext,truncated:boolean) {
  return solve(candidates,ctx,truncated,()=>checker(goal,ctx));
}

/** The portfolio owner uses a single frozen cut across counterfactual worlds.
 * No function or memo escapes into the review, next request or commit. */
export function fieldWorlds(goal:StrategyGoal,ctx:StrategyContext) {
  let validate:ReturnType<typeof checker>|undefined;
  const current=()=>validate??=checker(goal,ctx);
  return (candidates:Candidate[],maxNodes:number,truncated:boolean,field:FieldLimits)=>
    solve(candidates,{...ctx,maxNodes},truncated,current,field);
}

function solve(candidates: Candidate[], ctx: StrategyContext, truncated: boolean,
  current:()=>ReturnType<typeof checker>,field?:FieldLimits) {
  const blockers = new Set(candidates.flatMap(c => c.blockers));
  const options = candidates.filter(c => !c.blockers.length).sort((a, b) =>
    Number(b.kind === "existing") - Number(a.kind === "existing") || difference(b.netMinor, a.netMinor) || order(a.id, b.id));
  let visited = 0, interrupted = false, incumbent: Plan | null = null, idle: Plan | null = null;
  const ties:Plan[]=[];
  let tiedCount=0;
  const leaders: Plan[] = [], path: Slot[] = [];
  const cap = Math.min(20_000, ctx.maxNodes);
  try {
    const check = current();
    // Prune impossible starts directly from the calendar before materializing
    // a child. Every field use is canonical, positive and charged each period.
    // The final S5 check remains authoritative for obligations and covenants.
    const free=new Map<string,bigint[]>();
    if(field) for(const [id,limit] of field.limits)
      free.set(id,limit.map((n,i)=>BigInt(n)+BigInt(field.extra?.resource===id?field.extra.available[i]!:0)));
    // A single-window fractional packing relaxation is an upper bound:
    // it allows partial orders and ignores extra charges and obligations.
    // Preserve the runner-up and every tie. Multi-window and contingent
    // searches still use full enumeration under the same shared cap.
    const resource=options[0]?.resources[0]?.id;
    const linear=!!field && !field.frontier && !!resource && options.length>=6 &&
      options.every(o=>o.kind==="existing" && o.resources.length===1 && !o.reuse
        && o.earliest===0 && o.latest===0 && o.duration===1 && o.resources[0]!.id===resource);
    const amount=(o:Candidate)=>BigInt(o.resources[0]!.amount);
    if(linear)options.sort((x,y)=>{
      const a=BigInt(y.netMinor)*amount(x),b=BigInt(x.netMinor)*amount(y);
      return a>b?1:a<b?-1:order(x.id,y.id);
    });
    function belowRunnerUp(from:number,net:string) {
      if(!linear || !leaders[1])return false;
      let remaining=free.get(resource!)![0]!, upper=BigInt(net);
      const threshold=BigInt(leaders[1].netMinor);
      for(let j=from;j<options.length && remaining>0n && upper<threshold;j++){
        const o=options[j]!,value=BigInt(o.netMinor),q=amount(o);
        if(value<=0n)break;
        if(q>remaining){upper+=value*remaining/q;break;}
        upper+=value;remaining-=q;
      }
      return upper<threshold;
    }
    function adjusted(o:Candidate,use:Candidate["resources"][number],repeat:boolean) {
      return BigInt(use.amount)-(repeat && o.reuse?.resource===use.id?BigInt(o.reuse.quantity):0n);
    }
    function adjust(o:Candidate,start:number,factor:bigint,repeat:boolean) {
      for(const use of o.resources) {
        const row=free.get(use.id)!;
        for(let t=start;t<start+(use.timing==="start"?1:o.duration);t++) row[t]=row[t]!+factor*adjusted(o,use,repeat);
      }
    }
    function visit(next: number) {
      if (ctx.signal?.aborted || (ctx.deadlineMs !== undefined && Date.now() >= ctx.deadlineMs) || visited >= cap) { interrupted = true; return }
      visited++;
      const result = check(path,field);
      if(typeof result!=="string" && field?.frontier)field.frontier.push(result);
      if (typeof result === "string") {
        blockers.add(result);
        // A later choice may relieve a signed covenant. Resource usage,
        // overlap and gross cash outflows themselves are monotone.
        if (!result.startsWith("COVENANT_LIMIT:")) return;
      } else if(!field?.certain || path.every(s=>field.certain!(s.option.id))) {
        if (!path.length) idle = result;
        if ((field || path.length) && path.every(s => s.option.kind === "existing")
          && (!incumbent || rank(result, incumbent) < 0)) incumbent = result;
        if(field && (!leaders[0] || rank(result,leaders[0])<0)) { ties.length=0; tiedCount=0; }
        if(field && (!leaders[0] || rank(result,leaders[0])<=0)) {
          tiedCount++; if(ties.length<32) ties.push(result);
        }
        // A different start for the same orders may avoid the backup charge.
        const prior=leaders.findIndex(p=>p.key===result.key);
        if (prior<0 || rank(result,leaders[prior]!)<0) {
          if(prior>=0) leaders.splice(prior,1);
          leaders.push(result); leaders.sort(rank);
          if (leaders.length > 2) leaders.pop();
        }
      }
      for (let i = next; i < options.length && !interrupted; i++) {
        if(linear && typeof result!=="string" && belowRunnerUp(i,result.netMinor))break;
        const option = options[i]!;
        for (let start = option.earliest; start <= option.latest && !interrupted; start++) {
          let repeat=false;
          if(field) {
            if(ctx.signal?.aborted || ctx.deadlineMs!==undefined && Date.now()>=ctx.deadlineMs){interrupted=true;return;}
            if(path.some(s=>s.option.economicUnit===option.economicUnit)){
              blockers.add("overlap:"+option.economicUnit); break;
            }
            if(option.reuse){
              const count=path.filter(s=>s.option.reuse?.activity===option.reuse!.activity
                && s.start===start && s.option.duration===option.duration).length;
              if(count>=option.reuse.maxUses){blockers.add("lot-limit:"+option.reuse.activity);continue;}
              repeat=count>0;
            }
            const blocked=option.resources.find(use=>{
              const row=free.get(use.id)!;
              for(let t=start;t<start+(use.timing==="start"?1:option.duration);t++) if(row[t]!<adjusted(option,use,repeat)){
                blockers.add("RESOURCE_LIMIT:"+use.id+":"+t); return true;
              }
              return false;
            });
            if(blocked) continue;
            adjust(option,start,-1n,repeat);
          }
          path.push({ option, start });
          visit(i + 1);
          path.pop();
          if(field)adjust(option,start,1n,repeat);
        }
      }
    }
    visit(0);
  } catch {
    // Incomplete originals cannot certify that no schedule exists.
    blockers.add("allocation-verification-unavailable"); interrupted = true;
    leaders.length = 0; idle = null; incumbent = null;
  }
  const complete = !truncated && !interrupted;
  const best = leaders[0] ?? null, rival = leaders[1] ?? null;
  const extra = rival?.schedule.find(s => !best?.schedule.some(w => w.id === s.id));
  const lost = best?.schedule.find(s => !rival?.schedule.some(r => r.id === s.id));
  const reverseIf = complete && best && rival && (extra || lost) ? {
    optionId: (extra ?? lost)!.id, observation: extra ? "higher-incremental-benefit" : "lower-incremental-benefit",
    additionalNetMinor: String(BigInt(best.netMinor) - BigInt(rival.netMinor) + 1n),
    holdingFixed: "All other net benefits, costs, rights, timing and capacity",
  } : null;
  // Bound the *priced schedule* only. Relax calendar, cash, supply and
  // reservations, allow every eligible reuse credit, but a unit of demand
  // can still pay only once. No bound on omitted or undiscovered routes.
  let pricedUpperMinor:string|null=null, pricedGapMinor:string|null=null;
  if (best && !truncated) {
    const paid=new Map<string,bigint>();
    if (!complete) for (const o of options) {
      const value=BigInt(o.netMinor)+BigInt(o.reuse?.costMinor ?? 0);
      if (value>(paid.get(o.economicUnit) ?? 0n)) paid.set(o.economicUnit,value);
    }
    const upper=complete ? BigInt(best.netMinor) : [...paid.values()].reduce((a,b)=>a+b,0n);
    pricedUpperMinor=String(upper);
    pricedGapMinor=String(upper-BigInt(best.netMinor));
  }
  return { tiedSchedules:ties.map(t=>t.schedule), tiedCount, best, incumbent: incumbent as Plan | null, idle: idle as Plan | null, strongestRejected: complete ? rival : null, reverseIf,
    blockers: [...blockers].sort(), search: { complete, visited, cap, truncated, interrupted, pricedUpperMinor, pricedGapMinor },
    status: !complete ? "inconclusive" : best ? "conditional" : "infeasible" };
}

import { epistemicHash } from "../../epistemic-runtime/src/source-precedence";
import { negotiate, type Payment } from "./strategy-trade";
import { exploreService } from "./strategy-venture";
import { evaluateCeiling, revenueScreen } from "./strategy-bounds";
import { fieldWorlds, searchStrategies, rank, type Plan, type SharedLot } from "./strategy-search";
import { resolveStrategyBook, strategyScope, type StrategyBook, type StrategyContext,
  type StrategyMethod, type StrategyNeed } from "./strategy-records";

const maxOptions = 512;
const byId = (a: { id: string }, b: { id: string }) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
function derive(n: StrategyNeed, m: StrategyMethod, ctx: StrategyContext, book: StrategyBook, variant = "", payment: Payment | null = null) {
  const id = m.id + ":" + n.id + variant;
  const blocked: string[] = [], missing: string[] = [], evidence: string[] = [];
  const units = Math.min(n.incidents, m.units);
  let validUntil = Math.min(Date.parse(m.validUntil), Date.parse(n.validUntil));
  const committed = BigInt(m.setupMinor) + BigInt(units) * BigInt(m.unitCostMinor)
    + BigInt(m.financingAndTaxMinor) + BigInt(m.liabilityMinor);
  const cost = committed + BigInt(m.opportunityCostMinor), benefit = BigInt(units) * BigInt(n.unitBenefitMinor);
  for (const right of m.rights) {
    if (book.goal.reservedDecisions.includes(right) || !ctx.hasRight(m.business, right)
      || !ctx.hasRight(n.business, right)) blocked.push("reserved-or-missing:" + right);
  }
  for (const test of m.requires) {
    const fact = ctx.evidence(test, id);
    if (!fact?.id || !ctx.canRead(m.business, fact.source) || !(Date.parse(fact.observedAt) <= ctx.now
      && ctx.now < Date.parse(fact.validUntil))) {
      missing.push(test); blocked.push("missing:" + test);
    } else {
      validUntil = Math.min(validUntil, Date.parse(fact.validUntil));
      evidence.push(fact.id);
      if (!fact.passed) blocked.push("disproved:" + test);
    }
  }
  if (validUntil <= ctx.now) blocked.push("expired:" + id);
  if (m.workflow === n.workflow && m.kind !== "existing") blocked.push("unchanged-workflow:" + id);
  return { id, method: m.id, need: n.id, kind: m.kind, economicUnit: n.economicUnit, units,
    original: n.workflow, proposed: m.workflow, mechanism: m.mechanism, constraintChanged: n.missingInput,
    payer: n.payer, beneficiary: n.business, provider: m.business, displacedParty: m.displacedParty,
    sources: [n.source, m.source], rights: m.rights, evidence, missing, blockers: blocked,
    disproof: m.failure, liability: m.liability, stopRule: "Stop new exposure on failed evidence, loss, or expired rights. Reconcile commitments.",
    unitBenefitMinor: n.unitBenefitMinor, unitCostMinor: m.unitCostMinor, setupMinor: m.setupMinor,
    opportunityCostMinor: m.opportunityCostMinor, financingAndTaxMinor: m.financingAndTaxMinor,
    liabilityMinor: m.liabilityMinor, committedMinor: String(committed), costMinor: String(cost),
    downsideMinor: String(-cost), netMinor: String(benefit - cost), validUntil,
    earliest: m.earliest, latest: m.latest, duration: m.duration, receiptDelay: m.receiptDelay, resources: m.resources,
    payment, authorityGranted: false as const };
}

/** Construct rival hypotheses by joining observed constraints to permitted
 * means. Method names, industry and branch counts are not a plan catalog. */
export function proposeStrategies(raw: StrategyBook, ctx: StrategyContext) {
  const resolved = resolveStrategyBook(raw, ctx);
  if (resolved.status !== "ready") throw new Error("STRATEGY_RECORDS_REQUIRED:" + resolved.missing.join(","));
  const { book } = resolved;
  const discovery=book.field?discoverField(book,ctx,book.field):null;
  const needs = book.needs.filter(n => ctx.canRead(n.business, n.source)).sort(byId);
  const methods = book.methods.filter(m => ctx.canRead(m.business, m.source)).sort((a, b) =>
    Number(b.kind === "existing") - Number(a.kind === "existing") || byId(a, b));
  const options: ReturnType<typeof derive>[] = [];
  if(discovery) options.push(...discovery.choices.filter(c=>!c.amendment));
  let truncated = discovery?.truncated??false;
  const permitted = (m: StrategyMethod, n: StrategyNeed) => m.business === n.business
    ? m.kind !== "byproduct" : ctx.canCombine(m.business, n.business, n.missingInput);
  outer: for (const m of methods) {
    if (m.kind === "new-venture") continue; // constructed from W4 below
    for (const n of needs) {
      if (m.output !== n.missingInput || !permitted(m, n)) continue;
      if (options.length >= maxOptions) { truncated = true; break outer }
      options.push(derive(n, m, ctx, book));
    }
  }
  const commercial = negotiate(ctx, book.goal, needs);
  if (ctx.negotiation && !commercial) truncated = true;
  for (const a of commercial?.alternatives ?? []) {
    if (options.length >= maxOptions) { truncated = true; break }
    const candidate = derive(a.need, a.method, ctx, book, ":" + a.key, a.payment);
    candidate.blockers.push(...a.blockers);
    options.push(candidate);
  }
  const market = exploreService(ctx, needs);
  if (ctx.market && (!market || !market.program.search.complete)) truncated = true;
  for (const offer of market?.packages ?? []) {
    if (!permitted(offer.method, offer.need)) continue;
    if (options.length >= maxOptions) { truncated = true; break }
    const candidate = derive(offer.need, offer.method, ctx, book, ":" + offer.offer.id);
    candidate.blockers.push(...offer.blockers);
    const h = book.goal.horizon;
    candidate.latest = Math.min(candidate.latest, Math.floor((offer.assignBefore - 1 - Date.parse(h.startAt)) / h.periodMs));
    if (candidate.latest < candidate.earliest) candidate.blockers.push("consent-window:" + candidate.id);
    candidate.validUntil = Math.min(candidate.validUntil, offer.availableUntil + 1);
    if (candidate.duration * book.goal.horizon.periodMs < offer.minimumHours * 3600000)
      candidate.blockers.push("service-window:" + candidate.id);
    options.push(candidate);
  }
  const tasks = options.map(o => ({ optionId: o.id, branch: o.kind, sources: o.sources,
    research: o.missing, invention: o.proposed, challenge: o.disproof,
    execution: "review-only", authorityGranted: false }));
  return { goal: book.goal, discovery, options, tasks, market, commercial, truncated, authorityGranted: false as const,
    basis: epistemicHash({ scope: strategyScope(ctx), goal: book.goal, ...(book.field?{field:book.field}:{}), options, allocation: ctx.allocation.snapshotDigest }) };
}

/** Every comparison re-derives from a current cut. A proposal is never
 * accepted as input and never creates contact or reservation authority. */
export function compareStrategies(raw: StrategyBook, ctx: StrategyContext) {
  const proposal = proposeStrategies(raw, ctx);
  const { options, goal } = proposal;
  const field=proposal.discovery?evaluateField({...raw,goal:proposal.goal},ctx,proposal.discovery):null;
  const result = field?.base ?? searchStrategies(goal, options, ctx, proposal.truncated);
  if(field && (!field.result.complete || field.result.conflicts.length)){
    // The portfolio also includes conditional worlds. A closed base
    // schedule alone cannot bound a partially explored policy.
    result.search.pricedUpperMinor=null;result.search.pricedGapMinor=null;
    result.status="inconclusive";result.search.complete=false;result.search.interrupted=true;
    result.reverseIf=null;result.strongestRejected=null;
  }
  if(field) {
    result.search.visited=field.result.visited;
    result.search.cap=Math.min(ctx.maxNodes,20000);
  }
  const best = result.best?.netMinor;
  const ceiling = field?null:evaluateCeiling(goal, ctx, options, result.search.complete, best);
  const outsideBoundMinor = ceiling?.outsideBoundMinor ?? null;
  const remaining = BigInt(goal.targetMinor) - BigInt(best ?? "0");
  const beyond = outsideBoundMinor !== null && BigInt(outsideBoundMinor) > 0n;
  const bottleneck = beyond ? ceiling!.pricedResources.join(",") || "eligible-universe"
    : result.blockers.find(s => s.startsWith("RESOURCE_LIMIT:")) ?? result.blockers[0] ?? "eligible-supply";
  const cashRoom = BigInt(result.idle?.minimumCashMinor ?? "0") - BigInt(goal.liquidityFloorMinor);
  const missing = options.filter(o => o.blockers.every(b => b.startsWith("missing:"))
    && BigInt(o.committedMinor) <= cashRoom
    && o.resources.every(use => ctx.allocation.resources.some(r => r.resourceId === use.id && r.unit === use.unit))
    && BigInt(o.netMinor) > 0n && BigInt(o.costMinor) <= BigInt(goal.lossLimitMinor)
    && BigInt(o.committedMinor) <= BigInt(goal.approvalLimitMinor))
    .flatMap(o => o.missing.map(test => ({ test, optionId: o.id,
    question: "Verify " + test + " for " + o.constraintChanged + " before " + o.proposed })));
  const lookup=field?.result.strategyTree?.root.test;
  const investigation = lookup && result.search.complete
    ? {kind:"verify-input",bottleneck:lookup.activity,questions:[{test:"inspect."+lookup.activity,optionId:lookup.activity,
      question:lookup.question}]}
    : !result.search.complete
    ? { kind: "resume-search", bottleneck, questions: [] }
    : remaining <= 0n || !result.idle ? null : beyond || !missing.length ? { kind: "expand-universe", bottleneck, questions: [{
        test: "substitute", optionId: ceiling?.accepted ? ceiling.universe : proposal.basis,
        question: "Which separately authorized supply can replace " + bottleneck + " outside the reviewed opportunities?" }] }
    : { kind: "verify-input", bottleneck, questions: missing };
  const { discovery, ...visible }=proposal;
  return { ...visible, ...result, field:field?.result??null, ceiling, outsideBoundMinor, investigation,
    revenueAssessment: revenueScreen(goal, ctx, best, result.search.complete && (!ctx.ceiling || ceiling?.accepted === true)),
    conditionalGapMinor: String(remaining > 0n ? remaining : 0n),
    ambition: { metric: goal.metric, multiple: 100, matchedBenchmarkMinor: goal.matchedBenchmarkMinor,
      hurdleMinor: goal.matchedBenchmarkMinor ? String(100n * BigInt(goal.matchedBenchmarkMinor)) : null,
      verified: false },
    recognizedProfitMinor: null, objectiveSatisfied: false, reservationCreated: false, contactAuthorized: false,
    qualification: "CONDITIONAL_FROZEN_MODEL_ONLY" };
}

type Field = NonNullable<StrategyBook["field"]>;
type Activity = Field["activities"][number];
type Choice = ReturnType<typeof derive>;
type FieldChoice = Choice & {
  reuse?:SharedLot;
  chain:string[]; amendment:string|null; obligation:string; assumption:string; rival:string;
  basisOfDemand:string; evidenceOfDemand:string; cashInMinor:string; beneficiaryName:string;
  disproofRight:string|null; disproofPermissionRequired:boolean|null; disproofCostMinor:string|null; delivery:string; control:string; classifiedAs:string;
};
type Discovered = ReturnType<typeof discoverField>;

/** Backward-chain from a paid outcome to possible activities. Only observations
 * and atomic transformations are supplied. An activity chain is a synchronous
 * recipe for one work window and uses all its inputs for that entire window. */
function discoverField(book: StrategyBook, ctx:StrategyContext, field:Field) {
  const business=book.goal.root.entityId, horizon=field.calendar;
  const alias=new Map(field.aliases.map(a=>[a.name,a.resource]));
  const real=new Map(ctx.allocation.resources.map(r=>[r.resourceId,r]));
  const canonical=(id:string)=>alias.get(id)??id;
  const limits=new Map(field.limits.map(l=>[canonical(l.resource),l.available]));
  if(ctx.market || ctx.negotiation || field.aliases.some(a=>real.has(a.name)||!real.has(a.resource))
    || limits.size!==field.limits.length || [...limits.keys()].some(id=>!real.has(id)))
    throw Error("Unverified asset alias or conflicting field population");
  const facts=[...field.activities,...field.demands,...field.capacity,...field.amendments,...field.inquiries,...field.uncertainty?[field.uncertainty]:[]];
  if(facts.some(x=>!ctx.canRead(business,x.source))) throw Error("Unavailable source in business population");
  const conflicts:string[]=[], research:string[]=[];
  const choices:FieldChoice[]=[], seen=new Map<string,FieldChoice>();
  const available=field.activities.slice().sort(byId);
  const change=field.amendments[0], capacity=field.capacity[0];
  const fresh=(x:{validUntil:string})=>Date.parse(x.validUntil)>ctx.now;
  const cap=capacity && fresh(capacity)?{resource:canonical(capacity.asset),available:capacity.extra,
    feeMinor:capacity.feeIfUsedMinor,validUntil:capacity.validUntil,id:capacity.id}:undefined;
  if(cap && !limits.has(cap.resource)) throw Error("Unbound capacity offer");
  let truncated=false, nodes=0;
  const first=Date.parse(horizon.startAt);
  const order=field.demands.slice().sort(byId);
  const disputed=new Set<string>();
  const terms=new Map<string,string>();
  for(const d of order) {
    if(!fresh(d)) continue;
    const claim=epistemicHash([d.basis,d.payer,d.beneficiary,d.valueMinor,d.input,d.periods,d.earliest,d.by,d.units,d.consent,d.independent,d.receiptDelay]);
    if(terms.has(d.loss) && terms.get(d.loss)!==claim) disputed.add(d.loss);
    terms.set(d.loss,claim);
  }
  for(const d of order) {
    if(!fresh(d)){research.push("stale:"+d.id);continue;}
    if(disputed.has(d.loss)){conflicts.push("disputed:"+d.loss+":"+d.id);continue;}
    let found=false;
    function trace(output:string, downstream:Activity[]) {
      if(truncated) return;
      if(nodes>=Math.min(ctx.maxNodes,20000) || ctx.signal?.aborted ||
        ctx.deadlineMs!==undefined && Date.now()>=ctx.deadlineMs) {truncated=true;return;}
      nodes++;
      for(const a of available) {
        if(a.output!==output || downstream.includes(a))continue;
        if(!fresh(a) || a.origin==="research") {research.push("unverified-method:"+a.id);continue;}
        const chain=[a,...downstream];
        if(a.input) {
          if(chain.length>=8) {truncated=true;return;}
          trace(a.input,chain);
          if(truncated)return;
          continue;
        }
        found=true;
        const usage=new Map<string,StrategyMethod["resources"][number]>();
        let incompatible=false;
        for(const step of chain) {
          const id=canonical(step.asset), prior=usage.get(id);
          if(real.get(id)?.unit!==step.unit || !limits.has(id)) {incompatible=true;break;}
          usage.set(id,{id,unit:step.unit,timing:"each-period",
            amount:String(BigInt(prior?.amount??0)+BigInt(step.perUnit)*BigInt(d.units))});
        }
        if(incompatible) {research.push("missing-canonical-asset:"+d.id);continue;}
        const process=chain.map(t=>t.process).join(" → ");
        const isNew=chain.some(t=>t.origin!=="current" || !!t.reuse) ||
          !["order","internal-loss"].includes(d.basis);
        // No implicit pooling from similar names, processes or assets. A
        // reusable input must be a single quoted source lot, never a completed
        // delivery or its customer-specific support and warranty.
        let reuse:SharedLot|undefined;
        if(a.reuse && chain.length>1 && d.units===1 && ctx.hasRight(business,a.reuse.right)
          && !book.goal.reservedDecisions.includes(a.reuse.right)){
          const committed=BigInt(a.deliveryMinor)+BigInt(a.restMinor)+BigInt(a.exposureMinor)+BigInt(a.supportMinor);
          reuse={activity:a.id,resource:canonical(a.asset),quantity:String(a.perUnit),maxUses:a.reuse.maxUses,
            costMinor:String(committed+BigInt(a.displacedMinor)),committedMinor:String(committed),
            displacedMinor:a.displacedMinor,right:a.reuse.right,evidence:a.reuse.evidence};
        }
        const costs=(k:"deliveryMinor"|"supportMinor"|"displacedMinor"|"exposureMinor"|"restMinor")=>
          chain.reduce((s,r)=>s+BigInt(r[k]),0n);
        // Each charge is the full quoted lot charge. Never multiply by a
        // probability or count a transfer as additional business value.
        const variants=[undefined,...(change && change.demand===d.id && fresh(change)?[change]:[])];
        for(const amendment of variants){
          if(choices.length>=maxOptions){truncated=true;return;}
          const earliest=amendment?.earliest??d.earliest;
          const latest=(amendment?.by??d.by)-d.periods;
          if(latest<earliest) {research.push("infeasible-window:"+d.id);continue;}
          const proceeds=BigInt(d.valueMinor)-BigInt(amendment?.concessionMinor??0);
          if(proceeds<0n)continue;
          const expires=new Date(Math.min(...[...chain,d,...amendment?[amendment]:[]].map(t=>Date.parse(t.validUntil)))).toISOString();
          const resources=[...usage.values()].sort(byId);
          const obligations=chain.map(t=>t.liability).sort();
          const rights=[...new Set([...chain.map(t=>t.right),...reuse?[reuse.right]:[]])].sort();
          const economics={...(reuse?{lot:reuse.activity}:{}),
            ...(field.uncertainty?{dependencies:chain.map(t=>t.id)}:{}),loss:d.loss,payer:d.payer,beneficiary:d.beneficiary,resources,obligations,rights,proceeds:String(proceeds),
            direct:String(costs("deliveryMinor")+costs("supportMinor")),rest:String(costs("restMinor")),
            displaced:String(costs("displacedMinor")),exposure:String(costs("exposureMinor")),
            earliest,latest,duration:d.periods,delay:d.receiptDelay,amendment:amendment?.id??null};
          const id=epistemicHash(economics);
          const prior=seen.get(id);
          if(prior){
            prior.sources=[...new Set([...prior.sources,d.source,...chain.map(t=>t.source)])].sort();
            continue;
          }
          const need:StrategyNeed={id:d.id,business,source:d.source,workflow:d.problem,missingInput:d.input,
            economicUnit:d.loss,incidents:1,unitBenefitMinor:String(proceeds),payer:d.payer,validUntil:expires};
          const method:StrategyMethod={id,business,source:a.source,output:d.input,units:1,rights,requires:[],
            earliest,latest,duration:d.periods,receiptDelay:d.receiptDelay,resources,validUntil:expires,
            kind:amendment?"contract":!isNew?"existing":d.basis==="internal-loss"?"operating-redesign":
              chain.some(t=>t.origin==="license")?"contract":chain.some(t=>t.origin==="acquisition")?"acquisition":"new-venture",
            workflow:process,mechanism:chain.map(t=>(t.input??t.origin)+" → "+t.output).join(" / "),
            displacedParty:chain.map(t=>t.displaced).join(", "),failure:chain.map(t=>t.failure).join(" / "),
            liability:obligations.join(" / "),setupMinor:economics.direct,unitCostMinor:"0",
            opportunityCostMinor:economics.displaced,financingAndTaxMinor:economics.rest,liabilityMinor:economics.exposure};
          const result=derive(need,method,ctx,book);
          if(d.basis!=="internal-loss" && (!d.independent || d.consent!=="present"))
            result.blockers.push("demand-or-consent-unverified:"+d.id);
          if(first+(earliest+d.periods)*horizon.periodMs>=Date.parse(expires))
            result.blockers.push("expiry:"+d.id);
          // This is a quoted possible test, never an instruction to perform it.
          const probe=chain.flatMap(t=>t.falsifier?[{...t.falsifier,id:t.id}]:[]).sort((x,y)=>
            BigInt(x.costMinor)<BigInt(y.costMinor)?-1:BigInt(x.costMinor)>BigInt(y.costMinor)?1:byId(x,y))[0];
          const c:FieldChoice={...result,...(reuse?{reuse}:{}),disproof:probe?.test??result.disproof,
            disproofRight:probe?.right??null,disproofPermissionRequired:probe?
              (!ctx.hasRight(business,probe.right)||book.goal.reservedDecisions.includes(probe.right)):null,
            chain:chain.map(t=>t.id),amendment:amendment?.id??null,
            obligation:d.loss,beneficiaryName:d.beneficiary,basisOfDemand:d.basis,evidenceOfDemand:d.evidence,
            cashInMinor:d.basis==="internal-loss"?"0":String(proceeds),rival:chain.map(t=>t.rival).join(" / "),
            delivery:process,assumption:"The recorded quantity is accepted, delivered and independently reconciled",
            control:"No contact, capacity or profit claim from a forecast",disproofCostMinor:probe?.costMinor??null,
            sources:[...new Set([d.source,...chain.map(t=>t.source),...amendment?[amendment.source]:[]])].sort(),
            classifiedAs:d.basis==="internal-loss"?"internal remedy":isNew?"unvalidated service":"existing order",
            stopRule:"Stop if "+method.failure+". Stop new commitments on revoked rights, failed economics or failed delivery. Retain prior liabilities."};
          seen.set(id,c);choices.push(c);
        }
      }
    }
    trace(d.input,[]);
    if(!found)research.push("missing-permitted-input:"+d.input);
    if(truncated)break;
  }
  return {choices,conflicts,research:[...new Set(research)],limits,cap,capacity,change,horizon,truncated,nodes};
}

/** Price the same original cut under reversible changes. The scenarios
 * share one search allowance, with the feasible unchanged world first. */
function evaluateField(book:StrategyBook, ctx:StrategyContext, study:Discovered) {
  const f=book.field!, {choices,limits,cap,capacity,change,horizon}=study;
  const goal={...book.goal,horizon};
  let visited=study.nodes, complete=!study.truncated && !study.conflicts.length;
  const searchWorld=fieldWorlds(goal,ctx);
  const state=reviewStates(f,choices,ctx,book.goal.root.entityId);
  if(state?.gap){complete=false;study.conflicts.push(state.gap);}
  const frontier:Plan[]=[],acceptance:Plan[]=[];
  const collect=!!state || f.inquiries.length>0 || choices.some(c=>c.reuse);
  const run=(extra:boolean,amend:boolean,without?:string)=>{
    // A costless extension covering the full original window dominates
    // the original choice only in the changed world and only while valid.
    const candidates=choices.filter(c=>(!c.amendment||amend) && (!without||!c.chain.includes(without))
      && !(!c.amendment && amend && change?.concessionMinor==="0" && change.demand===c.need
        && choices.some(v=>v.amendment && v.need===c.need && v.chain.join("/")===c.chain.join("/")
          && !v.blockers.length && v.earliest<=c.earliest && v.latest>=c.latest && v.validUntil>=c.validUntil)));
    const result=searchWorld(candidates,Math.max(0,Math.min(ctx.maxNodes,20000)-visited),
      study.truncated,{limits,extra:extra?cap:undefined,
        ...(state?{certain:(id:string)=>!state.uncertain.has(id)}:{}),
        ...(collect && !without && extra===current?{frontier:amend?acceptance:frontier}:{})});
    visited+=result.search.visited;
    complete &&= result.search.complete;
    return result;
  };
  const current=capacity?.state==="available" && !!cap;
  const base=run(current,false);
  const hasOption=capacity?.state==="conditional" && !!cap;
  const extension=!!change && Date.parse(change.validUntil)>ctx.now;
  const supply=hasOption?run(true,false):base;
  const moved=extension?run(current,true):base;
  const combined=hasOption && extension?run(true,true):moved;
  const cash=(x:typeof base)=>x.best?BigInt(x.best.netMinor):null;
  const fallback=cash(base), yes=cash(moved), joint=cash(combined), only=cash(supply);
  const plan=base.best;
  const winners=choices.filter(c=>plan?.schedule.some(s=>s.id===c.id));
  const favorite=winners.find(c=>c.kind==="new-venture")??winners[0];
  const removed=favorite?.chain[0];
  const replacement=removed && complete?run(current,false,removed):null;
  const risk=f.jointExposure;
  const optional=risk && joint!==null ? joint*BigInt(risk.realizationBps)-10000n*BigInt(risk.avoidableMinor) : null;
  const closing=complete && hasOption && change?.state==="conditional" && extension && fallback!==null
    && joint!==null && only!==null && yes!==null ? {
      capacityOnlyMinor:String(only), amendmentOnlyMinor:String(yes), bothMinor:String(joint),
      interactionMinor:String(joint-only-yes+fallback), incrementalMinor:String(joint-fallback),
      requireTogether:joint>only && joint>yes && only===fallback && yes===fallback,
      conditions:[capacity.id,change.id], availableToRelyOn:false,
      closeBefore:new Date(Math.min(Date.parse(capacity.validUntil),Date.parse(change.validUntil),Date.parse(horizon.startAt))).toISOString(),
      optionalNetMinor:optional===null?null:String((optional<0n?optional-9999n:optional)/10000n),
      optionalDecision:optional===null?"unpriced":optional<=0n?"decline":"review-only",
      conditionalSchedule:combined.best?.schedule,orders:combined.tiedSchedules,
    }:null;
  const demands=new Map(f.demands.map(d=>[d.id,d]));
  const inquiries=f.inquiries.filter(q=>Date.parse(q.validUntil)>ctx.now && extension).map(q=>{
    const recipient=demands.get(change!.demand)!;
    const fee=BigInt(q.costMinor);
    const contact=ctx.hasRight(goal.root.entityId,"contact") && !goal.reservedDecisions.includes("contact")
      && recipient.consent==="present" && recipient.independent;
    // Paying for information can invalidate a former fallback. Optimize
    // again among all checked portfolios after withholding the fee, in
    // BOTH branches. A fee cannot be paid with the hoped-for receipt.
    const afford=(plans:Plan[])=>plans.filter(p=>affordable(goal,p,fee)).sort(rank)[0]??null;
    const refusal=afford(frontier),accepted=afford(acceptance);
    const authorizedCost=!!refusal && !!accepted && complete;
    const no=refusal?BigInt(refusal.netMinor):null,ok=accepted?BigInt(accepted.netMinor):null;
    const delta=no!==null && ok!==null?ok-no:null;
    const value=!authorizedCost||q.contractBps===null||delta===null||no===null ? null
      : (no-fee)*10000n+delta*BigInt(q.contractBps);
    const floor=value===null?null:(value<0n?value-9999n:value)/10000n;
    return {id:q.id,kind:q.kind,assumption:q.assumption,surveyBps:q.surveyBps,contractBps:q.contractBps,
      expectedMinor:floor===null?null:String(floor),weightedNumerator:value===null?null:String(value),denominator:10000,
      costMinor:q.costMinor, favorableMinor:ok===null?null:String(ok-fee),
      fallbackMinor:no===null?null:String(no-fee), onAcceptance:accepted, onRefusal:refusal,
      profitableAboveBps:delta!==null && delta>0n && fallback!==null && no!==null?String((fee+fallback-no)*10000n/delta):null,
      allowedForReview:authorizedCost && contact, permissionRequired:!contact, withinCostLimit:authorizedCost,
      status:q.contractBps===null?"contract-acceptance-unknown":!authorizedCost?"outside-cost-limit":!contact?"permission-required":"review-only",
      contactAuthorized:false};
  });
  const ranked=inquiries.filter(q=>q.weightedNumerator!==null && q.withinCostLimit)
    .sort((a,b)=>BigInt(a.weightedNumerator!)>BigInt(b.weightedNumerator!)?-1:
      BigInt(a.weightedNumerator!)<BigInt(b.weightedNumerator!)?1:byId(a,b));
  const better=ranked.find(q=>fallback!==null && BigInt(q.weightedNumerator!)>10000n*fallback);
  const strategyTree=state && complete?planInspections(f,goal,ctx,choices,frontier,state,()=>{
    if(visited>=Math.min(ctx.maxNodes,20000)||ctx.signal?.aborted ||
      ctx.deadlineMs!==undefined && Date.now()>=ctx.deadlineMs)return false;
    visited++;
    return true;
  }):null;
  if(state && !strategyTree)complete=false;
  const firstProbe=strategyTree?.root.test;
  const economicPreference=firstProbe?"inspect-before-commitment":better?.kind??"act-on-existing-terms";
  const decision= !complete || !plan || study.conflicts.length ? "hold" :
    firstProbe ? firstProbe.permissionRequired?"request-permission":"review-inspection" :
    better ? better.permissionRequired?"request-permission":better.kind :
    closing?.requireTogether?"require-joint-close":"retain-feasible-plan";
  const revision=epistemicHash({scope:strategyScope(ctx),source:book.goal.source,goal:book.goal,field:f,
    evidence:ctx.lineage??null,capacity:ctx.allocation.snapshotDigest,
    deadlineMs:ctx.deadlineMs??null,...(strategyTree?{strategyTree}:{}),selected:plan,decision,chosen:better?.id??null,complete});
  const counterpart=complete?base.strongestRejected:null;
  const netChange=plan && counterpart?String(BigInt(plan.netMinor)-BigInt(counterpart.netMinor)):null;
  const calendar=plan?.schedule.map(s=>{
    const c=choices.find(o=>o.id===s.id)!;
    const shared=plan?.reuseCredits?.some(q=>q.order===s.id);
    return {obligation:c.obligation,payer:c.payer,startsAt:s.debitAt,costsMinor:s.debitMinor,
      displacedMinor:String(BigInt(c.opportunityCostMinor)-BigInt(shared?c.reuse!.displacedMinor:0)), possibleReceiptAt:s.forecastReceiptAt, possibleReceiptMinor:c.cashInMinor};
  })??[];
  const paymentSummary=winners.map(o=>({payer:o.payer,cashInMinor:o.cashInMinor,standaloneNetMinor:o.netMinor,
    beneficiary:o.beneficiaryName,activity:o.chain,source:o.sources}));
  const sharedLots=[...new Set(plan?.reuseCredits?.map(c=>c.original)??[])].map(original=>{
    const credits=plan!.reuseCredits!.filter(c=>c.original===original);
    const source=credits[0]!.activity;
    const users=winners.filter(o=>credits.some(c=>c.order===o.id||c.original===o.id));
    return {source,original,start:credits[0]!.start,evidence:users[0]!.reuse!.evidence,resource:users[0]!.reuse!.resource,
      payers:users.map(o=>o.payer),chargesAvoidedMinor:String(credits.reduce((s,c)=>s+BigInt(c.costMinor),0n)),
      capacitySaved:String(credits.reduce((s,c)=>s+BigInt(c.quantity),0n)),
      standaloneNetMinor:users.map(o=>o.netMinor),allIndividuallyUnprofitable:users.every(o=>BigInt(o.netMinor)<0n)};
  });
  const terms=complete && plan && sharedLots.length===1 && !state?
    negotiationTerms(plan,winners,choices,frontier,sharedLots[0]!.source):null;
  const attention=decision==="request-permission"?{type:"permission",activity:firstProbe?.activity??better?.id,
    costMinor:firstProbe?.costMinor??better?.costMinor,
    reason:firstProbe?.question??better?.assumption,expiresAt:ctx.deadlineMs??null}:null;
  const ownerBrief={
    attention,decision:complete?decision:"hold",presentlyFeasibleMinor:plan?.netMinor??null,
    conditionalAfterInformationMinor:strategyTree?.expectedMinor??better?.expectedMinor??null,
    strongestDifferentUseMinor:counterpart?.netMinor??null,unchangedMinor:(base.incumbent??base.idle)?.netMinor??null,
    expectedImprovementMinor:strategyTree?.improvementMinor??(better?.expectedMinor && plan?
      String(BigInt(better.expectedMinor)-BigInt(plan.netMinor)):null),
    payments:paymentSummary,sharedLots,terms,reviewOnly:true,verifiedCashMinor:null,recognizedProfitMinor:null,
  };
  // Owner-facing language is derived from the same exact selected records.
  // Never turn prospective cash, a forecast or a conditional test into an order.
  const answer=(()=>{
    if(decision==="hold" || !plan)return study.conflicts.length?
      "Hold for review. The evidence conflicts or has expired. Check the listed source records.":
      "Search is incomplete. Keep the last feasible option provisional and do not commit capacity.";
    const selected=winners.map(w=>w.payer).join(", ");
    const safe=selected?"Conditional value for "+selected+" is "+usd(plan.netMinor)+".":
      "Leave capacity uncommitted. The modeled value of doing so is "+usd(plan.netMinor)+".";
    if(firstProbe && strategyTree){
      const pass=strategyTree.root.pass!,fail=strategyTree.root.fail!;
      const threshold=strategyTree.sensitivity?.firstAdverseBps;
      const then=(node:DecisionNode)=>node.test?(node.test.permissionRequired?"request permission for ":"review ")+
        usd(node.test.costMinor)+" to "+node.test.question.toLowerCase():
        "stop testing and retain "+(node.payers?.join(", ")||"idle capacity");
      return (firstProbe.permissionRequired?"Permission needed for ":"First check for ")+usd(firstProbe.costMinor)+
        ". "+firstProbe.question+". On a pass, "+then(pass)+". On a failure, "+then(fail)+
        ". Expected value after test costs is "+usd(strategyTree.expectedMinor)+
        " against "+usd(plan.netMinor)+" for the fallback. Worst modeled outcome is "+usd(strategyTree.root.worstNetMinor)+"."+
        (threshold?" Moving "+(threshold/100).toFixed(2)+" percentage points from the best outcomes to the worst can erase the advantage over skipping all checks.":"");
    }
    if(better && better.expectedMinor)return (better.permissionRequired?"Get permission before contact. ":"Review only. ")+
      "A "+(better.kind==="paid-test"?"paid test":"binding choice")+" costing "+usd(better.costMinor)+
      " has expected value "+usd(better.expectedMinor)+" against "+usd(plan.netMinor)+" on current terms. "+
      "After fees, acceptance gives "+usd(better.favorableMinor!)+" and refusal gives "+usd(better.fallbackMinor!)+".";
    if(closing?.requireTogether)return safe+" Both changes must close before relying on "+usd(closing.bothMinor)+
      "."+(closing.optionalDecision==="decline"?" Decline the separate optional exposure at "+usd(closing.optionalNetMinor!)+".":"");
    if(strategyTree && strategyTree.root.kind==="stop")return safe+" No further listed check improves expected value. Stop testing.";
    if(sharedLots.length)return safe+" One permitted input serves "+sharedLots[0]!.payers.length+
      " orders. Avoided duplicate work is "+usd(sharedLots[0]!.chargesAvoidedMinor)+
      "."+(terms?" The best independent use is worth "+usd(terms.withoutMasterMinor)+
        "."+ (counterpart && counterpart.netMinor!==terms.withoutMasterMinor?
          " The best competing portfolio is worth "+usd(counterpart.netMinor)+".":"")+
        " Secure enough commitments to beat the independent use before incurring the shared cost. Recheck discounts together.":
        replacement?.best?" Removing the preferred input leaves "+usd(replacement.best.netMinor)+".":"");
    return safe+(counterpart?" The next distinct portfolio is worth "+usd(counterpart.netMinor)+".":"")+
      (favorite?.disproofCostMinor?" The first proposed check costs "+usd(favorite.disproofCostMinor)+".":"");
  })();
  return {base, result:{
    answer,ownerBrief,strategyTree,decision, economicPreference:complete?economicPreference:null, revision, scope:strategyScope(ctx),company:book.goal.root,lineage:ctx.lineage??null,
    deadlineMs:ctx.deadlineMs??null,currentPlan:plan, unchanged:base.incumbent??base.idle, idle:base.idle, winners,
    firstDisproof:firstProbe?.question??favorite?.disproof??null,
    firstDisproofMinor:firstProbe?.costMinor??favorite?.disproofCostMinor??null,
    disproofRequiresPermission:firstProbe?.permissionRequired??favorite?.disproofPermissionRequired??null,
    stopRule:firstProbe?"Recheck the observed outcome and use the corresponding branch. Stop if the evidence or rights change.":favorite?.stopRule??null,
    walkAway:complete && !firstProbe && netChange!==null?{
      incrementalCostAtTieMinor:netChange,
      afterFirstTestMinor:favorite?.disproofCostMinor===null||favorite?.disproofCostMinor===undefined?null:
        String(BigInt(netChange)-BigInt(favorite.disproofCostMinor)),
      holdingFixed:"One additional charge on the selected portfolio only. Replan on any changed assumption.",
      rule:"Stop on failed evidence, unavailable rights or loss of the margin over the next feasible use.",
    }:null,
    beforeChangeMinor:fallback===null?null:String(fallback), strongestDisplaced:counterpart,
    displacedUses:choices.filter(c=>counterpart?.schedule.some(s=>s.id===c.id)),
    whyMissed:winners.filter(c=>!base.incumbent?.schedule.some(s=>s.id===c.id))
      .map(c=>({activityChain:c.chain,missingInput:c.constraintChanged,transformation:c.mechanism,
        alternativeNetMinor:base.incumbent?.netMinor??base.idle?.netMinor??null})),
    changeVsRivalMinor:netChange, firstMissingInput:favorite?.constraintChanged??null,
    removeFavorite:removed?{removed,best:replacement?.best??null,verified:replacement?.search.complete??false,
      winners:choices.filter(c=>replacement?.best?.schedule.some(s=>s.id===c.id))}:null,
    jointClose:closing, inquiries, preferredInquiry:complete?better?.id??null:null, calendar,
    research:study.research, conflicts:study.conflicts, complete,visited,
    unresolved:complete?[]:study.conflicts.length?study.conflicts:["Original search allowance or evidence boundary reached. Retain the checked incumbent."],
    assignments: {version:revision, physicalCut:ctx.allocation.snapshotDigest, reservation:null, generation:null,
      contactAllowed:false, executionAllowed:false},
    outcomeBranches:inquiries.map(q=>({id:q.id,yes:q.favorableMinor,no:q.fallbackMinor,fee:q.costMinor,reviewOnly:true})),
    alternativeExplanations:winners.map(w=>({rival:w.rival,disprove:w.disproof,source:w.sources})),
    verifiedCashMinor:null, recognizedProfitMinor:null,newBusinessEstablished:false,authorityGranted:false,
  }};
}

function affordable(g:StrategyBook["goal"],p:Plan,fee:bigint){
  return BigInt(p.minimumCashMinor)-fee>=BigInt(g.liquidityFloorMinor)
    && BigInt(p.exposureMinor)+fee<=BigInt(g.approvalLimitMinor)
    && p.totalCostMinor!==undefined && BigInt(p.totalCostMinor)+fee<=BigInt(g.lossLimitMinor);
}

/** A W1 answer conditions the joint observations. Missing answers never
 * become negative evidence. A contradiction requires new source material. */
function reviewStates(f:Field,choices:FieldChoice[],ctx:StrategyContext,business:string) {
  const u=f.uncertainty;
  if(!u)return null;
  let states=u.states.slice();
  let gap:string|null=ctx.now>=Date.parse(u.validUntil)?"expired-joint-evidence":null;
  const known:{activity:string;passed:boolean;witness:string}[]=[];
  // Loss of a prospective customer does not destroy an independent
  // measurement of the asset. A quoted non-contact check may still inform
  // the remaining orders. Its own right is required, and the excluded
  // sale stays blocked. Never extend this to a barred method or contact.
  const probes=f.activities.filter(a=>a.falsifier?.maximumMs && ctx.now<Date.parse(a.validUntil)
    && choices.some(c=>c.chain.includes(a.id) && (!c.blockers.length ||
      a.falsifier!.right!=="contact" && c.blockers.every(b=>b.startsWith("demand-or-consent-unverified:"))))).sort(byId)
    .map(a=>({...a.falsifier!,id:a.id,validUntil:a.validUntil}));
  for(const probe of probes){
    const fact=ctx.evidence("inspect."+probe.id,probe.id);
    if(!fact?.id || !ctx.canRead(business,fact.source) ||
        !(Date.parse(fact.observedAt)<=ctx.now && ctx.now<Date.parse(fact.validUntil)))continue;
    known.push({activity:probe.id,passed:fact.passed,witness:fact.id});
    states=states.filter(s=>s.failed.includes(probe.id)!==fact.passed);
  }
  if(!states.length)gap="observation-outside-joint-evidence";
  const atRisk=new Set((gap?u.states:states).flatMap(s=>s.failed));
  const uncertain=new Set(choices.filter(c=>c.chain.some(a=>atRisk.has(a))).map(c=>c.id));
  return {states,probes,known,uncertain,gap};
}

type DecisionNode = {
  kind:"test"|"stop"; weight:number; netNumerator:string; expectedMinor:string;
  expectedTestMinor:string; worstNetMinor:string; maxFeesMinor:string;
  test?:{activity:string;question:string;costMinor:string;permissionRequired:boolean;maximumMs:number};
  pass?:DecisionNode; fail?:DecisionNode;
  portfolio?:Plan; payers?:string[]; cashAfterChargesMinor?:string;
};

const floorQuotient=(n:bigint,d:bigint)=>String((n<0n?n-d+1n:n)/d);

/** Exact minimum change in the supplied outcome probabilities that can
 * wipe out this fixed policy's lead over its feasible no-test fallback.
 * A unit of probability moved from the largest remaining payout to the
 * smallest gives the largest possible drop. Operate on terminal payoffs
 * after all charges. Do not assume independent events or new outcomes. */
function inspectionSensitivity(root:DecisionNode,base:bigint) {
  const leaves:{path:string;weight:number;netMinor:string}[]=[];
  function read(n:DecisionNode,path:string){
    if(n.kind==="stop")leaves.push({path,weight:n.weight,netMinor:n.expectedMinor});
    else {read(n.pass!,path+"P");read(n.fail!,path+"F");}
  }
  read(root,"");
  leaves.sort((x,y)=>BigInt(x.netMinor)>BigInt(y.netMinor)?-1:BigInt(x.netMinor)<BigInt(y.netMinor)?1:0);
  const worst=leaves[leaves.length-1]!,mass=BigInt(root.weight);
  let remaining=BigInt(root.netNumerator)-base,shifted=0n;
  const moves:{from:string;to:string;numerator:string;denominator:string}[]=[];
  const scope="Hold the proposed checks and outcomes fixed. Move probability between listed paths only. Compare with no testing. P is pass and F is fail.";
  if(remaining<=0n)return null;
  for(const source of leaves){
    const gap=BigInt(source.netMinor)-BigInt(worst.netMinor);
    if(gap===0n)break;
    const full=BigInt(source.weight)*gap;
    if(full>=remaining){
      const numerator=shifted*gap+remaining,denominator=mass*gap;
      const bps=Number((10000n*numerator+denominator-1n)/denominator);
      moves.push({from:source.path,to:worst.path,numerator:String(remaining),denominator:String(denominator)});
      return {scope,leaves,firstAdverseBps:bps,strictThroughBps:bps-1,
        atTie:{numerator:String(numerator),denominator:String(denominator),moves}};
    }
    moves.push({from:source.path,to:worst.path,numerator:String(source.weight),denominator:String(mass)});
    remaining-=full;
    shifted+=BigInt(source.weight);
  }
  return {scope,leaves,firstAdverseBps:null,strictThroughBps:10000,atTie:null};
}

/** Solve over indistinguishable joint states. A branch can name a portfolio
 * only if it works in every remaining state. No adaptive test is purchased.
 * A single cap covers discovery, scheduling and information decisions. */
function planInspections(f:Field,g:StrategyBook["goal"],ctx:StrategyContext,choices:FieldChoice[],
  raw:Plan[],state:NonNullable<ReturnType<typeof reviewStates>>,visit:()=>boolean) {
  const {states,probes,known}=state;
  const u=f.uncertainty!;
  const all=(1<<states.length)-1;
  const weights=states.map(s=>s.bps);
  const mass=(mask:number)=>weights.reduce((t,w,i)=>t+((mask & (1<<i))?w:0),0);
  const blocked=(activity:string)=>states.reduce((m,s,i)=>s.failed.includes(activity)?m|(1<<i):m,0);
  const index=new Map(choices.map(c=>[c.id,c]));
  const inspect=probes.map(p=>({...p,fail:blocked(p.id),cost:BigInt(p.costMinor),
    permission:!ctx.hasRight(g.root.entityId,p.right)||g.reservedDecisions.includes(p.right)}));
  const portfolios=raw.slice().sort(rank).map(p=>{
    const orders=p.schedule.map(q=>index.get(q.id)!);
    return {p,orders,invalid:orders.flatMap(o=>o.chain).reduce((m,a)=>m|blocked(a),0),
      readyBy:p.schedule.length?Date.parse(p.schedule[0]!.debitAt):Infinity};
  });
  const best=(mask:number,fee:bigint,ms:number)=>portfolios.find(t=>!(t.invalid&mask)
    && t.readyBy>=ctx.now+ms && affordable(g,t.p,fee));
  const initial=best(all,0n,0);
  if(!initial)return null;
  let perfect=0n;
  for(const [i,w] of weights.entries()){
    const p=best(1<<i,0n,0);
    if(!p)return null;
    perfect+=BigInt(w)*BigInt(p.p.netMinor);
  }
  const rootAlternatives:{activity:string;expectedMinor:string;permissionRequired:boolean;netNumerator:string}[]=[];
  type Policy={value:bigint;fees:bigint;checks:number;interrupts:number;worst:bigint;max:bigint;node:DecisionNode};
  const memo=new Map<string,Policy|null>();
  let incomplete=false;
  function solve(mask:number,fee:bigint,ms:number):Policy|null{
    const key=[mask,fee,ms].join("/");
    if(memo.has(key))return memo.get(key)!;
    if(!visit()){incomplete=true;return null;}
    const fallback=best(mask,fee,ms), w=mass(mask),den=BigInt(w);
    let winner:Policy|null=null;
    if(fallback){
      const p=fallback.p,net=BigInt(p.netMinor)-fee;
      winner={value:net*den,fees:fee*den,checks:0,interrupts:0,worst:net,max:fee,node:{
        kind:"stop",weight:w,netNumerator:String(net*den),expectedMinor:String(net),
        expectedTestMinor:String(fee),worstNetMinor:String(net),maxFeesMinor:String(fee),
        portfolio:p,payers:fallback.orders.map(o=>o.payer),cashAfterChargesMinor:String(BigInt(p.minimumCashMinor)-fee)}};
    }
    for(const test of inspect){
      const no=mask&test.fail, yes=mask&~test.fail;
      if(!no||!yes)continue; // No separation, including redundant or correlated tests.
      const nextMs=ms+test.maximumMs!,nextFee=fee+test.cost;
      // Economic time may be a historical or simulated as-of date. The
      // request deadline is a wall clock. Compare elapsed durations only.
      if(ctx.now+nextMs>=Math.min(Date.parse(u.validUntil),Date.parse(test.validUntil),Date.parse(g.untilExclusive))
        || (ctx.deadlineMs!==undefined && Date.now()+nextMs>=ctx.deadlineMs))continue;
      const a=solve(yes,nextFee,nextMs);
      if(incomplete)return null;
      const b=solve(no,nextFee,nextMs);
      if(incomplete)return null;
      if(!a||!b)continue;
      const value=a.value+b.value,fees=a.fees+b.fees,checks=w+a.checks+b.checks;
      const interrupts=(test.permission?w:0)+a.interrupts+b.interrupts;
      const worst=a.worst<b.worst?a.worst:b.worst,max=a.max>b.max?a.max:b.max;
      if(mask===all)rootAlternatives.push({activity:test.id,expectedMinor:floorQuotient(value,den),
        permissionRequired:test.permission,netNumerator:String(value)});
      if(winner && (winner.value>value || winner.value===value && (winner.interrupts<interrupts ||
        winner.interrupts===interrupts && (winner.checks<checks || winner.checks===checks && winner.worst>=worst))))continue;
      winner={value,fees,checks,interrupts,worst,max,node:{kind:"test",weight:w,netNumerator:String(value),
        expectedMinor:floorQuotient(value,den),expectedTestMinor:floorQuotient(fees,den),
        worstNetMinor:String(worst),maxFeesMinor:String(max),test:{activity:test.id,question:test.test,
          costMinor:test.costMinor,permissionRequired:test.permission,maximumMs:test.maximumMs!},pass:a.node,fail:b.node}};
    }
    memo.set(key,winner);
    return winner;
  }
  const selected=solve(all,0n,0);
  if(incomplete||!selected)return null;
  const den=BigInt(mass(all)),base=BigInt(initial.p.netMinor)*den;
  if(selected.value>perfect||selected.value<base)throw Error("INVALID_INFORMATION_BOUND");
  const first=selected.node.test;
  const alternatives=rootAlternatives.filter(t=>t.activity!==first?.activity);
  const runner=alternatives.reduce((v,t)=>BigInt(t.netNumerator)>v?BigInt(t.netNumerator):v,base);
  return {root:selected.node,sensitivity:first?inspectionSensitivity(selected.node,base):null,known,evidence:u.evidence,source:u.source,statesRemaining:states.length,
    expectedMinor:selected.node.expectedMinor,improvementMinor:floorQuotient(selected.value-base,den),
    noTestMinor:initial.p.netMinor,freePerfectInformationMinor:floorQuotient(perfect,den),
    additionalFirstFeeAtTieMinor:first?floorQuotient(selected.value-runner,den):null,
    expectedChecksNumerator:selected.checks,expectedPermissionRequestsNumerator:selected.interrupts,
    denominator:Number(den),alternatives:rootAlternatives,reviewOnly:true,authorityGranted:false,
    condition:"Only the supplied joint states, exact pass/fail signals and current rights. Recheck every original before acting."};
}

function usd(value:string) {
  const amount=BigInt(value), absolute=amount<0n?-amount:amount;
  const cents=absolute%100n;
  return (amount<0n?"−$":"$")+(absolute/100n).toLocaleString("en-US")+(cents?"."+String(cents).padStart(2,"0"):"");
}

/** For each distinct subset of the winning obligations that a feasible rival
 * drops, retain its strongest witness. Discounts granted on a retained
 * obligation affect both portfolios equally. Only discounts on the missing
 * obligations count against that rival's margin. This covers simultaneous
 * concessions without solving a separate optimization for each new price. */
function negotiationTerms(plan:Plan,winners:FieldChoice[],choices:FieldChoice[],frontier:Plan[],master:string) {
  const quotes=winners.slice().sort(byId);
  if(quotes.length<2 || quotes.length>8 || new Set(quotes.map(o=>o.payer)).size!==quotes.length ||
      quotes.some(o=>o.reuse?.activity!==master||o.cashInMinor==="0") ||
      plan.reuseCredits?.length!==quotes.length-1)return null;
  const index=new Map(choices.map(c=>[c.id,c]));
  const bits=new Map(quotes.map((o,i)=>[o.obligation,1<<i]));
  const ids=new Set(quotes.map(o=>o.id));
  const full=(1<<quotes.length)-1;
  const rivals=new Map<number,Plan>(),standalone=new Map<number,Plan>();
  const keep=(map:Map<number,Plan>,mask:number,p:Plan)=>{
    const known=map.get(mask);
    if(!known||rank(p,known)<0)map.set(mask,p);
  };
  let alternative:Plan|undefined;
  for(const p of frontier){
    const offers=p.schedule.map(s=>index.get(s.id)!);
    const present=offers.reduce((mask,o)=>mask|(bits.get(o.obligation)??0),0);
    if(present!==full)keep(rivals,full^present,p);
    if(!offers.some(o=>o.chain.includes(master)) && (!alternative || rank(p,alternative)<0))alternative=p;
    if(offers.length && offers.every(o=>ids.has(o.id)))keep(standalone,present,p);
  }
  if(!alternative)return null;
  const members=(mask:number)=>quotes.filter((_,i)=>mask&(1<<i));
  const parties=(mask:number)=>members(mask).map(o=>o.payer);
  const surplus=BigInt(plan.netMinor)-BigInt(alternative.netMinor);
  const rules=[...rivals.entries()].sort(([a],[b])=>a-b).map(([mask,p])=>{
    const list=members(mask),base=list.reduce((t,c)=>t+BigInt(c.cashInMinor),0n);
    const gap=BigInt(plan.netMinor)-BigInt(p.netMinor);
    return {payers:parties(mask),headroomMinor:String(gap),competitorMinor:p.netMinor,
      competitor:p.schedule.map(s=>index.get(s.id)!.payer),competitorKey:p.key,
      proportionalLimitBps:String(gap*10000n/base)};
  });
  const viable=[...standalone].filter(([,p])=>BigInt(p.netMinor)>BigInt(alternative!.netMinor));
  const minimumGroups=viable.filter(([mask])=>!viable.some(([smaller])=>
    mask!==smaller && (mask&smaller)===smaller)).map(([mask,p])=>({
      payers:parties(mask),netMinor:p.netMinor,marginMinor:String(BigInt(p.netMinor)-BigInt(alternative!.netMinor)),
      schedule:p.schedule.map(q=>({id:q.id,start:q.start,endExclusive:q.endExclusive})),
    }));
  const limit=rules.reduce((n,q)=>BigInt(q.proportionalLimitBps)<n?BigInt(q.proportionalLimitBps):n,10000n);
  return {master,withoutMasterMinor:alternative.netMinor,independentUse:alternative.schedule.map(s=>index.get(s.id)!.payer),
    premiumMinor:String(surplus),minimumGroups,discountRules:rules,uniformDiscountBpsAtMost:Number(limit),
    scope:"Fixed original orders, payment dates and costs. Apply each reduction to every route for that obligation. No price may fall below zero.",
    rule:"The sum of reductions for each listed group must stay below its headroom for a strict lead. Re-evaluate ties, changed rights and delivery.",
    authorityGranted:false,negotiationAuthorized:false};
}

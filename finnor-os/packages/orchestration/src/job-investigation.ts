import { createHash } from "node:crypto";
import { minimumSigns, accountTerms, capConversion, analyzeJobs, jobRows, matchedLogs, uniform, compatible, exercise, moneyText, readJobs, ruleText, selectSetting,
  type JobTest, type Ledger } from "./job-economics";

// Trusted times and identities come from the evidence and Work stores.
// A parent or correction cannot become a fresh observation by renaming it.
export type JobSource = {
  id: string; version: string; digest: string; process: string; content: string; original: boolean;
  committed: number; known: number; asOf: number; expires: number;
};
// The store supplies zero when the proposal did not carry a read duty.
// An isolated caller recording a commitment directly can use the cut's end.
export type Commitment = { key: string; at: number; requestUntil?: number };
export type Inquiry = {
  now: number; until: number; currency: string; scope: string; fallback: number; cash: number;
  sources: JobSource[]; history: Commitment[];
};
const hash = (x: unknown) => createHash("sha256").update(JSON.stringify(x)).digest("hex");
const ref = (s: JobSource) => [s.id,s.version,s.digest];
function raw(s: JobSource): unknown {
  if (!s.original || s.content.length>262144 || !Number.isFinite(s.committed) ||
      createHash("sha256").update(s.content).digest("hex")!==s.digest) return null;
  return jobRows(s.content);
}
function load(s: JobSource) {
  const rows=readJobs(raw(s));
  return rows?.process===s.process ? rows : null;
}
// Group jobs by inputs and within-job cost differences. For every
// possible common price translation count the maximum one-to-one
// overlap, including repeated rows. A rename, reorder or small set
// of corrections cannot establish a new population. This may also
// withhold real work when repeated measurements are indistinguishable.
function patterns(b:Ledger) {
  const groups=new Map<string,Map<number,number>>();
  for (const job of b.jobs) {
    const base=job.paid[b.settings[0]!]!.cost;
    const key=JSON.stringify([b.columns.map(k=>job.inputs[k]),b.settings.map(k=>job.paid[k]!.cost-base)]);
    const costs=groups.get(key) ?? new Map<number,number>();
    costs.set(base,(costs.get(base) ?? 0)+1);
    groups.set(key,costs);
  }
  return groups;
}
function fresh(b: Ledger,seen: Ledger[]) {
  const ids=new Set(b.jobs.map(j=>j.id)), current=patterns(b);
  for (const old of seen) {
    if ((old.matchedIds ?? old.jobs.map(j=>j.id)).some(id=>ids.has(id))) return false;
    const overlap=new Map<number,number>();
    for (const [key,prior] of patterns(old)) {
      const now=current.get(key);
      if (!now) continue;
      for (const [price,n] of prior) for (const [newPrice,m] of now) {
        const shift=newPrice-price;
        const matches=(overlap.get(shift) ?? 0)+Math.min(n,m);
        if (b.jobs.length-matches<minimumSigns) return false;
        overlap.set(shift,matches);
      }
    }
  }
  return true;
}
function separate(b: Ledger,seen: Ledger[]) {
  return seen.every(old=>old.device!==b.device && old.operator!==b.operator);
}
function sameJobs(a: Ledger,b: Ledger) {
  return a.jobs.every((j,i)=>j.id===b.jobs[i]?.id && a.columns.every(k=>j.inputs[k]===b.jobs[i]?.inputs[k]));
}
function record(b: Ledger,t: JobTest,seen:Ledger[],displaced:number,diagnostic=false) {
  const result=exercise(t,b,diagnostic,seen.length ? {seen,displaced} : undefined);
  const calibration=result.stressed===undefined ? "" : result.stressed<t.predicted ?
    " Forecast missed by "+moneyText(t.predicted-result.stressed)+"." :
      result.valid ? " Forecast met or exceeded." : " Amount alone cannot validate this forecast.";
  const extra=t.coarser && result.checks?.at(-1);
  const margin=extra ? " Margin over the smaller table "+moneyText(extra.stressed)+"." : "";
  return { result, text:result.checks ? result.checks.map(c=>c.wins+"/"+c.changed+" ("+c.remaining+" distinguishable"+(c.stress.units<c.changed?", "+c.stress.units+" price groups":"")+")").join(", ") +
    " favorable. Stressed " + moneyText(result.stressed!) + ". " + result.reason + "." + calibration + margin : result.reason };
}
function specification(t: JobTest) {
  const ranges=t.domain.map(d=>d.k+"="+(d.levels ? d.levels.join("|") : d.values!.length<=12 ? d.values!.join("|") : d.values!.length+" observed values"));
  return [ruleText(t.rule,t.axis), "Within " + ranges.join(", ") + ".",
    ...(t.basis==="trade" ? ["Sales receipts less refunds and outlay."] : []),
    "Screened " + t.searched + " assignments. Predicted stressed saving " + moneyText(t.predicted) +
    (t.settlement ? " over paid use. Full conversion incurs "+moneyText(t.settlement.additionalCharge)+
      " at "+t.settlement.atLeast+" jobs and cannot pay even with favorable errors." :
      uniform(t.rule) ? " over the closest other fixed setting." : " over every constant. Best fixed on opening costs "+t.winner+".")+
    " Setup " + moneyText(t.setup) + ". Single input " + moneyText(t.single) + ".",
    ...(t.protectPaidJobs ? ["Too few changes to test the exception. The simpler switch must improve every changed job over paid use after both error allowances."] : []),
    ...(t.probe ? [t.probe] : []),
    ...t.support.flatMap(s=>s.gap ? [s.gap] : []),
    ...(t.rule.first.joint && !t.rule.then && t.rule.first.joint.length>2 ?
      [t.coarser ? "Also beat this smaller table with paying groups. "+ruleText(t.coarser,t.axis)+
        " Predicted margin "+moneyText(t.lowerMargin!)+". Extra method costs could erase it." :
        "No qualifying smaller joint table improved on the opening controls in this search."] : []),
    ...(t.rival ? ["Competing policy. "+ruleText(t.rival,t.axis)+" Predicted margin "+moneyText(t.incremental)+"."] : [])].join(" ");
}
function prospective(s: JobSource,at: number) {
  return Number.isFinite(at) && at>0 && s.committed>at && s.known>at && s.asOf>at;
}
function requested(s:JobSource,h:Commitment,end:number) {
  const cutoff=Math.min(end,h.requestUntil ?? end);
  return prospective(s,h.at) && [s.committed,s.known,s.asOf].every(v=>v<cutoff);
}
function search(s: JobSource,c: Inquiry,contract?:JobSource) {
  const input=raw(s), paired=readJobs(input);
  const options=paired ? [paired] : [...matchedLogs(input)];
  return options.flatMap(b=>{
    if (b.process!==s.process || b.currency!==c.currency || b.setupCost>c.cash ||
        Math.min(c.until,s.expires)-b.leadTimeMs<=c.now) return [];
    const fit=analyzeJobs(b);
    if (!fit) return [];
    const terms=contract ? accountTerms(raw(contract)) : null;
    const t=contract ? terms && capConversion(b,fit,terms) : fit;
    if (!t) return [];
    const gain=t.predicted-t.setup-c.fallback;
    const lock=hash([c.scope,ref(s),t,c.fallback,c.until,contract ? ref(contract) : null]);
    return [{s,b,t,gain,lock}];
  });
}

// Use one immutable first decision per Work. Reconstruct its predictions
// only from the currently authorized originals. The first event containing
// each commitment, including an unsuccessful one, sets its release time.
export function investigateJobs(c: Inquiry) {
  if (!c.sources.length || c.sources.length>12 || !Number.isFinite(c.now) || !(c.until>c.now) || !Number.isFinite(c.until) ||
      !Number.isSafeInteger(c.cash) || !Number.isSafeInteger(c.fallback) || c.fallback<0) return null;
  if (c.sources.some(s=>![s.committed,s.known,s.asOf].every(v=>Number.isFinite(v) && v<=c.now) ||
      !Number.isFinite(s.expires)) || c.history.some((h,i)=>h.at>c.now || (i>0 && h.at<c.history[i-1]!.at))) return null;
  const sources=c.sources.slice().sort((a,b)=>a.committed-b.committed || a.version.localeCompare(b.version));
  const initial=c.history[0];
  const opening=initial?.at ?? c.now;
  const candidates=sources.filter(s=>s.committed<=opening);
  if (candidates.length>4 || candidates.some(s=>!s.original || s.expires<=c.now)) return null;
  // Price only closed records. An additional term, unknown document,
  // changed contract or unclassified book is never assumed costless.
  const companions=sources.filter(s=>{
    if (!s.process) return true;
    const input=raw(s);
    return readJobs(input)?.process!==s.process && ![...matchedLogs(input)].some(b=>b.process===s.process);
  });
  const contract=companions[0];
  if (companions.length>1 || (contract && (!candidates.includes(contract) || !accountTerms(raw(contract))))) return null;
  const plans=candidates.filter(s=>s!==contract).flatMap(s=>search(s,c,contract)).sort((a,b)=>b.gain-a.gain);
  const plan=plans[0];
  if (!plan || plan.gain<=0) return null;
  const {s,b,t,lock}=plan;
  const chain=sources.filter(o=>o!==contract && o.process===b.process);
  const seal=(n:number)=>hash(chain.slice(0,n).map(ref));
  const end=Math.min(c.until,contract?.expires ?? Infinity,...chain.map(o=>o.expires))-t.lead;
  if (chain[0]!==s || chain.filter(o=>o.committed<=opening).length!==1 || end<=c.now || !Number.isFinite(end) ||
      new Set(chain.map(o=>o.id)).size!==chain.length) return null;
  for (const old of c.history) {
    const [kind,root,n,cut,stage,...extra]=old.key.split("/");
    if (kind!=="contrast" || root!==lock || !/^[1-5]$/.test(n ?? "") || Number(n)>chain.length ||
        cut!==seal(Number(n)) || !/^(0|[0-9a-f]{64})$/.test(stage ?? "") || extra.length ||
        !(old.at>0) || chain[Number(n)-1]!.committed>old.at) return null;
  }
  const log=[
    t.settlement ? "Can a smaller conversion avoid the account charge and beat current use?" :
    uniform(t.rule) ? "Would one "+t.axis+" setting in "+t.process+" beat the current practice and "+
      c.currency+" "+moneyText(c.fallback)+"? Verify which setting is in use on both new sheets." :
      "Can changing " + t.axis + " by job in " + t.process + " beat every fixed setting and the " +
        c.currency+" "+moneyText(c.fallback)+" alternative?",
    ...(b.matchedIds ? ["First verify that "+t.axis+" is controllable without changing required output. No switch is proposed."] : []),
    specification(t),
    ...(b.matchedIds ? ["Matched different jobs on the other recorded inputs. Selection bias could erase the difference. Compare all settings on each new job, alternating order."] : []),
    ...(t.installed===undefined ? ["Current practice unknown. No incremental forecast until the paid setting for each job is verified."] :
      [t.installed===null ? "Also beat the actual mix of settings." : "Current setting "+t.installed+"."]),
    "Test a margin of " + moneyText(plan.gain) + " after setup for a comparable book of " + t.n +
      ". Compared "+plans.length+" timely fits in "+candidates.length+" opening sheets.",
    "Only observed input and rule values qualify. Precommit "+lock+". Require two fresh sheets of "+t.n+" jobs identifying current practice on each. Need at least "+minimumSigns+" distinct new jobs and "+minimumSigns+" changes per contrast. Change device and operator for the second.",
    "Exclude possible repeats under common or group shifts, proportional repricing and corroborated scale plus offset changes, including rounded tariffs on matched groups. Only remaining changes can support signs and pay costs.",
    "Charge both errors and remove the largest win. Also test signs and margin with proportional charges grouped. Require distinct rates even after a common fee and rounding. Require intact work, positive margins and fair signs at 1/960 per contrast. Four cuts maximum. Preserve estimate misses. Decide on the lower stressed result. Stop on failure.",
  ];
  let second="0";
  function result(reason:string,gross?:number,policy=t, request?: "validate" | "replicate", ceiling=t.predicted) {
    const net=gross===undefined ? null : gross-policy.setup;
    const active=net!==null && net>c.fallback;
    const summary=reason+(active ? " Conditional "+c.currency+" "+moneyText(net)+" after setup." : " Keep the alternative.");
    const content=[...log,summary,"Assumes comparable jobs, valid calibration, independent signs and complete costs. Device labels do not prove independence. No authority, adoption, novelty or earnings inferred.",
      "Versions "+[...chain,...(contract ? [contract] : [])].map(o=>o.version).join(", ")].join("\n");
    if (content.length>4096 || summary.length>512) return null;
    return { key:["contrast",lock,chain.length,seal(chain.length),second].join("/"),
      ...(request && { question: { stage: request, jobs: t.n, netIfSupported: moneyText(Math.min(ceiling,t.predicted)-t.setup),
        grossToBeat: moneyText(t.setup+c.fallback), fallback: moneyText(c.fallback) } }),
      process:t.process, axis:t.axis, source:s.version, expires:new Date(end).toISOString(), summary, content,
      rule:policy.rule, setup:moneyText(t.setup), gross:active ? moneyText(gross!) : null,
      projected:active ? moneyText(net) : null };
  }
  const investigation=b.matchedIds ? "Verify equivalent output and controllability before any comparison." :
    "Check "+ruleText(t.rule,t.axis);
  if (!initial) return result(investigation+" No reserved observations used.",undefined,t,"validate");
  const panels=chain.slice(1);
  if (!panels.length) return result(investigation+" Await the original request. No second charge.");
  if (panels.length>4 || panels.some(s=>!prospective(s,opening) || !s.original) ||
      panels.some((s,i)=>i>0 && s.committed===panels[i-1]!.committed))
    return result("Withhold after a correction, excess data or ambiguous order.");
  if (!requested(panels[0]!,initial,end))
    return result("First comparison lacked a timely committed request.");
  const first=load(panels[0]!);
  if (!first || !compatible(t,first) || !fresh(first,[b])) return result("The first comparison is missing, repeated or outside the locked range.");
  const a=record(first,t,[b],c.fallback);
  log.push("First comparison. "+a.text);
  // A failed comparison spends its sample. Lock a *different experiment*
  // before resolving whether the discrepancy travels with the instrument
  // or with the work. A rerun of the same jobs never counts as new jobs.
  if (!a.result.valid) {
    if ("unsupported" in a.result) return result(a.result.reason);
    if (t.settlement) return result("The account comparison failed. Recheck the charge before any change.");
    const alternative=analyzeJobs(first,undefined,true);
    if (!alternative || !first.jobs.some(j=>selectSetting(t.rule,j.inputs)!==selectSetting(alternative.rule,j.inputs)))
      return result("Prediction failed. No competing rule survived the anomaly.");
    second=hash([lock,ref(panels[0]!),alternative,"remeasure"]);
    log.push("Prior prediction failed. "+specification(alternative),
      "Diagnostic "+second+". On a new meter, remeasure the same jobs and then unseen jobs. A meter error restores the first rule on both. A process change favors the revised rule on both. A transient reversal persists only on the old jobs.");
    const prior=c.history.find(h=>h.key.endsWith("/"+second));
    if (!prior || panels.length===1) return result("Recheck the disputed work and a fresh batch on another meter before changing policy.");
    if (panels.length>3 || panels.slice(1).some(p=>!prospective(p,prior.at))) return result("The diagnostic observations were not reserved.");
    const repeat=load(panels[1]!);
    if (!repeat || !compatible(t,repeat) || !separate(repeat,[b,first]) || !sameJobs(first,repeat))
      return result("The instrument or disputed job identities do not match the diagnostic.");
    if (panels.length<3) return result("Same jobs remeasured. Await unrelated jobs on the new meter.");
    const unseen=load(panels[2]!);
    if (!unseen || !fresh(unseen,[b,first,repeat]) || !compatible(t,unseen) ||
        unseen.device!==repeat.device || unseen.operator!==repeat.operator)
      return result("No independent new batch under the second meter.");
    const outcome=(x:Ledger)=>{
      const seen=x===repeat ? [] : [b,first,repeat];
      const old=record(x,t,seen,0,true), revised=record(x,alternative,seen,0,true);
      log.push("Original "+old.text+". Revised "+revised.text+".");
      return old.result.valid===revised.result.valid ? "unresolved" : old.result.valid ? "prior" : "changed";
    };
    const r=outcome(repeat),u=outcome(unseen);
    const why=r==="prior" && u==="prior" ? "instrument disagreement" :
      r==="changed" && u==="changed" ? "a process change" :
      r==="changed" && u==="prior" ? "a transient exception" : "unresolved disagreement";
    return result("Evidence is consistent with "+why+". Reconfirm independently before use.");
  }
  if (panels.length===1) {
    if (first.installed===undefined || a.result.stressed!<=t.setup+c.fallback)
      return result("The comparison cannot establish an improvement over current practice after displacement.");
    const asked=c.history.some(h=>h.key===["contrast",lock,2,seal(2),"0"].join("/"));
    return result("First comparison cleared. Await a separately operated instrument.",undefined,t,
      asked ? undefined : "replicate",a.result.stressed);
  }
  // An opening prediction cannot be used to authorize a retrospective
  // second look. Require the committed first cut before the *earliest*
  // knowledge, effective time and commit of the independent replication.
  const replication=c.history.find(h=>h.key===["contrast", lock, 2, seal(2), "0"].join("/"));
  if (!replication || !requested(panels[1]!,replication,end))
    return result("Replication lacked a separate timely decision to request it.");
  const rep=load(panels[1]!);
  if (!rep || !fresh(rep,[b,first]) || !separate(rep,[b,first]) || !compatible(t,rep))
    return result("Replication lacks fresh originals, matching conditions or a separate meter and operator.");
  const v=record(rep,t,[b,first],c.fallback);
  log.push("Replication. "+v.text);
  if (!v.result.valid) return result("The second comparison overturned the forecast.");
  if (first.installed===undefined || first.installed!==rep.installed || (uniform(t.rule) && rep.installed===t.winner))
    return result("Current practice is unclear, changed or already as good. No incremental gain established.");
  const gross=Math.min(a.result.stressed!,v.result.stressed!);
  if (gross<=t.setup+c.fallback) return result("The worse comparison cannot cover displacement.");
  // The discovery can itself become the control. A residual change must
  // repay its own test against the installed rule on two new populations.
  const next=t.settlement ? null : analyzeJobs(rep,t.rule);
  if (!next) {
    // Additional originals challenge the sealed decision even if there
    // is no new policy to learn. Never raise the price on later looks.
    let floor=gross;
    const seen=[b,first,rep];
    for (const [i,panel] of panels.slice(2).entries()) {
      const batch=load(panel);
      if (!batch || batch.installed!==rep.installed || !fresh(batch,seen) || (i===1 && !separate(batch,seen)))
        return result("The continuing comparison lacks an independent control or current use.");
      const check=record(batch,t,seen,c.fallback);
      log.push("Continuing comparison. "+check.text);
      if (!check.result.valid) return result("Later work overturned the original advantage.");
      floor=Math.min(floor,check.result.stressed!);
      seen.push(batch);
    }
    return result("All comparisons cleared. "+ruleText(t.rule,t.axis),floor);
  }
  second=hash([lock,seal(3),next,"extension"]);
  log.push("A remaining loss suggests a second question. Can an exception beat the first rule? "+specification(next),
    "Next commitment "+second+". Require two more fresh batches under the same tests.");
  const prior=c.history.find(h=>h.key.endsWith("/"+second));
  if (panels.length===2) return result("Both comparisons cleared. Test the new exception separately.",gross);
  if (!prior || panels.slice(2).some(p=>!prospective(p,prior.at))) return result("The extension lacks a prospective commitment.");
  const extra=load(panels[2]!);
  const seen=[b,first,rep];
  if (!extra || extra.installed!==rep.installed || !fresh(extra,seen)) return result("The original advantage did not persist.");
  const priorExtra=exercise(t,extra,false,{seen,displaced:c.fallback});
  if (!priorExtra.valid) return result("The original advantage did not persist.");
  const x=record(extra,next,seen,c.fallback);
  log.push("Exception challenge. "+x.text);
  const revised=Math.min(gross,priorExtra.stressed!);
  if (panels.length===3) return result(x.result.valid ? "Require a second check of the exception." : "Discard the exception.",revised);
  const repeatDecision=c.history.find(h=>h.key===["contrast", lock, 4, seal(4), second].join("/"));
  if (!repeatDecision || !prospective(panels[3]!,repeatDecision.at))
    return result("Exception replication arrived without a separate current request.");
  const last=load(panels[3]!);
  seen.push(extra);
  if (!last || last.installed!==rep.installed || !fresh(last,seen) || !separate(last,seen))
    return result("The follow-up lacks a credible fresh control.");
  const priorLast=exercise(t,last,false,{seen,displaced:c.fallback});
  if (!priorLast.valid) return result("The original advantage did not persist.");
  const y=record(last,next,seen,c.fallback);
  log.push("Exception replication. "+y.text);
  const original=Math.min(revised,priorLast.stressed!);
  const improved=Math.min(x.result.stressed ?? 0,y.result.stressed ?? 0);
  return x.result.valid && y.result.valid && improved>original ?
    result("Exception confirmed against the first rule. "+ruleText(next.rule,t.axis),improved,next) :
    result("The exception failed to improve the first rule.",original);
}

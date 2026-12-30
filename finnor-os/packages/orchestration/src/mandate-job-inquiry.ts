import { createHash } from "node:crypto";
import type { PoolClient } from "pg";
import { sha256 } from "../../planning/src/canonical";
import type { MandateRevision, StrategyProposal } from "../../shared-types/src/mission-ports";
import { decimal, fixed } from "./mandate-intake";
import { availableHeadroom, challengeStrategies, chooseEvidenceRequest, evidenceKey } from "./mandate-strategy";
import { activityFor, restriction } from "./mission-policy";
import { investigateJobs, type JobSource } from "./job-investigation";
import { jobRows } from "./job-economics";
import { latestOpportunityStart } from "./mission-allocation";
import { comparisonTerms, designMeasurement, planComparison, type Window } from "./centropy-decide/measurement";
import type { Policy } from "./centropy-decide/experiments";

function original(s: JobSource, now: number) {
  if (!s.original || ![s.committed,s.asOf,s.known].every(t => Number.isFinite(t) && t <= now) ||
      !Number.isFinite(s.expires) || !(s.expires > now) || s.content.length > 262144 ||
      createHash("sha256").update(s.content).digest("hex") !== s.digest) return null;
  return jobRows(s.content);
}

function evaluation(p: Policy) {
  const value = p.numerator === null || p.mass === null ? "No calibrated probability" : "Conditional mean " +
    (p.numerator % p.mass === 0n ? decimal(p.numerator / p.mass) : decimal(p.numerator)+"/"+p.mass);
  return value + ". Modeled range " + decimal(p.worst) + " to " + decimal(p.best) +
    ". Maximum fees " + decimal(p.maximumFees) + ".";
}

// Only the budgeted check can propose a question. Neither a price quote
// nor a draft duty allocates money, books a worker or grants permission.
export async function proposeJobInquiry(client: PoolClient,r: MandateRevision,books: JobSource[], unallocated=false) {
  const m=r.mandate;
  if (!m.root || !m.basis || !m.period || !m.reportingCurrency || m.reportingCurrency !== m.basis.currency ||
      (r.method && !unallocated) || r.measures.gap==="0" || !books.length || books.length>12 ||
      r.proposals.length>=40 || r.fieldEvidence?.limited ||
      restriction("other",m.basis.reservedDecisions,r.policy)) return;
  const cash=availableHeadroom(m);
  if (cash===null || cash<0n) return;
  const now = Date.now();
  const base=challengeStrategies(m,r.proposals,r.measures.gap,r.unknowns,r.policy,new Date(now),r.fieldEvidence);
  const incumbent=base.proposals.filter(p=>base.selected.includes(p.key));
  const other=incumbent.reduce((sum,p)=>sum+fixed(p.projectedNet!),0n);
  const principal=incumbent.reduce((sum,p)=>sum+fixed(p.cashRequired!),0n);
  const until=Math.min(Date.parse(m.period.endAt),Date.parse(m.grant.controllerDeadline));
  const safe=Math.min(until,...incumbent.map(p=>latestOpportunityStart(p,m)!),
    ...(m.basis.commitments ?? []).map(c=>Date.parse(c.dueAt)),
    r.fieldEvidence?.recheckAt ? Date.parse(r.fieldEvidence.recheckAt) : Infinity);
  // Gross liquidity includes all dated obligations already. Re-solve under
  // each distinct reduced cap, never finance a test with its possible payoff.
  const memo = new Map<string, {key:string;net:bigint}>();
  const window = (expires:number): Window => ({
    now, until:Math.min(safe,expires), cash, feeCap:cash, replacementCeiling:other,
    deadlineMs:Math.min(now+1500,safe,expires),
    replacement(at,spent,held) {
      const cap = cash-spent-held, key = [at,cap].join("/");
      if (!memo.has(key)) {
        // Until the earliest safe start, a tighter cash constraint
        // cannot improve the optimum or displace a still feasible winner.
        const plan = cap>=principal && at<safe ? base : challengeStrategies(
          {...m,basis:{...m.basis!,fundingCap:decimal(cap)}},r.proposals,r.measures.gap,r.unknowns,
          r.policy,new Date(at),r.fieldEvidence);
        memo.set(key,{key:"portfolio/" + sha256(plan.selected).slice(7),
          net:plan.proposals.reduce((v,p)=>plan.selected.includes(p.key)?v+fixed(p.projectedNet!):v,0n)});
      }
      return memo.get(key)!;
    },
  });
  function publish(p: StrategyProposal, content: string, request: boolean) {
    if (content.length>4096 || p.experiment.length>512 || !p.expiresAt || Date.parse(p.expiresAt)<=Date.now()) return;
    r.method={ file:"SKILL.md",version:1,status:"draft",content,digest:sha256(content) };
    if (request && !r.pending.length) {
      const review = { ...r, ...base, proposals:[...base.proposals,p] };
      const initial=p.key;
      p.key = evidenceKey(review,p,initial);
      const duty = chooseEvidenceRequest(review,new Date());
      // Keep the priced incumbent selected. LEAD promotes this distinct
      // request only after checking the current query budget and worker.
      if (duty) r.pending.push(duty);
      else p.key=initial;
    }
    r.proposals.push(p);
  }
  // A closed schedule may be ambiguous even with perfectly consistent
  // bills. Use a separate, versioned data shape with no suggested policy.
  const first=books[0]!;
  if (books.length===1 && !first.process && Math.min(safe,first.expires)>now) {
    const body=original(first,now);
    const prior=await client.query(`SELECT 1 FROM finnor_os.work_mandate_revisions r
      CROSS JOIN LATERAL jsonb_array_elements(r.body->'proposals') p
      WHERE r.tenant_id=$1 AND r.work_id=$2 AND r.body->>'event'='proposed'
        AND p->>'key' LIKE 'contrast/design/%' AND p->>'source'=$3 LIMIT 1`,
      [m.tenantId,m.workId,"evidence_source_version:"+first.version]);
    if (prior.rows.length) return;
    const study=designMeasurement(body,window(first.expires));
    if (!study || study.companyId!==m.basis.companyId || study.currency!==m.reportingCurrency || !study.complete) return;
    const {policy,probe,rules,process}=study;
    const reason=probe ? "Verify the quoted charge for "+probe.id+" at fee "+decimal(probe.fee)+
      ". Obtain separate permission before contact or payment. Recheck the affordable fallback on refusal or timeout." :
      "Retain the current terms. No timely sample improved on the best no-query decision.";
    const content=[
      "Test competing charge bases for "+process+" in "+study.currency+". "+study.tested+" permitted inputs compared.",
      ...rules.map((v,i)=>v.field+" at "+v.rate+" plus "+v.base+" predicts "+v.invoice+
        (probe ? " and sample charge "+probe.answers[i] : "")+"."),
      "Assumes one stable linear charge and complete alternatives. A contrary reading rejects the surviving laws.",
      "No-query comparison. "+evaluation(study.incumbent),reason,evaluation(policy),
      ...policy.branches.map(b=>b.answer+" implies "+(b.policy.choice==="change" ? "review a switch" : "retain the fallback")+" after revalidation."),
      ...(study.reliability===null ? [] : ["Minimum reliability under worst wrong readings "+study.reliability+" bps."]),
      "No execution, spending authority or earned amount. Version "+first.version,
    ].join("\n");
    publish({key:"contrast/design/"+sha256([first.version,first.digest,content]).slice(7),lever:"Challenge "+process+" charges",
      experiment:reason,activity:"other",exposure:process,source:"evidence_source_version:"+first.version,
      projectedNet:null,cashRequired:decimal(policy.maximumFees),expiresAt:new Date(Math.min(safe,first.expires)).toISOString(),
      leadTimeMs:probe?.maximumMs,objections:[]},content,!!probe);
    return;
  }
  // A companion offer may price two prospective, independent comparisons.
  // A malformed or unrelated document still vetoes the entire closed cut.
  const quotes=books.flatMap(s=>{
    if (s.process) return [];
    const parsed=comparisonTerms.safeParse(original(s,now));
    return parsed.success ? [{s,terms:parsed.data}] : [];
  });
  const quote=quotes[0];
  if (quotes.length>1 || (quote && (quote.terms.companyId!==m.basis.companyId || quote.terms.currency!==m.reportingCurrency))) return;
  const {rows}=await client.query<{key:string;at:Date|null;deadline:string|null}>(`
    SELECT p->>'key' AS key,CASE WHEN current_setting('track_commit_timestamp')='on'
      THEN pg_xact_commit_timestamp(r.xmin) END AS at,
      (SELECT min(d->>'expiresAt') FROM jsonb_array_elements(r.body->'pending') d
        WHERE d->>'kind'='investigate' AND d->>'proposalKey'=p->>'key'
          AND d->>'ownerId'=r.body->>'ownerId' AND d->>'reason'=p->>'experiment'
          AND p->>'key' ~ '/ask-[a-f0-9]{64}$') AS deadline
    FROM finnor_os.work_mandate_revisions r
      CROSS JOIN LATERAL jsonb_array_elements(r.body->'proposals') p
    WHERE r.tenant_id=$1 AND r.work_id=$2 AND r.body->>'event'='proposed'
      AND p->>'key' LIKE 'contrast/%'
    ORDER BY r.revision LIMIT 33`,[m.tenantId,m.workId]);
  if (rows.length>32) return;
  const unit=100000000n;
  const found=investigateJobs({
    now, until:Math.min(until,quote?.s.expires ?? Infinity),
    scope:sha256([m,r.generation,r.ownerId,r.policy ?? null,r.authorityRevision,
      incumbent.map(({key,source,activity,exposure,projectedNet,cashRequired,expiresAt,leadTimeMs,resourceRefs,requiredRefs})=>
        [key,source,activity,exposure,projectedNet,cashRequired,expiresAt,leadTimeMs,resourceRefs,requiredRefs]),
      quote && [quote.s.id,quote.s.version,quote.s.digest]]),
    currency:m.reportingCurrency, fallback:Number((other+unit-1n)/unit),
    cash:Number(cash/unit>1000000000000n ? 1000000000000n : cash/unit),
    sources:books.filter(b=>b!==quote?.s),
    history:rows.map(x=>({key:x.key.replace(/\/ask-[a-f0-9]{64}$/,""),at:x.at?.getTime() ?? 0,
      requestUntil:x.deadline ? Date.parse(x.deadline) : 0})),
  });
  if (!found || Date.parse(found.expires)<=now || (quote && quote.terms.process!==found.process)) return;
  const q=found.question;
  const p:StrategyProposal={key:found.key,lever:"Reconfigure "+found.process,
    activity:activityFor(found.axis)==="other" ? activityFor(found.process) : activityFor(found.axis),
    experiment:found.summary,exposure:found.process,source:"evidence_source_version:"+found.source,
    projectedNet:found.projected,cashRequired:found.setup,expiresAt:found.expires,objections:[],
    ...(found.gross && {estimate:{contribution:found.gross,incrementalCost:found.setup}})};
  let content=found.content, request=false;
  // The frozen interface cannot independently settle an external test fee.
  // Never turn a prospective quote into paid evidence, even after a backfill.
  if (quote && rows.length) {
    p.projectedNet=null;
    delete p.estimate;
    p.experiment="Reconcile the original comparison, fee and permission before another request.";
    content=p.experiment+" No credit or repeat spending. Version "+quote.s.version;
  } else if (q && safe>now) {
    const w=window(Date.parse(found.expires));
    const study=planComparison(w,fixed(q.netIfSupported),fixed(found.setup),q.stage,quote?.terms);
    request=study.complete && study.policy.choice===q.stage;
    if (request) {
      p.expiresAt=new Date(w.until).toISOString();
      p.leadTimeMs=quote ? quote.terms.validation.maximumMs + quote.terms.replication.maximumMs : 0;
      p.experiment=(q.stage==="validate" ? "Validate" : "Replicate independently")+
        " on "+q.jobs+" fresh "+found.process+" jobs with current use. Require stressed gross above "+
        m.reportingCurrency+" "+q.grossToBeat+". "+(quote ?
        "Quoted fees "+quote.terms.validation.fee+" now and "+quote.terms.replication.fee+
        " only after passing. Separate permission required. Reprice the fallback on refusal or timeout." :
        "Read authorized originals only. No trial or contact. Keep the fallback on refusal or timeout.");
    }
    const note = (request ? p.experiment : study.complete ?
      "Keep the fallback. No supported improvement after fees and delay." :
      "Search stopped early. Retain the fallback pending a complete comparison.")+
      " "+evaluation(study.policy)+(quote ? " Calibration and fees "+quote.s.version+"." : "");
    if (content.length + note.length < 4096) content+="\n"+note;
    else if (quote) return;
  }
  publish(p,content,request);
}

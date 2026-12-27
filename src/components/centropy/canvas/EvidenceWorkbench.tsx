"use client"

import {useCallback,useEffect,useRef,useState} from "react"
import {usePathname,useRouter,useSearchParams} from "next/navigation"
import {centropyPost as jarvisPost,CentropyApiError as JarvisApiError} from "@/components/centropy/lib/api"
import {useCentropyAuth as useJarvisAuth} from "@/components/centropy/lib/centropy-auth"
import {IdentificationPlanPanel} from "./IdentificationPlanPanel"
import { userMessage } from "../lib/user-message"
import type { ClaimEvidence } from "../../../../finnor-os/packages/private-equity/src/evidence-execution/claim-projection"

type Root={entityType:string;entityId:string}
type Witness={id:string;recordId:string;version:string;contentDigest:string;rawValue:string;field:string;anchor:{sheet?:string;cell?:string;page?:number;quote?:string;region?:number[]};modulePath:string[];uncertainty:string[]}
type Output={kind:"scalar"|"table";value:string|null;semantics:{unit:string;currencyCode:string|null}|null;truthClass:"DERIVED_VALUE";witnessIds:string[]}
type Read={queryId:string;workId:string;root:Root;status:string;reason?:string;derivation:null|{id:string;knowledgeAt:string;validAt:string;failure:{predicate:string}|null};claims:ClaimEvidence[]}
type Proof={derivationId:string;output:Output;witnesses:Witness[];checks:Array<{id:string;method:string;status:string;expected:string|null;actual:string|null;predicate:string}>;program:{nodes:Array<{id:string;op:string}>};coverage:{status:string;reasons:string[]}}
type Program={schema:"finnor.derivation-ir.v1";nodes:Array<Record<string,unknown>>;outputs:string[]}

const evidenceLabel=(state:string)=>state.replaceAll("_"," ").toLowerCase()
const reasonLabels:Record<string,string>={
 MISSING_SOURCE:"No matching records were found in the selected sources.",
 CONTRADICTORY_SOURCE_VALUES:"Selected records disagree on the same financial fact.",
 INDEPENDENT_CHECK_FAILED:"The independent checker found a mismatch.",
 INDEPENDENT_CHECK_UNAVAILABLE:"The independent check is incomplete or has not run.",
 CHECK_NOT_YET_AVAILABLE:"The calculation has not been checked yet.",
 PINNED_WITNESS_UNAVAILABLE:"The result does not have a pinned witness for every input.",
 INCOMPLETE_DEPENDENCY_COVERAGE:"Not every input can be traced to a source.",
 INCOMPLETE_SOURCE_COVERAGE:"The available sources do not cover the selected scope.",
 SOURCE_HANDLE_EXPIRED:"The source access window expired. Start a new calculation to acquire permitted evidence.",
 SOURCE_RIGHTS_MEMBERSHIP_OR_WORK_CHANGED:"The source, access scope, or Work changed after this calculation.",
}

export function EvidenceClaimSummary({claim,onInspect}:{claim:ClaimEvidence;onInspect:(id:string)=>void}){
 const usable=claim.sufficiency==="SUFFICIENT_FOR_CALCULATION"&&claim.freshness==="CURRENT"&&claim.presence==="PRESENT"&&claim.checkOutcome==="PASSED"
 return <section aria-label={`Evidence for ${claim.claimId}`}>
  <h4>{claim.claimId}</h4>
  <dl className="ct-evidence__fields">
   <div><dt>Source presence</dt><dd>{evidenceLabel(claim.presence)}</dd></div>
   <div><dt>Freshness</dt><dd>{evidenceLabel(claim.freshness)}</dd></div>
   <div><dt>Independent check</dt><dd>{evidenceLabel(claim.checkOutcome)}</dd></div>
   <div><dt>Use for this calculation</dt><dd>{usable?"Sufficient for the selected sources":"Blocked"}</dd></div>
  </dl>
  {claim.reason?<p>{reasonLabels[claim.reason]??evidenceLabel(claim.reason)}</p>:null}
  {claim.verifiedThen?<p>Verified at the earlier source cut; cannot be verified now. Earlier values and source details are not shown.</p>:null}
  {claim.freshness==="STALE"?<p>{claim.recheckRequired?"This claim needs rechecking.":"No changed input was identified for this claim. The full calculation is still blocked until rechecked."}</p>:null}
  {usable&&claim.output?<div className="ct-evidence__values"><button type="button" onClick={()=>onInspect(claim.claimId)} aria-label={`Inspect evidence for ${claim.claimId}`}>{claim.output.value??"Tabular result"}</button><span><span className="ct-facts"><span>{claim.output.semantics?.currencyCode??claim.output.semantics?.unit}</span><span>derived value</span></span></span></div>:null}
  {claim.inputs.length?<details><summary>Inputs, transformations, and checker receipt</summary>
   <ul>{claim.inputs.map(input=><li key={input.handleId}><span className="ct-facts"><span>{"metricKey" in input.source?input.source.metricKey:input.source.output}</span><span>{input.source.kind}</span><span>as known at {input.knowledgeAt}</span></span>{input.witnesses.length?<ul>{input.witnesses.map(w=><li key={w.id}><span className="ct-facts"><span>{w.anchor.sheet&&w.anchor.cell?`${w.anchor.sheet}!${w.anchor.cell}`:w.anchor.page?`Page ${w.anchor.page}`:`Record ${w.recordId}`}</span><span>revision {w.version}</span><span>{w.field} = {w.rawValue}</span><span>{w.semantics.entityType} {w.semantics.entityId}</span><span>{w.semantics.periodStart} to {w.semantics.periodEnd}</span><span>{w.semantics.currencyCode??w.semantics.unit}</span></span></li>)}</ul>:<p>No pinned witness is available for this input.</p>}
   </li>)}</ul>
   <p>{claim.transformations.map(node=>`${node.id}: ${node.op}`).join(" → ")}</p>
   {claim.checkerReceipt?<><p>Checker receipt: {claim.checkerReceipt.derivationId}</p><ul>{claim.checkerReceipt.checks.map(check=><li key={check.id}><span className="ct-facts"><span>{evidenceLabel(check.status)}</span><span>{check.predicate}</span></span></li>)}</ul></>:<p>No checker receipt is available.</p>}
  </details>:null}
 </section>
}
/** Finite financial grammar, never a host-language expression or execution tool. */
function compileCalculations(text:string):{program:Program;metrics:string[]}{
 const equations=text.split(";").map(s=>s.trim()).filter(Boolean)
 if(!equations.length||equations.length>8)throw Error("Use one to eight calculations separated by semicolons.")
 const parsed=equations.map(s=>{const m=s.match(/^([a-zA-Z][a-zA-Z0-9_]{0,31})\s*=\s*([a-zA-Z][a-zA-Z0-9_]{0,31})\s*([+\-*/])\s*([a-zA-Z][a-zA-Z0-9_]{0,31})$/);if(!m)throw Error("Supported calculation: name = metric +, −, ×, or / metric. Supply an exact period and currency below.");return m})
 const outputs=parsed.map(m=>m[1]);if(new Set(outputs).size!==outputs.length)throw Error("Each calculation needs a unique name.")
 const metrics=[...new Set(parsed.flatMap(m=>[m[2],m[4]]))]
 const nodes:Array<Record<string,unknown>>=metrics.flatMap((metric,i)=>[{id:"rows"+i,op:"source",inputId:"metric"+i},{id:"value"+i,op:"unique",input:"rows"+i}])
 parsed.forEach(m=>nodes.push({id:m[1],op:({"+":"add","-":"subtract","*":"multiply","/":"ratio"} as Record<string,string>)[m[3]],left:"value"+metrics.indexOf(m[2]),right:"value"+metrics.indexOf(m[4]),decimalPlaces:18}))
 if(outputs.some(id=>nodes.slice(0,metrics.length*2).some(n=>n.id===id)))throw Error("Calculation name conflicts with a reserved source name.")
 return {program:{schema:"finnor.derivation-ir.v1",nodes,outputs},metrics}
}

export function EvidenceWorkbench({root,workId}:{root:Root;workId:string|null}){
 const {session}=useJarvisAuth(),router=useRouter(),pathname=usePathname(),search=useSearchParams()
 const identity=(session?.user.id??"signed-out")+":"+root.entityType+":"+root.entityId+":"+(workId??"")
 const queryParameter=search.get("evidenceQuery")
 const [question,setQuestion]=useState("Calculate equity and leverage for this company.")
 const [calculations,setCalculations]=useState("equity = EV - debt; leverage = debt / EBITDA")
 const [periodStart,setStart]=useState(""),[periodEnd,setEnd]=useState(""),[currency,setCurrency]=useState("USD")
 const [frequency,setFrequency]=useState("annual"),[mode,setMode]=useState("protected")
 const [busy,setBusy]=useState(false),[message,setMessage]=useState("Choose the exact reporting period.")
 const [queryId,setQueryId]=useState<string|null>(null),[read,setRead]=useState<{identity:string;data:Read}|null>(null),[proof,setProof]=useState<{identity:string;queryId:string;claimId:string;data:Proof}|null>(null)
 const [ackMs,setAckMs]=useState<number|null>(null),generation=useRef(0),identityRef=useRef(identity),container=useRef<HTMLDivElement>(null)
 identityRef.current=identity
 const clear=useCallback(()=>{setRead(null);setProof(null)},[])
 const pin=(id:string)=>{const params=new URLSearchParams(search.toString());params.set("evidenceQuery",id);router.replace(`${pathname}?${params}`,{scroll:false});setQueryId(id)}
 const acknowledge=(text:string)=>{const started=performance.now();clear();setMessage(text);setBusy(true);requestAnimationFrame(()=>setAckMs(performance.now()-started))}
 useEffect(()=>{generation.current++;clear();setQueryId(null);setBusy(false);setMessage("Choose the exact reporting period.");const id=queryParameter;if(id&&/^[0-9a-f-]{36}$/i.test(id))setQueryId(id)},[identity,queryParameter,clear])
 const refresh=useCallback(async(id:string,epoch:number)=>{try{const result=await jarvisPost<Read>("company-brain/evidence-read",{queryId:id});if(epoch!==generation.current||identityRef.current!==identity||document.visibilityState!=="visible")return;setRead({identity,data:result});setMessage(result.status==="TESTED"?"Review the evidence states for each material claim.":result.reason??result.derivation?.failure?.predicate??result.status);setBusy(["QUEUED","RUNNING"].includes(result.status));if(result.status!=="TESTED")setProof(null)}catch(error){if(epoch!==generation.current)return;clear();setBusy(false);setMessage(error instanceof JarvisApiError&&[401,403,404].includes(error.status)?"Evidence is unavailable in your current access scope.":"Evidence could not be revalidated. Values cleared.")}},[identity,clear])
 useEffect(()=>{if(!queryId||!session)return;let timer:ReturnType<typeof setTimeout>;let active=true;const tick=async()=>{if(!active)return;await refresh(queryId,generation.current);if(active)timer=setTimeout(tick,2000)};void tick();const hide=()=>{generation.current++;clear()};const visible=()=>{hide();if(document.visibilityState==="visible")void refresh(queryId,generation.current)};window.addEventListener("pagehide",hide);document.addEventListener("visibilitychange",visible);return()=>{active=false;hide();clearTimeout(timer);window.removeEventListener("pagehide",hide);document.removeEventListener("visibilitychange",visible)}},[queryId,session,refresh,clear])
 const matchingRead=read?.identity===identity&&read.data.queryId===queryId?read.data:null
 const current=matchingRead?.root?.entityType===root.entityType&&matchingRead.root.entityId===root.entityId&&(!workId||matchingRead.workId===workId)?matchingRead:null
 const shownProof=proof?.identity===identity&&proof.queryId===queryId&&proof.data.derivationId===current?.derivation?.id&&current?.claims?.some(c=>c.claimId===proof.claimId&&c.output)?proof.data:null
 async function ask(event:React.FormEvent){event.preventDefault();const boundWorkId=workId??current?.workId;const epoch=++generation.current;acknowledge("Question accepted locally. Reading permitted sources…");try{if(!periodStart||!periodEnd||periodStart>periodEnd)throw Error("Select an ordered reporting period.");const {program,metrics}=compileCalculations(calculations);const validAt=new Date(Date.UTC(Number(periodEnd.slice(0,4)),Number(periodEnd.slice(5,7))-1,Number(periodEnd.slice(8,10))+1)).toISOString();const inputs=metrics.map((metricKey,i)=>({inputId:"metric"+i,source:{kind:"metric",subject:root,metricKey,periodStart:periodStart+"T00:00:00.000Z",periodEnd:periodEnd+"T00:00:00.000Z",unit:"currency",currencyCode:currency,frequency,calendar:"OWNER_RECORDED",consolidation:"OWNER_SUBJECT_ONLY",instrument:"UNSPECIFIED",scale:"1",sign:"AS_RECORDED"}}));const handles=await jarvisPost<{handles:Array<{id:string;inputId:string}>}>("company-brain/evidence-handles",{root,validAt,inputs});if(epoch!==generation.current)return;const accepted=await jarvisPost<{queryId:string;workId:string}>("company-brain/evidence-submit",{schema:"finnor.evidence-request.v1",question,root,...(boundWorkId?{workId:boundWorkId}:{}),validAt,idempotencyKey:crypto.randomUUID(),mode,inputs:handles.handles.map(h=>({inputId:h.inputId,handleId:h.id})),program,acceptance:{selectedUniverse:"COMPLETE",absoluteTolerance:"0",materialOutputs:program.outputs}});if(epoch!==generation.current)return;pin(accepted.queryId);setMessage("Durable Work accepted. Calculation pending…")}catch(error){if(epoch!==generation.current)return;clear();setBusy(false);const details=error instanceof JarvisApiError?error.details as {predicate?:string}:null;setMessage(details?.predicate==="PROTECTED_FUNDING_ADMISSION_AND_RUNTIME_BINDINGS_UNAVAILABLE"?"This calculation requires protected funding and runtime admission that are currently unavailable.":userMessage(error, "Calculation unavailable."))}}
 async function replay(){if(!queryId)return;const epoch=++generation.current;acknowledge("Rechecking current sources…");try{const accepted=await jarvisPost<{queryId:string}>("company-brain/evidence-replay",{queryId,idempotencyKey:crypto.randomUUID()});if(epoch===generation.current)pin(accepted.queryId)}catch{if(epoch===generation.current){clear();setBusy(false);setMessage("Current source replay unavailable.")}}}
 async function inspect(output:string){if(!queryId)return;setProof(null);const epoch=generation.current;try{const evidence=await jarvisPost<Proof>("company-brain/evidence-witness",{queryId,output});if(epoch===generation.current&&identityRef.current===identity){setProof({identity,queryId,claimId:output,data:evidence});requestAnimationFrame(()=>container.current?.querySelector<HTMLElement>("[data-evidence-proof]")?.focus())}}catch{if(epoch!==generation.current)return;clear();setMessage("The calculation is no longer current. Recheck its sources.")}}
 return <div ref={container} className="ct-evidence" data-ack-ms={ackMs===null?undefined:ackMs.toFixed(2)}>
  <IdentificationPlanPanel root={root} workId={workId}/>
  <form onSubmit={ask}><label>Financial question<textarea value={question} onChange={e=>setQuestion(e.target.value)} required maxLength={4000}/></label><label>Calculations<input value={calculations} onChange={e=>setCalculations(e.target.value)} required maxLength={1000}/></label><p>Use recorded metric names. Every calculation keeps its exact company, reporting period, currency, and source scope.</p><div className="ct-evidence__fields"><label>Period start<input type="date" value={periodStart} onChange={e=>setStart(e.target.value)} required/></label><label>Period end<input type="date" value={periodEnd} onChange={e=>setEnd(e.target.value)} required/></label><label>Currency<input value={currency} onChange={e=>setCurrency(e.target.value.toUpperCase())} pattern="[A-Z]{3}" maxLength={3} required/></label><label>Frequency<select value={frequency} onChange={e=>setFrequency(e.target.value)}><option value="annual">Annual</option><option value="quarterly">Quarterly</option><option value="monthly">Monthly</option></select></label><label>Execution scope<select value={mode} onChange={e=>setMode(e.target.value)}><option value="protected">Protected execution</option><option value="ordinary_disposable">Disposable local evaluation</option></select></label></div><button type="submit" disabled={busy||!session}>Ask and calculate</button></form>
  <p role="status" aria-live="polite">{message.replaceAll("_"," ").toLowerCase()}</p>
  {queryId?<div className="ct-evidence__actions"><button type="button" disabled={busy||!current} onClick={replay}>Recheck current sources</button><button type="button" disabled={!busy||!current} onClick={async()=>{generation.current++;clear();try{const cancelled=await jarvisPost<{status:string}>("company-brain/evidence-cancel",{queryId});setMessage("Calculation "+cancelled.status.toLowerCase()+". Values cleared.")}catch{setMessage("Cancellation could not be confirmed. Values cleared.")}finally{setBusy(false)}}}>Cancel calculation</button></div>:null}
  {current?.claims?.map(claim=><EvidenceClaimSummary key={claim.claimId} claim={claim} onInspect={name=>void inspect(name)}/>)}
  {matchingRead&&!current?<p>This calculation cannot be verified in the selected company and Work.</p>:null}
  {current&&!current.claims?.length?<p>No material claim states are available. No calculation can be verified.</p>:null}
  {current?.derivation?<p>Valid at {current.derivation.validAt}. Known at {current.derivation.knowledgeAt}. A sufficient result covers the selected calculation only, not enterprise-wide completeness or committee approval.</p>:null}
  {shownProof?<section data-evidence-proof tabIndex={-1} aria-label="Exact evidence witness"><h4>Source witnesses</h4>{shownProof.witnesses.map(w=><article key={w.id}><strong>{w.anchor.sheet&&w.anchor.cell?`${w.anchor.sheet}!${w.anchor.cell}`:w.anchor.page?`Page ${w.anchor.page}`:`Record ${w.recordId}`}</strong><p><span className="ct-facts"><span>{w.field} = {w.rawValue}</span><span>version {w.version}</span></span></p>{w.anchor.quote?<blockquote>{w.anchor.quote}</blockquote>:null}<small>Digest {w.contentDigest}</small><p>{w.modulePath.join(" → ")}</p><p>{w.uncertainty.join(", ").replaceAll("_"," ").toLowerCase()}</p></article>)}<h4>Transformations and independent checks</h4><p>{shownProof.program.nodes.map(n=>`${n.id}: ${n.op}`).join(" → ")}</p><ul>{shownProof.checks.map(c=><li key={c.id}><span className="ct-facts"><span>{c.status}</span><span>{c.method}</span><span>{c.predicate}{c.expected!==null?` expected ${c.expected}, observed ${c.actual}`:""}</span></span></li>)}</ul><button type="button" onClick={()=>setProof(null)}>Close evidence witness</button></section>:null}
 </div>
}

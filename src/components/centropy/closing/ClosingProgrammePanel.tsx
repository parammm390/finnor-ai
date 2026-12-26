"use client"

import { lazy, Suspense, useEffect, useState } from "react"
import { RefreshCw } from "lucide-react"
import { centropyPost } from "@/components/centropy/lib/api"
import { onBusinessInvalidation } from "@/components/centropy/lib/business-invalidation"
import type { ClosingMoney, ClosingProjection } from "../../../../finnor-os/packages/shared-types/src/closing"
import { userMessage } from "../lib/user-message"

const HumanControlDesk = lazy(() => import("../controls/HumanControlDesk").then(module => ({ default: module.HumanControlDesk })))
const words = (value: string) => value.replace(/([a-z])([A-Z])/g, "$1 $2").replaceAll("_", " ").toLowerCase()
const money = (value: ClosingMoney) => `${value.amount} ${value.currency} exact ${value.unit} ${value.timeBasis.toLowerCase()} ${value.asOf}`
const currentAt = (q: ClosingProjection, now: number): ClosingProjection => ({
  ...q,
  checkCurrent: q.checkCurrent && Date.parse(q.check?.validUntil ?? "") > now,
  certificate: q.certificate ? { ...q.certificate,
    currentlyValid: q.certificate.currentlyValid && Date.parse(q.certificate.body.validityAndSupersession.validUntil) > now,
  } : q.certificate,
})
const conjunctionLabels: Record<string, string> = {
  executedDocuments: "Approved documents executed by exact role-bound signers",
  conditionsSatisfiedOrValidlyWaived: "Conditions satisfied or exactly waived",
  receivingSettlement: "Receiving settlement established",
  rightsTransfer: "Rights transferred",
  legalEffectiveness: "Legal effectiveness and filings established",
  noUnreconciledMaterialExposure: "No unreconciled material exposure",
  continuingDutiesHandedOff: "Continuing duties canonically owned",
}

export function ClosingProgrammePanel({ workId, transactionId, onChanged }: { workId?: string; transactionId?: string; onChanged?: () => void }) {
  const [programmes, setProgrammes] = useState<ClosingProjection[] | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [loading, setLoading] = useState(true)
  const [revision, setRevision] = useState(0)
  const [controls, setControls] = useState(false)
  const [selected, setSelected] = useState("")
  const refresh = () => setRevision(value => value + 1)

  useEffect(() => onBusinessInvalidation(event => {
    if (event.tags.some(tag => ["closing", "work", "company-brain", "authority", "objective"].includes(tag))) {
      setProgrammes(null); setRevision(value => value + 1)
    }
  }), [])
  useEffect(() => {
    let active = true
    setProgrammes(null); setError(null); setLoading(true)
    void centropyPost<{ programmes: ClosingProjection[] }>("closing/projection", {
      ...(workId ? { workId } : {}), ...(transactionId ? { transactionId } : {}),
    }).then(result => {
      if (!Array.isArray(result.programmes) || result.programmes.some(q => q.schema !== "finnor.v3.closing-projection.v1"
        || workId && q.workId !== workId || transactionId && q.transactionId !== transactionId)) {
        throw new Error("Closing projection did not match the exact selected Work or Deal")
      }
      if (active) setProgrammes(result.programmes.map(q => currentAt(q, Date.now())))
    }).catch(cause => { if (active) setError(userMessage(cause, "Closing projection unavailable")) })
      .finally(() => { if (active) setLoading(false) })
    return () => { active = false }
  }, [workId, transactionId, revision])
  useEffect(() => {
    const deadlines = (programmes ?? []).flatMap(q => [
      ...(q.checkCurrent && q.check ? [Date.parse(q.check.validUntil)] : []),
      ...(q.certificate?.currentlyValid ? [Date.parse(q.certificate.body.validityAndSupersession.validUntil)] : []),
    ]).filter(Number.isFinite)
    if (!deadlines.length) return
    const deadline = Math.min(...deadlines)
    let timer: ReturnType<typeof setTimeout> | undefined
    const recheck = () => {
      const remaining = deadline - Date.now()
      if (remaining > 0) { timer = setTimeout(recheck, Math.min(remaining, 2147483647)); return }
      setProgrammes(current => current?.map(q => currentAt(q, Date.now())) ?? null)
      setRevision(value => value + 1)
    }
    recheck()
    return () => clearTimeout(timer)
  }, [programmes])

  const q = programmes?.find(item => item.programmeId === selected) ?? programmes?.[0]
  return <section className="ct-world-work ct-closing" aria-label="Verified transaction closing">
    <div className="ct-world-work__top"><div><h4>Verified transaction closing</h4><p>Signature, acknowledgement and a completed checklist are not a verified close.</p></div><button type="button" aria-label="Refresh closing proof" disabled={loading} onClick={refresh}><RefreshCw size={15} /></button></div>
    {loading ? <p role="status">Reading canonical closing currentness…</p> : null}
    {error ? <p className="ct-world__error" role="alert">{error} <button type="button" onClick={refresh}>Retry</button></p> : null}
    {programmes?.length === 0 ? <p>No legally accepted ClosingSpec is registered for this exact record. Verified close is not established.</p> : null}
    {programmes && programmes.length > 1 ? <label>Closing history<select value={q?.programmeId} onChange={event => setSelected(event.target.value)}>{programmes.map(item => <option key={item.programmeId} value={item.programmeId}>{item.status} {item.specDigest.slice(0, 12)}</option>)}</select></label> : null}
    {q ? <>
      <div className="ct-world-work__metrics"><div><span>Current disposition</span><strong data-closing-status={q.status}>{q.status}</strong></div><div><span>Evidence environment</span><strong>{q.environment}</strong></div><div><span>Independent check</span><strong>{q.checkCurrent ? "Current" : "Pending or stale"}</strong></div></div>
      <p><span className="ct-facts"><span>Approved terms</span><span>{q.approvedTermsRevision}</span></span></p><p className="ct-world-work__caveat"><span className="ct-facts"><span>{q.environment !== "LIVE" ? "Excluded from live counts. " : ""}Protected admission</span><span>{q.qualification.protectedAdmission}. Economic gain is not established. Costs are unmetered, not zero. Financing principal is not profit.</span></span></p>
      {q.reason ? <p role="status">{words(q.reason)}</p> : null}
      <h4>Independent close conjunction</h4>
      <ul>{Object.entries(conjunctionLabels).map(([key, title]) => <li key={key}><strong>{q.checkCurrent ? q.check?.closeConjunction[key as keyof NonNullable<ClosingProjection["check"]>["closeConjunction"]] ? "Established" : "Not established" : "Not currently established"}</strong> {title}</li>)}</ul>
      {q.pendingPredicates.length ? <details open><summary>Pending or rejected predicates</summary><ul>{q.pendingPredicates.map((reason, index) => <li key={`${reason}:${index}`}>{words(reason)}</li>)}</ul></details> : null}
      <h4>Retained financial and external exposure</h4>
      {q.unresolvedEffects.length ? <ul>{q.unresolvedEffects.map(effect => <li key={effect.operationId}><strong>{effect.status}</strong> {effect.nodeKey}{effect.money ? <p>{money(effect.money)}</p> : null}<p><span className="ct-facts"><span>Original operation</span><span>{effect.operationId}. Reservation retained. Repeat effect is not permitted.</span></span></p></li>)}</ul> : <p>{q.checkCurrent ? "No unreconciled material effect in the current independent check." : "No unresolved effect returned. This does not establish current close sufficiency."}</p>}
      <h4>Continuing duties and liabilities</h4>
      {q.continuingDuties.length ? <ul>{q.continuingDuties.map(duty => <li key={duty.taskId}><strong>{duty.key}</strong> {words(duty.taskStatus)}<p><span className="ct-facts"><span>Owner</span><span>{duty.ownerPrincipalId}. Due</span><span>{duty.dueAt}. Canonical task</span><span>{duty.taskId}.</span></span></p>{duty.liability ? <p><span className="ct-facts"><span>Retained liability</span><span>{money(duty.liability)}</span></span></p> : null}</li>)}</ul> : <p>No canonical duty handoff returned.</p>}
      <details><summary>Exact original terms, money and graph</summary><p><span className="ct-facts"><span>Spec digest</span><span>{q.specDigest}</span></span></p><p><span className="ct-facts"><span>Original Work</span><span>{q.workId}. Input</span><span>{q.workInputId}. Selected Plan</span><span>{q.planRevisionId ?? "Pending"}.</span></span></p>{q.spec.documents.map(document => <p key={document.key}><span className="ct-facts"><span>Approved document</span><span>{document.key}</span><span>version {document.documentVersionId}</span><span>digest {document.documentDigest}</span></span></p>)}{q.spec.funding.map(funding => <p key={funding.key}><span className="ct-facts"><span>Funding</span><span>{funding.key}</span><span>{funding.sourceClass}</span><span>{money(funding.money)}</span></span></p>)}{q.spec.fundsFlows.map(flow => <p key={flow.key}><span className="ct-facts"><span>Funds flow</span><span>{flow.key}</span><span>{money(flow.money)}</span><span>receiving entity {flow.receivingEntityId}</span></span></p>)}<ul>{q.graph.nodes.map(node => <li key={node.key}><span className="ct-facts"><span>{node.key}</span><span>{node.kind}</span><span>depends on {node.dependsOn.join(", ") || "no predecessor"}{node.irreversible ? " irreversible boundary" : ""}</span></span></li>)}</ul></details>
      {q.certificate ? <details><summary>{q.certificate.currentlyValid ? "Current verified close certificate" : "Historical certificate, not presently sufficient"}</summary><p><span className="ct-facts"><span>Certificate</span><span>{q.certificate.id}. Historical bytes are immutable.</span></span></p><p><span className="ct-facts"><span>Independent check</span><span>{q.certificate.body.receiptAndCurrentness.checkId}</span></span></p><p><span className="ct-facts"><span>Checker digest</span><span>{q.certificate.body.receiptAndCurrentness.checkerDigest}</span></span></p><p><span className="ct-facts"><span>Valid until</span><span>{q.certificate.body.validityAndSupersession.validUntil}</span></span></p></details> : <p>No VerifiedClosedTransaction certificate has been issued.</p>}
      {q.nativeBudget ? <p><span className="ct-facts"><span>Original finite grant</span><span>{q.nativeBudget.stepCount}/{q.nativeBudget.maxSteps} steps, {q.nativeBudget.actionCount}/{q.nativeBudget.maxActions} actions, {q.nativeBudget.queryCount}/{q.nativeBudget.maxQueries} queries. Deadline</span><span>{q.nativeBudget.deadlineAt}.</span></span></p> : null}
    </> : null}
    <details className="ct-record-controls" onToggle={event => setControls(event.currentTarget.open)}><summary>Review accepted closing intake, signed evidence or retained controls</summary><p>Stopping does not erase an accepted draw, wire or liability. Continuing never resets the original grant. Only an independently signed observation can satisfy a professional predicate.</p>{controls ? <Suspense fallback={<p>Opening authenticated closing controls…</p>}><HumanControlDesk key={q?.programmeId ?? transactionId ?? workId} groups={["closing-programmes"]} context={{ programmeId: q?.programmeId }} fixedFields={["programmeId"]} writable={!loading && !error} onRecorded={() => { refresh(); onChanged?.() }} /></Suspense> : null}</details>
  </section>
}

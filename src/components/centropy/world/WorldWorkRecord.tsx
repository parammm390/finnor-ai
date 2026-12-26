"use client"

import { lazy, Suspense, useEffect, useState, type ReactNode } from "react"
import { ArrowRight, RefreshCw, ShieldCheck } from "lucide-react"
import { onBusinessInvalidation } from "../lib/business-invalidation"
import { centropyGet } from "@/components/centropy/lib/api"
import type { WorkAggregateView } from "@/components/centropy/product/contracts"
import { SettlementCommitments } from "../canvas/SettlementCommitments"
import { PendingEffects } from "../thread/PendingEffects"
import { HumanControlDesk } from "../controls/HumanControlDesk"
import { ClosingProgrammePanel } from "../closing/ClosingProgrammePanel"
import { EconomicActionTheoryPanel } from "../canvas/EconomicActionTheoryPanel"
import { StrategicResponsePanel } from "../canvas/StrategicResponsePanel"
import { InteractionProtocolPanel } from "../canvas/InteractionProtocolPanel"
import { LiveInstitutionalControl } from "../controls/LiveInstitutionalControl"
import type { PeWorldRootRef } from "../pe/contracts"
import { canonicalRootFocus } from "./world-context"
import { ConfidentialComputationPanel } from "./ConfidentialComputationPanel"
import { ViabilityPanel } from "./ViabilityPanel"
import { ExecutionProofPanel } from "../../../../finnor-os/packages/private-equity/src/project-z/z4-execution-proof/ExecutionProofPanel"
import { usePrivateRequestScope } from "../lib/use-private-request-scope"
import { SharedWorkPanel } from "../../../../finnor-os/packages/private-equity/src/project-z/z1-shared-work/work-panel"
import { InstitutionCompositionPanel } from "./InstitutionCompositionPanel"
import { RealWorldServicePanel } from "./RealWorldServicePanel"
import { GrowthOperatingProgramPanel } from "./GrowthOperatingProgramPanel"
import { userMessage } from "../lib/user-message"

const CausalReplayPanel = lazy(() => import("../canvas/CausalReplayPanel").then(module => ({ default: module.CausalReplayPanel })))

const label = (value: string) => value.replaceAll("_", " ").replace(/([a-z0-9])([A-Z])/g, "$1 $2").toLowerCase()
const record = (value: unknown): Record<string, unknown> | null => value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : null
const displayValue = (value: string | boolean | number) => typeof value !== "string" ? String(value)
  : /^\d{4}-\d{2}-\d{2}T/.test(value) && Number.isFinite(Date.parse(value)) ? new Date(value).toLocaleString()
    : /^[a-z][a-z0-9]*(?:_[a-z0-9]+)+$/.test(value) ? label(value) : value
function summary(value: unknown): string | null {
  if (typeof value === "string") return value.trim() || null
  const data = record(value)
  if (!data) return null
  for (const key of ["summary", "message", "reason", "outcome", "result"]) {
    if (typeof data[key] === "string" && data[key].trim()) return data[key].trim().slice(0, 300)
  }
  const fields = Object.entries(data).filter(([key, entry]) => !/id$|hash$|ref/i.test(key) && (typeof entry === "string" || typeof entry === "boolean" || typeof entry === "number"))
  return fields.length ? fields.slice(0, 4).map(([key, entry]) => `${label(key)}: ${displayValue(entry as string | boolean | number)}`).join(", ") : null
}

function WorkToolsDisclosure({ children }: { children: ReactNode }) {
  const [open, setOpen] = useState(false)
  return <details className="ct-record-controls" onToggle={event => setOpen(event.currentTarget.open)}>
    <summary>Other Work tools</summary>
    {open ? children : null}
  </details>
}

export function WorldWorkRecord({ workId, root, onChanged }: { workId: string; root?: PeWorldRootRef | null; onChanged: () => void }) {
  const scope = usePrivateRequestScope(JSON.stringify([workId, root?.entityType, root?.entityId]))
  const [stored, setStored] = useState<{ scope: string; value: WorkAggregateView } | null>(null)
  const aggregate = scope.allowed && stored?.scope === scope.key ? stored.value : null
  const [error, setError] = useState<string | null>(null)
  const [loading, setLoading] = useState(true)
  const [revision, setRevision] = useState(0)
  const [replay, setReplay] = useState(false)

  const { invalidate, allowed, key, isCurrent } = scope
  useEffect(() => {
    if (!allowed) return
    return onBusinessInvalidation(({ path, tags, source }) => {
      if (source === "resync" || tags.some(tag => ["authority", "m365", "connections"].includes(tag))) return invalidate()
      const id = path?.match(/^\/?works\/([0-9a-f-]{36})(?:\/|$)/i)?.[1]
      if (id ? id.toLowerCase() === workId.toLowerCase() : tags.some(tag => ["work", "receipt", "corrections"].includes(tag)))
        invalidate()
    })
  }, [workId, invalidate, allowed])

  useEffect(() => {
    let active = true
    setStored(null); setError(null); setLoading(allowed); setReplay(false)
    if (!allowed) return
    void centropyGet<{ work: WorkAggregateView }>(`works/${workId}`).then((result) => {
      if (!result.work || result.work.work?.id !== workId || !Array.isArray(result.work.actions) || !Array.isArray(result.work.businessEffects) || !Array.isArray(result.work.receipts)) {
        throw new Error("The Work record did not match the selected WORLD object")
      }
      if (active && isCurrent(key)) setStored({ scope: key, value: result.work })
    }).catch((cause) => { if (active && isCurrent(key)) setError(userMessage(cause, "Work record unavailable")) })
      .finally(() => { if (active && isCurrent(key)) setLoading(false) })
    return () => { active = false }
  }, [workId, revision, key, allowed, isCurrent])

  if (replay && aggregate) return <Suspense fallback={<p role="status">Reading the durable causal projection…</p>}><CausalReplayPanel key={scope.key} workId={workId} onClose={() => setReplay(false)} returnLabel="Work record" /></Suspense>
  const finalized = aggregate?.receipts.filter((item) => Boolean(item.finalizedAt)) ?? []
  const verified = aggregate?.businessEffects.filter((item) => item.status === "verified") ?? []
  const serviceWork = record(aggregate?.inputs?.[0]?.contextSnapshot)?.compiler === "POSTZ.W3"
  const otherWorkTools = <>
    <GrowthOperatingProgramPanel key={`growth:${scope.key}`} workId={workId} ownerWork />
    {root ? <EconomicActionTheoryPanel key={`${workId}:${root.entityType}:${root.entityId}`} root={root} workId={workId} /> : null}
    {root ? <StrategicResponsePanel key={`response:${workId}:${root.entityType}:${root.entityId}`} root={root} workId={workId} /> : null}
    {root ? <ConfidentialComputationPanel key={workId} root={root} workId={workId} /> : null}
    {root ? <ExecutionProofPanel key={`proof:${workId}:${root.entityType}:${root.entityId}`} root={root} workId={workId} onChanged={onChanged} /> : null}
    {root ? <InstitutionCompositionPanel key={`composition:${scope.key}`} root={root} workId={workId} /> : null}
    {root ? <InteractionProtocolPanel key={`interaction:${workId}:${root.entityType}:${root.entityId}`} root={root} workId={workId} /> : null}
    {root ? <ViabilityPanel key={`viability:${workId}:${root.entityType}:${root.entityId}`} root={root} workId={workId} /> : null}
  </>
  return <div className="ct-world__detail-content ct-world-work">
    <div className="ct-world-work__top"><p>Durable Work execution, observed effects, and receipts for this exact World record.</p><button type="button" aria-label="Refresh Work record" onClick={() => setRevision((value) => value + 1)} disabled={loading}><RefreshCw size={15} /></button></div>
    {loading ? <p role="status">Reading the exact Work record…</p> : null}
    {error ? <p className="ct-world__error" role="alert">{error} <button type="button" onClick={() => setRevision((value) => value + 1)}>Retry</button></p> : null}
    {aggregate ? <>
      {root ? <LiveInstitutionalControl root={root} focus={canonicalRootFocus(root)} workId={workId} label="This Work's canonical investment context" onChanged={onChanged} /> : null}
      <div className="ct-world-work__metrics"><div><span>Work</span><strong>{label(aggregate.work.status)}</strong></div><div><span>Verified effects</span><strong>{verified.length} / {aggregate.businessEffects.length}</strong></div><div><span>Finalized receipts</span><strong>{finalized.length} / {aggregate.receipts.length}</strong></div></div>
      <p className="ct-world-work__objective">{aggregate.work.initialInstruction}</p>
      <SettlementCommitments commitments={aggregate.standingSettlement ?? []} workId={workId} isCurrent={() => scope.isCurrent(scope.key)}
        onWorkUnavailable={() => { if (scope.isCurrent(scope.key)) { setStored(null); setError("Work is no longer available.") } }} />
      {root?.entityType === "pe_deal" ? <SharedWorkPanel key={`z1:${scope.key}`} root={{entityType:"pe_deal",entityId:root.entityId}} workId={workId} /> : null}
      <ClosingProgrammePanel key={workId} workId={workId} onChanged={onChanged} />
      <RealWorldServicePanel key={`service:${scope.key}`} workId={workId} />
      {serviceWork
        ? <WorkToolsDisclosure key={scope.key}>{otherWorkTools}</WorkToolsDisclosure>
        : otherWorkTools}
      {summary(aggregate.work.finalOutcome) ? <p className="ct-world-work__outcome"><ShieldCheck size={16} /> {summary(aggregate.work.finalOutcome)}</p> : null}
      {aggregate.read?.complete === false ? <p className="ct-world-work__caveat">This bounded Work read is incomplete. The counts below cover only returned rows.</p> : null}
      <div className="ct-world-work__section"><h4>Recorded actions and verification</h4>{aggregate.actions.map((action) => {
        const effects = aggregate.businessEffects.filter((item) => item.domainActionId === action.id)
        const receipts = aggregate.receipts.filter((item) => item.domainActionId === action.id)
        return <article key={action.id}><div className="ct-world-work__action-head"><strong>{label(action.actionType)}</strong><span>{label(action.status)}</span></div><p>{action.summary?.trim() || summary(action.groundedPayload) || "No display summary in the grounded action."}</p>{effects.map((effect) => <div key={effect.id} className="ct-world-work__proof" data-state={effect.status}><span><span className="ct-facts"><span>Observed business effect</span><span>{label(effect.status)}</span></span></span><p>{summary(effect.observedResult) ?? "No display summary recorded."}</p><small><span className="ct-facts"><span>Exact effect hash</span><span>{effect.semanticHash}</span></span></small>{summary(effect.verification) ? <small><span className="ct-facts"><span>Verification</span><span>{summary(effect.verification)}</span></span></small> : null}</div>)}{receipts.map((receipt) => <div key={receipt.id} className="ct-world-work__proof" data-state={receipt.finalizedAt ? "finalized" : "pending"}><span><span className="ct-facts"><span>Decision receipt</span><span>{receipt.finalizedAt ? "finalized" : "awaiting finalization"}</span></span></span><p>{summary(receipt.actualResult) ?? "No actual result recorded."}</p>{receipt.finalizedAt ? <time dateTime={receipt.finalizedAt}>Finalized {new Date(receipt.finalizedAt).toLocaleString()}</time> : null}<small><span className="ct-facts"><span>Receipt ID</span><span>{receipt.id}</span></span></small>{summary(receipt.failure) ? <small><span className="ct-facts"><span>Failure</span><span>{summary(receipt.failure)}</span></span></small> : null}</div>)}{!effects.length && !receipts.length ? <p>No business effect or decision receipt is linked to this action.</p> : null}</article>
      })}{!aggregate.actions.length ? <p>No Work actions are recorded. This may be a read-only Work.</p> : null}</div>
      {aggregate.actions.some((item) => item.status === "pending" || item.status === "needs_human_review") ? <PendingEffects aggregate={aggregate} current={aggregate.read?.complete !== false} refreshKey={String(revision)} onChanged={() => { setRevision((value) => value + 1); onChanged() }} /> : null}
      {aggregate.businessEffects.some((item) => !item.domainActionId) || aggregate.receipts.some((item) => !item.domainActionId) ? <p className="ct-world-work__caveat">Some effects or receipts are outside the action links returned in this Work record. Inspect causal replay for declared relationships and gaps.</p> : null}
      <button type="button" className="ct-world-work__replay" onClick={() => setReplay(true)}>Open causal replay <ArrowRight size={15} /></button>
      <details className="ct-record-controls"><summary>Review Work responsibility</summary><HumanControlDesk groups={["work-controls"]} paths={{ id: workId }} writable={aggregate.read?.complete !== false} onRecorded={() => { setRevision((value) => value + 1); onChanged() }} /></details>
      <details className="ct-record-controls"><summary>Correct a recorded answer</summary><p>Your correction is linked to the exact recorded receipt. It is a human correction, not provider evidence.</p><HumanControlDesk groups={["memory-corrections"]} context={{ receiptId: finalized.at(-1)?.id }} writable={aggregate.read?.complete !== false && finalized.length > 0} onRecorded={onChanged} /></details>
      <details className="ct-record-controls"><summary>Review execution recovery controls</summary><p>Use the exact run, step, or reconciliation case reference from the recorded failure. Resolving an uncertain effect requires supporting evidence.</p><HumanControlDesk groups={["workflow-controls", "reconciliation-controls", "computer-controls"]} writable={aggregate.read?.complete !== false} onRecorded={() => { setRevision((value) => value + 1); onChanged() }} /></details>
    </> : null}
  </div>
}

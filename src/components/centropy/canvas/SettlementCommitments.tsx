"use client"

import { lazy, Suspense, useLayoutEffect, useRef, useState } from "react"
import { supplierReceiptView, type StandingSettlementView } from "../product/contracts"
import { CentropyApiError, centropyDownload, centropyGet } from "../lib/api"
import { exactCapitalAmount } from "./capital-formation-view"
import "./standing-settlement.css"

const SupplierFinanceHistory = lazy(() => import("./SupplierFinanceHistory").then(module => ({ default: module.SupplierFinanceHistory })))

const label = (value: string) => value.replaceAll("_", " ").toLowerCase()
const readableTime = (value: string) => new Date(value).toLocaleString()

function holdDecision(disposition: string) {
  switch (disposition) {
    case "held": return "Recheck authority and eligibility before any release."
    case "declined_or_cancelled": return "Do not use the prior approval. Review current terms and authority."
    case "provider_uncertain": return "Verify the destination before any retry. The original request may have arrived."
    case "divergent_readback": return "Reconcile the destination against the approved terms. Do not retry."
    case "outstanding_past_deadline": return "Escalate the overdue exposure. Recheck authority and destination."
  }
}

type ScopedView = { workId: string; isCurrent: () => boolean; onWorkUnavailable: () => void }

// Do not infer settlement from a POST, a balance, or a later list entry. Only
// the bound, historical witness on this exact signed Work can open this panel.
function CreditReceipt({ workId, commitment, isCurrent, onWorkUnavailable }: ScopedView & { commitment: StandingSettlementView }) {
  const receipt = supplierReceiptView.safeParse(commitment.verifiedReceipt)
  const alive = useRef(true)
  const [message,setMessage] = useState("")
  const [financeOpen, setFinanceOpen] = useState(false)
  const [busy,setBusy] = useState(false)
  useLayoutEffect(() => { alive.current=true; return () => { alive.current=false } }, [])
  if (!receipt.success) return null
  const r=receipt.data
  if (r.workId !== workId || r.effectId !== commitment.effectId || r.effectHash !== commitment.effectHash ||
      r.currency !== commitment.currency || r.postedCreditMinor !== commitment.exposureMinor ||
      r.originalDeadlineAt !== commitment.originalDeadlineAt || r.settledAt !== commitment.settledAt) return null
  async function download() {
    const available=() => alive.current && isCurrent()
    if (busy || !available()) return
    setBusy(true); setMessage("")
    try {
      // Older transports only check the session and byte hash. Re-read the
      // exact witness before starting I/O too, so an already withdrawn Work
      // cannot start a new download through an older client.
      const scope = {
        isCurrent:available, expectedSha256:r.sourceByteSha256,
        beforePublication: async (signal: AbortSignal) => {
          // Both owners finish their checks even when the document refuses
          // first. A Work refusal must still invalidate the mounted receipt.
          const [workRead, versionRead] = await Promise.allSettled([
            centropyGet<{ work: { id: string; standingSettlement?: StandingSettlementView[] } }>(
              `works/${workId}`, { view: "desk" }, signal).catch(error => {
              if (available() && error instanceof CentropyApiError && [401, 403, 404].includes(error.status)) onWorkUnavailable()
              throw error
            }),
            centropyGet<{ documentId: string; versionId: string; sha256: string }>(
              `documents/${r.documentId}`, { versionId: r.sourceVersionId, view: "version-access" }, signal),
          ])
          if (workRead.status === "rejected") throw workRead.reason
          if (versionRead.status === "rejected") throw versionRead.reason
          const result = workRead.value
          const version = versionRead.value
          const current = supplierReceiptView.safeParse(result.work?.standingSettlement?.find(item => item.effectId === r.effectId)?.verifiedReceipt)
          if (result.work?.id !== workId || !current.success || JSON.stringify(current.data) !== JSON.stringify(r) ||
              version.documentId !== r.documentId || version.versionId !== r.sourceVersionId || version.sha256 !== r.sourceByteSha256) {
            throw new CentropyApiError("The cited Work or version is unavailable.", 409, false)
          }
        },
      }
      const result = await centropyGet<{ work: { id: string; standingSettlement?: StandingSettlementView[] } }>(
        `works/${workId}`, { view: "desk" }, AbortSignal.timeout(22_000))
      const witness = supplierReceiptView.safeParse(result.work?.standingSettlement?.find(item => item.effectId === r.effectId)?.verifiedReceipt)
      if (!available()) return
      if (result.work?.id !== workId || !witness.success || JSON.stringify(witness.data) !== JSON.stringify(r)) {
        onWorkUnavailable()
        return
      }
      await centropyDownload(`documents/${r.documentId}`, `Supplier terms ${r.sourceVersionId}.xlsx`,
        { versionId: r.sourceVersionId }, scope)
      if (available()) setMessage("Downloaded the exact cited version.")
    } catch (error) {
      if (available() && error instanceof CentropyApiError && [401, 403, 404].includes(error.status)) onWorkUnavailable()
      if (available()) setMessage("The cited version could not be verified or downloaded. No substitute was opened.")
    } finally {
      // A refresh can retire the read while leaving this exact receipt
      // mounted. Clear only the local spinner, never publish stale bytes.
      if (alive.current) setBusy(false)
    }
  }
  const digits = new Intl.NumberFormat(undefined,{style:"currency",currency:r.currency}).resolvedOptions().maximumFractionDigits ?? 2
  return <>
  <details className="ct-standing-settlement__receipt">
    <summary>Verified supplier credit receipt</summary>
    <p>The supplier posted {exactCapitalAmount(r.postedCreditMinor,digits,r.currency)} at settlement. This historical receipt does not establish the current balance, profit, or cash received.</p>
    <div className="ct-standing-settlement__proof">
      <small>Receipt <code>{r.receiptDigest}</code></small>
      <small>Destination operation <code>{r.operationId}</code></small>
      <small>Cited workbook version <code>{r.sourceVersionId}</code></small>
      <small>Workbook SHA-256 <code>{r.sourceByteSha256}</code></small>
    </div>
    <button type="button" onClick={() => void download()} disabled={busy}>{busy ? "Verifying workbook…" : "Download cited workbook"}</button>
    <span role="status">{message}</span>
  </details>
  <details onToggle={event => setFinanceOpen(event.currentTarget.open)}>
    <summary>Finance history and corrections</summary>
    {financeOpen && <Suspense fallback={<p role="status">Opening finance history…</p>}>
      <SupplierFinanceHistory commitment={commitment} isCurrent={isCurrent} onWorkUnavailable={onWorkUnavailable} />
    </Suspense>}
  </details>
  </>
}

export function SettlementCommitments({ commitments, workId, isCurrent, onWorkUnavailable }: ScopedView & { commitments: StandingSettlementView[] }) {
  if (!commitments.length) return null
  return <section className="ct-standing-settlement" aria-label="Standing settlement">
    <h4>Standing settlement</h4>
    {commitments.map(commitment => {
      const digits = new Intl.NumberFormat(undefined, { style: "currency", currency: commitment.currency })
        .resolvedOptions().maximumFractionDigits ?? 2
      const amount = (minor: string) => exactCapitalAmount(minor, digits, commitment.currency)
      const originalDeadline = new Date(commitment.originalDeadlineAt)
      const decision = !commitment.settledAt && holdDecision(commitment.disposition)
      const disputed = "disputedMinor" in commitment && typeof commitment.disputedMinor === "string"
        && /^\d+$/.test(commitment.disputedMinor) && /[1-9]/.test(commitment.disputedMinor)
      return <article key={commitment.effectId}>
        <div className="ct-standing-settlement__heading">
          <strong>Portfolio rebate</strong>
          <span>{disputed ? "Disputed after settlement" : label(commitment.disposition)}</span>
        </div>
        <p>Original deadline <time dateTime={commitment.originalDeadlineAt} title={commitment.originalDeadlineAt}>{originalDeadline.toLocaleString()}</time></p>
        {decision && <p role="status"><strong>Hold for review.</strong> {decision} Work owner: <code>{commitment.currentOwnerId}</code></p>}
        {disputed && <p role="status">The destination contradicted the receipt. Current balance unverified.</p>}
        <p>{disputed ? <>Original exposure {amount(commitment.exposureMinor)}</> :
          <><strong>{amount(commitment.outstandingMinor)}</strong> outstanding of {amount(commitment.exposureMinor)}</>}
          {commitment.outstandingAtDeadlineMinor !== null
            ? <> {amount(commitment.outstandingAtDeadlineMinor)} outstanding at the deadline</> : null}</p>
        {commitment.verifiedReceipt != null && <CreditReceipt key={JSON.stringify([commitment.effectId, commitment.verifiedReceipt])} workId={workId} commitment={commitment} isCurrent={isCurrent} onWorkUnavailable={onWorkUnavailable} />}
        {commitment.stepFailure ? <p>{commitment.stepFailure}</p> : null}
        <details>
          <summary>Effect, attempts and independent readbacks</summary>
          <div className="ct-standing-settlement__proof">
            <small>Effect <code>{commitment.effectId}</code></small>
            <small>Authorized effect hash <code>{commitment.effectHash}</code></small>
            {commitment.materialEventId ? <small>Material event <code>{commitment.materialEventId}</code>
              {commitment.materialEventAt ? <> {readableTime(commitment.materialEventAt)}</> : null}</small> : null}
            {commitment.approvedAt ? <small>Approved {readableTime(commitment.approvedAt)}</small> : null}
            <small>Original owner <code>{commitment.originalOwnerId}</code></small>
            {commitment.currentOwnerId !== commitment.originalOwnerId
              ? <small>Current owner <code>{commitment.currentOwnerId}</code></small> : null}
            {commitment.attempts.map(attempt => <small key={attempt.invocationId ?? attempt.attemptId}><span className="ct-facts"><span>Attempt {attempt.ordinal}</span><span>{label(attempt.outcome ?? "prepared")}</span></span><code>{attempt.invocationId ?? attempt.attemptId}</code>
              <br />Operation <code>{attempt.operationId}</code>
              {attempt.requestMayHaveLeftAt ? <> dispatch marked {readableTime(attempt.requestMayHaveLeftAt)}</> : null}
            </small>)}
            {commitment.readbacks.map(readback => <small key={`${readback.operationId}:${readback.checkedAt}:${readback.classification}`}><span className="ct-facts"><span>Independent readback</span><span>{label(readback.classification)}</span></span><time dateTime={readback.checkedAt} title={readback.checkedAt}>{readableTime(readback.checkedAt)}</time>
              {typeof readback.evidence.observed?.postedCreditMinor === "string"
                ? <> {amount(readback.evidence.observed.postedCreditMinor)} observed</> : null}
              {readback.evidence.mismatches?.length
                ? <> Differences in {readback.evidence.mismatches.map(field => field.path).join(", ")}</> : null}
            </small>)}
            {commitment.settledAt ? <small>Settlement recorded {readableTime(commitment.settledAt)}</small> : null}
          </div>
        </details>
      </article>
    })}
  </section>
}

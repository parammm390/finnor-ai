"use client"

import { useLayoutEffect, useState } from "react"
import { z } from "zod"
import { CentropyApiError, centropyGet } from "../lib/api"
import { getCurrentSessionKey, getVerifiedWorkspaceIdentity } from "../lib/centropy-auth"
import { supplierReceiptView, type StandingSettlementView } from "../product/contracts"
import { exactCapitalAmount } from "./capital-formation-view"

const text = z.string().min(1)
const instant = z.string().datetime({ offset: true })
const digest = z.string().regex(/^sha256:[a-f0-9]{64}$/)
const ref = z.object({ owner: text, id: text, version: text, contentDigest: z.string().regex(/^[a-f0-9]{64}$/) })
const record = ref.refine(r => r.owner === "S7" && r.id === "economic-record:" + r.contentDigest)
const allocation = ref.extend({ owner: z.literal("S5") }).nullable()
const financeWitness = supplierReceiptView.extend({
  tenantId: z.string().uuid(), approvedAt: instant, decisionDigest: digest, readbackDigest: digest,
  operatingEntityId: text, creditPostedOn: z.string().date(), allocation,
})
const original = {
  originalWorkId: text, effectId: text, originalDeadlineAt: instant, postingRecordRef: record, mandateRef: record,
  recognizedNetProfit: z.null(), incrementalCash: z.null(), executionAuthorityGranted: z.literal(false),
}
const posting = z.object({
  ...original, schema: z.literal("finnor.supplier-credit-posting-readback.v1"), status: z.literal("MATCHED_GROSS_POSTING"),
  settlementReceiptDigest: digest, destinationReadbackDigest: digest, sourceVersionId: text, decisionDigest: digest,
  currentDestination: z.object({
    operationId: text, attemptId: text, checkedAt: instant, reservation: allocation,
    historicalVoteId: text.nullable(), packetRevision: text.nullable(),
  }),
  deliveryStatus: z.literal("OBSERVED"), recognitionStatus: z.literal("GROSS_ONLY"),
  collectionStatus: z.literal("UNVERIFIED"), fundingStatus: z.enum(["SETTLED_RETAINED", "UNVERIFIED"]),
  authorizedAt: instant, settledAt: instant, entityId: text, currency: z.literal("USD"), grossCreditMinor: text,
  postingDate: z.string().date(), journalLineId: text, journalId: text, asOf: instant,
})
const history = z.object({
  ...original, schema: z.literal("finnor.supplier-economic-history.v1"), unitId: text, receiptDigest: digest, asOf: instant,
  status: z.enum(["MATCHED_GROSS_POSTING", "RECONCILIATION_REQUIRED"]), corrections: z.array(record).max(4096),
  reason: text.nullable(), gross: posting.nullable(),
})
const response = z.object({ receiptDigest: digest, history })
type History = z.infer<typeof history>

// Preserve the part of the owner's exact instant that Date.parse drops.
function sameInstant(left: string, right: string) {
  const tail = (stamp: string) => (stamp.match(/\.(\d+)/)?.[1] ?? "").slice(3).replace(/0+$/, "")
  return Date.parse(left) === Date.parse(right) && tail(left) === tail(right)
}

// This is a read-only consumer. Keep only fields used to check or explain this
// one posting. The finance owner authenticates and scopes the posting itself.
export function bindFinanceHistory(value: unknown, witness: unknown, tenant: string): History | null {
  const parsed = response.safeParse(value)
  const retained = financeWitness.safeParse(witness)
  if (!parsed.success || !retained.success) return null
  const r = retained.data, h = parsed.data.history, g = h.gross
  const matches = (item: typeof h | typeof g) => item && item.originalWorkId === r.workId &&
    item.effectId === r.effectId && sameInstant(item.originalDeadlineAt, r.originalDeadlineAt)
  const ids = [h.mandateRef, h.postingRecordRef, ...h.corrections].map(row => row.id)
  if (tenant !== r.tenantId || parsed.data.receiptDigest !== r.receiptDigest || h.receiptDigest !== r.receiptDigest ||
      !matches(h) || new Set(ids).size !== ids.length) return null
  if (h.status === "RECONCILIATION_REQUIRED") return !g && h.reason ? h : null
  if (!g || h.reason || h.corrections.length || !matches(g) ||
      JSON.stringify(g.postingRecordRef) !== JSON.stringify(h.postingRecordRef) ||
      JSON.stringify(g.mandateRef) !== JSON.stringify(h.mandateRef) ||
      g.settlementReceiptDigest !== r.receiptDigest || g.destinationReadbackDigest !== r.readbackDigest ||
      g.sourceVersionId !== r.sourceVersionId || g.decisionDigest !== r.decisionDigest ||
      g.currency !== r.currency || g.grossCreditMinor !== r.postedCreditMinor ||
      !sameInstant(g.settledAt, r.settledAt) || !sameInstant(g.authorizedAt, r.approvedAt) ||
      g.entityId !== r.operatingEntityId || g.postingDate !== r.creditPostedOn ||
      g.currentDestination.operationId !== r.operationId || Date.parse(g.asOf) > Date.parse(h.asOf) ||
      JSON.stringify(g.currentDestination.reservation) !== JSON.stringify(r.allocation) ||
      (g.fundingStatus === "SETTLED_RETAINED") !== Boolean(r.allocation)) return null
  return h
}

export function FinanceReadback({ value }: { value: History }) {
  const g = value.gross
  const destination = g?.currentDestination
  return <>
    <h5>{g ? "Matched gross posting" : "Reconciliation required"}</h5>
    <p>Finance checked <time dateTime={value.asOf}>{value.asOf}</time></p>
    {g && destination ? <>
      <p>{exactCapitalAmount(g.grossCreditMinor, 2, g.currency)} gross on <time dateTime={g.postingDate}>{g.postingDate}</time> · {g.entityId}</p>
      <p>Independent destination check <time dateTime={destination.checkedAt}>{destination.checkedAt}</time></p>
      <p>Attempt <code>{destination.attemptId}</code></p>
      {destination.reservation ? <p>Settled reservation retained · <code>{destination.reservation.id}</code></p>
        : <p>Funding unverified.</p>}
      {destination.historicalVoteId && <p>Historical vote <code>{destination.historicalVoteId}</code>
        {destination.packetRevision && <> · packet <code>{destination.packetRevision}</code></>}</p>}
      <p>Journal <code>{g.journalId}</code> · line <code>{g.journalLineId}</code></p>
    </> : <>
      <p>{value.reason === "SUPPLIER_DESTINATION_RECONCILIATION_REQUIRED" ? "The destination evidence is disputed."
        : value.corrections.length ? "Finance recorded a correction." : "Finance could not confirm the posting."} The current gross amount is withheld. The original receipt remains historical.</p>
      {value.corrections.length > 0 && <ol aria-label="Corrections">
        {value.corrections.map(item => <li key={item.id}>Correction <code>{item.id}</code></li>)}
      </ol>}
    </>}
    <p>Invoice line <code>{value.unitId}</code> · original posting <code>{value.postingRecordRef.id}</code></p>
    <p>Profit and cash received remain unverified. This record grants no authority to act.</p>
  </>
}

export function SupplierFinanceHistory({ commitment, isCurrent, onWorkUnavailable }: {
  commitment: StandingSettlementView; isCurrent: () => boolean; onWorkUnavailable: () => void
}) {
  const [read, setRead] = useState<History | null | undefined>(undefined)
  const witness = commitment.verifiedReceipt
  useLayoutEffect(() => {
    const controller = new AbortController()
    const { signal } = controller
    const current = () => !signal.aborted && isCurrent()
    setRead(undefined)
    async function load() {
      const session = getCurrentSessionKey()
      const viewer = z.object({ tenantId: z.string().uuid() }).parse(session && getVerifiedWorkspaceIdentity(session))
      const receipt = financeWitness.parse(witness)
      if (!current() || receipt.tenantId !== viewer.tenantId) return null
      const { workId, effectId, receiptDigest } = receipt
      try {
        const result = await centropyGet(`works/${workId}`, { view: "supplier-economic-history", effectId, receiptDigest }, signal)
        return current() ? bindFinanceHistory(result, receipt, viewer.tenantId) : null
      } catch (error) {
        // The optional ledger can be absent even while the original Work
        // remains visible. A Work denial must still remove the whole record.
        if (current() && error instanceof CentropyApiError && [401, 403, 404].includes(error.status)) {
          try {
            const result = await centropyGet<{ work: { id: string; standingSettlement?: StandingSettlementView[] } }>(
              `works/${workId}`, { view: "desk" }, signal)
            const retained = financeWitness.safeParse(result.work.standingSettlement?.find(row => row.effectId === effectId)?.verifiedReceipt)
            if (current() && (result.work.id !== workId || !retained.success ||
                JSON.stringify(retained.data) !== JSON.stringify(receipt))) onWorkUnavailable()
          } catch {
            if (current()) onWorkUnavailable()
          }
        }
        return null
      }
    }
    void load().catch(() => null).then(value => { if (current()) setRead(value) })
    return () => controller.abort()
  }, [isCurrent, onWorkUnavailable, witness])
  return <section aria-label="Finance history" aria-live="polite" className="ct-standing-settlement__proof">
    {read === undefined ? <p>Checking the finance record…</p> : read ? <FinanceReadback value={read} /> :
      <p>Finance history is unavailable. No current amount can be confirmed.</p>}
  </section>
}

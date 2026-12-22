import { z } from "zod";
import { canvasChoices } from "./canvas-choices";

const id = z.uuid();
const key = z.string().min(1).max(512);
const minor = z.string().regex(/^-?(0|[1-9]\d{0,39})$/);
const date = z.iso.datetime();
const ref = z.object({ id:key, contentDigest:key, owner:key, version:key });
const grossPosting = z.object({
  status:z.literal("MATCHED_GROSS_POSTING"), originalWorkId:id, effectId:id, originalDeadlineAt:date,
  postingRecordRef:ref, settlementReceiptDigest:key, sourceVersionId:id, decisionDigest:key, settledAt:date,
  currency:z.string().regex(/^[A-Z]{3}$/), grossCreditMinor:minor, entityId:key, postingDate:z.iso.date(),
  fundingStatus:z.enum(["SETTLED_RETAINED","UNVERIFIED"]), deliveryStatus:z.literal("OBSERVED"),
  recognitionStatus:z.literal("GROSS_ONLY"), collectionStatus:z.literal("UNVERIFIED"),
  currentDestination:z.object({
    reservation:ref.nullable(), attemptId:id, operationId:id, checkedAt:date, sentAt:date, originalOwnerId:id, materialEventId:id,
    packetRevision:key.nullable(), historicalVoteId:id.nullable(),
    remainingBudget:z.object({unit:key,quantity:minor}).nullable(),
  }),
  recognizedNetProfit:z.null(), incrementalCash:z.null(), executionAuthorityGranted:z.literal(false),
});
const financial = z.object({
  schema:z.literal("finnor.supplier-economic-history.v1"),originalWorkId:id,effectId:id,originalDeadlineAt:date,
  postingRecordRef:ref, mandateRef:ref, unitId:key, asOf:date,
  status:z.enum(["MATCHED_GROSS_POSTING","RECONCILIATION_REQUIRED"]),corrections:z.array(ref).max(4096),
  gross:grossPosting.nullable(),recognizedNetProfit:z.null(),incrementalCash:z.null(),executionAuthorityGranted:z.literal(false),
});
const obligation = z.object({
  effectId:id, effectHash:key, currency:key, exposureMinor:minor, originalOwnerId:id, materialEventId:id,
  planRevisionId:id, sourceVersionId:id, decisionDigest:key,
  originalDeadlineAt:date, settledAt:date, disputedMinor:minor.optional(),
  verifiedReceipt:z.object({ workId:id, effectId:id, effectHash:key, originalDeadlineAt:date, settledAt:date,
    planRevisionId:id, materialEventId:id, classification:z.literal("present"),
    operationId:id, receiptDigest:key, decisionDigest:key, sourceVersionId:id, currency:key, postedCreditMinor:minor,
    allocation:ref.nullable() }),
  attempts:z.array(z.object({ attemptId:id, operationId:id, requestMayHaveLeftAt:date.nullable() })),
  readbacks:z.array(z.object({operationId:id,classification:key,checkedAt:date})),
});

// Strip unrelated ledger, counterparty and raw provider payloads. An old receipt
// remains evidence of the earlier observation even when current matching fails.
export function verifyFinance(raw: unknown, workId:string, item:unknown) {
  const f=financial.safeParse(raw).data, c=obligation.safeParse(item).data;
  if (!f || !c || f.originalWorkId!==workId || f.effectId!==c.effectId ||
      Date.parse(f.originalDeadlineAt)!==Date.parse(c.originalDeadlineAt)) return null;
  const r=c.verifiedReceipt;
  if (r.decisionDigest!==c.decisionDigest || r.planRevisionId!==c.planRevisionId || r.sourceVersionId!==c.sourceVersionId ||
     r.materialEventId!==c.materialEventId || r.workId!==workId || r.effectId!==c.effectId || r.effectHash!==c.effectHash || r.originalDeadlineAt!==c.originalDeadlineAt ||
     r.settledAt!==c.settledAt || r.currency!==c.currency || r.postedCreditMinor!==c.exposureMinor) return null;
  if (f.status==="RECONCILIATION_REQUIRED") return f.gross===null ? f : null;
  const g=f.gross;
  if (!g || (c.disputedMinor && c.disputedMinor!=="0") || f.corrections.length || g.originalWorkId!==workId || g.effectId!==r.effectId ||
      g.originalDeadlineAt!==r.originalDeadlineAt || g.settledAt!==r.settledAt || g.sourceVersionId!==r.sourceVersionId ||
      g.decisionDigest!==r.decisionDigest || g.settlementReceiptDigest!==r.receiptDigest || g.currency!==r.currency ||
      g.grossCreditMinor!==r.postedCreditMinor || JSON.stringify(f.postingRecordRef)!==JSON.stringify(g.postingRecordRef)) return null;
  const d=g.currentDestination;
  if (d.operationId!==r.operationId || d.originalOwnerId!==c.originalOwnerId || d.materialEventId!==c.materialEventId ||
      JSON.stringify(d.reservation)!==JSON.stringify(r.allocation) || !!d.reservation!==(g.fundingStatus==="SETTLED_RETAINED") ||
      !c.attempts.some(a=>a.attemptId===d.attemptId && a.operationId===d.operationId && a.requestMayHaveLeftAt===d.sentAt) ||
      !c.readbacks.some(b=>b.operationId===d.operationId && b.checkedAt===d.checkedAt && b.classification==="present") ||
      c.readbacks.some(b=>b.operationId===d.operationId && b.checkedAt>=d.checkedAt && b.classification!=="present")) return null;
  return f;
}

const preparation = z.object({
  schema:z.literal("finnor.supplier-credit-preparation.v1"),tenantId:id,workId:id,planRevisionId:id,materialEventId:id,
  decisionDigest:key,documentId:id,sourceByteSha256:key,sourceVersionId:id,effectId:id,effectHash:key,
  currency:key,grossMinor:minor,costMinor:minor,originalDeadlineAt:date,allocation:ref,
});
const commitment = obligation.pick({planRevisionId:true,materialEventId:true,effectId:true,effectHash:true,
  sourceVersionId:true,decisionDigest:true,currency:true,exposureMinor:true,originalDeadlineAt:true})
  .extend({preparedAction:preparation});

// This is the reservation referenced by the preparation, never proof that
// it is still spendable. On correction it stays attached to the old effect.
export function originalPreparation(history:DeskDecision, item:unknown) {
  const c=commitment.safeParse(item).data;
  if (!c) return null;
  const p=c.preparedAction;
  if (p.tenantId!==history.tenantId || p.workId!==history.workId || p.planRevisionId!==history.planRevisionId ||
      p.planRevisionId!==c.planRevisionId || p.materialEventId!==c.materialEventId || p.effectId!==c.effectId ||
      p.effectHash!==c.effectHash || p.decisionDigest!==c.decisionDigest || p.sourceVersionId!==c.sourceVersionId ||
      p.currency!==c.currency || p.grossMinor!==c.exposureMinor || p.originalDeadlineAt!==c.originalDeadlineAt) return null;
  if (history.finance && history.finance.effectId!==c.effectId) return null;
  const r=history.rebate;
  if (r && (r.workId!==history.workId || r.versionId!==p.sourceVersionId || r.documentId!==p.documentId ||
      r.sourceByteSha256!==p.sourceByteSha256 || r.originalDecision.calculation.revised.grossMinor!==p.grossMinor ||
      r.originalDecision.calculation.revised.terms.cost_minor_units!==p.costMinor || r.decisionDigest!==p.decisionDigest || r.economics.currency!==p.currency)) return null;
  return p;
}

const cell = z.object({
  documentId:id, versionId:id, byteSha256:z.string().regex(/^[a-f0-9]{64}$/),
  anchorId:key, anchorHash:z.string().regex(/^[a-f0-9]{64}$/),
});
const terms = z.object({
  eligible_units:minor, cap_minor_units:minor, cost_minor_units:minor,
  processing_minutes:minor, exercise_deadline_at:date,
});
const calculation = z.object({
  grossMinor:minor, netMinor:minor, terms,
  citations:z.object({eligible_units:cell, cap_minor_units:cell, cost_minor_units:cell,
    processing_minutes:cell, exercise_deadline_at:cell}),
});

const reviewedRebate = z.object({
    originalDecision:z.object({
      recommendation:z.enum(["switch_to_revised", "do_not_switch"]),
      calculation:z.object({incumbent:calculation,revised:calculation}),
    }),
    workId:id, decisionDigest:key, documentId:id, sourceByteSha256:key, previousByteSha256:key, previousVersionId:id, versionId:id, deadlineAt:date, latestExclusive:date,
    remaining:z.object({steps:z.int().nonnegative(), actions:z.int().nonnegative(), queries:z.int().nonnegative(), estimatedCostMicros:minor}),
    economics:z.object({ currency:z.string().regex(/^[A-Z]{3}$/), incumbentNetMinor:minor, revisedNetMinor:minor, maxTotalCostMinor:minor.nullable(),
      defeatingTotalCostMinor:minor, incrementalRoomMinor:minor }),
    authorityGranted:z.literal(false), priorVoteAppliesToProposal:z.literal(false),
  }).refine(r => {
    const { incumbent, revised }=r.originalDecision.calculation;
    return r.versionId!==r.previousVersionId && Date.parse(r.latestExclusive)<=Date.parse(r.deadlineAt) &&
      r.economics.incumbentNetMinor===incumbent.netMinor && r.economics.revisedNetMinor===revised.netMinor &&
      Object.values(incumbent.citations).every(c=>c.documentId===r.documentId && c.versionId===r.previousVersionId && c.byteSha256===r.previousByteSha256) &&
      Object.values(revised.citations).every(c=>c.documentId===r.documentId && c.versionId===r.versionId && c.byteSha256===r.sourceByteSha256);
  });

export const decisionHistory = z.object({
  workId:id, threadId:id.nullable(), messageId:id.nullable(), tenantId:id, employeeId:id, workInputId:id, objectiveLoopId:id,
  planRevisionId:id, plannerAttemptId:id.nullable(), authorityRevision:z.int().nonnegative(), checkedAt:date,
  finance:financial.nullable(), commercial:canvasChoices.nullable(),
  committee:z.object({
    reservationId:key, versionId:id, decisionId:id, packet:key,
    votes:z.array(z.object({ id, choice:z.enum(["APPROVE","REJECT","DEFER","ABSTAIN"]), recordedAt:z.iso.datetime({ offset:true }) })).min(1).max(1000),
  }).nullable(),
  rebate:reviewedRebate.refine(r => r.originalDecision.recommendation === "switch_to_revised").nullable(),
  monitoredRebate:reviewedRebate.refine(r => r.remaining.actions === 0).optional(),
});
export type DeskDecision = z.infer<typeof decisionHistory>;

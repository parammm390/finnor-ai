/** Read-only S7 bridge. S6 authenticates the independently issued finance line;
 * the standing owner supplies its current, independently re-read credit.
 * Nothing here posts to a GL, dispatches an effect or promotes field evidence. */
import { canReadEmployeeWork, withTenantTransaction } from '../../db';
import { sha256 } from '../../planning/src/canonical';
import { readStandingSettlement } from '../../db/standing-settlement';
import { economicHash } from '../../epistemic-runtime/src/economic-attribution';
import { parseFieldTestAccountingLine, parseFieldTestIntendedAction, parseFieldTestMandate } from '../../epistemic-runtime/src/field-test-attribution';
import { priceLeakagePostingClaim } from '../../epistemic-runtime/src/price-leakage';
import { LedgerFault } from '../../governed-execution/src/protocol';
import type { EconomicRef } from '../../shared-types/src/economic-attribution';
import type { FieldTestAccountingLine, FieldTestMandate } from '../../shared-types/src/field-test-attribution';
import { authorizeEconomicActor, economicActor, listStoredEconomicHistory, readStoredEconomicRecord } from './economic-store';
import { economicSourceContent, resolveEconomicSourceCut } from './enterprise-economic-attribution';
import type { PeMutationContext } from './types';
import { z } from 'zod';
import { ELIGIBILITY_TEST_PROVIDER } from '../../tools/src/eligibility-test-provider';

const missing = (): never => { throw new LedgerFault(404, 'ECONOMIC_CONTEXT_UNAVAILABLE'); };
const hold = (reason: string): never => { throw new LedgerFault(409, reason); };
const dt = z.string().datetime({offset: true});
const dig = z.string().regex(/^sha256:[0-9a-f]{64}$/);
const receiptShape = z.object({
  allocation:z.object({owner:z.literal('S5'),id:z.string().min(1),version:z.string().min(1),
    contentDigest:z.string().regex(/^[a-f0-9]{64}$/)}).strict().nullish(),
  schema: z.literal('finnor.supplier-credit-readback.v1'), tenantId: z.string().uuid(), workId: z.string().uuid(),
  effectId: z.string().uuid(), classification: z.literal('present'), receiptDigest: dig, readbackDigest: dig,
  externalId: z.string().min(1), externalObjectType: z.literal('portfolio_service_rebate_credit'),
  integrationId: z.string().uuid(), provider: z.string().min(1), operationId: z.string().uuid(),
  sourceVersionId: z.string().uuid(), decisionDigest: z.string().min(1), originalDeadlineAt: dt, approvedAt: dt,
  settledAt: dt, observedAt: dt, contractId: z.string().min(1), operatingEntityId: z.string().min(1),
  servicePeriodStart: z.string().date(), servicePeriodEndExclusive: z.string().date(), currency: z.literal('USD'),
  postedCreditMinor: z.string().regex(/^(0|[1-9]\d{0,17})$/), creditPostedOn: z.string().date(),
});
// Compare ISO instants at PostgreSQL microsecond precision (microseconds are lost by Date.parse).
function us(iso: string): bigint {
  const tail = /\.(\d+)(?:Z|[+-]\d\d:\d\d)$/.exec(iso)?.[1] ?? '';
  return BigInt(Date.parse(iso)) * 1000n + BigInt(tail.padEnd(6, '0').slice(3, 6) || '0');
}
function usdMinor(value: string): bigint | null {
  const m = /^(\d+)(?:\.(\d+))?$/.exec(value);
  if (!m || /[1-9]/.test((m[2] ?? '').slice(2))) return null;
  return BigInt(m[1]!) * 100n + BigInt((m[2] ?? '').padEnd(2, '0').slice(0, 2));
}
export function bindSupplierCreditPosting(mandate: FieldTestMandate, line: FieldTestAccountingLine,
    observed: unknown, expected: {tenantId: string; workId: string; effectId: string}) {
  const r = receiptShape.safeParse(observed);
  if (!r.success) return hold('SUPPLIER_SETTLEMENT_NOT_VERIFIED');
  const receipt = r.data;
  const cohort = mandate.priceLeakagePilot?.eligibleLines.find((v) => v.interventionId === line.interventionId);
  const enrolled = cohort?.supplierCredit;
  const basis = line.priceLeakageBasis;
  if (!cohort || !enrolled || !basis?.supplierCredit || !mandate.priceLeakagePilot ||
      cohort.arm !== 'FINNOR' || basis.kind !== 'POSTING' || basis.reversesLineId !== null ||
      line.recognitionClass !== 'REALIZED_EXPENSE_REDUCTION' || line.costCategory !== null ||
      line.supersedesLineId !== null || line.sourceRef.owner !== 'FINANCIAL_SOURCE' ||
      economicHash(basis.destinationRef) !== economicHash(mandate.priceLeakagePilot.ledgerDestinationRef) ||
      mandate.currency !== receipt.currency || line.currency !== receipt.currency ||
      line.reportingEntityId !== mandate.reportingEntityId || receipt.operatingEntityId !== line.reportingEntityId ||
      expected.tenantId !== receipt.tenantId || expected.workId !== receipt.workId || enrolled.workId !== receipt.workId ||
      expected.effectId !== receipt.effectId || basis.supplierCredit.effectId !== receipt.effectId ||
      basis.supplierCredit.receiptDigest !== receipt.receiptDigest || receipt.externalId !== receipt.effectId ||
      enrolled.contractId !== receipt.contractId || enrolled.servicePeriodStart !== receipt.servicePeriodStart ||
      enrolled.servicePeriodEndExclusive !== receipt.servicePeriodEndExclusive ||
      us(cohort.deadline) !== us(receipt.originalDeadlineAt) || us(receipt.approvedAt) < us(mandate.priceLeakagePilot.shadowUntil) ||
      us(receipt.observedAt) < us(receipt.approvedAt) ||
      usdMinor(line.amount.lower) !== BigInt(receipt.postedCreditMinor) ||
      usdMinor(line.amount.upper) !== BigInt(receipt.postedCreditMinor) ||
      new Date(line.accrualAt).toISOString().slice(0, 10) !== receipt.creditPostedOn ||
      us(line.accrualAt) < us(mandate.periodStartAt) || us(line.accrualAt) >= us(mandate.periodEndAt) ||
      us(line.periodCloseAt) < us(line.accrualAt) || us(line.periodCloseAt) > BigInt(Date.now()) * 1000n) {
    return hold('SUPPLIER_FINANCE_POSTING_MISMATCH');
  }
  return {receipt, cohort};
}

export const supplierCreditDestinationClaim = (refId: string, entityId: string) => ({
  schema: 'finnor.supplier-credit-journal.v1', journalId: refId, entityId, currency: 'USD',
});

// S6 keys references by (tenant, id), not mandate, principal or asserted
// version. A source cannot testify to two competing claims for the same
// journal line or issue two journal lines against one verified supplier effect.
export const supplierUnitKey = (effectId: string) => 'supplier-credit-unit:' + effectId;
export const supplierJournalKey = (destination: EconomicRef, canonicalObjectId: string) =>
  'supplier-journal-line:' + economicHash([destination.owner, destination.id, canonicalObjectId]);
export const supplierUnitClaim = (mandateRef: EconomicRef, workId: string, effectId: string, receiptDigest: string,
    destination: EconomicRef, canonicalObjectId: string) => ({
  schema: 'finnor.supplier-finance-unit.v1', mandateRef, workId, effectId, receiptDigest, destination,
  journalLineKey: supplierJournalKey(destination, canonicalObjectId),
});

// The standing owner's verified receipt is immutable settlement history. Its
// displayed readback history is bounded; do not infer currentness from the
// presence of any matching member in that display. Recheck the exact operation
// after S6 returns, at the same DB snapshot as the final Work-authority check.
async function readCurrentDestination(principalId: string, receipt: z.infer<typeof receiptShape>,
    mandateId: string, recordIds: string[]) {
  const { tenantId, workId, effectId, operationId } = receipt;
  return withTenantTransaction(tenantId, {userId: principalId, readOnly: true, isolation: 'repeatable read'}, async (db, client) => {
    if (!await canReadEmployeeWork(tenantId, workId, principalId, db)) return missing();
    const {rows} = await client.query<{
      checkedAt: string; classification: string; originalWitnessTime: string; disputed: boolean;
      reservation: EconomicRef | null; budgetUnit: string | null; voteId:string|null; packet:string|null;
      attemptId:string; sentAt:string; originalOwnerId:string; materialEventId:string;
      evidence: Record<string, unknown> | null;
    }>(`SELECT to_char(head.checked_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS "checkedAt",
        head.classification, head.evidence, original.evidence->>'observedAt' AS "originalWitnessTime",
        EXISTS (
          SELECT 1 FROM finnor_os.standing_settlement_readbacks challenged
          WHERE (challenged.tenant_id,challenged.effect_id)=(original.tenant_id,original.effect_id)
            AND (challenged.operation_id<>original.operation_id OR (
              challenged.checked_at>=original.checked_at
              AND (challenged.classification='divergent' OR (challenged.classification='present'
                AND challenged.evidence->'observed' IS DISTINCT FROM original.evidence->'observed'))))
        ) AS disputed,
        c.original_owner_id AS "originalOwnerId", c.material_event_id AS "materialEventId",
        sent.attempt_id AS "attemptId", to_char(sent.sent_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS "sentAt",
        slot.reservation,slot.budget_unit AS "budgetUnit",slot.vote_id AS "voteId",slot.packet
      FROM finnor_os.standing_settlement_commitments c
      JOIN finnor_os.business_effects e ON (e.tenant_id,e.id)=(c.tenant_id,c.effect_id)
      JOIN finnor_os.standing_settlement_readbacks original
        ON original.tenant_id=c.tenant_id AND original.effect_id=c.effect_id AND original.operation_id=$4::uuid
        AND original.checked_at=$5::timestamptz AND original.classification='present'
      CROSS JOIN LATERAL (
        SELECT b.checked_at,b.classification,b.evidence FROM finnor_os.standing_settlement_readbacks b
        WHERE (b.tenant_id,b.effect_id,b.operation_id)=(original.tenant_id,original.effect_id,original.operation_id)
        ORDER BY b.checked_at DESC FETCH FIRST 1 ROW WITH TIES
      ) head
      CROSS JOIN LATERAL (
        SELECT p.id AS attempt_id,i.request_may_have_left_at AS sent_at
        FROM finnor_os.provider_operation_attempts p
        JOIN finnor_os.provider_invocations i ON i.tenant_id=p.tenant_id AND i.provider_operation_attempt_id=p.id
        WHERE p.tenant_id=c.tenant_id AND p.external_operation_id=original.operation_id
          AND i.request_may_have_left_at>=c.approved_at AND i.request_may_have_left_at<c.original_deadline_at
          AND i.request_may_have_left_at<=original.checked_at
      ) sent
      LEFT JOIN LATERAL (
        SELECT o.body->'ref' AS reservation,
          CASE WHEN p.problem #>> '{limits,activityClass}'='DISPOSABLE_ELIGIBILITY_CAPACITY'
            THEN 'test-award-slot' END AS budget_unit,
          p.problem #>> '{limits,reviewedBasis,decisionId}' AS vote_id,
          p.problem #>> '{limits,reviewedBasis,packetRevisionId}' AS packet
        FROM finnor_os.s5_reservation_origins o
        JOIN finnor_os.s5_reservations r USING(tenant_id,reservation_id)
        JOIN finnor_os.s5_proposals p ON p.tenant_id=r.tenant_id AND p.content_digest=r.allocation_digest
        JOIN finnor_os.s5_consumptions u ON u.tenant_id=r.tenant_id AND u.reservation_id=r.reservation_id
        JOIN finnor_os.s5_consumption_states s ON s.tenant_id=u.tenant_id AND s.consumption_id=u.consumption_id
        WHERE o.tenant_id=c.tenant_id AND o.reservation_id=$9 AND r.status='SETTLED_RETAINED'
          AND u.node_id=c.work_id::text AND u.principal_id=c.original_owner_id
          AND s.status='RECONCILED' AND s.effect_ref->>'id'=c.effect_id::text
          AND s.effect_ref->>'contentDigest'=e.semantic_hash
          AND u.body->'reservationRef'=o.body->'ref' AND r.revocation_reason IS NULL
          AND (p.problem #>> '{limits,activityClass}' IS DISTINCT FROM 'DISPOSABLE_ELIGIBILITY_CAPACITY' OR (
            p.problem #>> '{limits,workId}'=c.work_id::text
            AND p.problem #>> '{limits,reviewedBasis,versionId}'=c.source_version_id::text
            AND (p.problem #>> '{limits,reviewedBasis,originalDeadlineAt}')::timestamptz=c.original_deadline_at))
      ) slot ON true
      WHERE c.tenant_id=$1::uuid AND c.work_id=$2::uuid AND c.effect_id=$3::uuid
        AND NOT EXISTS (
          SELECT FROM finnor_os.s7_economic_records rival
          WHERE rival.tenant_id=c.tenant_id AND rival.principal_id=$6::uuid AND rival.kind='MEASUREMENT'
            AND rival.estimand_id<>$7 AND rival.body #>> '{payload,entryKind}'='ACCOUNTING_LINE'
            AND rival.body #>> '{payload,entry,priceLeakageBasis,kind}'='POSTING'
            AND rival.body #>> '{payload,entry,priceLeakageBasis,supplierCredit,effectId}'=c.effect_id::text)
        AND NOT EXISTS (
          SELECT FROM finnor_os.s7_economic_records r
          WHERE r.tenant_id=c.tenant_id AND r.principal_id=$6::uuid AND r.estimand_id=$7
            AND NOT (r.record_id=ANY($8::text[])))`,
    [tenantId, workId, effectId, operationId, receipt.observedAt, principalId, mandateId, recordIds, receipt.allocation?.id ?? null]);
    const head = rows[0];
    // The PK permits competing classifications at the same microsecond. Neither
    // insertion order nor an older affirmative read resolves that disagreement.
    // A challenge at or after the first verified receipt cannot be erased by
    // repeating that credit. Reconciliation belongs to the finance owner.
    if (rows.length !== 1 || !head || head.disputed || head.classification !== 'present' || !head.evidence ||
        !dt.safeParse(head.evidence.observedAt).success || us(head.evidence.observedAt as string) !== us(head.checkedAt) ||
        sha256({...head.evidence, observedAt: head.originalWitnessTime}) !== receipt.readbackDigest) {
      return hold('SUPPLIER_DESTINATION_RECONCILIATION_REQUIRED');
    }
    if (receipt.allocation && (!head.reservation || economicHash(head.reservation)!==economicHash(receipt.allocation) ||
        (head.budgetUnit && (!head.voteId || !head.packet)))) return hold('SUPPLIER_FIELD_RESERVATION_CUSTODY_UNPROVEN');
    return {operationId, checkedAt: head.checkedAt, readbackDigest: sha256(head.evidence),
      attemptId:head.attemptId, sentAt:head.sentAt, originalOwnerId:head.originalOwnerId,materialEventId:head.materialEventId,
      reservation:head.reservation ?? null, historicalVoteId:head.voteId ?? null, packetRevision:head.packet ?? null,
      remainingBudget:head.budgetUnit ? {unit:head.budgetUnit,quantity:'0'} : null};

  });
}

/** Each read rechecks both scopes. Never persist or return a copy of Work, its
 * source bytes or protected journal preimages through the unqualified S7 read. */
export async function readEnterpriseSupplierCreditPosting(ctx: PeMutationContext, query: {id: string; workId: string; effectId: string}) {
  const tenantId = ctx.auth.tenantId, principalId = economicActor(ctx);
  const visible = () => canReadEmployeeWork(tenantId, query.workId, principalId);
  if (!await visible()) return missing();
  const stored = await readStoredEconomicRecord(ctx, query.id);
  if (stored.kind !== 'MEASUREMENT' || stored.payload.entryKind !== 'ACCOUNTING_LINE' || !stored.estimandId) return missing();
  const mandateRecord = await readStoredEconomicRecord(ctx, stored.estimandId);
  if (mandateRecord.kind !== 'PREREGISTRATION' || mandateRecord.payload.mode !== 'PROSPECTIVE') return missing();
  const mandate = parseFieldTestMandate(mandateRecord.payload.mandate), line = parseFieldTestAccountingLine(stored.payload.entry);
  const [rows, history] = await Promise.all([
    readStandingSettlement(tenantId, query.workId, principalId),
    listStoredEconomicHistory(ctx, mandateRecord.ref.id),
  ]);
  const matches = rows.filter((v: Record<string, unknown>) => v.effectId === query.effectId);
  if (matches.length !== 1) return hold('SUPPLIER_SETTLEMENT_NOT_VERIFIED');
  const row = matches[0];
  const {receipt, cohort} = bindSupplierCreditPosting(mandate, line, row?.verifiedReceipt, {tenantId, ...query});
  if (us(receipt.approvedAt) >= us(receipt.originalDeadlineAt) || us(receipt.observedAt) > us(receipt.settledAt) ||
      us(receipt.settledAt) > us(history.knowledgeAt) || us(stored.validAt) !== us(line.accrualAt)) return hold('SUPPLIER_FINANCE_POSTING_MISMATCH');
  if (!history.complete || !history.records.some((v) => v.ref.id === stored.ref.id)) return hold('SUPPLIER_FINANCE_HISTORY_UNAVAILABLE');
  const intended = history.records.filter(({payload}) => payload.entryKind === 'INTENDED_ACTION')
    .map(({payload}) => parseFieldTestIntendedAction(payload.entry))
    .filter((v) => v.interventionId === line.interventionId);
  if (intended.length !== 1 || intended[0]!.unitId !== cohort.invoiceLineId ||
      intended[0]!.reportingEntityId !== mandate.reportingEntityId || us(intended[0]!.registeredAt) >= us(mandate.periodStartAt)) {
    return hold('SUPPLIER_PROSPECTIVE_CASE_UNPROVEN');
  }
  for (const rec of history.records) {
    if (rec.ref.id === stored.ref.id) continue;
    if (rec.payload.entryKind === 'RESTATEMENT' || rec.payload.entryKind === 'INVALIDATION')
      return hold('SUPPLIER_POSTING_RECONCILIATION_REQUIRED');
    if (rec.payload.entryKind !== 'ACCOUNTING_LINE' && rec.payload.entryKind !== 'INCREMENTAL_COST') continue;
    const other = parseFieldTestAccountingLine(rec.payload.entry);
    if (other.canonicalObjectId === line.canonicalObjectId || other.lineId === line.lineId ||
        (other.interventionId === line.interventionId && other.priceLeakageBasis?.kind === 'POSTING') ||
        other.priceLeakageBasis?.supplierCredit?.effectId === receipt.effectId ||
        other.priceLeakageBasis?.reversesLineId === line.lineId || other.supersedesLineId === line.lineId)
      return hold('SUPPLIER_POSTING_RECONCILIATION_REQUIRED');
  }
  const dest = mandate.priceLeakagePilot!.ledgerDestinationRef;
  const issuer = mandate.priceLeakagePilot!.sourceIssuers.find((v) => v.owner === 'FINANCIAL_SOURCE')?.principalId;
  if (!issuer || issuer === principalId || dest.owner !== 'FINANCIAL_SOURCE') return hold('SUPPLIER_INDEPENDENT_FINANCE_REQUIRED');
  const claimRef = line.priceLeakageBasis!.supplierCredit!.claimBindingRef;
  if (claimRef.owner !== 'FINANCIAL_SOURCE' || claimRef.id !== supplierUnitKey(receipt.effectId) ||
      line.sourceRef.id !== supplierJournalKey(dest, line.canonicalObjectId)) return hold('SUPPLIER_FINANCE_UNIT_UNBOUND');
  const cut = await resolveEconomicSourceCut(ctx, [dest, claimRef, line.sourceRef], undefined, {
    issuers: new Map([['FINANCIAL_SOURCE', issuer]]), rightsRef: String(mandateRecord.event.rightsRef),
  });
  const check = (ref: EconomicRef, claim: unknown) => {
    const resolved = cut.evidence.find((v) => economicHash(v.ref) === economicHash(ref));
    const read = cut.readbacks.get(ref.id);
    if (!resolved || !read || resolved.status !== 'RESOLVED_AUTHENTICATED' || !resolved.signatureVerified ||
        !resolved.independent || !resolved.protectedReceiptRef || read.receipt.principalId !== issuer ||
        us(resolved.knowledgeAt) > us(history.knowledgeAt) ||
        !economicSourceContent(read)?.claim || economicHash(economicSourceContent(read).claim) !== economicHash(claim))
      return hold('SUPPLIER_INDEPENDENT_FINANCE_UNVERIFIED');
    return resolved;
  };
  const destination = check(dest, supplierCreditDestinationClaim(dest.id, mandate.reportingEntityId));
  const unit = check(claimRef, supplierUnitClaim(mandateRecord.ref, query.workId, receipt.effectId,
    receipt.receiptDigest, dest, line.canonicalObjectId));
  const posting = check(line.sourceRef, priceLeakagePostingClaim(mandateRecord.ref, line));
  if ([destination, unit].some(item => item.sourceOrigin !== posting.sourceOrigin ||
      item.protectionDomain !== posting.protectionDomain)) return hold('SUPPLIER_INDEPENDENT_FINANCE_UNVERIFIED');
  if (us(posting.knowledgeAt) < us(line.periodCloseAt) || us(unit.knowledgeAt) < us(receipt.observedAt))
    return hold('SUPPLIER_FINANCE_PUBLICATION_PREDATES_EVIDENCE');
  // The issuer can take time to answer. A new correction or competing line
  // invalidates the entire cut, even if it arrived with an earlier valid date.
  const latest = await listStoredEconomicHistory(ctx, mandateRecord.ref.id);
  if (!latest.complete || latest.records.length !== history.records.length ||
      latest.records.some((row, i) => row.ref.id !== history.records[i]!.ref.id))
    return hold('SUPPLIER_POSTING_RECONCILIATION_REQUIRED');
  const currentDestination = await readCurrentDestination(principalId, receipt,
    mandateRecord.ref.id, latest.records.map(row => row.ref.id));
  return {schema: 'finnor.supplier-credit-posting-readback.v1', status: 'MATCHED_GROSS_POSTING',
    postingRecordRef: stored.ref, mandateRef: mandateRecord.ref, financeSourceRef: line.sourceRef,
    claimBindingRef: claimRef, uniqueUnitReceiptRef: unit.protectedReceiptRef,
    independentFinanceReceiptRef: posting.protectedReceiptRef, sourceOrigin: posting.sourceOrigin,
    protectionDomain: posting.protectionDomain, originalWorkId: query.workId, effectId: receipt.effectId,
    settlementReceiptDigest: receipt.receiptDigest, destinationReadbackDigest: receipt.readbackDigest, currentDestination,
    financeIssuerId:issuer, sourceVersionId:receipt.sourceVersionId, decisionDigest:receipt.decisionDigest,
    authorizedAt:receipt.approvedAt, fundingStatus:currentDestination.reservation?'SETTLED_RETAINED':'UNVERIFIED',
    deliveryStatus:'OBSERVED', recognitionStatus:'GROSS_ONLY',collectionStatus:'UNVERIFIED',openLiabilityMinor:null,
    custodyProvider: receipt.provider, qualification: 'GROSS_POSTING_ONLY_NOT_INCOME_OR_CASH',
    journalId: dest.id, journalLineId: line.canonicalObjectId, interventionId: cohort.interventionId,
    entityId: line.reportingEntityId, currency: line.currency, grossCreditMinor: receipt.postedCreditMinor,
    postingDate: receipt.creditPostedOn, accrualAt: line.accrualAt, periodCloseAt: line.periodCloseAt,
    originalDeadlineAt: receipt.originalDeadlineAt, settledAt: receipt.settledAt,
    settledOnTime: us(receipt.settledAt) <= us(receipt.originalDeadlineAt), asOf: history.knowledgeAt,
    recognizedNetProfit: null, attributableNetProfit: null, incrementalCash: null, fieldGate: 'OPEN', executionAuthorityGranted: false,
  } as const;
}


export async function readProtectedFieldSupplierPosting(ctx: PeMutationContext, query: {id: string; workId: string; effectId: string}) {
  const posting = await readEnterpriseSupplierCreditPosting(ctx, query);
  if (posting.sourceOrigin !== 'FIELD' || posting.protectionDomain !== 'REVIEWED_PROTECTED_DOMAIN' ||
      posting.custodyProvider === ELIGIBILITY_TEST_PROVIDER || !posting.settledOnTime) {
    return hold('SUPPLIER_PROTECTED_FIELD_POSTING_REQUIRED');
  }
  const custody = posting.currentDestination;
  if (!custody.reservation || !custody.attemptId || custody.remainingBudget?.unit==='test-award-slot')
    return hold('SUPPLIER_FIELD_RESERVATION_CUSTODY_UNPROVEN');
  return { ...posting, reservationId:custody.reservation.id };
}

/** Owner read for the original Work even when the gross projection must
 * withhold a disputed line. Only return scoped references and state. Never
 * restore stale amounts from a previous successful lookup. */
export async function readSupplierEconomicHistory(ctx:PeMutationContext, query:{id:string;workId:string;effectId:string}) {
  const tenantId=ctx.auth.tenantId, principal=economicActor(ctx);
  const visible=()=>canReadEmployeeWork(tenantId,query.workId,principal);
  if (!await visible()) return missing();
  const entry=await readStoredEconomicRecord(ctx,query.id);
  if (!entry.estimandId || entry.kind!=='MEASUREMENT' || entry.payload.entryKind!=='ACCOUNTING_LINE') return missing();
  const record=await readStoredEconomicRecord(ctx,entry.estimandId);
  if (record.kind!=='PREREGISTRATION' || record.payload.mode!=='PROSPECTIVE') return missing();
  const mandate=parseFieldTestMandate(record.payload.mandate);
  const line=parseFieldTestAccountingLine(entry.payload.entry);
  const eligible=mandate.priceLeakagePilot?.eligibleLines.find(item=>item.interventionId===line.interventionId);
  if (eligible?.supplierCredit?.workId!==query.workId || line.priceLeakageBasis?.supplierCredit?.effectId!==query.effectId)
    return missing();
  let gross=null, reason:string|null=null;
  try { gross=await readEnterpriseSupplierCreditPosting(ctx,query); }
  catch (error) {
    if (!(error instanceof LedgerFault) || error.status!==409) throw error;
    reason=error.code;
  }
  const cut=await listStoredEconomicHistory(ctx,record.ref.id,undefined,gross?.asOf);
  const corrections:EconomicRef[]=[];
  for (const event of cut.records) {
    if (event.payload.entryKind==='INVALIDATION' || event.payload.entryKind==='RESTATEMENT') corrections.push(event.ref);
    if (event.payload.entryKind!=='ACCOUNTING_LINE' || event.ref.id===entry.ref.id) continue;
    const other=parseFieldTestAccountingLine(event.payload.entry);
    if (other.priceLeakageBasis?.reversesLineId===line.lineId || other.supersedesLineId===line.lineId)
      corrections.push(event.ref);
  }
  if (!cut.complete || cut.hasFieldTestEntriesCommittedAfterCut || corrections.length) {
    gross=null;
    reason='SUPPLIER_POSTING_RECONCILIATION_REQUIRED';
  }
  if (!await visible()) return missing();
  return {schema:'finnor.supplier-economic-history.v1',originalWorkId:query.workId,effectId:query.effectId,
    receiptDigest:line.priceLeakageBasis.supplierCredit.receiptDigest,
    originalDeadlineAt:eligible.deadline,mandateRef:record.ref,postingRecordRef:entry.ref,unitId:eligible.invoiceLineId,
    asOf:cut.knowledgeAt,status:gross?'MATCHED_GROSS_POSTING':'RECONCILIATION_REQUIRED',
    corrections,reason,gross,recognizedNetProfit:null,incrementalCash:null,executionAuthorityGranted:false};
}

/** A visible Work alone conveys no S7 permission. Locate exactly one posting
 * for the current economic principal. Check the original standing receipt
 * even when a dispute withholds the gross projection. A later competitor on a
 * different mandate must not race the independent finance round trip. */
export async function readSupplierEconomicHistoryForReceipt(ctx: PeMutationContext,
    query: { workId:string; effectId:string; receiptDigest:string }) {
  const tenantId=ctx.auth.tenantId, principal=economicActor(ctx);
  const { workId, effectId, receiptDigest }=query;
  if (!z.uuid().safeParse(workId).success || !z.uuid().safeParse(effectId).success ||
      !dig.safeParse(receiptDigest).success) return missing();
  const locate=()=>withTenantTransaction(tenantId,{ userId:principal,readOnly:true,isolation:'repeatable read' },
    async (db,c)=>{
      await authorizeEconomicActor(ctx,c,false);
      if (!await canReadEmployeeWork(tenantId,workId,principal,db)) return missing();
      const {rows}=await c.query<{recordId:string;receiptDigest:string}>(`
        SELECT record_id AS "recordId",
          body #>> '{payload,entry,priceLeakageBasis,supplierCredit,receiptDigest}' AS "receiptDigest"
        FROM finnor_os.s7_economic_records
        WHERE tenant_id=$1 AND principal_id=$2 AND kind='MEASUREMENT'
          AND body #>> '{payload,entryKind}'='ACCOUNTING_LINE'
          AND body #>> '{payload,entry,priceLeakageBasis,kind}'='POSTING'
          AND body #>> '{payload,entry,priceLeakageBasis,supplierCredit,effectId}'=$3
        LIMIT 2`,[tenantId,principal,effectId]);
      if (rows.length!==1 || rows[0]?.receiptDigest!==receiptDigest) return missing();
      return rows[0].recordId;
    });
  const id=await locate();
  // The SQL locator supplies only an index hint. The owners validate the
  // immutable S7 preimage and the actual S6/S5 Work binding independently.
  const result=await readSupplierEconomicHistory(ctx,{id,workId,effectId});
  if (result.receiptDigest!==receiptDigest || result.postingRecordRef.id!==id) return missing();
  if (!result.gross) {
    const receipts=(await readStandingSettlement(tenantId,workId,principal))
      .filter((row:Record<string,unknown>)=>row.effectId===effectId);
    const receipt=receiptShape.safeParse(receipts[0]?.verifiedReceipt);
    if (receipts.length!==1 || !receipt.success || receipt.data.receiptDigest!==receiptDigest ||
        receipt.data.effectId!==effectId || receipt.data.tenantId!==tenantId || receipt.data.workId!==workId) return missing();
  } else if (result.gross.settlementReceiptDigest!==receiptDigest) return missing();
  if (await locate()!==id) return missing();
  return result;
}

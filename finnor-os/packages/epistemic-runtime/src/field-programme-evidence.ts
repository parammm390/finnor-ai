import { z } from 'zod';
import { FIELD_TEST_EXECUTION_STATUSES, type FieldTestAccountingLine, type FieldTestAuthorization,
  type FieldTestExecutionOutcome, type FieldTestMandate, type FieldProgrammeObservation } from '../../shared-types/src/field-test-attribution';
import type { EconomicRef } from '../../shared-types/src/economic-attribution';
import { economicHash } from './economic-attribution';

export type { FieldProgrammeObservation } from '../../shared-types/src/field-test-attribution';

export const fieldId = z.string().min(1).max(256);
export const fieldInstant = z.string().datetime().refine(value => Number.isFinite(Date.parse(value)) && new Date(value).toISOString() === value);
export const fieldDigest = z.string().regex(/^[a-f0-9]{64}$/);
export const fieldMoney = z.string().regex(/^(?:0|[1-9]\d{0,25})$/);
export const fieldSourceRef = z.object({
  owner: fieldId, id: z.string().min(1).max(4096), version: fieldId, contentDigest: fieldDigest,
}).strict();

export const fieldEnrollment = z.object({
  cashFrom: fieldInstant,
  fundedAccountsDigest: fieldDigest,
  openingGrossDeployedMinor: fieldMoney,
  allocationApprovalRef: fieldSourceRef,
  incumbent: z.object({ challengerId: fieldId, stackAndTermsDigest: fieldDigest, intendedPolicyDigest: fieldDigest }).strict(),
  cases: z.array(z.object({
    interventionId: fieldId, workId: z.string().uuid(), canonicalUnitId: fieldId, opportunityId: fieldId,
    opportunityDigest: fieldDigest, permittedScopeDigest: fieldDigest, intendedActionDigest: fieldDigest,
    resourceIds: z.array(fieldId).min(1).max(128), unitClaimRef: fieldSourceRef,
  }).strict()).min(1).max(4096),
}).strict();
export type FieldEnrollment = z.infer<typeof fieldEnrollment>;

export function fieldUnitClaimKey(entityId: string, unitId: string) {
  return 'field-programme:exclusive-unit:' + economicHash([entityId, unitId]);
}

export function fieldUnitClaim(tenantId: string, mandateRef: EconomicRef, entityId: string, item: FieldEnrollment['cases'][number]) {
  const { unitClaimRef: _ref, ...facts } = item;
  return { schema: 'finnor.field-programme-economic-unit.v1', tenantId, mandateRef, entityId, facts };
}

const day = 86_400_000;
function unique<T>(values: readonly T[]) {
  return new Set(values).size === values.length;
}

export function validFieldEnrollment(mandate: FieldTestMandate, field: FieldEnrollment, resources: Set<string>, opportunities: Set<string>) {
  const start = Date.parse(mandate.periodStartAt), from = Date.parse(field.cashFrom);
  const eligible = mandate.priceLeakagePilot?.eligibleLines ?? [];
  const byId = new Map(field.cases.map(value => [value.interventionId, value]));
  return from % day === 0 && start - 366 * day <= from && from <= start &&
    field.allocationApprovalRef.owner === 'ALLOCATION_SOURCE' &&
    eligible.length === field.cases.length && byId.size === field.cases.length &&
    unique(field.cases.map(value => value.workId)) && unique(field.cases.map(value => value.canonicalUnitId)) &&
    eligible.every(row => {
      const item = byId.get(row.interventionId);
      return item && item.canonicalUnitId === row.invoiceLineId &&
        (!row.supplierCredit || item.workId === row.supplierCredit.workId) &&
        item.unitClaimRef.owner === 'FINANCIAL_SOURCE' &&
        item.unitClaimRef.id === fieldUnitClaimKey(mandate.reportingEntityId, item.canonicalUnitId) &&
        opportunities.has(item.opportunityId) && unique(item.resourceIds) &&
        item.resourceIds.every(id => resources.has(id));
    });
}

export function fieldEnrollmentClaim(tenantId: string, mandateRef: EconomicRef,
  plan: { field?: FieldEnrollment; permissionAndRiskScopeDigest: string; matchedEnvelopeDigest: string;
    ownerWaterfallDigest: string; headroom?: unknown }) {
  const { allocationApprovalRef: _ref, ...field } = plan.field!;
  return { schema: 'finnor.field-programme-reserved-perimeter.v1', tenantId, mandateRef, field,
    ownerWaterfallDigest: plan.ownerWaterfallDigest, permissionAndRiskScopeDigest: plan.permissionAndRiskScopeDigest,
    matchedEnvelopeDigest: plan.matchedEnvelopeDigest, headroomDigest: economicHash(plan.headroom ?? null) };
}

export const fieldCloseSources = z.object({ destination: fieldSourceRef, allocation: fieldSourceRef }).strict();
export function fieldCloseKey(registrationRef: EconomicRef, assessmentRef: EconomicRef, role: 'destination' | 'allocation') {
  return 'field-programme:' + role + ':' + economicHash([registrationRef, assessmentRef]);
}
const closeBinding = { registrationRef: fieldSourceRef, assessmentRef: fieldSourceRef, untilExclusive: fieldInstant };

export const fieldDestinationClose = z.object({
  realizationCustodyDigest: fieldDigest.optional(),
  schema: z.literal('finnor.field-programme-destination-close.v1'), ...closeBinding,
  cases: z.array(z.object({
    interventionId: fieldId, workId: z.string().uuid(), outcomeDigest: fieldDigest,
    disposition: z.enum(FIELD_TEST_EXECUTION_STATUSES), recordedAt: fieldInstant,
    performed: z.object({
      effectId: fieldId, readbackRef: fieldSourceRef, reservationId: fieldId,
    }).strict().nullable(),
  }).strict()).min(1).max(4096),
}).strict();
export type FieldDestinationClose = z.infer<typeof fieldDestinationClose>;

export const fieldAllocationClose = z.object({
  realizationCustodyDigest: fieldDigest.optional(),
  schema: z.literal('finnor.field-programme-allocation-close.v1'), ...closeBinding,
  financeRef: fieldSourceRef, destinationRef: fieldSourceRef,
  fundedAccountsDigest: fieldDigest, permissionAndRiskScopeDigest: fieldDigest,
  serviceFloorPreserved: z.boolean(), unauthorizedMovement: z.boolean(), materialExceptionsClosed: z.boolean(),
  reservations: z.array(z.object({
    interventionId: fieldId, workId: z.string().uuid(), effectId: fieldId, reservationId: fieldId,
    resourceIds: z.array(fieldId).min(1).max(128), reservedAt: fieldInstant, consumedAt: fieldInstant,
    permittedScopeDigest: fieldDigest,
  }).strict()).max(4096),
}).strict();
export type FieldAllocationClose = z.infer<typeof fieldAllocationClose>;

export const fieldCosts = z.object({
  coverageDigest: fieldDigest,
  entries: z.array(z.object({
    canonicalId: fieldId, caseId: fieldId.nullable(),
    phase: z.enum(['PREDECESSOR', 'OFFERED', 'OPERATING', 'TAIL']),
    incurredAt: fieldInstant, chargeMinor: fieldMoney.refine(value => value !== '0'),
    displacedUnitId: fieldId.optional(), recognizedLineId: fieldId.nullable(), payableAtTailMinor: fieldMoney,
    payments: z.array(z.object({ eventId: fieldId, amountMinor: fieldMoney.refine(value => value !== '0') }).strict())
      .max(128),
  }).strict()).max(8192),
}).strict();
export type FieldCosts = z.infer<typeof fieldCosts>;

export interface AssessedFieldEvidence {
  observation?: FieldProgrammeObservation;
  realizedLines?: FieldTestAccountingLine[];
  intendedActions: { interventionId: string; intendedActionDigest: string }[];
  outcomes: FieldTestExecutionOutcome[];
  authorizations: FieldTestAuthorization[];
  costLines: FieldTestAccountingLine[];
  supplierPostings: { id: string; workId: string; effectId: string; receiptDigest: string }[];
}

export function checkFieldOutcomes(mandate: FieldTestMandate, field: FieldEnrollment,
  assessed: AssessedFieldEvidence, closed: FieldDestinationClose, allocation: FieldAllocationClose) {
  const issues = new Set<string>();
  const outcomes = new Map(assessed.outcomes.map(row => [row.interventionId, row]));
  const intended = new Map(assessed.intendedActions.map(row => [row.interventionId, row.intendedActionDigest]));
  const authorities = new Map(assessed.authorizations.map(row => [row.interventionId, row]));
  const cases = new Map(closed.cases.map(row => [row.interventionId, row]));
  const reservations = new Map(allocation.reservations.map(row => [row.interventionId, row]));
  const deadlines = new Map(mandate.priceLeakagePilot!.eligibleLines.map(row => [row.interventionId, row.deadline]));
  const committed = closed.cases.filter(row => row.performed);
  if (outcomes.size !== assessed.outcomes.length || intended.size !== assessed.intendedActions.length ||
      authorities.size !== assessed.authorizations.length || cases.size !== closed.cases.length || cases.size !== field.cases.length ||
      field.cases.length !== outcomes.size || field.cases.length !== intended.size ||
      !unique(committed.map(row => row.performed!.effectId)) ||
      !unique(committed.map(row => row.performed!.reservationId)) ||
      reservations.size !== allocation.reservations.length || reservations.size !== committed.length) {
    issues.add('FIELD_ORIGINAL_COHORT_OR_CLAIM_OVERLAP');
  }
  if (!allocation.serviceFloorPreserved || allocation.unauthorizedMovement || !allocation.materialExceptionsClosed) {
    issues.add('FIELD_PERIMETER_PROTECTION_BREACHED');
  }
  const from = Date.parse(mandate.periodStartAt), until = Date.parse(closed.untilExclusive);
  for (const enrolled of field.cases) {
    const id = enrolled.interventionId, row = cases.get(id), observed = outcomes.get(id), right = authorities.get(id);
    const observedAt = Date.parse(observed?.observedAt ?? '');
    if (!row || !observed || row.workId !== enrolled.workId ||
        intended.get(id) !== enrolled.intendedActionDigest || row.outcomeDigest !== economicHash(observed) ||
        row.disposition !== observed.status || Date.parse(row.recordedAt) < observedAt ||
        Date.parse(row.recordedAt) >= until || observedAt < from || observedAt >= until) {
      issues.add('FIELD_ORIGINAL_WORK_OUTCOME_UNBOUND');
      continue;
    }
    const effect = row.performed;
    const requiredEffect = row.disposition === 'VERIFIED_READBACK' || row.disposition === 'REVERSED';
    if (row.disposition === 'PARTIAL' || row.disposition === 'HTTP_ACCEPTED_ONLY') {
      issues.add('FIELD_EFFECT_OR_EXPOSURE_UNRESOLVED');
    }
    if (!effect) {
      if (requiredEffect) issues.add('FIELD_DESTINATION_READBACK_UNPROVEN');
      continue;
    }
    if (!requiredEffect || !observed.providerReadbackRef || economicHash(observed.providerReadbackRef) !== economicHash(effect.readbackRef) ||
        effect.effectId !== observed.providerKey) issues.add('FIELD_DESTINATION_READBACK_UNPROVEN');
    const reserve = reservations.get(id);
    const approved = Date.parse(right?.authorizedAt ?? ''), consumed = Date.parse(reserve?.consumedAt ?? '');
    if (!reserve || !right || reserve.workId !== enrolled.workId || reserve.effectId !== effect.effectId ||
        reserve.reservationId !== effect.reservationId || reserve.permittedScopeDigest !== enrolled.permittedScopeDigest ||
        right.authorityScopeRef.contentDigest !== enrolled.permittedScopeDigest ||
        !unique(reserve.resourceIds) || economicHash([...reserve.resourceIds].sort()) !== economicHash([...enrolled.resourceIds].sort()) ||
        Date.parse(reserve.reservedAt) < Date.parse(field.cashFrom) || Date.parse(reserve.reservedAt) > consumed ||
        approved < from || approved > consumed || consumed > observedAt || consumed > Date.parse(right.validUntil) ||
        (right.revokedAt !== null && consumed >= Date.parse(right.revokedAt)) ||
        consumed > Date.parse(deadlines.get(id) ?? '')) issues.add('FIELD_AUTHORIZED_RESERVATION_UNPROVEN');
  }
  return [...issues];
}

export function checkFieldCosts(field: FieldEnrollment, costs: FieldCosts | undefined, assessed: AssessedFieldEvidence,
  events: readonly { id: string; at: string; kind: string; amountMinor: string }[],
  periodStartAt: string, periodEndAt: string, tailEnd: string, exactMinor: (dollars: string) => bigint | null) {
  if (!costs) return { issues: ['FIELD_COMPLETE_COST_LEDGER_REQUIRED'], extraMinor: null };
  const issues = new Set<string>(), cash = new Map(events.map(event => [event.id, event]));
  const byLine = new Map(assessed.costLines.map(line => [line.lineId, line]));
  const claimedLines = new Set<string>(), payments = new Map<string, bigint>();
  const caseIds = new Set(field.cases.map(item => item.interventionId));
  const displaced = new Set<string>(), units = new Set(field.cases.map(item => item.canonicalUnitId));
  const from = Date.parse(field.cashFrom), start = Date.parse(periodStartAt);
  const end = Date.parse(periodEndAt), until = Date.parse(tailEnd);
  let extra = 0n;
  if (!unique(costs.entries.map(row => row.canonicalId)) || byLine.size !== assessed.costLines.length ||
      !unique(assessed.costLines.map(line => line.canonicalObjectId))) issues.add('FIELD_DUPLICATE_COST_CLAIM');
  for (const row of costs.entries) {
    const incurred = Date.parse(row.incurredAt), charge = BigInt(row.chargeMinor);
    if (incurred < from || incurred >= until || (row.phase === 'PREDECESSOR' && incurred >= start) ||
        (row.phase === 'TAIL' && incurred < end) || (row.caseId !== null && !caseIds.has(row.caseId)) ||
        (row.phase === 'OFFERED' && row.caseId === null)) issues.add('FIELD_COST_OUTSIDE_REGISTERED_PERIMETER');
    if (row.displacedUnitId) {
      // A foregone opportunity reduces net value once, with no cash payment
      // or payable. An already enrolled loser cannot be charged again.
      if (units.has(row.displacedUnitId) || displaced.has(row.displacedUnitId) ||
          row.payments.length || row.payableAtTailMinor !== '0' || row.recognizedLineId !== null) {
        issues.add('FIELD_DUPLICATE_OR_PAID_DISPLACEMENT');
      }
      displaced.add(row.displacedUnitId);
      extra += charge;
      continue;
    }
    let paid = 0n;
    for (const entry of row.payments) {
      const event = cash.get(entry.eventId), amount = BigInt(entry.amountMinor);
      const allocated = (payments.get(entry.eventId) ?? 0n) + amount;
      if (!event || event.kind !== 'OPERATING' || allocated > -BigInt(event.amountMinor)) {
        issues.add('FIELD_COST_PAYMENT_NOT_RECONCILED');
      }
      payments.set(entry.eventId, allocated);
      paid += amount;
    }
    if (paid + BigInt(row.payableAtTailMinor) !== charge || !unique(row.payments.map(payment => payment.eventId))) {
      issues.add('FIELD_COST_PAYMENT_OR_LIABILITY_INCOMPLETE');
    }
    let recognized = 0n;
    if (row.recognizedLineId !== null) {
      const line = byLine.get(row.recognizedLineId);
      const minor = line && exactMinor(line.amount.lower);
      if (!line || line.canonicalObjectId !== row.canonicalId || line.interventionId !== row.caseId ||
          minor === null || minor === undefined || minor < 0n ||
          minor !== exactMinor(line.amount.upper) || minor > charge || claimedLines.has(row.recognizedLineId)) {
        issues.add('FIELD_COST_RECOGNITION_NOT_RECONCILED');
      } else {
        recognized = minor;
      }
      claimedLines.add(row.recognizedLineId);
    }
    extra += charge - recognized;
  }
  if (claimedLines.size !== byLine.size) issues.add('FIELD_COST_RECOGNITION_NOT_RECONCILED');
  return { issues: [...issues], extraMinor: issues.size ? null : extra };
}

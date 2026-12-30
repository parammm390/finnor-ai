/** Durable S7 owner for the 12-month founder's field-test attribution ledger.
 * Persists append-only pre-intervention intended actions, intervention deltas,
 * authorizations, execution outcomes, restatements, and dual-ledger
 * reconciliations in finnor_os.s7_economic_records with tenant/principal
 * isolation and preimage verification. Never grants execution authority. */
import { ZodError } from 'zod';
import { readableEmployeeWorkIds } from '../../db';
import type { EconomicRef } from '../../shared-types/src/economic-attribution';
import type {
  FieldTestAccountingLine,
  FieldTestAuthorization,
  FieldTestCounterfactualEstimate,
  FieldTestExecutionOutcome,
  FieldTestIntendedAction,
  FieldTestInterventionChange,
  FieldTestMandate,
  FieldTestOpportunityItem,
  FieldTestRestatementNotice,
  FieldTestReconciliationResult,
  FieldTestValueProjection,
  PriceLeakageClose,
  PriceLeakageValidation,
} from '../../shared-types/src/field-test-attribution';
import {
  collectEconomicRefs,
  EconomicContractError,
  economicHash,
} from '../../epistemic-runtime/src/economic-attribution';
import {
  fieldCorrectionProblem,
  parseFieldTestAccountingLine,
  parseFieldTestAuthorization,
  parseFieldTestExecutionOutcome,
  parseFieldTestIntendedAction,
  parseFieldTestInterventionChange,
  parseFieldTestMandate,
  parseFieldTestRestatementNotice,
  parsePriceLeakageClose,
  parsePriceLeakageValidation,
  reconcileFieldTestAttribution,
} from '../../epistemic-runtime/src/field-test-attribution';
import {
  priceLeakageComparisonClaim,
  priceLeakageEstimateClaim,
  priceLeakageFinanceClaim,
  priceLeakagePostingClaim,
  priceLeakageValidationClaim,
} from '../../epistemic-runtime/src/price-leakage';
import { economicSourceContent, resolveEconomicSourceCut } from './enterprise-economic-attribution';
import { LedgerFault } from '../../governed-execution/src/protocol';
import { readProtectedFieldSupplierPosting } from './enterprise-supplier-credit-posting';
import { programmePlan, netProfitPlan, ownerProgress, exactUsdMinor, conservativeUsdMinorBounds } from '../../epistemic-runtime/src/field-programme';
import type { AssessedFieldEvidence } from '../../epistemic-runtime/src/field-programme-evidence';
import {
  economicActor,
  listStoredEconomicHistory,
  persistEconomicRecord,
  readEconomicReplay,
  readStoredEconomicRecord,
  type EconomicRecordKind,
} from './economic-store';
import type { PeMutationContext } from './types';

const fail = (code: string): never => {
  throw new EconomicContractError(code);
};

const priceSourceScope = (mandate: FieldTestMandate, rightsRef: string) => mandate.priceLeakagePilot ? {
  issuers: new Map(mandate.priceLeakagePilot.sourceIssuers.map((entry) => [entry.owner, entry.principalId])),
  rightsRef,
} : undefined;

function mergeByKey<T>(
  stored: readonly T[],
  submitted: readonly T[],
  keyOf: (item: T) => string,
  duplicateLabel: string,
): T[] {
  const merged = new Map<string, T>();
  for (const item of stored) {
    merged.set(keyOf(item), item);
  }
  const seenSubmitted = new Set<string>();
  for (const item of submitted) {
    const k = keyOf(item);
    if (seenSubmitted.has(k)) {
      fail(`DUPLICATE_${duplicateLabel}`);
    }
    seenSubmitted.add(k);
    merged.set(k, item);
  }
  return [...merged.values()];
}

export type FieldTestEntryKind =
  | 'INTENDED_ACTION'
  | 'PRICE_LEAKAGE_VALIDATION'
  | 'INTERVENTION_CHANGE'
  | 'AUTHORIZATION'
  | 'EXECUTION_OUTCOME'
  | 'ACCOUNTING_LINE'
  | 'INCREMENTAL_COST'
  | 'RESTATEMENT'
  | 'INVALIDATION';

const ENTRY_TO_ECONOMIC_KIND: Record<FieldTestEntryKind, EconomicRecordKind> = {
  INTENDED_ACTION: 'SOURCE',
  PRICE_LEAKAGE_VALIDATION: 'SOURCE',
  INTERVENTION_CHANGE: 'ASSIGNMENT',
  AUTHORIZATION: 'EXPOSURE',
  EXECUTION_OUTCOME: 'MEASUREMENT',
  ACCOUNTING_LINE: 'MEASUREMENT',
  INCREMENTAL_COST: 'COST',
  RESTATEMENT: 'CORRECTION',
  INVALIDATION: 'INVALIDATION',
};

function parseEntry(kind: FieldTestEntryKind, entry: unknown) {
  switch (kind) {
    case 'INTENDED_ACTION':
      return parseFieldTestIntendedAction(entry);
    case 'PRICE_LEAKAGE_VALIDATION':
      return parsePriceLeakageValidation(entry);
    case 'INTERVENTION_CHANGE':
      return parseFieldTestInterventionChange(entry);
    case 'AUTHORIZATION':
      return parseFieldTestAuthorization(entry);
    case 'EXECUTION_OUTCOME':
      return parseFieldTestExecutionOutcome(entry);
    case 'ACCOUNTING_LINE':
    case 'INCREMENTAL_COST':
      return parseFieldTestAccountingLine(entry);
    case 'RESTATEMENT':
    case 'INVALIDATION':
      return parseFieldTestRestatementNotice(entry);
  }
}

async function requireSupplierWork(ctx: PeMutationContext, mandate: FieldTestMandate) {
  const workIds = [...new Set(mandate.priceLeakagePilot?.eligibleLines.flatMap((v) => v.supplierCredit ? [v.supplierCredit.workId] : []))];
  for (let i = 0; i < workIds.length; i += 100) {
    const ids = workIds.slice(i, i + 100);
    const visible = await readableEmployeeWorkIds(ctx.auth.tenantId, ids, economicActor(ctx));
    if (visible.length !== ids.length) throw new LedgerFault(404, 'ECONOMIC_CONTEXT_UNAVAILABLE');
  }
}

export async function registerEnterpriseFieldTestMandate(
  ctx: PeMutationContext,
  input: {
    mandate: unknown;
    rightsRef: string;
    idempotencyKey?: string;
    mode?: 'PROSPECTIVE' | 'RETROSPECTIVE';
  },
) {
  const mandate = parseFieldTestMandate(input.mandate);
  const mode = input.mode ?? 'PROSPECTIVE';
  if (mandate.priceLeakagePilot && mode !== 'PROSPECTIVE')
    fail('PRICE_PILOT_REQUIRES_PROSPECTIVE_REGISTRATION');
  await requireSupplierWork(ctx, mandate);
  const key = input.idempotencyKey ?? mandate.key;
  const semanticRequestDigest = economicHash({
    mandate,
    mode,
    rightsRef: input.rightsRef,
  });

  const replay = await readEconomicReplay(
    ctx,
    'PREREGISTRATION',
    key,
    semanticRequestDigest,
  );
  if (replay) return { ...replay.record, semanticReplay: replay.semanticReplay };

  const deps = collectEconomicRefs(mandate);
  const cut = await resolveEconomicSourceCut(ctx, deps, undefined, priceSourceScope(mandate, input.rightsRef));
  const persisted = await persistEconomicRecord(ctx, {
    kind: 'PREREGISTRATION',
    ...(mode === 'PROSPECTIVE' ? { freezeBefore: mandate.periodStartAt } : {}),
    payload: {
      mandate,
      mode,
      sourceCut: cut.evidence,
      fieldGateStatus: 'OPEN',
    },
    rightsRef: input.rightsRef,
    idempotencyKey: key,
    semanticRequestDigest,
    validAt: mandate.registeredAt,
    horizon: 'H1',
    uncertainty: 'FIELD_GATE_OPEN_PENDING_INDEPENDENT_EVIDENCE',
    dependencies: deps,
  });
  return { ...persisted.record, semanticReplay: persisted.semanticReplay };
}

export async function appendEnterpriseFieldTestEntry(
  ctx: PeMutationContext,
  input: {
    mandateRecordId: string;
    entryKind: FieldTestEntryKind;
    entry: unknown;
    validAt: string;
    revisionOf?: string;
    idempotencyKey: string;
  },
) {
  const parsed = parseEntry(input.entryKind, input.entry);
  const economicKind = ENTRY_TO_ECONOMIC_KIND[input.entryKind];
  const semanticRequestDigest = economicHash({
    mandateRecordId: input.mandateRecordId,
    entryKind: input.entryKind,
    entry: parsed,
    validAt: input.validAt,
    revisionOf: input.revisionOf ?? null,
  });

  const mandateRecord = await readStoredEconomicRecord(ctx, input.mandateRecordId);
  if (
    mandateRecord.kind !== 'PREREGISTRATION' ||
    (mandateRecord.payload.mandate as any)?.schema !== 'finnor.field-test-mandate.v1'
  ) {
    fail('FIELD_TEST_MANDATE_REQUIRED');
  }

  const deps = collectEconomicRefs(parsed);
  const mandate = parseFieldTestMandate(mandateRecord.payload.mandate);
  await requireSupplierWork(ctx, mandate);
  const replay = await readEconomicReplay(
    ctx,
    economicKind,
    input.idempotencyKey,
    semanticRequestDigest,
  );
  if (replay) return { ...replay.record, semanticReplay: replay.semanticReplay };
  const pilot = mandate.priceLeakagePilot;
  if (input.entryKind === 'PRICE_LEAKAGE_VALIDATION' && !pilot)
    fail('PRICE_PILOT_REQUIRED');
  if (pilot && 'interventionId' in parsed && parsed.interventionId !== null &&
      !pilot.eligibleLines.some((line) => line.interventionId === parsed.interventionId))
    fail('PRICE_CASE_NOT_ENROLLED');
  if (pilot && input.entryKind === 'INTERVENTION_CHANGE' && input.revisionOf) {
    const parent = await readStoredEconomicRecord(ctx, input.revisionOf);
    if (parent.estimandId !== mandateRecord.ref.id || parent.payload.entryKind !== 'INTERVENTION_CHANGE' ||
        !('interventionId' in parsed) ||
        parseFieldTestInterventionChange(parent.payload.entry).interventionId !== parsed.interventionId)
      fail('PRICE_INTERVENTION_CHANGE_HISTORY_CONFLICT');
  }
  if ('expectedBaselineNetProfit' in parsed && parsed.expectedBaselineNetProfit === null &&
      (mandate.counterfactualMethod !== 'OBSERVATIONAL_UNIDENTIFIED' ||
       !pilot?.eligibleLines.some((v) => v.supplierCredit && v.interventionId === parsed.interventionId)))
    fail('FIELD_TEST_BASELINE_REQUIRED');
  if ('priceLeakageBasis' in parsed && parsed.priceLeakageBasis?.supplierCredit &&
      !pilot?.eligibleLines.some((v) => v.supplierCredit && v.interventionId === parsed.interventionId))
    fail('SUPPLIER_FINANCE_ENROLMENT_REQUIRED');
  const freezeBefore = pilot && input.entryKind === 'INTENDED_ACTION' ? mandate.periodStartAt : undefined;
  if (freezeBefore && 'registeredAt' in parsed && Date.parse(parsed.registeredAt) >= Date.parse(freezeBefore))
    fail('PRICE_INTENDED_ACTION_REGISTRATION_LATE');
  const persisted = await persistEconomicRecord(ctx, {
    kind: economicKind,
    ...(freezeBefore ? {freezeBefore} : {}),
    semanticRequestDigest,
    payload: {
      entryKind: input.entryKind,
      entry: parsed,
      physicalCompletionGranted: false,
      economicCreditGranted: false,
    },
    rightsRef: String(mandateRecord.event.rightsRef),
    idempotencyKey: input.idempotencyKey,
    estimandId: mandateRecord.ref.id,
    ...(input.revisionOf ? { revisionOf: input.revisionOf } : {}),
    validAt: input.validAt,
    horizon: 'H1',
    uncertainty: 'FIELD_GATE_OPEN_PENDING_INDEPENDENT_EVIDENCE',
    dependencies: [mandateRecord.ref, ...deps],
  });
  return { ...persisted.record, semanticReplay: persisted.semanticReplay };
}

export async function reconcileEnterpriseFieldTestLedger(
  ctx: PeMutationContext,
  input: {
    mandateRecordId: string;
    asOf: string;
    elapsedMonths: number;
    intendedActions: FieldTestIntendedAction[];
    interventionChanges: FieldTestInterventionChange[];
    authorizations: FieldTestAuthorization[];
    executionOutcomes: FieldTestExecutionOutcome[];
    accountingLines: FieldTestAccountingLine[];
    counterfactuals: FieldTestCounterfactualEstimate[];
    opportunities: FieldTestOpportunityItem[];
    restatementNotices: FieldTestRestatementNotice[];
    jointReconciliationRef?: EconomicRef | null;
    priorReconciliationId?: string;
    allIncrementalCostsBookedOnce: boolean;
    priceLeakageClose?: PriceLeakageClose;
    idempotencyKey: string;
  },
) {
  const semanticRequestDigest = economicHash(input);
  const mandateRecord = await readStoredEconomicRecord(ctx, input.mandateRecordId);
  if (
    mandateRecord.kind !== 'PREREGISTRATION' ||
    (mandateRecord.payload.mandate as any)?.schema !== 'finnor.field-test-mandate.v1'
  ) {
    fail('FIELD_TEST_MANDATE_REQUIRED');
  }

  const mandate = parseFieldTestMandate(mandateRecord.payload.mandate);
  await requireSupplierWork(ctx, mandate);
  const replay = await readEconomicReplay(
    ctx,
    'ASSESSMENT',
    input.idempotencyKey,
    semanticRequestDigest,
  );
  if (replay) return { ...replay.record, semanticReplay: replay.semanticReplay };
  if (mandate.priceLeakagePilot && [
    input.intendedActions, input.interventionChanges, input.authorizations,
    input.executionOutcomes, input.accountingLines, input.restatementNotices,
  ].some((entries) => entries.length)) fail('PRICE_PILOT_REQUIRES_DURABLE_ENTRIES');
  if (!mandate.priceLeakagePilot && input.priceLeakageClose)
    fail('PRICE_PILOT_REQUIRED');
  const prior = input.priorReconciliationId
    ? await readStoredEconomicRecord(ctx, input.priorReconciliationId)
    : null;
  if (prior && (prior.kind !== 'ASSESSMENT' || prior.estimandId !== mandateRecord.ref.id)) {
    fail('PRIOR_RECONCILIATION_CONTEXT_MISMATCH');
  }

  const history = await listStoredEconomicHistory(ctx, mandateRecord.ref.id);
  const asOfMs = Date.parse(input.asOf);
  const registeredFieldPerimeter = history.records.find(record =>
    record.kind === 'BENCHMARK_REGISTRATION' && record.payload.schema === 'finnor.field-programme-registration.v1' &&
    (record.payload.plan as {field?: unknown} | undefined)?.field);
  const programmeObservation = input.elapsedMonths === 12 && asOfMs === Date.parse(mandate.periodEndAt) &&
    registeredFieldPerimeter?.payload.scope === 'PROTECTED_FIELD_ENDORSEMENTS'
    ? { registrationRef: registeredFieldPerimeter.ref,
        untilExclusiveAt: programmePlan.parse(registeredFieldPerimeter.payload.plan).tailEndExclusiveAt }
    : undefined;
  const observedThrough = programmeObservation
    ? Math.min(Date.now(), Date.parse(programmeObservation.untilExclusiveAt) - 1) : asOfMs;
  const storedIntended: FieldTestIntendedAction[] = [];
  const storedChanges = new Map<string, {
    change: FieldTestInterventionChange;
    revisionOf: string | null;
    afterAsOf: boolean;
  }>();
  const storedAuths: FieldTestAuthorization[] = [];
  const storedExecs: FieldTestExecutionOutcome[] = [];
  const storedLines: FieldTestAccountingLine[] = [];
  const supplierPostingIds = new Map<string, string>();
  const storedNotices: FieldTestRestatementNotice[] = [];
  const storedValidations: PriceLeakageValidation[] = [];
  const validationKnowledge = new Map<string, number>();

  for (const rec of history.records) {
    const afterAsOf = Number.isFinite(asOfMs) && Date.parse(rec.validAt) > asOfMs;
    if (rec.kind === 'ASSESSMENT' && Array.isArray(rec.payload?.resolvedRestatementNotices)) {
      if (!afterAsOf) {
        for (const resolvedNotice of rec.payload.resolvedRestatementNotices) {
          storedNotices.push(parseFieldTestRestatementNotice(resolvedNotice));
        }
      }
      continue;
    }
    const entryKind = rec.payload?.entryKind as FieldTestEntryKind | undefined;
    const entry = rec.payload?.entry;
    if (!entryKind || !entry) continue;
    switch (entryKind) {
      case 'INTENDED_ACTION':
        if (!afterAsOf) storedIntended.push(parseFieldTestIntendedAction(entry));
        break;
      case 'PRICE_LEAKAGE_VALIDATION':
        if (!afterAsOf) {
          const validation = parsePriceLeakageValidation(entry);
          storedValidations.push(validation);
          validationKnowledge.set(validation.interventionId, Date.parse(rec.knowledgeAt));
        }
        break;
      case 'INTERVENTION_CHANGE':
        if (!afterAsOf || mandate.priceLeakagePilot) {
          storedChanges.set(rec.ref.id, {
            change: parseFieldTestInterventionChange(entry), revisionOf: rec.revisionOf, afterAsOf,
          });
        }
        break;
      case 'AUTHORIZATION':
        if (!afterAsOf) storedAuths.push(parseFieldTestAuthorization(entry));
        break;
      case 'EXECUTION_OUTCOME':
        if (Date.parse(rec.validAt) <= observedThrough) {
          const outcome = parseFieldTestExecutionOutcome(entry);
          if (!programmeObservation || Date.parse(outcome.observedAt) <= observedThrough) storedExecs.push(outcome);
        }
        break;
      case 'ACCOUNTING_LINE':
      case 'INCREMENTAL_COST':
        {
          const line = parseFieldTestAccountingLine(entry);
          storedLines.push(line);
          if (line.priceLeakageBasis?.supplierCredit) supplierPostingIds.set(economicHash(line), rec.ref.id);
        }
        break;
      case 'RESTATEMENT':
      case 'INVALIDATION':
        storedNotices.push(parseFieldTestRestatementNotice(entry));
        break;
    }
  }

  const intendedActions = mergeByKey(storedIntended, input.intendedActions, (a) => a.interventionId, 'INTENDED_ACTION');
  const supersededChanges = new Set<string>();
  if (mandate.priceLeakagePilot) {
    for (const { change, revisionOf, afterAsOf } of storedChanges.values()) {
      if (afterAsOf || !revisionOf) continue;
      if (storedChanges.get(revisionOf)?.change.interventionId !== change.interventionId)
        fail('PRICE_INTERVENTION_CHANGE_HISTORY_CONFLICT');
      supersededChanges.add(revisionOf);
    }
  }
  const activeStoredChanges = Array.from(storedChanges, ([id, record]) =>
    !record.afterAsOf && !supersededChanges.has(id) ? [record.change] : []).flat();
  const interventionChanges = mergeByKey(activeStoredChanges, input.interventionChanges, (c) => c.interventionId, 'INTERVENTION_CHANGE');
  if (mandate.priceLeakagePilot && interventionChanges.length !== activeStoredChanges.length)
    fail('PRICE_INTERVENTION_CHANGE_HISTORY_CONFLICT');
  const authorizations = mergeByKey(storedAuths, input.authorizations, (a) => a.interventionId, 'AUTHORIZATION');
  const executionOutcomes = mergeByKey(storedExecs, input.executionOutcomes, (e) => e.interventionId, 'EXECUTION_OUTCOME');
  const accountingLines = mergeByKey(storedLines, input.accountingLines, (l) => l.lineId, 'ACCOUNTING_LINE');
  const restatementNotices = mergeByKey(storedNotices, input.restatementNotices, (n) => n.noticeId, 'RESTATEMENT_NOTICE');

  const reconciledAt = new Date().toISOString();
  const requestBase = {
    schema: 'finnor.field-test-reconciliation-request.v1' as const,
    tenantId: ctx.auth.tenantId,
    principalId: economicActor(ctx),
    mandate,
    mandateRef: mandateRecord.ref,
    reconciledAt,
    asOf: input.asOf,
    elapsedMonths: input.elapsedMonths,
    intendedActions,
    interventionChanges,
    authorizations,
    executionOutcomes,
    accountingLines,
    counterfactuals: input.counterfactuals,
    opportunities: input.opportunities,
    restatementNotices,
    jointReconciliationRef: input.jointReconciliationRef ?? null,
    priorReconciliationRef: prior?.ref ?? null,
    allIncrementalCostsBookedOnce: input.allIncrementalCostsBookedOnce,
    ...(mandate.priceLeakagePilot ? {priceLeakage: {
      validations: storedValidations,
      close: input.priceLeakageClose ? parsePriceLeakageClose(input.priceLeakageClose) : null,
      completeHistory: history.complete,
      ...(programmeObservation ? { observation: programmeObservation } : {}),
    }} : {}),
  };

  const refs = collectEconomicRefs(requestBase);
  const cut = await resolveEconomicSourceCut(ctx, refs, undefined, priceSourceScope(mandate, String(mandateRecord.event.rightsRef)));
  if (requestBase.priceLeakage && mandate.priceLeakagePilot) {
    const mark = (ref: EconomicRef, claim: unknown, signer?: EconomicRef, before?: number) => {
      const readback = cut.readbacks.get(ref.id);
      const subject = signer && cut.readbacks.get(signer.id);
      const content = economicSourceContent(readback);
      if (!readback || !content?.claim || economicHash(content.claim) !== economicHash(claim) ||
          (signer && (!subject || subject.receipt.principalId !== readback.receipt.principalId)) ||
          (before !== undefined && Date.parse(readback.receipt.appendAt) >= before)) {
        const item = cut.evidence.find((v) => economicHash(v.ref) === economicHash(ref));
        if (item) item.status = 'UNVERIFIED';
      }
    };
    mark(mandate.comparatorProtocolRef, {
      schema: 'finnor.price-leakage-protocol.v1',
      reportingEntityId: mandate.reportingEntityId,
      periodStartAt: mandate.periodStartAt,
      periodEndAt: mandate.periodEndAt,
      method: mandate.counterfactualMethod,
      populationRef: mandate.eligiblePopulationRef,
      decisionRuleRef: mandate.priceLeakagePilot.decisionRuleRef,
      eligibleLines: mandate.priceLeakagePilot.eligibleLines,
    }, mandate.independentCausalReviewerRef, Date.parse(mandate.periodStartAt));
    const decisions = new Map(interventionChanges.map((entry) => [entry.interventionId, Date.parse(entry.changedAt)]));
    for (const validation of storedValidations) {
      const before = decisions.get(validation.interventionId);
      mark(validation.reviewerRef, priceLeakageValidationClaim(requestBase, validation), undefined, before);
      if (before !== undefined && (validationKnowledge.get(validation.interventionId) ?? Infinity) >= before)
        fail('PRICE_VALIDATION_NOT_RECORDED_BEFORE_DECISION');
    }
    for (const line of accountingLines) mark(line.sourceRef, priceLeakagePostingClaim(mandateRecord.ref, line));
    for (const opportunity of input.opportunities) {
      if (opportunity.estimateRef) mark(opportunity.estimateRef, priceLeakageEstimateClaim(mandateRecord.ref, opportunity));
    }
    for (const {signedAuthorizationRef, ...authorization} of authorizations) {
      mark(signedAuthorizationRef, {schema: 'finnor.price-leakage-authorization.v1', mandateRef: mandateRecord.ref, authorization});
    }
    for (const {providerReadbackRef, manualAttestationRef: _, ...outcome} of executionOutcomes) {
      if (providerReadbackRef) mark(providerReadbackRef, {
        schema: 'finnor.price-leakage-destination-readback.v1', mandateRef: mandateRecord.ref,
        destinationRef: mandate.priceLeakagePilot?.ledgerDestinationRef, outcome,
      });
    }
    const close = requestBase.priceLeakage.close;
    if (close) {
      mark(close.financeSignoffRef, priceLeakageFinanceClaim(requestBase), mandate.independentFinanceReviewerRef);
      if (close.comparisonRef)
        mark(close.comparisonRef, priceLeakageComparisonClaim(requestBase), mandate.independentCausalReviewerRef);
    }
  }
  const protectedSupplierLines = new Set<string>();
  const supplierPostings: NonNullable<AssessedFieldEvidence['supplierPostings']> = [];
  if (input.priceLeakageClose && registeredFieldPerimeter?.payload.scope === 'PROTECTED_FIELD_ENDORSEMENTS' &&
      supplierPostingIds.size) {
    for (const line of accountingLines) {
      const supplier = line.priceLeakageBasis?.supplierCredit;
      const enrolled = mandate.priceLeakagePilot?.eligibleLines.find(row => row.interventionId === line.interventionId);
      if (!supplier || !enrolled?.supplierCredit || Date.parse(line.accrualAt) > asOfMs) continue;
      const digest = economicHash(line);
      const id = supplierPostingIds.get(digest);
      if (!id) continue;
      const query = { id, workId: enrolled.supplierCredit.workId, effectId: supplier.effectId };
      try {
        const posting = await readProtectedFieldSupplierPosting(ctx, query);
        if (posting.interventionId === line.interventionId) {
          protectedSupplierLines.add(digest);
          supplierPostings.push({ ...query, receiptDigest: posting.settlementReceiptDigest });
        }
      } catch (error) {
        if (!(error instanceof LedgerFault) || ![404, 409].includes(error.status)) throw error;
      }
    }
  }
  const request = { ...requestBase, evidence: cut.evidence };
  const reconciliation = protectedSupplierLines.size
    ? reconcileFieldTestAttribution(request, protectedSupplierLines)
    : reconcileFieldTestAttribution(request);

  // Stage 4 must join its independent cash and destination cuts to the
  // records actually used by this assessment, including unsuccessful cases.
  let assessmentEvidence: AssessedFieldEvidence | undefined;
  if (registeredFieldPerimeter) {
    const supersededAtCut = new Set(accountingLines.filter(line => line.supersedesLineId !== null &&
      Date.parse(line.accrualAt) <= asOfMs).map(line => line.supersedesLineId));
    assessmentEvidence = {
      ...(programmeObservation ? { observation: programmeObservation } : {}),
      intendedActions: intendedActions.map(({ interventionId, intendedActionDigest }) => ({ interventionId, intendedActionDigest })),
      outcomes: executionOutcomes,
      authorizations,
      supplierPostings,
      realizedLines: accountingLines.filter(line => !supersededAtCut.has(line.lineId) &&
        (line.priceLeakageBasis?.kind === 'POSTING' || line.priceLeakageBasis?.kind === 'REVERSAL')),
      costLines: accountingLines.filter(line => Date.parse(line.accrualAt) <= asOfMs && !supersededAtCut.has(line.lineId) &&
        (line.recognitionClass === 'INCREMENTAL_COST' || line.recognitionClass === 'REALIZED_RESTRUCTURING_COST')),
    };
  }

  // Keep a locator, never caller-supplied operating money. Only a close the
  // normal S7 join actually authenticated may point at supplementary evidence.
  const signoff = requestBase.priceLeakage?.close?.financeSignoffRef;
  const witness = signoff && cut.evidence.find(row => row.ref.id === signoff.id && economicHash(row.ref) === economicHash(signoff));
  const authenticated = signoff && signoff.owner==='FINANCIAL_SOURCE' && witness?.status === 'RESOLVED_AUTHENTICATED' && witness.signatureVerified &&
    witness.independent && witness.protectedReceiptRef && witness.sourceOrigin === 'FIELD' &&
    witness.protectionDomain === 'REVIEWED_PROTECTED_DOMAIN' && witness.tenantId === ctx.auth.tenantId &&
    Date.parse(witness.knowledgeAt)>=asOfMs && Date.parse(witness.knowledgeAt)<=Date.now()
    ? {ref:signoff,claimDigest:economicHash(priceLeakageFinanceClaim(requestBase))} : null;
  const body = authenticated && economicSourceContent(cut.readbacks.get(authenticated.ref.id));
  const operatingClose = body?.operating ? authenticated : null;
  const forecast = netProfitPlan.safeParse(body?.netProfitPlan);
  const target = mandate.currency==='USD' ? exactUsdMinor(mandate.targetAdditionalNetProfit) : null;
  const plan = forecast.success && forecast.data.closeDigest===authenticated?.claimDigest &&
    forecast.data.asOf===input.asOf && asOfMs>=Date.parse(mandate.periodStartAt) &&
    (asOfMs<Date.parse(mandate.periodEndAt) || forecast.data.remainingMinor==='0') ? forecast.data : null;
  const audit = reconciliation.fieldAttributionLedger;
  const enrolled = plan && authenticated && history.complete && mandate.priceLeakagePilot ?
    await (await import('./enterprise-field-programme')).frozenFieldRoster(ctx,mandateRecord.ref,mandate,
      mandateRecord.event.rightsRef) : null;
  const supported = enrolled && audit.interventions.length===enrolled.size &&
    new Set(audit.interventions.map(row=>row.interventionId)).size===enrolled.size &&
    audit.interventions.every(row=>enrolled.get(row.interventionId)===row.unitId) &&
    reconciliation.priceLeakage?.completeEligibleCohort &&
    reconciliation.priceLeakage.financeRecognized && reconciliation.fieldGate.independentFieldEvidenceEstablished &&
    reconciliation.fieldGate.blockingReasons.every(reason=>reason==='ATTRIBUTABLE_LOWER_BOUND_BELOW_REGISTERED_TARGET' ||
      reason==='ATTRIBUTABLE_LOWER_BOUND_BELOW_200M_TARGET') &&
    audit.completeCosts && audit.claimCurrent && !audit.overlappingExposureUnitIds.length &&
    audit.causalIdentification==='DESIGN_BASED_CONDITIONAL' && audit.attributableNetProfitAfterCosts
    ? conservativeUsdMinorBounds(audit.attributableNetProfitAfterCosts)?.lower??null : null;
  // Historical statement only. Later notices must be resolved by the
  // current-value owner. This close carries no independent bank comparison.
  const progress = authenticated && target!==null && plan ? {
    asOf:input.asOf, basis:'HISTORICAL_RECONCILIATION', financeRef:authenticated.ref,
    ...ownerProgress(target,plan,supported,null,null),
  } : null;
  const resolvedRestatementNotices = restatementNotices.filter(
    (n) => n.resolvedByReconciliationRef !== null,
  );
  await requireSupplierWork(ctx, mandate);
  const persisted = await persistEconomicRecord(ctx, {
    kind: 'ASSESSMENT',
    semanticRequestDigest,
    payload: {
      reconciliation,
      sourceCut: cut.evidence,
      fieldGateStatus: reconciliation.fieldGate.status,
      resolvedRestatementNotices,
      historyKnowledgeAt: history.knowledgeAt,
      historyComplete: history.complete,
      ...(operatingClose && {operatingClose}),
      ...(progress && {ownerProgress:progress}),
      ...(assessmentEvidence ? {assessmentEvidence} : {}),
    },
    rightsRef: String(mandateRecord.event.rightsRef),
    idempotencyKey: input.idempotencyKey,
    estimandId: mandateRecord.ref.id,
    ...(prior ? { revisionOf: prior.ref.id } : {}),
    validAt: input.asOf,
    horizon: reconciliation.fieldGate.status === 'CLOSED' ? 'H2' : 'H1',
    uncertainty:
      reconciliation.fieldGate.status === 'CLOSED'
        ? 'INDEPENDENT_FIELD_EVIDENCE_SUPPORTED'
        : 'FIELD_GATE_OPEN_PENDING_INDEPENDENT_EVIDENCE',
    dependencies: [mandateRecord.ref, ...refs.filter((r) => r.id !== mandateRecord.ref.id)],
  });
  return { ...persisted.record, semanticReplay: persisted.semanticReplay };
}

export const readEnterpriseFieldTestLedgerHistory = async (
  ctx: PeMutationContext,
  input: { mandateRecordId: string; knowledgeAt?: string },
) => {
  const mandate = await readStoredEconomicRecord(ctx,input.mandateRecordId);
  if (mandate.kind!=='PREREGISTRATION') throw new LedgerFault(404,'ECONOMIC_CONTEXT_UNAVAILABLE');
  await requireSupplierWork(ctx,parseFieldTestMandate(mandate.payload.mandate));
  return listStoredEconomicHistory(ctx, input.mandateRecordId, input.knowledgeAt);
};

export async function readEnterpriseFieldTestValue(
  ctx: PeMutationContext,
  id: string,
): Promise<FieldTestValueProjection> {
  const record = await readStoredEconomicRecord(ctx, id);
  const value = record.payload.reconciliation as FieldTestReconciliationResult | undefined;
  if (record.kind !== 'ASSESSMENT' || !record.estimandId ||
      value?.schema !== 'finnor.field-test-reconciliation.v1' || !value.priceLeakage ||
      typeof record.payload.historyKnowledgeAt !== 'string') throw new LedgerFault(404, 'ECONOMIC_CONTEXT_UNAVAILABLE');
  const history = await listStoredEconomicHistory(ctx, record.estimandId, undefined, record.payload.historyKnowledgeAt);
  const original=history.records.find(entry=>entry.kind==='PREREGISTRATION' && entry.ref.id===record.estimandId);
  if (original) await requireSupplierWork(ctx,parseFieldTestMandate(original.payload.mandate));
  const assessed=record.payload.assessmentEvidence as AssessedFieldEvidence|undefined;
  // A historical line may predate the current decoder. Keep the
  // assessment readable, but withhold both amounts until reconciliation.
  // Scope checks and supplier reads must still run and propagate denials.
  const lines: FieldTestAccountingLine[] = [];
  let malformed = false;
  for (const { payload } of history.records) {
    if (payload.entryKind !== 'ACCOUNTING_LINE' && payload.entryKind !== 'INCREMENTAL_COST') continue;
    try {
      lines.push(parseFieldTestAccountingLine(payload.entry));
    } catch (error) {
      if (!(error instanceof ZodError)) throw error;
      malformed = true;
    }
  }
  const problem = fieldCorrectionProblem(lines, Date.parse(value.asOf));
  let stale = malformed || !!problem || !history.complete || history.hasFieldTestEntriesCommittedAfterCut ||
    history.records.some(entry=>entry.kind==='ASSESSMENT' && entry.ref.id!==id &&
      Date.parse(entry.knowledgeAt)>=Date.parse(record.knowledgeAt));
  for (const posted of assessed?.supplierPostings ?? []) {
    try {
      const current = await readProtectedFieldSupplierPosting(ctx,posted);
      if (current.settlementReceiptDigest!==posted.receiptDigest) stale=true;
    } catch (error) {
      if (!(error instanceof LedgerFault) || error.status!==409) throw error;
      stale=true;
    }
  }
  const { programmeOpportunityLedger: opportunities, fieldAttributionLedger: ledger, priceLeakage } = value;
  return {
    schema: 'finnor.field-test-value-projection.v1',
    assessmentRef: record.ref,
    reportingEntityId: value.reportingEntityId,
    currency: value.currency,
    asOf: value.asOf,
    status: stale ? 'RECONCILIATION_REQUIRED' : 'AS_RECONCILED',
    estimated: {pending: opportunities.pending, headedForRealization: opportunities.headedForRealization},
    recognized: !stale && priceLeakage.financeRecognized ? ledger.recognizedNetProfitAfterCosts : null,
    attributed: stale ? null : ledger.attributableNetProfitAfterCosts,
    comparison: priceLeakage.comparison,
    cases: priceLeakage.cases,
    gapReasons: [
      ...value.reasons,
      ...(malformed ? ['INVALID_ACCOUNTING_LINE'] : []),
      ...(problem ? [problem] : []),
      ...(stale ? ['PRICE_RECONCILIATION_HISTORY_CHANGED'] : []),
    ],
  };
}

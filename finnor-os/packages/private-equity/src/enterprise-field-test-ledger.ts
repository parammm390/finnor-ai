/** Durable S7 owner for the 12-month founder's field-test attribution ledger.
 * Persists append-only pre-intervention intended actions, intervention deltas,
 * authorizations, execution outcomes, restatements, and dual-ledger
 * reconciliations in finnor_os.s7_economic_records with tenant/principal
 * isolation and preimage verification. Never grants execution authority. */
import type { EconomicRef } from '../../shared-types/src/economic-attribution';
import type {
  FieldTestAccountingLine,
  FieldTestAuthorization,
  FieldTestCounterfactualEstimate,
  FieldTestExecutionOutcome,
  FieldTestIntendedAction,
  FieldTestInterventionChange,
  FieldTestOpportunityItem,
  FieldTestRestatementNotice,
} from '../../shared-types/src/field-test-attribution';
import {
  collectEconomicRefs,
  EconomicContractError,
  economicHash,
} from '../../epistemic-runtime/src/economic-attribution';
import {
  parseFieldTestAccountingLine,
  parseFieldTestAuthorization,
  parseFieldTestExecutionOutcome,
  parseFieldTestIntendedAction,
  parseFieldTestInterventionChange,
  parseFieldTestMandate,
  parseFieldTestRestatementNotice,
  reconcileFieldTestAttribution,
} from '../../epistemic-runtime/src/field-test-attribution';
import { resolveEconomicSourceCut } from './enterprise-economic-attribution';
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
  | 'INTERVENTION_CHANGE'
  | 'AUTHORIZATION'
  | 'EXECUTION_OUTCOME'
  | 'ACCOUNTING_LINE'
  | 'INCREMENTAL_COST'
  | 'RESTATEMENT'
  | 'INVALIDATION';

const ENTRY_TO_ECONOMIC_KIND: Record<FieldTestEntryKind, EconomicRecordKind> = {
  INTENDED_ACTION: 'SOURCE',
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
  const cut = await resolveEconomicSourceCut(ctx, deps);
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

  const replay = await readEconomicReplay(
    ctx,
    economicKind,
    input.idempotencyKey,
    semanticRequestDigest,
  );
  if (replay) return { ...replay.record, semanticReplay: replay.semanticReplay };

  const mandateRecord = await readStoredEconomicRecord(ctx, input.mandateRecordId);
  if (
    mandateRecord.kind !== 'PREREGISTRATION' ||
    (mandateRecord.payload.mandate as any)?.schema !== 'finnor.field-test-mandate.v1'
  ) {
    fail('FIELD_TEST_MANDATE_REQUIRED');
  }

  const deps = collectEconomicRefs(parsed);
  const persisted = await persistEconomicRecord(ctx, {
    kind: economicKind,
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
    idempotencyKey: string;
  },
) {
  const semanticRequestDigest = economicHash(input);
  const replay = await readEconomicReplay(
    ctx,
    'ASSESSMENT',
    input.idempotencyKey,
    semanticRequestDigest,
  );
  if (replay) return { ...replay.record, semanticReplay: replay.semanticReplay };

  const mandateRecord = await readStoredEconomicRecord(ctx, input.mandateRecordId);
  if (
    mandateRecord.kind !== 'PREREGISTRATION' ||
    (mandateRecord.payload.mandate as any)?.schema !== 'finnor.field-test-mandate.v1'
  ) {
    fail('FIELD_TEST_MANDATE_REQUIRED');
  }

  const mandate = parseFieldTestMandate(mandateRecord.payload.mandate);
  const prior = input.priorReconciliationId
    ? await readStoredEconomicRecord(ctx, input.priorReconciliationId)
    : null;
  if (prior && (prior.kind !== 'ASSESSMENT' || prior.estimandId !== mandateRecord.ref.id)) {
    fail('PRIOR_RECONCILIATION_CONTEXT_MISMATCH');
  }

  const history = await listStoredEconomicHistory(ctx, mandateRecord.ref.id);
  const asOfMs = Date.parse(input.asOf);
  const storedIntended: FieldTestIntendedAction[] = [];
  const storedChanges: FieldTestInterventionChange[] = [];
  const storedAuths: FieldTestAuthorization[] = [];
  const storedExecs: FieldTestExecutionOutcome[] = [];
  const storedLines: FieldTestAccountingLine[] = [];
  const storedNotices: FieldTestRestatementNotice[] = [];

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
      case 'INTERVENTION_CHANGE':
        if (!afterAsOf) storedChanges.push(parseFieldTestInterventionChange(entry));
        break;
      case 'AUTHORIZATION':
        if (!afterAsOf) storedAuths.push(parseFieldTestAuthorization(entry));
        break;
      case 'EXECUTION_OUTCOME':
        if (!afterAsOf) storedExecs.push(parseFieldTestExecutionOutcome(entry));
        break;
      case 'ACCOUNTING_LINE':
      case 'INCREMENTAL_COST':
        if (!afterAsOf) storedLines.push(parseFieldTestAccountingLine(entry));
        break;
      case 'RESTATEMENT':
      case 'INVALIDATION':
        storedNotices.push(parseFieldTestRestatementNotice(entry));
        break;
    }
  }

  const intendedActions = mergeByKey(storedIntended, input.intendedActions, (a) => a.interventionId, 'INTENDED_ACTION');
  const interventionChanges = mergeByKey(storedChanges, input.interventionChanges, (c) => c.interventionId, 'INTERVENTION_CHANGE');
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
  };

  const refs = collectEconomicRefs(requestBase);
  const cut = await resolveEconomicSourceCut(ctx, refs);
  const reconciliation = reconcileFieldTestAttribution({
    ...requestBase,
    evidence: cut.evidence,
  });

  const resolvedRestatementNotices = restatementNotices.filter(
    (n) => n.resolvedByReconciliationRef !== null,
  );
  const persisted = await persistEconomicRecord(ctx, {
    kind: 'ASSESSMENT',
    semanticRequestDigest,
    payload: {
      reconciliation,
      sourceCut: cut.evidence,
      fieldGateStatus: reconciliation.fieldGate.status,
      resolvedRestatementNotices,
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

export const readEnterpriseFieldTestLedgerHistory = (
  ctx: PeMutationContext,
  input: { mandateRecordId: string; knowledgeAt?: string },
) => listStoredEconomicHistory(ctx, input.mandateRecordId, input.knowledgeAt);

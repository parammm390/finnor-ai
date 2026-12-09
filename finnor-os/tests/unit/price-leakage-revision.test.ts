import { describe, expect, it, vi } from 'vitest';
import { appendEnterpriseFieldTestEntry, reconcileEnterpriseFieldTestLedger } from '../../packages/private-equity/src/enterprise-field-test-ledger';
import type { PeMutationContext } from '../../packages/private-equity/src/types';

const { readHistory, readRevision, persist, reconcile } = vi.hoisted(() => ({
  readHistory: vi.fn(), readRevision: vi.fn(),
  persist: vi.fn(async (_ctx: unknown, record: object) => ({record, semanticReplay: false})),
  reconcile: vi.fn(),
}));
const asOf = '2026-01-10T00:00:00.000Z';
const ref = (id: string) => ({owner: 'S7', id, version: 'v1', contentDigest: 'a'.repeat(64)});
const ctx = {auth: {tenantId: 'tenant', userId: 'principal'}} as PeMutationContext;
vi.mock('../../packages/private-equity/src/economic-store', () => ({
  economicActor: () => 'principal',
  readEconomicReplay: async () => null,
  readStoredEconomicRecord: async (_ctx: unknown, id: string) => id === 'mandate' ? ({
    ref: ref('mandate'), kind: 'PREREGISTRATION',
    payload: {mandate: {schema: 'finnor.field-test-mandate.v1'}}, event: {rightsRef: 'rights'},
  }) : readRevision(id),
  listStoredEconomicHistory: readHistory,
  persistEconomicRecord: persist,
}));
vi.mock('../../packages/private-equity/src/enterprise-economic-attribution', () => ({
  resolveEconomicSourceCut: async () => ({evidence: [], readbacks: new Map()}),
  economicSourceContent: () => undefined,
}));
vi.mock('../../packages/epistemic-runtime/src/field-test-attribution', async (actual) => ({
  ...await actual<typeof import('../../packages/epistemic-runtime/src/field-test-attribution')>(),
  parseFieldTestMandate: () => ({
    periodStartAt: '2026-01-01T00:00:00.000Z', comparatorProtocolRef: ref('comparison'),
    priceLeakagePilot: {sourceIssuers: [], eligibleLines: [{interventionId: 'one'}, {interventionId: 'two'}], decisionRuleRef: ref('rule')},
  }),
  reconcileFieldTestAttribution: reconcile,
}));

const entry = (id: string, revisionOf: string | null, validAt = asOf) => ({
  ref: ref(id), revisionOf, validAt, knowledgeAt: asOf,
  payload: {entryKind: 'INTERVENTION_CHANGE', entry: {
    interventionId: 'one', changedAt: validAt, actionChanged: true,
    changedActionSummary: id, changedActionDigest: 'a'.repeat(64),
    deltaFromIntendedSummary: id, exposureUnitIds: ['invoice'], actionBoundsRef: ref('scope'),
  }},
});

const assess = () => reconcileEnterpriseFieldTestLedger(ctx, {
  mandateRecordId: 'mandate', asOf, elapsedMonths: 0,
  intendedActions: [], interventionChanges: [], authorizations: [], executionOutcomes: [],
  accountingLines: [], counterfactuals: [], opportunities: [], restatementNotices: [],
  allIncrementalCostsBookedOnce: false, idempotencyKey: 'assess',
});

describe('S7 price-leakage corrections', () => {
  const appendCorrection = () => appendEnterpriseFieldTestEntry(ctx, {
    mandateRecordId: 'mandate', entryKind: 'INTERVENTION_CHANGE',
    entry: entry('correction', 'original').payload.entry, validAt: asOf,
    revisionOf: 'original', idempotencyKey: 'append-correction',
  });

  it.each([
    ['INTENDED_ACTION', 'one'],
    ['INTERVENTION_CHANGE', 'two'],
  ])('rejects a revision of %s for case %s before persisting it', async (entryKind, interventionId) => {
    const original = entry('original', null);
    readRevision.mockResolvedValue({
      ...original, estimandId: 'mandate',
      payload: {entryKind, entry: {...original.payload.entry, interventionId}},
    });
    persist.mockClear();
    await expect(appendCorrection()).rejects.toThrow('PRICE_INTERVENTION_CHANGE_HISTORY_CONFLICT');
    expect(persist).not.toHaveBeenCalled();
  });

  it('accepts a revision of an intervention change for the same case', async () => {
    readRevision.mockResolvedValue({...entry('original', null), estimandId: 'mandate'});
    await expect(appendCorrection()).resolves.toMatchObject({revisionOf: 'original'});
  });

  it('uses the latest linked correction in the cut while retaining the earlier rows in history', async () => {
    const original = entry('original', null);
    const correction = entry('correction', 'original');
    const future = entry('future-correction', 'correction', '2026-01-11T00:00:00.000Z');
    readHistory.mockResolvedValue({records: [original, correction, future], complete: true, knowledgeAt: asOf});
    reconcile.mockReturnValue({fieldGate: {status: 'OPEN'}});
    await assess();
    expect(reconcile).toHaveBeenLastCalledWith(expect.objectContaining({interventionChanges: [correction.payload.entry]}));
  });

  it.each([
    [entry('competing', null)],
    [entry('branch-one', 'original'), entry('branch-two', 'original')],
  ].map((competing) => [competing] as const))('does not permit an unlinked or forked change to overwrite the same intervention', async (competing) => {
    readHistory.mockResolvedValue({records: [entry('original', null), ...competing], complete: true, knowledgeAt: asOf});
    await expect(assess()).rejects.toThrow('PRICE_INTERVENTION_CHANGE_HISTORY_CONFLICT');
  });
});

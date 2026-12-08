import { describe, expect, it, vi } from 'vitest';
import { reconcileEnterpriseFieldTestLedger } from '../../packages/private-equity/src/enterprise-field-test-ledger';
import type { PeMutationContext } from '../../packages/private-equity/src/types';

const { readHistory, reconcile } = vi.hoisted(() => ({readHistory: vi.fn(), reconcile: vi.fn()}));
const asOf = '2026-01-10T00:00:00.000Z';
const ref = (id: string) => ({owner: 'S7', id, version: 'v1', contentDigest: 'a'.repeat(64)});
const ctx = {auth: {tenantId: 'tenant', userId: 'principal'}} as PeMutationContext;
vi.mock('../../packages/private-equity/src/economic-store', () => ({
  economicActor: () => 'principal',
  readEconomicReplay: async () => null,
  readStoredEconomicRecord: async () => ({
    ref: ref('mandate'), kind: 'PREREGISTRATION',
    payload: {mandate: {schema: 'finnor.field-test-mandate.v1'}}, event: {rightsRef: 'rights'},
  }),
  listStoredEconomicHistory: readHistory,
  persistEconomicRecord: async (_ctx: unknown, record: unknown) => ({record, semanticReplay: false}),
}));
vi.mock('../../packages/private-equity/src/enterprise-economic-attribution', () => ({
  resolveEconomicSourceCut: async () => ({evidence: [], readbacks: new Map()}),
  economicSourceContent: () => undefined,
}));
vi.mock('../../packages/epistemic-runtime/src/field-test-attribution', async (actual) => ({
  ...await actual<typeof import('../../packages/epistemic-runtime/src/field-test-attribution')>(),
  parseFieldTestMandate: () => ({
    periodStartAt: '2026-01-01T00:00:00.000Z', comparatorProtocolRef: ref('comparison'),
    priceLeakagePilot: {sourceIssuers: [], eligibleLines: [], decisionRuleRef: ref('rule')},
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

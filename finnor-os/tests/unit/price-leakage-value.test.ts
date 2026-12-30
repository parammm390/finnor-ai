import { beforeEach, describe, expect, it, vi } from 'vitest';
import { readEnterpriseFieldTestValue } from '../../packages/private-equity/src/enterprise-field-test-ledger';
import type { PeMutationContext } from '../../packages/private-equity/src/types';

const { readRecord, readHistory } = vi.hoisted(() => ({
  readRecord: vi.fn(),
  readHistory: vi.fn(),
}));
vi.mock('../../packages/private-equity/src/economic-store', () => ({
  readStoredEconomicRecord: readRecord,
  listStoredEconomicHistory: readHistory,
}));

const ctx = { auth: { tenantId: 'tenant', userId: 'principal' } } as PeMutationContext;
const money = (value: string) => ({lower: value, upper: value});
const ref = {owner: 'S7', id: 'assessment', version: 'v1', contentDigest: 'a'.repeat(64)};
const asOf = '2026-01-01T12:00:00.000Z';
const record = () => ({
  ref, kind: 'ASSESSMENT', estimandId: 'mandate',
  payload: {
    historyKnowledgeAt: asOf,
    reconciliation: {
      schema: 'finnor.field-test-reconciliation.v1',
      reportingEntityId: 'company', currency: 'USD', asOf,
      programmeOpportunityLedger: {pending: money('80'), headedForRealization: money('10')},
      fieldAttributionLedger: {recognizedNetProfitAfterCosts: money('60'), attributableNetProfitAfterCosts: null},
      priceLeakage: {financeRecognized: true, comparison: 'OBSERVATIONAL_ONLY', cases: [{interventionId: 'one', status: 'REFUSED'}]},
      reasons: ['PRICE_CAUSAL_COMPARISON_UNPROVEN'],
    },
    sourceCut: [{ref: 'restricted-source'}],
  },
});

describe('S7 read-only price-leakage projection', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    readRecord.mockResolvedValue(record());
    readHistory.mockResolvedValue({complete: true, records: []});
  });

  it('returns estimates separately, leaves causal value unknown, and omits source payloads', async () => {
    const result = await readEnterpriseFieldTestValue(ctx, 'assessment');
    expect(result).toEqual({
      schema: 'finnor.field-test-value-projection.v1',
      assessmentRef: ref, reportingEntityId: 'company', currency: 'USD', asOf,
      status: 'AS_RECONCILED',
      estimated: {pending: money('80'), headedForRealization: money('10')},
      recognized: money('60'), attributed: null, comparison: 'OBSERVATIONAL_ONLY',
      cases: [{interventionId: 'one', status: 'REFUSED'}],
      gapReasons: ['PRICE_CAUSAL_COMPARISON_UNPROVEN'],
    });
    expect(readRecord).toHaveBeenCalledWith(ctx, 'assessment');
    expect(readHistory).toHaveBeenCalledWith(ctx, 'mandate', undefined, asOf);
  });

  it('withholds financial headlines after a new ledger event or a failed history cut', async () => {
    readHistory.mockResolvedValueOnce({
      complete: true, hasFieldTestEntriesCommittedAfterCut: true, records: [],
    }).mockResolvedValueOnce({complete: false, records: []});
    for (const _ of [1, 2]) {
      await expect(readEnterpriseFieldTestValue(ctx, 'assessment')).resolves.toMatchObject({
        status: 'RECONCILIATION_REQUIRED', recognized: null, attributed: null,
        gapReasons: expect.arrayContaining(['PRICE_RECONCILIATION_HISTORY_CHANGED']),
      });
    }
  });

  it('preserves a storage denial and does not read a history after an inaccessible assessment', async () => {
    readRecord.mockRejectedValue(new Error('ECONOMIC_CONTEXT_UNAVAILABLE'));
    await expect(readEnterpriseFieldTestValue(ctx, 'assessment')).rejects.toThrow('ECONOMIC_CONTEXT_UNAVAILABLE');
    expect(readHistory).not.toHaveBeenCalled();
  });

  it('withholds recognized profit for a reversal assigned knowledge time before the cut but committed after it', async () => {
    readHistory.mockResolvedValue({
      complete: true,
      records: [{
        payload: {entryKind: 'ACCOUNTING_LINE', entry: {priceLeakageBasis: {kind: 'REVERSAL'}}},
        knowledgeAt: '2026-01-01T11:59:59.999Z',
      }],
      hasFieldTestEntriesCommittedAfterCut: true,
    });
    await expect(readEnterpriseFieldTestValue(ctx, 'assessment')).resolves.toMatchObject({
      status: 'RECONCILIATION_REQUIRED', recognized: null,
    });
  });

  it.each(['ACCOUNTING_LINE', 'INCREMENTAL_COST'])('withholds both amounts for an unreadable %s on an otherwise current cut', async entryKind => {
    const assessment = record();
    readRecord.mockResolvedValue({
      ...assessment,
      payload: {
        ...assessment.payload,
        reconciliation: {
          ...assessment.payload.reconciliation,
          fieldAttributionLedger: {
            recognizedNetProfitAfterCosts: money('60'), attributableNetProfitAfterCosts: money('41'),
          },
        },
      },
    });
    readHistory.mockResolvedValue({
      complete: true, hasFieldTestEntriesCommittedAfterCut: false,
      records: [{payload: {entryKind, entry: {lineId: 'private-incomplete-line'}}}],
    });
    const result = await readEnterpriseFieldTestValue(ctx, 'assessment');
    expect(result).toMatchObject({
      status: 'RECONCILIATION_REQUIRED', recognized: null, attributed: null,
      gapReasons: expect.arrayContaining(['INVALID_ACCOUNTING_LINE', 'PRICE_RECONCILIATION_HISTORY_CHANGED']),
    });
    expect(JSON.stringify(result)).not.toContain('private-incomplete-line');
  });

  it('preserves denial by the history reader', async () => {
    const denial = new Error('ECONOMIC_CONTEXT_UNAVAILABLE');
    readHistory.mockRejectedValueOnce(denial);
    await expect(readEnterpriseFieldTestValue(ctx, 'assessment')).rejects.toBe(denial);
  });
});

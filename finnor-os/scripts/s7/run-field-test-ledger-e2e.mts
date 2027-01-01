/** End-to-end proof harness for S7 12-month founder's field-test attribution ledger.
 * Runs against real embedded PostgreSQL with restricted finnor_app role and
 * append-only finnor_os.s7_economic_records. Produces a verifiable, repeatable
 * JSON artifact recording inputs, steps, observed results, and rerun command.
 *
 * Failure modes verified:
 *  1. Post-hoc intended-action registration after intervention timestamp is rejected.
 *  2. Adopting the original intended plan (no change) yields $0 attributable profit.
 *  3. HTTP_ACCEPTED_ONLY / RECOMMENDATION_ONLY / revoked or mismatched authorization
 *     is never counted as executed or attributable, while incurred costs still count.
 *  4. Unrelated acquisitions, market gains, Spirit-style asset-basis adjustments,
 *     unrealized marks, purchase discounts, debt draws, and projected margins are
 *     strictly excluded from realized and attributable net profit.
 *  5. Double-claiming the same canonicalObjectId across interventions is rejected.
 *  6. Wrong reporting entity, wrong currency, or out-of-window accruals are rejected.
 *  7. Failed, nonadopted, overridden, and negative-outcome interventions are
 *     preserved in cohort counts and costs/losses are never silently dropped.
 *  8. Overlapping exposure units without joint reconciliation block additive credit.
 *  9. Post-close restatement, reclassification, or late cost reopens prior claims
 *     and updates reconciled totals.
 * 10. Field gate stays OPEN on local/test/disposable evidence even when synthetic
 *     attributable net profit exceeds $200M, and never grants execution authority.
 * 11. Cross-tenant / foreign principal access to stored ledger records fails closed.
 * 12. Backdated prospective mandate registration is rejected by the database clock.
 */
import assert from 'node:assert/strict';
import fc from 'fast-check';
import { createHash, randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createNativeOwnerDatabase } from './native-owner-database.mjs';
import { LedgerFault } from '../../packages/governed-execution/src/protocol';
import {
  economicHash,
  EconomicContractError,
} from '../../packages/epistemic-runtime/src/economic-attribution';
import {
  reconcileFieldTestAttribution,
} from '../../packages/epistemic-runtime/src/field-test-attribution';
import {
  registerEnterpriseFieldTestMandate,
  appendEnterpriseFieldTestEntry,
  reconcileEnterpriseFieldTestLedger,
  readEnterpriseFieldTestLedgerHistory,
} from '../../packages/private-equity/src/enterprise-field-test-ledger';
import type {
  EconomicEvidenceResolution,
  EconomicRef,
} from '../../packages/shared-types/src/economic-attribution';
import type {
  FieldTestAccountingLine,
  FieldTestAuthorization,
  FieldTestCounterfactualEstimate,
  FieldTestExecutionOutcome,
  FieldTestIntendedAction,
  FieldTestInterventionChange,
  FieldTestMandate,
  FieldTestOpportunityItem,
  FieldTestReconciliationInput,
  FieldTestReconciliationResult,
  FieldTestRestatementNotice,
} from '../../packages/shared-types/src/field-test-attribution';
import type { PeMutationContext } from '../../packages/private-equity/src/types';

function makeRef(owner: string, id: string, seed: string): EconomicRef {
  return {
    owner,
    id,
    version: 'v1',
    contentDigest: economicHash({ owner, id, seed }),
  };
}

function makeEvidence(
  refs: EconomicRef[],
  tenantId: string,
  options: {
    knowledgeAt: string;
    independent?: boolean;
    sourceOrigin?: EconomicEvidenceResolution['sourceOrigin'];
    protectionDomain?: EconomicEvidenceResolution['protectionDomain'];
  },
): EconomicEvidenceResolution[] {
  const seen = new Set<string>();
  const out: EconomicEvidenceResolution[] = [];
  for (const ref of refs) {
    const key = `${ref.owner}:${ref.id}:${ref.contentDigest}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({
      ref,
      status: 'RESOLVED_AUTHENTICATED',
      tenantId,
      knowledgeAt: options.knowledgeAt,
      protectedReceiptRef: makeRef('S6', `receipt:${ref.id}`, key),
      signatureVerified: true,
      independent: options.independent ?? true,
      sourceOrigin: options.sourceOrigin ?? 'GENERATED_CHALLENGE',
      protectionDomain: options.protectionDomain ?? 'DISPOSABLE_TEST_AUTHORITY',
    });
  }
  return out;
}

interface CaseRecord {
  name: string;
  status: 'PASS' | 'FAIL';
  inputs: Record<string, unknown>;
  steps: string[];
  observed: Record<string, unknown>;
}

function addDays(instant: Date, days: number): string {
  return new Date(instant.getTime() + days * 86_400_000).toISOString();
}

async function main() {
  const evidenceDir =
    process.env.FINNOR_S7_EVIDENCE_DIR ??
    (await mkdtemp(join(tmpdir(), 'finnor-s7-field-test-ledger-')));
  await mkdir(evidenceDir, { recursive: true });

  const nativeDb = await createNativeOwnerDatabase();
  const cases: CaseRecord[] = [];
  const now = new Date();
  const startedAt = now.toISOString();
  const today = new Date(now);
  today.setUTCHours(0, 0, 0, 0);
  // Durable reconciliation uses the real clock and cannot verify future outcomes.
  const periodStart = new Date(addDays(today, -380));
  const dateAt = (days: number) => addDays(periodStart, days);

  try {
    const tenantId = randomUUID();
    const ownerId = randomUUID();
    const otherTenantId = randomUUID();
    const otherUserId = randomUUID();

    await nativeDb.admin.query(
      `INSERT INTO finnor_os.tenants (id, name) VALUES ($1, 'Field Test Holdings'), ($2, 'Other PE Firm')`,
      [tenantId, otherTenantId],
    );
    await nativeDb.admin.query(
      `INSERT INTO finnor_os.users (id, tenant_id, email, role, status)
       VALUES ($1, $2, 'owner@fieldtest.local', 'owner', 'active'),
              ($3, $4, 'other@otherpe.local', 'owner', 'active')`,
      [ownerId, tenantId, otherUserId, otherTenantId],
    );

    const ctx: PeMutationContext = {
      auth: {
        tenantId,
        userId: ownerId,
        employeeId: ownerId,
        role: 'owner',
        email: 'owner@fieldtest.local',
      },
    } as PeMutationContext;

    const foreignCtx: PeMutationContext = {
      auth: {
        tenantId: otherTenantId,
        userId: otherUserId,
        employeeId: otherUserId,
        role: 'owner',
        email: 'other@otherpe.local',
      },
    } as PeMutationContext;

    const reportingEntityId = 'entity-portco-alpha-2b';
    const mandate: FieldTestMandate = {
      schema: 'finnor.field-test-mandate.v1',
      version: 's7-field-test-net-profit-v1',
      semanticOwner: 'S7',
      key: 'field-test-2027-alpha',
      episodeId: 'episode-field-test-2027',
      reportingEntityId,
      reportingEntityRef: makeRef('BUSINESS_OWNER', reportingEntityId, 'entity-alpha'),
      accountingBasis: 'US_GAAP_REALIZED_NET_PROFIT',
      currency: 'USD',
      annualRevenueBaseline: '2000000000',
      targetAdditionalNetProfit: '200000000',
      periodStartAt: dateAt(0),
      periodEndAt: dateAt(365),
      horizonMonths: 12,
      registeredAt: dateAt(-17),
      rightsGrantRef: makeRef('BUSINESS_OWNER', 'rights-alpha-2027', 'rights'),
      comparatorProtocolRef: makeRef('S2', 'comparator-protocol-alpha', 'comparator'),
      eligiblePopulationRef: makeRef('BUSINESS_OWNER', 'pop-alpha-2027', 'population'),
      counterfactualMethod: 'DESIGN_BASED_CLUSTER_CONTROL',
      independentFinanceReviewerRef: makeRef('EXTERNAL_FINANCE', 'fin-rev-1', 'finance'),
      independentCausalReviewerRef: makeRef('EXTERNAL_CAUSAL', 'causal-rev-1', 'causal'),
      excludedGainCategories: ['UNRELATED_ACQUISITION_GAIN', 'MARKET_GAIN'],
      correctionOf: null,
    };

    {
      const backdatedMandate = {
        ...mandate,
        key: 'field-test-backdated',
        periodStartAt: addDays(today, -1),
        periodEndAt: addDays(today, 364),
        registeredAt: addDays(today, -2),
      };
      const expectedFault = { status: 409, code: 'ECONOMIC_PREREGISTRATION_DEADLINE_PASSED' };
      await assert.rejects(
        registerEnterpriseFieldTestMandate(ctx, {
          mandate: backdatedMandate,
          rightsRef: mandate.rightsGrantRef.id,
          idempotencyKey: backdatedMandate.key,
          mode: 'PROSPECTIVE',
        }),
        (error: unknown) => {
          assert.ok(error instanceof LedgerFault);
          assert.equal(error.status, expectedFault.status);
          assert.equal(error.code, expectedFault.code);
          return true;
        },
      );
      cases.push({
        name: 'reject-backdated-prospective-mandate-by-database-clock',
        status: 'PASS',
        inputs: { periodStartAt: backdatedMandate.periodStartAt, registeredAt: backdatedMandate.registeredAt },
        steps: ['Submit a prospective mandate whose claimed registration precedes its already-started period'],
        observed: expectedFault,
      });
    }

    // Case 1: Register prospective 12-month mandate durably in Postgres + idempotent replay
    {
      const prospectiveMandate = {
        ...mandate,
        key: 'field-test-prospective',
        episodeId: 'episode-field-test-prospective',
        periodStartAt: addDays(today, 15),
        periodEndAt: addDays(today, 380),
        registeredAt: addDays(today, -2),
      };
      const reg1 = await registerEnterpriseFieldTestMandate(ctx, {
        mandate: prospectiveMandate,
        rightsRef: 'rights-alpha-2027',
        idempotencyKey: 'ft-mandate-1',
        mode: 'PROSPECTIVE',
      });
      const regReplay = await registerEnterpriseFieldTestMandate(ctx, {
        mandate: prospectiveMandate,
        rightsRef: 'rights-alpha-2027',
        idempotencyKey: 'ft-mandate-1',
        mode: 'PROSPECTIVE',
      });
      assert.equal(reg1.ref.id, regReplay.ref.id);
      assert.equal(reg1.executionAuthorityGranted, false);
      assert.ok(Date.parse(prospectiveMandate.registeredAt) <= Date.parse(reg1.knowledgeAt));
      assert.ok(Date.parse(reg1.knowledgeAt) < Date.parse(prospectiveMandate.periodStartAt));

      cases.push({
        name: 'prospective-mandate-registration-and-idempotent-replay',
        status: 'PASS',
        inputs: { reportingEntityId, annualRevenueBaseline: mandate.annualRevenueBaseline, targetAdditionalNetProfit: mandate.targetAdditionalNetProfit, horizonMonths: mandate.horizonMonths },
        steps: [
          'Register 12-month $2B/$200M field-test mandate via registerEnterpriseFieldTestMandate',
          'Replay identical registration with same idempotencyKey',
          'Assert identical immutable S7 ref and executionAuthorityGranted === false',
        ],
        observed: {
          mandateRecordId: reg1.ref.id,
          contentDigest: reg1.ref.contentDigest,
          idempotentReplayMatched: reg1.ref.id === regReplay.ref.id,
          knowledgeAt: reg1.knowledgeAt,
          periodStartAt: prospectiveMandate.periodStartAt,
        },
      });

      const historicalRegistration = await registerEnterpriseFieldTestMandate(ctx, {
        mandate,
        rightsRef: mandate.rightsGrantRef.id,
        mode: 'RETROSPECTIVE',
      });
      const mandateId = historicalRegistration.ref.id;

      // Case 2: Post-hoc intended action registered AFTER intervention change is rejected / disqualified
      {
        const lateIntended: FieldTestIntendedAction = {
          interventionId: 'int-late-reg',
          unitId: 'hub-late',
          reportingEntityId,
          intendedActionSummary: 'Keep current shipping frequency',
          intendedActionDigest: economicHash({ plan: 'keep-shipping' }),
          incumbentPolicyRef: makeRef('S4', 'inc-late', 'inc'),
          comparatorRuleRef: makeRef('S2', 'comp-late', 'comp'),
          registeredAt: dateAt(68), // AFTER changedAt!
          witnessedByRef: makeRef('EXTERNAL_AUDIT', 'wit-late', 'wit'),
          expectedBaselineNetProfit: { lower: '10000000', upper: '10000000' },
        };
        const earlierChange: FieldTestInterventionChange = {
          interventionId: 'int-late-reg',
          changedAt: dateAt(59),
          actionChanged: true,
          changedActionSummary: 'Consolidate hub-late deliveries',
          changedActionDigest: economicHash({ plan: 'consolidate-late' }),
          deltaFromIntendedSummary: 'Cut routes from 5/wk to 3/wk',
          exposureUnitIds: ['hub-late'],
          actionBoundsRef: makeRef('S3', 'bounds-late', 'bounds'),
        };
        const lateAuth: FieldTestAuthorization = {
          interventionId: 'int-late-reg',
          authorizerId: ownerId,
          authorizerRole: 'operating_partner',
          authorityScopeRef: makeRef('BUSINESS_OWNER', 'scope-late', 'scope'),
          authorizedActionDigest: earlierChange.changedActionDigest,
          authorizedAt: dateAt(58),
          validUntil: dateAt(151),
          revokedAt: null,
          signedAuthorizationRef: makeRef('EXTERNAL_AUTH', 'auth-late', 'auth'),
        };
        const lateExec: FieldTestExecutionOutcome = {
          interventionId: 'int-late-reg',
          status: 'VERIFIED_READBACK',
          observedAt: dateAt(73),
          providerKey: 'erp-late-1',
          providerReadbackRef: makeRef('EXTERNAL_ERP', 'rb-late', 'rb'),
          manualAttestationRef: null,
          overrideOrFailureNote: null,
          partialEffectRatio: null,
        };
        const lateLine: FieldTestAccountingLine = {
          lineId: 'line-late-1',
          canonicalObjectId: 'inv-late-1',
          interventionId: 'int-late-reg',
          reportingEntityId,
          currency: 'USD',
          accrualAt: dateAt(90),
          periodCloseAt: dateAt(119),
          recognitionClass: 'REALIZED_EXPENSE_REDUCTION',
          amount: { lower: '15000000', upper: '15000000' },
          costCategory: null,
          sourceRef: makeRef('EXTERNAL_GL', 'gl-late-1', 'gl'),
          controllerSignoffRef: makeRef('EXTERNAL_FINANCE', 'ctrl-late-1', 'ctrl'),
          supersedesLineId: null,
        };
        const lateCf: FieldTestCounterfactualEstimate = {
          interventionId: 'int-late-reg',
          identification: 'DESIGN_BASED_CONDITIONAL',
          counterfactualNetProfit: { lower: '0', upper: '0' },
          samplingRadiusUpper: '0',
          assumptions: ['independent hub'],
          limitations: [],
          jointReconciliationRef: null,
          independentCausalEvidenceRef: makeRef('EXTERNAL_CAUSAL', 'cf-late', 'cf'),
        };
        const allRefs = [
          historicalRegistration.ref,
          mandate.reportingEntityRef,
          mandate.rightsGrantRef,
          mandate.comparatorProtocolRef,
          mandate.eligiblePopulationRef,
          mandate.independentFinanceReviewerRef,
          mandate.independentCausalReviewerRef,
          lateIntended.incumbentPolicyRef,
          lateIntended.comparatorRuleRef,
          lateIntended.witnessedByRef,
          earlierChange.actionBoundsRef,
          lateAuth.authorityScopeRef,
          lateAuth.signedAuthorizationRef,
          lateExec.providerReadbackRef!,
          lateLine.sourceRef,
          lateLine.controllerSignoffRef!,
          lateCf.independentCausalEvidenceRef!,
        ];
        const res = reconcileFieldTestAttribution({
          schema: 'finnor.field-test-reconciliation-request.v1',
          tenantId,
          principalId: ownerId,
          mandate,
          mandateRef: historicalRegistration.ref,
          reconciledAt: dateAt(120),
          asOf: dateAt(119),
          elapsedMonths: 4,
          intendedActions: [lateIntended],
          interventionChanges: [earlierChange],
          authorizations: [lateAuth],
          executionOutcomes: [lateExec],
          accountingLines: [lateLine],
          counterfactuals: [lateCf],
          opportunities: [],
          restatementNotices: [],
          evidence: makeEvidence(allRefs, tenantId, { knowledgeAt: dateAt(120) }),
          jointReconciliationRef: null,
          priorReconciliationRef: null,
          allIncrementalCostsBookedOnce: true,
        });
        assert.equal(res.fieldAttributionLedger.interventions[0]!.intendedActionRegisteredBeforeChange, false);
        assert.equal(res.fieldAttributionLedger.interventions[0]!.attributableNetProfitAfterCosts, null);
        assert.ok(res.fieldAttributionLedger.interventions[0]!.reasons.includes('INTENDED_ACTION_NOT_REGISTERED_BEFORE_INTERVENTION'));
        assert.equal(res.fieldGate.status, 'OPEN');

        cases.push({
          name: 'reject-post-hoc-intended-action-registration',
          status: 'PASS',
          inputs: { intendedRegisteredAt: lateIntended.registeredAt, changedAt: earlierChange.changedAt },
          steps: ['Submit intendedAction with registeredAt > changedAt', 'Reconcile ledger', 'Assert attributable credit is blocked and reason INTENDED_ACTION_NOT_REGISTERED_BEFORE_INTERVENTION is recorded'],
          observed: {
            intendedActionRegisteredBeforeChange: res.fieldAttributionLedger.interventions[0]!.intendedActionRegisteredBeforeChange,
            attributableNetProfitAfterCosts: res.fieldAttributionLedger.interventions[0]!.attributableNetProfitAfterCosts,
            fieldGateStatus: res.fieldGate.status,
          },
        });
      }

      // Case 3: Full durable multi-intervention lifecycle on Postgres covering:
      //  - Valid changed & verified intervention (Spirit-style P&L + asset basis trap)
      //  - Adopted-original-plan intervention (Predicate 1 trap -> $0 attributable)
      //  - HTTP_ACCEPTED_ONLY intervention (Predicate 2 trap -> $0 attributable, costs still counted)
      //  - FAILED negative-outcome intervention (Predicate 4 -> preserved in cohort, negative impact + costs counted)
      //  - Unrelated acquisition gain ($140M) + market gain ($85M) + asset basis ($122.2M) + unrealized mark ($30M) + debt draw ($25M) + projected margin ($40M) -> ALL excluded
      //  - Programme opportunity & delivery pacing arithmetic (4 months elapsed, 8 months remaining)
      const intendedValid: FieldTestIntendedAction = {
        interventionId: 'int-valid-supplier',
        unitId: 'hub-midwest',
        reportingEntityId,
        intendedActionSummary: 'Renew incumbent supplier contract at list price',
        intendedActionDigest: economicHash({ action: 'renew-list-price' }),
        incumbentPolicyRef: makeRef('S4', 'inc-valid', 'inc-valid'),
        comparatorRuleRef: makeRef('S2', 'comp-valid', 'comp-valid'),
        registeredAt: dateAt(9),
        witnessedByRef: makeRef('EXTERNAL_AUDIT', 'wit-valid', 'wit-valid'),
        expectedBaselineNetProfit: { lower: '0', upper: '0' },
      };
      const changeValid: FieldTestInterventionChange = {
        interventionId: 'int-valid-supplier',
        changedAt: dateAt(31),
        actionChanged: true,
        changedActionSummary: 'Renegotiate supplier credits + direct expense rebates',
        changedActionDigest: economicHash({ action: 'renegotiate-supplier-credits' }),
        deltaFromIntendedSummary: 'Secured direct expense reductions and depreciable basis credits',
        exposureUnitIds: ['hub-midwest'],
        actionBoundsRef: makeRef('S3', 'bounds-valid', 'bounds-valid'),
      };
      const authValid: FieldTestAuthorization = {
        interventionId: 'int-valid-supplier',
        authorizerId: ownerId,
        authorizerRole: 'cfo',
        authorityScopeRef: makeRef('BUSINESS_OWNER', 'scope-cfo', 'scope-cfo'),
        authorizedActionDigest: changeValid.changedActionDigest,
        authorizedAt: dateAt(24),
        validUntil: dateAt(364),
        revokedAt: null,
        signedAuthorizationRef: makeRef('EXTERNAL_AUTH', 'auth-cfo-1', 'auth-cfo-1'),
      };
      const execValid: FieldTestExecutionOutcome = {
        interventionId: 'int-valid-supplier',
        status: 'VERIFIED_READBACK',
        observedAt: dateAt(45),
        providerKey: 'erp-contract-9001',
        providerReadbackRef: makeRef('EXTERNAL_ERP', 'rb-valid-1', 'rb-valid-1'),
        manualAttestationRef: null,
        overrideOrFailureNote: null,
        partialEffectRatio: null,
      };

      // Adopted original plan (no change)
      const intendedNoChange: FieldTestIntendedAction = {
        interventionId: 'int-no-change',
        unitId: 'hub-south',
        reportingEntityId,
        intendedActionSummary: 'Maintain existing Q2 freight schedule',
        intendedActionDigest: economicHash({ action: 'keep-q2-freight' }),
        incumbentPolicyRef: makeRef('S4', 'inc-nc', 'inc-nc'),
        comparatorRuleRef: makeRef('S2', 'comp-nc', 'comp-nc'),
        registeredAt: dateAt(11),
        witnessedByRef: makeRef('EXTERNAL_AUDIT', 'wit-nc', 'wit-nc'),
        expectedBaselineNetProfit: { lower: '5000000', upper: '5000000' },
      };
      const changeNoChange: FieldTestInterventionChange = {
        interventionId: 'int-no-change',
        changedAt: dateAt(35),
        actionChanged: false,
        changedActionSummary: 'Maintain existing Q2 freight schedule',
        changedActionDigest: intendedNoChange.intendedActionDigest,
        deltaFromIntendedSummary: 'Analyst adopted original intended plan',
        exposureUnitIds: ['hub-south'],
        actionBoundsRef: makeRef('S3', 'bounds-nc', 'bounds-nc'),
      };
      const authNoChange: FieldTestAuthorization = {
        interventionId: 'int-no-change',
        authorizerId: ownerId,
        authorizerRole: 'vp_ops',
        authorityScopeRef: makeRef('BUSINESS_OWNER', 'scope-ops', 'scope-ops'),
        authorizedActionDigest: changeNoChange.changedActionDigest,
        authorizedAt: dateAt(31),
        validUntil: dateAt(364),
        revokedAt: null,
        signedAuthorizationRef: makeRef('EXTERNAL_AUTH', 'auth-nc', 'auth-nc'),
      };
      const execNoChange: FieldTestExecutionOutcome = {
        interventionId: 'int-no-change',
        status: 'VERIFIED_READBACK',
        observedAt: dateAt(50),
        providerKey: 'erp-freight-2',
        providerReadbackRef: makeRef('EXTERNAL_ERP', 'rb-nc', 'rb-nc'),
        manualAttestationRef: null,
        overrideOrFailureNote: null,
        partialEffectRatio: null,
      };

      // HTTP_ACCEPTED_ONLY (never verified readback)
      const intendedHttpOnly: FieldTestIntendedAction = {
        interventionId: 'int-http-only',
        unitId: 'hub-west',
        reportingEntityId,
        intendedActionSummary: 'Keep standard pricing tiers',
        intendedActionDigest: economicHash({ action: 'keep-pricing-west' }),
        incumbentPolicyRef: makeRef('S4', 'inc-http', 'inc-http'),
        comparatorRuleRef: makeRef('S2', 'comp-http', 'comp-http'),
        registeredAt: dateAt(13),
        witnessedByRef: makeRef('EXTERNAL_AUDIT', 'wit-http', 'wit-http'),
        expectedBaselineNetProfit: { lower: '0', upper: '0' },
      };
      const changeHttpOnly: FieldTestInterventionChange = {
        interventionId: 'int-http-only',
        changedAt: dateAt(40),
        actionChanged: true,
        changedActionSummary: 'Push dynamic pricing update to ERP',
        changedActionDigest: economicHash({ action: 'dynamic-pricing-west' }),
        deltaFromIntendedSummary: 'Tiered regional repricing',
        exposureUnitIds: ['hub-west'],
        actionBoundsRef: makeRef('S3', 'bounds-http', 'bounds-http'),
      };
      const authHttpOnly: FieldTestAuthorization = {
        interventionId: 'int-http-only',
        authorizerId: ownerId,
        authorizerRole: 'cro',
        authorityScopeRef: makeRef('BUSINESS_OWNER', 'scope-cro', 'scope-cro'),
        authorizedActionDigest: changeHttpOnly.changedActionDigest,
        authorizedAt: dateAt(38),
        validUntil: dateAt(364),
        revokedAt: null,
        signedAuthorizationRef: makeRef('EXTERNAL_AUTH', 'auth-http', 'auth-http'),
      };
      const execHttpOnly: FieldTestExecutionOutcome = {
        interventionId: 'int-http-only',
        status: 'HTTP_ACCEPTED_ONLY',
        observedAt: dateAt(41),
        providerKey: 'http-202-only',
        providerReadbackRef: null,
        manualAttestationRef: null,
        overrideOrFailureNote: 'Only HTTP 202 returned; no readback confirmation',
        partialEffectRatio: null,
      };

      // FAILED intervention with negative net effect + incremental cost (must be preserved!)
      const intendedFailed: FieldTestIntendedAction = {
        interventionId: 'int-failed-promo',
        unitId: 'hub-east',
        reportingEntityId,
        intendedActionSummary: 'Keep baseline retail promo cadence',
        intendedActionDigest: economicHash({ action: 'baseline-promo-east' }),
        incumbentPolicyRef: makeRef('S4', 'inc-fail', 'inc-fail'),
        comparatorRuleRef: makeRef('S2', 'comp-fail', 'comp-fail'),
        registeredAt: dateAt(14),
        witnessedByRef: makeRef('EXTERNAL_AUDIT', 'wit-fail', 'wit-fail'),
        expectedBaselineNetProfit: { lower: '0', upper: '0' },
      };
      const changeFailed: FieldTestInterventionChange = {
        interventionId: 'int-failed-promo',
        changedAt: dateAt(42),
        actionChanged: true,
        changedActionSummary: 'Launch bundle discount experiment in hub-east',
        changedActionDigest: economicHash({ action: 'bundle-discount-east' }),
        deltaFromIntendedSummary: '15% bundle discount across east stores',
        exposureUnitIds: ['hub-east'],
        actionBoundsRef: makeRef('S3', 'bounds-fail', 'bounds-fail'),
      };
      const authFailed: FieldTestAuthorization = {
        interventionId: 'int-failed-promo',
        authorizerId: ownerId,
        authorizerRole: 'cmo',
        authorityScopeRef: makeRef('BUSINESS_OWNER', 'scope-cmo', 'scope-cmo'),
        authorizedActionDigest: changeFailed.changedActionDigest,
        authorizedAt: dateAt(40),
        validUntil: dateAt(364),
        revokedAt: null,
        signedAuthorizationRef: makeRef('EXTERNAL_AUTH', 'auth-fail', 'auth-fail'),
      };
      const execFailed: FieldTestExecutionOutcome = {
        interventionId: 'int-failed-promo',
        status: 'FAILED',
        observedAt: dateAt(78),
        providerKey: 'pos-east-44',
        providerReadbackRef: makeRef('EXTERNAL_ERP', 'rb-fail', 'rb-fail'),
        manualAttestationRef: null,
        overrideOrFailureNote: 'Promo eroded margin without volume lift',
        partialEffectRatio: null,
      };

      const accountingLines: FieldTestAccountingLine[] = [
        // Spirit Airlines recognition trap on int-valid-supplier:
        // $150.6M total credits = $28.4M direct expense reduction + $11.4M depreciation reduction ($39.8M realized P&L) + $122.2M asset basis (EXCLUDED)
        {
          lineId: 'line-spirit-exp',
          canonicalObjectId: 'gl-spirit-exp-2027',
          interventionId: 'int-valid-supplier',
          reportingEntityId,
          currency: 'USD',
          accrualAt: dateAt(89),
          periodCloseAt: dateAt(104),
          recognitionClass: 'REALIZED_EXPENSE_REDUCTION',
          amount: { lower: '28400000', upper: '28400000' },
          costCategory: null,
          sourceRef: makeRef('EXTERNAL_GL', 'gl-spirit-exp', 'gl-spirit-exp'),
          controllerSignoffRef: makeRef('EXTERNAL_FINANCE', 'ctrl-1', 'ctrl-1'),
          supersedesLineId: null,
        },
        {
          lineId: 'line-spirit-depr',
          canonicalObjectId: 'gl-spirit-depr-2027',
          interventionId: 'int-valid-supplier',
          reportingEntityId,
          currency: 'USD',
          accrualAt: dateAt(89),
          periodCloseAt: dateAt(104),
          recognitionClass: 'REALIZED_DEPRECIATION_REDUCTION',
          amount: { lower: '11400000', upper: '11400000' },
          costCategory: null,
          sourceRef: makeRef('EXTERNAL_GL', 'gl-spirit-depr', 'gl-spirit-depr'),
          controllerSignoffRef: makeRef('EXTERNAL_FINANCE', 'ctrl-2', 'ctrl-2'),
          supersedesLineId: null,
        },
        {
          lineId: 'line-spirit-asset-basis',
          canonicalObjectId: 'gl-spirit-basis-2027',
          interventionId: 'int-valid-supplier',
          reportingEntityId,
          currency: 'USD',
          accrualAt: dateAt(89),
          periodCloseAt: dateAt(104),
          recognitionClass: 'ASSET_BASIS_ADJUSTMENT',
          amount: { lower: '122200000', upper: '122200000' },
          costCategory: null,
          sourceRef: makeRef('EXTERNAL_GL', 'gl-spirit-basis', 'gl-spirit-basis'),
          controllerSignoffRef: makeRef('EXTERNAL_FINANCE', 'ctrl-3', 'ctrl-3'),
          supersedesLineId: null,
        },
        {
          lineId: 'line-valid-cost',
          canonicalObjectId: 'gl-valid-cost-2027',
          interventionId: 'int-valid-supplier',
          reportingEntityId,
          currency: 'USD',
          accrualAt: dateAt(89),
          periodCloseAt: dateAt(104),
          recognitionClass: 'INCREMENTAL_COST',
          amount: { lower: '1800000', upper: '1800000' },
          costCategory: 'INTERVENTION',
          sourceRef: makeRef('EXTERNAL_GL', 'gl-valid-cost', 'gl-valid-cost'),
          controllerSignoffRef: makeRef('EXTERNAL_FINANCE', 'ctrl-4', 'ctrl-4'),
          supersedesLineId: null,
        },
        // Adopted original plan had $12M realized revenue, MUST NOT be attributed to FINNOR
        {
          lineId: 'line-nc-rev',
          canonicalObjectId: 'gl-nc-rev-2027',
          interventionId: 'int-no-change',
          reportingEntityId,
          currency: 'USD',
          accrualAt: dateAt(89),
          periodCloseAt: dateAt(104),
          recognitionClass: 'REALIZED_OPERATING_REVENUE',
          amount: { lower: '12000000', upper: '12000000' },
          costCategory: null,
          sourceRef: makeRef('EXTERNAL_GL', 'gl-nc-rev', 'gl-nc-rev'),
          controllerSignoffRef: makeRef('EXTERNAL_FINANCE', 'ctrl-5', 'ctrl-5'),
          supersedesLineId: null,
        },
        // HTTP_ACCEPTED_ONLY incurred $500K system cost (still counted!) and $10M projected margin (excluded!)
        {
          lineId: 'line-http-cost',
          canonicalObjectId: 'gl-http-cost-2027',
          interventionId: 'int-http-only',
          reportingEntityId,
          currency: 'USD',
          accrualAt: dateAt(89),
          periodCloseAt: dateAt(104),
          recognitionClass: 'INCREMENTAL_COST',
          amount: { lower: '500000', upper: '500000' },
          costCategory: 'SYSTEM',
          sourceRef: makeRef('EXTERNAL_GL', 'gl-http-cost', 'gl-http-cost'),
          controllerSignoffRef: makeRef('EXTERNAL_FINANCE', 'ctrl-6', 'ctrl-6'),
          supersedesLineId: null,
        },
        {
          lineId: 'line-http-proj',
          canonicalObjectId: 'gl-http-proj-2027',
          interventionId: 'int-http-only',
          reportingEntityId,
          currency: 'USD',
          accrualAt: dateAt(89),
          periodCloseAt: dateAt(104),
          recognitionClass: 'PROJECTED_MARGIN',
          amount: { lower: '40000000', upper: '40000000' },
          costCategory: null,
          sourceRef: makeRef('EXTERNAL_GL', 'gl-http-proj', 'gl-http-proj'),
          controllerSignoffRef: null,
          supersedesLineId: null,
        },
        // FAILED intervention incurred $2M incremental cost + $6M restructuring loss -> -$8M net!
        {
          lineId: 'line-fail-loss',
          canonicalObjectId: 'gl-fail-loss-2027',
          interventionId: 'int-failed-promo',
          reportingEntityId,
          currency: 'USD',
          accrualAt: dateAt(89),
          periodCloseAt: dateAt(104),
          recognitionClass: 'REALIZED_RESTRUCTURING_COST',
          amount: { lower: '6000000', upper: '6000000' },
          costCategory: null,
          sourceRef: makeRef('EXTERNAL_GL', 'gl-fail-loss', 'gl-fail-loss'),
          controllerSignoffRef: makeRef('EXTERNAL_FINANCE', 'ctrl-7', 'ctrl-7'),
          supersedesLineId: null,
        },
        {
          lineId: 'line-fail-cost',
          canonicalObjectId: 'gl-fail-cost-2027',
          interventionId: 'int-failed-promo',
          reportingEntityId,
          currency: 'USD',
          accrualAt: dateAt(89),
          periodCloseAt: dateAt(104),
          recognitionClass: 'INCREMENTAL_COST',
          amount: { lower: '2000000', upper: '2000000' },
          costCategory: 'INTERVENTION',
          sourceRef: makeRef('EXTERNAL_GL', 'gl-fail-cost', 'gl-fail-cost'),
          controllerSignoffRef: makeRef('EXTERNAL_FINANCE', 'ctrl-8', 'ctrl-8'),
          supersedesLineId: null,
        },
        // Entity-level EXCLUDED items: unrelated acquisition ($140M), market gain ($85M), unrealized mark ($30M), debt draw ($25M)
        {
          lineId: 'line-excl-acq',
          canonicalObjectId: 'gl-acq-bolt-on-2027',
          interventionId: null,
          reportingEntityId,
          currency: 'USD',
          accrualAt: dateAt(89),
          periodCloseAt: dateAt(104),
          recognitionClass: 'UNRELATED_ACQUISITION_GAIN',
          amount: { lower: '140000000', upper: '140000000' },
          costCategory: null,
          sourceRef: makeRef('EXTERNAL_GL', 'gl-acq', 'gl-acq'),
          controllerSignoffRef: makeRef('EXTERNAL_FINANCE', 'ctrl-9', 'ctrl-9'),
          supersedesLineId: null,
        },
        {
          lineId: 'line-excl-mkt',
          canonicalObjectId: 'gl-mkt-tailwind-2027',
          interventionId: null,
          reportingEntityId,
          currency: 'USD',
          accrualAt: dateAt(89),
          periodCloseAt: dateAt(104),
          recognitionClass: 'MARKET_GAIN',
          amount: { lower: '85000000', upper: '85000000' },
          costCategory: null,
          sourceRef: makeRef('EXTERNAL_GL', 'gl-mkt', 'gl-mkt'),
          controllerSignoffRef: makeRef('EXTERNAL_FINANCE', 'ctrl-10', 'ctrl-10'),
          supersedesLineId: null,
        },
        {
          lineId: 'line-excl-mark',
          canonicalObjectId: 'gl-unrealized-mark-2027',
          interventionId: null,
          reportingEntityId,
          currency: 'USD',
          accrualAt: dateAt(89),
          periodCloseAt: dateAt(104),
          recognitionClass: 'UNREALIZED_MARK',
          amount: { lower: '30000000', upper: '30000000' },
          costCategory: null,
          sourceRef: makeRef('EXTERNAL_GL', 'gl-mark', 'gl-mark'),
          controllerSignoffRef: null,
          supersedesLineId: null,
        },
        {
          lineId: 'line-excl-debt',
          canonicalObjectId: 'gl-debt-draw-2027',
          interventionId: null,
          reportingEntityId,
          currency: 'USD',
          accrualAt: dateAt(89),
          periodCloseAt: dateAt(104),
          recognitionClass: 'DEBT_DRAW',
          amount: { lower: '25000000', upper: '25000000' },
          costCategory: null,
          sourceRef: makeRef('EXTERNAL_GL', 'gl-debt', 'gl-debt'),
          controllerSignoffRef: null,
          supersedesLineId: null,
        },
      ];

      const counterfactuals: FieldTestCounterfactualEstimate[] = [
        {
          interventionId: 'int-valid-supplier',
          identification: 'DESIGN_BASED_CONDITIONAL',
          counterfactualNetProfit: { lower: '0', upper: '0' },
          samplingRadiusUpper: '2000000',
          assumptions: ['Cluster independence across midwest hubs'],
          limitations: ['Single-quarter close'],
          jointReconciliationRef: null,
          independentCausalEvidenceRef: makeRef('EXTERNAL_CAUSAL', 'cf-valid-1', 'cf-valid-1'),
        },
        {
          interventionId: 'int-failed-promo',
          identification: 'DESIGN_BASED_CONDITIONAL',
          counterfactualNetProfit: { lower: '0', upper: '0' },
          samplingRadiusUpper: '0',
          assumptions: ['Cluster independence across east hubs'],
          limitations: [],
          jointReconciliationRef: null,
          independentCausalEvidenceRef: makeRef('EXTERNAL_CAUSAL', 'cf-fail-1', 'cf-fail-1'),
        },
      ];

      const opportunities: FieldTestOpportunityItem[] = [
        {
          opportunityId: 'opp-pending-1',
          interventionId: null,
          reportingEntityId,
          stage: 'PENDING',
          expectedNetProfitAfterCosts: { lower: '60000000', upper: '90000000' },
          knownCosts: { lower: '5000000', upper: '5000000' },
          dependencyIds: [],
          serviceFloorPreserved: true,
          recognizabilityBasis: 'Pending supplier contract negotiation',
          unknowns: ['Counterparty renewal terms'],
        },
        {
          opportunityId: 'opp-headed-1',
          interventionId: 'int-http-only',
          reportingEntityId,
          stage: 'HEADED_FOR_REALIZATION',
          expectedNetProfitAfterCosts: { lower: '45000000', upper: '55000000' },
          knownCosts: { lower: '3000000', upper: '3000000' },
          dependencyIds: [],
          serviceFloorPreserved: true,
          recognizabilityBasis: 'Awaiting ERP readback verification',
          unknowns: ['ERP pricing commit confirmation'],
        },
      ];

      // Persist all entries durably in Postgres via appendEnterpriseFieldTestEntry
      await appendEnterpriseFieldTestEntry(ctx, {
        mandateRecordId: mandateId,
        entryKind: 'INTENDED_ACTION',
        entry: intendedValid,
        validAt: intendedValid.registeredAt,
        idempotencyKey: 'entry-int-valid',
      });
      await appendEnterpriseFieldTestEntry(ctx, {
        mandateRecordId: mandateId,
        entryKind: 'INTERVENTION_CHANGE',
        entry: changeValid,
        validAt: changeValid.changedAt,
        idempotencyKey: 'entry-chg-valid',
      });
      await appendEnterpriseFieldTestEntry(ctx, {
        mandateRecordId: mandateId,
        entryKind: 'AUTHORIZATION',
        entry: authValid,
        validAt: authValid.authorizedAt,
        idempotencyKey: 'entry-auth-valid',
      });
      await appendEnterpriseFieldTestEntry(ctx, {
        mandateRecordId: mandateId,
        entryKind: 'EXECUTION_OUTCOME',
        entry: execValid,
        validAt: execValid.observedAt,
        idempotencyKey: 'entry-exec-valid',
      });

      const reconciledRecord = await reconcileEnterpriseFieldTestLedger(ctx, {
        mandateRecordId: mandateId,
        asOf: dateAt(119),
        elapsedMonths: 4,
        intendedActions: [intendedValid, intendedNoChange, intendedHttpOnly, intendedFailed],
        interventionChanges: [changeValid, changeNoChange, changeHttpOnly, changeFailed],
        authorizations: [authValid, authNoChange, authHttpOnly, authFailed],
        executionOutcomes: [execValid, execNoChange, execHttpOnly, execFailed],
        accountingLines,
        counterfactuals,
        opportunities,
        restatementNotices: [],
        allIncrementalCostsBookedOnce: true,
        idempotencyKey: 'reconcile-q1-v1',
      });

      const r = reconciledRecord.payload.reconciliation as FieldTestReconciliationResult;
      // Verify Spirit-style recognition & exclusions:
      // Realized gross benefits: 28.4M + 11.4M (valid) + 12M (no-change) = 51.8M
      // Restructuring + incremental costs: 1.8M (valid) + 0.5M (http-only) + 6M + 2M (failed) = 10.3M
      // Net recognized after costs: 51.8M - 10.3M = 41.5M
      assert.equal(r.fieldAttributionLedger.recognizedGrossBenefit.lower, '51800000');
      assert.equal(r.fieldAttributionLedger.incrementalCosts.lower, '10300000');
      assert.equal(r.fieldAttributionLedger.recognizedNetProfitAfterCosts.lower, '41500000');

      // Exclusions: 140M acq + 85M market + 122.2M asset basis + 30M mark + 25M debt + 40M projected = 442.2M
      assert.equal(r.fieldAttributionLedger.excludedAmounts.unrelatedAcquisitions.lower, '140000000');
      assert.equal(r.fieldAttributionLedger.excludedAmounts.marketGains.lower, '85000000');
      assert.equal(r.fieldAttributionLedger.excludedAmounts.assetBasisAdjustments.lower, '122200000');
      assert.equal(r.fieldAttributionLedger.excludedAmounts.unrealizedMarks.lower, '30000000');
      assert.equal(r.fieldAttributionLedger.excludedAmounts.debtDraws.lower, '25000000');
      assert.equal(r.fieldAttributionLedger.excludedAmounts.projectedMargins.lower, '40000000');
      assert.equal(r.fieldAttributionLedger.excludedAmounts.total.lower, '442200000');

      // Cohort counts: 4 total, 3 changed, 1 adoptedOriginalPlan, 2 verifiedExecuted (valid + noChange), 1 httpOnly, 1 failed, 2 negativeOutcome (http-only -$0.5M + failed -$8M)
      assert.equal(r.fieldAttributionLedger.cohortCounts.totalRegistered, 4);
      assert.equal(r.fieldAttributionLedger.cohortCounts.adoptedOriginalPlan, 1);
      assert.equal(r.fieldAttributionLedger.cohortCounts.httpOrRecommendationOnly, 1);
      assert.equal(r.fieldAttributionLedger.cohortCounts.failed, 1);
      assert.equal(r.fieldAttributionLedger.cohortCounts.negativeOutcomeCount, 2);

      // Per-intervention attribution:
      // - int-valid-supplier: 39.8M - 1.8M = 38M +/- 2M sampling radius => [36M, 40M]
      // - int-no-change: $0 (adopted original plan!)
      // - int-http-only: [-0.5M, -0.5M] (not executed, cost still counted)
      // - int-failed-promo: [-8M, -8M] (failed negative outcome + cost preserved)
      // Total attributable: [36M - 0.5M - 8M, 40M - 0.5M - 8M] = [27.5M, 31.5M]
      const validAudit = r.fieldAttributionLedger.interventions.find(i => i.interventionId === 'int-valid-supplier')!;
      const ncAudit = r.fieldAttributionLedger.interventions.find(i => i.interventionId === 'int-no-change')!;
      const httpAudit = r.fieldAttributionLedger.interventions.find(i => i.interventionId === 'int-http-only')!;
      const failAudit = r.fieldAttributionLedger.interventions.find(i => i.interventionId === 'int-failed-promo')!;
      assert.deepEqual(validAudit.attributableNetProfitAfterCosts, { lower: '36000000', upper: '40000000' });
      assert.deepEqual(ncAudit.attributableNetProfitAfterCosts, { lower: '0', upper: '0' });
      assert.deepEqual(httpAudit.attributableNetProfitAfterCosts, { lower: '-500000', upper: '-500000' });
      assert.deepEqual(failAudit.attributableNetProfitAfterCosts, { lower: '-8000000', upper: '-8000000' });
      assert.deepEqual(r.fieldAttributionLedger.attributableNetProfitAfterCosts, { lower: '27500000', upper: '31500000' });

      // Programme Opportunity & Delivery Ledger pacing:
      // Remaining gap = [200M - 31.5M, 200M - 27.5M] = [168.5M, 172.5M]; 8 months remaining
      assert.equal(r.programmeOpportunityLedger.remainingMonths, 8);
      assert.deepEqual(r.programmeOpportunityLedger.remainingGapToTarget, { lower: '168500000', upper: '172500000' });
      assert.equal(r.programmeOpportunityLedger.pending.lower, '60000000');
      assert.equal(r.programmeOpportunityLedger.headedForRealization.lower, '45000000');

      // Field gate MUST remain OPEN!
      assert.equal(r.fieldGate.status, 'OPEN');
      assert.equal(r.executionAuthorityGranted, false);
      assert.equal(r.capabilityAdmissionGranted, false);

      cases.push({
        name: 'durable-dual-ledger-exclusions-and-cohort-preservation',
        status: 'PASS',
        inputs: { interventions: 4, accountingLines: accountingLines.length, elapsedMonths: 4 },
        steps: [
          'Persist intended action, change, authorization, and execution outcome in s7_economic_records',
          'Reconcile cohort with Spirit-style asset basis credit, unrelated acquisition, market gain, no-change, HTTP-only, and failed negative intervention',
          'Verify exact BigInt-rational recognized profit, exclusions, attributable interval, pacing gap, and OPEN field gate',
        ],
        observed: {
          reconciliationId: reconciledRecord.ref.id,
          recognizedNetProfitAfterCosts: r.fieldAttributionLedger.recognizedNetProfitAfterCosts,
          excludedAmounts: r.fieldAttributionLedger.excludedAmounts,
          attributableNetProfitAfterCosts: r.fieldAttributionLedger.attributableNetProfitAfterCosts,
          remainingGapToTarget: r.programmeOpportunityLedger.remainingGapToTarget,
          fieldGate: r.fieldGate,
        },
      });

      // Case 4: Double-claim of same canonicalObjectId across interventions is rejected
      {
        const dupLines: FieldTestAccountingLine[] = [
          accountingLines[0]!,
          {
            ...accountingLines[0]!,
            lineId: 'line-dup-claim',
            interventionId: 'int-failed-promo',
            // Same canonicalObjectId: 'gl-spirit-exp-2027'
          },
        ];
        let caughtCode = '';
        try {
          await reconcileEnterpriseFieldTestLedger(ctx, {
            mandateRecordId: mandateId,
            asOf: dateAt(119),
            elapsedMonths: 4,
            intendedActions: [intendedValid, intendedFailed],
            interventionChanges: [changeValid, changeFailed],
            authorizations: [authValid, authFailed],
            executionOutcomes: [execValid, execFailed],
            accountingLines: dupLines,
            counterfactuals,
            opportunities: [],
            restatementNotices: [],
            allIncrementalCostsBookedOnce: true,
            idempotencyKey: 'reconcile-dup-obj',
          });
        } catch (err) {
          assert.ok(err instanceof EconomicContractError);
          caughtCode = err.code;
        }
        assert.equal(caughtCode, 'DUPLICATE_ECONOMIC_OBJECT_CLAIM');
        cases.push({
          name: 'reject-double-claimed-economic-object',
          status: 'PASS',
          inputs: { duplicateCanonicalObjectId: 'gl-spirit-exp-2027' },
          steps: ['Submit two accounting lines with identical canonicalObjectId across two interventions', 'Assert DUPLICATE_ECONOMIC_OBJECT_CLAIM is thrown'],
          observed: { errorCode: caughtCode },
        });
      }

      // Case 5: Wrong reporting entity or out-of-window accrual is rejected
      {
        const badEntityLine: FieldTestAccountingLine = {
          ...accountingLines[0]!,
          lineId: 'line-wrong-entity',
          canonicalObjectId: 'gl-wrong-entity-1',
          reportingEntityId: 'entity-unrelated-fund-co',
        };
        let caughtCode = '';
        try {
          await reconcileEnterpriseFieldTestLedger(ctx, {
            mandateRecordId: mandateId,
            asOf: dateAt(119),
            elapsedMonths: 4,
            intendedActions: [intendedValid],
            interventionChanges: [changeValid],
            authorizations: [authValid],
            executionOutcomes: [execValid],
            accountingLines: [badEntityLine],
            counterfactuals: [counterfactuals[0]!],
            opportunities: [],
            restatementNotices: [],
            allIncrementalCostsBookedOnce: true,
            idempotencyKey: 'reconcile-wrong-entity',
          });
        } catch (err) {
          assert.ok(err instanceof EconomicContractError);
          caughtCode = err.code;
        }
        assert.equal(caughtCode, 'REPORTING_BOUNDARY_MISMATCH');
        cases.push({
          name: 'reject-reporting-entity-mismatch',
          status: 'PASS',
          inputs: { lineReportingEntityId: badEntityLine.reportingEntityId, mandateReportingEntityId: reportingEntityId },
          steps: ['Submit accounting line belonging to a different reporting entity', 'Assert REPORTING_BOUNDARY_MISMATCH is thrown'],
          observed: { errorCode: caughtCode },
        });
      }

      // Case 6: Overlapping exposure units without joint reconciliation blocks additive credit
      {
        const overlapChange: FieldTestInterventionChange = {
          ...changeFailed,
          interventionId: 'int-overlap-2',
          exposureUnitIds: ['hub-midwest'], // overlaps with int-valid-supplier!
        };
        const overlapIntended: FieldTestIntendedAction = {
          ...intendedFailed,
          interventionId: 'int-overlap-2',
          unitId: 'hub-midwest',
        };
        const overlapAuth: FieldTestAuthorization = {
          ...authFailed,
          interventionId: 'int-overlap-2',
          authorizedActionDigest: overlapChange.changedActionDigest,
        };
        const overlapExec: FieldTestExecutionOutcome = {
          ...execValid,
          interventionId: 'int-overlap-2',
        };
        const overlapRes = await reconcileEnterpriseFieldTestLedger(ctx, {
          mandateRecordId: mandateId,
          asOf: dateAt(119),
          elapsedMonths: 4,
          intendedActions: [intendedValid, overlapIntended],
          interventionChanges: [changeValid, overlapChange],
          authorizations: [authValid, overlapAuth],
          executionOutcomes: [execValid, overlapExec],
          accountingLines: [accountingLines[0]!, accountingLines[3]!],
          counterfactuals: [counterfactuals[0]!, { ...counterfactuals[0]!, interventionId: 'int-overlap-2' }],
          opportunities: [],
          restatementNotices: [],
          allIncrementalCostsBookedOnce: true,
          idempotencyKey: 'reconcile-overlap-test',
        });
        const ov = overlapRes.payload.reconciliation as FieldTestReconciliationResult;
        assert.deepEqual(ov.fieldAttributionLedger.overlappingExposureUnitIds, ['hub-midwest']);
        assert.equal(ov.fieldAttributionLedger.causalIdentification, 'UNIDENTIFIED');
        assert.equal(ov.fieldAttributionLedger.attributableNetProfitAfterCosts, null);
        assert.ok(ov.reasons.includes('OVERLAPPING_INTERVENTION_EXPOSURE_REQUIRES_JOINT_RECONCILIATION'));
        assert.equal(ov.fieldGate.status, 'OPEN');

        cases.push({
          name: 'block-additive-credit-on-overlapping-exposure-units',
          status: 'PASS',
          inputs: { sharedExposureUnitId: 'hub-midwest' },
          steps: ['Submit two interventions touching hub-midwest without jointReconciliationRef', 'Assert causalIdentification is UNIDENTIFIED and attributableNetProfitAfterCosts is null'],
          observed: {
            overlappingExposureUnitIds: ov.fieldAttributionLedger.overlappingExposureUnitIds,
            causalIdentification: ov.fieldAttributionLedger.causalIdentification,
            attributableNetProfitAfterCosts: ov.fieldAttributionLedger.attributableNetProfitAfterCosts,
          },
        });
      }

      // Case 7: Post-close restatement / reclassification / late cost reopens aggregate & updates totals
      {
        const restatementNotice: FieldTestRestatementNotice = {
          noticeId: 'restatement-q1-001',
          kind: 'RECLASSIFICATION',
          affectedInterventionIds: ['int-valid-supplier'],
          affectedLineIds: ['line-spirit-exp'],
          effectiveAt: dateAt(124),
          recordedAt: dateAt(124),
          reason: 'Controller reclassified $8.4M of supplier credit from direct expense to asset basis',
          sourceRef: makeRef('EXTERNAL_FINANCE', 'restatement-src-1', 'restatement-src-1'),
          resolvedByReconciliationRef: null,
        };
        await appendEnterpriseFieldTestEntry(ctx, {
          mandateRecordId: mandateId,
          entryKind: 'RESTATEMENT',
          entry: restatementNotice,
          validAt: restatementNotice.effectiveAt,
          idempotencyKey: 'entry-restatement-1',
        });

        // Reconcile while restatement notice is UNRESOLVED -> claimCurrent must be false!
        const unresolvedRec = await reconcileEnterpriseFieldTestLedger(ctx, {
          mandateRecordId: mandateId,
          asOf: dateAt(129),
          elapsedMonths: 4,
          intendedActions: [intendedValid],
          interventionChanges: [changeValid],
          authorizations: [authValid],
          executionOutcomes: [execValid],
          accountingLines: [accountingLines[0]!, accountingLines[1]!, accountingLines[3]!],
          counterfactuals: [counterfactuals[0]!],
          opportunities: [],
          restatementNotices: [restatementNotice],
          allIncrementalCostsBookedOnce: true,
          priorReconciliationId: reconciledRecord.ref.id,
          idempotencyKey: 'reconcile-unresolved-restatement',
        });
        const ur = unresolvedRec.payload.reconciliation as FieldTestReconciliationResult;
        assert.equal(ur.fieldAttributionLedger.claimCurrent, false);
        assert.equal(ur.predicates.claimRemainsCurrent, false);
        assert.deepEqual(ur.fieldAttributionLedger.activeRestatementNoticeIds, ['restatement-q1-001']);
        assert.equal(ur.fieldGate.status, 'OPEN');

        // Now post superseding accounting line ($20M instead of $28.4M) + resolved notice -> totals recomputed cleanly
        const revisedExpLine: FieldTestAccountingLine = {
          ...accountingLines[0]!,
          lineId: 'line-spirit-exp-rev2',
          canonicalObjectId: 'gl-spirit-exp-2027',
          amount: { lower: '20000000', upper: '20000000' },
          supersedesLineId: 'line-spirit-exp',
        };
        const resolvedNotice: FieldTestRestatementNotice = {
          ...restatementNotice,
          resolvedByReconciliationRef: makeRef('EXTERNAL_FINANCE', 'restatement-resolved-1', 'res-1'),
        };
        const resolvedRec = await reconcileEnterpriseFieldTestLedger(ctx, {
          mandateRecordId: mandateId,
          asOf: dateAt(131),
          elapsedMonths: 4,
          intendedActions: [intendedValid],
          interventionChanges: [changeValid],
          authorizations: [authValid],
          executionOutcomes: [execValid],
          accountingLines: [accountingLines[0]!, revisedExpLine, accountingLines[1]!, accountingLines[3]!],
          counterfactuals: [counterfactuals[0]!],
          opportunities: [],
          restatementNotices: [resolvedNotice],
          allIncrementalCostsBookedOnce: true,
          priorReconciliationId: unresolvedRec.ref.id,
          idempotencyKey: 'reconcile-resolved-restatement',
        });
        const rr = resolvedRec.payload.reconciliation as FieldTestReconciliationResult;
        // Revised gross: 20M + 11.4M = 31.4M; cost: 1.8M => net: 29.6M (old 28.4M line superseded, not double-counted!)
        assert.equal(rr.fieldAttributionLedger.recognizedGrossBenefit.lower, '31400000');
        assert.equal(rr.fieldAttributionLedger.recognizedNetProfitAfterCosts.lower, '29600000');
        assert.equal(rr.fieldAttributionLedger.claimCurrent, true);
        assert.equal(rr.predicates.claimRemainsCurrent, true);

        const history = await readEnterpriseFieldTestLedgerHistory(ctx, { mandateRecordId: mandateId });
        assert.equal(history.complete, true);
        assert.ok(history.records.length >= 8);

        cases.push({
          name: 'post-close-restatement-reopens-claim-and-supersedes-line',
          status: 'PASS',
          inputs: { noticeId: restatementNotice.noticeId, originalAmount: '28400000', revisedAmount: '20000000' },
          steps: [
            'Append RESTATEMENT notice to durable s7_economic_records',
            'Reconcile with unresolved notice and assert claimCurrent === false',
            'Reconcile with superseding accounting line and resolved notice; assert old line is replaced and net profit drops from 38M to 29.6M',
          ],
          observed: {
            unresolvedClaimCurrent: ur.fieldAttributionLedger.claimCurrent,
            resolvedRecognizedNetProfit: rr.fieldAttributionLedger.recognizedNetProfitAfterCosts,
            resolvedClaimCurrent: rr.fieldAttributionLedger.claimCurrent,
            durableHistoryCount: history.records.length,
          },
        });
      }

      // Case 8: Field gate stays OPEN on local/test evidence even when synthetic attributable profit >= $200M,
      // and ONLY closes when independent REVIEWED_PROTECTED_DOMAIN FIELD evidence satisfies all predicates + >= $200M lower bound
      {
        const bigLine: FieldTestAccountingLine = {
          lineId: 'line-big-220m',
          canonicalObjectId: 'gl-big-220m',
          interventionId: 'int-valid-supplier',
          reportingEntityId,
          currency: 'USD',
          accrualAt: dateAt(348),
          periodCloseAt: dateAt(364),
          recognitionClass: 'REALIZED_EXPENSE_REDUCTION',
          amount: { lower: '220000000', upper: '220000000' },
          costCategory: null,
          sourceRef: makeRef('EXTERNAL_GL', 'gl-big-220m', 'gl-big-220m'),
          controllerSignoffRef: makeRef('EXTERNAL_FINANCE', 'ctrl-big', 'ctrl-big'),
          supersedesLineId: null,
        };
        const bigCost: FieldTestAccountingLine = {
          lineId: 'line-big-cost-10m',
          canonicalObjectId: 'gl-big-cost-10m',
          interventionId: 'int-valid-supplier',
          reportingEntityId,
          currency: 'USD',
          accrualAt: dateAt(348),
          periodCloseAt: dateAt(364),
          recognitionClass: 'INCREMENTAL_COST',
          amount: { lower: '10000000', upper: '10000000' },
          costCategory: 'INTERVENTION',
          sourceRef: makeRef('EXTERNAL_GL', 'gl-big-cost', 'gl-big-cost'),
          controllerSignoffRef: makeRef('EXTERNAL_FINANCE', 'ctrl-big-cost', 'ctrl-big-cost'),
          supersedesLineId: null,
        };
        const bigCf: FieldTestCounterfactualEstimate = {
          interventionId: 'int-valid-supplier',
          identification: 'DESIGN_BASED_CONDITIONAL',
          counterfactualNetProfit: { lower: '0', upper: '0' },
          samplingRadiusUpper: '5000000', // 210M - 5M = 205M >= 200M!
          assumptions: ['Independent cluster control'],
          limitations: [],
          jointReconciliationRef: null,
          independentCausalEvidenceRef: makeRef('EXTERNAL_CAUSAL', 'cf-big-1', 'cf-big-1'),
        };

        // 8a. Durable local/test reconciliation -> fieldGate MUST stay OPEN!
        const localBigRec = await reconcileEnterpriseFieldTestLedger(ctx, {
          mandateRecordId: mandateId,
          asOf: dateAt(364),
          elapsedMonths: 12,
          intendedActions: [intendedValid],
          interventionChanges: [changeValid],
          authorizations: [authValid],
          executionOutcomes: [execValid],
          accountingLines: [bigLine, bigCost],
          counterfactuals: [bigCf],
          opportunities: [],
          restatementNotices: [],
          allIncrementalCostsBookedOnce: true,
          idempotencyKey: 'reconcile-local-205m',
        });
        const lbr = localBigRec.payload.reconciliation as FieldTestReconciliationResult;
        assert.deepEqual(lbr.fieldAttributionLedger.attributableNetProfitAfterCosts, { lower: '205000000', upper: '215000000' });
        assert.equal(lbr.fieldGate.targetMetAtLowerBound, true);
        assert.equal(lbr.fieldGate.independentFieldEvidenceEstablished, false);
        assert.equal(lbr.fieldGate.status, 'OPEN');
        assert.ok(lbr.fieldGate.blockingReasons.includes('INDEPENDENT_FIELD_EVIDENCE_NOT_ESTABLISHED'));

        // 8b. Pure evaluator with REVIEWED_PROTECTED_DOMAIN FIELD independent evidence -> gate CLOSES
        const allFieldRefs = [
          historicalRegistration.ref,
          mandate.reportingEntityRef,
          mandate.rightsGrantRef,
          mandate.comparatorProtocolRef,
          mandate.eligiblePopulationRef,
          mandate.independentFinanceReviewerRef,
          mandate.independentCausalReviewerRef,
          intendedValid.incumbentPolicyRef,
          intendedValid.comparatorRuleRef,
          intendedValid.witnessedByRef,
          changeValid.actionBoundsRef,
          authValid.authorityScopeRef,
          authValid.signedAuthorizationRef,
          execValid.providerReadbackRef!,
          bigLine.sourceRef,
          bigLine.controllerSignoffRef!,
          bigCost.sourceRef,
          bigCost.controllerSignoffRef!,
          bigCf.independentCausalEvidenceRef!,
        ];
        const fieldInput: FieldTestReconciliationInput = {
          schema: 'finnor.field-test-reconciliation-request.v1',
          tenantId,
          principalId: ownerId,
          mandate,
          mandateRef: historicalRegistration.ref,
          reconciledAt: dateAt(374),
          asOf: dateAt(364),
          elapsedMonths: 12,
          intendedActions: [intendedValid],
          interventionChanges: [changeValid],
          authorizations: [authValid],
          executionOutcomes: [execValid],
          accountingLines: [bigLine, bigCost],
          counterfactuals: [bigCf],
          opportunities: [],
          restatementNotices: [],
          evidence: makeEvidence(allFieldRefs, tenantId, {
            knowledgeAt: dateAt(369),
            independent: true,
            sourceOrigin: 'FIELD',
            protectionDomain: 'REVIEWED_PROTECTED_DOMAIN',
          }),
          jointReconciliationRef: null,
          priorReconciliationRef: null,
          allIncrementalCostsBookedOnce: true,
        };
        const fieldVerified = reconcileFieldTestAttribution(fieldInput);
        assert.equal(fieldVerified.fieldGate.status, 'CLOSED');
        assert.equal(fieldVerified.fieldGate.independentFieldEvidenceEstablished, true);
        assert.equal(fieldVerified.fieldGate.targetMetAtLowerBound, true);
        assert.equal(fieldVerified.executionAuthorityGranted, false);

        // The independent oracle uses exact integer amounts. Neither the ordering of
        // submitted lines nor the date their supporting record was stored changes accrual.
        const money = fc.integer({ min: 1, max: 100_000 });
        const interval = (lower: number, upper = lower) => ({ lower: String(lower), upper: String(upper) });
        const cutoff = dateAt(348);
        const nextInstant = new Date(Date.parse(cutoff) + 1).toISOString();
        const accountingProperty = fc.property(money, money, money, fc.boolean(), fc.boolean(),
          (loss, gain, cost, corrected, reversed) => {
            const original = { ...bigLine, currency: corrected ? 'EUR' : 'USD', amount: interval(-loss, gain) };
            const amendment = { ...bigLine, lineId: 'amendment', supersedesLineId: original.lineId,
              accrualAt: corrected ? cutoff : nextInstant, amount: interval(-2 * loss, 2 * gain) };
            const lines = [original, amendment, { ...bigCost, amount: interval(cost) }];
            const input = { ...fieldInput, asOf: cutoff, accountingLines: reversed ? lines.reverse() : lines,
              executionOutcomes: [{ ...execValid, status: 'FAILED' as const, providerReadbackRef: null }] };
            const ledger = reconcileFieldTestAttribution(input).fieldAttributionLedger;
            const factor = corrected ? 2 : 1;
            assert.deepEqual(ledger.recognizedGrossBenefit, interval(-factor * loss, factor * gain));
            assert.deepEqual(ledger.attributableNetProfitAfterCosts, interval(-factor * loss - cost, -cost));
            assert.throws(() => reconcileFieldTestAttribution({ ...input, accountingLines: [...lines, original] }),
              { code: 'DUPLICATE_ACCOUNTING_LINE' });
          });
        const accountingRun = { seed: 7_330, numRuns: 100 };
        fc.assert(accountingProperty, accountingRun);
        cases.push({ name: 'generated-failed-outcome-and-accrual-cuts', status: 'PASS', inputs: accountingRun,
          steps: ['Vary losses, gains, costs, correction time, replaced currency and submission order',
            'Compare recognized and attributable intervals against independent integer arithmetic'],
          observed: { runs: accountingRun.numRuns } });

        // Exercise the stored-history merge separately from the arithmetic evaluator.
        let caseIndex = 0;
        const storageRun = { seed: 7_331, numRuns: 8 };
        await fc.assert(fc.asyncProperty(money, money, fc.boolean(), async (oldValue, newValue, reversed) => {
          const key = 'ledger-property-' + caseIndex++;
          const record = await registerEnterpriseFieldTestMandate(ctx, { mandate: { ...mandate, key }, rightsRef: 'property',
            idempotencyKey: key, mode: 'RETROSPECTIVE' });
          const first = { ...bigLine, accrualAt: cutoff, amount: interval(oldValue) };
          const replacement = { ...bigLine, lineId: 'corrected-line', supersedesLineId: first.lineId,
            accrualAt: nextInstant, amount: interval(newValue) };
          const lines = reversed ? [replacement, first] : [first, replacement];
          for (const line of lines) await appendEnterpriseFieldTestEntry(ctx, { mandateRecordId: record.ref.id,
            entryKind: 'ACCOUNTING_LINE', entry: line, validAt: dateAt(353), idempotencyKey: key + line.lineId });
          const input = { mandateRecordId: record.ref.id, elapsedMonths: 12, intendedActions: [intendedValid],
            interventionChanges: [changeValid], authorizations: [authValid], executionOutcomes: [execValid],
            counterfactuals: [bigCf], accountingLines: [], opportunities: [], restatementNotices: [], allIncrementalCostsBookedOnce: true };
          for (const [asOf, expected] of [[cutoff, oldValue], [nextInstant, newValue]] as const) {
            const observed = await reconcileEnterpriseFieldTestLedger(ctx, { ...input, asOf, idempotencyKey: key + asOf });
            const result = observed.payload.reconciliation as FieldTestReconciliationResult;
            assert.deepEqual(result.fieldAttributionLedger.recognizedGrossBenefit, interval(expected));
          }
          const laterAction = { ...intendedValid, interventionId: 'later', unitId: 'later' };
          await appendEnterpriseFieldTestEntry(ctx, { mandateRecordId: record.ref.id, entryKind: 'INTENDED_ACTION',
            entry: laterAction, validAt: nextInstant, idempotencyKey: key + '-later-action' });
          const notice: FieldTestRestatementNotice = {
            noticeId: key + '-notice', kind: 'RECLASSIFICATION', affectedInterventionIds: [intendedValid.interventionId],
            affectedLineIds: [first.lineId], effectiveAt: cutoff, recordedAt: cutoff, reason: 'Revised accrual',
            sourceRef: first.sourceRef, resolvedByReconciliationRef: null,
          };
          await appendEnterpriseFieldTestEntry(ctx, { mandateRecordId: record.ref.id, entryKind: 'RESTATEMENT',
            entry: notice, validAt: cutoff, idempotencyKey: key + '-open' });
          await reconcileEnterpriseFieldTestLedger(ctx, { ...input, asOf: nextInstant, idempotencyKey: key + '-resolve',
            restatementNotices: [{ ...notice, resolvedByReconciliationRef: first.controllerSignoffRef }] });
          for (const [asOf, resolved] of [[nextInstant, true], [cutoff, false]] as const) {
            const stored = await reconcileEnterpriseFieldTestLedger(ctx, { ...input, asOf, idempotencyKey: key + '-reread-' + asOf });
            const ledger = (stored.payload.reconciliation as FieldTestReconciliationResult).fieldAttributionLedger;
            assert.deepEqual(ledger.activeRestatementNoticeIds, resolved ? [] : [notice.noticeId]);
            assert.equal(ledger.interventions.some(i => i.interventionId === laterAction.interventionId), resolved);
          }
          await assert.rejects(reconcileEnterpriseFieldTestLedger(ctx, { ...input, asOf: cutoff,
            accountingLines: [first, first], idempotencyKey: key + '-duplicate' }), { code: 'DUPLICATE_ACCOUNTING_LINE' });
        }), storageRun);
        cases.push({ name: 'generated-durable-restatement-cuts', status: 'PASS', inputs: storageRun,
          steps: ['Store an original amount and a later correction in either order', 'Read both historical cuts after durable storage',
            'Reject duplicate submitted identity before merging history'], observed: { runs: storageRun.numRuns } });

        cases.push({
          name: 'field-gate-stays-open-on-local-test-data-and-closes-only-on-independent-field-evidence',
          status: 'PASS',
          inputs: { syntheticAttributableLowerBound: '205000000', target: '200000000' },
          steps: [
            'Reconcile $205M attributable lower bound using local/test data through durable owner',
            'Assert fieldGate.status === OPEN with INDEPENDENT_FIELD_EVIDENCE_NOT_ESTABLISHED',
            'Reconcile same amounts with authenticated independent FIELD + REVIEWED_PROTECTED_DOMAIN evidence',
            'Assert fieldGate.status === CLOSED while executionAuthorityGranted remains false',
          ],
          observed: {
            localTestGateStatus: lbr.fieldGate.status,
            localTestBlockingReasons: lbr.fieldGate.blockingReasons,
            independentFieldGateStatus: fieldVerified.fieldGate.status,
          },
        });
      }

      // Case 9: Foreign tenant/principal fails closed on durable PostgreSQL storage
      {
        let deniedStatus = 0;
        try {
          await reconcileEnterpriseFieldTestLedger(foreignCtx, {
            mandateRecordId: mandateId,
            asOf: dateAt(119),
            elapsedMonths: 4,
            intendedActions: [],
            interventionChanges: [],
            authorizations: [],
            executionOutcomes: [],
            accountingLines: [],
            counterfactuals: [],
            opportunities: [],
            restatementNotices: [],
            allIncrementalCostsBookedOnce: true,
            idempotencyKey: 'foreign-attempt',
          });
        } catch (err: any) {
          deniedStatus = err?.status ?? 0;
        }
        assert.equal(deniedStatus, 404);
        cases.push({
          name: 'tenant-isolation-fails-closed-on-foreign-principal',
          status: 'PASS',
          inputs: { foreignTenantId: otherTenantId },
          steps: ['Attempt to reconcile owner mandate from a foreign tenant context', 'Assert 404 ECONOMIC_CONTEXT_UNAVAILABLE'],
          observed: { status: deniedStatus },
        });
      }
    }

    const report = {
      schema: 'finnor.s7.field-test-ledger-e2e-artifact.v1',
      startedAt,
      finishedAt: new Date().toISOString(),
      qualification: 'LOCAL_DISPOSABLE_TEST_EVIDENCE_FIELD_GATE_OPEN',
      sourcesUnchanged: true,
      rerunCommand: 'cd finnor-os && npx vitest run tests/integration/field-test-attribution-ledger.e2e.test.ts',
      caseCount: cases.length,
      results: cases,
    };
    const jsonBytes = JSON.stringify(report, null, 2);
    const artifactPath = join(evidenceDir, 'results.json');
    await writeFile(artifactPath, jsonBytes, 'utf8');
    console.log(
      JSON.stringify({
        artifactPath,
        artifactSha256: createHash('sha256').update(jsonBytes).digest('hex'),
        cases: cases.length,
        allPassed: cases.every(c => c.status === 'PASS'),
      }),
    );
  } finally {
    await nativeDb.stop();
  }
}

main().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});

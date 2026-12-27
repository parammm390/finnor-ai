/** Generated supplier subledger and distinct FINANCIAL_SOURCE attestor. All
 * application writes/reads go through the actual signed economic-outcomes routes.
 * Never start this fixture from a product route or against a live source. */
import {z} from 'zod';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { createEconomicLedger } from '../../../../scripts/s7/ledger-fixture.mjs';
import { resolveEconomicOwnerReference } from '../../../../packages/governed-execution/src/owner-transport';
import { economicHash } from '../../../../packages/epistemic-runtime/src/economic-attribution';
import { priceLeakagePostingClaim } from '../../../../packages/epistemic-runtime/src/price-leakage';
import { supplierCreditDestinationClaim, supplierUnitKey, supplierJournalKey, supplierUnitClaim } from '../../../../packages/private-equity/src/enterprise-supplier-credit-posting';
import type { EconomicRef } from '../../../../packages/shared-types/src/economic-attribution';
import type { FieldTestAccountingLine, FieldTestMandate } from '../../../../packages/shared-types/src/field-test-attribution';

type Signed = {request(path: string, body: unknown, identity?: 'actor' | 'other'): Promise<{status: number; body: any}>;
  readResponse?: (path:string,query:Record<string,string>,identity?:'actor'|'other')=>Promise<Response>};
// Join the actual signed effect approval, not the current Work or S7 owner.
const approvalWitness = z.object({id:z.string().uuid(),domainActionId:z.string().uuid(),tenantId:z.string().uuid(),
  step:z.literal('confirmed'),timestamp:z.string().datetime(),input:z.object({by:z.string().uuid(),role:z.string().min(1),typedConfirmation:z.literal(true)}),
  output:z.object({businessEffectId:z.string().uuid(),authorizedEffectHash:z.string(),intendedEffectHash:z.string()})});
type Ledger = Awaited<ReturnType<typeof createEconomicLedger>>;
type Call = {method: string; effectId: string; status: number | string; body: unknown};
const route = async (signed: Signed, op: string, data: unknown) => {
  const result = await signed.request('economic-outcomes/' + op, data);
  assert.equal(result.status, 200, op + ': ' + JSON.stringify(result.body));
  return result.body;
};
const iso = (t = Date.now()) => new Date(t).toISOString();
// Provision only the independent service and keys. No Work, terms, posting,
// approval or economic evidence exists until the signed journey below.
export async function prepareSupplierAuthority(p: {
  tenantId: string; principalId: string; shared?: {ledger: Ledger; financialPrincipal: string};
}) {
  const prior = Object.fromEntries(['FINNOR_S6_OWNER_TRANSPORT_CONFIG', 'FINNOR_S6_OWNER_TRANSPORT_ROOT']
    .map((k) => [k, process.env[k]]));
  if (!p.shared && prior.FINNOR_S6_OWNER_TRANSPORT_CONFIG) throw new Error('Share the existing fixture ledger, do not overwrite its scope');
  const financial = p.shared?.financialPrincipal ?? randomUUID();
  assert.notEqual(financial, p.principalId);
  const variant = !p.shared && process.env.NODE_ENV==='test' && process.env.FINNOR_S7_EXIT_TEST;
  const valuer = randomUUID();
  const extra = variant ? {treasuryPrincipal:randomUUID(),fieldPrincipals:{allocation:randomUUID(),destination:randomUUID()}} : null;
  const ledger = p.shared?.ledger ?? await createEconomicLedger(p.tenantId, p.principalId, valuer, {financialPrincipal: financial,...extra});
  let closed = false;
  async function close() {
    if (p.shared || closed) return;
    closed = true;
    try { await ledger.stop(); } finally {
      for (const [k, value] of Object.entries(prior)) if (value === undefined) delete process.env[k]; else process.env[k] = value;
    }
  }
  return { ledger, financial, valuer, variant, extra, close };
}

export async function startSupplierFinanceFixture(p: {
  signed: Signed; tenantId: string; principalId: string; workId: string; originalDeadlineAt: string;
  authority?: Awaited<ReturnType<typeof prepareSupplierAuthority>>;
  onRegistered?: () => void;
  /** Reuse scope only when callers already own an independent finance signer. */
  shared?: {ledger: Ledger; financialPrincipal: string};
}) {
  // Independently prescribed journal facts, NOT numbers extracted from FINNOR's
  // candidate decision. This single generated AP credit does not measure profit.
  const gl = {journalId: 'supplier-ap-' + p.workId, lineId: 'fixture-invoice-credit-' + p.workId, amount: '32.00',
    entity: 'portfolio-co', currency: 'USD', contract: 'vendor-service-rebate',
    serviceFrom: '2025-01-01', serviceTo: '2025-04-01'};
  const { ledger, financial, valuer, variant, extra, close } = p.authority ?? await prepareSupplierAuthority(p);
  const published: Array<{ref: EconomicRef; receipt: unknown}> = [];
  async function readProtected() {
    const scope = {semanticOwner: 'S7', tenantId: p.tenantId, principalId: p.principalId};
    const reads = [];
    for (const entry of published) {
      const {reference, receipt} = await resolveEconomicOwnerReference(scope, entry.ref, {
        purpose: 'CONSUMER',
        rightsRef: ledger.rights,
        principalId: entry.ref.owner === 'FINANCIAL_SOURCE' ? financial : p.principalId,
      });
      assert.equal(receipt.kind, 'REFERENCE');
      assert.equal(receipt.identity, entry.ref.id);
      assert.deepEqual(receipt, entry.receipt);
      reads.push({reference, receipt});
    }
    return {key: ledger.publicKey, reads};
  }
  async function publish(owner: string, id: string, claim: unknown): Promise<EconomicRef> {
    const content = {sourceOrigin: 'GENERATED_CHALLENGE', independent: owner === 'FINANCIAL_SOURCE', claim};
    const ref = {owner, id, version: 'supplier-finance-fixture-v1', contentDigest: economicHash(content)};
    const accepted = await ledger.publish({...ref, content});
    published.push({ref, receipt: accepted.body.receipt});
    return ref;
  }
  try {
    const directory = process.env.FINNOR_PE_OBJECTIVE_EVIDENCE_DIR;
    if (directory && process.env.FINNOR_V5_SUPPLIER_JOURNEY === "1" && !p.shared) {
      await writeFile(join(directory, "finance-owner.json"), JSON.stringify({
        tenant: p.tenantId, work: p.workId, principal: p.principalId, key: ledger.publicKey, at: iso(),
      }), { flag: "wx", mode: 0o600 });
    }
    const dest = await publish('FINANCIAL_SOURCE', gl.journalId, supplierCreditDestinationClaim(gl.journalId, gl.entity));
    const operating = await publish('BUSINESS_OWNER', 'basis-' + p.workId, {
      schema: 'finnor.generated-supplier-operating-basis.v1', tenantId: p.tenantId, workId: p.workId,
      gl, originalDeadlineAt: p.originalDeadlineAt, comparison: 'OBSERVATIONAL_UNIDENTIFIED',
    });
    const caseId = 'supplier-credit-' + p.workId;
    // Warm the existing signed read before registering a true future cut.
    const warm = await p.signed.request('economic-outcomes/read', {id: 'absent-' + p.workId});
    assert.equal(warm.status, 404, JSON.stringify(warm.body));
    const registeredAt = iso(), periodStartAt = iso(Date.now() + 1600);
    assert.ok(Date.parse(periodStartAt) < Date.parse(p.originalDeadlineAt), 'original deadline precedes registration');
    const mandate: FieldTestMandate = {
      schema: 'finnor.field-test-mandate.v1', version: 's7-field-test-net-profit-v1', semanticOwner: 'S7',
      key: caseId, episodeId: p.workId, reportingEntityId: gl.entity, reportingEntityRef: operating,
      accountingBasis: 'Single generated AP credit; no income or cash close', currency: gl.currency,
      annualRevenueBaseline: '10000', targetAdditionalNetProfit: '1000', periodStartAt,
      periodEndAt: iso(Date.parse(periodStartAt) + 365 * 86400000), horizonMonths: 12, registeredAt,
      rightsGrantRef: operating, comparatorProtocolRef: operating, eligiblePopulationRef: operating,
      counterfactualMethod: 'OBSERVATIONAL_UNIDENTIFIED', independentFinanceReviewerRef: dest,
      independentCausalReviewerRef: operating, excludedGainCategories: ['UNRELATED_ACQUISITION_GAIN','MARKET_GAIN'],
      correctionOf: null, priceLeakagePilot: {
        contractFamilyRef: operating, eligibilityRuleRef: operating, decisionRuleRef: operating, ledgerDestinationRef: dest,
        sourceIssuers: [{owner: 'FINANCIAL_SOURCE', principalId: financial}], shadowUntil: periodStartAt,
        reversalWindowDays: 30, eligibleLines: [{interventionId: caseId, invoiceLineId: gl.lineId, clusterId: gl.contract,
          arm: 'FINNOR', deadline: p.originalDeadlineAt, supplierCredit: {workId: p.workId, contractId: gl.contract,
            servicePeriodStart: gl.serviceFrom, servicePeriodEndExclusive: gl.serviceTo}}],
      },
    };
    if (extra) mandate.priceLeakagePilot!.sourceIssuers.push(
      {owner:'INDEPENDENT_VALUER',principalId:valuer},
      {owner:'DESTINATION_SOURCE',principalId:extra.fieldPrincipals.destination},
      {owner:'TREASURY_SOURCE',principalId:extra.treasuryPrincipal});
    const registered = await route(p.signed, 'register-field-test', {mandate, rightsRef: ledger.rights, idempotencyKey: caseId});
    const ref = registered.ref as EconomicRef;
    const append = (signed: Signed, entryKind: string, entry: unknown, validAt: string, key: string) =>
      route(signed, 'append-field-test-entry', {mandateRecordId: ref.id, entryKind, entry, validAt, idempotencyKey: key + ':' + p.workId});
    const intended = await append(p.signed, 'INTENDED_ACTION', {
      interventionId: caseId, unitId: gl.lineId, reportingEntityId: gl.entity,
      intendedActionSummary: 'Continue incumbent supplier terms; no causal comparator is qualified',
      intendedActionDigest: economicHash({purpose: 'incumbent', workId: p.workId, contract: gl.contract}),
      incumbentPolicyRef: operating, comparatorRuleRef: operating, registeredAt, witnessedByRef: operating,
      expectedBaselineNetProfit: null,
    }, registeredAt, 'intended');
    p.onRegistered?.();
    // Shadow is a real bound. Do not move the approval or original deadline.
    if (Date.now() < Date.parse(periodStartAt)) await delay(Date.parse(periodStartAt) - Date.now());
    let reversePosting: (() => Promise<{correction: EconomicRef; original: EconomicRef; line: FieldTestAccountingLine;
      refusal: string; oldAssessment: string; foreign: number}>) | undefined;
    const finish = async (v: {signed: Signed; effectId: string; providerCalls: readonly Call[]; receipt: unknown; approvals: readonly unknown[]; approverWithdrawnAt?: string}) => {
      const receipt = v.receipt as {receiptDigest: string; effectId: string; workId: string; observedAt: string;
        effectHash: string; actionId:string; approvedAt: string; originalDeadlineAt: string; commandId: string;
        externalId: string; readbackDigest: string; decisionDigest: string; sourceVersionId: string};
      assert.equal(receipt?.workId, p.workId); assert.equal(receipt.effectId, v.effectId);
      const reads = v.providerCalls.filter((call) => call.method === 'GET' && call.status === 200 && call.effectId === v.effectId);
      const read = reads.at(-1)?.body as {effectId: string; creditPostedOn: string; postedCreditMinor: string; currency: string;
        contractId: string; status: string; rebateScope: {operatingEntityId: string; servicePeriodStart: string; servicePeriodEndExclusive: string}};
      assert.equal(read?.effectId, v.effectId); assert.equal(read.status, 'credit_posted');
      assert.equal(read.postedCreditMinor, '3200'); assert.equal(read.currency, gl.currency); assert.equal(read.contractId, gl.contract);
      assert.deepEqual(read.rebateScope, {operatingEntityId: gl.entity, servicePeriodStart: gl.serviceFrom, servicePeriodEndExclusive: gl.serviceTo});
      // The independent fixture books its separately prescribed journal line and
      // date; receipt digest binds custody, NOT the journal's identity or value.
      const posted = iso();
      const change = {interventionId: caseId, changedAt: receipt.approvedAt, actionChanged: true,
        changedActionSummary: 'Exercise the exact revised supplier credit', changedActionDigest: receipt.effectHash,
        deltaFromIntendedSummary: 'Replace the incumbent choice with the approved revised supplier terms',
        exposureUnitIds: [gl.lineId], actionBoundsRef: operating};
      const confirmed = v.approvals.flatMap(candidate => {
        const found = approvalWitness.safeParse(candidate);
        return found.success && found.data.tenantId === p.tenantId && found.data.domainActionId === receipt.actionId &&
          found.data.output.businessEffectId === receipt.effectId && found.data.output.authorizedEffectHash === receipt.effectHash &&
          found.data.output.intendedEffectHash === receipt.effectHash ? [found.data] : [];
      });
      assert.equal(confirmed.length,1,'No unique signed approval for this exact effect');
      const authority = confirmed[0]!;
      assert.ok(Date.parse(authority.timestamp)<=Date.parse(receipt.approvedAt));
      const auth = {interventionId: caseId, authorizerId: authority.input.by, authorizerRole: authority.input.role, authorityScopeRef: operating,
        authorizedActionDigest: receipt.effectHash, authorizedAt: receipt.approvedAt, validUntil: receipt.originalDeadlineAt, revokedAt: v.approverWithdrawnAt ?? null};
      if (auth.revokedAt) assert.ok(Date.parse(auth.revokedAt)>Date.parse(auth.authorizedAt));
      const authorized = await publish('BUSINESS_OWNER', 'supplier-approval-' + v.effectId,
        {schema: 'finnor.price-leakage-authorization.v1', mandateRef:ref, authorization:auth});
      const observed = {interventionId:caseId,status:'VERIFIED_READBACK',observedAt:receipt.observedAt,
        providerKey:receipt.externalId,overrideOrFailureNote:null,partialEffectRatio:null};
      const observedRef = await publish('FINANCIAL_SOURCE','supplier-readback-' + v.effectId,
        {schema:'finnor.price-leakage-destination-readback.v1',mandateRef:ref,destinationRef:dest,outcome:observed});
      await append(v.signed,'INTERVENTION_CHANGE',change,receipt.approvedAt,'changed-action');
      await append(v.signed,'AUTHORIZATION',{...auth,signedAuthorizationRef:authorized},receipt.approvedAt,'approved-action');
      await append(v.signed,'EXECUTION_OUTCOME',{...observed,providerReadbackRef:observedRef,manualAttestationRef:null},receipt.observedAt,'verified-outcome');
      const claimBindingRef = await publish('FINANCIAL_SOURCE', supplierUnitKey(v.effectId),
        supplierUnitClaim(ref, p.workId, v.effectId, receipt.receiptDigest, dest, gl.lineId));
      const line: FieldTestAccountingLine = {
        lineId: 'ap-line-' + p.workId, canonicalObjectId: gl.lineId, interventionId: caseId,
        reportingEntityId: gl.entity, currency: gl.currency, accrualAt: posted, periodCloseAt: posted,
        recognitionClass: 'REALIZED_EXPENSE_REDUCTION', amount: {lower: gl.amount, upper: gl.amount},
        costCategory: null, sourceRef: dest, controllerSignoffRef: null, supersedesLineId: null,
        priceLeakageBasis: {kind: 'POSTING', destinationRef: dest, reversesLineId: null,
          supplierCredit: {effectId: v.effectId, receiptDigest: receipt.receiptDigest, claimBindingRef}},
      };
      const independentLine = await publish('FINANCIAL_SOURCE', supplierJournalKey(dest, gl.lineId), priceLeakagePostingClaim(ref, line));
      line.sourceRef = independentLine;
      // A different fund/mandate or a second effect cannot reassign either
      // stable record. Exercise both protected immutable identities, not just
      // SQL's request idempotency.
      const competing = {sourceOrigin:'GENERATED_CHALLENGE',independent:true,claim:{creditAssignedTo:'competing-case'}};
      for (const stable of [claimBindingRef,independentLine]) {
        await assert.rejects(ledger.publish({...stable, contentDigest:economicHash(competing), content:competing}), /409/);
      }
      const record = await append(v.signed, 'ACCOUNTING_LINE', line, posted, 'posting');
      const retry = await append(v.signed, 'ACCOUNTING_LINE', line, posted, 'posting');
      assert.equal(retry.semanticReplay, true); assert.deepEqual(retry.ref, record.ref);
      const query = {id: record.ref.id, workId: p.workId, effectId: v.effectId, projection: 'supplier-credit-posting'};
      const matched = await route(v.signed, 'read', query);
      assert.equal(matched.status, 'MATCHED_GROSS_POSTING'); assert.equal(matched.grossCreditMinor, '3200');
      assert.equal(matched.settlementReceiptDigest, receipt.receiptDigest); assert.equal(matched.journalLineId, gl.lineId);
      assert.equal(matched.sourceOrigin, 'GENERATED_CHALLENGE'); assert.equal(matched.protectionDomain, 'DISPOSABLE_TEST_AUTHORITY');
      assert.equal(matched.recognizedNetProfit, null); assert.equal(matched.incrementalCash, null);
      const denied = await v.signed.request('economic-outcomes/read', query, 'other');
      assert.equal(denied.status, 404, JSON.stringify(denied.body));
      const asOf = iso();
      const assessment = await route(v.signed, 'reconcile-field-test', {mandateRecordId: ref.id, asOf, elapsedMonths: 0,
        intendedActions: [], interventionChanges: [], authorizations: [], executionOutcomes: [], accountingLines: [],
        counterfactuals: [], opportunities: [], restatementNotices: [], allIncrementalCostsBookedOnce: false,
        idempotencyKey: 'review:' + p.workId});
      const counts = assessment.payload.reconciliation.fieldAttributionLedger.cohortCounts;
      assert.equal(counts.totalRegistered,1);assert.equal(counts.changedActions,1);assert.equal(counts.verifiedExecuted,1);
      const fieldValue = await route(v.signed, 'read', {id: assessment.ref.id, projection: 'field-test-value'});
      assert.equal(assessment.payload.fieldGateStatus, 'OPEN'); assert.equal(fieldValue.recognized, null);
      assert.equal(fieldValue.attributed, null);
      const review = variant && v.signed.readResponse
        ? await (await import('../../../../scripts/s7/supplier-exit-case.mjs')).exerciseExit({
            variant, ledger, principalId:p.principalId, workId:p.workId, effectId:v.effectId,
            receiptDigest:receipt.receiptDigest, posting:record.ref, mandate:ref, read:v.signed.readResponse,
          }) : null;
      // A subsequent journal correction is a new signed fact. It can
      // invalidate the current projection without rewriting a Work receipt.
      reversePosting = async () => {
        const reversedAt = iso();
        const correction: FieldTestAccountingLine = {
          ...line, lineId: 'reverse-' + p.workId, canonicalObjectId: 'reversal-' + gl.lineId,
          accrualAt: reversedAt, periodCloseAt: reversedAt,
          amount: {lower: '-' + gl.amount, upper: '-' + gl.amount},
          priceLeakageBasis: {kind: 'REVERSAL', destinationRef: dest, reversesLineId: line.lineId},
        };
        correction.sourceRef = await publish('FINANCIAL_SOURCE', supplierJournalKey(dest, correction.canonicalObjectId),
          priceLeakagePostingClaim(ref, correction));
        const write = () => append(v.signed, 'ACCOUNTING_LINE', correction, reversedAt, 'reversal');
        const reversal = await write(), replay = await write();
        assert(replay.semanticReplay); assert.deepEqual(reversal.ref, replay.ref);
        assert.notEqual(record.ref.id, reversal.ref.id);
        const current = await v.signed.request('economic-outcomes/read', query);
        assert.equal(current.status, 409);
        assert.equal(current.body.code, 'SUPPLIER_POSTING_RECONCILIATION_REQUIRED');
        assert.equal(current.body.grossCreditMinor, undefined);
        const old = await route(v.signed, 'read', {id: assessment.ref.id, projection:'field-test-value'});
        assert.equal(old.status, 'RECONCILIATION_REQUIRED');
        assert.equal(old.recognized, null); assert.equal(old.attributed, null);
        const foreign = await v.signed.request('economic-outcomes/read', query, 'other');
        assert.equal(foreign.status, 404);
        if (review) await review(reversal.ref);
        return {correction:reversal.ref,original:record.ref,line:correction,refusal:current.body.code,
          oldAssessment:old.status,foreign:foreign.status};
      };
      return {ledgerKey:ledger.publicKey, mandateRef: ref, intendedRef: intended.ref, approvalWitnessId:authority.id, postedHistoricalAuthorization:auth, financeSourceIssuer:financial, postingRef: record.ref, assessmentRef: assessment.ref,
        projection: matched, observedCohortCounts:counts, fieldValue, singleSemanticPosting: true, competingUnitAndJournalClaimsRejected: true, foreignPrincipalStatus: denied.status,
        sourceOrigin: 'GENERATED_CHALLENGE', qualification: 'LOCAL_SIGNED_OWNER_AND_GENERATED_AP_JOURNAL; NO_FIELD_RECOGNITION_OR_CASH'};
    };
    return {ledgerKey:ledger.publicKey, mandateRef: ref, intendedRef: intended.ref, finish, close, readProtected, reverse: async () => {
      assert(reversePosting, 'Original signed posting required');
      return reversePosting();
    }};
  } catch (error) { await close(); throw error; }
}

/** After the completed ordinary journey has been recorded, change only the
 * disposable destination's balance. Drive a real independent GET through the
 * exact observation owner; never edit a FINNOR receipt, readback or projection. */
export async function exerciseLaterSupplierCreditConflict(
  signed: Signed & {read(path: string): Promise<{status: number; body: any}>},
  matched: {status: string; originalWorkId: string; effectId: string; postingRecordRef: EconomicRef; settlementReceiptDigest: string},
  effect: import('@finnor/shared-types').BusinessEffectSet, changeDestination: () => void, providerCalls: readonly Call[],
) {
  const {originalWorkId: workId, effectId} = matched;
  assert.equal(matched.status, 'MATCHED_GROSS_POSTING'); assert.equal(effect.id, effectId);
  const readWork = async () => {
    const response = await signed.read('works/' + workId);
    assert.equal(response.status, 200);
    return response.body.work.standingSettlement.find((v: {effectId: string}) => v.effectId === effectId);
  };
  const original = (await readWork()).verifiedReceipt;
  assert.equal(original.receiptDigest, matched.settlementReceiptDigest);
  assert.equal(original.postedCreditMinor, '3200');
  const {eligibilityProviderInputForEffect} = await import('../../../../packages/orchestration/src/eligibility-effect');
  const {readEligibilityTestProvider, ELIGIBILITY_TEST_PROVIDER} = await import('../../../../packages/tools/src/eligibility-test-provider');
  const {observeExternalEffect} = await import('@finnor/data-platform');
  const {settleExternalEffectObservation} = await import('../../../../packages/orchestration/src/external-observation');
  const {providerProfileDigest, ...expected} = eligibilityProviderInputForEffect(effect);
  changeDestination();
  const observed = await readEligibilityTestProvider(original.tenantId, original.integrationId, effectId, providerProfileDigest);
  assert.ok(observed && observed.status === 'credit_posted' && observed.postedCreditMinor === '3100');
  const checked = observeExternalEffect({
    tenantId:original.tenantId, businessEffectId:effectId, integrationId:original.integrationId, provider:ELIGIBILITY_TEST_PROVIDER,
    externalId:effectId, externalObjectType:'portfolio_service_rebate_credit', observedAt:iso(),
    expected:{...expected,status:'credit_posted',postedCreditMinor:expected.grossMinor}, observed, evidence:{mechanism:'read_after_write'},
  });
  assert.equal(checked.classification, 'divergent');
  assert.ok(Date.parse(checked.observedAt) > Date.parse(original.observedAt));
  await settleExternalEffectObservation(checked, {domainActionId:original.actionId, externalOperationKey:original.operationKey});
  const after = await readWork();
  assert.deepEqual(after.verifiedReceipt, original);
  const latest = after.readbacks.find((v: {classification:string; checkedAt:string; operationId:string}) =>
    v.classification === 'divergent' && v.operationId === original.operationId && Date.parse(v.checkedAt) === Date.parse(checked.observedAt));
  assert.equal(latest?.evidence.observed.postedCreditMinor, '3100');
  assert.equal(latest?.evidence.expected.postedCreditMinor, '3200');
  const query = {id:matched.postingRecordRef.id,workId,effectId,projection:'supplier-credit-posting'};
  const held = await signed.request('economic-outcomes/read', query);
  assert.equal(held.status, 409, JSON.stringify(held.body));
  assert.equal(held.body.code, 'SUPPLIER_DESTINATION_RECONCILIATION_REQUIRED');
  assert.equal(held.body.grossCreditMinor, undefined);
  const denied = await signed.request('economic-outcomes/read', query, 'other');
  assert.equal(denied.status, 404);
  const writes = providerCalls.filter(v => v.method === 'POST' && v.effectId === effectId);
  assert.equal(writes.length, 1);
  return {workId,effectId,operationId:original.operationId,postingRef:matched.postingRecordRef,matchingMinor:original.postedCreditMinor,
    ...(after.supplierRight ? {correction:latest.evidence.observed,disputedMinor:after.disputedMinor} : {}),
    conflictingMinor:observed.postedCreditMinor,firstCheckedAt:original.observedAt,conflictCheckedAt:latest.checkedAt,
    historicalReceiptDigest:original.receiptDigest,afterReceiptDigest:after.verifiedReceipt.receiptDigest,historicalReceiptUnchanged:true,
    signedMatchBefore:matched.status,afterStatus:held.status,afterCode:held.body.code,
    foreignAfterStatus:denied.status,totalDestinationWrites:writes.length,qualification:'DISPOSABLE_DESTINATION_AND_SIGNED_OWNER_READS'};
}

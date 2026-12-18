import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { EconomicRef } from '../../packages/shared-types/src/economic-attribution';
import type { FieldTestAccountingLine, FieldTestMandate, FieldTestReconciliationInput } from '../../packages/shared-types/src/field-test-attribution';
import type { PeMutationContext } from '../../packages/private-equity/src/types';
import { readSupplierEconomicHistoryForReceipt, readSupplierEconomicHistory, bindSupplierCreditPosting, readEnterpriseSupplierCreditPosting, readProtectedFieldSupplierPosting, supplierCreditDestinationClaim, supplierUnitClaim, supplierUnitKey, supplierJournalKey } from '../../packages/private-equity/src/enterprise-supplier-credit-posting';
import { sha256 } from '../../packages/planning/src/canonical';
import { economicHash } from '../../packages/epistemic-runtime/src/economic-attribution';
import { evaluatePriceLeakage, priceLeakagePostingClaim } from '../../packages/epistemic-runtime/src/price-leakage';

const { history, fetchRecord, sources, visible, settlements, tx, latest } = vi.hoisted(() => ({
  history: vi.fn(), fetchRecord: vi.fn(), sources: vi.fn(), visible: vi.fn(), settlements: vi.fn(), tx: vi.fn(), latest: vi.fn(),
}));
vi.mock('../../packages/db', () => ({canReadEmployeeWork: visible, withTenantTransaction: tx}));
vi.mock('../../packages/db/standing-settlement', () => ({readStandingSettlement: settlements}));
vi.mock('../../packages/private-equity/src/economic-store', () => ({authorizeEconomicActor:vi.fn(),economicActor: (c: PeMutationContext) => c.auth.userId,
  listStoredEconomicHistory: history, readStoredEconomicRecord: fetchRecord}));
vi.mock('../../packages/private-equity/src/enterprise-economic-attribution', () => ({
  economicSourceContent: (v: {reference: {content: unknown}}) => v.reference.content, resolveEconomicSourceCut: sources,
}));
const id = (n: number) => '00000000-0000-4000-8000-' + String(n).padStart(12, '0');
const ref = (id: string, owner = 'FINANCIAL_SOURCE'): EconomicRef => ({owner, id, version: 'v1', contentDigest: economicHash([owner, id])});
const principalId = id(1), tenantId = id(2), workId = id(3), effectId = id(4), issuer = id(5);
const ctx = {auth: {tenantId, userId: principalId, employeeId: principalId, role: 'owner'}} as PeMutationContext;
const mandateRef = ref('mandate', 'S7'), journal = ref('journal-12'), source = ref(supplierJournalKey(journal, 'AP-J-77:3')), unit=ref(supplierUnitKey(effectId)), postingRef = ref('accounting-record','S7');
const begin = '2025-11-01T00:00:00.000Z', day = '2025-11-03';
const at = (ms: string) => day + 'T12:00:00.' + ms + 'Z';
const scope = {workId, contractId: 'supplier-24', servicePeriodStart: '2025-01-01', servicePeriodEndExclusive: '2025-04-01'};
const receiptDigest = 'sha256:' + 'a'.repeat(64);
const witness = {tenantId, businessEffectId:effectId, externalId:effectId, integrationId:id(7),
  provider:'eligibility_distribution_test', externalObjectType:'portfolio_service_rebate_credit', classification:'present',
  observedAt:at('102000'), expected:{postedCreditMinor:'3200'}, observed:{postedCreditMinor:'3200',creditPostedOn:day},
  mismatches:[], evidence:{mechanism:'read_after_write'}};
const positive = {checkedAt:witness.observedAt, originalWitnessTime:witness.observedAt, classification:'present', evidence:witness};
const receipt = {schema: 'finnor.supplier-credit-readback.v1', tenantId, workId, effectId,
  classification: 'present', receiptDigest, readbackDigest: sha256(witness), externalId: effectId,
  externalObjectType: 'portfolio_service_rebate_credit', integrationId: id(7), provider: 'eligibility_distribution_test',
  operationId: id(8), sourceVersionId: id(9), decisionDigest: 'sha256:' + 'd'.repeat(64),
  originalDeadlineAt: at('123459'), approvedAt: at('100000'), observedAt: at('102000'), settledAt: at('105001'),
  contractId: scope.contractId, operatingEntityId: 'portco', servicePeriodStart: scope.servicePeriodStart,
  servicePeriodEndExclusive: scope.servicePeriodEndExclusive, currency: 'USD', postedCreditMinor: '3200', creditPostedOn: day};
function mandate(): FieldTestMandate {
  return {schema: 'finnor.field-test-mandate.v1', version: 's7-field-test-net-profit-v1', semanticOwner: 'S7',
    key: 'fixture', episodeId: workId, reportingEntityId: 'portco', reportingEntityRef: journal,
    accountingBasis: 'Independent AP journal', currency: 'USD', annualRevenueBaseline: '10000', targetAdditionalNetProfit: '1000',
    periodStartAt: begin, periodEndAt: '2026-11-01T00:00:00Z', horizonMonths: 12, registeredAt: '2025-10-31T00:00:00Z',
    rightsGrantRef: journal, comparatorProtocolRef: journal, eligiblePopulationRef: journal,
    counterfactualMethod: 'OBSERVATIONAL_UNIDENTIFIED', independentFinanceReviewerRef: journal, independentCausalReviewerRef: journal,
    excludedGainCategories: ['MARKET_GAIN', 'UNRELATED_ACQUISITION_GAIN'], correctionOf: null,
    priceLeakagePilot: {contractFamilyRef: journal, eligibilityRuleRef: journal, decisionRuleRef: journal, ledgerDestinationRef: journal,
      sourceIssuers: [{owner: 'FINANCIAL_SOURCE', principalId: issuer}], shadowUntil: begin, reversalWindowDays: 30,
      eligibleLines: [{interventionId: 'case', invoiceLineId: 'invoice', clusterId: 'supplier', arm: 'FINNOR', deadline: receipt.originalDeadlineAt, supplierCredit: scope}]},
  };
}
const line = (): FieldTestAccountingLine => ({lineId: 'gl-line-1', canonicalObjectId: 'AP-J-77:3', interventionId: 'case',
  reportingEntityId: 'portco', currency: 'USD', accrualAt: at('101000'), periodCloseAt: at('120000'),
  recognitionClass: 'REALIZED_EXPENSE_REDUCTION', amount: {lower: '32.00', upper: '32.00'}, costCategory: null,
  sourceRef: source, controllerSignoffRef: null, supersedesLineId: null,
  priceLeakageBasis: {kind: 'POSTING', destinationRef: journal, reversesLineId: null, supplierCredit: {effectId, receiptDigest, claimBindingRef:unit}}});
const input = {tenantId, workId, effectId};
const intended = {interventionId:'case', unitId:'invoice', reportingEntityId:'portco', intendedActionSummary:'incumbent',
  intendedActionDigest: 'e'.repeat(64), incumbentPolicyRef: journal, comparatorRuleRef: journal,
  registeredAt: '2025-10-31T00:00:00Z', witnessedByRef: journal, expectedBaselineNetProfit: null};
function cut() {
  const item = (r: EconomicRef) => ({ref:r, status:'RESOLVED_AUTHENTICATED', signatureVerified:true, independent:true,
    tenantId, knowledgeAt:at('125000'), protectedReceiptRef:ref('s6-receipt:'+r.id,'S6'), sourceOrigin:'GENERATED_CHALLENGE', protectionDomain:'DISPOSABLE_TEST_AUTHORITY'});
  const bound = (claim:unknown) => ({reference:{content:{claim}},receipt:{principalId:issuer}});
  return {evidence:[item(journal),item(source),item(unit)],readbacks:new Map([
    [journal.id, bound(supplierCreditDestinationClaim(journal.id, 'portco'))], [source.id, bound(priceLeakagePostingClaim(mandateRef,line()))],
    [unit.id,bound(supplierUnitClaim(mandateRef,workId,effectId,receiptDigest,journal,'AP-J-77:3'))],
  ])};
}
const read = () => readEnterpriseSupplierCreditPosting(ctx, {id:postingRef.id,workId,effectId});
type FixtureRow<T> = {ref: EconomicRef; payload: {entryKind: string; entry: T}};
function records(): [accounting: FixtureRow<FieldTestAccountingLine>, intendedAction: FixtureRow<typeof intended>] {
  return [{ref:postingRef,payload:{entryKind:'ACCOUNTING_LINE',entry:line()}},
    {ref:ref('pre','S7'),payload:{entryKind:'INTENDED_ACTION',entry:intended}}];
}
describe('S7 joined supplier-credit finance readback', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    tx.mockImplementation(async (_tenant, _opts, callback) => callback({}, {query:latest}));
    latest.mockResolvedValue({rows:[positive]}); visible.mockResolvedValue(true); settlements.mockResolvedValue([{effectId,verifiedReceipt:receipt}]);
    fetchRecord.mockImplementation(async (_:unknown, rid:string) => rid === mandateRef.id ? {kind:'PREREGISTRATION',ref:mandateRef,
      event:{rightsRef:'registered-right'},payload:{mode:'PROSPECTIVE',mandate:mandate()}} :
      {ref:postingRef,kind:'MEASUREMENT',validAt:line().accrualAt,estimandId:mandateRef.id,payload:{entryKind:'ACCOUNTING_LINE',entry:line()}});
    history.mockResolvedValue({complete:true,knowledgeAt:at('129999'),records:records()});
    sources.mockResolvedValue(cut());
  });
  it("locates one exact independently verified receipt from the original Work and withholds it after correction", async () => {
    const locator = () => readSupplierEconomicHistoryForReceipt(ctx,{workId,effectId,receiptDigest});
    const loc = {recordId:postingRef.id,receiptDigest};
    latest.mockImplementation(async (sql:string) => ({rows:sql.includes("AS \"recordId\"")?[loc]:[positive]}));
    await expect(locator()).resolves.toMatchObject({status:"MATCHED_GROSS_POSTING",originalWorkId:workId,
      effectId,receiptDigest,gross:{settlementReceiptDigest:receiptDigest}});
    const correction=ref("tail","S7");
    history.mockResolvedValue({complete:true,knowledgeAt:at("150000"),records:[
      ...records(),{ref:correction,payload:{entryKind:"INVALIDATION"}}]});
    await expect(locator()).resolves.toMatchObject({status:"RECONCILIATION_REQUIRED",receiptDigest,corrections:[correction],gross:null});
    await expect(readSupplierEconomicHistoryForReceipt(ctx,{workId:id(99),effectId,receiptDigest})).rejects.toThrow("ECONOMIC_CONTEXT_UNAVAILABLE");
    await expect(readSupplierEconomicHistoryForReceipt(ctx,{workId,effectId,receiptDigest:"sha256:"+"b".repeat(64)})).rejects.toThrow("ECONOMIC_CONTEXT_UNAVAILABLE");
  });
  it("denies conflicting claims, denied Work and an unverified link even when the locator matches",async()=>{
    const locator=()=>readSupplierEconomicHistoryForReceipt(ctx,{workId,effectId,receiptDigest});
    const loc={recordId:postingRef.id,receiptDigest};
    latest.mockResolvedValue({rows:[loc,{...loc,recordId:"rival"}]});
    await expect(locator()).rejects.toThrow("ECONOMIC_CONTEXT_UNAVAILABLE");
    latest.mockResolvedValue({rows:[loc]});
    visible.mockResolvedValue(false);
    await expect(locator()).rejects.toThrow("ECONOMIC_CONTEXT_UNAVAILABLE");
    visible.mockResolvedValue(true);
    settlements.mockResolvedValue([]);
    await expect(locator()).rejects.toThrow("ECONOMIC_CONTEXT_UNAVAILABLE");
  });
  it("does not leak the positive during a second claimant race on another mandate",async()=>{
    let matches=1;
    const loc={recordId:postingRef.id,receiptDigest};
    latest.mockImplementation(async (sql:string) => ({rows:sql.includes("AS \"recordId\"")?Array(matches).fill(loc):[positive]}));
    sources.mockImplementation(async()=>{matches=2;return cut()});
    await expect(readSupplierEconomicHistoryForReceipt(ctx,{workId,effectId,receiptDigest})).rejects.toThrow("ECONOMIC_CONTEXT_UNAVAILABLE");
  });
  it("keeps a proven contradiction disputed even after a fresh repeat of the first positive",async()=>{
    latest.mockResolvedValue({rows:[{...positive,disputed:true}]});
    await expect(read()).rejects.toThrow("SUPPLIER_DESTINATION_RECONCILIATION_REQUIRED");
  });
  it('withholds a second equal claim on the original intervention under a new journal and effect', async () => {
    const [posted, intended] = records();
    const other = structuredClone(posted);
    other.ref = ref('another-record','S7');
    other.payload.entry.lineId = 'another-line';
    other.payload.entry.canonicalObjectId = 'other-journal';
    other.payload.entry.sourceRef = ref(supplierJournalKey(journal,'other-journal'));
    const link = other.payload.entry.priceLeakageBasis!.supplierCredit!;
    link.effectId = id(99);
    link.claimBindingRef = ref(supplierUnitKey(id(99)));
    history.mockResolvedValue({complete:true,knowledgeAt:at('129999'),records:[posted,intended,other]});
    await expect(read()).rejects.toMatchObject({code:'SUPPLIER_POSTING_RECONCILIATION_REQUIRED'});
  });
  it('does not publish a stale result when finance invalidates the entry during external confirmation', async () => {
    sources.mockImplementation(async () => {
      history.mockResolvedValue({complete:true,knowledgeAt:at('150000'),records:[
        ...records(),{ref:ref('new-correction','S7'),payload:{entryKind:'INVALIDATION'}}]});
      return cut();
    });
    await expect(read()).rejects.toMatchObject({code:'SUPPLIER_POSTING_RECONCILIATION_REQUIRED'});
  });
  it('keeps the original identity while withholding money on a tail invalidation',async()=>{
    const correction=ref('late-restatement','S7');
    history.mockResolvedValue({complete:true,knowledgeAt:at('150000'),records:[
      ...records(),{ref:correction,payload:{entryKind:'INVALIDATION'}}]});
    await expect(readSupplierEconomicHistory(ctx,{id:postingRef.id,workId,effectId})).resolves.toMatchObject({
      originalWorkId:workId,originalDeadlineAt:receipt.originalDeadlineAt,status:'RECONCILIATION_REQUIRED',
      corrections:[correction],gross:null,recognizedNetProfit:null,incrementalCash:null,
    });
    await expect(readSupplierEconomicHistory(ctx,{id:postingRef.id,workId:id(73),effectId})).rejects.toThrow('ECONOMIC_CONTEXT_UNAVAILABLE');
  });
  it('returns the independently signed gross entry and its custody receipts, never profit or cash', async () => {
    await expect(read()).resolves.toMatchObject({status:'MATCHED_GROSS_POSTING',originalWorkId:workId,effectId,settlementReceiptDigest:receiptDigest,
      journalLineId:'AP-J-77:3',grossCreditMinor:'3200',originalDeadlineAt:receipt.originalDeadlineAt,settledOnTime:true,
      recognizedNetProfit:null,attributableNetProfit:null,incrementalCash:null,fieldGate:'OPEN',executionAuthorityGranted:false});
    expect(sources).toHaveBeenCalledWith(ctx, [journal,unit,source], undefined,{issuers:new Map([['FINANCIAL_SOURCE',issuer]]),rightsRef:'registered-right'});
  });
  it('withholds a duplicate standing receipt even for the exact same amount',async()=>{
    settlements.mockResolvedValue([{effectId,verifiedReceipt:receipt},{effectId,verifiedReceipt:receipt}]);
    await expect(read()).rejects.toThrow('SUPPLIER_SETTLEMENT_NOT_VERIFIED');
  });
  it('holds the field posting even if the fixture provider credit is relabelled by a finance source', async () => {
    const relabelled = cut();
    sources.mockResolvedValue({...relabelled, evidence: relabelled.evidence.map(item => ({
      ...item, sourceOrigin: 'FIELD', protectionDomain: 'REVIEWED_PROTECTED_DOMAIN',
    }))});
    await expect(readProtectedFieldSupplierPosting(ctx, {id:postingRef.id,workId,effectId}))
      .rejects.toThrow('SUPPLIER_PROTECTED_FIELD_POSTING_REQUIRED');
  });
  it('binds the field-qualified original credit to the native S5 reservation', async () => {
    const protectedCut = cut();
    sources.mockResolvedValue({...protectedCut, evidence: protectedCut.evidence.map(item => ({
      ...item, sourceOrigin: 'FIELD', protectionDomain: 'REVIEWED_PROTECTED_DOMAIN',
    }))});
    const allocation=ref('native-reservation','S5');
    latest.mockResolvedValue({rows:[{...positive,reservation:allocation,attemptId:id(30)}]});
    settlements.mockResolvedValue([{effectId,verifiedReceipt:{...receipt,provider:'external-ap',allocation}}]);
    await expect(readProtectedFieldSupplierPosting(ctx, {id:postingRef.id,workId,effectId}))
      .resolves.toMatchObject({reservationId:'native-reservation',recognizedNetProfit:null,incrementalCash:null});
  });
  it('holds a previously positive receipt after the actual allocation becomes unavailable',async()=>{
    settlements.mockResolvedValue([{effectId,verifiedReceipt:{...receipt,allocation:ref('stale-reservation','S5')}}]);
    await expect(read()).rejects.toThrow('SUPPLIER_FIELD_RESERVATION_CUSTODY_UNPROVEN');
  });
  it('keeps the historical digest when a strictly newer independent read reconfirms the same economic facts', async () => {
    const checkedAt=at('126001'), refreshed={...witness,observedAt:checkedAt};
    latest.mockResolvedValue({rows:[{...positive,checkedAt,evidence:refreshed}]});
    await expect(read()).resolves.toMatchObject({status:'MATCHED_GROSS_POSTING', settlementReceiptDigest:receiptDigest,
      destinationReadbackDigest:sha256(witness),currentDestination:{operationId:receipt.operationId,checkedAt,readbackDigest:sha256(refreshed)}});
    expect(tx).toHaveBeenCalledWith(tenantId,{userId:principalId,readOnly:true,isolation:'repeatable read'},expect.any(Function));
  });
  it.each(['divergent','unknown','tied','amount','date','other destination','missing history'])(
    'withholds the positive at the publication cut on %s, even after finance validated the earlier receipt', async why => {
      const checkedAt=at('126001'), evidence={...witness,observedAt:checkedAt,observed:{...witness.observed}};
      if (why==='amount') evidence.observed.postedCreditMinor='3100';
      if (why==='date') evidence.observed.creditPostedOn='2025-11-02';
      if (why==='other destination') evidence.integrationId=id(55);
      const head={...positive, checkedAt, evidence, classification:['divergent','unknown'].includes(why)?why:'present'};
      sources.mockImplementation(async () => {
        latest.mockResolvedValue({rows:why==='missing history'?[]:why==='tied'?[head,{...head,classification:'divergent'}]:[head]});
        return cut();
      });
      await expect(read()).rejects.toThrow('SUPPLIER_DESTINATION_RECONCILIATION_REQUIRED');
      expect(sources).toHaveBeenCalledOnce(); expect(latest).toHaveBeenCalledOnce();
    });
  it('does not make the signed expense-reduction source earn invoice-revenue recognition', () => {
    const m=mandate(), r={mandate:m,mandateRef,evidence:[],opportunities:[],asOf:at('120000'),reconciledAt:at('120000'),
      allIncrementalCostsBookedOnce:true, intendedActions:[intended],interventionChanges:[],authorizations:[],executionOutcomes:[],
      counterfactuals:[],priceLeakage:{validations:[],close:null,completeHistory:true}} as unknown as FieldTestReconciliationInput;
    expect(evaluatePriceLeakage(r,[line()])).toMatchObject({causalEligible:false,recognizedLines:[],proof:{financeRecognized:false,
      reasons:expect.arrayContaining(['SUPPLIER_CREDIT_FINANCE_RECOGNITION_NOT_QUALIFIED'])}});
  });
  it.each([
    ['unsettled effect',null], ['HTTP ack only',{...receipt,classification:'unknown'}],
    ['unrelated effect',{...receipt,externalId:id(19)}], ['wrong amount',{...receipt,postedCreditMinor:'3199'}],
    ['different contract',{...receipt,contractId:'different'}], ['different tenant',{...receipt,tenantId:id(20)}],
    ['one microsecond beyond registered deadline',{...receipt,originalDeadlineAt:at('123460')}],
    ['unrelated period',{...receipt,servicePeriodEndExclusive:'2025-04-02'}],
  ])('refuses %s without consulting finance',async (_why, observed) => {
    settlements.mockResolvedValue([{effectId,verifiedReceipt:observed}]); await expect(read()).rejects.toThrow(/SUPPLIER_/);
    expect(sources).not.toHaveBeenCalled();
  });
  it('compares exact cents beyond IEEE integer precision, rejects sub-cent lines and different reporting facts', () => {
    const value=line(), physical={...receipt,postedCreditMinor:'9007199254740993'};
    value.amount={lower:'90071992547409.93',upper:'90071992547409.9300'};
    expect(bindSupplierCreditPosting(mandate(),value,physical,input).receipt.postedCreditMinor).toBe(physical.postedCreditMinor);
    value.amount.lower='90071992547409.92'; expect(()=>bindSupplierCreditPosting(mandate(),value,physical,input)).toThrow(/MISMATCH/);
    value.amount={lower:'32.001',upper:'32.001'}; expect(()=>bindSupplierCreditPosting(mandate(),value,receipt,input)).toThrow(/MISMATCH/);
    value.amount=line().amount; value.currency='GBP'; expect(()=>bindSupplierCreditPosting(mandate(),value,receipt,input)).toThrow(/MISMATCH/);
    value.currency='USD'; value.reportingEntityId='another entity'; expect(()=>bindSupplierCreditPosting(mandate(),value,receipt,input)).toThrow(/MISMATCH/);
  });
  it('does not read Work or finance after denial, or release a delayed verified result after revocation', async () => {
    visible.mockResolvedValueOnce(false);
    await expect(read()).rejects.toThrow('ECONOMIC_CONTEXT_UNAVAILABLE');
    expect(fetchRecord).not.toHaveBeenCalled(); expect(sources).not.toHaveBeenCalled();
    visible.mockResolvedValueOnce(true).mockResolvedValueOnce(false);
    await expect(read()).rejects.toThrow('ECONOMIC_CONTEXT_UNAVAILABLE');
    expect(sources).toHaveBeenCalledOnce();
  });
  it('rejects a protected journal line signed before its own close and a proof outside the current cut', async () => {
    const c=cut(); c.evidence[1]!.knowledgeAt=at('102000');
    sources.mockResolvedValue(c); await expect(read()).rejects.toThrow('SUPPLIER_FINANCE_PUBLICATION_PREDATES_EVIDENCE');
    c.evidence[1]!.knowledgeAt=at('130000'); await expect(read()).rejects.toThrow('SUPPLIER_INDEPENDENT_FINANCE_UNVERIFIED');
  });
  it.each(['detached amount','different issuer','unsigned','not independent','other destination','competing claimant'])('refuses a %s finance line', async (why) => {
    const c=cut();
    if(why==='detached amount')c.readbacks.get(source.id)!.reference.content.claim={irrelevant:32};
    if(why==='different issuer')c.readbacks.get(source.id)!.receipt.principalId=principalId;
    if(why==='unsigned')c.evidence[1]!.signatureVerified=false;
    if(why==='not independent')c.evidence[1]!.independent=false;
    if(why==='other destination')c.readbacks.get(journal.id)!.reference.content.claim={other:'journal'};
    if(why==='competing claimant')c.readbacks.get(unit.id)!.reference.content.claim=supplierUnitClaim(ref('another-mandate','S7'),workId,effectId,receiptDigest,journal,'AP-J-77:3');
    sources.mockResolvedValue(c); await expect(read()).rejects.toThrow('SUPPLIER_INDEPENDENT_FINANCE_UNVERIFIED');
  });
  it.each(['incomplete','no prospectively enrolled line','same unit claimed twice','restatement','reversal'])('holds %s instead of publishing an old positive number', async(why)=>{
    const r=records();
    if(why==='no prospectively enrolled line')r.pop();
    if(why==='same unit claimed twice')r.push({...r[0]!,ref:ref('other','S7')});
    if(why==='restatement')r.push({...r[0]!,ref:ref('notice','S7'),payload:{...r[0]!.payload,entryKind:'RESTATEMENT'}});
    if(why==='reversal')r.push({ref:ref('reversal','S7'),payload:{entryKind:'ACCOUNTING_LINE',entry:{...line(),lineId:'reverse',
      canonicalObjectId:'AP-J-102:1',amount:{lower:'-32.00',upper:'-32.00'},priceLeakageBasis:{kind:'REVERSAL',destinationRef:journal,reversesLineId:'gl-line-1'}}}});
    history.mockResolvedValue({complete:why!=='incomplete',knowledgeAt:at('130000'),records:r});
    await expect(read()).rejects.toThrow(/SUPPLIER_/);expect(sources).not.toHaveBeenCalled();
  });
});

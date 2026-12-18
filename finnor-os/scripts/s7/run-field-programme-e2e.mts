/** Signed normal HTTP handlers with a new disposable DB, distinct S6
 * principals per fixture site and no external connector or live cash. */
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdir,writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { createNativeOwnerDatabase } from './native-owner-database.mjs';
import { createEconomicLedger } from './ledger-fixture.mjs';
import { browserHttpFixture } from '../v2/browser-http-fixture.mjs';
import { economicHash } from '../../packages/epistemic-runtime/src/economic-attribution';
import { studyBasis } from '../../packages/epistemic-runtime/src/realized-economics';
import { cashAttributionClaim,cashBaselineClose,programmeRoles,programmeIntent, programmeFundingClaims, treasuryEarmarkKey, closeKey,controlTraceKey,type ProgrammePlan,type ProgrammeRole } from '../../packages/epistemic-runtime/src/field-programme';
import type { EconomicRef } from '../../packages/shared-types/src/economic-attribution';
import { fieldCloseKey, fieldEnrollmentClaim, fieldUnitClaim, fieldUnitClaimKey,
  type FieldEnrollment } from '../../packages/epistemic-runtime/src/field-programme-evidence';
import type { FieldTestMandate } from '../../packages/shared-types/src/field-test-attribution';
const iso=(n:number)=>new Date(n).toISOString(),day=86400000;
const [revision,tree]=execFileSync('git',['rev-parse','HEAD','HEAD^{tree}'],{encoding:'utf8'}).trim().split('\n');
const clean=execFileSync('git',['status','--porcelain'],{encoding:'utf8'}).length===0;
const now=Date.now(), start=Math.floor(now/day)*day+day, end=new Date(start);end.setUTCFullYear(end.getUTCFullYear()+1);
const output=process.argv[2];if(!output)throw Error('Provide a private local evidence directory');
const db=await createNativeOwnerDatabase(),sites:Array<Record<string,unknown>>=[];
try {
  for(const siteId of ['generated-a','generated-b']){
    const tenant=randomUUID(),actor=randomUUID(),other=randomUUID(),finance=randomUUID(),causal=randomUUID(),treasury=randomUUID(),control=randomUUID(),allocation=randomUUID(),destination=randomUUID();
    await db.admin.query('INSERT INTO finnor_os.tenants(id,name) VALUES($1,$2)',[tenant,siteId]);
    await db.admin.query("INSERT INTO finnor_os.users(id,tenant_id,email,role,status) VALUES($1,$3,$4,'owner','active'),($2,$3,$5,'owner','active')",
      [actor,other,tenant,actor+'@example.invalid',other+'@example.invalid']);
    await db.admin.query("INSERT INTO finnor_os.tenant_vertical_assignments(tenant_id,vertical_key,version,source_system,created_by) VALUES($1,'private_equity',1,'fixture:s7-field-programme',$2)",[tenant,actor]);
    const ledger=await createEconomicLedger(tenant,actor,causal,{financialPrincipal:finance,treasuryPrincipal:treasury,controlPrincipal:control,fieldPrincipals:{allocation,destination},rightsRef:'generated-site-rights:'+siteId});
    const http=await browserHttpFixture(db.admin,tenant,actor,other);
    const request=(op:string,body:unknown,who:'actor'|'other'|'anonymous'='actor')=>http.request('economic-outcomes/'+op,body,who);
    const ok=async(op:string,body:unknown)=>{const r=await request(op,body);assert.equal(r.status,200,op+': '+JSON.stringify(r.body));return r.body;};
    const primaryReceipts: unknown[] = [];
    const publish=async(owner:ProgrammeRole|'CONTROL_SOURCE'|'ALLOCATION_SOURCE'|'DESTINATION_SOURCE',id:string,claim:unknown)=>{
      const content={claim,sourceOrigin:'GENERATED_CHALLENGE',independent:owner!=='BUSINESS_OWNER'};
      const ref={owner,id,version:'generated-field-programme-v1',contentDigest:economicHash(content)};
      const accepted=await ledger.publish({...ref,content});
      const refreshed=await ledger.readReference(id);
      assert.equal(refreshed.status,200);
      assert.deepEqual(refreshed.body.receipt,accepted.body.receipt);
      primaryReceipts.push(refreshed.body);
      return ref;
    };
    try{
      const roleRefs={} as Record<ProgrammeRole,EconomicRef>;
      for(const role of programmeRoles)roleRefs[role]=await publish(role,siteId+':identity:'+role,{role,siteId});
      const issuer={BUSINESS_OWNER:actor,FINANCIAL_SOURCE:finance,INDEPENDENT_VALUER:causal,TREASURY_SOURCE:treasury};
      const m:FieldTestMandate={schema:'finnor.field-test-mandate.v1',version:'s7-field-test-net-profit-v1',semanticOwner:'S7',
        key:'shadow-mandate:'+siteId,episodeId:siteId,reportingEntityId:siteId,reportingEntityRef:roleRefs.BUSINESS_OWNER,
        accountingBasis:'Generated USD site; no real books or cash',currency:'USD',annualRevenueBaseline:'100000000000',targetAdditionalNetProfit:'1000000000000',
        registeredAt:iso(now),periodStartAt:iso(start),periodEndAt:end.toISOString(),horizonMonths:12,
        rightsGrantRef:roleRefs.BUSINESS_OWNER,comparatorProtocolRef:roleRefs.INDEPENDENT_VALUER,eligiblePopulationRef:roleRefs.BUSINESS_OWNER,
        counterfactualMethod:'DESIGN_BASED_CLUSTER_CONTROL',independentFinanceReviewerRef:roleRefs.FINANCIAL_SOURCE,
        independentCausalReviewerRef:roleRefs.INDEPENDENT_VALUER,excludedGainCategories:['MARKET_GAIN','UNRELATED_ACQUISITION_GAIN'],correctionOf:null,
        priceLeakagePilot:{contractFamilyRef:roleRefs.BUSINESS_OWNER,eligibilityRuleRef:roleRefs.BUSINESS_OWNER,
          decisionRuleRef:roleRefs.BUSINESS_OWNER,ledgerDestinationRef:roleRefs.FINANCIAL_SOURCE,
          sourceIssuers:[...programmeRoles.map(owner=>({owner,principalId:issuer[owner]})),{owner:'CONTROL_SOURCE',principalId:control},{owner:'ALLOCATION_SOURCE',principalId:allocation},
            {owner:'DESTINATION_SOURCE',principalId:destination}],
          reversalWindowDays:1,shadowUntil:iso(start),
          eligibleLines:['FINNOR','CONTROL'].map((arm,i)=>({interventionId:siteId+':'+i,invoiceLineId:siteId+':invoice:'+i,
            clusterId:siteId+':cluster:'+i,arm:arm as 'FINNOR'|'CONTROL',deadline:iso(start+day)}))}};
      const {ref:mandateRef}=await ok('register-field-test',{mandate:m,rightsRef:ledger.rights});
      const h=(s:string)=>economicHash({siteId,purpose:s,source:'GENERATED_CHALLENGE'});
      const plan:ProgrammePlan={schema:'finnor.field-programme-protocol.v1',currency:'USD',siteId,
        ownerWaterfallDigest:h('waterfall'),matchedEnvelopeDigest:h('matched-equipment-and-limits'),accountingPolicyDigest:h('operating-basis'),
        inferencePolicyDigest:h('predeclared-cluster-95-lower-upper-and-ITT'),permissionAndRiskScopeDigest:h('bounded-authorization'),
        headroom:{schema:'finnor.field-headroom-upper.v1',completeEligibleUniverseDigest:h('generated-universe'),
          ownershipAndFeasibleSetDigest:h('generated-owner-cap'),priceDenominator:'1',resources:[{id:'shared-funded-slot',capacity:'4',dualPriceNumerator:'10000000000000'}],
          opportunities:['9000000000000','10000000000000'].map((v,i)=>({id:'bounded-opportunity:'+i,maxEligibleUnits:'10',netProfitUpperPerUnitMinor:v,
            minimumUse:[{resourceId:'shared-funded-slot',amount:'1'}]}))},
        liquidityFloorMinor:'10000',peakFundedLimitMinor:'50000',grossDeploymentLimitMinor:'80000',stressLossLimitMinor:'40000',outstandingLimitMinor:'12000',
        tailEndExclusiveAt:iso(end.getTime()+day),challengers:[{id:'equipped-operator',role:'EQUIPPED_INCUMBENT',stackAndTermsDigest:h('operator')},
          {id:'full-stack',role:'FULL_STACK_CHALLENGER',stackAndTermsDigest:h('challenger')}]};
      const cases: FieldEnrollment['cases'] = [];
      for (const [i, row] of m.priceLeakagePilot!.eligibleLines.entries()) {
        const work = await db.db.receiveWork({tenantId:tenant, userId:actor, channel:'console',
          instruction:'Register a disposable field programme fixture observation for ' + row.interventionId});
        const item = {interventionId:row.interventionId, workId:work.workId, canonicalUnitId:row.invoiceLineId,
          opportunityId:'bounded-opportunity:'+i, opportunityDigest:h('eligible-opportunity:'+i),
          permittedScopeDigest:h('permission:'+i), intendedActionDigest:h('intended:'+i),
          resourceIds:['shared-funded-slot'], unitClaimRef:roleRefs.FINANCIAL_SOURCE};
        const id = fieldUnitClaimKey(siteId, row.invoiceLineId);
        const claim = fieldUnitClaim(tenant, mandateRef, siteId, item);
        item.unitClaimRef = await publish('FINANCIAL_SOURCE', id, claim);
        await assert.rejects(publish('FINANCIAL_SOURCE', id, {...claim, mandateRef:roleRefs.BUSINESS_OWNER}), /409/);
        cases.push(item);
        await ok('append-field-test-entry',{mandateRecordId:mandateRef.id,entryKind:'INTENDED_ACTION',
          validAt:iso(now),idempotencyKey:'intended:'+row.interventionId,entry:{
            interventionId:row.interventionId,unitId:row.invoiceLineId,reportingEntityId:siteId,
            intendedActionSummary:'Retain the fixture incumbent action',intendedActionDigest:item.intendedActionDigest,
            incumbentPolicyRef:roleRefs.INDEPENDENT_VALUER,comparatorRuleRef:roleRefs.INDEPENDENT_VALUER,
            registeredAt:iso(now),witnessedByRef:roleRefs.INDEPENDENT_VALUER,expectedBaselineNetProfit:{lower:'0',upper:'0'},
          }});
      }
      const cashFrom = iso(start-day);
      const incumbent = {challengerId:'equipped-operator',stackAndTermsDigest:plan.challengers[0]!.stackAndTermsDigest,
        intendedPolicyDigest:roleRefs.INDEPENDENT_VALUER.contentDigest};
      plan.field = {cashFrom, fundedAccountsDigest:h('bank-perimeter'), openingGrossDeployedMinor:'100',
        incumbent, cases, allocationApprovalRef:roleRefs.BUSINESS_OWNER};
      plan.field.allocationApprovalRef = await publish('ALLOCATION_SOURCE',siteId+':allocatable',
        fieldEnrollmentClaim(tenant,mandateRef,plan));
      const treasuryKey = treasuryEarmarkKey(siteId, 'account', 'cut-17');
      plan.funding = {treasuryApprovalRef:roleRefs.TREASURY_SOURCE, reservationRef:roleRefs.TREASURY_SOURCE,
        fundedExposureMinor:plan.peakFundedLimitMinor,validFromAt:m.periodStartAt,validUntilAt:plan.tailEndExclusiveAt,
        source:{accountId:'account',revision:'cut-17',asOf:m.registeredAt,unrestrictedMinor:'62000',heldMinor:'1500',dueNowMinor:'500'}};
      plan.funding.treasuryApprovalRef = await publish('TREASURY_SOURCE',siteId+':approval',
        programmeFundingClaims(tenant,m,mandateRef,plan).approval);
      plan.funding.reservationRef = await publish('TREASURY_SOURCE',treasuryKey,
        programmeFundingClaims(tenant,m,mandateRef,plan).reservation);
      const basisDigest=studyBasis(tenant,mandateRef,plan);
      plan.study={
        rosterRef:await publish('CONTROL_SOURCE',siteId+':assignment',{
          schema:'finnor.matched-economic-roster.v1',basisDigest,assignedAt:m.registeredAt,
          externalPopulationDigest:h('synthetic-population'),interferenceBoundaryDigest:h('synthetic-boundary'),
          noCrossClusterSpillovers:true,v5StackDigest:h('synthetic-control'),
          matches:[{candidateId:siteId+':0',noProductId:siteId+':1',v5UnitId:siteId+':v5',v5ClusterId:siteId+':v5'}],
        }),
        ceilingRef:await publish('INDEPENDENT_VALUER',siteId+':ceiling',{
          schema:'finnor.economic-ceiling.v1',basisDigest,coverage:'UNKNOWN',allLegalCombinationsCovered:false,
          interactionScopeDigest:h('unobserved-combinations'),droppedConstraints:[],
          resources:[{id:'shared-funded-slot',capacity:'4'}],inventory:[],
        }),
      };
      const intent=programmeIntent(tenant,mandateRef,plan),endorsements={} as Record<ProgrammeRole,EconomicRef>;
      for(const role of programmeRoles)endorsements[role]=await publish(role,siteId+':protocol:'+role,{...intent,role});
      const reg={mandateRecordId:mandateRef.id,plan,endorsements};
      const wrong=await request('register-field-programme',{...reg,endorsements:{...endorsements,FINANCIAL_SOURCE:roleRefs.FINANCIAL_SOURCE}});
      assert.equal(wrong.status,400);assert.equal(wrong.body.code,'FIELD_PROGRAMME_PREINTERVENTION_ENDORSEMENT_UNVERIFIED');
      const overdrawn = structuredClone(reg);
      overdrawn.plan.funding!.source.dueNowMinor='501';
      const blocked = await request('register-field-programme',overdrawn);
      assert.equal(blocked.status,400);
      assert.equal(blocked.body.code,'FIELD_PROGRAMME_TREASURY_FUNDING_SCOPE_INVALID');
      const first=await ok('register-field-programme',reg), retry=await ok('register-field-programme',reg);
      assert.equal(retry.semanticReplay,true);assert.deepEqual(first.ref,retry.ref);assert.equal(first.payload.scope,'NON_FIELD_SHADOW');
      const rewrite=await request('register-field-programme',{...reg,plan:{...plan,liquidityFloorMinor:'1'}});
      assert.equal(rewrite.status,409);assert.equal(rewrite.body.code,'ECONOMIC_IDEMPOTENCY_CONFLICT');
      const noAuth=await request('read-field-programme',{registrationId:first.ref.id},'anonymous');
      const foreign=await request('read-field-programme',{registrationId:first.ref.id},'other');
      assert.equal(noAuth.status,401);assert.equal(foreign.status,404);
      const gate=await ok('read-field-programme',{registrationId:first.ref.id});assert.equal(gate.eligibleCases,2);
      assert.equal(gate.realizedEconomics.status,'UNSCORED');
      assert.equal(gate.realizedEconomics.ceiling,null);
      assert.equal(gate.realizedEconomics.measurement,null);
      assert.equal(gate.treasury,null);
      assert.equal(gate.headroom.upperMinor,'40000000000000');assert.equal(gate.headroom.uncoupledUpperMinor,'190000000000000');
      assert.equal(gate.headroom.sourceClass,'GENERATED_OR_NONFIELD');assert.ok(gate.reasons.includes('REGISTERED_OPPORTUNITIES_CANNOT_REACH_1T_UNDER_SIGNED_BOUNDS'));
      assert.equal(gate.registeredChallengers,2);assert.equal(gate.status,'OPEN');
      assert.equal(gate.lifecycleCash,null);assert.equal(gate.attributableProfitLowerMinor,null);assert.equal(gate.strongestControlUpperMinor,null);
      assert.ok(gate.reasons.includes('NO_LIVE_SITE_WITH_PROTECTED_FIELD_AUTHORIZATION'));
      const asOf=iso(Date.now());
      const assessment=await ok('reconcile-field-test',{mandateRecordId:mandateRef.id,asOf,elapsedMonths:0,
        intendedActions:[],interventionChanges:[],authorizations:[],executionOutcomes:[],accountingLines:[],counterfactuals:[],opportunities:[],
        restatementNotices:[],allIncrementalCostsBookedOnce:false,idempotencyKey:'preflight:'+siteId});
      assert.ok(assessment.payload.reconciliation.fieldGate.blockingReasons.includes('ATTRIBUTABLE_LOWER_BOUND_BELOW_REGISTERED_TARGET'));
      const assessmentGate=await ok('read-field-programme',{registrationId:first.ref.id,assessmentId:assessment.ref.id});
      assert.equal(assessmentGate.status,'OPEN');assert.equal(assessmentGate.attributableProfitLowerMinor,null);
      const hostileSlots=await request('read-field-programme',{registrationId:first.ref.id,assessmentId:assessment.ref.id,
        sources:{bank:roleRefs.TREASURY_SOURCE,finance:roleRefs.FINANCIAL_SOURCE,comparison:roleRefs.INDEPENDENT_VALUER}});
      assert.equal(hostileSlots.status,409);assert.equal(hostileSlots.body.code,'FIELD_PROGRAMME_CLOSE_SLOT_CONFLICT');
      // Real signed terminal documents, but EMPTY field evidence. Simulate a
      // future instant in the DOCUMENTS ONLY, never change server or DB clocks.
      const binding={registrationRef:first.ref,assessmentRef:assessment.ref,matchedEnvelopeDigest:plan.matchedEnvelopeDigest,
        from:m.periodStartAt,untilExclusive:plan.tailEndExclusiveAt};
      const cashBinding={...binding,from:cashFrom};
      const e={fundedMinor:'0',stressedLossMinor:'0',outstandingMinor:'0'},funds={unrestrictedMinor:'10000',restrictedMinor:'0'};
      const cashStart=Date.parse(cashFrom);
      const events=Array.from({length:(Date.parse(plan.tailEndExclusiveAt)-cashStart)/day},(_,i)=>({id:'close:'+i,at:iso(cashStart+(i+1)*day-1),kind:'DAILY_CLOSE',
        amountMinor:'0',withoutPolicyNetMinor:'0',capitalDeployedMinor:'0',...e}));
      events.unshift({id:'predecessor-payment',at:iso(cashStart+1),kind:'OPERATING',amountMinor:'-3',withoutPolicyNetMinor:'0',capitalDeployedMinor:'3',...e});
      events.splice(2,0,{id:'generated-collection',at:iso(start+1),kind:'OPERATING',amountMinor:'1',withoutPolicyNetMinor:'0',capitalDeployedMinor:'0',...e});
      // The second site's signed, reconciled bank series has no movement for
      // this risk snapshot. Its negative BAU amount must not improve cash.
      if(siteId==='generated-b')events.splice(3,0,{id:'risk-not-cash',at:iso(start+2),kind:'RISK_ONLY',
        amountMinor:'0',withoutPolicyNetMinor:'-99999',capitalDeployedMinor:'0',...e});
      let unrestricted=BigInt(funds.unrestrictedMinor);
      const bank=await publish('TREASURY_SOURCE',closeKey(first.ref,assessment.ref,'bank'),{schema:'finnor.field-programme-bank-close.v1',...cashBinding,entityId:siteId,currency:'USD',
        opening:funds,checkpoints:events.map(v=>{
          unrestricted+=BigInt(v.amountMinor);
          return {eventId:v.id,at:v.at,...funds,unrestrictedMinor:String(unrestricted),
            movement:{bankEntryId:v.amountMinor==='0'?null:'bank:'+v.id,kind:v.kind,actualMinor:v.amountMinor}};
        }),fullPopulationDigest:h('entire-event-stream'),fundedAccountsDigest:plan.field.fundedAccountsDigest,allMaterialEventsAndDailyCloses:true});
      const fin=await publish('FINANCIAL_SOURCE',closeKey(first.ref,assessment.ref,'finance'),{schema:'finnor.field-programme-finance-close.v1',...cashBinding,entityId:siteId,currency:'USD',
        bankRef:bank,fullPopulationDigest:h('entire-event-stream'),opening:{...funds,...e},events,bookAndCashReconciled:true,
        costsLossesTaxAndReversalsClosed:true,noOtherClaimOnTheseUnits:true,lossesAndNonadoptionIncluded:true,
        fieldCosts:{coverageDigest:h('all-predecessor-and-offered-costs'),entries:[
          {canonicalId:'predecessor-charge',caseId:null,phase:'PREDECESSOR',incurredAt:iso(cashStart+1),chargeMinor:'3',
            recognizedLineId:null,payableAtTailMinor:'0',payments:[{eventId:'predecessor-payment',amountMinor:'3'}]},
          {canonicalId:'offered-charge',caseId:cases[0]!.interventionId,phase:'OFFERED',incurredAt:iso(start+2),chargeMinor:'2',
            recognizedLineId:null,payableAtTailMinor:'2',payments:[]},
        ]}});
      const destinationClose = await publish('DESTINATION_SOURCE',fieldCloseKey(first.ref,assessment.ref,'destination'),{
        schema:'finnor.field-programme-destination-close.v1',registrationRef:first.ref,assessmentRef:assessment.ref,
        untilExclusive:plan.tailEndExclusiveAt,cases:cases.map(row=>({interventionId:row.interventionId,workId:row.workId,
          outcomeDigest:h('generated-unobserved'),disposition:'REFUSED',recordedAt:iso(start+2),performed:null})),
      });
      const allocationClose = await publish('ALLOCATION_SOURCE',fieldCloseKey(first.ref,assessment.ref,'allocation'),{
        schema:'finnor.field-programme-allocation-close.v1',registrationRef:first.ref,assessmentRef:assessment.ref,
        untilExclusive:plan.tailEndExclusiveAt,financeRef:fin,destinationRef:destinationClose,
        fundedAccountsDigest:plan.field.fundedAccountsDigest,permissionAndRiskScopeDigest:plan.permissionAndRiskScopeDigest,
        serviceFloorPreserved:true,unauthorizedMovement:false,materialExceptionsClosed:true,reservations:[],
      });
      const fieldSources = {bank, finance:fin, field:{destination:destinationClose,allocation:allocationClose}};
      const fieldOnly = await ok('read-field-programme',{
        registrationId:first.ref.id, assessmentId:assessment.ref.id, sources:fieldSources,
      });
      assert.ok(fieldOnly.reasons.includes('POSITIVE_MATCHED_EQUIPPED_STACK_COMPARISON_MISSING'));
      assert.ok(fieldOnly.reasons.includes('FIELD_ORIGINAL_WORK_OUTCOME_UNBOUND'));
      assert.ok(fieldOnly.reasons.includes('INCREMENTAL_LIFECYCLE_CASH_NOT_POSITIVE'));
      assert.equal(fieldOnly.status,'OPEN');
      assert.equal(fieldOnly.fieldMeasurement,null);
      const traces=await Promise.all(plan.challengers.map(async c=>{
        const trace={schema:'finnor.field-programme-control-trace.v1',...binding,id:c.id,stackAndTermsDigest:c.stackAndTermsDigest,
          eligiblePopulationRef:m.eligiblePopulationRef,currency:'USD',entityId:siteId,
          cases:m.priceLeakagePilot!.eligibleLines.map((l,i)=>({interventionId:l.interventionId,unitId:l.invoiceLineId,
            receiptDigest:h('generated-result:'+l.invoiceLineId+':'+c.id),disposition:i?'REFUSED':'VERIFIED',
            realizedRecognizedNetBeforeSharedCostsMinor:i?'0':'10',withoutInterventionNetMinor:i?'0':'5'})),
          sharedCosts:[{canonicalId:siteId+':shared-cost:'+c.id,costMinor:'3'}]};
        const traceRef=await publish('CONTROL_SOURCE',controlTraceKey(first.ref,assessment.ref,c.id),trace);
        return {id:c.id,stackAndTermsDigest:c.stackAndTermsDigest,matchedEnvelopeDigest:plan.matchedEnvelopeDigest,
          realizedNetProfit:{lowerMinor:'1',upperMinor:'2'},traceDigest:economicHash(trace),traceRef,allCostsAndFailedCasesIncluded:true};
      }));
      const comparator=await publish('INDEPENDENT_VALUER',closeKey(first.ref,assessment.ref,'comparison'),{schema:'finnor.field-programme-comparison-close.v1',...binding,financeRef:fin,
        inferencePolicyDigest:plan.inferencePolicyDigest,eligiblePopulationRef:m.eligiblePopulationRef,independentlyAcceptedFullPopulation:true,residualConfoundingUnresolved:false,
        controls:traces});
      assert.ok(fieldOnly.reasons.includes('FIELD_INDEPENDENT_CASH_BASELINE_REQUIRED'));
      const cashControl = cashBaselineClose.parse({
        schema:'finnor.field-programme-cash-baseline.v1',...cashBinding,entityId:siteId,currency:'USD',
        eligiblePopulationRef:m.eligiblePopulationRef,inferencePolicyDigest:plan.inferencePolicyDigest,
        controlCashRecordsDigest:h('control-cash'),completeMaterialCashCoverage:true,
        events:events.filter(v=>v.kind==='OPERATING').map(v=>({eventId:v.id,at:v.at,kind:v.kind,
          amountMinor:siteId==='generated-b' && v.id==='generated-collection' ? '1' : v.withoutPolicyNetMinor})),
      });
      const cashBaseline=await publish('CONTROL_SOURCE',closeKey(first.ref,assessment.ref,'cashBaseline'),cashControl);
      const cashAttribution=await publish('INDEPENDENT_VALUER',closeKey(first.ref,assessment.ref,'cashAttribution'),
        cashAttributionClaim(cashControl,{financeRef:fin,baselineRef:cashBaseline}));
      const closeSources={...fieldSources,comparison:comparator,cashBaseline,cashAttribution};
      const swapped=await request('read-field-programme',{registrationId:first.ref.id,assessmentId:assessment.ref.id,
        sources:{...closeSources,cashBaseline:cashAttribution,cashAttribution:cashBaseline}});
      assert.equal(swapped.status,409);
      assert.equal(swapped.body.code,'FIELD_PROGRAMME_CLOSE_SLOT_CONFLICT');
      const fake=await ok('read-field-programme',{registrationId:first.ref.id,assessmentId:assessment.ref.id,sources:closeSources});
      for(const code of ['GENERATED_OR_UNPROTECTED_CLOSE_IS_NOT_FIELD_EVIDENCE','CLOSE_PREDATES_FINAL_OBSERVATION','PRIMARY_CONTROL_TRACE_OUTSIDE_SIGNED_CUT','S7_FULL_YEAR_ATTRIBUTABLE_NET_PROFIT_NOT_QUALIFIED']) assert.ok(fake.reasons.includes(code));
      for (const code of ['GENERATED_OUTCOME_OR_RESERVATION_IS_NOT_FIELD_EVIDENCE','FIELD_ORIGINAL_WORK_OUTCOME_UNBOUND',
        'INCREMENTAL_LIFECYCLE_CASH_NOT_POSITIVE','MINIMUM_LIQUIDITY_BREACHED']) assert.ok(fake.reasons.includes(code),code);
      assert.equal(fake.reasons.includes('CASH_RISK_EVENT_HAS_MOVEMENT'),siteId==='generated-b');
      assert.equal(fake.reasons.includes('FIELD_CASH_BASELINE_DOES_NOT_MATCH_FINANCE'),siteId==='generated-b');
      assert.ok(fake.reasons.includes('FIELD_CASH_COUNTERFACTUAL_NOT_PROTECTED_FIELD_EVIDENCE'));
      assert.ok(fake.reasons.includes('FIELD_CASH_COUNTERFACTUAL_BEFORE_FINAL_CUT'));
      assert.equal(fake.status,'OPEN');assert.equal(fake.lifecycleCash,null);assert.equal(fake.strongestControlUpperMinor,null);
      assert.equal(fake.fieldMeasurement,null);
      assert.equal(fake.executionAuthorityGranted,false);assert.equal(fake.aggregateCreditGranted,false);
      assert.equal(fake.releaseAuthorityGranted,false);
      const restatedAt=iso(Date.now());
      await ok('append-field-test-entry',{mandateRecordId:mandateRef.id,entryKind:'RESTATEMENT',validAt:restatedAt,idempotencyKey:'correct:'+siteId,
        entry:{noticeId:'late-cost:'+siteId,kind:'LATE_COST',affectedInterventionIds:[m.priceLeakagePilot!.eligibleLines[0]!.interventionId],
          affectedLineIds:[],effectiveAt:restatedAt,recordedAt:restatedAt,reason:'Generated late cost; must reopen old cut',
          sourceRef:roleRefs.FINANCIAL_SOURCE,resolvedByReconciliationRef:null}});
      const stale=await ok('read-field-programme',{registrationId:first.ref.id,assessmentId:assessment.ref.id,sources:closeSources});
      assert.ok(stale.reasons.includes('S7_ASSESSMENT_OR_HISTORY_NEEDS_RECONCILIATION'));
      const refreshed=await ok('reconcile-field-test',{mandateRecordId:mandateRef.id,asOf:iso(Date.now()),elapsedMonths:0,
        intendedActions:[],interventionChanges:[],authorizations:[],executionOutcomes:[],accountingLines:[],counterfactuals:[],opportunities:[],
        restatementNotices:[],allIncrementalCostsBookedOnce:false,priorReconciliationId:assessment.ref.id,idempotencyKey:'refreshed:'+siteId});
      assert.notEqual(refreshed.ref.id,assessment.ref.id);
      const oldEvidence=await request('read-field-programme',{registrationId:first.ref.id,assessmentId:refreshed.ref.id,sources:closeSources});
      assert.equal(oldEvidence.status,409);assert.equal(oldEvidence.body.code,'FIELD_PROGRAMME_CLOSE_SLOT_CONFLICT');
      const refreshedGate=await ok('read-field-programme',{registrationId:first.ref.id,assessmentId:refreshed.ref.id});
      assert.equal(refreshedGate.status,'OPEN');assert.ok(refreshedGate.reasons.includes('SIGNED_TREASURY_AND_FINANCE_CLOSE_MISSING'));
      await db.admin.query("UPDATE finnor_os.users SET role='participant' WHERE tenant_id=$1 AND id=$2",[tenant,actor]);
      const demoted=await request('read-field-programme',{registrationId:first.ref.id});
      assert.equal(demoted.status,404);
      sites.push({siteId,tenantId:tenant,siteRights:ledger.rights,signerPublicKey:ledger.publicKey,
        participants:{...issuer,CONTROL_SOURCE:control,ALLOCATION_SOURCE:allocation,DESTINATION_SOURCE:destination},
        primaryReceipts,closeSources,registrationRef:first.ref,assessmentRef:assessment.ref,duplicateUnitClaimRefused:true,
        postCorrectionStaleHeld:true,oldClosesOnRevisedAssessment:oldEvidence.status,demotedOwnerRead:demoted.status,scope:'GENERATED_CHALLENGE',signedOwnerGate:gate,generatedCompleteClose:fake, fieldOnlyBeforeComparison:fieldOnly,
        foreignRead:foreign.status,anonymousRead:noAuth.status,endorsementSubstitution:wrong.status,changedFrozenPlan:rewrite.status,
        substitutedCloseSlot:hostileSlots.status,replaySameIdentity:retry.semanticReplay,signoffRoleCount:programmeRoles.length,distinctOwnerPrincipals:programmeRoles.length+3,primaryComparatorTraces:traces.length,
        generatedBankCheckpoints:events.length,observed:http.observed});
    }finally{await http.close();await ledger.stop();}
  }
  await mkdir(output,{recursive:true});
  const postgres=(await db.admin.query('SHOW server_version')).rows[0].server_version;
  const report={schema:'finnor.v5.field-programme-replay.v1',qualification:'DISPOSABLE_SIGNED_OWNER_ROUTES_ONLY',
    source:{revision,tree,clean,node:process.version,postgres},startedAt:iso(now),finishedAt:iso(Date.now()),
    siteCount:sites.length,liveSites:0,observedProfit:null,observedCash:null,qualifiedControlDenominator:null,
    sites};await writeFile(join(output,'field-programme.json'),JSON.stringify(report,null,2)+'\n');
  console.log(JSON.stringify({fixtureSites:sites.length,eligible:sites.reduce((n,s)=>n+(s.signedOwnerGate as {eligibleCases:number}).eligibleCases,0),
    generatedBankCheckpoints:sites.map(s=>s.generatedBankCheckpoints),liveSites:0,recognizedProfit:null,incrementalCash:null,denominator:null}));
} finally{await db.stop();}

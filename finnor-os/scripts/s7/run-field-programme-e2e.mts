/** Signed normal HTTP handlers with a new disposable DB, six distinct S6
 * principals per fixture site and no external connector or live cash. */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdir,writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { createNativeOwnerDatabase } from './native-owner-database.mjs';
import { createEconomicLedger } from './ledger-fixture.mjs';
import { browserHttpFixture } from '../v2/browser-http-fixture.mjs';
import { economicHash } from '../../packages/epistemic-runtime/src/economic-attribution';
import { admissionRoles, programmeAdmissionClaims, programmeExposureDigest, fieldJournalKey, outsideYearChargeClaim,
  programmeRoles,programmeIntent,closeKey,controlTraceKey,cashAttributionClaim,fieldOfferDispositionClaim,
  type ProgrammePlan,type ProgrammeRole,type FinanceClose,type CashBaselineClose } from '../../packages/epistemic-runtime/src/field-programme';
import type { EconomicRef } from '../../packages/shared-types/src/economic-attribution';
import type { FieldTestExecutionOutcome,FieldTestMandate } from '../../packages/shared-types/src/field-test-attribution';
const iso=(n:number)=>new Date(n).toISOString(),day=86400000;
const now=Date.now(), start=Math.floor(now/day)*day+day, end=new Date(start);end.setUTCFullYear(end.getUTCFullYear()+1);
const output=process.argv[2];if(!output)throw Error('Provide a private local evidence directory');
const db=await createNativeOwnerDatabase(),sites:Array<Record<string,unknown>>=[];
try {
  for(const siteId of ['generated-a','generated-b']){
    const tenant=randomUUID(),actor=randomUUID(),other=randomUUID(),finance=randomUUID(),causal=randomUUID(),treasury=randomUUID(),control=randomUUID(),destination=randomUUID();
    const predecessor = randomUUID();
    await db.admin.query('INSERT INTO finnor_os.tenants(id,name) VALUES($1,$2)',[tenant,siteId]);
    await db.admin.query("INSERT INTO finnor_os.users(id,tenant_id,email,role,status) VALUES($1,$3,$4,'owner','active'),($2,$3,$5,'owner','active')",
      [actor,other,tenant,actor+'@example.invalid',other+'@example.invalid']);
    await db.admin.query("INSERT INTO finnor_os.works (id,tenant_id,initial_channel,initial_instruction,created_by) VALUES($1,$2,'text','Fixture predecessor work',$3)",
      [predecessor, tenant, actor]);
    const ledger=await createEconomicLedger(tenant,actor,causal,{financialPrincipal:finance,treasuryPrincipal:treasury,controlPrincipal:control,
      destinationPrincipal:destination,rightsRef:'generated-site-rights:'+siteId});
    const http=await browserHttpFixture(db.admin,tenant,actor,other);
    const request=(op:string,body:unknown,who:'actor'|'other'|'anonymous'='actor')=>http.request('economic-outcomes/'+op,body,who);
    const ok=async(op:string,body:unknown)=>{const r=await request(op,body);assert.equal(r.status,200,op+': '+JSON.stringify(r.body));return r.body;};
    const witnesses: unknown[] = [];
    const publish=async(owner:ProgrammeRole|'CONTROL_SOURCE'|'DESTINATION_SOURCE',id:string,claim:unknown)=>{
      const content={claim,sourceOrigin:siteId==='generated-b'?'FIELD':'GENERATED_CHALLENGE',independent:owner!=='BUSINESS_OWNER'};
      const ref={owner,id,version:'generated-field-programme-v1',contentDigest:economicHash(content)};
      await ledger.publish({...ref,content});
      const readback = await ledger.call('/references/'+encodeURIComponent(id));
      assert.equal(readback.status, 200);
      witnesses.push(readback.body);
      return ref;
    };
    try{
      const roleRefs={} as Record<ProgrammeRole,EconomicRef>;
      for(const role of programmeRoles)roleRefs[role]=await publish(role,siteId+':identity:'+role,{role,siteId});
      const issuer={BUSINESS_OWNER:actor,FINANCIAL_SOURCE:finance,INDEPENDENT_VALUER:causal,TREASURY_SOURCE:treasury,
        CONTROL_SOURCE:control,DESTINATION_SOURCE:destination};
      const m:FieldTestMandate={schema:'finnor.field-test-mandate.v1',version:'s7-field-test-net-profit-v1',semanticOwner:'S7',
        key:'shadow-mandate:'+siteId,episodeId:siteId,reportingEntityId:siteId,reportingEntityRef:roleRefs.BUSINESS_OWNER,
        accountingBasis:'Generated USD site; no real books or cash',currency:'USD',annualRevenueBaseline:'100000000000',targetAdditionalNetProfit:'1000000000000',
        registeredAt:iso(now),periodStartAt:iso(start),periodEndAt:end.toISOString(),horizonMonths:12,
        rightsGrantRef:roleRefs.BUSINESS_OWNER,comparatorProtocolRef:roleRefs.INDEPENDENT_VALUER,eligiblePopulationRef:roleRefs.BUSINESS_OWNER,
        counterfactualMethod:'DESIGN_BASED_CLUSTER_CONTROL',independentFinanceReviewerRef:roleRefs.FINANCIAL_SOURCE,
        independentCausalReviewerRef:roleRefs.INDEPENDENT_VALUER,excludedGainCategories:['MARKET_GAIN','UNRELATED_ACQUISITION_GAIN'],correctionOf:null,
        priceLeakagePilot:{contractFamilyRef:roleRefs.BUSINESS_OWNER,eligibilityRuleRef:roleRefs.BUSINESS_OWNER,
          decisionRuleRef:roleRefs.BUSINESS_OWNER,ledgerDestinationRef:roleRefs.FINANCIAL_SOURCE,
          sourceIssuers:Object.entries(issuer).map(([owner,principalId])=>({owner,principalId})),
          reversalWindowDays:1,shadowUntil:iso(start),
          eligibleLines:['FINNOR','CONTROL'].map((arm,i)=>({interventionId:siteId+':'+i,invoiceLineId:siteId+':invoice:'+i,
            clusterId:siteId+':cluster:'+i,arm:arm as 'FINNOR'|'CONTROL',deadline:iso(start+day)}))}};
      const {ref:mandateRef}=await ok('register-field-test',{mandate:m,rightsRef:ledger.rights});
      const h=(s:string)=>economicHash({siteId,purpose:s,source:'GENERATED_CHALLENGE'});
      const incumbent={id:'equipped-operator',operator:siteId+':generated-operator-team',operatingPolicyRef:roleRefs.INDEPENDENT_VALUER,
        staffingAndTools:'Generated current operator with contract, billing and review fixtures',fullyLoadedOperatingBudgetMinor:'1000'};
      const plan:ProgrammePlan={schema:'finnor.field-programme-protocol.v1',currency:'USD',siteId,
        ownerWaterfallDigest:h('waterfall'),matchedEnvelopeDigest:h('matched-equipment-and-limits'),accountingPolicyDigest:h('operating-basis'),
        inferencePolicyDigest:h('predeclared-cluster-95-lower-upper-and-ITT'),permissionAndRiskScopeDigest:h('bounded-authorization'),
        headroom:{schema:'finnor.field-headroom-upper.v1',completeEligibleUniverseDigest:h('generated-universe'),
          ownershipAndFeasibleSetDigest:h('generated-owner-cap'),priceDenominator:'1',resources:[{id:'shared-funded-slot',capacity:'4',dualPriceNumerator:'10000000000000'}],
          opportunities:['9000000000000','10000000000000'].map((v,i)=>({id:'bounded-opportunity:'+i,maxEligibleUnits:'10',netProfitUpperPerUnitMinor:v,
            minimumUse:[{resourceId:'shared-funded-slot',amount:'1'}]}))},
        liquidityFloorMinor:'10000',peakFundedLimitMinor:'50000',grossDeploymentLimitMinor:'80000',stressLossLimitMinor:'40000',outstandingLimitMinor:'12000',
        tailEndExclusiveAt:iso(end.getTime()+day),challengers:[{id:'equipped-operator',role:'EQUIPPED_INCUMBENT',stackAndTermsDigest:economicHash(incumbent)},
          {id:'full-stack',role:'FULL_STACK_CHALLENGER',stackAndTermsDigest:h('challenger')}],
        admission:{cashStartsAt:iso(start-day),predecessorWorkIds:[predecessor],incumbent,
          sources:{BUSINESS_OWNER:roleRefs.BUSINESS_OWNER,FINANCIAL_SOURCE:roleRefs.FINANCIAL_SOURCE,
            TREASURY_SOURCE:roleRefs.TREASURY_SOURCE,CONTROL_SOURCE:roleRefs.INDEPENDENT_VALUER}}};
      const scope = {tenantId:tenant,siteId,entityId:siteId,reportingEntityRef:m.reportingEntityRef,currency:'USD',
        eligiblePopulationRef:m.eligiblePopulationRef,rightsGrantRef:m.rightsGrantRef,
        cohortDigest:economicHash(m.priceLeakagePilot!.eligibleLines),periodStartAt:m.periodStartAt,periodEndAt:m.periodEndAt,
        tailEndExclusiveAt:plan.tailEndExclusiveAt,validFromAt:m.periodStartAt,validUntilAt:plan.tailEndExclusiveAt};
      const treasuryApprovalRef=await publish('TREASURY_SOURCE',siteId+':original-treasury-approval',
        {schema:'finnor.field-programme-treasury-approval.v1',...scope,liquidityFloorMinor:'10000',peakFundedLimitMinor:'50000',
          grossDeploymentLimitMinor:'80000',stressLossLimitMinor:'40000',outstandingLimitMinor:'12000'});
      const earmark={schema:'finnor.field-programme-treasury-reservation.v1',...scope,mandateRef,treasuryApprovalRef,
        fundedExposureMinor:'50000',status:'RESERVED'};
      const reservationRef=await publish('TREASURY_SOURCE',siteId+':original-treasury-reservation',earmark);
      plan.admission!.funding={treasuryApprovalRef,reservationRef,fundedExposureMinor:'50000',
        validFromAt:scope.validFromAt,validUntilAt:scope.validUntilAt};
      const signedRegistration=async (label:string, candidate:ProgrammePlan)=>{
        const claims=programmeAdmissionClaims(tenant,m,mandateRef,candidate);
        for(const role of admissionRoles)candidate.admission!.sources[role]=await publish(role,`${siteId}:${label}:admission:${role}`,claims[role]);
        const intent=programmeIntent(tenant,mandateRef,candidate),endorsements={} as Record<ProgrammeRole,EconomicRef>;
        for(const role of programmeRoles)endorsements[role]=await publish(role,`${siteId}:${label}:protocol:${role}`,{...intent,role});
        return {mandateRecordId:mandateRef.id,plan:candidate,endorsements};
      };
      const reg=await signedRegistration('funded',plan),{endorsements}=reg;
      const unrelatedPlan=structuredClone(plan);
      unrelatedPlan.admission!.funding!.reservationRef=await publish('TREASURY_SOURCE',siteId+':unrelated-reservation',
        {...earmark,entityId:siteId+':another-reporting-entity'});
      const unrelated=await request('register-field-programme',await signedRegistration('unrelated',unrelatedPlan));
      assert.equal(unrelated.status,400);
      assert.equal(unrelated.body.code,'FIELD_PROGRAMME_TREASURY_FUNDING_UNVERIFIED');
      const underfundedPlan=structuredClone(plan);
      underfundedPlan.admission!.funding!.fundedExposureMinor='49999';
      const underfunded=await request('register-field-programme',{...reg,plan:underfundedPlan});
      assert.equal(underfunded.status,400);
      assert.equal(underfunded.body.code,'FIELD_PROGRAMME_TREASURY_FUNDING_SCOPE_INVALID');
      const expiringPlan=structuredClone(plan);
      expiringPlan.admission!.funding!.validUntilAt=m.periodEndAt;
      const expiring=await request('register-field-programme',{...reg,plan:expiringPlan});
      assert.equal(expiring.status,400);
      assert.equal(expiring.body.code,'FIELD_PROGRAMME_TREASURY_FUNDING_SCOPE_INVALID');
      const wrong=await request('register-field-programme',{...reg,endorsements:{...endorsements,FINANCIAL_SOURCE:roleRefs.FINANCIAL_SOURCE}});
      assert.equal(wrong.status,400);assert.equal(wrong.body.code,'FIELD_PROGRAMME_PREINTERVENTION_ENDORSEMENT_UNVERIFIED');
      const swappedPlan=structuredClone(plan);
      swappedPlan.admission!.sources.TREASURY_SOURCE=roleRefs.TREASURY_SOURCE;
      const swappedEndorsements={} as Record<ProgrammeRole,EconomicRef>;
      for (const role of programmeRoles) swappedEndorsements[role]=await publish(role,siteId+':swapped:'+role,
        {...programmeIntent(tenant,mandateRef,swappedPlan),role});
      const swapped=await request('register-field-programme',{...reg,plan:swappedPlan,endorsements:swappedEndorsements});
      assert.equal(swapped.status,400);assert.equal(swapped.body.code,'FIELD_PROGRAMME_OPERATING_ADMISSION_UNVERIFIED');
      const first=await ok('register-field-programme',reg), retry=await ok('register-field-programme',reg);
      assert.equal(retry.semanticReplay,true);assert.deepEqual(first.ref,retry.ref);assert.equal(first.payload.scope,'NON_FIELD_SHADOW');
      const treasuryProvenance=first.event.provenanceRefs.slice(-2);
      assert.deepEqual(treasuryProvenance,[treasuryApprovalRef,reservationRef]);
      const rewrite=await request('register-field-programme',{...reg,plan:{...plan,liquidityFloorMinor:'1'}});
      assert.equal(rewrite.status,409);assert.equal(rewrite.body.code,'ECONOMIC_IDEMPOTENCY_CONFLICT');
      const noAuth=await request('read-field-programme',{registrationId:first.ref.id},'anonymous');
      const foreign=await request('read-field-programme',{registrationId:first.ref.id},'other');
      assert.equal(noAuth.status,401);assert.equal(foreign.status,404);
      const gate=await ok('read-field-programme',{registrationId:first.ref.id});assert.equal(gate.eligibleCases,2);
      assert.equal(gate.headroom.upperMinor,'40000000000000');assert.equal(gate.headroom.uncoupledUpperMinor,'190000000000000');
      assert.equal(gate.headroom.sourceClass,'GENERATED_OR_NONFIELD');assert.ok(gate.reasons.includes('REGISTERED_OPPORTUNITIES_CANNOT_REACH_1T_UNDER_SIGNED_BOUNDS'));
      assert.equal(gate.registeredChallengers,2);assert.equal(gate.status,'OPEN');
      assert.equal(gate.lifecycleCash,null);assert.equal(gate.attributableProfitLowerMinor,null);assert.equal(gate.strongestControlUpperMinor,null);
      assert.ok(gate.reasons.includes('NO_LIVE_SITE_WITH_PROTECTED_FIELD_AUTHORIZATION'));
      assert.ok(gate.reasons.includes('PROTECTED_OPERATING_ADMISSION_MISSING'));
      assert.ok(gate.reasons.includes('PROTECTED_TREASURY_FUNDING_UNVERIFIED'));
      assert.equal(gate.fieldOutcome,null);
      for (const line of m.priceLeakagePilot!.eligibleLines) {
        const outcome: FieldTestExecutionOutcome = {interventionId:line.interventionId,observedAt:iso(Date.now()),
          status:line.arm==='CONTROL'?'NONADOPTED':'REFUSED',providerKey:null,providerReadbackRef:null,
          manualAttestationRef:null,originalWorkId:null,partialEffectRatio:null,overrideOrFailureNote:'Generated control disposition'};
        if (siteId==='generated-a' || line.arm==='CONTROL') {
          outcome.manualAttestationRef=await publish('INDEPENDENT_VALUER',line.interventionId+':offered-disposition',
            fieldOfferDispositionClaim(mandateRef,m.eligiblePopulationRef,outcome));
        }
        await ok('append-field-test-entry',{mandateRecordId:mandateRef.id,entryKind:'EXECUTION_OUTCOME',validAt:outcome.observedAt,
          idempotencyKey:'case-outcome:'+line.interventionId,entry:outcome});
      }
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
        from:plan.admission!.cashStartsAt,untilExclusive:plan.tailEndExclusiveAt};
      const e={fundedMinor:'0',stressedLossMinor:'0',outstandingMinor:'0'},funds={unrestrictedMinor:'10000',restrictedMinor:'0'};
      const opened=Date.parse(binding.from);
      const events: FinanceClose['events']=Array.from({length:(Date.parse(plan.tailEndExclusiveAt)-opened)/day},(_,i)=>({id:'close:'+i,at:iso(opened+(i+1)*day-1),kind:'DAILY_CLOSE',
        amountMinor:'0',withoutPolicyNetMinor:'0',capitalDeployedMinor:'0',...e}));
      const operating = (id: string, at: number, amountMinor: string): FinanceClose['events'][number] =>
        ({id,at:iso(at),kind:'OPERATING',amountMinor,withoutPolicyNetMinor:'0',capitalDeployedMinor:'0',...e});
      const setup=operating('generated-predecessor-outlay',opened+1,'-3');
      const collection=operating('generated-collection',start+1,'1');
      const refund=operating('generated-tail-refund',end.getTime()+1,'-2');
      if(siteId==='generated-b')collection.withoutPolicyNetMinor='-100';
      events.push(setup,collection,refund);
      // The second site's signed, reconciled bank series has no movement for
      // this risk snapshot. Its negative BAU amount must not improve cash.
      if(siteId==='generated-b')events.push({id:'risk-not-cash',at:iso(start+2),kind:'RISK_ONLY',
        amountMinor:'0',withoutPolicyNetMinor:'-99999',capitalDeployedMinor:'0',...e});
      events.sort((a,b)=>a.at.localeCompare(b.at));
      const operatingAccount: NonNullable<FinanceClose['operatingAccount']>={
        cases:m.priceLeakagePilot!.eligibleLines.map(line=>({interventionId:line.interventionId,workId:null,destinationReadbackRef:null,effect:null})),
        coveredWorkIds:siteId==='generated-a'?[predecessor]:[],
        costs:[{canonicalId:'fixture-setup',workId:predecessor,accruedAt:setup.at,kind:'OPERATING',amountMinor:'3',
          cashPayments:[{eventId:setup.id,amountMinor:'3'}]},
        {canonicalId:'fixture-refund',workId:null,accruedAt:refund.at,kind:'REVERSAL',amountMinor:'2',
          cashPayments:[{eventId:refund.id,amountMinor:'2'}]}],
      };
      if (siteId==='generated-b') {
        operatingAccount.cases[0] = {interventionId:m.priceLeakagePilot!.eligibleLines[0]!.interventionId,workId:predecessor,
          destinationReadbackRef:await publish('DESTINATION_SOURCE',siteId+':wrong-readback',{schema:'generated-unrelated-readback'}),
          effect:{id:randomUUID(),semanticHash:h('unrecorded-effect'),reservationRef:{owner:'S5',id:'generated-unheld-reservation',version:'v1',contentDigest:h('unheld')}}};
      }
      const financeCloseBody: FinanceClose={schema:'finnor.field-programme-finance-close.v1',...binding,entityId:siteId,currency:'USD',
        bankRef:roleRefs.TREASURY_SOURCE,fullPopulationDigest:h('entire-event-stream'),opening:{...funds,...e},events,
        bookAndCashReconciled:true,costsLossesTaxAndReversalsClosed:true,noOtherClaimOnTheseUnits:true,lossesAndNonadoptionIncluded:true,operatingAccount};
      for (const charge of operatingAccount.costs) {
        charge.sourceRef=await publish('FINANCIAL_SOURCE',fieldJournalKey(m.priceLeakagePilot!.ledgerDestinationRef,charge.canonicalId),
          outsideYearChargeClaim(financeCloseBody,charge));
      }
      let free=BigInt(funds.unrestrictedMinor);
      const bank=await publish('TREASURY_SOURCE',closeKey(first.ref,assessment.ref,'bank'),{schema:'finnor.field-programme-bank-close.v1',...binding,
        entityId:siteId,currency:'USD',opening:funds,fullPopulationDigest:h('entire-event-stream'),allMaterialEventsAndDailyCloses:true,
        exposureDigest:siteId==='generated-a'?programmeExposureDigest(financeCloseBody):h('unrelated-risk-cut'),
        checkpoints:events.map(v=>({eventId:v.id,at:v.at,restrictedMinor:funds.restrictedMinor,unrestrictedMinor:String(free+=BigInt(v.amountMinor))}))});
      financeCloseBody.bankRef=bank;
      const fin=await publish('FINANCIAL_SOURCE',closeKey(first.ref,assessment.ref,'finance'),financeCloseBody);
      const missingCash=await ok('read-field-programme',{registrationId:first.ref.id,assessmentId:assessment.ref.id,sources:{bank,finance:fin}});
      assert.ok(missingCash.reasons.includes('SIGNED_FIELD_CASH_COUNTERFACTUAL_MISSING'));
      const cashBasis: CashBaselineClose={schema:'finnor.field-programme-cash-baseline.v1',...binding,entityId:siteId,currency:'USD',
        eligiblePopulationRef:m.eligiblePopulationRef,inferencePolicyDigest:plan.inferencePolicyDigest,
        controlCashRecordsDigest:h('independent-control-cash-observations'),completeMaterialCashCoverage:true,
        events:[setup,collection,refund].map(row=>({eventId:row.id,at:row.at,kind:'OPERATING',amountMinor:'0'}))};
      const baselineRef=await publish('CONTROL_SOURCE',closeKey(first.ref,assessment.ref,'cashBaseline'),cashBasis);
      const attributionRef=await publish('INDEPENDENT_VALUER',closeKey(first.ref,assessment.ref,'cashAttribution'),
        cashAttributionClaim(cashBasis,{financeRef:fin,baselineRef}));
      const fieldSources={bank,finance:fin,cashBaseline:baselineRef,cashAttribution:attributionRef};
      const withoutComparison=await ok('read-field-programme',{registrationId:first.ref.id,assessmentId:assessment.ref.id,sources:fieldSources});
      assert.ok(withoutComparison.reasons.includes('POSITIVE_MATCHED_EQUIPPED_STACK_COMPARISON_MISSING'));
      assert.equal(withoutComparison.fieldOutcome,null);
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
      const terminalSources={...fieldSources,comparison:comparator};
      const fake=await ok('read-field-programme',{registrationId:first.ref.id,assessmentId:assessment.ref.id,sources:terminalSources});
      for(const code of ['GENERATED_OR_UNPROTECTED_CLOSE_IS_NOT_FIELD_EVIDENCE','CLOSE_PREDATES_FINAL_OBSERVATION','PRIMARY_CONTROL_TRACE_OUTSIDE_SIGNED_CUT',
        'S7_FULL_YEAR_ATTRIBUTABLE_NET_PROFIT_NOT_QUALIFIED','FIELD_DESTINATION_OR_OUTSIDE_YEAR_SOURCE_UNVERIFIED',
        'FIELD_OFFER_DISPOSITION_WITNESS_UNVERIFIED']) assert.ok(fake.reasons.includes(code), code);
      assert.equal(fake.reasons.includes('INCREMENTAL_LIFECYCLE_CASH_NOT_POSITIVE'),siteId==='generated-a');
      assert.equal(fake.reasons.includes('FIELD_CASH_COUNTERFACTUAL_NOT_PROTECTED_FIELD_EVIDENCE'),siteId==='generated-a');
      assert.equal(fake.reasons.includes('FIELD_CASH_BASELINE_DOES_NOT_MATCH_FINANCE'),siteId==='generated-b');
      assert.equal(fake.reasons.includes('FIELD_OFFER_DISPOSITION_WITNESS_MISSING'),siteId==='generated-b');
      assert.equal(fake.reasons.includes('CASH_RISK_EVENT_HAS_MOVEMENT'),siteId==='generated-b');
      assert.equal(fake.reasons.includes('FIELD_OFFERED_WORK_COST_COVERAGE_INCOMPLETE'),siteId==='generated-b');
      assert.equal(fake.reasons.includes('FIELD_NATIVE_WORK_OR_RESERVATION_UNVERIFIED'),siteId==='generated-b');
      assert.equal(fake.reasons.includes('TREASURY_EXPOSURE_CUT_UNPROVEN'),siteId==='generated-b');
      assert.equal(fake.status,'OPEN');assert.equal(fake.lifecycleCash,null);assert.equal(fake.strongestControlUpperMinor,null);
      assert.equal(fake.fieldOutcome,null);
      assert.equal(fake.executionAuthorityGranted,false);assert.equal(fake.aggregateCreditGranted,false);
      assert.equal(fake.releaseAuthorityGranted,false);
      const restatedAt=iso(Date.now());
      await ok('append-field-test-entry',{mandateRecordId:mandateRef.id,entryKind:'RESTATEMENT',validAt:restatedAt,idempotencyKey:'correct:'+siteId,
        entry:{noticeId:'late-cost:'+siteId,kind:'LATE_COST',affectedInterventionIds:[m.priceLeakagePilot!.eligibleLines[0]!.interventionId],
          affectedLineIds:[],effectiveAt:restatedAt,recordedAt:restatedAt,reason:'Generated late cost; must reopen old cut',
          sourceRef:roleRefs.FINANCIAL_SOURCE,resolvedByReconciliationRef:null}});
      const stale=await ok('read-field-programme',{registrationId:first.ref.id,assessmentId:assessment.ref.id,sources:terminalSources});
      assert.ok(stale.reasons.includes('S7_ASSESSMENT_OR_HISTORY_NEEDS_RECONCILIATION'));
      const refreshed=await ok('reconcile-field-test',{mandateRecordId:mandateRef.id,asOf:iso(Date.now()),elapsedMonths:0,
        intendedActions:[],interventionChanges:[],authorizations:[],executionOutcomes:[],accountingLines:[],counterfactuals:[],opportunities:[],
        restatementNotices:[],allIncrementalCostsBookedOnce:false,priorReconciliationId:assessment.ref.id,idempotencyKey:'refreshed:'+siteId});
      assert.notEqual(refreshed.ref.id,assessment.ref.id);
      const oldEvidence=await request('read-field-programme',{registrationId:first.ref.id,assessmentId:refreshed.ref.id,sources:terminalSources});
      assert.equal(oldEvidence.status,409);assert.equal(oldEvidence.body.code,'FIELD_PROGRAMME_CLOSE_SLOT_CONFLICT');
      const refreshedGate=await ok('read-field-programme',{registrationId:first.ref.id,assessmentId:refreshed.ref.id});
      assert.equal(refreshedGate.status,'OPEN');assert.ok(refreshedGate.reasons.includes('SIGNED_TREASURY_AND_FINANCE_CLOSE_MISSING'));
      await db.admin.query("UPDATE finnor_os.users SET role='participant' WHERE tenant_id=$1 AND id=$2",[tenant,actor]);
      const demoted=await request('read-field-programme',{registrationId:first.ref.id});
      assert.equal(demoted.status,404);
      sites.push({siteId,postCorrectionStaleHeld:true,oldClosesOnRevisedAssessment:oldEvidence.status,demotedOwnerRead:demoted.status,scope:'GENERATED_CHALLENGE',signedOwnerGate:gate,generatedCompleteClose:fake,
        foreignRead:foreign.status,anonymousRead:noAuth.status,endorsementSubstitution:wrong.status,changedFrozenPlan:rewrite.status,
        fundingAdmission:{treasuryApprovalRef,reservationRef,treasuryProvenance,
          unrelatedReservation:unrelated.body.code,underfundedReservation:underfunded.body.code,expiringReservation:expiring.body.code},
        substitutedAdmissionProof:swapped.status,substitutedCloseSlot:hostileSlots.status,replaySameIdentity:retry.semanticReplay,
        signoffRoleCount:programmeRoles.length,distinctOwnerPrincipals:Object.keys(issuer).length,primaryComparatorTraces:traces.length,
        generatedBankCheckpoints:events.length,observed:http.observed,signedEvidence:{tenant,issuer,rights:ledger.rights,
          publicKey:ledger.publicKey,reviewerPublicKey:ledger.transportRoot,policy:ledger.policy,release:ledger.release,witnesses},
        declaredSourceOrigin:siteId==='generated-b'?'FIELD':'GENERATED_CHALLENGE'});
    }finally{await http.close();await ledger.stop();}
  }
  await mkdir(output,{recursive:true});
  const report={schema:'finnor.v5.field-programme-replay.v1',qualification:'DISPOSABLE_SIGNED_OWNER_ROUTES_ONLY',
    siteCount:sites.length,liveSites:0,observedProfit:null,observedCash:null,qualifiedControlDenominator:null,
    sites};await writeFile(join(output,'field-programme.json'),JSON.stringify(report,null,2)+'\n');
  console.log(JSON.stringify({fixtureSites:sites.length,eligible:sites.reduce((n,s)=>n+(s.signedOwnerGate as {eligibleCases:number}).eligibleCases,0),
    generatedBankCheckpoints:sites.map(s=>s.generatedBankCheckpoints),liveSites:0,recognizedProfit:null,incrementalCash:null,denominator:null}));
} finally{await db.stop();}

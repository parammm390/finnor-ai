import { describe, expect, it } from 'vitest';
import { economicHash } from '../../packages/epistemic-runtime/src/economic-attribution';
import { exactUsdMinor } from '../../packages/epistemic-runtime/src/field-programme';
import { checkFieldCosts, checkFieldOutcomes, fieldUnitClaimKey, validFieldEnrollment,
  type AssessedFieldEvidence, type FieldAllocationClose, type FieldCosts, type FieldDestinationClose,
  type FieldEnrollment } from '../../packages/epistemic-runtime/src/field-programme-evidence';
import type { FieldTestMandate } from '../../packages/shared-types/src/field-test-attribution';

const h = (n: number) => n.toString(16).padStart(64, '0');
const ts = (day: number, second = 0) => new Date(Date.UTC(2027, 0, day, 0, 0, second)).toISOString();
const ref = { owner: 'FINANCIAL_SOURCE', id: 'journal', version: 'fixture', contentDigest: h(1) };
const eligible = ['win', 'loss'].map((interventionId, i) => ({
  interventionId, invoiceLineId: 'line-' + i, clusterId: 'cluster-' + i,
  arm: 'FINNOR' as const, deadline: ts(2, 20),
}));
const mandate = { periodStartAt: ts(2), reportingEntityId: 'legal-entity',
  priceLeakagePilot: { eligibleLines: eligible } } as FieldTestMandate;

function fixture() {
  const field: FieldEnrollment = {
    cashFrom: ts(1), fundedAccountsDigest: h(2), openingGrossDeployedMinor: '0',
    allocationApprovalRef: { ...ref, owner: 'ALLOCATION_SOURCE' },
    incumbent: { challengerId: 'incumbent', intendedPolicyDigest: h(3), stackAndTermsDigest: h(4) },
    cases: eligible.map((row, i) => ({
      interventionId: row.interventionId, workId: '00000000-0000-4000-8000-00000000000' + i,
      canonicalUnitId: row.invoiceLineId, opportunityId: 'opportunity-' + i, opportunityDigest: h(5 + i),
      permittedScopeDigest: h(7), intendedActionDigest: h(8 + i), resourceIds: ['funding'],
      unitClaimRef: { ...ref, id: fieldUnitClaimKey(mandate.reportingEntityId, row.invoiceLineId) },
    })),
  };
  const inputs: AssessedFieldEvidence = {
    intendedActions: field.cases.map(({interventionId,intendedActionDigest}) => ({interventionId,intendedActionDigest})),
    outcomes: [
      { interventionId:'win',status:'VERIFIED_READBACK',observedAt:ts(2,18),providerKey:'effect',
        providerReadbackRef:ref,manualAttestationRef:null,overrideOrFailureNote:null,partialEffectRatio:null },
      { interventionId:'loss',status:'REFUSED',observedAt:ts(2,19),providerKey:null,
        providerReadbackRef:null,manualAttestationRef:null,overrideOrFailureNote:'incumbent refused',partialEffectRatio:null },
    ],
    authorizations: [{
      interventionId:'win',authorizerId:'owner',authorizerRole:'owner',authorityScopeRef:{...ref,contentDigest:h(7)},
      authorizedActionDigest:h(13),authorizedAt:ts(2,5),validUntil:ts(2,20),revokedAt:null,signedAuthorizationRef:ref,
    }],
    costLines: [{
      lineId:'recognized-offer-cost',canonicalObjectId:'offered-fee',interventionId:'loss',reportingEntityId:'legal-entity',
      currency:'USD',accrualAt:ts(2,10),periodCloseAt:ts(2,10),recognitionClass:'INCREMENTAL_COST',
      amount:{lower:'0.06',upper:'0.06'},costCategory:'HUMAN',sourceRef:ref,controllerSignoffRef:ref,supersedesLineId:null,
    }],
    supplierPostings: [],
  };
  const binding = { registrationRef:ref,assessmentRef:ref,untilExclusive:ts(4) };
  const effects: FieldDestinationClose = { schema:'finnor.field-programme-destination-close.v1',...binding,
    cases:field.cases.map((row,i)=>({
      interventionId:row.interventionId,workId:row.workId,outcomeDigest:economicHash(inputs.outcomes[i]),
      disposition:inputs.outcomes[i]!.status,recordedAt:ts(2,25),
      performed:i?null:{effectId:'effect',readbackRef:ref,reservationId:'reservation'},
    })) };
  const risk: FieldAllocationClose = { schema:'finnor.field-programme-allocation-close.v1',...binding,
    financeRef:ref,destinationRef:ref,fundedAccountsDigest:h(2),permissionAndRiskScopeDigest:h(11),
    serviceFloorPreserved:true,unauthorizedMovement:false,materialExceptionsClosed:true,
    reservations:[{interventionId:'win',workId:field.cases[0]!.workId,effectId:'effect',reservationId:'reservation',
      resourceIds:['funding'],reservedAt:ts(1,5),consumedAt:ts(2,10),permittedScopeDigest:h(7)}],
  };
  const cash = [{id:'prepay',at:ts(1,5),kind:'OPERATING',amountMinor:'-5'},{id:'offer',at:ts(2,12),kind:'OPERATING',amountMinor:'-4'}];
  const costs: FieldCosts = { coverageDigest:h(12),entries:[
    {canonicalId:'mobilization',caseId:null,phase:'PREDECESSOR',incurredAt:ts(1,4),chargeMinor:'5',recognizedLineId:null,
      payableAtTailMinor:'0',payments:[{eventId:'prepay',amountMinor:'5'}]},
    {canonicalId:'offered-fee',caseId:'loss',phase:'OFFERED',incurredAt:ts(2,10),chargeMinor:'7',recognizedLineId:'recognized-offer-cost',
      payableAtTailMinor:'3',payments:[{eventId:'offer',amountMinor:'4'}]},
  ] };
  return {field,inputs,effects,risk,costs,cash};
}

describe('Stage 4 original cohort and field finance', () => {
  it('charges the refused offer and its unpaid cost and debits only the portion outside first-year recognition', () => {
    const {field,inputs,effects,risk,costs,cash} = fixture();
    expect(validFieldEnrollment(mandate,field,new Set(['funding']), new Set(['opportunity-0','opportunity-1']))).toBe(true);
    expect(checkFieldOutcomes(mandate,field,inputs,effects,risk)).toEqual([]);
    expect(checkFieldCosts(field,costs,inputs,cash,ts(2),ts(3),ts(4),exactUsdMinor)).toEqual({issues:[],extraMinor:6n});
  });
  it.each(['different-work','withheld-loser','expired','revoked','no-reservation','different-resource','partial','out-of-perimeter'])(
    'holds the closing gate for %s', variant => {
      const {field,inputs,effects,risk} = fixture();
      if (variant==='different-work') effects.cases[0]!.workId=field.cases[1]!.workId;
      if (variant==='withheld-loser') effects.cases.pop();
      if (variant==='expired') risk.reservations[0]!.consumedAt=ts(2,21);
      if (variant==='revoked') inputs.authorizations[0]!.revokedAt=ts(2,9);
      if (variant==='no-reservation') risk.reservations=[];
      if (variant==='different-resource') risk.reservations[0]!.resourceIds=['other-fund'];
      if (variant==='partial') {
        inputs.outcomes[0]!.status='PARTIAL';
        effects.cases[0]!.disposition='PARTIAL';
        effects.cases[0]!.outcomeDigest=economicHash(inputs.outcomes[0]);
      }
      if (variant==='out-of-perimeter') risk.unauthorizedMovement=true;
      expect(checkFieldOutcomes(mandate,field,inputs,effects,risk)).not.toEqual([]);
    });
  it.each(['id-overlap','unpaid-omitted','cost-posting-omitted','cost-paid-twice','outside-cash-cut'])(
    'holds costs for %s', variant => {
      const {field,inputs,costs,cash} = fixture();
      const fee=costs.entries[1]!;
      if (variant==='id-overlap') costs.entries.push(structuredClone(fee));
      if (variant==='unpaid-omitted') fee.payableAtTailMinor='0';
      if (variant==='cost-posting-omitted') fee.recognizedLineId=null;
      if (variant==='cost-paid-twice') fee.payments[0]!.eventId='prepay';
      if (variant==='outside-cash-cut') costs.entries[0]!.incurredAt=ts(0);
      expect(checkFieldCosts(field,costs,inputs,cash,ts(2),ts(3),ts(4),exactUsdMinor)).toMatchObject({extraMinor:null});
    });
});

it('charges a displaced option once without inventing a payment or an outstanding bank liability',()=>{
  const {field,inputs,costs,cash}=fixture();
  const loss={...costs.entries[1]!,canonicalId:'forgone',chargeMinor:'2',displacedUnitId:'alternative',
    recognizedLineId:null,payableAtTailMinor:'0',payments:[]};
  costs.entries.push(loss);
  const check=()=>checkFieldCosts(field,costs,inputs,cash,ts(2),ts(3),ts(4),exactUsdMinor);
  expect(check()).toEqual({issues:[],extraMinor:8n});
  costs.entries.push({...loss,canonicalId:'relabelled'});
  expect(check().issues).toContain('FIELD_DUPLICATE_OR_PAID_DISPLACEMENT');
});

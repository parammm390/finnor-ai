/** Construct one observation using materialized owner inputs, not from the expected answer. */
import {performance} from 'node:perf_hooks';
import {resolveEconomicOwnerReference} from '../../packages/governed-execution/src/owner-transport';
import {runAllocationMethodProcess} from '../../packages/capability-evolution/src/search-process';
import {assertAllocationProblem} from '../../packages/epistemic-runtime/src/allocation-contracts';
import {digest, sameRef, fault, type CapabilityRef, type CapabilityRevision} from '../../packages/capability-evolution/src/contracts';
import {OracleSchema,type RetainedCut} from '../../packages/capability-evolution/src/upgrade-frontier';
import type {CanonicalAllocationProblem} from '@finnor/shared-types';

export async function observeRetainedS5(input:{cut:RetainedCut; corpusDigest:string;registrationRef:CapabilityRef;
    candidate:CapabilityRevision;incumbent:CapabilityRevision|null}) {
    const {cut,candidate,incumbent}=input,o=cut.choiceOracle;
    if(!o)fault('S8_FRONTIER_INDEPENDENT_ORACLE_REQUIRED');
    const identity={semanticOwner:'S8' as const,tenantId:candidate.tenantId,principalId:candidate.principalId};
    const rightsRef=candidate.domain.rightsRef, options={purpose:'CONSUMER' as const,rightsRef};
    const p=await resolveEconomicOwnerReference(identity,cut.original,{...options,principalId:cut.principalId});
    const e=await resolveEconomicOwnerReference(identity,o.original,{...options,principalId:o.principalId});
    const oracle=OracleSchema.parse(e.reference.content);
    if(digest(p.receipt)!==cut.receiptDigest||digest(e.receipt)!==o.receiptDigest
        ||!sameRef(oracle.problemRef,cut.original))fault('S8_FRONTIER_ORIGINAL_RECEIPT_CHANGED');
    const problem={...p.reference.content,ref:cut.original} as CanonicalAllocationProblem;
    assertAllocationProblem(problem);
    const score=async(r:CapabilityRevision)=>{
        if(r.tenantId!==problem.tenantId||r.principalId!==problem.principalId||r.domain.rightsRef!==problem.mandate.rightsRef
            ||r.domain.interface!==problem.methodVersion||r.domain.maxPolicies<problem.policies.length
            ||r.domain.maxPeriods<problem.mandate.horizon.periods||r.domain.maxScenarios<problem.jointModel.scenarios.length)
            fault('S8_FRONTIER_RETAINED_DOMAIN_MISMATCH');
        const deadlineMs=Math.min(problem.mandate.search.deadlineMs,r.envelope.maxWallMs);
        const maxExpansions=Math.min(problem.mandate.search.maxExpansions,r.envelope.maxNodes);
        const observed=await runAllocationMethodProcess(problem,r.payload,{deadlineAt:performance.now()+deadlineMs,maxExpansions});
        if(!observed.complete||!observed.check?.feasible||!observed.selectedPolicyIds||observed.objective===null)fault('S8_FRONTIER_NO_VERIFIED_FINITE_CHOICE');
        return {revisionRef:r.ref,payloadDigest:digest(r.payload),choice:{selected:observed.selectedPolicyIds,objective:observed.objective},
            searchCpuMicros:observed.usage.cpuUserMicros+observed.usage.cpuSystemMicros,elapsedMs:observed.usage.elapsedMs,nodes:observed.nodes};
    };
    return {schema:'finnor.s8.paired-retained-choice.v1',tenantId:identity.tenantId,principalId:identity.principalId,
        rightsRef,caseId:cut.caseId,corpusDigest:input.corpusDigest,registrationRef:input.registrationRef,
        problemRef:cut.original,oracleRef:o.original,candidate:await score(candidate),incumbent:incumbent?await score(incumbent):null};
}

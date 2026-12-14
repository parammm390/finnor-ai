/**
 * Standalone event consumer. No signing capability, no polling for effects, no
 * ability to select another revision. Invoke once per independent S6 observation.
 */
import { z } from 'zod';
import { createPublicKey, verify } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { resolve } from 'node:path';
import { canonical } from '../../governed-execution/src/protocol';
import { ownerTransportRoute, resolveEconomicOwnerReference, verifyOwnerTransportReceipt } from '../../governed-execution/src/owner-transport';
import { byteDigest, digest, fault, makeRef, RefSchema, sameRef } from './contracts';
import { privateFile } from './journal';

const text=z.string().min(1).max(4096), h=z.string().regex(/^[0-9a-f]{64}$/), date=z.string().datetime({offset:true});
const revocation = z.object({revisionRef:RefSchema,expectedGeneration:z.number().int().positive(),
    predecessorRef:RefSchema,ifActive:z.literal(true),ifCorpusDigest:h,reason:z.literal('REGISTERED_RETAINED_OUTCOME_MISMATCH')}).strict();
const planSchema=z.object({schema:z.literal('finnor.s8.conditional-rollback-plan.v1'),tenantId:text,principalId:text,rightsRef:text,
    protectionDomain:z.enum(['DISPOSABLE_TEST_AUTHORITY','REVIEWED_PROTECTED_DOMAIN']),
    validAfter:date,validUntil:date,caseId:text,expectedOutputDigest:h,issuerPrincipalId:text,
    serviceOrigin:text,promoterTokenPath:text,promoterTokenSha256:h,
    revocation:z.object({body:revocation,keyId:text,signature:text}).strict(),
    hold:z.object({body:z.object({revisionRef:RefSchema,expectedGeneration:z.number().int().positive(),ifActive:z.literal(true),
      predecessorRef:z.null(),reason:z.literal('REGISTERED_REGRESSION_NO_CURRENT_FALLBACK')}).strict(),keyId:text,signature:text}).strict()}).strict();
const returnedCommit=z.object({ref:RefSchema,receipt:z.unknown()});
const observed=z.object({schema:z.literal('finnor.s8.independent-retained-outcome.v1'),tenantId:text,principalId:text,rightsRef:text,
    caseId:text,expectedOutputDigest:h,observedOutputDigest:h,generation:z.number().int().positive(),
    revisionRef:RefSchema,predecessorRef:RefSchema,corpusDigest:h,observedAt:date}).strict();
export async function applyVerifiedObservation(config:string,root:string,refInput:unknown) {
    const file=JSON.parse((await privateFile(config,262144)).toString()), plan=planSchema.parse(file.body),
        key=createPublicKey(root), ref=RefSchema.parse(refInput), b=plan.revocation.body;
    if (key.asymmetricKeyType!=='ed25519'||typeof file.signature!=='string'||file.signature.length>128
        ||!verify(null, Buffer.from(canonical(plan)),key,Buffer.from(file.signature,'base64')))
        fault('S8_FRONTIER_GUARD_PLAN_SIGNATURE_INVALID',403);
    if(!sameRef(plan.hold.body.revisionRef,b.revisionRef)||plan.hold.body.expectedGeneration!==b.expectedGeneration)
        fault('S8_FRONTIER_GUARD_HOLD_SCOPE_CHANGED',403);
    const assertLive=()=>{
        const now=Date.now();
        if (Date.parse(plan.validAfter)>now || Date.parse(plan.validUntil)<=now) fault('S8_FRONTIER_GUARD_PLAN_EXPIRED',403);
    };
    assertLive();
    if (ref.owner!=='INDEPENDENT_VALUER' || plan.issuerPrincipalId===plan.principalId || sameRef(b.predecessorRef,b.revisionRef))
        fault('S8_FRONTIER_GUARD_INDEPENDENT_ISSUER_REQUIRED',403);
    const source=await resolveEconomicOwnerReference({semanticOwner:'S8',tenantId:plan.tenantId,principalId:plan.principalId},ref,
        {purpose:'CONSUMER',rightsRef:plan.rightsRef,principalId:plan.issuerPrincipalId});
    const o=observed.parse(source.reference.content);
    if (source.protectionDomain!==plan.protectionDomain||o.tenantId!==plan.tenantId||o.principalId!==plan.principalId||o.rightsRef!==plan.rightsRef
        ||o.caseId!==plan.caseId||o.expectedOutputDigest!==plan.expectedOutputDigest||o.generation!==b.expectedGeneration
        ||!sameRef(o.revisionRef,b.revisionRef)||!sameRef(o.predecessorRef,b.predecessorRef)||o.corpusDigest!==b.ifCorpusDigest
        ||Date.parse(o.observedAt)<Date.parse(plan.validAfter)||Date.parse(o.observedAt)>Date.now())
        fault('S8_FRONTIER_GUARD_OBSERVATION_BINDING_INVALID',403);
    if(o.observedOutputDigest===o.expectedOutputDigest) return {disposition:'NO_CHANGE',observationRef:ref,executionAuthorityGranted:false};
    const endpoint=new URL(plan.serviceOrigin);
    if(endpoint.origin!==plan.serviceOrigin || endpoint.username || endpoint.password
        ||!(endpoint.protocol==='https:' || endpoint.protocol==='http:'&&['127.0.0.1','[::1]'].includes(endpoint.hostname)))
        fault('S8_FRONTIER_GUARD_INVALID_ENDPOINT');
    const token=await privateFile(plan.promoterTokenPath,4096);
    if(byteDigest(token)!==plan.promoterTokenSha256)fault('S8_FRONTIER_GUARD_PROMOTER_IDENTITY_CHANGED',403);
    assertLive();
    // The signed revoke targets a single revision and generation. The S8 owner
    // rechecks the actual predecessor, corpus, live authority and exact receipts.
    const requestId='conditional-rollback:'+digest({plan:plan.revocation,observation:ref});
    const submit=async(id:string,body:typeof plan.revocation|typeof plan.hold)=>{
        assertLive();
        const res=await fetch(endpoint.origin+'/command',{method:'POST',headers:{'content-type':'application/json',authorization:'Bearer '+token.toString()},
            body:canonical({requestId:id,operation:'REVOKE',body}),redirect:'error',signal:AbortSignal.timeout(20000)});
        return {res,answer:await res.json() as any};
    };
    // A successful transport reply is not itself the owner's record. Verify the
    // original S6 signature and request preimage for exactly the command sent.
    // A missing/mismatched receipt is ambiguous: do not submit a fallback.
    const confirmReceipt=async(answer:unknown,command:typeof plan.revocation|typeof plan.hold)=>{
        const expected=makeRef('capability-revocation',command), returned=returnedCommit.safeParse(answer);
        const route=await ownerTransportRoute({semanticOwner:'S8',tenantId:plan.tenantId,principalId:plan.principalId},'CONSUMER');
        if(!returned.success||!sameRef(returned.data.ref,expected)||!route||route.protectionDomain!==plan.protectionDomain)
            fault('S8_FRONTIER_GUARD_DISPOSITION_RECEIPT_UNCONFIRMED',503);
        try{
            verifyOwnerTransportReceipt(route,returned.data.receipt,{kind:'REFERENCE',identity:expected.id,semanticOwner:'S8',
                principalId:plan.principalId,request:{reference:{...expected,content:command},rightsRefs:[plan.rightsRef]}});
        }catch{fault('S8_FRONTIER_GUARD_DISPOSITION_RECEIPT_UNCONFIRMED',503);}
    };
    const {res,answer}=await submit(requestId,plan.revocation);
    if(!res.ok){
        // Only an exact, previously authorized withdrawal may follow a definite
        // refusal. Never try a second action after a timeout or ambiguous 5xx.
        const denied=new Set(['S8_FRONTIER_CUT_CONFLICT','S8_FRONTIER_RETAINED_OUTCOME_BINDING','S8_FRONTIER_RETAINED_OUTCOME_COVERAGE',
            'S8_FRONTIER_RETAINED_CHOICE_REGRESSED','S8_UNQUALIFIED_ROLLBACK_PREDECESSOR','S8_REVISION_UNADMITTED_REVOKED_OR_EXPIRED',
            'S8_FRONTIER_ACTIVE_REVISION_CHANGED']);
        if(res.status>=500||!denied.has(answer.code))fault(answer.code??'S8_FRONTIER_GUARD_REVOKE_NOT_CONFIRMED',res.status);
        const holdId='conditional-hold:'+digest({plan:plan.hold,observation:ref}),held=await submit(holdId,plan.hold);
        if(!held.res.ok)fault(held.answer.code??'S8_FRONTIER_GUARD_HOLD_NOT_CONFIRMED',held.res.status);
        await confirmReceipt(held.answer,plan.hold);
        if(held.answer.state!=='REVOKED'||held.answer.generation!==b.expectedGeneration+1||held.answer.restored!==null)
            fault('S8_FRONTIER_GUARD_HOLD_NOT_CONFIRMED',503);
        return {disposition:'RECORDED_HOLD',observationRef:ref,requestId:holdId,receipt:held.answer,executionAuthorityGranted:false};
    }
    await confirmReceipt(answer,plan.revocation);
    if(answer.state!=='REVOKED'||answer.generation!==b.expectedGeneration+1||!sameRef(answer.restored,b.predecessorRef)
        ||answer.retained?.corpusDigest!==b.ifCorpusDigest)fault('S8_FRONTIER_GUARD_REVOKE_NOT_CONFIRMED',503);
    return {disposition:'RECORDED_ROLLBACK',observationRef:ref,requestId,receipt:answer,executionAuthorityGranted:false};
}
if(process.argv[1] && resolve(process.argv[1])===fileURLToPath(import.meta.url)) {
    const config=process.env.FINNOR_S8_GUARD_CONFIG,root=process.env.FINNOR_S8_GUARD_RELEASE_ROOT;
    if(!config||!root||process.argv.length!==3||Buffer.byteLength(process.argv[2]!)>16384)throw Error('REVIEWED_GUARD_CONFIG_ROOT_AND_ONE_S6_REFERENCE_REQUIRED');
    const answer=await applyVerifiedObservation(config,root,JSON.parse(process.argv[2]!));
    console.log(canonical(answer));
}

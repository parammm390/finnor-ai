import {z} from 'zod';
import { ObligationOperationSchemas } from '../../../../../../packages/private-equity/src/obligation-contracts';
import {
  prepareEnterpriseDurableObligation,
  readEnterpriseDurableObligation,
  readEnterpriseDurableObligationCommitment,
  validateEnterpriseDurableObligation,
  compileEnterpriseDurableObligationRequest,
  assessEnterpriseDurableObligationDispatch,
  readEnterpriseDurableObligationBudgets,
  readEnterpriseDurableObligationExecutionHandoff,
  assessEnterpriseDurableObligationBudget,
  executeEnterpriseDurableObligationRequest,
  scheduleEnterpriseDurableObligationRequest,
  cancelEnterpriseDurableObligationDelivery,
} from '../../../../../../packages/private-equity/src/enterprise-obligations';
import { PeDomainError } from '../../../../../../packages/private-equity/src/types';
import { AllocationContractError } from '../../../../../../packages/epistemic-runtime/src/allocation-contracts';
import { ControlContractError } from '../../../../../../packages/epistemic-runtime/src/control-contracts';
import { InterventionContractError } from '../../../../../../packages/epistemic-runtime/src/interventions';
import {requireContext,errorResponse} from '../../../../lib/auth';
import { LedgerFault } from '../../../../../../packages/governed-execution/src/protocol';
import { prepareEnterpriseElicitationHandoff } from '../../../../../../packages/private-equity/src/enterprise-obligations';
import { ExperimentRefSchema } from '../../../../../../packages/epistemic-runtime/src/experiments';
import {prepareEnterpriseCoalitionSchedule,readEnterpriseCoalitionSchedule,recordEnterpriseCoalitionConsent,readEnterpriseCoalitionConsentHistory} from '../../../../../../packages/private-equity/src/enterprise-obligations';
// This read accepts identity only. Rights, original terms, current Work,
// the native command and independent receipt are all resolved server-side.
const reviewedStep = z.strictObject({
  workId: z.uuid(),
  intendedEffectRef: z.strictObject({
    id: z.uuid(), semanticHash: z.string().regex(/^[a-f0-9]{64}$/), schemaVersion: z.literal(1),
  }),
  approvalRef: z.string().regex(/^[a-f0-9]{64}$/),
});
const coalitionPrepare=z.object({allocationRef:ExperimentRefSchema,consumptionRef:ExperimentRefSchema}).strict();
const coalitionReference=z.object({scheduleRef:ExperimentRefSchema}).strict();
const coalitionConsent=coalitionReference.extend({partyId:z.string().min(1).max(256),proposalVersion:z.string().regex(/^[a-f0-9]{64}$/),
 reportedStatus:z.enum(['NO_RESPONSE','DECLINED','WITHDRAWN','REPORTED_ACCEPTED']),idempotencyKey:z.string().min(1).max(256),
 evidence:z.object({sourceId:z.string().uuid(),versionId:z.string().uuid(),contentDigest:z.string().regex(/^[a-f0-9]{64}$/)}).strict().optional()}).strict();
export const runtime='nodejs';
function response(body:unknown,status=200){const bytes=JSON.stringify(body);if(Buffer.byteLength(bytes)>8*1024*1024)return new Response(JSON.stringify({code:'RESPONSE_BOUND_EXCEEDED'}),{status:503,headers:{'content-type':'application/json','cache-control':'private, no-store'}});return new Response(bytes,{status,headers:{'content-type':'application/json','cache-control':'private, no-store'}});}
async function boundedJson(req:Request):Promise<unknown>{
 const limit=2*1024*1024;if(Number(req.headers.get('content-length')??0)>limit){await req.body?.cancel().catch(()=>undefined);throw new AllocationContractError('LIMIT_EXCEEDED','S6 input exceeds 2 MiB');}
 if(!req.body)throw new AllocationContractError('INVALID_REQUEST','Bounded JSON required');const reader=req.body.getReader(),bytes=Buffer.alloc(limit);let size=0;
 try{while(true){const chunk=await reader.read();if(chunk.done)break;if(chunk.value.length>limit-size){await reader.cancel().catch(()=>undefined);throw new AllocationContractError('LIMIT_EXCEEDED','S6 input exceeds 2 MiB');}bytes.set(chunk.value,size);size+=chunk.value.length;}return JSON.parse(bytes.subarray(0,size).toString());}catch(e){if(e instanceof AllocationContractError)throw e;throw new AllocationContractError('INVALID_REQUEST','Bounded JSON required');}finally{reader.releaseLock();}
}
export async function POST(req:Request,{params}:{params:Promise<{operation:string}>}):Promise<Response>{
 try{const [auth,route]=await Promise.all([requireContext(req,{ownerDenied:()=>response({code:'OWNER_REQUIRED'},403)}),params]);const body=await boundedJson(req),ctx={auth};
  if (route.operation === "read-reviewed-step") {
    const check = reviewedStep.parse(body);
    const { dispatchReviewedStep } = await import("../../../../../../packages/orchestration/src/mandate-dispatch");
    const current = await dispatchReviewedStep(ctx, check.workId, check.intendedEffectRef, check.approvalRef, req.signal);
    return current.status === "REFUSED" ? response({code:"REVIEWED_STEP_UNAVAILABLE"},404) : response(current);
  }
  if(route.operation==='coalition-prepare')return response(await prepareEnterpriseCoalitionSchedule(ctx,coalitionPrepare.parse(body)));
  if(route.operation==='coalition-read')return response(await readEnterpriseCoalitionSchedule(ctx,coalitionReference.parse(body).scheduleRef));
  if(route.operation==='coalition-consent')return response(await recordEnterpriseCoalitionConsent(ctx,coalitionConsent.parse(body)));
  if(route.operation==='coalition-consent-history')return response(await readEnterpriseCoalitionConsentHistory(ctx,coalitionReference.parse(body).scheduleRef));
  switch(route.operation){case 'prepare-elicitation':return response(await prepareEnterpriseElicitationHandoff(ctx,ObligationOperationSchemas['prepare-elicitation'].parse(body)));case 'prepare':return response(await prepareEnterpriseDurableObligation(ctx,ObligationOperationSchemas.prepare.parse(body)));case 'read':return response(await readEnterpriseDurableObligation(ctx,ObligationOperationSchemas.read.parse(body).obligationRef));case 'read-commitment':return response(await readEnterpriseDurableObligationCommitment(ctx,ObligationOperationSchemas['read-commitment'].parse(body).obligationRef));case 'validate':return response(await validateEnterpriseDurableObligation(ctx,ObligationOperationSchemas.validate.parse(body).obligationRef));case 'compile-request':return response(await compileEnterpriseDurableObligationRequest(ctx,body));case 'read-execution-handoff':return response(await readEnterpriseDurableObligationExecutionHandoff(ctx,body));case 'budget-status':return response(await readEnterpriseDurableObligationBudgets(ctx,body));case 'check-budget':return response(await assessEnterpriseDurableObligationBudget(ctx,body));case 'check-dispatch':return response(await assessEnterpriseDurableObligationDispatch(ctx,body));case 'execute-request':return response(await executeEnterpriseDurableObligationRequest(ctx,body));case 'reconcile-request':return response(await executeEnterpriseDurableObligationRequest(ctx,body,true));case 'schedule-request':return response(await scheduleEnterpriseDurableObligationRequest(ctx,body));case 'cancel-delivery':return response(await cancelEnterpriseDurableObligationDelivery(ctx,body));default:return response({code:'NOT_FOUND'},404);}
 }catch(e){if(e instanceof z.ZodError)return response({code:'INVALID_REQUEST'},400);if(e instanceof LedgerFault)return response({code:e.code},e.status);if(e instanceof PeDomainError)return response({code:e.code,error:e.message},/NOT_FOUND/.test(e.code)?404:422);if(e instanceof AllocationContractError||e instanceof ControlContractError||e instanceof InterventionContractError)return response({code:e.code,error:e.message},e.code==='LIMIT_EXCEEDED'?413:e.code==='PERMITTED_CONTEXT_UNAVAILABLE'?404:['STALE_INPUT','IDEMPOTENCY_CONFLICT'].includes(e.code)?409:400);return errorResponse(e);}
}

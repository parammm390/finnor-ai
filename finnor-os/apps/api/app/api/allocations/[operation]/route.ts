import { gunzip } from 'node:zlib';
import { promisify } from 'node:util';
import { archiveAllocationProblem, S5_EXPANDED_CLEAR_BYTES } from '../../../../../../packages/epistemic-runtime/src/allocation-evidence-archive';
import {readEnterpriseExactAllocation,validateEnterpriseExactAllocation,reconcileEnterpriseExactAllocation,releaseEnterpriseExactAllocation} from '../../../../../../packages/private-equity/src/r7/accounting';
import {R7Error} from '../../../../../../packages/private-equity/src/r7/contracts';
import { z } from 'zod';
import { readReviewedPortfolio, reserveReviewedRebateCapacity } from '../../../../../../packages/private-equity/src/allocation-store';
import { reviewedRebateBasisSchema } from '../../../../../../packages/private-equity/src/reviewed-rebate-basis';
import {
  AllocationContractError,
  AllocationOperationSchemas,
} from '../../../../../../packages/epistemic-runtime/src/allocation-contracts';
import { ControlContractError } from '../../../../../../packages/epistemic-runtime/src/control-contracts';
import { ExperimentContractError } from '../../../../../../packages/epistemic-runtime/src/experiments';
import { InterventionContractError } from '../../../../../../packages/epistemic-runtime/src/interventions';
import { PeDomainError } from '../../../../../../packages/private-equity/src/types';
import {
  clearEnterprisePortfolio,
  consumeEnterpriseAllocation,
  listEnterpriseAllocationResources,
  readEnterpriseAllocation,
  reconcileEnterpriseAllocation,
  recordEnterpriseAllocationAssessment,
  registerEnterpriseAllocationResource,
  releaseEnterpriseAllocation,
  validateEnterpriseAllocation,
  settleEnterpriseAllocation,
} from '../../../../../../packages/private-equity/src/enterprise-allocation';
import { errorResponse, requireContext } from '../../../../lib/auth';
import { LedgerFault } from '../../../../../../packages/governed-execution/src/protocol';
import {clearEnterpriseCoalitionAllocation,readEnterpriseCoalitionAllocation,consumeEnterpriseCoalitionAllocation,releaseEnterpriseCoalitionAllocation} from '../../../../../../packages/private-equity/src/capital-program/r5-allocation-owner';
import { ExperimentRefSchema } from '../../../../../../packages/epistemic-runtime/src/experiments';
import { R3OwnerOperationSchemas } from '../../../../../../packages/epistemic-runtime/src/incentive-rule-synthesis/output-contracts';
const coalitionClear=z.object({selectionRef:ExperimentRefSchema,idempotencyKey:z.string().min(1).max(256)}).strict();
const coalitionRead=z.object({allocationRef:ExperimentRefSchema}).strict();
const coalitionConsume=coalitionRead.extend({idempotencyKey:z.string().min(1).max(256)}).strict();

export const runtime='nodejs';
const {resource,clear:clearing,read:reference,consume:consumption,release,assessment}=AllocationOperationSchemas;
function response(value:unknown,status=200):Response {
  const body=JSON.stringify(value);if(Buffer.byteLength(body)>8*1024*1024)throw new AllocationContractError('LIMIT_EXCEEDED','S5 response exceeds 8 MiB');
  return new Response(body,{status,headers:{'content-type':'application/json','cache-control':'private, no-store'}});
}
const inflate = promisify(gunzip);
async function boundedJson(req:Request,operation:string):Promise<unknown> {
  const encoding=req.headers.get('content-encoding')?.toLowerCase();
  if(encoding&&encoding!=='identity'&&!(operation==='clear'&&encoding==='gzip'))
    throw new AllocationContractError('INVALID_REQUEST','Unsupported S5 request encoding');
  const compressed=encoding==='gzip',limit=2*1024*1024;
  if(Number(req.headers.get('content-length')??0)>limit){await req.body?.cancel().catch(()=>undefined);throw new AllocationContractError('LIMIT_EXCEEDED','S5 request exceeds 2 MiB');}
  if(!req.body)throw new AllocationContractError('INVALID_REQUEST','S5 requires JSON');
  const reader=req.body.getReader(),chunks:Uint8Array[]=[];let size=0;
  try {
    while(true){
      const chunk=await reader.read();if(chunk.done)break;
      if(chunk.value.byteLength>limit-size){await reader.cancel().catch(()=>undefined);throw new AllocationContractError('LIMIT_EXCEEDED','S5 request exceeds 2 MiB');}
      chunks.push(chunk.value);size+=chunk.value.byteLength;
    }
    const input=Buffer.concat(chunks,size);
    const json=compressed?await inflate(input,{maxOutputLength:S5_EXPANDED_CLEAR_BYTES}):input;
    return JSON.parse(json.toString('utf8'));
  }catch(e){
    if(e instanceof AllocationContractError)throw e;
    if((e as NodeJS.ErrnoException)?.code==='ERR_BUFFER_TOO_LARGE')
      throw new AllocationContractError('LIMIT_EXCEEDED','S5 expanded clear request exceeds 12 MiB');
    throw new AllocationContractError('INVALID_REQUEST','S5 requires bounded JSON');
  }finally{reader.releaseLock();}
}
export async function POST(req:Request,{params}:{params:Promise<{operation:string}>}):Promise<Response> {
  try {const [auth,route]=await Promise.all([requireContext(req),params]),ctx={auth},body=await boundedJson(req,route.operation);
    switch(route.operation){
      case 'coalition-clear':return response(await clearEnterpriseCoalitionAllocation(ctx,coalitionClear.parse(body)));
      case 'coalition-read':return response(await readEnterpriseCoalitionAllocation(ctx,coalitionRead.parse(body).allocationRef));
      case 'coalition-consume':return response(await consumeEnterpriseCoalitionAllocation(ctx,coalitionConsume.parse(body)));
      case 'coalition-release':return response(await releaseEnterpriseCoalitionAllocation(ctx,coalitionConsume.parse(body)));
      case 'reviewed-portfolio':return response(await readReviewedPortfolio(ctx,reviewedRebateBasisSchema.parse(body)));
      case 'reserve-reviewed-capacity':return response(await reserveReviewedRebateCapacity(ctx,reviewedRebateBasisSchema.parse(body)));
      case 'resource':{const p=resource.parse(body);return response(await registerEnterpriseAllocationResource(ctx,{resource:p.resource,expectedRef:p.expectedRef}));}
      case 'resources':AllocationOperationSchemas.resources.parse(body);return response(await listEnterpriseAllocationResources(ctx));
      case 'clear':{const p=clearing.parse(body);return response(await clearEnterprisePortfolio(ctx,{...p,mandate:p.mandate,jointModel:p.jointModel}));}
      case 'clear-mechanism':{const p=R3OwnerOperationSchemas.allocations['clear-mechanism'].parse(body);
        return response(await clearEnterprisePortfolio(ctx,{schema:'finnor.s5.r3-clearing-request.v1',...p}));}
      case 'read':{
        const ref=reference.parse(body).allocationRef;
        if(ref.version==='r7-exact-affine-v1')return response(await readEnterpriseExactAllocation(ctx,ref));
        if(ref.version==='s5-r3-contingent-v1')return response(await readEnterpriseAllocation(ctx,{...ref,version:'s5-r3-contingent-v1'}));
        const issued=await readEnterpriseAllocation(ctx,ref);
        if(issued.kind!=='finite_allocation_v1')return response(issued);
        return response({...issued,problem:archiveAllocationProblem(issued.problem)});
      }
      case 'validate':{const ref=reference.parse(body).allocationRef;return response(ref.version==='r7-exact-affine-v1'?await validateEnterpriseExactAllocation(ctx,ref):await validateEnterpriseAllocation(ctx,ref));}
      case 'consume':return response(await consumeEnterpriseAllocation(ctx,consumption.parse(body)));
      case 'consume-mechanism':{const p=R3OwnerOperationSchemas.allocations['consume-mechanism'].parse(body);
        return response(await consumeEnterpriseAllocation(ctx,{schema:'finnor.s5.r3-consumption-request.v1',...p}));}
      case 'release':{const p=release.parse(body);return response(p.allocationRef.version==='r7-exact-affine-v1'?await releaseEnterpriseExactAllocation(ctx,p.allocationRef):await releaseEnterpriseAllocation(ctx,p));}
      case 'reconcile':{const p=reference.parse(body);return response(p.allocationRef.version==='r7-exact-affine-v1'?await reconcileEnterpriseExactAllocation(ctx,p.allocationRef):await reconcileEnterpriseAllocation(ctx,p));}
      case 'settle':return response(await settleEnterpriseAllocation(ctx,AllocationOperationSchemas.settle.parse(body)));
      case 'assessment':return response(await recordEnterpriseAllocationAssessment(ctx,assessment.parse(body)));
      default:return response({error:'S5 operation was not found',code:'NOT_FOUND'},404);
    }
  }catch(e){
    if(e instanceof R7Error)return response({code:'R7_'+e.code,requirement:e.message},e.code==='UNAVAILABLE'?404:['STALE_INPUT','CONFLICT'].includes(e.code)?409:e.code==='CONFIGURATION_REQUIRED'?503:422);
    if(e instanceof z.ZodError)return response({error:'Invalid S5 request',code:'INVALID_REQUEST'},400);
    if(e instanceof LedgerFault)return response({code:e.code},e.status);
    if(e instanceof AllocationContractError)return response({error:e.message,code:e.code},e.code==='LIMIT_EXCEEDED'?413:e.code==='PERMITTED_CONTEXT_UNAVAILABLE'?404:['IDEMPOTENCY_CONFLICT','STALE_INPUT'].includes(e.code)?409:e.code==='BLOCKED_AUTHORITY'?422:400);
    if(e instanceof ControlContractError||e instanceof InterventionContractError||e instanceof ExperimentContractError)return response({error:e.message,code:e.code},e.code==='LIMIT_EXCEEDED'?413:e.code==='PERMITTED_CONTEXT_UNAVAILABLE'?404:400);
    if(e instanceof PeDomainError)return response({error:e.message,code:e.code},/NOT_FOUND/.test(e.code)?404:/INVALID/.test(e.code)?400:422);
    return errorResponse(e);
  }
}

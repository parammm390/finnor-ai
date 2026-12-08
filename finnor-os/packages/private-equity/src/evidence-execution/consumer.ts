import {z} from 'zod';
import {attachWorkEntity} from '@finnor/db';
import {compileUnderwritingModel,type CommitteeEbitdaBasis,type ResolvedInput,type UnderwritingInputSnapshot,type UnderwritingModelIR} from '@finnor/underwriting';
import {FinancialSemanticsSchema,EvidenceUnderwritingBindingSchema,type EvidenceUnderwritingBinding,type EvidenceDerivation,type ExperimentRef} from '@finnor/shared-types';
import type {PoolClient} from 'pg';
import {createUnderwritingRun} from '../underwriting-repository';
import {assertPrimarySnapshotCurrent} from '../primary-diligence/consumer';
import {assertConfidentialSnapshotCurrent,refuseUnadmittedConfidentialSink} from '../confidential-computation/consumer';
import { PeDomainError, type PeMutationContext } from '../types';
import {authorizeBeliefResources} from '../enterprise-beliefs';
import {assertDependencies,authorize,currentDerivation,sha,stable,tx} from './store';
export {EvidenceUnderwritingBindingSchema,type EvidenceUnderwritingBinding};
export const evidenceDerivationRef=(derivation:EvidenceDerivation):ExperimentRef=>({
 owner:'P4',id:derivation.id,version:derivation.code.version,contentDigest:sha(derivation),
});
export function evidenceComputeRefs(derivation:EvidenceDerivation):string[]{
 return [...new Set([derivation.runtime.fabricInvocationId,...[
  ...derivation.costs.nativeInvocations,...derivation.sourceHandles.flatMap(handle=>handle.acquisitionInvocations),
 ].map(raw=>{
  if(!raw||typeof raw!=='object')return null;
  const value=raw as Record<string,unknown>;
  return typeof value.invocationId==='string'?value.invocationId:null;
 })].filter((id):id is string=>typeof id==='string'))];
}
export async function resolveEvidenceUnderwritingInputs(ctx:PeMutationContext,investmentCaseId:string,modelVersionId:string,bindings:Readonly<Record<string,EvidenceUnderwritingBinding>>):Promise<Record<string,ResolvedInput>>{
 if(!Object.keys(bindings).length)return {};if(Object.keys(bindings).length>16)throw Error('DERIVATION_CONSUMER_INPUT_BOUND');
 await authorizeBeliefResources(ctx,[{type:'pe_investment_case',id:investmentCaseId}]);
 const model=await tx(ctx,async c=>(await c.query<{definition:UnderwritingModelIR;target:string}>(`SELECT v.model_definition definition,d.target_organization_id::text target FROM finnor_os.underwriting_model_versions v
  JOIN finnor_os.pe_investment_cases i ON i.tenant_id=v.tenant_id AND i.id=v.investment_case_id JOIN finnor_os.pe_deals d ON d.tenant_id=i.tenant_id AND d.id=i.deal_id
  WHERE v.tenant_id=$1 AND v.investment_case_id=$2 AND v.id=$3`,[ctx.auth.tenantId,investmentCaseId,modelVersionId])).rows[0],true);if(!model)throw Error('EXACT_CONSUMER_MODEL_UNAVAILABLE');const compiled=compileUnderwritingModel(model.definition),resolved:Record<string,ResolvedInput>={};
 for(const [nodeId,raw] of Object.entries(bindings)){const binding=EvidenceUnderwritingBindingSchema.parse(raw),node=compiled.nodeById[nodeId];if(!node||node.kind!=='input'||node.shape!=='scalar'||node.valueType!=='decimal'||node.source&&!['explicit','model_parameter'].includes(node.source.kind))throw Error('DERIVATION_CANNOT_SHADOW_BOUND_OR_NONSCALAR_INPUT');
  const expected=FinancialSemanticsSchema.parse(node.evidenceSemantics);if(expected.entityType!=='external_organization'||expected.entityId!==model.target)throw Error('CONSUMER_MODEL_TARGET_ENTITY_MISMATCH');
  const derivation=await currentDerivation(ctx,binding.derivationId),output=derivation.result?.outputs[binding.output];if(!output||output.kind!=='scalar'||output.value===null||!output.semantics||stable(output.semantics)!==stable(expected))throw Error('DERIVATION_CONSUMER_ENTITY_PERIOD_UNIT_SCOPE_MISMATCH');
  const unit=output.semantics.unit==='currency'?'money':output.semantics.unit;if(node.unit!==unit||node.currency!==(output.semantics.currencyCode??undefined))throw Error('DERIVATION_CONSUMER_UNIT_CURRENCY_MISMATCH');
  if(node.allowedTruthClasses&&!node.allowedTruthClasses.includes('DERIVED_VALUE'))throw Error('CONSUMER_MODEL_DERIVED_TRUTH_CLASS_REFUSED');
  if(output.value.replace(/[-.]/g,'').replace(/^0+/,'').length>34)throw Error('EXISTING_UNDERWRITING_ENGINE_PRECISION_DOMAIN_EXCEEDED');
  resolved[nodeId]={nodeId,valueType:'decimal',unit:node.unit,...(node.currency?{currency:node.currency}:{}),shape:'scalar',value:output.value,truthClass:'DERIVED_VALUE',status:'KNOWN',provenance:[{kind:'evidence_derivation',id:derivation.id,versionId:derivation.id,anchorId:binding.output,semanticHash:derivation.result!.digest,effectiveAt:derivation.validAt,observedAt:derivation.knowledgeAt}],reason:'EXACT_TESTED_P4_DERIVATION_NOT_OBSERVED_FACT_OR_ADMISSION'};
 }
 return resolved;
}
export async function assertCommitteeFinancialSourceCurrent(
  ctx: PeMutationContext,
  investmentCaseId: string,
  source: Pick<CommitteeEbitdaBasis, "icCaseId" | "documentId" | "documentVersionId" | "byteSha256">,
  client: PoolClient,
  lock = false,
): Promise<void> {
  const row = (await client.query<{ dealId: string }>(
    `SELECT ic.deal_id::text "dealId"
       FROM finnor_os.pe_ic_cases ic
       JOIN finnor_os.pe_document_links link
         ON link.tenant_id=ic.tenant_id AND link.deal_id=ic.deal_id
        AND link.entity_type='pe_ic_case' AND link.entity_id=ic.id
        AND link.link_role='governing' AND link.archived_at IS NULL
       JOIN finnor_os.documents document
         ON document.tenant_id=link.tenant_id AND document.id=link.document_id AND document.archived_at IS NULL
       JOIN finnor_os.document_version_heads head
         ON head.tenant_id=document.tenant_id AND head.document_id=document.id AND head.kind='current' AND head.head_key='default'
       JOIN finnor_os.document_versions version
         ON version.tenant_id=head.tenant_id AND version.id=head.version_id AND version.document_id=document.id
       JOIN finnor_os.artifact_bindings binding
         ON binding.tenant_id=version.tenant_id AND binding.version_id=version.id
        AND binding.target_kind='canonical_entity' AND binding.target_entity_type='pe_ic_case' AND binding.target_id=ic.id
      WHERE ic.tenant_id=$1 AND ic.id=$2 AND ic.investment_case_id=$3
        AND document.id=$4 AND version.id=$5 AND version.byte_sha256=$6
      LIMIT 1${lock ? " FOR SHARE OF document, link, head" : ""}`,
    [ctx.auth.tenantId, source.icCaseId, investmentCaseId, source.documentId, source.documentVersionId, source.byteSha256],
  )).rows[0];
  if (!row) throw new PeDomainError("PE_ENTITY_NOT_FOUND", "Committee financial source is unavailable in the authenticated scope");
  await authorize(ctx, { entityType: "pe_deal", entityId: row.dealId }, [
    { type: "pe_ic_case", id: source.icCaseId }, { type: "document", id: source.documentId },
  ], [], client);
}

async function assertCommitteeFinancialInputsCurrent(
  ctx: PeMutationContext, snapshot: UnderwritingInputSnapshot, client?: PoolClient, lock = false,
): Promise<void> {
  const sources = Object.values(snapshot.values).flatMap(input =>
    input.provenance.filter(ref => ref.kind === "committee_financial_assertion"));
  if (!sources.length) return;
  const verify = async (scoped: PoolClient) => {
    for (const source of sources) {
      if (!source.committeeCaseId || !source.versionId || !source.byteSha256) {
        throw new PeDomainError("PE_ENTITY_NOT_FOUND", "Committee financial source is unavailable in the authenticated scope");
      }
      await assertCommitteeFinancialSourceCurrent(ctx, snapshot.investmentCaseId, {
        icCaseId: source.committeeCaseId, documentId: source.id, documentVersionId: source.versionId, byteSha256: source.byteSha256,
      }, scoped, lock);
    }
  };
  if (client) await verify(client);
  else await tx(ctx, verify, !lock);
}

async function assertCitedEntryExhibits(ctx:PeMutationContext,snapshot:UnderwritingInputSnapshot,client?:PoolClient,lock=false,allowHistorical=false){
 const refs=[...new Map(Object.values(snapshot.values).flatMap(input=>input.provenance
  .filter(ref=>ref.kind==='cited_entry_exhibit')
  .map(ref=>[JSON.stringify([ref.id,ref.versionId,ref.anchorId,ref.semanticHash]),ref] as const))).values()];
 if(!refs.length)return;
 const verify=async(scoped:PoolClient)=>{
  await authorizeBeliefResources(ctx,[
   {type:'pe_investment_case',id:snapshot.investmentCaseId},
   ...refs.map(ref=>({type:'document',id:ref.id})),
  ],scoped);
  for(const ref of refs){
   const citation=await scoped.query(`SELECT 1 FROM finnor_os.pe_investment_cases i
    JOIN finnor_os.pe_document_links l ON l.tenant_id=i.tenant_id AND l.deal_id=i.deal_id
      AND l.entity_type='pe_deal' AND l.entity_id=i.deal_id AND l.link_role='source' AND l.archived_at IS NULL
    JOIN finnor_os.documents d ON d.tenant_id=l.tenant_id AND d.id=l.document_id AND d.archived_at IS NULL
    JOIN finnor_os.document_versions v ON v.tenant_id=d.tenant_id AND v.document_id=d.id AND v.id=$4
    ${allowHistorical?'':`JOIN finnor_os.document_version_heads h ON h.tenant_id=v.tenant_id AND h.document_id=d.id
      AND h.kind='current' AND h.head_key='default' AND h.version_id=v.id`}
    JOIN finnor_os.artifact_bindings b ON b.tenant_id=v.tenant_id AND b.version_id=v.id
      AND b.target_kind='canonical_entity' AND b.target_entity_type='pe_deal' AND b.target_id=i.deal_id
    WHERE i.tenant_id=$1 AND i.id=$2 AND d.id=$3 AND b.anchor_id=$5 AND b.anchor_hash=$6
    ${lock?(allowHistorical?'FOR SHARE OF l,d':'FOR SHARE OF l,d,h'):''}`,[ctx.auth.tenantId,snapshot.investmentCaseId,ref.id,ref.versionId,ref.anchorId,ref.semanticHash]);
   if(citation.rowCount!==1)throw new PeDomainError('ENTRY_SOURCE_SUPERSEDED',allowHistorical
    ?'A cited entry exhibit is no longer available at its exact Deal citation.'
    :'A cited entry exhibit is no longer current at its exact Deal citation.');
  }
 };
 if(client)await verify(client);else await tx(ctx,verify,!lock);
}

export async function assertEvidenceSnapshotCurrent(ctx:PeMutationContext,snapshot:UnderwritingInputSnapshot,client?:PoolClient,lock=false,
 options?:{allowHistoricalCitedEntry?:boolean}){
 await assertCommitteeFinancialInputsCurrent(ctx,snapshot,client,lock);
 await assertConfidentialSnapshotCurrent(ctx,snapshot,client,lock);
 await assertPrimarySnapshotCurrent(ctx,snapshot,client,lock);
 await assertCitedEntryExhibits(ctx,snapshot,client,lock,options?.allowHistoricalCitedEntry);
 for(const input of Object.values(snapshot.values))for(const ref of input.provenance.filter(r=>r.kind==='evidence_derivation')){
  const derivation=await currentDerivation(ctx,ref.id,client),output=derivation.result?.outputs[ref.anchorId??''];if(!output||output.kind!=='scalar'||output.value!==input.value||input.truthClass!=='DERIVED_VALUE'||input.status!=='KNOWN'||ref.semanticHash!==derivation.result?.digest)throw Error('DERIVATION_CONSUMER_PROVENANCE_OR_CURRENTNESS_FAILED');
  if(client)await assertDependencies(ctx,derivation.invalidationKeys,client,lock);
 }
 await assertCitedEntryExhibitsCurrent(ctx,snapshot,client,lock);
}
/** For existing IC transaction helpers without a context parameter, use only
 * the principal already bound by Core withTenantTransaction. Legacy runs have
 * no P4 dependency and keep their existing behavior. */
export async function assertEvidenceRunTransactionCurrent(client:PoolClient,tenantId:string,runId:string){
 const row=(await client.query<{input_snapshot:UnderwritingInputSnapshot}>('SELECT input_snapshot FROM finnor_os.underwriting_runs WHERE tenant_id=$1 AND id=$2',[tenantId,runId])).rows[0];
 if(!row)throw Error('CURRENT_UNDERWRITING_RUN_UNAVAILABLE');
 refuseUnadmittedConfidentialSink(row.input_snapshot);
 if(!Object.values(row.input_snapshot.values).some(v=>v.provenance.some(p=>p.kind==='evidence_derivation'||p.kind==='primary_finding'||p.kind==='committee_financial_assertion'||p.kind==='cited_entry_exhibit')))return false;
 const identity=(await client.query<{id:string;role:string;status:string;transaction_read_only:string}>("SELECT id::text,role,status,current_setting('transaction_read_only') transaction_read_only FROM finnor_os.users WHERE tenant_id=$1 AND id=NULLIF(current_setting('app.user_id',true),'')::uuid",[tenantId])).rows[0];
 if(!identity||identity.status!=='active'||identity.role!=='owner')throw Error('CURRENT_AUTHENTICATED_PRINCIPAL_UNAVAILABLE');
 if(!['on','off'].includes(identity.transaction_read_only))throw Error('CURRENT_TRANSACTION_MODE_UNAVAILABLE');
 await assertEvidenceSnapshotCurrent({auth:{tenantId,userId:identity.id,employeeId:identity.id,role:'owner'},provenance:{sourceSystem:'P4:existing-consumer-currentness',createdBy:identity.id}},row.input_snapshot,client,identity.transaction_read_only==='off');return true;
}
export const EvidenceConsumeRequestSchema=z.object({investmentCaseId:z.string().uuid(),modelVersionId:z.string().uuid(),worldAt:z.string().datetime({offset:true}),idempotencyKey:z.string().min(1).max(200),workId:z.string().uuid().optional(),bindings:z.record(z.string(), EvidenceUnderwritingBindingSchema)}).strict();
export async function consumeEvidenceUnderwriting(ctx:PeMutationContext,body:unknown){const request=EvidenceConsumeRequestSchema.parse(body);
 const derivations=await Promise.all(Object.values(request.bindings).map(binding=>currentDerivation(ctx,binding.derivationId))),workIds=[...new Set(derivations.map(d=>d.work.id))];
 if(workIds.length!==1||request.workId&&request.workId!==workIds[0])throw Error('DERIVATION_CONSUMER_WORK_SCOPE_MISMATCH');const workId=workIds[0]!;
 await authorizeBeliefResources(ctx,[{type:'work',id:workId},{type:'pe_investment_case',id:request.investmentCaseId}]);
 const run=await createUnderwritingRun(ctx,{investmentCaseId:request.investmentCaseId,modelVersionId:request.modelVersionId,worldAt:request.worldAt,idempotencyKey:request.idempotencyKey,workId,evidenceDerivationInputs:request.bindings});
 // Underwriting owns the immutable run's existing work_id foreign key. Core
 // links only its already registered investment-case type; no new owner type.
 await attachWorkEntity(ctx.auth.tenantId,workId,{entityType:'pe_investment_case',entityId:request.investmentCaseId,source:'P4:typed-evidence-consumer'});
 return {...run,workId};
}

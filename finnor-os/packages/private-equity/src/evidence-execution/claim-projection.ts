import type {
 DerivationProgram,
 EvidenceDependency,
 EvidenceDerivation,
 EvidenceHandle,
 EvidenceValue,
 EvidenceWitness,
 IndependentCheck,
} from '../../../shared-types/src/evidence-execution';

type Node=DerivationProgram['nodes'][number];
type ClaimDerivation=Pick<EvidenceDerivation,'id'|'code'|'status'|'knowledgeAt'|'queryProgram'|'result'|'coverage'|
 'sourceHandles'|'witnesses'|'independentChecks'|'contradictions'|'failure'|'invalidationKeys'>;
export function nodeParents(node:Node):string[]{
 return 'input' in node?[node.input]:'left' in node?[node.left,node.right]:[];
}

export function claimCone(program:DerivationProgram,output:string){
 const nodes=new Map(program.nodes.map(node=>[node.id,node])),visited=new Set<string>(),visiting=new Set<string>();
 let complete=nodes.size===program.nodes.length&&program.outputs.includes(output);
 function visit(id:string){
  if(visiting.has(id)||!nodes.has(id)){complete=false;return;}
  if(visited.has(id))return;
  visiting.add(id);
  for(const parent of nodeParents(nodes.get(id)!))visit(parent);
  visiting.delete(id);
  visited.add(id);
 }
 visit(output);
 const transformations=program.nodes.filter(node=>visited.has(node.id));
 const sources=transformations.filter(node=>node.op==='source');
 return {transformations,sources,complete:complete&&sources.length>0};
}

export function affectedClaims(program:DerivationProgram,outputs:readonly string[],dependencies:EvidenceDependency[],changedKeys:readonly string[]){
 const changed=new Set(changedKeys),nodes=new Set(program.nodes.map(n=>n.id)),affected=new Set<string>();
 for(const key of changed){
  const matches=dependencies.filter(dep=>dep.key===key);
  if(matches.length!==1||!matches[0]!.nodeIds.length||matches[0]!.nodeIds.some((id:string)=>!nodes.has(id)))return [...outputs];
  for(const id of matches[0]!.nodeIds)affected.add(id);
 }
 return outputs.filter(output=>{
  const cone=claimCone(program,output);
  return !cone.complete||cone.transformations.some((node:Node)=>affected.has(node.id));
 });
}

interface ClaimInput {
 inputId:string;
 handleId:string;
 source:EvidenceHandle['source'];
 digest:string;
 validAt:string;
 knowledgeAt:string;
 witnesses:EvidenceWitness[];
}

export interface ClaimEvidence {
 claimId:string;
 presence:'PRESENT'|'MISSING'|'UNKNOWN';
 freshness:'CURRENT'|'STALE'|'UNAVAILABLE'|'UNKNOWN';
 checkOutcome:'PASSED'|'FAILED'|'NOT_CHECKED'|'NOT_AVAILABLE';
 sufficiency:'SUFFICIENT_FOR_CALCULATION'|'BLOCKED';
 reason:string|null;
 recheckRequired:boolean;
 verifiedThen:boolean;
 pinnedAt:string|null;
 checkerReceipt:{derivationId:string;codeDigest:string;resultDigest:string|null;checks:IndependentCheck[]}|null;
 transformations:Node[];
 inputs:ClaimInput[];
 output:EvidenceValue|null;
}

function emptyClaim(claimId:string,reason:string):ClaimEvidence{
 return {claimId,presence:'UNKNOWN',freshness:'UNKNOWN',checkOutcome:'NOT_CHECKED',sufficiency:'BLOCKED',reason,
  recheckRequired:true,verifiedThen:false,pinnedAt:null,checkerReceipt:null,transformations:[],inputs:[],output:null};
}

/** Only use the current projection after the P4 owner's current-read checks. */
export function projectCurrentClaims(d:ClaimDerivation,outputs:readonly string[]):ClaimEvidence[]{
 return outputs.map(claimId=>{
  const cone=claimCone(d.queryProgram,claimId),output=d.result?.outputs[claimId];
  const checksById=new Map<string,IndependentCheck>(d.independentChecks.map((check:IndependentCheck)=>[check.id,check]));
  const inputIds=new Set(cone.sources.map((node:Node)=>node.op==='source'?node.inputId:'')),nodes=new Set(cone.transformations.map((node:Node)=>node.id));
  const inputs=d.sourceHandles.filter((handle:EvidenceHandle)=>inputIds.has(handle.inputId)).map((handle:EvidenceHandle)=>{
   const witnessIds=new Set(checksById.get('raw-fields:'+handle.inputId)?.witnessIds);
   return {inputId:handle.inputId,handleId:handle.id,source:handle.source,digest:handle.digest,validAt:handle.validAt,knowledgeAt:handle.knowledgeAt,
    witnesses:d.witnesses.filter((w:EvidenceWitness)=>witnessIds.has(w.id))};
  });
  const checks=d.independentChecks.filter((check:IndependentCheck)=>{
   const split=check.id.indexOf(':'),kind=check.id.slice(0,split),target=check.id.slice(split+1);
   return ['count','raw-fields','coverage'].includes(kind)?inputIds.has(target):nodes.has(target);
  });
  const handles=d.sourceHandles.filter((handle:EvidenceHandle)=>inputIds.has(handle.inputId));
  const missing=handles.some(({coverage,source}:EvidenceHandle)=>coverage.rowCount===0&&(
   coverage.status==='COMPLETE'||(coverage.reasons.length===1&&(
    (source.kind==='artifact'&&coverage.reasons[0]==='EXACT_REGISTERED_DOCUMENT_VALUE_ABSENT')||
    (source.kind==='metric'&&coverage.reasons[0]==='EXACT_SUBJECT_METRIC_PERIOD_UNIT_CURRENCY_UNAVAILABLE')))));
  const completeHandles=inputs.length===inputIds.size&&new Set(inputs.map((input:ClaimInput)=>input.inputId)).size===inputIds.size;
  const completeDependencies=cone.sources.every((node:Node)=>{
   const handle=node.op==='source'?handles.find((h:EvidenceHandle)=>h.inputId===node.inputId):undefined;
   return !!handle?.dependencies.length&&handle.dependencies.every((dep:EvidenceDependency)=>
    d.invalidationKeys.some((pin:EvidenceDependency)=>pin.key===dep.key&&pin.revision===dep.revision&&pin.nodeIds.includes(node.id)));
  });
  const represented=new Set(inputs.flatMap((input:ClaimInput)=>input.witnesses.map((w:EvidenceWitness)=>w.id)));
  const pinned=!!output&&inputs.every((input:ClaimInput)=>input.witnesses.length>0)&&output.witnessIds.length>0&&output.witnessIds.every((id:string)=>represented.has(id));
  const presence=missing?'MISSING':completeHandles&&handles.length>0&&handles.every((handle:EvidenceHandle)=>handle.coverage.rowCount>0)?'PRESENT':'UNKNOWN';
  const required=[
   ...handles.flatMap((handle:EvidenceHandle)=>['raw-fields:'+handle.inputId,'coverage:'+handle.inputId,...(handle.source.kind==='metric'?['count:'+handle.inputId]:[])]),
   ...cone.sources.map((node:Node)=>'source-table:'+node.id),
   ...cone.transformations.filter((node:Node)=>node.op!=='source').flatMap((node:Node)=>
    ['unique','add','subtract','multiply','ratio','growth'].includes(node.op)?['numeric:'+node.id,'output-semantics:'+node.id]:['table:'+node.id]),
  ];
  const checkFailed=checks.some((check:IndependentCheck)=>check.status==='FAIL');
  const checkPassed=completeHandles&&cone.complete&&!!output&&required.every(id=>checksById.get(id)?.status==='PASS')&&!checkFailed;
  const reason=d.contradictions.length?'CONTRADICTORY_SOURCE_VALUES':missing?'MISSING_SOURCE':
   checkFailed?'INDEPENDENT_CHECK_FAILED':!cone.complete||!completeHandles||!completeDependencies?'INCOMPLETE_DEPENDENCY_COVERAGE':
   d.coverage.status!=='COMPLETE_SELECTED_UNIVERSE'||handles.some((handle:EvidenceHandle)=>handle.coverage.status!=='COMPLETE')?'INCOMPLETE_SOURCE_COVERAGE':
   !pinned?'PINNED_WITNESS_UNAVAILABLE':!checkPassed?'INDEPENDENT_CHECK_UNAVAILABLE':
   d.status!=='TESTED'||d.failure||d.independentChecks.some((check:IndependentCheck)=>check.status==='FAIL')?'DERIVATION_NOT_ACCEPTED':null;
  return {...emptyClaim(claimId,reason??''),reason,presence,freshness:'CURRENT',
   checkOutcome:checkFailed?'FAILED':checkPassed?'PASSED':'NOT_CHECKED',
   sufficiency:reason?'BLOCKED':'SUFFICIENT_FOR_CALCULATION',recheckRequired:!!reason,
   pinnedAt:d.knowledgeAt,transformations:cone.transformations,inputs,
   checkerReceipt:checks.length?{derivationId:d.id,codeDigest:d.code.digest,resultDigest:d.result?.digest??null,checks}:null,
   output:reason?null:output??null};
 });
}

/** Retain only a disposition, never a prior source, value, coordinate or receipt. */
export function projectBlockedClaims(outputs:readonly string[],reason:string,options?:{
 prior:ClaimDerivation;freshness:'STALE'|'UNAVAILABLE';affected?:readonly string[];
}):ClaimEvidence[]{
 const verified=new Set(options?projectCurrentClaims(options.prior,outputs).filter(c=>c.sufficiency==='SUFFICIENT_FOR_CALCULATION').map(c=>c.claimId):[]);
 return outputs.map(id=>({...emptyClaim(id,reason),freshness:options?.freshness??'UNKNOWN',
  checkOutcome:options?'NOT_AVAILABLE':'NOT_CHECKED',verifiedThen:verified.has(id),
  recheckRequired:options?.affected?.includes(id)??true}));
}

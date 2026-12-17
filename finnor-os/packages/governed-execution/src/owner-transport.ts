/** Ordinary owner transport. Pinned commitments authenticate bytes, not effect authority or truth. */
import { createHash, createPrivateKey, createPublicKey, randomBytes, sign, verify } from 'node:crypto';
import { constants } from 'node:fs';
import { open } from 'node:fs/promises';
import {
 canonical, CanonicalPreimageV1, checkReferenceSnapshotFootprint, EVIDENCE_BYTE_LIMIT, LedgerFault,
 prepareEvidenceReference, referencePreimageDigest, referencePreimageReuseKey,
 REFERENCE_PREIMAGE_HEADER_LIMIT, REFERENCE_PREIMAGE_MEDIA_TYPE, REFERENCE_PREIMAGE_REUSE_HEADER,
 REFERENCE_PREIMAGE_SCHEMA, REFERENCE_SNAPSHOT_QUALIFICATION, type EvidenceReference, type JsonFootprint,
 type ReferencePreimageManifest, type ReferencePreimageSlot,
} from './protocol.js';
import { GOVERNED_DISPATCH_RESPONSE_MS } from './broker-io.js';

export interface OwnerTransportScope { semanticOwner:string; tenantId:string; principalId:string }
export interface OwnerOriginKey { id:string; publicKey:string; validAfter:string; validUntil:string; revoked:boolean }
interface ReceiptPin { signerPublicKey:string; releaseId:string; verifierDigest:string; policyDigest:string }
export interface OwnerTransportRoute extends OwnerTransportScope {
 purpose?:'OWNER'|'CONSUMER'; protectionDomain?:'DISPOSABLE_TEST_AUTHORITY'|'REVIEWED_PROTECTED_DOMAIN';
 rightsRefs:string[]; originKeys:OwnerOriginKey[]; originSigner?:{keyId:string;path:string};
 tokenPath:string; tokenSha256:string; ledger:{endpoint:string;acceptedReceipts:ReceiptPin[]};
 requestTimeoutMs:number; leaseMs:number;
}
export interface OwnerDeliveryEnvelope extends OwnerTransportScope {
 schema:'finnor.s6.owner-delivery.v1'; kind:'REFERENCE'|'EVENT'; identity:string;
 payload:Record<string,any>; signedAt:string; originKeyId:string;
}
function fail(code:string):never {throw new LedgerFault(503,code);}
const object=(v:any):Record<string,any>=>v&&typeof v==='object'&&!Array.isArray(v)?v:fail('OWNER_TRANSPORT_OBJECT_INVALID');
const text=(v:any,max=4096):string=>typeof v==='string'&&v.length>0&&v.length<=max?v:fail('OWNER_TRANSPORT_TEXT_INVALID');
const hex=(v:any):string=>typeof v==='string'&&/^[a-f0-9]{64}$/.test(v)?v:fail('OWNER_TRANSPORT_DIGEST_INVALID');
const list=(v:any,max=256):any[]=>Array.isArray(v)&&v.length>0&&v.length<=max?v:fail('OWNER_TRANSPORT_LIST_INVALID');
const keys=(v:Record<string,any>,required:string[],optional:string[]=[])=>{if(required.some(k=>!Object.hasOwn(v,k))||Object.keys(v).some(k=>!required.includes(k)&&!optional.includes(k)))fail('OWNER_TRANSPORT_FIELD_SET_INVALID');};
const time=(v:any):number=>typeof v==='string'&&Number.isFinite(Date.parse(v))?Date.parse(v):fail('OWNER_TRANSPORT_TIME_INVALID');
export const ownerTransportHash=(v:unknown)=>createHash('sha256').update(canonical(v)).digest('hex');
const bytesHash=(v:Uint8Array|string)=>createHash('sha256').update(v).digest('hex');
const same=(a:unknown,b:unknown)=>ownerTransportHash(a)===ownerTransportHash(b);
function bounded(v:unknown){const encoded=canonical(v);if(Buffer.byteLength(encoded)>8*1024*1024)fail('OWNER_TRANSPORT_BYTE_BOUND');return encoded;}
function publicKey(v:any){const key=createPublicKey(text(v,8192));if(key.asymmetricKeyType!=='ed25519')fail('OWNER_TRANSPORT_KEY_TYPE_INVALID');return key;}
function signature(v:any){const encoded=text(v,256),bytes=Buffer.from(encoded,'base64');if(bytes.length!==64||bytes.toString('base64')!==encoded)fail('OWNER_TRANSPORT_SIGNATURE_ENCODING_INVALID');return bytes;}
function scope(v:any){object(v);text(v.semanticOwner,128);if(![v.tenantId,v.principalId].every(id=>typeof id==='string'&&/^[a-f0-9-]{36}$/i.test(id)))fail('OWNER_TRANSPORT_SCOPE_INVALID');}
const sameScope=(a:OwnerTransportScope,b:OwnerTransportScope)=>a.semanticOwner===b.semanticOwner&&a.tenantId===b.tenantId&&a.principalId===b.principalId;

/** Keep validation and read on the same no-follow descriptor; never expose secret bytes. */
async function privateFile(path:string):Promise<Buffer>{
 const fd=await open(text(path),constants.O_RDONLY|constants.O_NOFOLLOW);
 try{const st=await fd.stat();if(!st.isFile()||st.size>8*1024*1024||(st.mode&0o077)!==0||st.uid!==process.getuid?.())fail('OWNER_TRANSPORT_PRIVATE_FILE_UNSAFE');return await fd.readFile();}
 finally{await fd.close();}
}

type VerifiedOwnerPolicy={
 path:string;root:string;bytes:Buffer;after:number;until:number;
 domain:OwnerTransportRoute['protectionDomain'];routes:OwnerTransportRoute[];
};
let verifiedOwnerPolicy:VerifiedOwnerPolicy|undefined;

function routeFromPolicy(policy:VerifiedOwnerPolicy,identity:OwnerTransportScope,purpose:'OWNER'|'CONSUMER'){
 const now=Date.now();
 if(policy.after>now||policy.until<=now||policy.until<=policy.after)fail('OWNER_TRANSPORT_CONFIGURATION_EXPIRED');
 const route=policy.routes.find(route=>sameScope(route,identity)&&(route.purpose??'OWNER')===purpose);
 return route?{...structuredClone(route),protectionDomain:policy.domain}:null;
}

export async function ownerTransportRoute(identity:OwnerTransportScope,purpose:'OWNER'|'CONSUMER'='OWNER'):Promise<OwnerTransportRoute|null>{
 scope(identity);const path=process.env.FINNOR_S6_OWNER_TRANSPORT_CONFIG;if(!path)return null;
 const root=process.env.FINNOR_S6_OWNER_TRANSPORT_ROOT;if(!root)fail('OWNER_TRANSPORT_ROOT_UNAVAILABLE');
 const bytes=await privateFile(path);
 // Reopen and compare the complete signed config on each use. Exact file
 // bytes and the same root reuse verification within this trusted process.
 if(verifiedOwnerPolicy?.path===path&&verifiedOwnerPolicy.root===root&&verifiedOwnerPolicy.bytes.equals(bytes))
  return routeFromPolicy(verifiedOwnerPolicy,identity,purpose);
 const config=object(JSON.parse(bytes.toString()));keys(config,['policy','signature']);
 const policy=object(config.policy),encodedPolicy=bounded(policy);
 if(!verify(null,Buffer.from(encodedPolicy),publicKey(root),signature(config.signature)))fail('OWNER_TRANSPORT_CONFIGURATION_SIGNATURE_INVALID');
 keys(policy,['schema','domain','validAfter','validUntil','routes']);
 if(policy.schema!=='finnor.s6.owner-transport-policy.v1'||!['DISPOSABLE_TEST_AUTHORITY','REVIEWED_PROTECTED_DOMAIN'].includes(policy.domain))fail('OWNER_TRANSPORT_POLICY_UNSUPPORTED');
 const now=Date.now(),after=time(policy.validAfter),until=time(policy.validUntil);
 if(after>now||until<=now||until<=after)fail('OWNER_TRANSPORT_CONFIGURATION_EXPIRED');
 const routes=list(policy.routes),seen=new Set<string>();
 for(const value of routes){
  const route=object(value);keys(route,['semanticOwner','tenantId','principalId','rightsRefs','originKeys','tokenPath','tokenSha256','ledger','requestTimeoutMs','leaseMs'],['originSigner','purpose']);scope(route);
  const routePurpose=route.purpose??'OWNER';if(!['OWNER','CONSUMER'].includes(routePurpose)||routePurpose==='CONSUMER'&&(!['S7','S8'].includes(route.semanticOwner)||route.originSigner))fail('OWNER_TRANSPORT_PURPOSE_INVALID');
  const key=canonical([route.semanticOwner,route.tenantId,route.principalId,route.purpose??'OWNER']);if(seen.has(key))fail('OWNER_TRANSPORT_AMBIGUOUS_IDENTITY');seen.add(key);
  const rights=list(route.rightsRefs);rights.forEach(r=>text(r));if(new Set(rights).size!==rights.length)fail('OWNER_TRANSPORT_RIGHTS_AMBIGUOUS');
  const issuers=list(route.originKeys,8),issuerIds=new Set<string>();
  for(const raw of issuers){const issuer=object(raw);keys(issuer,['id','publicKey','validAfter','validUntil','revoked']);text(issuer.id,256);publicKey(issuer.publicKey);if(issuerIds.has(issuer.id)||typeof issuer.revoked!=='boolean'||time(issuer.validUntil)<=time(issuer.validAfter))fail('OWNER_TRANSPORT_ORIGIN_KEY_INVALID');issuerIds.add(issuer.id);}
  if(route.originSigner){keys(object(route.originSigner),['keyId','path']);text(route.originSigner.path);if(!issuerIds.has(route.originSigner.keyId))fail('OWNER_TRANSPORT_SIGNER_UNBOUND');}
  text(route.tokenPath);hex(route.tokenSha256);keys(object(route.ledger),['endpoint','acceptedReceipts']);
  const url=new URL(text(route.ledger.endpoint));
  if(url.origin!==route.ledger.endpoint||url.username||url.password||!(url.protocol==='https:'||policy.domain==='DISPOSABLE_TEST_AUTHORITY'&&url.protocol==='http:'&&['127.0.0.1','[::1]'].includes(url.hostname)))fail('OWNER_TRANSPORT_ENDPOINT_UNSUPPORTED');
  for(const raw of list(route.ledger.acceptedReceipts,8)){const pin=object(raw);keys(pin,['signerPublicKey','releaseId','verifierDigest','policyDigest']);publicKey(pin.signerPublicKey);text(pin.releaseId);hex(pin.verifierDigest);hex(pin.policyDigest);}
  if(!Number.isInteger(route.requestTimeoutMs)||route.requestTimeoutMs<1000||route.requestTimeoutMs>10000||!Number.isInteger(route.leaseMs)||route.leaseMs<3000||route.leaseMs>60000||route.leaseMs<=route.requestTimeoutMs+500)fail('OWNER_TRANSPORT_BUDGET_INVALID');
 }
 for(const route of routes){const siblings=routes.filter(other=>sameScope(other,route)&&(other.purpose??'OWNER')!==(route.purpose??'OWNER'));if(siblings.some(other=>other.tokenSha256===route.tokenSha256))fail('OWNER_TRANSPORT_CREDENTIAL_NOT_ATTENUATED');}
 verifiedOwnerPolicy={path,root,bytes,after,until,domain:policy.domain,routes};
 return routeFromPolicy(verifiedOwnerPolicy,identity,purpose);
}

const ownerByteFault=()=>new LedgerFault(503,'OWNER_TRANSPORT_BYTE_BOUND');
type PreparedReference=ReturnType<typeof prepareEvidenceReference>;

function prepareReferencePayload(payload:Record<string,any>){
 const related=payload.relatedReferences??[];
 if(!Array.isArray(related)||related.length>255)fail('OWNER_ORIGIN_REFERENCE_BOUND');
 const refs:PreparedReference[]=[];
 let bytes=0;
 for(const raw of [payload.reference,...related]){
  const proof=prepareEvidenceReference(object(raw) as EvidenceReference);
  bytes+=proof.preimage.bytes.byteLength;
  if(bytes>EVIDENCE_BYTE_LIMIT)fail('OWNER_TRANSPORT_BYTE_BOUND');
  refs.push(proof);
 }
 const encoded=CanonicalPreimageV1.encode({...payload,reference:refs[0]!.canonicalFields,
  ...(Array.isArray(payload.relatedReferences)?{relatedReferences:refs.slice(1).map(r=>r.canonicalFields)}:{})},ownerByteFault());
 return {encoded,refs};
}

function encodeOrigin(envelope:OwnerDeliveryEnvelope){
 let proof:ReturnType<typeof prepareReferencePayload>|undefined;
 if(envelope.kind==='REFERENCE'){
  // Preserve the legacy signature and rejection ordering for malformed inputs.
  // Only a valid preimage can enter the fragment assembler.
  try{proof=prepareReferencePayload(object(envelope.payload));}
  catch(error){if(!(error instanceof LedgerFault))throw error;}
 }
 const encoded=CanonicalPreimageV1.encode(proof?{...envelope,payload:proof.encoded}:envelope,ownerByteFault());
 return {encoded,proof};
}

function currentOriginKey(route:OwnerTransportRoute,envelope:Pick<OwnerDeliveryEnvelope,
 'semanticOwner'|'tenantId'|'principalId'|'signedAt'|'originKeyId'>){
 if(!sameScope(route,envelope))fail('OWNER_ORIGIN_SCOPE_INVALID');
 const signedAt=time(envelope.signedAt),key=route.originKeys.find(k=>k.id===envelope.originKeyId);
 if(!key||key.revoked||signedAt<time(key.validAfter)||signedAt>=time(key.validUntil)||signedAt>Date.now())fail('OWNER_ORIGIN_KEY_REVOKED_OR_UNAVAILABLE');
 return key.publicKey;
}

function checkOriginRights(route:OwnerTransportRoute,rights:string[]){
 if(!rights.length||rights.length>256||rights.some(r=>!route.rightsRefs.includes(r)))fail('OWNER_ORIGIN_RIGHTS_INVALID');
}

function checkOrigin(route:OwnerTransportRoute,envelope:OwnerDeliveryEnvelope,encodedSignature:string,
 {encoded,proof}:ReturnType<typeof encodeOrigin>){
 object(envelope);keys(envelope,['schema','semanticOwner','tenantId','principalId','kind','identity','payload','signedAt','originKeyId']);
 if(envelope.schema!=='finnor.s6.owner-delivery.v1'||!['REFERENCE','EVENT'].includes(envelope.kind))fail('OWNER_ORIGIN_SCOPE_INVALID');
 text(envelope.identity);
 const signer=currentOriginKey(route,envelope),signed=signature(encodedSignature);
 if(!encoded.verify(publicKey(signer),signed))fail('OWNER_ORIGIN_SIGNATURE_INVALID');
 const payload=object(envelope.payload);let rights:string[];
 if(envelope.kind==='REFERENCE'){
  keys(payload,['reference','rightsRefs'],['sealed','relatedReferences']);const ref=object(payload.reference);keys(ref,['id','owner','version','contentDigest','content'],['digestEncoding']);
  if(ref.id!==envelope.identity||ref.owner!==route.semanticOwner||(proof?.refs[0]?.preimage.bytes.digest()??referencePreimageDigest(ref as any))!==hex(ref.contentDigest))fail('OWNER_ORIGIN_REFERENCE_INVALID');text(ref.version);rights=list(payload.rightsRefs);
  const related=payload.relatedReferences??[];if(!Array.isArray(related)||related.length>255)fail('OWNER_ORIGIN_REFERENCE_BOUND');const ids=new Set([ref.id]);
  for(const [i,raw] of related.entries()){
   const item=object(raw);keys(item,['id','owner','version','contentDigest','content'],['digestEncoding']);text(item.id);text(item.version);
   if(item.owner!==route.semanticOwner||ids.has(item.id)||(proof?.refs[i+1]?.preimage.bytes.digest()??referencePreimageDigest(item as any))!==hex(item.contentDigest))fail('OWNER_ORIGIN_REFERENCE_INVALID');ids.add(item.id);
  }
 }else{
  keys(payload,['event','references'],['sealed']);const event=object(payload.event);
  if(event.eventId!==envelope.identity||event.semanticOwner!==route.semanticOwner||event.tenantId!==route.tenantId||event.principalId!==route.principalId)fail('OWNER_ORIGIN_EVENT_SCOPE_INVALID');
  const {eventId,...body}=event;if(eventId!==route.semanticOwner.toLowerCase()+'-event:'+ownerTransportHash(body))fail('OWNER_ORIGIN_EVENT_IDENTITY_INVALID');
  rights=event.rightsRefs??[event.rightsRef];if(!Array.isArray(payload.references)||payload.references.length>256)fail('OWNER_ORIGIN_REFERENCE_BOUND');
 }
 checkOriginRights(route,rights);
 if(payload.sealed!==undefined&&typeof payload.sealed!=='boolean')fail('OWNER_ORIGIN_SEAL_INVALID');
 return {rights:[...rights],signer,signed,encoded};
}

export function verifyOwnerDeliveryOrigin(route:OwnerTransportRoute,envelope:OwnerDeliveryEnvelope,encodedSignature:string,
 stored?:{kind:OwnerDeliveryEnvelope['kind'];identity:string;payload_digest:string}){
 const preimage=encodeOrigin(envelope);
 checkOrigin(route,envelope,encodedSignature,preimage);
 if(stored)checkStoredOrigin(envelope,preimage,stored);
}

function checkStoredOrigin(envelope:OwnerDeliveryEnvelope,preimage:ReturnType<typeof encodeOrigin>,
 stored:{kind:OwnerDeliveryEnvelope['kind'];identity:string;payload_digest:string}){
 if(envelope.kind!==stored.kind||envelope.identity!==stored.identity
  ||(preimage.proof?.encoded.digest()??ownerTransportHash(envelope.payload))!==stored.payload_digest)fail('OWNER_ORIGIN_STORAGE_BINDING_INVALID');
}

async function createSignedOrigin(route:OwnerTransportRoute,input:Omit<OwnerDeliveryEnvelope,'schema'|'signedAt'|'originKeyId'>){
 const signer=route.originSigner??fail('OWNER_ORIGIN_SIGNER_UNAVAILABLE');
 const key=createPrivateKey(await privateFile(signer.path));const expected=route.originKeys.find(k=>k.id===signer.keyId);
 if(key.asymmetricKeyType!=='ed25519'||!expected||createPublicKey(key).export({type:'spki',format:'pem'}).toString()!==publicKey(expected.publicKey).export({type:'spki',format:'pem'}).toString())fail('OWNER_ORIGIN_SIGNER_MISMATCH');
 const envelope:OwnerDeliveryEnvelope={schema:'finnor.s6.owner-delivery.v1',...input,signedAt:new Date().toISOString(),originKeyId:signer.keyId};
 const preimage=encodeOrigin(envelope);
 const signature=preimage.encoded.sign(key).toString('base64');
 checkOrigin(route,envelope,signature,preimage);
 return {envelope,signature,preimage};
}

export async function signOwnerDeliveryOrigin(route:OwnerTransportRoute,input:Omit<OwnerDeliveryEnvelope,'schema'|'signedAt'|'originKeyId'>){
 const {envelope,signature}=await createSignedOrigin(route,input);
 return {envelope,signature};
}

export async function signStoredOwnerDeliveryOrigin(route:OwnerTransportRoute,input:Omit<OwnerDeliveryEnvelope,'schema'|'signedAt'|'originKeyId'>){
 const {envelope,signature,preimage}=await createSignedOrigin(route,input);
 return {signature,envelopeJson:preimage.encoded.text,payloadDigest:preimage.proof?.encoded.digest()??ownerTransportHash(envelope.payload)};
}

/** One native lease bounds the whole operation, including every parent read. */
function operationDeadline(route:OwnerTransportRoute,options:{deadlineAt?:number}):number{
 const now=Date.now(),requested=options.deadlineAt??now+route.leaseMs;
 if(!Number.isFinite(requested)||requested<=now)fail('OWNER_TRANSPORT_LEASE_DEADLINE_EXCEEDED');
 return Math.min(requested-500,now+30000);
}
async function ledgerResponse<T>(route:OwnerTransportRoute,path:string,body:unknown,deadlineAt:number,timeoutMs:number,
 decode:(response:Response)=>Promise<T>,headers:Record<string,string>={}):Promise<T>{
 if(Date.now()>=deadlineAt)fail('OWNER_TRANSPORT_LEASE_DEADLINE_EXCEEDED');
 const secret=await privateFile(route.tokenPath);if(bytesHash(secret)!==route.tokenSha256)fail('OWNER_TRANSPORT_TOKEN_CHANGED');
 const token=secret.toString();if(!/^[\x21-\x7e]{16,4096}$/.test(token))fail('OWNER_TRANSPORT_TOKEN_INVALID');
 const remaining=Math.min(timeoutMs,deadlineAt-Date.now());
 if(remaining<=0)fail('OWNER_TRANSPORT_LEASE_DEADLINE_EXCEEDED');
 const controller=new AbortController(),timer=setTimeout(()=>controller.abort(),remaining);
 try{
  const response=await fetch(route.ledger.endpoint+path,{method:body===undefined?'GET':'POST',
   headers:{authorization:'Bearer '+token,'content-type':'application/json',...headers},redirect:'error',signal:controller.signal,
   ...(body===undefined?{}:{body:body instanceof CanonicalPreimageV1?body.text:canonical(body)})});
  return await decode(response);
 }catch(error){if(error instanceof LedgerFault)throw error;fail('LEDGER_TRANSPORT_UNAVAILABLE');}
 finally{controller.abort();clearTimeout(timer);}
}

async function ledgerJson(response:Response,checkResponseBound:boolean){
 const reader=response.body?.getReader();if(!reader)fail('LEDGER_RESPONSE_UNAVAILABLE');
 const chunks:Uint8Array[]=[];let length=0;
 for(;;){const part=await reader.read();if(part.done)break;length+=part.value.length;if(length>EVIDENCE_BYTE_LIMIT){await reader.cancel();fail('LEDGER_RESPONSE_BYTE_BOUND');}chunks.push(part.value);}
 const answer=object(JSON.parse((chunks.length===1?Buffer.from(chunks[0]!.buffer,chunks[0]!.byteOffset,chunks[0]!.byteLength):Buffer.concat(chunks,length)).toString()));
 if(checkResponseBound||!response.ok)bounded(answer);
 if(!response.ok){const code=typeof answer.error==='string'&&/^[A-Z0-9_]{1,64}$/.test(answer.error)?answer.error:'LEDGER_HTTP_UNAVAILABLE';fail(code);}
 return answer;
}

async function request(route:OwnerTransportRoute,path:string,body?:unknown,deadlineAt=Date.now()+route.requestTimeoutMs,timeoutMs=route.requestTimeoutMs,checkResponseBound=true){
 return ledgerResponse(route,path,body,deadlineAt,timeoutMs,response=>ledgerJson(response,checkResponseBound));
}

type ExpectedReceipt={kind:'REFERENCE'|'EVENT';identity:string;request?:Record<string,any>;semanticOwner?:string;principalId?:string;event?:Record<string,any>};
type ReceiptRequestBinding={digest:string;descriptors:unknown[];rights:unknown[];sealed:boolean;episodeId:string|null;parentCheckpoints:unknown[]};

export function verifyOwnerTransportReceipt(route:OwnerTransportRoute,raw:unknown,expected:ExpectedReceipt){
 return verifyReceipt(route,raw,expected);
}
function verifyReceipt(route:OwnerTransportRoute,raw:unknown,expected:ExpectedReceipt,binding?:ReceiptRequestBinding,receiptPreimage?:CanonicalPreimageV1){
 const receipt=object(raw);if(!receiptPreimage)bounded(receipt);const {signature:encoded,...body}=receipt;
 // Never reuse a caller's descriptors or a previous verification decision.
 // Derive this fragment from the independently received receipt.
 const references=CanonicalPreimageV1.fromJson(body.references);
 const fields={...body,references};
 const pin=route.ledger.acceptedReceipts.find(p=>p.releaseId===body.releaseId&&p.verifierDigest===body.verifierDigest&&p.policyDigest===body.policyDigest)??fail('LEDGER_RECEIPT_RELEASE_UNADMITTED');
 if(!CanonicalPreimageV1.encode(fields).verify(publicKey(pin.signerPublicKey),signature(encoded)))fail('LEDGER_RECEIPT_SIGNATURE_INVALID');
 const {checkpointDigest,...preimage}:Record<string,any>=fields;
 if(body.schema!=='finnor.s6.ledger-receipt.v1'||!['REFERENCE','EVENT'].includes(body.kind)||body.kind!==expected.kind||body.identity!==expected.identity||body.tenantId!==route.tenantId||expected.principalId!==undefined&&body.principalId!==expected.principalId||expected.semanticOwner!==undefined&&body.semanticOwner!==expected.semanticOwner||!Number.isSafeInteger(body.sequence)||body.sequence<1||body.sequence>100000||CanonicalPreimageV1.encode(preimage).digest()!==checkpointDigest)fail('LEDGER_RECEIPT_BINDING_INVALID');
 if(!Array.isArray(body.rightsRefs)||!body.rightsRefs.length||body.rightsRefs.some((r:any)=>!route.rightsRefs.includes(r)))fail('LEDGER_RECEIPT_RIGHTS_INVALID');
 if(expected.event&&(body.eventId!==expected.event.eventId||body.eventDigest!==ownerTransportHash(expected.event)))fail('LEDGER_RECEIPT_EVENT_PREIMAGE_INVALID');
 if(binding){
  if(body.requestDigest!==binding.digest||references.digest()!==ownerTransportHash(binding.descriptors)||!same(body.rightsRefs,binding.rights)
   ||body.sealed!==binding.sealed||body.episodeId!==binding.episodeId||!same(body.parentCheckpoints,binding.parentCheckpoints))fail('LEDGER_RECEIPT_REQUEST_PREIMAGE_INVALID');
 }else if(expected.request){
  const payload=expected.request;const refs=body.kind==='REFERENCE'?[payload.reference,...(payload.relatedReferences??[])]:payload.references;
  const rights=body.kind==='REFERENCE'?payload.rightsRefs:(payload.event.rightsRefs??[payload.event.rightsRef]);
  const descriptors=refs.map(({content,...ref}:Record<string,any>)=>ref);
  if(body.requestDigest!==ownerTransportHash(payload)||references.digest()!==ownerTransportHash(descriptors)||!same(body.rightsRefs,[...new Set(rights)].sort())||body.sealed!==(payload.sealed===true)||body.episodeId!==(body.kind==='EVENT'?payload.event.episodeId:null)||!same(body.parentCheckpoints,(payload.parents??[]).map((p:any)=>p.checkpointDigest)))fail('LEDGER_RECEIPT_REQUEST_PREIMAGE_INVALID');
 }
 return receipt;
}

/** Read-only S6 evidence; signatures confer no causal/economic attribution. */
export async function readOwnerTransportExecutionHandoff(identity:OwnerTransportScope,obligationId:string){
 const route=await handoffRoute(identity,[obligationId]);
 const answer=await request(route,'/execution-handoff/'+encodeURIComponent(obligationId));
 return verifyExecutionHandoff(route,identity,obligationId,answer);
}

async function handoffRoute(identity:OwnerTransportScope,ids:readonly string[]){
 if(!['S6','S7','S8'].includes(identity.semanticOwner)||ids.some(id=>!/^durable-obligation:[a-f0-9]{64}$/.test(id)))fail('OWNER_HANDOFF_IDENTITY_INVALID');
 return await ownerTransportRoute(identity,['S7','S8'].includes(identity.semanticOwner)?'CONSUMER':'OWNER')
  ??fail('OWNER_TRANSPORT_CONFIGURATION_UNAVAILABLE');
}

function verifyExecutionHandoff(route:OwnerTransportRoute,identity:OwnerTransportScope,obligationId:string,answer:Record<string,any>){
 const handoff=object(answer.handoff),consumer=object(handoff.consumer),release=object(handoff.release);
 const pin=route.ledger.acceptedReceipts.find(p=>p.releaseId===release.releaseId&&p.verifierDigest===release.verifierDigest&&p.policyDigest===release.policyDigest)??fail('OWNER_HANDOFF_RELEASE_UNADMITTED');
 if(!verify(null,Buffer.from(canonical(handoff)),publicKey(pin.signerPublicKey),signature(answer.signature)))fail('OWNER_HANDOFF_SIGNATURE_INVALID');
 if(handoff.schema!=='finnor.s6.consumer-handoff.v1'||handoff.version!=='s6-consumer-handoff-v1'||handoff.semanticOwner!=='S6'||consumer.semanticOwner!==identity.semanticOwner||consumer.tenantId!==identity.tenantId||consumer.principalId!==identity.principalId||!same([...consumer.rightsRefs].sort(),[...route.rightsRefs].sort())||consumer.appendAuthorityGranted!==false||handoff.attributionGranted!==false||handoff.resourceReleaseGranted!==false||handoff.executionAuthorityGranted!==false)fail('OWNER_HANDOFF_SCOPE_OR_QUALIFICATION_INVALID');
 const obligation=object(handoff.obligation),{ref,...preimage}=obligation;
 if(ref?.id!==obligationId||ref.owner!=='S6'||ref.contentDigest!==ownerTransportHash(preimage)||obligation.tenantId!==identity.tenantId||obligation.principalId!==identity.principalId||!route.rightsRefs.includes(obligation.rightsRef))fail('OWNER_HANDOFF_OBLIGATION_PREIMAGE_INVALID');
 verifyOwnerTransportReceipt(route,handoff.obligationReceipt,{kind:'REFERENCE',identity:obligationId,semanticOwner:'S6',principalId:identity.principalId});
 if(!Array.isArray(handoff.history)||handoff.history.length>512)fail('OWNER_HANDOFF_HISTORY_INVALID');
 let prior=0;for(const row of handoff.history){object(row);object(row.event);const receipt=verifyOwnerTransportReceipt(route,row.receipt,{kind:'EVENT',identity:row.event.eventId,semanticOwner:'S6',principalId:identity.principalId,event:row.event});if(receipt.protectedExecution!==true||receipt.sequence<=prior||!same(row.event.detail?.obligationRef,ref))fail('OWNER_HANDOFF_HISTORY_BINDING_INVALID');prior=receipt.sequence;}
 if(!same(handoff.attempts,handoff.history.filter((row:any)=>row.event.type==='ATTEMPT'))||!same(handoff.observations,handoff.history.filter((row:any)=>row.event.type==='OBSERVATION'))||!same(handoff.settlements,handoff.history.filter((row:any)=>row.event.type==='VERIFICATION')))fail('OWNER_HANDOFF_PROJECTION_INVALID');
 return answer;
}

/** A Work read can verify several obligations against one serialized ledger head. */
export async function readOwnerTransportExecutionHandoffs(identity:OwnerTransportScope,obligationIds:readonly string[]){
 if(!obligationIds.length||obligationIds.length>8||new Set(obligationIds).size!==obligationIds.length)fail('HANDOFF_BATCH_IDENTITIES_INVALID');
 const route=await handoffRoute(identity,obligationIds);
 let answer:Record<string,any>;
 try{answer=await request(route,'/execution-handoffs',{obligationIds});}
 catch(error){
  if(!(error instanceof LedgerFault)||!['NOT_FOUND','HANDOFF_BATCH_BYTE_BOUND','LEDGER_RESPONSE_BYTE_BOUND','JSON_COMPLEXITY_LIMIT'].includes(error.code))throw error;
  return Promise.allSettled(obligationIds.map(id=>readOwnerTransportExecutionHandoff(identity,id)));
 }
 keys(answer,['results']);
 if(!Array.isArray(answer.results)||answer.results.length!==obligationIds.length)fail('OWNER_HANDOFF_BATCH_INVALID');
 let checkpoint:Record<string,any>|undefined;
 return obligationIds.map((id,index):PromiseSettledResult<Record<string,any>>=>{
  const result=object(answer.results[index]);
  if(result.id!==id)fail('OWNER_HANDOFF_BATCH_INVALID');
  if(Object.hasOwn(result,'error')){
   keys(result,['id','error']);
   if(typeof result.error!=='string'||!/^[A-Z0-9_]{1,80}$/.test(result.error))fail('OWNER_HANDOFF_BATCH_INVALID');
   return {status:'rejected',reason:new LedgerFault(503,result.error)};
  }
  keys(result,['id','handoff','signature']);
  const value=verifyExecutionHandoff(route,identity,id,result),cut=object(value.handoff.checkpoint);
  if(checkpoint&&!same(checkpoint,cut))fail('OWNER_HANDOFF_BATCH_CHECKPOINT_MISMATCH');
  checkpoint=cut;
  return {status:'fulfilled',value};
 });
}

async function originalOwnerRequest(route:OwnerTransportRoute,envelope:OwnerDeliveryEnvelope,deadlineAt:number){
 const payload=structuredClone(envelope.payload);
 if(envelope.kind==='EVENT'){
  const event=object(payload.event),parents=new Map<string,any>();
  const causal=event.causalParents;if(!Array.isArray(causal)||causal.length>256||causal.some(id=>typeof id!=='string'))fail('OWNER_ORIGIN_PARENT_INVALID');
  const prepared=event.preparedParentRefs??[];if(!Array.isArray(prepared)||prepared.length>256||prepared.some(id=>typeof id!=='string'))fail('OWNER_ORIGIN_PARENT_INVALID');
  for(const id of new Set<string>([...causal,...prepared.filter((id:string)=>/^s[1-8]-event:/.test(id))])){
   const read=await request(route,'/events/'+encodeURIComponent(id),undefined,deadlineAt);const parentEvent=object(read.event);
   const receipt=verifyOwnerTransportReceipt(route,read.receipt,{kind:'EVENT',identity:id,event:parentEvent});
   if(causal.includes(id)&&parentEvent.episodeId!==event.episodeId||receipt.sealed&&!payload.sealed)fail('OWNER_ORIGIN_PARENT_SCOPE_INVALID');parents.set(id,receipt);
  }
  payload.parents=[...parents.values()];
 }
 return payload;
}

type DeliveryOptions={deadlineAt?:number;storedOrigin?:{kind:OwnerDeliveryEnvelope['kind'];identity:string;payload_digest:string}};

async function preparedDelivery(identity:OwnerTransportScope,envelope:OwnerDeliveryEnvelope,originSignature:string,options:DeliveryOptions){
 const route=await ownerTransportRoute(identity)??fail('OWNER_TRANSPORT_ROUTE_UNAVAILABLE');
 const preimage=encodeOrigin(envelope);
 // Ordinary storage is independently checked before opening the bearer file.
 const checked=checkOrigin(route,envelope,originSignature,preimage);
 if(options.storedOrigin)checkStoredOrigin(envelope,preimage,options.storedOrigin);
 const deadlineAt=operationDeadline(route,options);
 const {kind,identity:deliveryId,semanticOwner,tenantId,principalId,signedAt,originKeyId}=envelope;
 const originScope={semanticOwner,tenantId,principalId,signedAt,originKeyId};
 let payload:Record<string,any>|undefined,binding:ReceiptRequestBinding|undefined;
 let committedReference:PreparedReference|undefined,requestPreimage:CanonicalPreimageV1;
 if(kind==='REFERENCE'&&preimage.proof){
  const {encoded,refs}=preimage.proof;
  requestPreimage=encoded;
  binding={digest:encoded.digest(),descriptors:refs.map(ref=>ref.identity),
   rights:[...new Set(checked.rights)].sort(),sealed:envelope.payload.sealed===true,episodeId:null,parentCheckpoints:[]};
  committedReference=refs[0];
 }else{
  payload=await originalOwnerRequest(route,envelope,deadlineAt);
  requestPreimage=CanonicalPreimageV1.fromJson(payload,ownerByteFault());
  if(kind==='EVENT'){
   const rights=payload.event.rightsRefs??[payload.event.rightsRef];
   binding={digest:requestPreimage.digest(),descriptors:payload.references.map(({content,...ref}:Record<string,unknown>)=>ref),
    rights:[...new Set(rights)].sort(),sealed:payload.sealed===true,episodeId:payload.event.episodeId,
    parentCheckpoints:payload.parents.map((parent:any)=>parent.checkpointDigest)};
  }
 }
 // Re-read the signed route and enforce current scope, rights, revocation and
 // validity. An identical public key can reuse this operation's verified bytes.
 const current=await ownerTransportRoute(identity)??fail('OWNER_TRANSPORT_ROUTE_UNAVAILABLE');
 const currentSigner=currentOriginKey(current,originScope);
 if(currentSigner!==checked.signer&&!checked.encoded.verify(publicKey(currentSigner),checked.signed))fail('OWNER_ORIGIN_SIGNATURE_INVALID');
 checkOriginRights(current,checked.rights);
 return {route:current,kind,deliveryId,payload,binding,committedReference,requestPreimage,deadlineAt};
}

export async function deliverOwnerTransportIntent(identity:OwnerTransportScope,envelope:OwnerDeliveryEnvelope,originSignature:string,options:DeliveryOptions={}){
 const {route,kind,deliveryId,payload,binding,requestPreimage,deadlineAt}=await preparedDelivery(identity,envelope,originSignature,options);
 const response=await request(route,kind==='REFERENCE'?'/references':'/append',requestPreimage,deadlineAt);
 const receipt=verifyReceipt(route,response.receipt,{kind,identity:deliveryId,request:payload,semanticOwner:identity.semanticOwner,principalId:identity.principalId,...(kind==='EVENT'?{event:payload!.event}:{})},binding);
 return {receipt,requestDigest:requestPreimage.digest()};
}

/** Exhausting append attempts permits only retrieval of the original commitment. */
export async function recoverOwnerTransportIntent(identity:OwnerTransportScope,envelope:OwnerDeliveryEnvelope,originSignature:string,options:DeliveryOptions={}){
 const {route,kind,deliveryId,payload,binding,committedReference,requestPreimage,deadlineAt}=await preparedDelivery(identity,envelope,originSignature,options);
 const response=await request(route,(kind==='REFERENCE'?'/references/':'/events/')+encodeURIComponent(deliveryId),undefined,deadlineAt);
 const committed=kind==='REFERENCE'?response.reference:response.event;
 const matches=committedReference
  ?canonical(committed)===canonicalReference(committedReference)
  :same(committed,kind==='REFERENCE'?payload!.reference:payload!.event);
 if(!matches)fail('LEDGER_RECOVERY_CONTENT_PREIMAGE_INVALID');
 const receipt=verifyReceipt(route,response.receipt,{kind,identity:deliveryId,request:payload,semanticOwner:identity.semanticOwner,principalId:identity.principalId,...(kind==='EVENT'?{event:payload!.event}:{})},binding);
 return {receipt,requestDigest:requestPreimage.digest()};
}

function canonicalReference(reference:PreparedReference){
 return CanonicalPreimageV1.encode(reference.canonicalFields).text;
}

/** Locate only a specific supplier close, never list or return its contents.
 * The caller must resolve the returned descriptor again in its mandate cut. */
export async function discoverEconomicOwnerReference(identity:OwnerTransportScope,
    postingDigest:string,correctionDigest:string|null,principalId:string,rightsRef:string){
 try {
  if(identity.semanticOwner!=='S7'||!principalId||principalId===identity.principalId||!rightsRef)return null;
  const route=await ownerTransportRoute(identity,'CONSUMER');
  if(!route||!route.rightsRefs.includes(rightsRef))return null;
  const id='finance:'+ownerTransportHash([hex(postingDigest),correctionDigest===null?null:hex(correctionDigest)]);
  const deadline=Date.now()+route.requestTimeoutMs;
  const answer=await request(route,'/references/'+encodeURIComponent(id),undefined,deadline);
  const {reference,receipt}=verifiedReferenceReadback(route,id,answer);
  const expected={owner:'FINANCIAL_SOURCE',id,version:'supplier-exit-v1',contentDigest:hex(reference.contentDigest)};
  const {content,...descriptor}=reference;
  if(!same(descriptor,expected)||receipt.kind!=='REFERENCE'||receipt.semanticOwner!==expected.owner||
     receipt.principalId!==principalId||!receipt.rightsRefs.includes(rightsRef))return null;
  await checkCurrentSnapshotRoute(identity,route,deadline,'CONSUMER');
  return expected;
 } catch(error) {
  if(error instanceof LedgerFault)return null;
  throw error;
 }
}

export async function readOwnerTransportReference(identity:OwnerTransportScope,id:string){
 const route=await ownerTransportRoute(identity)??fail('OWNER_TRANSPORT_ROUTE_UNAVAILABLE');text(id);
 const answer=await request(route,'/references/'+encodeURIComponent(id));
 return verifiedReferenceReadback(route,id,answer);
}
function verifiedReferenceReadback(route:OwnerTransportRoute,id:string,answer:Record<string,any>,proof?:PreparedReference){
 const reference=object(answer.reference);
 return verifyReferenceBinding(route,id,reference,object(answer.receipt),proof?.preimage.bytes.digest()??referencePreimageDigest(reference as any));
}
function verifyReferenceBinding(route:OwnerTransportRoute,id:string,reference:Record<string,any>,rawReceipt:Record<string,any>,digest:string,receiptPreimage?:CanonicalPreimageV1){
 const receipt=verifyReceipt(route,rawReceipt,{kind:rawReceipt.kind,identity:rawReceipt.identity},undefined,receiptPreimage);
 const {content,...descriptor}=reference;
 if(reference.id!==id||digest!==reference.contentDigest||!Array.isArray(receipt.references)||!receipt.references.some((r:any)=>same(r,descriptor)))fail('LEDGER_REFERENCE_READBACK_INVALID');
 return {reference,receipt,executionAuthorityGranted:false as const,qualification:'AUTHENTICATED_CONTENT_AND_COMMITMENT_ONLY_NO_EFFECT_ADMISSION_OR_BUSINESS_TRUTH'};
}


const snapshotFields=['schema','nonce','ids','semanticOwner','tenantId','principalId','rightsRefs','sequence','checkpointDigest',
 'checkedAt','releaseId','verifierDigest','policyDigest','domain','results','executionAuthorityGranted','qualification'];

function snapshotRequest(ids:string[]){
 const requested=list(ids,2).map(id=>text(id));
 if(new Set(requested).size!==requested.length)fail('OWNER_REFERENCE_SNAPSHOT_IDS_INVALID');
 return {requested,nonce:randomBytes(32).toString('hex'),sentAt:Date.now()};
}
type SnapshotRequest=ReturnType<typeof snapshotRequest>;

function snapshotPin(route:OwnerTransportRoute,body:Record<string,any>){
 return route.ledger.acceptedReceipts.find(p=>p.releaseId===body.releaseId&&p.verifierDigest===body.verifierDigest&&p.policyDigest===body.policyDigest)
  ??fail('OWNER_REFERENCE_SNAPSHOT_RELEASE_UNADMITTED');
}
function checkSnapshotBinding(route:OwnerTransportRoute,body:Record<string,any>,{requested,nonce,sentAt}:SnapshotRequest,schema:string){
 if(body.schema!==schema||body.nonce!==nonce||!same(body.ids,requested)||!sameScope(body as OwnerTransportScope,route)
  ||!same(body.rightsRefs,[...route.rightsRefs].sort())||body.domain!==route.protectionDomain||body.executionAuthorityGranted!==false
  ||body.qualification!==REFERENCE_SNAPSHOT_QUALIFICATION
  ||!Array.isArray(body.results)||body.results.length!==requested.length)fail('OWNER_REFERENCE_SNAPSHOT_BINDING_INVALID');
 if(!Number.isSafeInteger(body.sequence)||body.sequence<0||body.sequence>100000
  ||(body.sequence===0?body.checkpointDigest!==null:!(/^[a-f0-9]{64}$/.test(body.checkpointDigest)))
  ||time(body.checkedAt)<sentAt-1000||time(body.checkedAt)>Date.now()+1000)fail('OWNER_REFERENCE_SNAPSHOT_HEAD_OR_TIME_INVALID');
}
function checkReceiptAtSnapshotHead(body:Record<string,any>,receipt:Record<string,any>){
 if(receipt.sequence>body.sequence||receipt.sequence===body.sequence&&receipt.checkpointDigest!==body.checkpointDigest)
  fail('OWNER_REFERENCE_SNAPSHOT_RECEIPT_HEAD_INVALID');
}
async function checkCurrentSnapshotRoute(identity:OwnerTransportScope,route:OwnerTransportRoute,deadlineAt:number,purpose:'OWNER'|'CONSUMER'='OWNER'){
 const current=await ownerTransportRoute(identity,purpose)??fail('OWNER_TRANSPORT_ROUTE_UNAVAILABLE');
 if(!same(current,route))fail('OWNER_REFERENCE_SNAPSHOT_ROUTE_CHANGED');
 if(bytesHash(await privateFile(current.tokenPath))!==current.tokenSha256)fail('OWNER_TRANSPORT_TOKEN_CHANGED');
 if(Date.now()>=deadlineAt)fail('OWNER_TRANSPORT_LEASE_DEADLINE_EXCEEDED');
}

function verifyV1ReferenceSnapshot(route:OwnerTransportRoute,answer:Record<string,any>,input:SnapshotRequest){
 keys(answer,['snapshot']);const snapshot=object(answer.snapshot),{signature:encoded,...body}=snapshot;
 keys(body,snapshotFields);
 const pin=snapshotPin(route,body);
 const evidence=(Array.isArray(body.results)&&body.results.length===input.requested.length)
  ?body.results.map((value:any)=>{
   if(value===null)return undefined;
   const row=object(value),reference=object(row.reference);
   // Verify the original signed form before interpreting an invalid reference.
   try{return prepareEvidenceReference(reference as EvidenceReference);}
   catch(error){if(!(error instanceof LedgerFault))throw error;return undefined;}
  }):undefined;
 const exact=CanonicalPreimageV1.encode(evidence?{...body,
  results:body.results.map((row:any,i:number)=>evidence[i]?{...row,reference:evidence[i]!.canonicalFields}:row)}:body);
 const signed=signature(encoded);
 exact.checkSignedWrapper('snapshot',encoded,ownerByteFault());
 if(!exact.verify(publicKey(pin.signerPublicKey),signed))fail('OWNER_REFERENCE_SNAPSHOT_SIGNATURE_INVALID');
 checkSnapshotBinding(route,body,input,'finnor.s6.reference-snapshot.v1');
 const results=body.results.map((value:any,index:number)=>{
  if(value===null)return null;
  const row=object(value);keys(row,['reference','receipt']);
  const accepted=verifiedReferenceReadback(route,input.requested[index]!,row,evidence?.[index]);
  checkReceiptAtSnapshotHead(body,accepted.receipt);
  return accepted;
 });
 return {snapshot,results,executionAuthorityGranted:false as const,qualification:REFERENCE_SNAPSHOT_QUALIFICATION};
}

/** Fresh signed absence and ordered content, from one complete S6 integrity pass. */
export async function readOwnerTransportReferenceSnapshot(identity:OwnerTransportScope,ids:string[]){
 const route=await ownerTransportRoute(identity)??fail('OWNER_TRANSPORT_ROUTE_UNAVAILABLE');
 const input=snapshotRequest(ids),deadlineAt=input.sentAt+route.requestTimeoutMs;
 const answer=await request(route,'/reference-snapshot',{ids:input.requested,nonce:input.nonce},deadlineAt,route.requestTimeoutMs,false);
 const verified=verifyV1ReferenceSnapshot(route,answer,input);
 await checkCurrentSnapshotRoute(identity,route,deadlineAt);
 return verified;
}

type CachedPreimage={
 key:string;
 result:ReturnType<typeof verifiedReferenceReadback>;
 footprint:{content:JsonFootprint;receipt:JsonFootprint};
};
const exactUtf8=new TextDecoder('utf-8',{fatal:true,ignoreBOM:true});
function frozenJson<T>(value:T):T{
 if(value&&typeof value==='object'&&!Object.isFrozen(value)){
  for(const child of Object.values(value))frozenJson(child);
  Object.freeze(value);
 }
 return value;
}

function verifyPreimageSlot(raw:unknown,id:string):ReferencePreimageSlot{
 const slot=object(raw);keys(slot,['reference','checkpointDigest','contentBytes','receiptBytes','receiptDigest','reused']);
 const ref=object(slot.reference);keys(ref,['id','owner','version','contentDigest'],['digestEncoding']);
 if(ref.id!==id||ref.digestEncoding!==undefined&&ref.digestEncoding!=='NATIVE_UTF8_SHA256_V1')fail('OWNER_REFERENCE_PREIMAGE_SLOT_INVALID');
 text(ref.owner);text(ref.version);hex(ref.contentDigest);hex(slot.checkpointDigest);hex(slot.receiptDigest);
 if(typeof slot.reused!=='boolean'||!Number.isSafeInteger(slot.contentBytes)||slot.contentBytes<0||slot.contentBytes>EVIDENCE_BYTE_LIMIT
  ||!Number.isSafeInteger(slot.receiptBytes)||slot.receiptBytes<1||slot.receiptBytes>EVIDENCE_BYTE_LIMIT)fail('OWNER_REFERENCE_PREIMAGE_SLOT_INVALID');
 return slot as unknown as ReferencePreimageSlot;
}

async function readPreimageFrames(response:Response,route:OwnerTransportRoute,input:SnapshotRequest,offered:ReadonlyArray<CachedPreimage|undefined>){
 const stream=response.body?.getReader()??fail('LEDGER_RESPONSE_UNAVAILABLE');
 let chunk:Uint8Array<ArrayBufferLike>=new Uint8Array(0),offset=0,total=0;
 async function next(){
  const part=await stream.read();
  if(part.done)return false;
  chunk=part.value;offset=0;total+=chunk.length;
  if(total>EVIDENCE_BYTE_LIMIT)fail('LEDGER_RESPONSE_BYTE_BOUND');
  return true;
 }
 async function bytes(count:number){
  if(count===0)return Buffer.alloc(0);
  while(offset===chunk.length){if(!await next())fail('OWNER_REFERENCE_PREIMAGE_TRUNCATED');}
  if(chunk.length-offset>=count){
   const value=Buffer.from(chunk.buffer,chunk.byteOffset+offset,count);offset+=count;return value;
  }
  const value=Buffer.allocUnsafe(count);
  for(let pos=0;pos<count;){
   const size=Math.min(count-pos,chunk.length-offset);
   value.set(chunk.subarray(offset,offset+size),pos);pos+=size;offset+=size;
   if(pos<count&&offset===chunk.length&&!await next())fail('OWNER_REFERENCE_PREIMAGE_TRUNCATED');
  }
  return value;
 }
 try{
  const length=(await bytes(4)).readUInt32BE();
  if(length===0||length>REFERENCE_PREIMAGE_HEADER_LIMIT)fail('OWNER_REFERENCE_PREIMAGE_HEADER_BOUND');
  const snapshot=object(JSON.parse(exactUtf8.decode(await bytes(length)))),{signature:encoded,...body}=snapshot;
  keys(body,snapshotFields);
  const pin=snapshotPin(route,body);
  if(!CanonicalPreimageV1.encode(body,ownerByteFault()).verify(publicKey(pin.signerPublicKey),signature(encoded)))fail('OWNER_REFERENCE_SNAPSHOT_SIGNATURE_INVALID');
  checkSnapshotBinding(route,body,input,REFERENCE_PREIMAGE_SCHEMA);
  const slots=body.results.map((raw:any,index:number)=>raw===null?null:verifyPreimageSlot(raw,input.requested[index]!));
  if(slots.reduce((n:number,slot:ReferencePreimageSlot|null)=>n+(slot&&!slot.reused?slot.contentBytes+slot.receiptBytes:0),length+4)>EVIDENCE_BYTE_LIMIT)
   fail('LEDGER_RESPONSE_BYTE_BOUND');
  const accepted:Array<CachedPreimage|null>=[];
  for(const [index,slot] of slots.entries()){
   if(!slot){accepted.push(null);continue;}
   const key=referencePreimageReuseKey(slot);
   if(slot.reused){
    const cached=offered[index];
    if(!cached||cached.key!==key)fail('OWNER_REFERENCE_PREIMAGE_REUSE_INVALID');
    checkReceiptAtSnapshotHead(body,cached.result.receipt);
    accepted.push(cached);continue;
   }
   const raw=await bytes(slot.contentBytes),receiptRaw=await bytes(slot.receiptBytes),digest=bytesHash(raw);
   if(digest!==slot.reference.contentDigest||bytesHash(receiptRaw)!==slot.receiptDigest)fail('OWNER_REFERENCE_PREIMAGE_BYTES_INVALID');
   const wire=exactUtf8.decode(raw),native=slot.reference.digestEncoding==='NATIVE_UTF8_SHA256_V1';
   const structured=native?null:CanonicalPreimageV1.parseExact(wire,true);
   const reference={...slot.reference,content:native?wire:structured!.value};
   const {value,preimage:encodedReceipt}=CanonicalPreimageV1.parseExact(exactUtf8.decode(receiptRaw),true),receipt=object(value);
   if(receipt.checkpointDigest!==slot.checkpointDigest)fail('OWNER_REFERENCE_PREIMAGE_RECEIPT_INVALID');
   const result=verifyReferenceBinding(route,input.requested[index]!,reference,receipt,digest,encodedReceipt);
   checkReceiptAtSnapshotHead(body,result.receipt);
   // Fatal UTF-8 decoding plus exact canonical equality binds the original
   // byte count. A native PG string is instead quoted inside the v1 envelope.
   const measured=structured?{nodes:structured.preimage.nodes,depth:structured.preimage.depth,byteLength:raw.length}
    :{nodes:1,depth:0,byteLength:Buffer.byteLength(JSON.stringify(wire))};
   accepted.push({key,result:frozenJson(result),footprint:{
    content:{nodes:measured.nodes,depth:measured.depth,byteLength:measured.byteLength},
    receipt:{nodes:encodedReceipt.nodes,depth:encodedReceipt.depth,byteLength:receiptRaw.length},
   }});
  }
  while(offset===chunk.length&&await next()){}
  if(offset!==chunk.length)fail('OWNER_REFERENCE_PREIMAGE_TRAILING_BYTES');
  checkReferenceSnapshotFootprint(body as unknown as ReferencePreimageManifest,accepted.map(row=>row?.footprint??null),ownerByteFault());
  return {snapshot,accepted};
 }finally{stream.releaseLock();}
}

/** A bounded, scope-local reader. It can retain two independently verified
 * immutable results. Every request still pins the fresh signed cut, current
 * route and token. Unsupported peers respond with the original V1 proof. */
export function createOwnerTransportReferenceReader(scope:OwnerTransportScope){
 const identity={...scope};
 let retained=new Map<string,CachedPreimage>(),previousRoute:string|undefined;
 return {
  async read(ids:string[]){
   const route=await ownerTransportRoute(identity)??fail('OWNER_TRANSPORT_ROUTE_UNAVAILABLE');
   const routeDigest=ownerTransportHash(route),input=snapshotRequest(ids),deadlineAt=input.sentAt+route.requestTimeoutMs;
   const offered=input.requested.map(id=>previousRoute===routeDigest?retained.get(id):undefined);
   const verified=await ledgerResponse(route,'/reference-snapshot',{ids:input.requested,nonce:input.nonce},deadlineAt,route.requestTimeoutMs,
    async response=>{
     if(response.ok&&response.headers.get('content-type')===REFERENCE_PREIMAGE_MEDIA_TYPE){
      const {snapshot,accepted}=await readPreimageFrames(response,route,input,offered);
      return {snapshot,results:accepted.map(row=>row?.result??null),accepted,format:'PREIMAGES_V2' as const,
       executionAuthorityGranted:false as const,qualification:REFERENCE_SNAPSHOT_QUALIFICATION};
     }
     return {...verifyV1ReferenceSnapshot(route,await ledgerJson(response,false),input),accepted:[],format:'SNAPSHOT_V1' as const};
    },{accept:REFERENCE_PREIMAGE_MEDIA_TYPE,[REFERENCE_PREIMAGE_REUSE_HEADER]:offered.map(entry=>entry?.key??'-').join(',')});
   await checkCurrentSnapshotRoute(identity,route,deadlineAt);
   retained=new Map(verified.accepted.flatMap(row=>row&&!row.result.receipt.sealed?[[row.result.reference.id,row] as const]:[]));
   previousRoute=routeDigest;
   const {accepted:_accepted,...result}=verified;
   return result;
  },
 };
}

/** Ordinary attenuated client. A fresh mechanical binding grants no effect. */
export async function verifyOwnerTransportCapabilityMethod(identity:OwnerTransportScope,input:{revisionRef:Record<string,any>;methodAdmission:{body:Record<string,any>;signature:string}}){
 if(identity.semanticOwner!=='S8')fail('CAPABILITY_METHOD_READER_OWNER_REQUIRED');
 const route=await ownerTransportRoute(identity,'CONSUMER')??fail('CAPABILITY_METHOD_READER_ROUTE_UNAVAILABLE');
 const claim=object(input.methodAdmission.body),nonce=randomBytes(32).toString('hex'),sentAt=Date.now();
 if(claim.tenantId!==identity.tenantId||claim.principalId!==identity.principalId||claim.domain!==route.protectionDomain||!route.rightsRefs.includes(claim.rightsRef)||claim.executionAuthorityGranted!==false||!same(claim.revisionRef,input.revisionRef))fail('CAPABILITY_METHOD_CLIENT_SCOPE_INVALID');
 const answer=await request(route,'/verify-capability-method',{...input,nonce});
 if(answer.status!=='MECHANICALLY_VERIFIED_METHOD_BINDING'||answer.executionAuthorityGranted!==false)fail('CAPABILITY_METHOD_RESPONSE_INVALID');
 const assessment=object(answer.assessment),{signature:encoded,...body}=assessment;
 keys(body,['schema','nonce','revisionRef','evaluationRef','admissionRef','methodClaimRef','payloadDigest','dependencyDigest','validityDomainDigest','resourceEnvelopeDigest','validUntil','executionAuthorityGranted','tenantId','principalId','checkedAt','checkpointDigest','releaseId','verifierDigest','policyDigest','domain','qualification']);
 const pin=route.ledger.acceptedReceipts.find(p=>p.releaseId===body.releaseId&&p.verifierDigest===body.verifierDigest&&p.policyDigest===body.policyDigest)??fail('CAPABILITY_METHOD_RELEASE_UNADMITTED');
 if(!verify(null,Buffer.from(canonical(body)),publicKey(pin.signerPublicKey),signature(encoded)))fail('CAPABILITY_METHOD_RESPONSE_SIGNATURE_INVALID');
 const claimRef={owner:'S8',id:'allocation-method-admission:'+ownerTransportHash(claim),version:'s8-s5-allocation-method-v1',contentDigest:ownerTransportHash(claim)};
 if(body.schema!=='finnor.s6.capability-method-verification.v1'||body.qualification!=='MECHANICAL_METHOD_BINDING_ONLY_NO_INTERVENTION_OR_SCIENTIFIC_VALUE_AUTHORITY'||body.nonce!==nonce||body.tenantId!==identity.tenantId||body.principalId!==identity.principalId||body.domain!==route.protectionDomain||body.executionAuthorityGranted!==false||!same(body.methodClaimRef,claimRef)||!['revisionRef','evaluationRef','admissionRef','payloadDigest','dependencyDigest','validityDomainDigest','resourceEnvelopeDigest','validUntil'].every(k=>same(body[k],claim[k])))fail('CAPABILITY_METHOD_RESPONSE_BINDING_INVALID');
 if(time(body.checkedAt)<sentAt-1000||time(body.checkedAt)>Date.now()+1000||time(body.validUntil)<=Date.now()||body.checkpointDigest!==null&&!/^[a-f0-9]{64}$/.test(body.checkpointDigest))fail('CAPABILITY_METHOD_RESPONSE_STALE');
 const current=await ownerTransportRoute(identity,'CONSUMER')??fail('CAPABILITY_METHOD_READER_ROUTE_UNAVAILABLE');
 if(!current.ledger.acceptedReceipts.some(p=>same(p,pin))||current.protectionDomain!==route.protectionDomain||current.ledger.endpoint!==route.ledger.endpoint||!current.rightsRefs.includes(claim.rightsRef))fail('CAPABILITY_METHOD_ROUTE_CHANGED');
 return {assessment,methodClaimRef:claimRef,protectionDomain:current.protectionDomain,executionAuthorityGranted:false as const,qualification:'FRESH_AUTHENTICATED_MECHANICAL_METHOD_BINDING_ONLY'};
}

/** Authenticated semantic-owner read, including the exact accepted event preimage. */
export async function readOwnerTransportEvent(identity:OwnerTransportScope,id:string){
 const route=await ownerTransportRoute(identity)??fail('OWNER_TRANSPORT_ROUTE_UNAVAILABLE');text(id);
 const answer=await request(route,'/events/'+encodeURIComponent(id)),event=object(answer.event);
 const receipt=verifyOwnerTransportReceipt(route,answer.receipt,{kind:'EVENT',identity:id,semanticOwner:event.semanticOwner,principalId:event.principalId,event});
 const {eventId,...body}=event;
 if(eventId!==id||event.tenantId!==identity.tenantId||event.principalId!==identity.principalId||eventId!==event.semanticOwner.toLowerCase()+'-event:'+ownerTransportHash(body))fail('LEDGER_EVENT_READBACK_PREIMAGE_INVALID');
 // S1 authenticates a view and S2 may authenticate a protocol/compute revision.
 // Their accepted full event preimage is already bound by the pinned receipt;
 // a detail digest belongs to the distinct S3–S6 typed contracts.
 if(['S3','S4','S5','S6'].includes(event.semanticOwner)&&ownerTransportHash(event.detail)!==event.contentDigest)fail('LEDGER_EVENT_READBACK_PREIMAGE_INVALID');
 return {event,receipt,qualification:'AUTHENTICATED_EXACT_EVENT_AND_PROTECTED_COMMITMENT'};
}

/** Ordinary delivery can only invoke the fixed protected route; provider secrets
 * remain in the broker. Independently read the returned accepted event afterward. */
export async function dispatchOwnerTransportRequest(identity:OwnerTransportScope,input:{request:Record<string,any>;authorization:Record<string,any>;delivery?:Record<string,any>},reconcile=false){
 if(identity.semanticOwner!=='S6')fail('DISPATCH_SEMANTIC_OWNER_REQUIRED');
 const transport=await ownerTransportRoute(identity)??fail('OWNER_TRANSPORT_ROUTE_UNAVAILABLE');
 const answer=await request(transport,reconcile?'/reconcile':'/dispatch',input,Date.now()+GOVERNED_DISPATCH_RESPONSE_MS,GOVERNED_DISPATCH_RESPONSE_MS);
 if(!['VERIFIED','UNRESOLVED'].includes(answer.status)||!answer.receipt?.identity)fail('DISPATCH_RESPONSE_INVALID');
 const accepted=await readOwnerTransportEvent(identity,answer.receipt.identity),detail=accepted.event.detail;
 if(!same(accepted.receipt,answer.receipt)||accepted.receipt.protectedExecution!==true||accepted.receipt.semanticOwner!=='S6'||detail?.schema!=='finnor.s6.protected-execution.v1'||!same(detail.obligationRef,input.request.ir?.obligationRef)||!same(detail.requestRef,input.request.ref)||!same(detail.effectRef,input.request.ir?.effectRef))fail('DISPATCH_PROTECTED_EVENT_BINDING_INVALID');
 if(answer.status==='VERIFIED'&&(accepted.event.type!=='VERIFICATION'||detail.status!=='VERIFIED'||detail.memberCount!==input.request.ir?.members?.length))fail('DISPATCH_SETTLEMENT_NOT_ESTABLISHED');
 return {status:answer.status as 'VERIFIED'|'UNRESOLVED',receipt:accepted.receipt,...(answer.status==='VERIFIED'?{settlement:detail}: {responsibilityRetained:true,automaticMutationRetry:false}),semanticReplay:answer.semanticReplay===true,qualification:'PROTECTED_EXACT_EXECUTION_EVENT_CURRENT_ADMITTED_RELEASE_DOMAIN'};
}

/** An immutable foreign owner preimage, resolved through pinned S6 signatures.
 * Authentication proves content/issuer only, never the truth of its claims. */
export async function resolveEconomicOwnerReference(identity:OwnerTransportScope,expected:{owner:string;id:string;version:string;contentDigest:string},options:{rightsRef?:string;purpose?:'OWNER'|'CONSUMER';principalId?:string;allowedPrincipalIds?:string[]}={}){
 if(!['S7','S8'].includes(identity.semanticOwner))fail('ECONOMIC_READER_SCOPE_INVALID');
 const route=await ownerTransportRoute(identity,options.purpose??'CONSUMER')??fail('ECONOMIC_READER_ROUTE_UNAVAILABLE');
 text(expected.id);hex(expected.contentDigest);
 const answer=await request(route,'/references/'+encodeURIComponent(expected.id)),reference=object(answer.reference);
 const receipt=verifyOwnerTransportReceipt(route,answer.receipt,{kind:answer.receipt.kind,identity:answer.receipt.identity,semanticOwner:expected.owner,...(!options.allowedPrincipalIds?{principalId:options.principalId??identity.principalId}:{})});
 if(options.allowedPrincipalIds&&!options.allowedPrincipalIds.includes(receipt.principalId))fail('ECONOMIC_SOURCE_ISSUER_BINDING_INVALID');
 const {content,...descriptor}=reference;
 if(!same(descriptor,expected)||referencePreimageDigest(reference as any)!==expected.contentDigest||!receipt.references.some((r:any)=>same(r,descriptor))||options.rightsRef&&!receipt.rightsRefs.includes(options.rightsRef))fail('ECONOMIC_SOURCE_BINDING_INVALID');
 return {reference,receipt,protectionDomain:route.protectionDomain,executionAuthorityGranted:false as const,qualification:'AUTHENTICATED_ISSUER_AND_IMMUTABLE_CONTENT_ONLY_NOT_CAUSAL_TRUTH'};
}

import {createHash,randomUUID} from 'node:crypto';
import {readFileSync} from 'node:fs';
import {setImmediate as yieldTurn} from 'node:timers/promises';
import {readFile,readdir} from 'node:fs/promises';
import {resolve,dirname} from 'node:path';
import {fileURLToPath} from 'node:url';
import type {PoolClient} from 'pg';
import type {EvidenceDerivation,EvidenceHandle} from '@finnor/shared-types';
import type {PeMutationContext,PeWorldRootRef} from '../types';
import {loadEnterpriseBeliefView} from '../enterprise-beliefs';
import {principal,unavailable,tx,authorize,assertDependencies} from '../owner-context';
export {principal,unavailable,tx,authorize,revisions,sameRevisions,assertDependencies} from '../owner-context';
export function stable(value:unknown):string{if(value===null||typeof value!=='object')return JSON.stringify(value);if(Array.isArray(value))return '['+value.map(stable).join(',')+']';return '{'+Object.entries(value as Record<string,unknown>).filter(([,v])=>v!==undefined).sort(([a],[b])=>a.localeCompare(b)).map(([k,v])=>JSON.stringify(k)+':'+stable(v)).join(',')+'}';}
export const sha=(value:unknown)=>createHash('sha256').update(typeof value==='string'||Buffer.isBuffer(value)?value:stable(value)).digest('hex');
const base=resolve(dirname(fileURLToPath(import.meta.url)),'../../../../..');
export const CODE_FILES=['contracts.ts','store.ts','exact.ts','operators.ts','sources.ts','documents.ts','documents-parser.ts','vision-ocr.m','backend.ts','native-child.mts','checks.ts','api.ts','worker.ts','consumer.ts'].map(p=>'finnor-os/packages/private-equity/src/evidence-execution/'+p).concat(['finnor-os/packages/shared-types/src/evidence-execution.ts','finnor-os/packages/private-equity/src/enterprise-beliefs.ts','finnor-os/packages/private-equity/src/world-state.ts','finnor-os/packages/authority/src/index.ts','finnor-os/packages/private-equity/src/underwriting-repository.ts','finnor-os/packages/underwriting/src/types.ts','finnor-os/packages/underwriting/src/compiler.ts','finnor-os/packages/underwriting/src/executor.ts','finnor-os/packages/underwriting/src/decimal.ts','finnor-os/packages/underwriting/src/canonical.ts','finnor-os/packages/spreadsheet-ir/src/formula.ts','finnor-os/apps/api/app/api/company-brain/[operation]/route.ts','finnor-os/packages/db/compute-governor.ts','finnor-os/packages/db/compute-contract.ts','finnor-os/apps/worker/src/queue.ts','finnor-os/packages/ooxml/src/index.ts','finnor-os/packages/spreadsheet-ir/src/index.ts','finnor-os/packages/artifacts/src/service.ts','package-lock.json','finnor-os/package-lock.json']);
CODE_FILES.push('finnor-os/packages/source-custody/index.cjs');
CODE_FILES.push(...['r2_check.py','r2_complete.py','r2_supervise.py'].map(name=>'finnor-os/packages/epistemic-runtime/python/'+name));
CODE_FILES.push(...['coalition-programmes','allocations','obligations','policies'].map(name=>'finnor-os/apps/api/app/api/'+name+'/[operation]/route.ts'));
async function productionFiles(directory:string):Promise<string[]>{const found:string[]=[];for(const entry of await readdir(resolve(base,directory),{withFileTypes:true})){if(entry.name==='node_modules'||entry.name.startsWith('.'))continue;const path=directory+'/'+entry.name;if(entry.isDirectory())found.push(...await productionFiles(path));else if(/\.(?:ts|mts|m|sql)$/.test(entry.name)&&!entry.name.includes('.test.')||entry.name==='package.json')found.push(path);}return found;}
export async function currentCodeIdentity(){const paths=[...new Set([...CODE_FILES,...await productionFiles('finnor-os/packages')])].sort();const files:Array<{path:string;sha256:string}>=[];
 // Re-read every byte on every cut. Keep small local reads together, yielding
 // between batches so lease heartbeats and abort timers can run during a scan.
 for(let offset=0;offset<paths.length;offset+=16){
  if(offset)await yieldTurn();
  for(const path of paths.slice(offset,offset+16)){
   files.push({path,sha256:sha(readFileSync(resolve(base,path)))});
  }
 }
 return {digest:sha({files,node:process.version,platform:process.platform,arch:process.arch}),files,node:process.version};}
// Pinned on actual module load, compared with current source before publication.
const loadedIdentity=currentCodeIdentity();
export async function codeIdentity(){const pinned=await loadedIdentity;if(pinned.digest!==(await currentCodeIdentity()).digest)throw Error('LOADED_RUNTIME_SOURCE_IDENTITY_CHANGED');return pinned;}
/** Real catalog identity, separate from source identity. Data corrections do not
 * change this fingerprint; column/index/trigger/policy changes do. */
export async function schemaIdentity(ctx:PeMutationContext,client?:PoolClient){const read=async(c:PoolClient)=>{const rows=(await c.query(`SELECT c.relname,c.relrowsecurity,c.relforcerowsecurity,c.relacl::text privileges,
 (SELECT jsonb_agg(jsonb_build_array(a.attname,format_type(a.atttypid,a.atttypmod),a.attnotnull) ORDER BY a.attnum) FROM pg_attribute a WHERE a.attrelid=c.oid AND a.attnum>0 AND NOT a.attisdropped) columns,
 (SELECT jsonb_agg(pg_get_indexdef(i.indexrelid) ORDER BY i.indexrelid::regclass::text) FROM pg_index i WHERE i.indrelid=c.oid) indexes,
 (SELECT jsonb_agg(jsonb_build_array(t.tgname,pg_get_triggerdef(t.oid),pg_get_functiondef(t.tgfoid)) ORDER BY t.tgname) FROM pg_trigger t WHERE t.tgrelid=c.oid AND NOT t.tgisinternal) triggers,
 (SELECT jsonb_agg(jsonb_build_array(p.polname,pg_get_expr(p.polqual,p.polrelid),pg_get_expr(p.polwithcheck,p.polrelid)) ORDER BY p.polname) FROM pg_policy p WHERE p.polrelid=c.oid) policies
 FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='finnor_os' AND c.relkind='r' ORDER BY c.relname`)).rows;return sha(rows);};return client?read(client):tx(ctx,read,true);}
export interface QueryRow {id:string;tenant_id:string;principal_id:string;root:PeWorldRootRef;work_id:string;work_input_id:string;work_input_digest:string;generation:number;status:string;derivation_id:string|null;request:import('@finnor/shared-types').EvidenceRequest;active_claim_token:string|null;active_claim_fence:number|null}
export async function query(ctx:PeMutationContext,id:string,lock=false,client?:PoolClient):Promise<QueryRow>{const action=async(c:PoolClient)=>{const r=(await c.query<QueryRow>('SELECT * FROM finnor_os.p4_queries WHERE tenant_id=$1 AND principal_id=$2 AND id=$3'+(lock?' FOR UPDATE':''),[ctx.auth.tenantId,principal(ctx),id])).rows[0];if(!r)throw unavailable();return r;};return client?action(client):tx(ctx,action,true);}
export async function event(ctx:PeMutationContext,queryId:string,attemptId:string,kind:string,body:unknown,client?:PoolClient){const action=(c:PoolClient)=>c.query('INSERT INTO finnor_os.p4_attempt_events(tenant_id,principal_id,query_id,attempt_id,kind,body) VALUES($1,$2,$3,$4,$5,$6::jsonb)',[ctx.auth.tenantId,principal(ctx),queryId,attemptId,kind,stable(body)]);return client?action(client):tx(ctx,action);}
export async function storedDerivation(ctx:PeMutationContext,id:string,client?:PoolClient):Promise<EvidenceDerivation>{const read=async(c:PoolClient)=>{const row=(await c.query<{body:EvidenceDerivation;digest:string}>('SELECT body,digest FROM finnor_os.p4_derivations WHERE tenant_id=$1 AND principal_id=$2 AND id=$3',[ctx.auth.tenantId,principal(ctx),id])).rows[0];if(!row)throw unavailable();if(sha(row.body)!==row.digest)throw Error('IMMUTABLE_DERIVATION_DIGEST_MISMATCH');return row.body;};return client?read(client):tx(ctx,read,true);}
export async function authorizeEvidenceHandles(ctx:PeMutationContext,handles:EvidenceHandle[],client?:PoolClient):Promise<void>{
 const seen=new Set<string>();
 async function check(entries:EvidenceHandle[],depth:number):Promise<void>{
  if(depth>16)throw unavailable();
  for(const handle of entries){
   if(handle.tenantId!==ctx.auth.tenantId||handle.principalId!==principal(ctx))throw unavailable();
   const source=handle.source,root=handle.root as PeWorldRootRef;
   await authorize(ctx,root,[],[],client);
   if(source.kind!=='derivation'){
    const subject=source.subject as PeWorldRootRef;
    const resources=source.kind==='artifact'?[{type:'document',id:source.documentId}]:
      source.kind==='model'?handle.dependencies.flatMap(({key})=>{
        const [kind,type,id]=key.split(':');
        return kind==='canonical'&&type&&id?[{type,id}]:[];
      }):[];
    if(source.kind==='model'){
     const read=async(c:PoolClient)=>(await c.query<{work_id:string|null}>(
       'SELECT work_id::text FROM finnor_os.underwriting_runs WHERE tenant_id=$1 AND id=$2 AND model_version_id=$3',
       [ctx.auth.tenantId,source.runId,source.modelVersionId])).rows[0];
     const run=client?await read(client):await tx(ctx,read,true);
     if(!run)throw unavailable();
     if(run.work_id)resources.push({type:'work',id:run.work_id});
    }
    await authorize(ctx,subject,resources,[],client);
    try{await loadEnterpriseBeliefView(ctx,{root:subject,validAt:handle.validAt,knowledgeAt:handle.knowledgeAt},
      {client,recordExperience:false});}catch{throw unavailable();}
   }
   for(const key of handle.dependencies.map(d=>d.key)){
    if(!key.startsWith('derivation:'))continue;
    const id=key.slice('derivation:'.length);
    if(seen.has(id))continue;
    if(seen.size>=64)throw unavailable();
    seen.add(id);
    const parent=await storedDerivation(ctx,id,client);
    await authorize(ctx,parent.beliefView.root as PeWorldRootRef,[{type:'work',id:parent.work.id}],[],client);
    await check(parent.sourceHandles,depth+1);
   }
  }
 }
 await check(handles,0);
}
export async function authorizeDerivationSources(ctx:PeMutationContext,d:EvidenceDerivation,client?:PoolClient){
 await authorize(ctx,d.beliefView.root as PeWorldRootRef,[{type:'work',id:d.work.id}],[],client);
 await authorizeEvidenceHandles(ctx,d.sourceHandles,client);
}
export function assertUnexpiredSources(d:EvidenceDerivation,now=Date.now()):void{
 if(d.sourceHandles.some(h=>!(Date.parse(h.expiresAt)>now)))throw Error('SOURCE_HANDLE_EXPIRED');
}
export async function recheckSourceDerivations(d:EvidenceDerivation,readParent:(id:string)=>Promise<unknown>){
 const parents=new Set<string>();
 for(const {source,dependencies} of d.sourceHandles){
  if(source.kind==='derivation')parents.add(source.derivationId);
  if(source.kind==='model'){
   const basis=dependencies.filter(dep=>dep.key.startsWith('derivation:'));
   if(!basis.length)throw Error('SOURCE_DERIVATION_LINEAGE_UNAVAILABLE');
   for(const dep of basis)parents.add(dep.key.slice('derivation:'.length));
  }
 }
 for(const id of parents)await readParent(id);
}
export async function currentDerivation(ctx:PeMutationContext,id:string,client?:PoolClient):Promise<EvidenceDerivation>{
 return readCurrentDerivation(ctx,id,new Map(),new Set(),client);
}
async function readCurrentDerivation(ctx:PeMutationContext,id:string,checked:Map<string,EvidenceDerivation>,visiting:Set<string>,client?:PoolClient):Promise<EvidenceDerivation>{
 const prior=checked.get(id);if(prior)return prior;
 if(visiting.has(id)||visiting.size+checked.size>=64)throw Error('SOURCE_DERIVATION_LINEAGE_UNAVAILABLE');
 visiting.add(id);
 const d=await storedDerivation(ctx,id,client);await authorizeDerivationSources(ctx,d,client);assertUnexpiredSources(d);
 await recheckSourceDerivations(d,parent=>readCurrentDerivation(ctx,parent,checked,visiting,client));
 if(d.witnesses.some(w=>w.sourceKind==='image')){const binary=process.env.FINNOR_P4_OCR_BINARY,expected=process.env.FINNOR_P4_OCR_SHA256;if(!binary||!expected||sha(await readFile(binary))!==expected||d.witnesses.some(w=>w.sourceKind==='image'&&!w.modulePath.includes('AppleVision:binary:'+expected)))throw Error('DERIVATION_OCR_RUNTIME_CHANGED');}
 const q=await query(ctx,d.queryId,false,client);if(q.derivation_id!==id||q.status!=='TESTED'||d.status!=='TESTED'||!d.result)throw Error('DERIVATION_NOT_CURRENT_COMPLETE_TESTED');if(d.code.digest!==(await codeIdentity()).digest)throw Error('DERIVATION_RUNTIME_CHANGED');if(d.code.schemaDigest!==await schemaIdentity(ctx,client))throw Error('DERIVATION_SCHEMA_CHANGED');await assertDependencies(ctx,d.invalidationKeys,client);
 await authorizeDerivationSources(ctx,d,client);assertUnexpiredSources(d);
 visiting.delete(id);checked.set(id,d);return d;
}
export const newId=()=>randomUUID();

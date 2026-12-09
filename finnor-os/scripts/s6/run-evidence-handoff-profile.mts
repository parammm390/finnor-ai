/** Paired bounded replay of the actual S1 publisher, outbox, S6 and a read-only S8 process. */
import assert from 'node:assert/strict';
import {createHash,createPrivateKey,createPublicKey,generateKeyPairSync,randomBytes,randomUUID,sign,verify} from 'node:crypto';
import {execFileSync,fork,spawn,type ChildProcess} from 'node:child_process';
import {createServer,type Server} from 'node:http';
import {once} from 'node:events';
import {createRequire} from 'node:module';
import {cp,readFile,mkdir,writeFile} from 'node:fs/promises';
import {resolve,dirname,join} from 'node:path';
import {fileURLToPath} from 'node:url';
import pg from 'pg';
import type * as OwnerTransport from '../../packages/governed-execution/src/owner-transport.js';
import {Session} from 'node:inspector/promises';

const compareKeys=new Intl.Collator().compare;
// Independent implementation of the persisted S6 JSON wire ordering.
function canonical(value:any):string{
 if(value===null||typeof value!=='object')return JSON.stringify(value);
 if(Array.isArray(value))return '['+value.map(canonical).join(',')+']';
 const keys=Object.keys(value).sort(compareKeys);
 return '{'+keys.map(key=>JSON.stringify(key)+':'+canonical(value[key])).join(',')+'}';
}
const digest=(bytes:string|Buffer)=>createHash('sha256').update(bytes).digest('hex');
const hash=(value:unknown)=>digest(canonical(value));
const pem=(key:ReturnType<typeof generateKeyPairSync>['publicKey'])=>key.export({format:'pem',type:'spki'}).toString();
const keypair=()=>generateKeyPairSync('ed25519');
const signature=(value:unknown,key:ReturnType<typeof keypair>['privateKey'])=>sign(null,Buffer.from(canonical(value)),key).toString('base64');
const json=async(path:string,data:unknown)=>writeFile(path,JSON.stringify(data),{mode:0o600});
const sourcePath=resolve('packages/governed-execution/src');
const dbUrl=(env:string)=>{const url=new URL(process.env[env]!);assert.equal(url.hostname,'127.0.0.1');return url.toString();};
type Cut={tenantId:string;principalId:string;root:{entityType:'external_organization';entityId:string};validAt:string;knowledgeAt:string;
 rights:string;owners:string[];viewId:string;nativeId:string;nativeEntityId:string;nativeVersion:string;claimCount:number};
const workerScope=(cut:Cut,semanticOwner:string)=>({semanticOwner,tenantId:cut.tenantId,principalId:cut.principalId});
const viewAt=async(cut:Omit<Cut,'viewId'|'nativeId'|'nativeEntityId'|'nativeVersion'|'claimCount'|'rights'|'owners'>,recordExperience:boolean)=>{
 const {loadEnterpriseBeliefView}=await import('../../packages/private-equity/src/enterprise-beliefs.js');
 const ctx={auth:{tenantId:cut.tenantId,userId:cut.principalId,employeeId:cut.principalId,role:'owner' as const},commandId:randomUUID()};
 return loadEnterpriseBeliefView(ctx,{root:cut.root,validAt:cut.validAt,knowledgeAt:cut.knowledgeAt},{recordExperience:recordExperience?undefined:false});
};
const closeDatabase=async()=>{const {closePool}=await import('../../packages/db/tenant-transaction.js');await closePool();};
const self=fileURLToPath(import.meta.url);
const work=process.argv[2];
async function profile<T>(role:string,fn:()=>Promise<T>){
 const session=process.env.FINNOR_EVIDENCE_V8==='1'?new Session():null;
 if(session){session.connect();await session.post('Profiler.enable');await session.post('Profiler.start');}
 const cpu=process.cpuUsage(),start=performance.now();
 const value=await fn();
 const used=process.cpuUsage(cpu),wallMs=performance.now()-start;
 if(session){
  const recorded=await session.post('Profiler.stop');session.disconnect();
  await json(join(process.env.FINNOR_EVIDENCE_RUN!,role+'.cpuprofile'),recorded.profile);
 }
 return {value,cpuUs:used.user+used.system,wallMs};
}

if(work==='seed'){
 // The upstream owner fixture provides real native observations and ordinary ACLs.
 // Freeze the same snapshot cut once. Replay never regenerates or substitutes it.
 const out=resolve(process.argv[3]!);
 const admin=new pg.Client({connectionString:dbUrl('FINNOR_S6_ADMIN_DATABASE_URL')});await admin.connect();
 const selector=process.env.FINNOR_EVIDENCE_ROOT;
 const row=(await admin.query(`SELECT o.tenant_id,u.id AS principal,o.id AS root,
  to_char(clock_timestamp() AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS cut
  FROM finnor_os.external_organizations o JOIN finnor_os.users u ON u.tenant_id=o.tenant_id AND u.role='owner' AND u.status='active'
  WHERE ($1::uuid IS NULL OR o.id=$1) AND o.organization_key LIKE 's6-obligation-%' ORDER BY o.id LIMIT 1`,[selector??null])).rows[0];
 assert(row,'Run the existing native obligation fixture first');
 const input={tenantId:row.tenant_id,principalId:row.principal,root:{entityType:'external_organization' as const,entityId:row.root},validAt:row.cut,knowledgeAt:row.cut};
 const view=await viewAt(input,false);
 const claim=view.claims.find(c=>c.ownerRef.entityType==='pe_metric_observation'&&c.exactSnapshotJson);
 assert(claim?.exactSnapshotJson);
 const version=claim.ownerRef.revisionId.split(':').at(-1)!;
 const native=(await admin.query(`SELECT snapshot::text AS exact,snapshot_hash FROM finnor_os.canonical_entity_versions
  WHERE tenant_id=$1 AND entity_type='pe_metric_observation' AND entity_id=$2 AND entity_version=$3`,
 [input.tenantId,claim.ownerRef.id,version])).rows[0];
 assert.equal(native.exact,claim.exactSnapshotJson);assert.equal(digest(native.exact),native.snapshot_hash);assert.equal(native.snapshot_hash,claim.ownerRef.contentDigest);
 // This is the frozen projection that enqueueNativeBelief sends as the canonical reference.
 const {schema,semanticOwner,interpretationVersion,tenantId,principalId,root,validAt,knowledgeAt,sourceCuts,claims,contradictions,coverage,dependencyDigest,resolution}=view;
 const {evaluatedAt:_evaluatedAt,...rights}=view.rights;
 const viewContent={schema,semanticOwner,interpretationVersion,tenantId,principalId,root,validAt,knowledgeAt,rights,sourceCuts,claims,contradictions,coverage,dependencyDigest,resolution};
 const normalized=JSON.parse(JSON.stringify(viewContent));
 assert.equal(hash(normalized),view.contentDigest);
 const cut:Cut={...input,rights:rights.ref,owners:[...new Set([...claims.map(c=>c.ownerRef.owner),'S1','S8'])],
  viewId:view.id,nativeId:claim.ownerRef.revisionId,nativeEntityId:claim.ownerRef.id,nativeVersion:version,claimCount:claims.length};
 await mkdir(out,{recursive:true,mode:0o700});
 await json(join(out,'cut.json'),cut);
 await writeFile(join(out,'native-preimage.json'),native.exact,{mode:0o600});
 await writeFile(join(out,'canonical-preimage.json'),canonical(normalized),{mode:0o600});
 await admin.end();await closeDatabase();
}else if(work==='source'||work==='delivery'||work==='readback'){
 const out=process.env.FINNOR_EVIDENCE_RUN!;
 const cut:Cut=JSON.parse(await readFile(join(process.env.FINNOR_EVIDENCE_FIXTURE!,'cut.json'),'utf8'));
 process.send!('ready');
 await new Promise<void>(done=>process.once('message',()=>done()));
 try{
  const result=await profile(work,async()=>{
   if(work==='source'){
    const view=await viewAt(cut,true);
    assert.equal(view.id,cut.viewId);assert.equal(view.claims.length,cut.claimCount);
    assert.equal(view.experience.appendAuthorityGranted,false);
    return {viewId:view.id,eventId:view.experience.event.eventId};
   }
   if(work==='delivery'){
    const {deliverOwnerTransportBatch}=await import('../../packages/governed-execution/src/owner-delivery-store.js');
    const rounds=[];
    for(const semanticOwner of [...cut.owners.filter(o=>o!=='S1'&&o!=='S8'),'S1']){
     const result=await deliverOwnerTransportBatch(workerScope(cut,semanticOwner),{limit:32});
     assert.deepEqual(result.failures,[]);assert.equal(result.accepted,result.inspected);
     rounds.push(result);
    }
    return {accepted:rounds.reduce((sum,row)=>sum+row.accepted,0)};
   }
   const late:number[]=[],latency:number[]=[],scope=workerScope(cut,'S8'),ids=[cut.nativeId,cut.viewId];
   const ownerTransport=await import('../../packages/governed-execution/src/owner-transport.js');
   const compact=process.env.FINNOR_EVIDENCE_REFERENCE_PROTOCOL==='preimages';
   const reader=compact?ownerTransport.createOwnerTransportReferenceReader(scope):null;
   let last:Awaited<ReturnType<typeof OwnerTransport.readOwnerTransportReferenceSnapshot>>|undefined;
   let reusedFrames=0,contentBytes=0,receiptBytes=0;
   const reads=Number(process.env.FINNOR_EVIDENCE_READS??'1');
   for(let i=0;i<reads;i++){
    const start=performance.now();
    last=reader?await reader.read(ids):await ownerTransport.readOwnerTransportReferenceSnapshot(scope,ids);
    assert.equal(last.executionAuthorityGranted,false);
    assert(last.results[0]&&last.results[1]);
    latency.push(performance.now()-start);
    if(latency.at(-1)!>=5000)late.push(i);
    if(compact){
     assert.equal(last.snapshot.schema,'finnor.s6.reference-preimage-snapshot.v2');
     for(const row of last.snapshot.results){
      assert(row);
      if(row.reused)reusedFrames+=2;
      else{contentBytes+=row.contentBytes;receiptBytes+=row.receiptBytes;}
     }
    }
   }
   return {last,reads,late,latency,compact,reusedFrames,contentBytes,receiptBytes};
  });
  await json(join(out,work+'.json'),result);
  if(work!=='readback')await closeDatabase();
  process.disconnect!();
 }catch(error){console.error(error);if(work!=='readback')await closeDatabase();process.disconnect!();process.exitCode=1;}
}else{
 assert.equal(work,'run');
 const fixture=resolve(process.argv[3]!),out=resolve(process.argv[4]!);
 const cut:Cut=JSON.parse(await readFile(join(fixture,'cut.json'),'utf8'));
 await mkdir(out,{recursive:true,mode:0o700});
 const custody=join(out,'private');await mkdir(custody,{mode:0o700});
 const historicalRoot=process.env.FINNOR_EVIDENCE_HISTORICAL_RUN;
 const historical=historicalRoot?JSON.parse(await readFile(join(historicalRoot,'results.json'),'utf8')):null;
 const historyPrivate=historicalRoot?join(historicalRoot,'private'):null;
 async function resumeKey(file:string){
  if(!historyPrivate)return keypair();
  const privateKey=createPrivateKey(await readFile(join(historyPrivate,file)));
  return {privateKey,publicKey:createPublicKey(privateKey)};
 }
 const reviewer=keypair(),signer=await resumeKey('ledger.pem'),witness=await resumeKey('witness.pem');
 if(historyPrivate)for(const entry of ['protected','content','witness-head.json']){
  await cp(join(historyPrivate,entry),join(custody,entry),{recursive:true,errorOnExist:true,force:false});
 }
 const origins=new Map(cut.owners.map(owner=>[owner,{token:randomBytes(32).toString('hex'),key:keypair()}]));
 const after=new Date(Date.now()-1000).toISOString(),until=new Date(Date.now()+3600000).toISOString();
 const writeSecret=async(name:string,value:Buffer|string)=>{const path=join(custody,name);await writeFile(path,value,{mode:0o600});return path;};
 const ledgerKey=await writeSecret('ledger.pem',signer.privateKey.export({format:'pem',type:'pkcs8'}));
 const witnessKey=await writeSecret('witness.pem',witness.privateKey.export({format:'pem',type:'pkcs8'}));
 const mode=await writeSecret('mode.json','{"mode":"NORMAL"}');
 const witnessConfig=join(custody,'witness.json'),config=join(custody,'ledger.json');
 await json(witnessConfig,{ledgerId:'evidence-profile',headPath:join(custody,'witness-head.json'),
  transcriptPath:join(custody,'witness-transcript.jsonl'),modePath:mode,signerPath:witnessKey,
  signerDigest:hash(pem(signer.publicKey)),ledgerPublicKey:pem(signer.publicKey)});
 const children:ChildProcess[]=[];
 const interrupt=process.env.FINNOR_EVIDENCE_INTERRUPT==='1';
 assert(!interrupt||!historical,'Fault replay requires a fresh ledger and original outbox');
 let barrier:Server|undefined;
 let recovery:unknown=null;
 async function boot(path:string,args:string[],env:Record<string,string>={}){
  const child=spawn(process.execPath,['--import=tsx',...(process.env.FINNOR_EVIDENCE_V8==='1'?['--cpu-prof','--cpu-prof-dir='+out]:[]),path,...args],{
   env:{PATH:process.env.PATH,...env},stdio:['ignore','pipe','inherit']});
  children.push(child);
  return new Promise<{child:ChildProcess;endpoint:string}>((yes,no)=>{
   const timer=setTimeout(()=>no(new Error('Fixture boot deadline')),10000);
   let log='';child.stdout!.on('data',chunk=>{
    log+=chunk;for(const line of log.split('\n'))try{
     const row=JSON.parse(line);if(row.status==='READY'){clearTimeout(timer);yes({child,endpoint:'http://127.0.0.1:'+row.port});}
    }catch{}
   });
   child.once('exit',code=>{clearTimeout(timer);no(new Error('Fixture boot exit '+code));});
  });
 }
 const dbPid=Number(process.env.FINNOR_EVIDENCE_POSTGRES_PID);assert(Number.isSafeInteger(dbPid)&&dbPid>1);
 type Meter={cpuUs:number;rssBytes:number;footprintBytes:number;readBytes:number;writeBytes:number;logicalWrites:number};
 const meter=(...pids:number[]):Meter[]=>{
  const samples:Meter[]=JSON.parse(execFileSync(process.env.FINNOR_EVIDENCE_PYTHON??'python3',
   [join(import.meta.dirname,'process-accounting.py'),...pids.map(String)],{encoding:'utf8'}));
  assert(samples.every(sample=>sample.rssBytes>0),'Measured process must share the local profiling namespace');
  return samples;
 };
 try{
  const witnessProc=await boot('scripts/s6/monotonic-witness-fixture.mts',[witnessConfig]);
  const ledgerOwners=cut.owners.map(owner=>({...workerScope(cut,owner),owner,tokenHash:digest(origins.get(owner)!.token),
   rightsRefs:[cut.rights],append:owner!=='S8',read:true,sealedRead:false,sealedAppend:false}));
  const policy={schema:'finnor.s6.ledger-policy.v1',domain:'DISPOSABLE_TEST_AUTHORITY',signerPublicKey:pem(signer.publicKey),
   maxEntries:256,owners:ledgerOwners,witness:{schema:'finnor.s6.monotonic-witness-binding.v1',ledgerId:'evidence-profile',
    endpoint:witnessProc.endpoint,publicKey:pem(witness.publicKey),timeoutMs:5000}};
  const fsExt=dirname(createRequire(import.meta.url).resolve('fs-ext/package.json'));
  const sourcePaths=['ledger.ts','ledger-server.mts','protocol.ts','request-verifier.ts','adapter-contract.ts'].map(name=>join(sourcePath,name))
   .concat(['fs-ext.js','build/Release/fs_ext.node','package.json'].map(file=>join(fsExt,file)));
  const sources=await Promise.all(sourcePaths.map(async path=>({path,sha256:digest(await readFile(path))})));
  const historicalPins=historical?[historical.ledgerPin]:[];
 const release={schema:'finnor.s6.ledger-release.v2',releaseId:historical?'evidence-profile-history-v1':'evidence-profile-v1',
  ...(historical?{compatibleHistory:historicalPins.map(({signerPublicKey:_signer,...pin})=>pin)}:{}),runtime:{node:process.version,nodeAbi:process.versions.modules,
   platform:process.platform,arch:process.arch},sourceDigests:sources,validUntil:until,policyDigest:hash(policy)};
  await json(config,{policy,release:{...release,signature:signature(release,reviewer.privateKey)},signerPath:ledgerKey,
   protectedDirectory:join(custody,'protected'),contentDirectory:join(custody,'content'),port:0});
  const ledger=await boot(join(sourcePath,'ledger-server.mts'),[],{FINNOR_S6_LEDGER_CONFIG:config,FINNOR_S6_LEDGER_RELEASE_ROOT:pem(reviewer.publicKey)});
  const pin={signerPublicKey:pem(signer.publicKey),releaseId:release.releaseId,verifierDigest:hash(sources),policyDigest:hash(policy)};
  let faultResolve!:(value:{receipt:Record<string,any>;requestDigest:string})=>void;
  let faultReject!:(error:unknown)=>void;
  const fault=new Promise<{receipt:Record<string,any>;requestDigest:string}>((yes,no)=>{faultResolve=yes;faultReject=no;});
  let endpoint=ledger.endpoint;
  if(interrupt){
   let held=false;
   barrier=createServer(async(req,res)=>{
    try{
     const chunks:Buffer[]=[];let size=0;
     for await(const chunk of req){size+=chunk.length;assert(size<=8*1024*1024);chunks.push(chunk);}
     const body=Buffer.concat(chunks,size),path=req.url??'';
     assert(path.startsWith('/')&&!path.startsWith('//'));
     const response=await fetch(ledger.endpoint+path,{method:req.method,headers:{
      authorization:req.headers.authorization??'', 'content-type':'application/json',
      ...(typeof req.headers.accept==='string'?{accept:req.headers.accept}:{}),
      ...(typeof req.headers['x-finnor-reference-preimages']==='string'?
       {'x-finnor-reference-preimages':req.headers['x-finnor-reference-preimages']}:{}),
     },...(size?{body}:{}),signal:AbortSignal.timeout(5000),redirect:'error'});
     const bytes=Buffer.from(await response.arrayBuffer());
     if(!held&&path==='/references'&&response.ok){
      const requested=JSON.parse(body.toString());
      if([requested.reference,...(requested.relatedReferences??[])].some(row=>row.id===cut.nativeId)){
       held=true;
       const {receipt}=JSON.parse(bytes.toString());
       faultResolve({receipt,requestDigest:digest(body)});
       return;
      }
     }
     res.writeHead(response.status,{'content-type':response.headers.get('content-type')??'application/json'});res.end(bytes);
    }catch(error){if(!held)faultReject(error);res.destroy();}
   });
   barrier.listen(0,'127.0.0.1');await once(barrier,'listening');
   const address=barrier.address();assert(address&&typeof address!=='string');
   endpoint='http://127.0.0.1:'+address.port;
  }
  const routes=await Promise.all(cut.owners.map(async(owner,i)=>{
   const data=origins.get(owner)!;
   return {...workerScope(cut,owner),rightsRefs:[cut.rights],originKeys:[{id:'original-owner',publicKey:pem(data.key.publicKey),validAfter:after,validUntil:until,revoked:false}],
    ...(owner==='S8'?{}:{originSigner:{keyId:'original-owner',path:await writeSecret('origin-'+i+'.pem',data.key.privateKey.export({format:'pem',type:'pkcs8'}))}}),
    tokenPath:await writeSecret('token-'+i,data.token),tokenSha256:digest(data.token),ledger:{endpoint,acceptedReceipts:[pin,...historicalPins]},
    requestTimeoutMs:5000,leaseMs:10000};
  }));
  const routePath=join(custody,'routes.json'),routePolicy={schema:'finnor.s6.owner-transport-policy.v1',domain:policy.domain,validAfter:after,validUntil:until,routes};
  await json(routePath,{policy:routePolicy,signature:signature(routePolicy,reviewer.privateKey)});
  const stages=historical?['readback'] as const:['source','delivery','readback'] as const;
  async function startWorker(role:typeof stages[number]){
   const child=fork(self,[role],{execArgv:['--import=tsx'],env:{...process.env,
    FINNOR_EVIDENCE_RUN:out,FINNOR_EVIDENCE_FIXTURE:fixture,FINNOR_S6_OWNER_TRANSPORT_CONFIG:routePath,
    FINNOR_S6_OWNER_TRANSPORT_ROOT:pem(reviewer.publicKey),DATABASE_URL:dbUrl('DATABASE_URL')},stdio:['ignore','ignore','inherit','ipc']});
   children.push(child);
   await new Promise<void>((yes,no)=>{child.once('message',()=>yes());child.once('exit',code=>no(new Error(role+' boot '+code)));});
   return child;
  }
  const workers=await Promise.all(stages.map(startWorker));
  async function recoverInterruptedDelivery(child:ChildProcess){
   const exited=once(child,'exit');
   child.send('start');
   const accepted=await Promise.race([fault,exited.then(()=>{throw Error('Outbox worker left before unacknowledged custody');})]);
   const admin=new pg.Client({connectionString:dbUrl('FINNOR_S6_ADMIN_DATABASE_URL')});await admin.connect();
   const state=async()=>(await admin.query(`SELECT o.identity,o.signature,o.payload_digest,s.status,s.attempts,s.receipt,
    s.lease_until::text AS lease,ceil(1000*extract(epoch FROM s.lease_until-clock_timestamp()))::int AS remaining_ms
    FROM finnor_os.s6_owner_delivery_origins o JOIN finnor_os.s6_owner_delivery_states s
    USING(tenant_id,principal_id,semantic_owner,kind,identity)
    WHERE o.tenant_id=$1 AND o.identity=$2`,[cut.tenantId,accepted.receipt.identity])).rows[0];
   try{
    const claimed=await state();
    assert.equal(claimed.status,'CLAIMED');assert.equal(claimed.receipt,null);
    assert.equal(accepted.requestDigest,accepted.receipt.requestDigest);
    assert.equal(child.kill('SIGKILL'),true);
    const [code,signal]=await exited;assert.equal(code,null);assert.equal(signal,'SIGKILL');
    const pending=await state();assert.equal(pending.status,'CLAIMED');assert.equal(pending.lease,claimed.lease);
    assert(pending.remaining_ms>=0&&pending.remaining_ms<=10000);
    await new Promise<void>(done=>setTimeout(done,pending.remaining_ms+25));
    const successor=await startWorker('delivery'),finished=once(successor,'exit');successor.send('start');
    assert.deepEqual(await finished,[0,null]);
    const recovered=await state();
    assert.equal(recovered.status,'ACCEPTED');assert.equal(recovered.attempts,claimed.attempts+1);
    assert.equal(recovered.signature,claimed.signature);assert.equal(recovered.payload_digest,claimed.payload_digest);
    assert.deepEqual(recovered.receipt,accepted.receipt);
    recovery={killedPid:child.pid,successorPid:successor.pid,signal,claimed,recovered,originalReceipt:accepted.receipt};
    await json(join(out,'interruption.json'),recovery);
   }finally{await admin.end();}
  }
  const meters=()=>meter(dbPid,ledger.child.pid!,witnessProc.child.pid!);
  const parentStart=process.cpuUsage();
  const timings=[];
  for(const [index,role] of stages.entries()){
   const child=workers[index]!,before=meters();
   if(interrupt&&role==='delivery')await recoverInterruptedDelivery(child);
   else await new Promise<void>((yes,no)=>{child.once('exit',code=>code===0?yes():no(new Error(role+' exited '+code)));child.send('start');});
   const after=meters(),stage=JSON.parse(await readFile(join(out,role+'.json'),'utf8'));
   timings.push({role,cpuUs:stage.cpuUs,wallMs:stage.wallMs,postgresCpuUs:after[0]!.cpuUs-before[0]!.cpuUs,
    ledgerCpuUs:after[1]!.cpuUs-before[1]!.cpuUs,witnessCpuUs:after[2]!.cpuUs-before[2]!.cpuUs,
    before,after});
  }
  const validationStart=process.cpuUsage();
  const validationBefore=meters();
  const reader=JSON.parse(await readFile(join(out,'readback.json'),'utf8'));
  assert.equal(reader.value.late.length,0);
  if(historical){
   const recovered=reader.value.last.results.map((result:any)=>result.receipt);
   assert.deepEqual(recovered,historical.proof.map((entry:any)=>entry.receipt));
   for(const [i,result] of reader.value.last.results.entries()){
    const preimage=await readFile(join(fixture,i===0?'native-preimage.json':'canonical-preimage.json'),'utf8');
    assert.equal(i===0?result.reference.content:canonical(result.reference.content),preimage);
   }
   assert.equal(digest(await readFile(join(custody,'protected','commitments.jsonl'))),
    digest(await readFile(join(historyPrivate!,'protected','commitments.jsonl'))));
   await json(join(out,'results.json'),{historicalRelease:historical.ledgerPin,currentRelease:pin,
    readback:reader.value.last,exactOriginalReceipts:true,journalUnchanged:true});
  }else{
  const admin=new pg.Client({connectionString:dbUrl('FINNOR_S6_ADMIN_DATABASE_URL')});await admin.connect();
  const seen=(await admin.query(`SELECT o.envelope,o.signature,o.payload_digest,s.status,s.receipt
   FROM finnor_os.s6_owner_delivery_origins o JOIN finnor_os.s6_owner_delivery_states s
   USING(tenant_id,principal_id,semantic_owner,kind,identity) WHERE o.tenant_id=$1 ORDER BY (s.receipt->>'sequence')::integer`,[cut.tenantId])).rows;
  await admin.end();assert(seen.length>0);assert(seen.every(row=>row.status==='ACCEPTED'));
  const originals=await Promise.all(seen.map(async(origin,i)=>{
   const receipt=origin.receipt,ownerKey=origins.get(origin.envelope.semanticOwner)!.key.publicKey;
   assert.equal(hash(origin.envelope.payload),origin.payload_digest);
   assert(verify(null,Buffer.from(canonical(origin.envelope)),ownerKey,Buffer.from(origin.signature,'base64')));
   const {signature:receiptSignature,...body}=receipt,{checkpointDigest,...checkpoint}=body;
   assert.equal(receipt.sequence,i+1);
   assert.equal(receipt.previousCheckpoint,i?seen[i-1]!.receipt.checkpointDigest:null);
   assert.equal(hash(checkpoint),checkpointDigest);
   assert(verify(null,Buffer.from(canonical(body)),signer.publicKey,Buffer.from(receiptSignature,'base64')));
   const stored=await readFile(join(custody,'content',receipt.contentFile));
   const expectedRequest={...origin.envelope.payload};
   if(origin.envelope.kind==='EVENT'){
    const event=origin.envelope.payload.event;
    const parentIds=new Set<string>([...event.causalParents,...(event.preparedParentRefs??[]).filter((id:string)=>/^s[1-8]-event:/.test(id))]);
    expectedRequest.parents=[...parentIds].map(id=>{
     const parent=seen.slice(0,i).find(row=>row.receipt.eventId===id);assert(parent);return parent.receipt;
    });
    assert.deepEqual(receipt.parentCheckpoints,expectedRequest.parents.map((parent:any)=>parent.checkpointDigest));
   }
   assert.equal(digest(stored),receipt.storedDigest);assert.equal(stored.toString(),canonical(expectedRequest));
   assert.equal(digest(stored),receipt.requestDigest);
   assert.equal(receipt.protectedExecution,false);
   return {receipt,originPublicKey:pem(ownerKey),originSignature:origin.signature,originEnvelope:origin.envelope};
  }));
  const proof=await Promise.all(reader.value.last.results.map(async(result:any,i:number)=>{
   const {reference,receipt}=result;
   const origin=originals.find(row=>row.receipt.identity===receipt.identity);assert(origin);
   const preimage=await readFile(join(fixture,i===0?'native-preimage.json':'canonical-preimage.json'),'utf8');
   assert.equal(i===0?reference.content:canonical(reference.content),preimage);
   assert.equal(digest(preimage),reference.contentDigest);
   assert.deepEqual(origin.receipt,receipt);
   const {content:_content,...identity}=reference;
   return {identity,preimageBytes:Buffer.byteLength(preimage),preimageDigest:digest(preimage),...origin,verified:true};
  }));
  const {signature:snapshotSignature,...snapshot}=reader.value.last.snapshot;
  assert(verify(null,Buffer.from(canonical(snapshot)),signer.publicKey,Buffer.from(snapshotSignature,'base64')));
  if(reader.value.compact){
   for(const [index,slot] of snapshot.results.entries()){
    const item=proof[index]!;
    assert.deepEqual(slot.reference,item.identity);
    assert.equal(slot.receiptDigest,hash(item.receipt));
    assert.equal(slot.contentBytes,item.preimageBytes);
    assert.equal(slot.checkpointDigest,item.receipt.checkpointDigest);
   }
  }
  const validationAfter=meters(),validationCpu=process.cpuUsage(validationStart),inclusiveParentCpu=process.cpuUsage(parentStart);
  await json(join(out,'results.json'),{node:process.version,platform:process.platform,cut,timings,proof,ledgerPin:pin,
   independentValidation:{cpuUs:validationCpu.user+validationCpu.system,before:validationBefore,after:validationAfter},
   parentStageAndValidationCpuUs:inclusiveParentCpu.user+inclusiveParentCpu.system,
   signedSnapshot:reader.value.last.snapshot,reads:reader.value.reads,readbackLatencyMs:reader.value.latency,
   transport:{compact:reader.value.compact,reusedFrames:reader.value.reusedFrames,contentBytes:reader.value.contentBytes,
    receiptBytes:reader.value.receiptBytes},
   completedOrigins:seen.length,orderedReceipts:seen.map(row=>row.receipt),originals,recovery,sources});
  }
 }finally{
  if(barrier){barrier.closeAllConnections();await new Promise<void>(done=>barrier!.close(()=>done()));}
  await Promise.all(children.map(async child=>{
   if(child.exitCode!==null||child.signalCode!==null)return;
   await new Promise<void>(done=>{const timer=setTimeout(()=>child.kill('SIGKILL'),2000);child.once('exit',()=>{clearTimeout(timer);done();});child.kill('SIGTERM');});
  }));
 }
}

import { createServer } from 'node:http';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { ExperienceLedger, LedgerFault } from './ledger.js';
import { EVIDENCE_BYTE_LIMIT, REFERENCE_PREIMAGE_MEDIA_TYPE, REFERENCE_PREIMAGE_REUSE_HEADER } from './protocol.js';
const configPath=process.env.FINNOR_S6_LEDGER_CONFIG;
if(!configPath)throw new Error('MISSING_EXTERNAL_LEDGER_CONFIG');
const ledger=await ExperienceLedger.open(configPath,process.env.FINNOR_S6_LEDGER_RELEASE_ROOT??'');
// Port is an ordinary transport setting; authority is independently release-bound.
const {readFile}=await import('node:fs/promises');
const config=JSON.parse(await readFile(configPath,'utf8'));
const broker=config.dispatchConfigPath?await (await import('./dispatch-broker.js')).GovernedDispatchBroker.open(ledger,config.dispatchConfigPath,process.env.FINNOR_S6_DISPATCH_RELEASE_ROOT??''):null;
const server=createServer(async(req,res)=>{
 try{
  const header=req.headers.authorization;const owner=ledger.authenticate(typeof header==='string'&&header.startsWith('Bearer ')?header.slice(7):'');
  const path=new URL(req.url??'/', 'http://127.0.0.1').pathname;
  let answer:unknown;
  if(req.method==='GET'&&path==='/health')answer=await ledger.health(owner);
  else if(req.method==='GET'&&path.startsWith('/events/'))answer=await ledger.read(owner,decodeURIComponent(path.slice(8)));
  else if(req.method==='GET'&&path.startsWith('/references/'))answer=await ledger.readReference(owner,decodeURIComponent(path.slice(12)));
  else if(req.method==='GET'&&path.startsWith('/execution-handoff/'))answer=await ledger.readExecutionHandoff(owner,decodeURIComponent(path.slice(19)));
  else if(req.method==='POST'&&['/append','/references','/reference-snapshot','/execution-handoffs','/verify-request','/dispatch','/reconcile','/takeover'].includes(path)){
   let length=0;const chunks:Buffer[]=[];for await(const raw of req){const chunk:Buffer=raw;length+=chunk.length;if(length>EVIDENCE_BYTE_LIMIT)throw new LedgerFault(413,'REQUEST_BYTE_LIMIT');chunks.push(chunk);}
   let input:unknown;try{input=JSON.parse((chunks.length===1?chunks[0]!:Buffer.concat(chunks,length)).toString());}catch{throw new LedgerFault(400,'INVALID_JSON');}
   if(path==='/takeover'){if(!broker)throw new LedgerFault(503,'PROTECTED_DISPATCH_UNADMITTED');answer=await broker.takeover(owner,input);}
   else if(path==='/dispatch'||path==='/reconcile'){if(!broker)throw new LedgerFault(503,'PROTECTED_DISPATCH_UNADMITTED');answer=await broker.execute(owner,input,path==='/reconcile');}
   else if(path==='/reference-snapshot'){
    if(req.headers.accept===REFERENCE_PREIMAGE_MEDIA_TYPE){
     const offer=req.headers[REFERENCE_PREIMAGE_REUSE_HEADER];
     if(Array.isArray(offer))throw new LedgerFault(400,'REFERENCE_PREIMAGE_OFFER_INVALID');
     const frames=await ledger.readReferencePreimages(owner,input,offer);
     if(frames){
      res.writeHead(200,{'content-type':REFERENCE_PREIMAGE_MEDIA_TYPE,'cache-control':'no-store',
       'content-length':frames.reduce((total,frame)=>total+frame.length,0)});
      if(frames.length===1)res.end(frames[0]);
      else await pipeline(Readable.from(frames,{objectMode:false}),res);
      return;
     }
    }
    answer=await ledger.readReferenceSnapshot(owner,input);
   }
   else if(path==='/execution-handoffs')answer=await ledger.readExecutionHandoffs(owner,input);
   else answer=path==='/append'?await ledger.append(owner,input):path==='/references'?await ledger.registerReference(owner,input):await ledger.verifyRequest(owner,input);
  }else throw new LedgerFault(404,'NOT_FOUND');
  res.writeHead(200,{'content-type':'application/json','cache-control':'no-store'});res.end(JSON.stringify(answer));
 }catch(error){
  if(res.headersSent){res.destroy();return;}
  const known=error instanceof LedgerFault;
  if(!known){
   // Classify operational failures without exposing messages, stacks or data.
   const diagnostic=error instanceof Error?error as Error&{code?:unknown}:null;
   const code=typeof diagnostic?.code==='string'&&['ENOSPC','EDQUOT','EACCES','EPERM','EMFILE','ENFILE','EIO','ENOENT','ESTALE','EBUSY','EINVAL','EROFS','EFBIG','ENAMETOOLONG','ERR_OUT_OF_RANGE','ERR_INVALID_ARG_TYPE'].includes(diagnostic.code)?diagnostic.code:'UNCLASSIFIED';
   const name=diagnostic&&['Error','TypeError','RangeError','SyntaxError','ReferenceError'].includes(diagnostic.name)?diagnostic.name:'OTHER';
   console.error(JSON.stringify({event:'S6_REQUEST_UNAVAILABLE',name,code}));
  }
  res.writeHead(known?error.status:503,{'content-type':'application/json','cache-control':'no-store'});res.end(JSON.stringify({error:known?error.code:'LEDGER_UNAVAILABLE'}));
 }
});
server.requestTimeout=30000;server.headersTimeout=10000;server.keepAliveTimeout=5000;server.maxConnections=256;
await new Promise<void>(done=>server.listen(config.port??0,'127.0.0.1',done));
console.log(JSON.stringify({status:'READY',port:(server.address() as any).port,domain:config.policy.domain,qualification:'Protection requires independently admitted OS/key/monotonic-state substrate'}));
let closing=false;for(const signal of ['SIGTERM','SIGINT'] as const)process.on(signal,()=>{if(closing)return;closing=true;server.close(()=>{void ledger.close().then(()=>process.exit(0),()=>process.exit(1));});});

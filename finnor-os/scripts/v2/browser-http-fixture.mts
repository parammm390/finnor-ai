/** Synthetic auth only; every business response comes from its actual owner route. */
import {createServer,type Server} from 'node:http';
import {pipeline} from 'node:stream/promises';
import {createHmac,randomBytes,randomUUID,timingSafeEqual} from 'node:crypto';
import {readdir} from 'node:fs/promises';
import {resolve,join} from 'node:path';
import {pathToFileURL} from 'node:url';
import {createRequire} from 'node:module';
import type pg from 'pg';

interface RecordedTransport {
 apiPort:number;
 authPort:number;
 secret:Buffer;
 issuedAt:number;
 sessions:Record<string,string>;
 users:Array<{id:string;email:string}>;
 admit(request:{method:string; target:string; headers:Headers; body:string}):void;
 loadRoute?(path:string):Promise<Record<string,unknown>>;
}

export async function browserHttpFixture(admin:pg.Client|undefined,tenant:string,actor:string,otherActor:string,transport?:RecordedTransport){
 const secret=transport?.secret??randomBytes(32),apiDirectory=resolve(import.meta.dirname,'../../apps/api/app/api');
 if(!transport&&!admin)throw Error('ACTUAL_DISPOSABLE_AUTH_USER_REQUIRED');
 const users=transport?.users??(await admin!.query<{id:string;email:string}>('SELECT id,email FROM finnor_os.users WHERE tenant_id=$1 AND id=ANY($2::uuid[])',[tenant,[actor,otherActor]])).rows;
 const observed={userRequests:0,signatureRefusals:0,refreshRequests:0,apiRequests:[] as Array<{operation:string;status:number}>};
 const {NextRequest}=createRequire(import.meta.url)('next/server') as typeof import('next/server');
 let authOrigin='';
 const userBody=(u:{id:string;email:string})=>({id:u.id,email:u.email,aud:'authenticated',role:'authenticated',app_metadata:{},user_metadata:{},created_at:new Date().toISOString()});
 let issued=0;const sessions=new Map(users.map(u=>[u.id,transport?.sessions[u.id]??randomUUID()]));
 const issue=(id:string,lifetime=1800,sessionId=sessions.get(id))=>{
  const user=users.find(u=>u.id===id);if(!user)throw Error('ACTUAL_DISPOSABLE_AUTH_USER_REQUIRED');
  const encode=(v:unknown)=>Buffer.from(JSON.stringify(v)).toString('base64url'),now=Math.floor((transport?.issuedAt??Date.now())/1000);
  const body=encode({alg:'HS256',typ:'JWT'})+'.'+encode({sub:id,email:user.email,aud:'authenticated',role:'authenticated',iat:now,exp:now+lifetime,session_id:sessionId,session_revision:++issued,iss:authOrigin+'/auth/v1'});
  return body+'.'+createHmac('sha256',secret).update(body).digest('base64url');
 };
 const verify=(authorization:unknown)=>{
  const [h,p,s]=String(authorization??'').replace(/^Bearer /,'').split('.');if(!h||!p||!s)throw Error('INVALID_SYNTHETIC_TOKEN');
  const actual=Buffer.from(s,'base64url'),expected=createHmac('sha256',secret).update(h+'.'+p).digest();
  if(actual.length!==expected.length||!timingSafeEqual(actual,expected))throw Error('INVALID_SYNTHETIC_SIGNATURE');
  const claims=JSON.parse(Buffer.from(p,'base64url').toString()),user=users.find(u=>u.id===claims.sub);
  if(!user||claims.exp<=Date.now()/1000)throw Error('INVALID_SYNTHETIC_USER');return user;
 };
 const auth=createServer(async(req,res)=>{
  const origin=String(req.headers.origin??'');if(/^http:\/\/127\.0\.0\.1:\d+$/.test(origin))res.setHeader('access-control-allow-origin',origin);
  res.setHeader('access-control-allow-headers','authorization,apikey,content-type,x-client-info,x-supabase-api-version');
  res.setHeader('access-control-allow-methods','GET,POST,OPTIONS');res.setHeader('content-type','application/json');
  if(req.method==='OPTIONS'){res.writeHead(204);res.end();return;}
  try{
   const url=new URL(req.url??'/','http://127.0.0.1');
   if(url.pathname==='/auth/v1/token'&&req.method==='POST'&&['password','refresh_token'].includes(url.searchParams.get('grant_type')??'')){
    let bytes='';for await(const chunk of req){bytes+=chunk;if(bytes.length>4096)throw Error('AUTH_INPUT_BOUND');}
    const input=JSON.parse(bytes),refresh=url.searchParams.get('grant_type')==='refresh_token',user=refresh?users.find(u=>input.refresh_token==='disposable-local-refresh-'+u.id):users.find(u=>u.email===input.email);
    // This public dummy input has no meaning or validity outside the owned fixture.
    if(!user||!refresh&&input.password!=='local-disposable-no-authority')throw Error('INVALID_SYNTHETIC_LOGIN');
    if(refresh)observed.refreshRequests++;
    res.end(JSON.stringify({access_token:issue(user.id,90),token_type:'bearer',expires_in:90,expires_at:Math.floor(Date.now()/1000)+90,refresh_token:'disposable-local-refresh-'+user.id,user:userBody(user)}));return;
   }
   if(url.pathname==='/auth/v1/user'){observed.userRequests++;res.end(JSON.stringify(userBody(verify(req.headers.authorization))));return;}
   if(url.pathname==='/auth/v1/logout'&&req.method==='POST'){verify(req.headers.authorization);res.writeHead(204);res.end();return;}
   res.writeHead(404);res.end('{}');
  }catch{observed.signatureRefusals++;res.writeHead(401);res.end('{"msg":"Invalid disposable auth"}');}
 });
 async function listen(server:Server,port=0){
  await new Promise<void>((yes,no)=>{server.once('error',no);server.listen(port,'127.0.0.1',yes);});
  const address=server.address();if(!address||typeof address==='string')throw Error('OWNED_LOOPBACK_PORT_REQUIRED');return 'http://127.0.0.1:'+address.port;
 }
 authOrigin=await listen(auth,transport?.authPort);
 const prior=Object.fromEntries(['AUTH_DEV_BYPASS','SUPABASE_URL','SUPABASE_SERVICE_ROLE_KEY','RATE_LIMIT_PER_MINUTE','RATE_LIMIT_IP_PER_MINUTE'].map(k=>[k,process.env[k]]));
 process.env.AUTH_DEV_BYPASS='0';process.env.SUPABASE_URL=authOrigin;process.env.SUPABASE_SERVICE_ROLE_KEY='disposable-local-service-not-live';
 process.env.RATE_LIMIT_PER_MINUTE='100000';process.env.RATE_LIMIT_IP_PER_MINUTE='100000';
 const paths=(await readdir(apiDirectory,{recursive:true})).filter(p=>p==='route.ts'||p.endsWith('/route.ts')).map(file=>({
  file,segments:file.split('/').slice(0,-1),
 })).sort((a,b)=>a.segments.filter(s=>s.startsWith('[')).length-b.segments.filter(s=>s.startsWith('[')).length);
 const api=createServer(async(req,res)=>{
  try{
   const url=new URL(req.url??'/','http://127.0.0.1'),segments=url.pathname.split('/').filter(Boolean).slice(1);
   if(!url.pathname.startsWith('/api/')||segments.some(s=>!/^[a-zA-Z0-9_-]+$/.test(s))){res.writeHead(404);res.end('{}');return;}
   const route=paths.find(r=>{
    const catchAll=r.segments.at(-1)?.startsWith('[...');
    if(catchAll ? segments.length<r.segments.length : segments.length!==r.segments.length)return false;
    return r.segments.every((s,i)=>s.startsWith('[')||s===segments[i]);
   });
   if(!route){res.writeHead(404);res.end('{}');return;}
   const params:Record<string,string|string[]>={};
   route.segments.forEach((s,i)=>{
    if(s.startsWith('[...'))params[s.slice(4,-1)]=segments.slice(i);
    else if(s.startsWith('['))params[s.slice(1,-1)]=segments[i]!;
   });
   const chunks:Buffer[]=[];let size=0;
   for await(const chunk of req){
    const bytes=Buffer.from(chunk);size+=bytes.length;
    if(size>1048576)throw Error('OWNED_REQUEST_BOUND');
    chunks.push(bytes);
   }
   const bytes=Buffer.concat(chunks,size);
   const body=transport?new TextDecoder('utf-8',{fatal:true,ignoreBOM:true}).decode(bytes):bytes.toString();
   const headers=new Headers();for(const [key,value]of Object.entries(req.headers))if(typeof value==='string')headers.set(key,value);
   transport?.admit({method:req.method??'GET',target:req.url??'/',headers,body});
   const implementation=transport?.loadRoute
    ?await transport.loadRoute(route.file)
    :await import(pathToFileURL(join(apiDirectory,route.file)).href);
   const handler=implementation[req.method??'GET'];
   if(typeof handler!=='function'){res.writeHead(405);res.end('{}');return;}
   const disconnected=new AbortController();
   res.once("close",()=>{if(!res.writableFinished)disconnected.abort()});
   const result:Response=await handler(new NextRequest(url,{method:req.method,headers,signal:disconnected.signal,...(body?{body:!transport && headers.get("content-type")==="application/octet-stream" ? bytes : body}:{})}),{params:Promise.resolve(params)});
   const responseHeaders: Record<string, string> = {'content-type':result.headers.get('content-type')??'application/json'};
   for (const name of ['content-disposition','cache-control']) {
    const value=result.headers.get(name);if(value)responseHeaders[name]=value;
   }
   // The real progress route can stay open after a turn is accepted. Stream
   // events as they arrive and cancel upstream polling if the tab leaves.
   if(result.body && responseHeaders["content-type"]?.startsWith("text/event-stream")){
    res.writeHead(result.status,responseHeaders);res.flushHeaders();
    // Node's Response implements the iterable web stream used by pipeline.
    const events=result.body as import("node:stream/web").ReadableStream<Uint8Array>;
    await pipeline(events,res,{signal:disconnected.signal});
   }else{
    const payload=Buffer.from(await result.arrayBuffer());
    res.writeHead(result.status,responseHeaders);res.end(payload);
   }
   observed.apiRequests.push({operation:(req.method??'GET')+' '+url.pathname,status:result.status});
  }catch(error){
   if(res.destroyed && error instanceof Error && error.name==="AbortError")return;
   console.error('OWNED_BROWSER_ROUTE_FAILURE',error instanceof Error?error.message:'UNKNOWN');
   if(res.headersSent || res.destroyed){res.destroy();return;}
   res.writeHead(500);res.end('{"code":"OWNED_BROWSER_HTTP_FAILURE"}');
  }
 });
 const origin=await listen(api,transport?.apiPort).catch(async error=>{
  await new Promise<void>(yes=>auth.close(()=>yes()));
  throw error;
 });
 // Direct HTTP assertions use a separate sign-in. Logging out of the mounted
 // browser must revoke that session without revoking the independent reader.
 const readerToken = (id: string) => issue(id, 1800, transport ? sessions.get(id) : randomUUID());
 const token=readerToken(actor),otherToken=readerToken(otherActor);
 const rawRequest=(path:string,body:unknown,identity:'actor'|'other'|'anonymous'|'invalid',upstream:string,method:'POST'|'GET'|'PUT',query?:Record<string,string>)=>{
  if(!/^[a-zA-Z0-9_-]+(?:\/[a-zA-Z0-9_-]+)*$/.test(path))throw Error('EXACT_OWNED_API_PATH_REQUIRED');
  const binary=Buffer.isBuffer(body);
  const headers:Record<string,string>={'content-type':binary?'application/octet-stream':'application/json'};
  if(identity!=='anonymous')headers.authorization='Bearer '+(identity==='other'?otherToken:identity==='invalid'?'invalid.disposable.token':token);
  const url=new URL(upstream+'/api/'+path);
  if(query)url.search=new URLSearchParams(query).toString();
  return fetch(url,{method,headers,...(method!=='GET'?{body:binary?new Uint8Array(body):JSON.stringify(body)}:{}),signal:AbortSignal.timeout(15000)});
 };
 const request=async(path:string,body:unknown,identity:'actor'|'other'|'anonymous'|'invalid'='actor',upstream=origin,method:'POST'|'GET'|'PUT'='POST')=>{
  const response=await rawRequest(path,body,identity,upstream,method);
  return {status:response.status,body:await response.json() as any};
 };
 const call=async(operation:string,body:unknown,identity:'actor'|'other'|'anonymous'|'invalid'='actor',upstream=origin)=>
  request('company-brain/'+operation,body,identity,upstream);
 const read=(path:string,identity:'actor'|'other'|'anonymous'|'invalid'='actor')=>request(path,undefined,identity,origin,'GET');
 const readResponse=(path:string,query:Record<string,string>,identity:'actor'|'other'='actor')=>rawRequest(path,undefined,identity,origin,'GET',query);
 const upload=(path:string,query:Record<string,string>,bytes:Buffer,identity:'actor'|'other'|'anonymous'='actor')=>
   rawRequest(path,bytes,identity,origin,'POST',query);
 return {origin,authOrigin,upload,loginEmail:users.find(u=>u.id===actor)!.email,call,request,read,readResponse,observed,
  recordedAuthorization:transport?{actor:'Bearer '+token,other:'Bearer '+otherToken}:undefined,close:async()=>{
  for(const server of [api,auth]){server.closeAllConnections();await new Promise<void>(yes=>server.close(()=>yes()));}
  for(const [key,value]of Object.entries(prior)){if(value===undefined)delete process.env[key];else process.env[key]=value;}
 }};
}

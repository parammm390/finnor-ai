import {createHash,randomUUID} from 'node:crypto';
import {createServer} from 'node:http';
import {createServer as createPortServer} from 'node:net';
import {execFileSync,spawnSync} from 'node:child_process';
import {createRequire} from 'node:module';
import {mkdir,readFile,writeFile,appendFile,mkdtemp,readdir} from 'node:fs/promises';
import {openSync,writeSync,closeSync} from 'node:fs';
import {join,resolve} from 'node:path';
import {tmpdir} from 'node:os';
import {performance} from 'node:perf_hooks';
import EmbeddedPostgres from 'embedded-postgres';
import pg from 'pg';
import {installQueryProfiler} from './query-profiler.mjs';

const fixtureBytes=await readFile(new URL('./frozen-recovery-fixture.json',import.meta.url));
const fixture=JSON.parse(fixtureBytes.toString()),fixtureHash=createHash('sha256').update(fixtureBytes).digest('hex');
const harnessRevision=JSON.parse(await readFile(new URL('./recovery-revision.json',import.meta.url),'utf8'));
const output=resolve(process.env.BUDGET_REPLAY_OUTPUT??'verification/budget-ledger/results/replay');
const smoke=process.env.BUDGET_REPLAY_SMOKE==='1';
await mkdir(output,{recursive:true});
const save=(name:string,value:unknown)=>writeFile(join(output,name),JSON.stringify(value,null,2)+'\n');
const profiler=installQueryProfiler(join(output,'queries.jsonl'));
const logFd=openSync(join(output,'postgres.log'),'wx');
const directory=await mkdtemp(join(tmpdir(),'finnor-budget-replay-'));
const reservation=createPortServer();
const port=await new Promise<number>((yes,no)=>{reservation.once('error',no);reservation.listen(0,'127.0.0.1',()=>{const a=reservation.address();if(!a||typeof a==='string')return no(Error('PORT_REQUIRED'));reservation.close(()=>yes(a.port));});});
let postgres:any,admin:pg.Client|undefined,http:any,providerServer:ReturnType<typeof createServer>|undefined,heartbeat:any,routeDb:any;
const stop=new AbortController();let failure:unknown=null,db:any;
// embedded-postgres has an async beforeExit hook that otherwise reports zero
// after a failed setup. Final status is ours even if initialization rejects void.
process.prependOnceListener('beforeExit',()=>process.exit(failure!==null?1:0));
const modelJournal:Array<Record<string,unknown>>=[],providerJournal:Array<Record<string,unknown>>=[],outcomes:Array<Record<string,any>>=[];
const runStart=new Date().toISOString();
const source={revision:execFileSync('git',['rev-parse','HEAD'],{encoding:'utf8'}).trim(),
 tree:execFileSync('git',['rev-parse','HEAD^{tree}'],{encoding:'utf8'}).trim(),
 patchSha256:createHash('sha256').update(execFileSync('git',['diff','--binary','HEAD'],{maxBuffer:128*1024*1024})).digest('hex'),node:process.version};
const sourceFiles=execFileSync('git',['ls-files','--','apps','packages'],{encoding:'utf8'}).trim().split('\n').filter(p=>/\.(?:ts|tsx|mts|mjs|js|json|sql|py)$/.test(p));
const harnessFiles=['replay.mts','query-profiler.mts','frozen-recovery-fixture.json','recovery-revision.json','analyze-replay.py','test-profiler.py','compare-replays.py','compress-evidence.py'].map(p=>`verification/budget-ledger/${p}`);
const measuredPaths=[...new Set([...sourceFiles,...harnessFiles])].sort();
async function sourceManifest(){const manifest:Record<string,string>={};for(const path of measuredPaths)manifest[path]=createHash('sha256').update(await readFile(path)).digest('hex');return manifest;}
const initialManifest=await sourceManifest();
await save('source-files.json',initialManifest);
await save('provenance.json',{schema:'finnor.budget-recovery-replay.v1',source,fixtureHash,harnessRevision,runStart,smoke,
 qualification:'Fresh replacement replay. Historical pre-reset ratios do not apply. Signed ordinary role routes and real handlers; controlled model/provider fixture transport.'});
try {
 Object.assign(process.env,{NODE_ENV:'test',SECRETS_PROVIDER:'env',FINNOR_TEST_MANAGED_EXTENSIONS:'omit',AUTH_DEV_BYPASS:'0',
  RATE_LIMIT_INTAKE_PER_MINUTE:'100000',FINNOR_DB_POOL_MAX:'10',FINNOR_PARALLEL_ENABLED:'1',PARALLEL_API_KEY:'owned-local-fixture-no-live-authority',
  FINNOR_PARALLEL_MAX_RUNS_PER_TENANT_DAY:String(fixture.capability.dailySubmissionCap),LLM_PROVIDER_ANSWER_TEXT:fixture.conversation.provider,
  FINNOR_PROVIDER_BUDGET_DISJOINT_GRANTS:'1',FINNOR_ENVIRONMENT:'staging'});
 delete process.env.ZEP_API_KEY;
 postgres=new EmbeddedPostgres({databaseDir:directory,user:'finnor',password:'finnor',port,persistent:true,onLog:(chunk:string)=>writeSync(logFd,chunk)});
 await postgres.initialise();
 await appendFile(join(directory,'postgresql.conf'),`\nunix_socket_directories=''\nshared_buffers='${fixture.resources.postgresSharedBuffers}'\nwork_mem='${fixture.resources.postgresWorkMem}'\nmax_connections=${fixture.resources.postgresMaxConnections}\nmax_parallel_workers=0\nmax_parallel_workers_per_gather=0\nshared_preload_libraries='pg_stat_statements'\npg_stat_statements.track=all\ntrack_io_timing=on\ntrack_commit_timestamp=on\nlog_line_prefix='%m [%p] '\nlog_statement_stats=off\n`);
 await postgres.start();await postgres.createDatabase('budget_replay');
 const adminUrl=`postgres://finnor:finnor@127.0.0.1:${port}/budget_replay`;
 const appUrl=`postgres://finnor_app:finnor_app@127.0.0.1:${port}/budget_replay`,workerUrl=`postgres://finnor_worker:finnor_worker@127.0.0.1:${port}/budget_replay`;
 process.env.ADMIN_DATABASE_URL=adminUrl;process.env.DATABASE_URL=adminUrl;
 db=await import('@finnor/db');const {migrate}=await import('../../packages/db/migrate');
 const migrationRoot=resolve('packages/db/migrations');
 const names=(await readdir(migrationRoot)).filter(n=>n.endsWith('.sql'));
 const baseNames=names.filter(n=>!/^020[78]_/.test(n));
 const files=await Promise.all(baseNames.map(async name=>({name,sql:await readFile(join(migrationRoot,name),'utf8')})));
 const applied=await migrate(adminUrl,files);
 admin=new pg.Client({connectionString:adminUrl});await admin.connect();
 await admin.query('CREATE EXTENSION IF NOT EXISTS pg_stat_statements');
 await admin.query("ALTER ROLE finnor_app LOGIN PASSWORD 'finnor_app'");
 await admin.query("ALTER ROLE finnor_worker LOGIN PASSWORD 'finnor_worker'");
 await admin.query("SET app.test_vertical_mode='explicit'");
 for(const kind of ['busy','small'] as const){
  const tenant=fixture.identities[`${kind}Tenant`],actor=fixture.identities[`${kind}Actor`],foreign=fixture.identities[`${kind}ForeignActor`];
  await admin.query('INSERT INTO finnor_os.tenants(id,client_key,name) VALUES($1,$2,$3)',[tenant,`budget-recovery-${kind}`,`Budget recovery ${kind}`]);
  await admin.query("INSERT INTO finnor_os.users(id,tenant_id,email,role,status,display_name) VALUES($1,$3,$4,'owner','active','Budget fixture owner'),($2,$3,$5,'owner','active','Foreign fixture owner')",[actor,foreign,tenant,`${actor}@budget.test.invalid`,`${foreign}@budget.test.invalid`]);
  await db.configureTenantVertical({tenantId:tenant,verticalKey:'private_equity',expectedVersion:0,createdBy:actor,sourceSystem:'verification:budget-recovery'});
  await admin.query('INSERT INTO finnor_os.tenant_llm_budgets(tenant_id,daily_token_budget) VALUES($1,$2)',[tenant,fixture[kind].dailyTokenCap]);
  await admin.query("INSERT INTO finnor_os.llm_calls(id,tenant_id,purpose,provider,model,input_tokens,output_tokens,status,detail,created_at) SELECT gen_random_uuid(),$1,'answer_text','historical-fixture','historical-fixture',$3,$4,'completed','{}'::jsonb,clock_timestamp() FROM generate_series(1,$2::int)",[tenant,fixture[kind].historicalCalls,fixture[kind].historicalInputTokens,fixture[kind].historicalOutputTokens]);
 }
 await admin.query('VACUUM (ANALYZE) finnor_os.llm_calls');
 await admin.query("ALTER SYSTEM SET log_statement_stats='on'");await admin.query('SELECT pg_reload_conf()');
 profiler.setPhase('migration');
 const pending=await Promise.all(names.filter(n=>/^020[78]_/.test(n)).map(async name=>({name,sql:await readFile(join(migrationRoot,name),'utf8')})));
 const migrated=await migrate(adminUrl,[...files,...pending]);
 await db.closePool();process.env.DATABASE_URL=appUrl;
 profiler.setPhase('setup');
 const esmLLM=await import('@finnor/tools/llm'),routeLLM=createRequire(import.meta.url)('@finnor/tools/llm');
 routeDb=createRequire(import.meta.url)('@finnor/db');
 const providerFactory=()=>({name:fixture.conversation.provider,contextWindowTokens:131072,lastUsage:undefined as any,
  async complete(options:any){const requestId=`model-${modelJournal.length+1}`,acceptedAt=new Date().toISOString();
   this.lastUsage={model:fixture.conversation.provider,inputTokens:fixture.conversation.inputTokens,outputTokens:fixture.conversation.outputTokens,providerRequestId:requestId};
   modelJournal.push({requestId,acceptedAt,phase:currentPhase,traceId:options.traceId??null,tenantId:options.tenantId??null,model:this.lastUsage.model,inputTokens:this.lastUsage.inputTokens,outputTokens:this.lastUsage.outputTokens,moneyUsd:null,response:fixture.conversation.answer});
   return fixture.conversation.answer;}});
 // The existing .mts harness imports ESM; Next route.ts files are loaded through
 // tsx's CommonJS graph. Register the identical controlled transport in both
 // graphs, without replacing routing or admission. Both run production handlers.
 esmLLM.registerProvider(fixture.conversation.provider,providerFactory);
 if(routeLLM.registerProvider!==esmLLM.registerProvider)routeLLM.registerProvider(fixture.conversation.provider,providerFactory);
 await save('model-route-preflight.json',{esm:esmLLM.describeLLMRoute('answer','text'),route:routeLLM.describeLLMRoute('answer','text'),sameRegistry:routeLLM.registerProvider===esmLLM.registerProvider});
 const {browserHttpFixture}=await import('../../scripts/v2/browser-http-fixture.mjs');
 const {startHeartbeat}=await import('../../apps/worker/src/heartbeat');
 const {readWorkerFleetReadiness}=await import('../../apps/api/lib/worker-readiness');
 heartbeat=startHeartbeat(1000,stop.signal);
 for(let i=0;i<40;i++){const r=await readWorkerFleetReadiness();if((r.legacyCompatibleWorkers??0)>0||r.computeReady)break;if(i===39)throw Error('WORKER_READINESS_NOT_REACHED');await new Promise(r=>setTimeout(r,25));}
 const settings=(await admin.query("SELECT name,setting,unit FROM pg_settings WHERE name IN ('shared_buffers','work_mem','max_connections','max_parallel_workers','max_parallel_workers_per_gather','log_statement_stats') ORDER BY name")).rows;
 await save('environment.json',{source,fixtureHash,settings,appliedBaseMigrations:applied,appliedAccountingMigrations:migrated,role:(await admin.query("SELECT rolname,rolsuper,rolbypassrls FROM pg_roles WHERE rolname='finnor_app'")).rows,resources:fixture.resources,smoke});
 let currentPhase='setup';
 for(const kind of ['busy','small'] as const){
  currentPhase=kind;profiler.setPhase('setup');
  const tenant=fixture.identities[`${kind}Tenant`],actor=fixture.identities[`${kind}Actor`],foreign=fixture.identities[`${kind}ForeignActor`];
  http=await browserHttpFixture(admin,tenant,actor,foreign);
  await admin.query('SELECT pg_stat_statements_reset()');
  profiler.setPhase(kind);
  const count=smoke?Math.min(4,fixture[kind].requests):fixture[kind].requests;
  let next=0;await Promise.all(Array.from({length:fixture[kind].concurrency},async()=>{
   while(next<count){const ordinal=next++,input={instruction:fixture.conversation.instruction,channel:'text',idempotencyKey:`budget-recovery-${kind}-${ordinal}`,instructionId:uuidFrom(`${kind}:${ordinal}`)};
    const started=performance.now();let response:any,error:string|null=null;
    try{response=await http.request('actions',input);}catch(e){error=String(e);}
    const elapsedMs=performance.now()-started;
    outcomes.push({phase:kind,ordinal,input,status:response?.status??null,body:response?.body??null,error,elapsedMs,onTime:elapsedMs<fixture.conversation.deadlineMs});
   }
  }));
  profiler.setPhase('checks');
  await save(`${kind}-query-buffers.json`,(await admin.query('SELECT userid::regrole::text AS role,queryid::text,query,toplevel,calls::text,rows::text,shared_blks_hit::text,shared_blks_read::text,shared_blks_dirtied::text,shared_blks_written::text,temp_blks_read::text,temp_blks_written::text,total_exec_time,total_plan_time FROM pg_stat_statements WHERE toplevel ORDER BY queryid')).rows);
  const first=outcomes.find(o=>o.phase===kind&&o.body?.workId);
  const invalid=await http.request('actions',{instruction:fixture.conversation.instruction,channel:'text',idempotencyKey:`invalid-${kind}`},'invalid');
  const foreignRead=first?await http.read(`works/${first.body.workId}`,'other'):null;
  await save(`${kind}-authority.json`,{invalid,foreignRead,authObserved:http.observed});
  if(invalid.status!==401||foreignRead?.status!==404)throw Error(`AUTHORITY_CONTROL_FAILED:${kind}`);
  if(kind==='small'){await http.close();http=null;}else{await http.close();http=null;}
  await save('request-outcomes.json',outcomes);await save('model-provider-journal.json',modelJournal);
 }
 currentPhase='capability';profiler.setPhase('setup');
 http=await browserHttpFixture(admin,fixture.identities.busyTenant,fixture.identities.busyActor,fixture.identities.busyForeignActor);
 const providerRuns=new Map<string,{run_id:string;status:string;ownerRunId:string}>();
 providerServer=createServer(async(req,res)=>{try{
  let raw='';for await(const chunk of req)raw+=chunk;
  const url=new URL(req.url??'/','http://localhost'),body=raw?JSON.parse(raw):null;
  const row:any={ordinal:providerJournal.length,method:req.method,path:url.pathname,body,receivedAt:new Date().toISOString()};providerJournal.push(row);
  res.setHeader('content-type','application/json');
  if(req.method==='POST'&&url.pathname==='/v1/tasks/runs'){
   const remoteId=`parallel-${providerRuns.size+1}`,run={run_id:remoteId,status:'completed',ownerRunId:body.metadata.finnor_run_id};providerRuns.set(remoteId,run);row.acceptedRemoteId=remoteId;row.ownerRunId=run.ownerRunId;row.acceptedDay=row.receivedAt.slice(0,10);
   res.end(JSON.stringify({run_id:remoteId,status:'completed'}));return;
  }
  const match=/^\/v1\/tasks\/runs\/(parallel-\d+)(\/result)?$/.exec(url.pathname),run=match?providerRuns.get(match[1]!):null;
  if(req.method==='GET'&&run){row.ownerRunId=run.ownerRunId;row.remoteId=run.run_id;
   res.end(JSON.stringify(match![2]?{run:{run_id:run.run_id,status:'completed'},output:{type:'json',content:{answer:`Accepted ${run.ownerRunId}`},basis:[{field:'answer',citations:[{url:'https://fixture.test.invalid/source',title:'Owned controlled fixture',excerpts:['Independent provider acceptance evidence.']}]}]}}:{run_id:run.run_id,status:'completed'}));return;
  }
  row.refused=true;res.writeHead(404);res.end('{}');
 }catch(e){res.writeHead(500);res.end(JSON.stringify({error:String(e)}));}});
 await new Promise<void>((yes,no)=>{providerServer!.once('error',no);providerServer!.listen(0,'127.0.0.1',yes);});
 const address=providerServer.address();if(!address||typeof address==='string')throw Error('PROVIDER_PORT_REQUIRED');process.env.FINNOR_PARALLEL_BASE_URL=`http://127.0.0.1:${address.port}`;
 const {JobQueue}=await import('../../apps/worker/src/queue');
 const {runCapabilityProvider}=await import('../../apps/worker/src/handlers/run-capability-provider');
 const queue=new JobQueue('budget-recovery-worker',60,null);queue.register('run_capability_provider_v1',runCapabilityProvider,db.PRODUCTION_JOB_CONTRACTS.run_capability_provider_v1);
 await admin.query('SELECT pg_stat_statements_reset()');
 profiler.setPhase('capability');
 const capCount=fixture.capability.requests;
 for(let ordinal=0;ordinal<capCount;ordinal++){
  const input={kind:fixture.capability.kind,input:fixture.capability.input,outputSchema:fixture.capability.outputSchema,processor:fixture.capability.processor,timeoutMs:fixture.capability.deadlineMs,idempotencyKey:`budget-recovery-provider-${ordinal}`};
  const started=performance.now(),response=await http.request('capabilities/runs',input);
  if(response.status!==202)throw Error(`CAPABILITY_INTAKE_FAILED:${JSON.stringify(response)}`);
  await db.closePool();await routeDb.closePool();process.env.DATABASE_URL=workerUrl;
  if(!await queue.tick())throw Error('CAPABILITY_JOB_NOT_CLAIMED');
  await db.closePool();await routeDb.closePool();process.env.DATABASE_URL=appUrl;
  const readback=await http.read(`capabilities/runs/${response.body.run.id}`);
  const elapsedMs=performance.now()-started;
  outcomes.push({phase:'capability',ordinal,input,status:response.status,body:response.body,readback,elapsedMs,onTime:elapsedMs<fixture.capability.deadlineMs});
 }
 profiler.setPhase('checks');
 await save('capability-query-buffers.json',(await admin.query('SELECT userid::regrole::text AS role,queryid::text,query,toplevel,calls::text,rows::text,shared_blks_hit::text,shared_blks_read::text,shared_blks_dirtied::text,shared_blks_written::text,temp_blks_read::text,temp_blks_written::text,total_exec_time,total_plan_time FROM pg_stat_statements WHERE toplevel ORDER BY queryid')).rows);
 const firstCap=outcomes.find(o=>o.phase==='capability');
 const foreign=await http.read(`capabilities/runs/${firstCap!.body.run.id}`,'other');
 if(foreign.status!==404)throw Error('CAPABILITY_FOREIGN_READ_LEAK');
 await save('capability-authority.json',{foreign,authObserved:http.observed});
 profiler.setPhase('export');
 const tables=['llm_calls','llm_usage_daily','llm_usage_attempts','llm_usage_settlements','llm_invocation_runs','provider_budget_opening_balances','provider_budget_reservations','provider_budget_dispatches','provider_budget_dispatch_debits','provider_budget_settlements','provider_budget_grants','capability_runs','capability_run_events','job_delivery_attempts','jobs','works','work_planner_attempts'];
 const exports:Record<string,unknown>={};
 for(const table of tables){
  const exists=(await admin.query('SELECT to_regclass($1)::text AS relation',[`finnor_os.${table}`])).rows[0]?.relation;
  if(!exists){exports[table]=null;continue;}
  exports[table]=(await admin.query(`SELECT * FROM finnor_os.${table} WHERE tenant_id=ANY($1::uuid[])${table==='llm_calls'?" AND provider<>'historical-fixture'":''}`,[ [fixture.identities.busyTenant,fixture.identities.smallTenant] ])).rows;
 }
 exports.api_rate_limits=(await admin.query("SELECT * FROM finnor_os.api_rate_limits WHERE bucket_key LIKE 'budget:%' OR bucket_key LIKE 'budget-reservation:%'")).rows;
 // This audit scan runs only after the scored phases. Compare the indexed
 // projection to the complete canonical history, without timing it as admission.
 exports.canonical_llm_daily=(await admin.query(`SELECT tenant_id,(created_at AT TIME ZONE 'UTC')::date AS accepted_day,
  coalesce(sum(input_tokens::bigint+output_tokens::bigint),0)::text AS completed_tokens,
  count(*) FILTER (WHERE input_tokens IS NULL OR output_tokens IS NULL)::text AS completed_unknown,
  count(*)::text AS completed_calls,
  count(*) FILTER (WHERE provider='historical-fixture')::text AS historical_calls,
  coalesce(sum(input_tokens::bigint) FILTER (WHERE provider='historical-fixture'),0)::text AS historical_input_tokens,
  coalesce(sum(output_tokens::bigint) FILTER (WHERE provider='historical-fixture'),0)::text AS historical_output_tokens
  FROM finnor_os.llm_calls WHERE tenant_id=ANY($1::uuid[]) AND status='completed'
  GROUP BY tenant_id,(created_at AT TIME ZONE 'UTC')::date ORDER BY tenant_id,accepted_day`,
  [[fixture.identities.busyTenant,fixture.identities.smallTenant]])).rows;
 await save('database-exports.json',exports);
 await save('request-outcomes.json',outcomes);await save('model-provider-journal.json',modelJournal);await save('provider-journal.json',providerJournal);
 const finalManifest=await sourceManifest(),changedSources=measuredPaths.filter(p=>initialManifest[p]!==finalManifest[p]);
 await save('source-validation.json',{files:measuredPaths.length,changedSources,sourceStable:changedSources.length===0});
 if(changedSources.length)throw Error('SOURCE_CHANGED_DURING_REPLAY');
 await save('run-result.json',{status:'COMPLETED_PENDING_INDEPENDENT_RECONCILIATION',runStart,runEnd:new Date().toISOString(),fixtureHash,source,smoke,modelAttempts:modelJournal.length,providerPosts:providerJournal.filter(r=>r.method==='POST').length,outcomes:outcomes.length,profiler:profiler.stats});
}catch(error){failure=error??Error('REPLAY_REJECTED_WITHOUT_ERROR');await save('run-failure.json',{error:String(error),stack:error instanceof Error?error.stack:null,fixtureHash,source,smoke,outcomes,modelJournal,providerJournal});console.error(error);}
finally {
 profiler.setPhase('cleanup');stop.abort();
 for(const close of [()=>heartbeat?.markDraining(),()=>http?.close(),()=>new Promise<void>(yes=>{if(!providerServer)return yes();providerServer.closeAllConnections();providerServer.close(()=>yes());}),()=>db?.closePool(),()=>routeDb?.closePool(),()=>admin?.end()]){
  try{await close();}catch(e){failure??=e;console.error('cleanup',e);}
 }
 if(postgres){
  const require=createRequire(import.meta.url),entry=require.resolve(`@embedded-postgres/${process.platform}-${process.arch}`);
  const pgCtl=resolve(entry,'../../native/bin/pg_ctl');
  const stopped=spawnSync(pgCtl,['-D',directory,'-m','fast','-w','-t','10','stop'],{encoding:'utf8',timeout:15000});
  await save('postgres-stop.json',{status:stopped.status,error:stopped.error?String(stopped.error):null,stdout:stopped.stdout,stderr:stopped.stderr});
  if(stopped.status!==0&&postgres.process?.exitCode===null)failure??=Error('POSTGRES_STOP_FAILED');
  postgres.process=undefined;
 }
 profiler.close();closeSync(logFd);
 await save('cleanup.json',{databaseDirectoryRetained:true,postgresStopped:!postgres?.process,failed:failure!==null});
 process.exit(failure!==null?1:0);
}

function uuidFrom(value:string){const x=createHash('sha256').update('budget-recovery:'+value).digest('hex');return `${x.slice(0,8)}-${x.slice(8,12)}-4${x.slice(13,16)}-8${x.slice(17,20)}-${x.slice(20,32)}`;}

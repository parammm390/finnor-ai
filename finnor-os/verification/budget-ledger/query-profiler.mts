import pg from 'pg';
import {createHash} from 'node:crypto';
import {openSync,writeSync,closeSync} from 'node:fs';
import {performance} from 'node:perf_hooks';

/** Observe the real pg driver. Preserve named prepared statements and callbacks.
 * Statements receive immutable tags; no production response or SQL result changes.
 * Bound fixture values are retained so a lost export cannot silently become a
 * fabricated per-attempt ledger. Never use this recorder with private/live data. */
export function installQueryProfiler(path:string) {
 const fd=openSync(path,'wx'),original=pg.Client.prototype.query;
 let phase='setup',sequence=0,transactionSequence=0;
 const states=new WeakMap<object,{transaction:number|null;prepared:Map<string,{text:string;tag:number}>;locks:Array<{id:number;at:number}>}>();
 const stats={queries:0,errors:0};
 const state=(client:object)=>{let s=states.get(client);if(!s){s={transaction:null,prepared:new Map(),locks:[]};states.set(client,s);}return s;};
 const context=/^(?:BEGIN\b|COMMIT\b|ROLLBACK\s*$|SET\s+(?:LOCAL\s+)?(?:search_path|statement_timeout|lock_timeout|idle_in_transaction_session_timeout)|SELECT\s+(?:set_config\(|current_setting\())/i;
 const classify=(sql:string,values:unknown[])=>{
  const s=sql.replaceAll('"',''),v=JSON.stringify(values);
  if(context.test(s.trim()))return 'transaction';
  if(/llm_usage_settlements|provider_budget_settlements/i.test(s))return 'settlement';
  if(/llm_usage_attempts/i.test(s))return /^\s*INSERT/i.test(s)?'admission':'settlement';
  if(/llm_invocation_runs|tenant_llm_budgets|llm_usage_daily/i.test(s))return 'admission';
  if(/llm_calls/i.test(s))return /^\s*SELECT/i.test(s)&&/sum\(/i.test(s)?'admission':'settlement';
  if(/provider_budget_dispatches|provider_budget_reservations/i.test(s)&&(/state\s*=\s*'settled'|settled_at|SELECT state|SELECT r\.\*/i.test(s)))return 'settlement';
  if(/provider_budget|pg_advisory_xact_lock/i.test(s)&&(/provider_budget/i.test(s)||/budget:|budget-reservation:|budget_dispatch/i.test(v)))return 'admission';
  if(/api_rate_limits/i.test(s)&&/budget:|budget-reservation:/i.test(v))return 'admission';
  return 'handler';
 };
 (pg.Client.prototype as any).query=function(...args:any[]) {
  const first=args[0];if(typeof first!=='string'&&(!first||typeof first.text!=='string'))return (original as any).apply(this,args);
  const source=typeof first==='string'?{text:first}:first,sql=source.text as string;
  const values=(Array.isArray(args[1])?args[1]:source.values??[]) as unknown[];
  const s=state(this),id=++sequence,started=performance.now();
  if(/^\s*BEGIN\b/i.test(sql)){if(s.transaction!==null)throw Error('PROFILER_NESTED_BEGIN');s.transaction=++transactionSequence;s.locks=[];}
  const transaction=s.transaction,observedPhase=phase,category=classify(sql,values);
  let tag=id,text=`/*budget-recovery:${observedPhase}:${category}:${id}*/ ${sql}`;
  if(source.name){const previous=s.prepared.get(source.name);if(previous){text=previous.text;tag=previous.tag;}else{s.prepared.set(source.name,{text,tag});}}
  const cfg={...source,text,values};
  const finish=(error:any,result:any)=>{
   stats.queries++;if(error)stats.errors++;
   const finished=performance.now(),lock=/pg_advisory_xact_lock|\bFOR\s+(?:UPDATE|SHARE)\b/i.test(sql);
   if(lock&&!error)s.locks.push({id,at:finished});
   const end=/^\s*(?:COMMIT|ROLLBACK\s*$)/i.test(sql);
   const checkpoint=/capability_run_events/i.test(sql)&&values.includes('PROVIDER_DISPATCH')?'dispatch':/capability_run_events/i.test(sql)&&values.includes('PROVIDER_ACCEPTED')?'accepted':null;
   const row={id,sqlTagId:tag,phase:observedPhase,category,transaction,pid:this.processID??null,preparedName:source.name??null,
    sqlSha256:createHash('sha256').update(sql).digest('hex'),sql,values,elapsedMs:finished-started,
    error:error?{message:String(error.message??error),code:error.code??null}:null,rowCount:result?.rowCount??null,command:result?.command??null,
    checkpoint,lockReturned:lock&&!error,lockHeldMs:end?s.locks.map(t=>finished-t.at):[],
    explicitLockIntervals:end?s.locks.map(t=>({queryId:t.id,heldMs:finished-t.at})):[]};
   writeSync(fd,JSON.stringify(row)+'\n');
   if(end){s.transaction=null;s.locks=[];}
  };
  const callback=typeof args.at(-1)==='function'?args.at(-1):source.callback;
  if(callback){delete (cfg as any).callback;return (original as any).call(this,cfg,(error:any,result:any)=>{finish(error,result);callback(error,result);});}
  try {const pending=(original as any).call(this,cfg);return pending.then((r:any)=>{finish(null,r);return r;},(e:any)=>{finish(e,null);throw e;});}
  catch(e){finish(e,null);throw e;}
 };
 return {setPhase(value:string){if(!/^[a-z_]+$/.test(value))throw Error('INVALID_PROFILER_PHASE');phase=value;},get stats(){return stats;},close(){pg.Client.prototype.query=original;closeSync(fd);}};
}

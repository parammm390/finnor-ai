"""External durable controls; all business inputs synthetic, all service calls loopback."""
import asyncio, contextlib, datetime, importlib.metadata as md, json, os, socket, sqlite3, subprocess, time, uuid
from pathlib import Path
from typing import TypedDict
from urllib import request
from temporalio import activity, workflow
from temporalio.client import Client
from temporalio.worker import Worker
from temporalio.common import RetryPolicy
from temporalio.exceptions import ActivityError, ApplicationError
from langgraph.graph import StateGraph, START, END
from langgraph.types import Command, interrupt
from langgraph.checkpoint.sqlite import SqliteSaver

def free_port():
 with socket.socket() as s:
  s.bind(('127.0.0.1',0)); return s.getsockname()[1]

def spice(url,path,body):
 assert url.startswith('http://127.0.0.1:')
 req=request.Request(url+path,data=json.dumps(body).encode(),headers={'Authorization':'Bearer stage4-ephemeral-loopback-fixture-token','Content-Type':'application/json'})
 with request.urlopen(req,timeout=4) as r: return json.loads(r.read())

def sp_rel(url,obj,rel,allow):
 r={'resource':{'objectType':'obligation','objectId':obj},'relation':rel,'subject':{'object':{'objectType':'reviewer','objectId':'analyst'}}}
 return spice(url,'/v1/relationships/write',{'updates':[{'operation':'OPERATION_TOUCH' if allow else 'OPERATION_DELETE','relationship':r}]})['writtenAt']

def sp_check(url,obj,permission,token=None):
 r=spice(url,'/v1/permissions/check',{'resource':{'objectType':'obligation','objectId':obj},'permission':permission,'subject':{'object':{'objectType':'reviewer','objectId':'analyst'}},'consistency':{'atLeastAsFresh':token} if token else {'fullyConsistent':True}})
 return r['permissionship']=='PERMISSIONSHIP_HAS_PERMISSION'

def auth_trial(url,tr):
 main,other=tr['work'],tr['other']
 for w in [main,other]:
  for rel in ('reader','allocator'): sp_rel(url,w,rel,True)
 rows=[]
 for key,rel,allow in [('initial',None,True),('read-deny','reader',False),('read-restore','reader',True),('allocate-deny','allocator',False),('allocate-restore','allocator',True)]:
  s=time.perf_counter(); token=sp_rel(url,main,rel,allow) if rel else None; commit_return=time.perf_counter()
  got=[sp_check(url,main,'canread',token),sp_check(url,main,'reserve',token),sp_check(url,other,'reserve',token)]
  expected={'initial':[True,True,True],'read-deny':[False,False,True],'read-restore':[True,True,True],'allocate-deny':[True,False,True],'allocate-restore':[True,True,True]}[key]
  rows.append({'cut':key,'observed':got,'expected':expected,'matches':got==expected,'mutationAndPeerReadsMs':(time.perf_counter()-s)*1000,'ackToThreeReadbacksMs':(time.perf_counter()-commit_return)*1000,'finnorBothDenialsObserved':tr['scopeDenials']==['query:allocation_resources','action:allocate_resource']})
 return rows

@activity.defn(name='s4_submit')
async def submit(x:dict)->dict:
 # In a real provider this transaction is outside the workflow's control. This fixture
 # uses a separate durable DB file and a separate readonly connection for independent readback.
 db=sqlite3.connect(x['db'],timeout=5)
 try:
  if not sp_check(x['sp'],x['work'],'reserve'):raise ApplicationError('scope withdrawn',non_retryable=True)
  with db:
   db.execute('insert into attempts values(?,?)',(x['effect'],'submit'))
   row=db.execute('select digest, amount, work from destination where effect=?',(x['effect'],)).fetchone()
   if row and row!=(x['digest'],x['gross'],x['work']): raise ApplicationError('identity changed',non_retryable=True)
   db.execute('insert or ignore into destination values(?,?,?,?)',(x['effect'],x['digest'],x['gross'],x['work']))
 finally: db.close()
 if x['drop']:raise ApplicationError('destination accepted; response not delivered',type='Stage4Unknown',non_retryable=True)
 return {'ack':True}

@activity.defn(name='s4_read')
async def read(x:dict)->dict:
 con=sqlite3.connect(Path(x['db']).as_uri()+'?mode=ro',uri=True);
 try:row=con.execute('select digest,amount,work from destination where effect=?',(x['effect'],)).fetchone()
 finally:con.close()
 if not row or row!=(x['digest'],x['gross'],x['work']):raise ApplicationError('missing or conflicting receipt',non_retryable=True)
 return {'effect':x['effect'],'digest':row[0],'gross':row[1],'work':row[2]}

@workflow.defn(sandboxed=False)
class Settlement:
 def __init__(self):self.phase='initial';self.go=False
 @workflow.query
 def cut(self)->str:return self.phase
 @workflow.signal
 def resume_owner(self):self.go=True
 @workflow.run
 async def run(self,x:dict)->dict:
  kw={'start_to_close_timeout':datetime.timedelta(seconds=5),'retry_policy':RetryPolicy(maximum_attempts=1)}
  try:await workflow.execute_activity('s4_submit',x,**kw);self.phase='acked'
  except ActivityError:self.phase='unknown'
  if x['drop']:await workflow.wait_condition(lambda:self.go)
  return await workflow.execute_activity('s4_read',x,**kw)

class WaitState(TypedDict,total=False):
 work:str
 source:str
 signal:str
def lang_trial(db,tr):
 def build(saver):
  g=StateGraph(WaitState)
  def wait(st):
   sig=interrupt({'work':st['work'],'source':st['source']})
   if sig['work']!=st['work'] or sig['source']!=st['source']:raise ValueError('wake scope changed')
   return {'signal':'eligible'}
  g.add_node('wait',wait);g.add_edge(START,'wait');g.add_edge('wait',END);return g.compile(checkpointer=saver)
 config={'configurable':{'thread_id':tr['work']}}
 with SqliteSaver.from_conn_string(str(db)) as ck:
  result=build(ck).invoke({'work':tr['work'],'source':tr['source']},config);assert len(result['__interrupt__'])==1
 with SqliteSaver.from_conn_string(str(db)) as ck:
  app=build(ck);before=app.get_state(config);s=time.perf_counter()
  v=app.invoke(Command(resume={'work':tr['work'],'source':tr['source']}),config);
  assert before.next==('wait',) and not app.get_state(config).next and v['signal']=='eligible'
  return {'id':tr['id'],'resumedWork':v['work']==tr['work'],'sourceMatched':v['source']==tr['source'],'newSaverConnection':True,'resumeToCheckpointMs':(time.perf_counter()-s)*1000,'historyEntries':len(list(app.get_state_history(config)))}

async def temporal_trials(tool,where,sp,traces):
 port=free_port(); addr='127.0.0.1:'+str(port); temp_db=where/'temporal.sqlite'; dest=where/'ap.sqlite'
 con=sqlite3.connect(dest);con.execute('create table destination(effect text primary key,digest text not null,amount text not null,work text not null)');con.execute('create table attempts(effect text, op text)');con.commit();con.close()
 with open(where/'temporal.log','w') as log:
  proc=subprocess.Popen([str(tool),'server','start-dev','--ip','127.0.0.1','--port',str(port),'--headless','--db-filename',str(temp_db),'--log-level','error'],stdout=log,stderr=log)
  try:
   for _ in range(100):
    if proc.poll() is not None: raise RuntimeError('local Temporal exited: '+(where/'temporal.log').read_text()[-1000:])
    try:
     client=await asyncio.wait_for(Client.connect(addr,namespace='default'),2.0); break
    except Exception:await asyncio.sleep(.15)
   else:raise RuntimeError('local Temporal readiness timeout')
   results=[]
   for tr in traces:
    t=time.perf_counter(); q='case-'+tr['work']; x={'sp':sp,'db':str(dest),'work':tr['work'],'effect':tr['effect'],'digest':tr['digest'],'gross':tr['gross'],'drop':tr['id']!='ordinary'}; replacement=False; revoked=False; unrelated=0
    def w():return Worker(client,task_queue=q,workflows=[Settlement],activities=[submit,read])
    async with w():
     h=await client.start_workflow(Settlement.run,x,id=q,task_queue=q,execution_timeout=datetime.timedelta(seconds=28))
     if not x['drop']:result=await asyncio.wait_for(h.result(),26);phase='ack'
     else:
      for _ in range(150):
       try: phase=await asyncio.wait_for(h.query(Settlement.cut),1.0)
       except Exception: phase=''
       if phase=='unknown':break
       await asyncio.sleep(.015)
      else:raise RuntimeError('unknown state not durable')
    if x['drop']:
     # Worker A has stopped. Revoke only *new* action authority. Custody readback of a
     # pre-existing external effect is separate. Additional writes are genuine relation updates.
     token=sp_rel(sp,x['work'],'allocator',False);revoked=not sp_check(sp,x['work'],'reserve',token);assert revoked
     if tr['id']=='adverse-100':
      for i in range(100): sp_rel(sp,'unrelated-%d'%i,'reader',True);unrelated+=1
     async with w():
      replacement=True;await h.signal(Settlement.resume_owner);result=await asyncio.wait_for(h.result(),26)
    ro=sqlite3.connect(dest.as_uri()+'?mode=ro',uri=True); attempts=ro.execute('select count(*) from attempts where effect=?',(x['effect'],)).fetchone()[0];rows=ro.execute('select count(*) from destination where effect=?',(x['effect'],)).fetchone()[0];ro.close()
    history=await h.fetch_history(); elapsed=(time.perf_counter()-t)*1000
    results.append({'id':tr['id'],'verified':result=={k:x[k] for k in ('work','effect','digest','gross')},'elapsedMsIncludingHarness':elapsed,'deadlineMs':28000,'metFixtureDeadline':elapsed<28000,'submissions':attempts,'posted':rows,'phaseAtWorkerStop':phase,'replacementWorker':replacement,'revokedForNewEffects':revoked,'unrelatedWrites':unrelated,'historyEvents':len(history.events),'finnorVerified':tr['verified'],'finnorSubmissions':tr['submissions'],'finnorPosted':tr['finnorReceipt']})
   return results
  finally:
   proc.terminate()
   try:proc.wait(timeout=8)
   except subprocess.TimeoutExpired:proc.kill();proc.wait()

def run(where,tools,traces):
 http_port=free_port();grpc=free_port();url='http://127.0.0.1:'+str(http_port)
 with open(where/'spice.log','w') as log:
  sp=subprocess.Popen([str(tools/'spicedb'),'serve','--grpc-preshared-key','stage4-ephemeral-loopback-fixture-token','--datastore-engine','memory','--grpc-addr','127.0.0.1:'+str(grpc),'--http-enabled','--http-addr','127.0.0.1:'+str(http_port),'--metrics-enabled=false','--telemetry-endpoint=','--log-level','error'],stdout=log,stderr=log)
  try:
   schema='definition reviewer {}\ndefinition obligation {\n relation reader: reviewer\n relation allocator: reviewer\n permission canread = reader\n permission reserve = reader & allocator\n}'
   for _ in range(150):
    if sp.poll() is not None:raise RuntimeError((where/'spice.log').read_text()[-500:])
    try:spice(url,'/v1/schema/write',{'schema':schema});break
    except Exception:time.sleep(.1)
   else:raise RuntimeError('SpiceDB readiness timeout')
   auth=[{'id':tr['id'],'cuts':auth_trial(url,tr)} for tr in traces]
   waits=[lang_trial(where/'wait.sqlite',tr) for tr in traces]
   print('authority and wait complete',flush=True)
   tempor=asyncio.run(temporal_trials(tools/'temporal',where,url,traces))
   return {'authority':auth,'waits':waits,'durability':tempor,'versions':{'temporalio':md.version('temporalio'),'langgraph':md.version('langgraph'),'langgraph-checkpoint-sqlite':md.version('langgraph-checkpoint-sqlite'),'spicedb':'1.57.1','temporalCLI':'1.10.2'}}
  finally:
   sp.terminate()
   try:sp.wait(timeout=5)
   except subprocess.TimeoutExpired:sp.kill();sp.wait()

'use strict';
const fs=require('node:fs'),assert=require('node:assert/strict');
const {fixture:F,rehearsal,schedules,comparePlans}=require('./load.cjs');
const {sha}=require('./fixtures.cjs');
const roles=['owner','operator','finance'],r=rehearsal(F);
const [owner,op,fin]=roles.map(x=>r.session(x));
const stateAt=n=>{const w=r.fresh();assert.equal(r.advance(w,n),'OK');return w};
const summary=(s,a)=>r.summary(s,a);
const submit=(s,a,b)=>r.submit(s,a,F.work,F.program,b);
const report=[];
function check(name,expected,observed){
  assert.deepEqual(observed,expected,name);report.push({name,expected,observed});
  console.log('PASS',name,JSON.stringify(observed));
}
const data=F.data,allow=['A','B','C','D'];
// Independent exhaustive slot-word oracle: no job-placement algorithm or optimizer state is shared.
function oracle(hours,dueA){
  let best=-1,words=[],count=0;
  const alphabet='-ABCD';
  for(let i=0;i<5**hours;i++){
    const word=i.toString(5).padStart(hours,'0').split('').map(k=>alphabet[k]).join('');
    let value=0,valid=true;
    for(const j of data.jobs){
      const first=word.indexOf(j.id);if(first===-1)continue;
      const last=word.lastIndexOf(j.id);
      if(last+1>(j.id==='A'?dueA:j.due)||last-first+1!==j.duration||
         word.slice(first,last+1)!==j.id.repeat(j.duration)){valid=false;break}
      value+=j.usd;
    }
    if(!valid)continue;
    count++;
    if(value>best){best=value;words=[]}if(value===best)words.push(word);
  }
  return {best,words:words.sort(),count};
}
const c=comparePlans(data,{atlas:true,beacon:true});
const opt=c.map(x=>x.best.value);
check('Neither, hours only, window only, both · USD',[159000,159000,159000,247000],opt);
for(const x of c){
  const truth=oracle(x.extra?5:3,x.later?5:2);
  const all=schedules(data,allow,x.extra,x.later);
  check('Slot oracle extra='+x.extra+' later='+x.later,truth,{best:x.best.value,
    words:all.filter(y=>y.value===x.best.value).map(y=>y.slots.map(j=>j||'-').join('')).sort(),count:all.length});
}
check('Preserve all booked hours and add A once',['BCD','BCD--','BCD','BCDAA'],c.map(x=>x.kept.slots.map(j=>j||'-').join('')));
check('Preserve alternate tie order',['C','B','D','A','A'],schedules(data,allow,true,true,
  [{id:'C',start:1},{id:'B',start:2},{id:'D',start:3}])[0].slots);
assert.throws(()=>schedules(data,allow,true,true,[{id:'C',start:1},{id:'B',start:1}]));
check('Planning grants separated, no union without both',[88000,159000,0],
  [{atlas:true},{beacon:true},{}].map(x=>comparePlans(data,x)[3].kept.value));
check('Revocation before dispatch',null,stateAt(4).attempt);
const pending=()=>({...r.fresh(),head:5,n:5});
const t=r.initialTarget(),w=pending(),a=r.grant();
check('Same preconditions, revoked grant blocks',['BLOCKED',false,1,null],
  [r.send(w,{...a,revoked:true},t),t.value,t.version,w.attempt]);
for(const [k,v] of Object.entries({record:'elsewhere',field:'changed',before:true,account:'elsewhere',request:'other',terms:F.bindings.original.termsDigest,scope:'different',version:2})){
  assert.equal(r.send(w,{...a,[k]:v},t),'BLOCKED',k);
}
check('Stale compare and set','PRECONDITION_FAILED',r.send(w,a,{...t,version:0}));
check('Fresh one-field simulation, worker gets no result',['UNKNOWN',true,2],[r.send(w,a,t),t.value,t.version]);
check('Only permitted field and version metadata change',['value','version'],Object.keys(t).filter(k=>t[k]!==r.initialTarget()[k]).sort());
const original=structuredClone(w.attempt);
const restored=r.recover(JSON.parse(JSON.stringify({...w,actions:[]})));
check('Lost reply after restart, same intent, no second send',['Unknown',original,'NO_REPLAY'],
  [summary(restored,op).readiness,restored.attempt,r.send(restored,a,r.initialTarget())]);
assert.throws(()=>r.recover({...w,actions:[],attempt:null}));
const {request,target}=r.observations();
check('Two independent reads required',['Unknown','Unknown','Matched'],
  [r.reconcile(original,null,target),r.reconcile(original,request,null),r.reconcile(original,request,target)]);
let conflict=0;
for(const rec of [request,target]) for(const k of Object.keys(rec)){
  const bad={...rec,[k]:'mismatch'};
  assert.equal(rec===request?r.reconcile(original,bad,target):r.reconcile(original,request,bad),'Conflict');
  conflict++;
}
check('Wrong read identity, state, version or value',15,conflict);
const ps=stateAt(3);
check('Pause only before egress',[404,200,'PAUSED',null,'BCD','OK'],
 [r.pause(ps,op,true).status,r.pause(ps,owner,true).status,r.advance(ps,5),ps.attempt,summary(ps,owner).plan[0].kept.slots.join(''),r.advance(ps,4)]);
r.pause(ps,owner,false);r.advance(ps,5);r.pause(ps,owner,true);r.advance(ps,6);
check('Pause does not erase or block reconciliation',['Matched',original],[summary(ps,op).readiness,ps.attempt]);
check('Partial view has no response',['Unknown',[]],((p)=>[p.readiness,p.binding.actions])(r.summary(ps,op,F.work,'partial')));
const events=[],responses={};
for(let n=1;n<=11;n++){
  const w=stateAt(n),p=summary(w,owner),l=p.ledger;
  assert.equal(p.objective.verified,null);assert.equal(l.profit,null);assert.equal(l.cashChange,null);
  assert.equal(l.distribution,'Unavailable');assert.equal(l.learning,'Ineligible');assert(!l.release&&!l.expansion);
  events.push({event:data.events[n-1][0],window:p.window,hours:p.capacity,readiness:p.readiness,
    service:l.service,gross:l.receipt,book:l.posting,estimate:l.estimate,settlement:l.netSettlement,
    profit:l.profit,cashChange:l.cashChange,distribution:l.distribution,learning:l.learning});
  responses[n]=Object.fromEntries(roles.map(role=>[role,summary(w,r.session(role))]));
  for(const [role,p] of Object.entries(responses[n])){
    assert.equal(p.workId,F.work);assert(!p.executionAuthorityGranted);
    if(role==='operator')assert(!p.ledger&&!p.plan&&!p.objective);
    if(role==='finance')assert(!p.plan&&!p.attempt&&!p.objective);
  }
}
check('Eleven event sequence',['proposal','terms','capacity','revoke','timeout','observe','settle','operate','book','credit','reject'],events.map(e=>e.event));
check('Receipt, then service, then posting, credit and withdrawal',[
 [false,150000,null,null],[true,150000,null,null],[true,150000,150000,88000],[true,150000,150000,68000],[true,150000,150000,null]
],events.slice(6).map(e=>[e.service,e.gross,e.book,e.estimate]));
const final=summary(stateAt(11),fin).ledger;
check('Historical lines conserved, current withdrawn',[150000,130000,88000,68000,null,'Withdrawn','Recheck required'],
 [final.posting,final.history[1].adjusted,...final.history.map(h=>h.estimate),final.estimate,final.estimateState,final.netSettlement]);
check('Unknown recognized profit and incremental cash on all events',11,events.filter(e=>e.profit===null&&e.cashChange===null).length);
let comparisons=0;
for(const size of [1,17,71]){
  const mod=structuredClone(F);
  // Adversarial inputs include IDs that collide with granted jobs, extra counts and inflated sums.
  mod.data.jobs.unshift(...Array.from({length:size},(_,i)=>({id:i%2?'A':'C',company:'Cedar',name:'Cedar test',usd:987654321+i,due:1,duration:1})));
  mod.data.restricted={company:'Cedar',count:size,total:987654321*size};mod.facts.restricted=mod.data.restricted;
  const variant=rehearsal(mod);
  for(let i=1;i<=11;i++)for(const role of roles){
    const real=JSON.stringify(responses[i][role]);
    assert(!/Cedar|987654321/i.test(real));
    assert.equal(JSON.stringify(variant.summary(stateAt(i),variant.session(role))),real);comparisons++;
  }
}
check('Byte-identical role responses under three forbidden populations',99,comparisons);
const d=stateAt(10);
for(const actor of [owner,op,fin]){
  const missing=r.summary(d,actor,'missing');
  for(const change of [{assigned:false},{current:false},{grant:'unassigned'},{principal:'elsewhere'},{program:'other'}]){
    assert.deepEqual(summary(d,{...actor,...change}),missing);
  }
}
check('Generic denied response',{status:404,error:'Work unavailable'},summary(d,{...owner,canPlanBeacon:false}));
assert.deepEqual(summary(d,{...owner,canPlanAtlas:false}),r.summary(d,owner,'missing'));
const p=summary(d,fin),body=r.command(p,'VERIFY');
check('No early or generic dispute command',[null,null,null],
 [r.command(summary(stateAt(9),fin),'VERIFY'),r.command(p,'DISPUTE'),r.command(summary(d,op),'VERIFY')]);
check('Cross-assignment and changed inputs rejected',[404,404,404,409,409,409,403,403,409],[
 submit(d,op,body),submit(d,{...fin,assigned:false},body),r.submit(d,fin,F.work,'other',body),
 submit(d,fin,{...body,expectedRevision:9}),submit(d,fin,{...body,termsDigest:'0'.repeat(64)}),
 submit(d,fin,{...body,termsRevision:22}),submit(d,fin,{...body,value:true}),
 submit(d,fin,{...body,role:'owner'}),r.submit(d,fin,F.work,F.program,body,'stale')].map(v=>v.status));
check('No state transition on refusal',[10,0],[d.n,d.receipts.length]);
check('Bound human rejection once, exact replay and conflicting replay',[false,true,409,11,1,null],
 [submit(d,fin,body).semanticReplay,submit(d,fin,body).semanticReplay,submit(d,fin,{...body,value:true}).status,
 d.n,d.receipts.length,summary(d,owner).ledger.estimate]);
r.advance(d,10);
check('Old event cannot submit after rejection',[true,[],409],[summary(d,fin).history,summary(d,fin).binding.actions,submit(d,fin,body).status]);
const actions={VERIFY:body};
for(const [n,act] of [[5,'RETURN'],[6,'DELIVER']]){
  const s=stateAt(n),b=r.command(summary(s,op),act);
  actions[act]=b;
  check(act+' once despite two commands',[false,true,1,[]],[submit(s,op,b).semanticReplay,submit(s,op,b).semanticReplay,s.receipts.length,summary(s,op).binding.actions]);
  r.advance(s,6);assert.deepEqual(summary(s,op).binding.actions,[]);
  assert.equal(summary(s,owner).operatorReturn,act);
}
for(const [file,v] of Object.entries({events,responses,actions,assertions:report,plans:c})){
  fs.writeFileSync('results/'+file+'.json',JSON.stringify(v,null,2)+'\n');
}
console.log('PASS',report.length,'named groups plus invariants. Public case',sha(fs.readFileSync('case.json')));

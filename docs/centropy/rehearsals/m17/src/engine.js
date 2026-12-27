'use strict';
// One local replay. Public controls can advance the scenario, never supply an authority field.
function rehearsal(fixture) {
  const {data,work,program,bindings,facts,checker}=fixture;
  const roles=['owner','operator','finance'];
  const denied=()=>({status:404,error:'Work unavailable'});
  const fresh=()=>({n:1,head:1,paused:false,receipts:[],attempt:null,confirmed:false});
  const intent={account:'atlas-demo',request:'readiness-17',record:'R-17',field:'ready',
    before:false,after:true,version:1,nextVersion:2};
  const fields=Object.keys(intent);
  const matches=(a,b,keys)=>!!a&&!!b&&keys.every(k=>a[k]===b[k]);
  // A possible egress is terminal for dispatch. A new browser click is never a new intent.
  function send(world,approval,target) {
    if(world.attempt) return 'NO_REPLAY';
    if(world.paused || !approval || approval.revoked || approval.scope!==work ||
       approval.terms!==bindings.amended.termsDigest || approval.grant!=='fresh-R17' ||
       !matches(approval,intent,fields) || world.head!==5) return 'BLOCKED';
    if(!matches(target,intent,['account','record','field','version']) || target.value!==intent.before) return 'PRECONDITION_FAILED';
    world.attempt={...intent}; // local simulation records possible egress before losing the response
    target.value=intent.after;
    target.version=intent.nextVersion;
    return 'UNKNOWN';
  }
  const grant=()=>({...intent,scope:work,terms:bindings.amended.termsDigest,revoked:false,grant:'fresh-R17'});
  const initialTarget=()=>({account:intent.account,record:intent.record,field:intent.field,version:1,value:false});
  // Two separate synthetic observations are available only at E06. Never infer a match from elapsed time.
  function observations(){
    const request={account:'atlas-demo',request:'readiness-17',record:'R-17',field:'ready',
      before:false,after:true,version:1,nextVersion:2,status:'applied'};
    const target={account:'atlas-demo',request:'readiness-17',record:'R-17',field:'ready',version:2,value:true};
    return {request,target};
  }
  function reconcile(original,request,target){
    if(!original || !request || !target) return 'Unknown';
    if(!matches(original,intent,fields)||!matches(request,original,fields)||request.status!=='applied'||
       !matches(target,original,['account','request','record','field'])||
       target.version!==original.nextVersion||target.value!==original.after) return 'Conflict';
    return 'Matched';
  }
  function advance(s,n){
    if(!Number.isInteger(n)||n<1||n>11) return 'DENIED';
    if(s.paused && s.head<5 && n>=5) return 'PAUSED';
    for(let k=s.head+1;k<=n;k++){
      s.head=k;
      if(k===4){
        const before=send(s,{...grant(),revoked:true},initialTarget());
        if(before!=='BLOCKED') throw Error('Revocation failure');
      }
      if(k===5 && send(s,grant(),initialTarget())!=='UNKNOWN') throw Error('Unexpected dispatch');
      if(k===6){
        const {request,target}=observations();
        s.confirmed=reconcile(s.attempt,request,target)==='Matched';
      }
    }
    s.n=n;
    return 'OK';
  }
  // Restore the retained intent and receipts as data. Never enter send(), submit() or advance().
  function recover(snapshot){
    const {n,head,paused,attempt,actions}=snapshot;
    if(!Number.isInteger(n)||!Number.isInteger(head)||n<1||head>11||head<n||
       typeof paused!=='boolean'||!Array.isArray(actions)||actions.length>2||
       (head>=5?!matches(attempt,intent,fields):attempt!==null))throw Error('Incomplete local journal');
    const w={...fresh(),n,head,paused,attempt:attempt?{...intent}:null};
    if(head>=6){
      const {request,target}=observations();
      w.confirmed=reconcile(w.attempt,request,target)==='Matched';
    }
    for(const [at,who,act] of actions){
      if(!Number.isInteger(at)||at>head||!['operator','finance'].includes(who)||
          (who==='finance'&&head<11)||w.receipts.some(x=>x.role===who||x.n>=at)) throw Error('Invalid action');
      const p=summary({...w,n:at,head:at},session(who)),body=command(p,act);
      if(!body)throw Error('Invalid receipt');
      w.receipts.push({n:at,role:who,body});
    }
    return w;
  }
  function session(role){
    return {role,work,program,assigned:true,current:true,principal:
      role==='finance'?checker:role==='operator'?bindings.amended.actor:'demo:owner',
      grant:role==='finance'?bindings.basis.assignmentId:role==='operator'?bindings.amended.assignmentId:'plan',
      canPlanAtlas:role==='owner',canPlanBeacon:role==='owner'};
  }
  const admitted=(a,id)=>a&&roles.includes(a.role)&&id===work&&a.assigned&&a.current&&
    matches(a,session(a.role),['work','program','grant','principal'])&&
    (a.role!=='owner'||a.canPlanAtlas&&a.canPlanBeacon);
  function ledger(n){
    const {gross,posted,ordinary,cost,credit}=facts;
    const history=[];
    if(n>=9)history.push({rev:9,posted,credit:0,ordinary,cost,adjusted:posted,estimate:posted-ordinary-cost});
    if(n>=10)history.push({rev:10,posted,credit,ordinary,cost,adjusted:posted-credit,estimate:posted-credit-ordinary-cost});
    return {service:n>=8,receipt:n>=7?gross:null,posting:n>=9?posted:null,history,
      netSettlement:n>=10?'Recheck required':'Unknown',estimate:n>=9&&n<11?history.at(-1).estimate:null,
      estimateState:n===11?'Withdrawn':n>=9?'Illustrative':'Unknown',
      profit:null,cashChange:null,distribution:'Unavailable',learning:'Ineligible',expansion:false,release:false};
  }
  function summary(s,actor,id=work,fault=''){
    if(!admitted(actor,id))return denied();
    if(fault==='stale') return {status:409,error:'Stale view'};
    const n=s.n,role=actor.role,history=n!==s.head;
    const matched=n>=6&&s.confirmed&&fault!=='partial';
    const p={status:200,workId:work,n,role,history,mandate:data.mandate,executionAuthorityGranted:false};
    const revision=n+s.receipts.filter(r=>r.n<=n).length;
    const op=s.receipts.find(r=>r.role==='operator'&&r.n<=n);
    if(role!=='finance'){
      p.paused=!history&&s.paused;
      p.readiness=matched?'Matched':n>=5?'Unknown':n===4?'Revoked':'Pending';
      p.window=n===1?2:5;p.capacity=n<3?3:5;
      p.operatorReturn=op?.body.action||null;
      if(n>=5)p.attempt={...s.attempt};
      if(matched)p.evidence=observations();
      else if(n>=6&&fault==='partial')p.requestOnly=observations().request;
    }
    if(role==='owner'){
      p.objective={goal:data.goalUSD,metric:data.metric,verified:null};
      p.plan=comparePlans(data,{atlas:actor.canPlanAtlas,beacon:actor.canPlanBeacon});
      p.jobs=grantRows(data,['A','B','C','D']).map(({id,name,duration,due,usd})=>({id,name,duration,due,usd}));
      p.scenario=n===1?0:n===2?2:3;
    }
    if(role!=='operator') {
      p.ledger=ledger(n);
      // Superseded estimates are history even when the reviewer revisits a previous event.
      if(history&&n>=9){
        p.ledger.estimate=null;
        p.ledger.estimateState=s.head===11?'Withdrawn':'Superseded';
      }
      p.dispute=n===11?'Ordinary revenue comparison disputed · E09 / E10':null;
      p.localChallenge=n===11&&s.receipts.some(r=>r.role==='finance');
    }
    if(role==='operator'||role==='finance'&&n>=10){
      const term=role==='operator'?n===1?bindings.original:bindings.amended:bindings.basis;
      const eligible=!history&&fault!=='partial';
      const actions=!eligible?[]:role==='operator'?!op&&n===5?['RETURN']:!op&&n===6&&matched?['DELIVER']:[]:
         n===10&&!s.receipts.some(r=>r.role==='finance')?['VERIFY']:[];
      p.binding={program,revision,assignmentId:term.assignmentId,termsRevision:term.terms.revision,
        termsDigest:term.termsDigest,deliverable:term.terms.deliverable,actions};
      if(role==='finance'&&actions.length)p.review={criterionId:'ordinary-comparison',acceptance:'AUTHENTICATED_HUMAN_JUDGMENT',
        revision:10,cites:[9,10],deliveryValue:p.ledger.history[1]};
    }
    return p;
  }
  function command(p,action){
    const x=p.binding;
    if(!x?.actions.includes(action))return null;
    return {idempotencyKey:'demo:'+x.assignmentId+':'+p.n+':'+action,expectedRevision:x.revision,
      assignmentId:x.assignmentId,action,termsDigest:x.termsDigest,termsRevision:x.termsRevision,
      ...(action==='VERIFY'?{value:false}:action==='RETURN'?{reason:'R17_READBACK_UNKNOWN_DO_NOT_REPEAT'}:
        {value:{record:'R-17',request:p.attempt.request,source:'E06',readiness:'matched'}})};
  }
  function submit(s,actor,id,pid,body,fault=''){
    if(!admitted(actor,id)||pid!==program||!body||actor.role==='owner'||body.assignmentId!==actor.grant)return denied();
    const p=summary(s,actor,id,fault),x=p.binding;
    if(!x||p.history||fault||x.termsDigest!==body.termsDigest||x.termsRevision!==body.termsRevision)return {status:409};
    const seen=s.receipts.find(r=>r.body.idempotencyKey===body.idempotencyKey);
    if(seen)return seen.role===actor.role&&JSON.stringify(seen.body)===JSON.stringify(body)?
        {status:200,semanticReplay:true}:{status:409};
    if(x.revision!==body.expectedRevision)return {status:409};
    // Strict, deliberately smaller subset of the real action schema. No user-supplied grants or evidence.
    const expected=command(p,body.action);
    if(!expected||JSON.stringify(expected)!==JSON.stringify(body))return {status:403};
    s.receipts.push({n:s.n,role:actor.role,body:structuredClone(body)});
    if(body.action==='VERIFY')advance(s,11);
    return {status:200,semanticReplay:false};
  }
  function pause(s,actor,paused){
    if(!admitted(actor,work)||actor.role!=='owner'||s.head!==s.n||typeof paused!=='boolean')return denied();
    s.paused=paused;return {status:200,scope:'R-17',paused};
  }
  return {fresh,advance,recover,session,summary,submit,command,send,reconcile,grant,initialTarget,observations,pause};
}

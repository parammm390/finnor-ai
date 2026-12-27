const r=rehearsal(fixture),$=id=>document.getElementById(id);
const iconPaths={
  user:'M16 20v-2a4 4 0 0 0-4-4H8a4 4 0 0 0-4 4v2M14 7a4 4 0 1 1-8 0 4 4 0 1 1 8 0M18 11l2 2 3-4',
  crew:'M3 15h18M5 14a7 7 0 0 1 5-7m4 0a7 7 0 0 1 5 7M10 10V5h4v5M4 18h16',
  bank:'M3 9h18L12 4 3 9ZM5 12v5m5-5v5m4-5v5m5-5v5M3 20h18',
  next:'M9 6l6 6-6 6',prev:'M15 6l-6 6 6 6',arrow:'M4 12h16m-6-6 6 6-6 6',down:'M6 9l6 6 6-6',
  upRight:'M6 18 18 6M7 6h11v11',settings:'M3 7h6m4 0h8M3 17h11m4 0h3M13 7a2 2 0 1 1-4 0 2 2 0 1 1 4 0M18 17a2 2 0 1 1-4 0 2 2 0 1 1 4 0',
  book:'M4 5a2 2 0 0 1 2-2h11v18H6a2 2 0 0 1-2-2V5ZM4 19a2 2 0 0 1 2-2h11M8 7h5M8 11h3',
  link:'M9 15l6-6M7 12l-2 2a4 4 0 1 0 6 6l3-3M17 12l2-2a4 4 0 1 0-6-6l-3 3',
  lock:'M5 10h14v10H5zM8 10V7a4 4 0 1 1 8 0v3m-4 4v2',
  check:'M5 12l5 5L20 7',pause:'M8 5v14M16 5v14',play:'M7 4v16l13-8Z',
  close:'M6 6l12 12M18 6 6 18',reset:'M4 10a8 8 0 1 1 1 7M4 4v6h6',
  time:'M21 12a9 9 0 1 1-18 0 9 9 0 0 1 18 0M12 7v5l3 2',
  info:'M21 12a9 9 0 1 1-18 0 9 9 0 0 1 18 0M12 11v5m0-9v.4',
  shield:'M12 3 4 6v6c0 5 6 8 8 9 2-1 8-4 8-9V6L12 3ZM9 12l2 2 4-4',
  warning:'M12 3 2 20h20L12 3ZM12 9v4m0 3v.2',
  stack:'M3 7l9-4 9 4-9 4zM3 12l9 4 9-4M3 17l9 4 9-4',
  flag:'M5 21V4m0 1c5-5 9 4 15-1v10c-6 5-10-4-15 1',
  list:'M4 6h2m4 0h10M4 12h2m4 0h10M4 18h2m4 0h10',
  target:'M21 12a9 9 0 1 1-18 0 9 9 0 0 1 18 0M17 12a5 5 0 1 1-10 0 5 5 0 1 1 10 0M12 12h.1',
  dot:'M19 12a7 7 0 1 1-14 0 7 7 0 1 1 14 0', path:'M5 7h9a3 3 0 1 1 0 6H9a3 3 0 1 0 0 6h10m-3-3 3 3-3 3M5 4v6'
};
const I=(name,w=17)=>`<svg aria-hidden="true" width="${w}" height="${w}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="${iconPaths[name]}"/></svg>`;
const logo=`<svg width="29" height="29" viewBox="0 0 32 32" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="2.4"><path d="M29 11A14 14 0 1 0 29 21M24 12A9 9 0 1 0 24 20M19 13A4.2 4.2 0 1 0 19 19"/><path stroke="#58b4ff" d="M15 16h16"/></svg>`;
const cash=x=>x==null?'Unknown':'$'+x.toLocaleString('en-US');
const num=n=>String(n).padStart(2,'0');
const cap=v=>v[0].toUpperCase()+v.slice(1);
const B=(id,label,cls='',attrs='')=>`<button type="button" id="${id}" class="${cls}" ${attrs}>${label}</button>`;
const pressed=x=>'aria-pressed="'+!!x+'"';
const badge=(t,c='')=>`<span class="badge ${c}"><i></i>${t}</span>`;
const cite=n=>B('cite-'+n,`${I('link',13)}E${num(n)}`,'cite',`aria-label="Inspect event ${n} evidence"`);
const row=(a,b,c='')=>`<div class="pair"><span>${a}</span><b class="${c}">${b}</b></div>`;
const section=(title,inside,extra='',cls='')=>`<section class="panel ${cls}"><div class="line"><h2>${title}</h2>${extra}</div>${inside}</section>`;
const textMap=[
  ['Signed order','Two hours are needed by hour 2. Beacon already has the crew.','Blocked','amber'],
  ['Window amended','Atlas can finish by hour 5. The crew is still booked through hour 3.','Stale approval','amber'],
  ['Crew extended','The crew can now cover hours 4 and 5. The revised plan needs fresh approval.','Approval needed','amber'],
  ['Approval withdrawn','The signer withdrew before dispatch. Beacon keeps its original hours.','Dispatch blocked','red'],
  ['Reply lost','A fresh approval covered one change. The worker restarted without a reply.','Unknown','amber'],
  ['Readback matched','The request and target agree on R-17 readiness. Service is still unverified.','Partial','blue'],
  ['Cash arrives first','Treasury matched a gross receipt. Service evidence and controller review are still open.','Partial','amber'],
  ['Service accepted','Telemetry and customer acceptance agree. The controller still needs to review the line.','Partial','blue'],
  ['Controller records','The controller posted the service line. The ordinary revenue assumption still needs review.','Illustrative','blue'],
  ['Late credit','A credit changed the original period. Check the comparison and reconcile settlement again.','Under review','amber'],
  ['Finance rejects','Finance disputes the ordinary revenue assumption. The original posting remains in history.','Withdrawn','red']
];
const roles=['owner','operator','finance'], roleIcons=['user','crew','bank'];
const planLabels=['Neither','Hours only','Window only','Both'];
const storageSlot='centropy.rehearsal.08.'+fixture.caseHash.slice(0,12);
let s=r.fresh(),role='owner',choice=null,pin=null,fault='',notice='',serial=0,held=null,busy=false,restoreFocus='',scope,view,canStore=true;
const modal=$('dialog');
const valid=()=>!location.search&&(!location.hash||location.hash==='#work/'+fixture.work);
const byRole=()=>r.session(role);
const asOf=()=>r.summary(s,scope,valid()?fixture.work:null,fault);
function save(){
  // Store only the public replay cursor, selections and finite action choices. Reconstruct reads on reload.
  const snap={role,n:s.n,head:s.head,paused:s.paused,attempt:s.attempt,actions:s.receipts.map(x=>[x.n,x.role,x.body.action]),choice,pin,fault};
  try {sessionStorage.setItem(storageSlot,JSON.stringify(snap))}catch{canStore=false}
}
function restore(){
  try{
    const a=JSON.parse(sessionStorage.getItem(storageSlot));if(!a)return;
    if(!roles.includes(a.role)||!Number.isInteger(a.n)||!Number.isInteger(a.head)||a.n<1||a.head>11||a.head<a.n)throw Error();
    const w=r.recover(a);
    s=w;role=a.role;choice=role==='owner'&&[0,1,2,3].includes(a.choice)?a.choice:null;
    pin=role!=='operator'&&[9,10].includes(a.pin)&&a.pin<=s.n?a.pin:null;
    fault=['stale','partial'].includes(a.fault)?a.fault:'';
  }catch{fault='stale';notice='Saved rehearsal unavailable. Start a new rehearsal in Replay tools.'}
}
// The public event selector is separate from each role's assignment and data.
function titleAt(n){return fixture.data.events[n-1][1]}
function trail(){
  return `<nav class="trail" aria-label="Replay events"><div class="line trailtop"><h2>Event trail</h2><span class="count">${num(s.n)} / 11</span></div>${
    [[1,3,'Planning'],[4,6,'Readiness'],[7,11,'Review']].map(([start,end,name])=>`<div class="phase"><div class="eyebrow">${name}</div>${
      Array.from({length:end-start+1},(_,i)=>i+start).map(n=>B('event-'+n,`<span class="num">${n<s.n?I('check',15):num(n)}</span><span>${titleAt(n)}</span>${n===s.n?I('next',15):''}`,
      'event '+(s.n===n?'here':n<s.n?'past':''),`data-event="${n}" aria-label="Event ${n}, ${titleAt(n)}" ${s.n===n?'aria-current="step"':''}`)).join('')}</div>`).join('')}
    <div class="endtrail">${B('restart',I('reset')+'Restart rehearsal','text')}</div></nav>`;
}
function header(denied){
  return `<header><div class="topbar"><div class="brand">${logo}Centropy</div>
  ${denied?'':`<div class="crumb">Work ${I('next',14)} <strong>M-17</strong></div>`}
  <div class="demo"><span class="demo-label"><i></i>Local demo</span>
  ${denied?'':`<nav class="roles" aria-label="Demo role">${roles.map((v,i)=>B('role-'+v,I(roleIcons[i])+cap(v),'',pressed(v===role))).join('')}</nav>`}</div>
  ${denied?'':B('tools',I('settings',19)+'<span>Replay tools</span>','secondary','aria-label="Replay tools"')}
  </div></header>`;
}
// A family of contour lines around a single crest. Decorative, never a chart of progress.
function contours(kind=0){
  return `<svg aria-hidden="true" class="contours" viewBox="0 -16 400 176" preserveAspectRatio="none"><defs>
  <linearGradient id="silk"><stop stop-color="#387cff" stop-opacity="0"/><stop offset=".34" stop-color="#2587ff" stop-opacity=".5"/><stop offset=".7" stop-color="#51bcff"/><stop offset="1" stop-color="#286dff" stop-opacity=".7"/></linearGradient>
  </defs>${Array.from({length:48},(_,i)=>{
    const u=i/47;
    return `<path d="M-10 ${99+u*65} C100 ${72+u*124} 145 ${210-u*160} 248 ${67+u*49} S360 ${24+u*160} 430 ${61-u*100}" stroke="url(#silk)" stroke-width=".85" opacity="${.9-u*.53}" fill="none"/>`
  }).join('')}</svg>`;
}
function goal(p){
  return `<section class="panel goal">${contours()}<div class="eyebrow">${I('target',16)} Annual objective</div>
    <div class="big" aria-label="One billion US dollars">$1<span>B</span></div><div class="goal-sub">Additional annual<br>operating profit</div>
    <div class="line progress"><span>Verified progress</span>${badge('Unknown')}</div></section>`;
}
function schedule(p){
  const opt=choice??p.scenario, plan=p.plan[opt];
  const notes=['Beacon fills hours 1–3. Atlas needs two consecutive hours by hour 2.',
    'Hours 4–5 are free, but Atlas would miss the original hour 2 deadline.',
    'Atlas can wait until hour 5, but no crew hours remain after Beacon.',
    'Keep Beacon in hours 1–3. Atlas fits in hours 4–5 and finishes on time.'];
  const slots=plan=>plan.kept.slots.concat(Array(5-plan.kept.slots.length).fill('lock'));
  const explanation=opt===p.scenario?'Current terms':'What if';
  const grid=`<div class="grid schedule-head"><span>Scenario</span>${[1,2,3,4,5].map(h=>`<span>H${h}</span>`).join('')}<span>Plan value</span></div>
    ${p.plan.map((v,i)=>B('plan-'+i,`<span class="plan-name">${planLabels[i]}${i===p.scenario?'<i class="now" title="Current terms" aria-label="Current terms"></i>':''}</span>
      ${slots(v).map((x,k)=>x==='A'&&k===4?'':`<span class="slot ${x||'idle'}">${x==='lock'?I('lock',14):x==='A'?'A':x||'–'}</span>`).join('')}
      <strong>${cash(v.kept.value)}</strong>`,'grid scenario',pressed(opt===i)+` aria-label="${planLabels[i]}${i===p.scenario?', current terms':''}, ${cash(v.kept.value)}, ${slots(v).map(x=>x||'free').join(', ')}"`)).join('')}`;
  return section('Crew schedule',`<p class="muted">Compare the four plans with Beacon’s hours held fixed.</p>
    <div class="board">${grid}</div>
    <div class="legend">${['B','C','D','A'].map(id=>`<span><i class="${id}"></i>${p.jobs.find(j=>j.id===id).name.replace('Beacon ','').replace('Atlas ','').replace(/^./,v=>v.toUpperCase())}</span>`).join('')}<span>${I('lock',13)}Closed</span></div>
    <div class="plan-note"><div class="line"><b>${explanation} · ${planLabels[opt]}</b><strong class="${plan.delta?'mint':''}">${plan.delta?'+'+cash(plan.delta):'$0'} <small>vs. initial</small></strong></div>
    <p>${notes[opt]}</p></div>
    <div class="footline"><span>${I('info',15)}Plan values compare schedules only.</span>${B('jobs','Job details '+I('upRight',14),'text blue')}</div>`,
    '<span class="quiet">'+I('crew',18)+'1 crew</span>','planner');
}

function readback(p){
  const n=p.n,known=!!p.evidence,requestKnown=known||!!p.requestOnly;
  const check=(label,text,ok)=>`<div class="traceitem"><div class="seal ${ok?'good':''}">${I(ok?'check':'time',18)}</div><div><b>${label}</b><p>${text}</p></div></div>`;
  return section('Readiness record',`<div class="change"><div><span class="quiet">Record</span><b>R-17</b></div><span class="bar"></span>
    <div><span class="quiet">Field</span><b>ready</b></div>
    <div><span class="quiet">Intended change</span><b>false ${I('arrow',16)} true</b></div></div>
    <div class="trace">
    ${check('Scoped approval',n===1?'Original terms only. The plan cannot fit.':n===2?'The amended window invalidates the old approval.':n===3?'A new approval is required for the revised plan.':n===4?'Revoked before dispatch. No change sent.':'Fresh approval for one field on the existing Atlas record.',n>=5)}
    ${check('Original request',requestKnown?'readiness-17 matched the Atlas account, R-17 and the ready field.':n>=5?'readiness-17 may have reached the destination. The reply is missing.':'No request sent.',requestKnown)}
    ${check('Independent target read',known?'Version 2 shows ready = true for the same request. Only readiness is confirmed.':n>=5?'No matching target read is available. Keep the outcome unknown.':'Awaiting the original request.',known)}
    </div>
    ${n>=5?B('inspect',I('book')+(known?'Inspect both reads':'Check original request and target'),'secondary wide'):''}`,
    badge(p.readiness,known?'green':n===4?'red':'amber'),'readback');
}
function assignment(p){
  const x=p.binding;
  const returned=p.operatorReturn==='RETURN',done=!!p.operatorReturn;
  const action=x.actions[0];
  return section('Your assignment',`<div class="assignment-sub">Check Atlas readiness on R-17 and return one response.</div>
    ${row('Service window','By hour '+p.window)}
    ${row('Crew available','Through hour '+p.capacity)}
    ${row('Terms','Revision '+x.termsRevision)}${row('New dispatch',p.paused?'Paused':'Unavailable','amber')}
    ${B('terms','Inspect current terms '+I('upRight',15),'text blue terms')}
    <div class="inset">${done?`<b class="mint">${I('check',16)} ${returned?'Exception returned':'Evidence returned'}</b><p>${returned?'The reply was unknown at E05. The original check stays with its owner.':'Only the matched readiness evidence was returned.'} The assignment cannot be submitted again.</p>`:
      action==='RETURN'?'<b>Do not resend</b><p>Return the uncertainty to the original owner for reconciliation. No field change will be attempted.</p>':
      action==='DELIVER'?'<b>Ready to return</b><p>Return the matched evidence only. This cannot certify service.</p>':
      '<b>No response due here</b><p>'+ (p.history?'This is an earlier event.':p.n<5?'Wait for the approved request and its evidence.':'The response is unavailable at this event.')+'</p>'}
    ${action?B('respond',action==='RETURN'?'Return unknown '+I('arrow'):'Return evidence '+I('arrow'),'primary wide'):''}</div>`,
    '<span class="quiet">R-17</span>');
}
function nextMove(p){
  const steps=[
    ['Request both changes','Agree on hour 5 with the customer. Secure hours 4 and 5 from the capacity owner. Keep Beacon’s bookings.'],
    ['Confirm crew capacity','The customer accepted hour 5. Ask the capacity owner for hours 4 and 5. Discard the old approval.'],
    ['Get fresh approval','The signer must approve the revised R-17 change before dispatch.'],
    ['Hold the change','The signer withdrew. Only a new, scoped decision can authorize a send.'],
    ['Reconcile once','The original owner must check the request and destination independently. Never resend.'],
    ['Check service delivery','Wait for service telemetry and customer acceptance. Readiness alone is insufficient.'],
    ['Match activation evidence','Operations must verify service. The gross receipt cannot settle that question.'],
    ['Request controller review','Service is supported. Wait for the controller to record the line.'],
    ['Verify the comparison','Finance must check ordinary revenue and incremental costs before attributing profit.'],
    ['Review the credit','Finance must challenge or substantiate the comparison. Treasury must check net settlement again.'],
    ['Rebuild the comparison','Finance needs a supported ordinary case. Treasury still owes a net settlement check.']
  ];
  const [title,body]=steps[p.n-1];
  return section('Next action',`<h3>${title}</h3><p>${body}</p>
    ${p.history?'':`<div class="pause-row">${B('pause',I(p.paused?'play':'pause',16)+(p.paused?'Resume R-17':'Pause R-17'),'secondary wide')}<small>${p.paused?'New R-17 sends paused.':'Only new R-17 sends.'} ${p.n<5?'Beacon continues.':'Readback continues.'}</small></div>`}`,I('path',20),'move');
}
function proof(p){
  const f=p.ledger;
  return section('Evidence status',`<div class="proofrows">${p.role==='owner'?row('Readiness',p.readiness,p.readiness==='Matched'?'mint':''):''}
    ${row('Service',f.service?'Accepted':'Unverified',f.service?'mint':'')}
    ${row('Gross receipt',cash(f.receipt),f.receipt?'white':'')}
    ${row('Booked line',cash(f.posting))}
    ${row('Net settlement',f.netSettlement,p.n>=10?'amber':'')}
    ${row('Incremental profit','Unknown')+row('Cash change','Unknown')+row('Distribution',f.distribution)+row('Learning',f.learning)}</div>
    <small class="muted">No live claims, transfers, expansion or release.</small>`,I('shield',19),'proof');
}
function comparison(p){
  const f=p.ledger,latest=f.history.at(-1),sel=f.history.find(x=>x.rev===pin)||latest;
  if(!latest){
    const m=p.n<7?'The controller line and comparison have not arrived.':p.n===7?'Treasury matched the receipt first. Service and booking remain unverified.':'Service has supporting evidence. The controller line is still missing.';
    return section('Service comparison',`<div class="empty"><div class="seal">${I('book',26)}</div><h3>Waiting for the posting</h3><p>${m}</p></div>
      ${row('Gross receipt',cash(f.receipt))+row('Service',p.n>=8?'Accepted':'Unverified')+row('Controller line','Pending')+row('Profit estimate','Unknown')}`,badge('Partial','amber'));
  }
  const inactive=f.estimate===null,past=sel!==latest||inactive,green=past?'':'mint';
  const line=(name,val,ref='',sub=false,accent='')=>`<div class="ledger-line ${accent}"><span>${name} ${ref}</span><b>${sub?'−':''}${cash(val)}</b></div>`;
  return section('Service comparison',`<div class="ledger-tabs">${f.history.map(h=>B('pin-'+h.rev,h.rev===9?'E09 · Original':'E10 · Revised','',pressed(h===sel))).join('')}</div>
    <div class="result">${inactive?'<div class="muted">Estimate status</div><div class="big red" id="estimate">'+f.estimateState+'</div><p class="archive">Historical calculation · E'+num(sel.rev)+' · '+cash(sel.estimate)+'</p>':`<div class="muted">${past?'Historical calculation':'Illustrative profit estimate'}</div><div class="big ${green}" id="estimate">${cash(sel.estimate)}${past?'<small>Historical only</small>':''}</div>`}</div>
    <div class="spectrum" aria-hidden="true">${[sel.estimate,sel.ordinary,sel.cost,sel.credit].map((v,i)=>v?`<i class="part-${i}" style="flex:${v}"></i>`:'').join('')}</div>
    <div class="calc">${line('Service line',sel.posted,cite(9))}
    ${sel.credit?line('<i class="part-3"></i>Late credit',sel.credit,cite(10),true,'red'):''}
    ${sel.credit?line('Adjusted line',sel.adjusted,'',false,'subtotal'):''}
    ${line('<i class="part-1"></i>Ordinary revenue',sel.ordinary,'<span class="ref">E09</span>',true)}
    ${line('<i class="part-2"></i>Incremental costs',sel.cost,'<span class="ref">E09</span>',true)}</div>
    <div class="line net"><b>${past?'Current estimate':'Illustrative difference'}</b><strong class="${inactive?'red':'mint'}">${inactive?f.estimateState:cash(f.estimate)}</strong></div>
    <p class="muted calc-note">${f.estimateState==='Withdrawn'?'Finance rejected the ordinary comparison. No estimate counts toward the goal.':inactive?'A later revision supersedes this calculation. Open the latest event.':p.n===10?'The credit applies once to the original period. Net settlement still needs a fresh check.':'Ordinary service revenue is the baseline. The crew plan is a separate comparison.'}</p>`,
    badge(f.estimateState,inactive?'red':'amber'),'ledger');
}
function financeReview(p){
  const active=p.review&&(!pin||pin===10);
  return section('Finance review',`<h3>${p.n===11?'Comparison disputed':p.n===10?'Can the baseline stand?':'No decision due'}</h3>
    <p>${p.n===11?'The E09 ordinary assumption was challenged against E10. Keep the posting and credit in history.':
    p.history?'Earlier events are read-only.':p.n===10?'Review the $50,000 ordinary revenue comparison for the original service period. Your assignment covers this assumption only.':'A challenge needs a current, assigned comparison and independent review.'}</p>
    ${p.n===10?`<div class="scope-note">${row('Cited basis','E09 + E10')+row('Terms','Revision '+p.binding.termsRevision)}
    ${B('terms','Inspect review terms '+I('upRight',15),'text blue terms')}</div>`:''}
    ${active?B('respond',I('flag')+'Challenge comparison','primary wide'):p.review?B('pin-current','Return to E10 '+I('arrow'),'secondary wide'):''}
    ${p.n===11?`<div class="inset"><b>${p.localChallenge?'Local challenge recorded':'Public example · E11'}</b><p>No posting, settlement or payment was changed.</p></div>`:''}`,I('bank',20),'move');
}
function content(p){
  const n=p.n;
  let [label,subtitle,state,tone]=textMap[n-1];
  if(role==='operator'&&n>=7)[label,subtitle,state,tone]=['Readiness record','Your assignment covers the readiness field only. Later reviews do not change that scope.','Read only','blue'];
  if(role==='finance'&&n<=4)[label,subtitle,state,tone]=['Preparing evidence','This review opens when there is a current comparison to check.','Pending',''];
  if(n>=9&&role!=='operator'&&p.history){state=p.ledger.estimateState;tone='red';subtitle='Historical evidence only. A later review changed the comparison.'}
  if(fault==='partial')[label,subtitle,state,tone]=['Incomplete read','The independent target read is missing. Keep the result unknown and do not repeat the change.','Partial','amber'];
  const heading=role==='owner'?'Atlas activation':role==='finance'?'Financial review':'Atlas readiness';
  const main=role==='owner'?(n<5?schedule(p):n<7?readback(p):n<9?proof(p):comparison(p)):role==='operator'?readback(p):comparison(p);
  const aside=role==='owner'?goal(p)+nextMove(p):role==='operator'?assignment(p):financeReview(p);
  const more=role==='operator'?'':role==='owner'&&n<9?
    (n===7||n===8?readback(p):''):proof(p);
  return `<div class="page-heading"><div class="line"><div class="title"><h1 id="heading" tabindex="-1">${heading}</h1>${badge(state,tone)}</div>
    <div class="navbuttons">${B('prev',I('prev',18),'secondary','aria-label="Previous event" '+(n===1?'disabled':''))}${B('next',(n===11?'Restart':'Next event')+I(n===11?'reset':'next',16),'primary')}</div></div>
    <div class="intro"><b>${label}</b><span>${subtitle}</span></div></div>
    ${p.history?`<div class="alert">${I('time')}Earlier event · read only ${B('latest','Go to latest '+I('arrow',14),'text blue')}</div>`:''}
    ${p.paused?`<div class="alert">${I('pause')}R-17 paused · New sends blocked. Independent checks continue.</div>`:''}
    ${fault?`<div class="alert">${I('warning')}Partial evidence ${B('refresh','Refresh','text blue')}</div>`:''}
    <div class="workgrid"><div class="column">${main}${role==='owner'&&n>=5&&p.operatorReturn?`<div class="notification">${I('check')}${p.operatorReturn==='RETURN'?'Operator returned an unresolved read at E05.':'Operator returned readiness evidence at E06.'}</div>`:''}</div>
    <div class="column side">${aside}</div></div>
    ${more?`<div class="lower">${more}</div>`:''}
    <footer>${I('shield',15)}Synthetic data only · No live actions<span>${B('about','How to replay '+I('info',14),'text')}</span></footer>`;
}

function focusId(id){
  const t=$(id)||$('heading')||$('tools')||$('recover');if(!t)return;
  t.focus({preventScroll:true});
  const rect=t.getBoundingClientRect();
  if(rect.top<0||rect.bottom>innerHeight)t.scrollIntoView({block:'nearest'});
}
function draw(focus='',top=false,accepted=null){
  if(modal.open)modal.close();
  modal.replaceChildren();
  serial++;scope=byRole();view=accepted??asOf();
  const denied=view.status===404;
  if(denied){notice='';choice=pin=null;held=null;fault=''}
  const alert=notice||(!canStore?'Storage unavailable. This tab cannot preserve progress after reload.':'');
  $('app').innerHTML=header(denied)+(denied?
    `<main class="unavailable" role="alert">${I('lock',32)}<h1 id="heading" tabindex="-1">Work unavailable</h1><p>This link cannot be opened in this view.</p>${B('recover','Return to rehearsal','primary')}</main>`:
    `<div class="layout"><aside class="sidebar">${trail()}</aside><main>
      ${B('timeline',I('list')+'M-17 · '+num(s.n)+' / 11 · '+titleAt(s.n)+I('down',15),'compact')}
      ${held?`<div class="alert">${I('time')}Demo read held ${B('release','Deliver response','text blue')}</div>`:''}
      ${alert?`<div class="notification" role="status">${I('info')}<span>${alert}</span>${B('dismiss',I('close',15),'text','aria-label="Dismiss message"')}</div>`:''}
      ${view.status===409?`<section class="unavailable"><div class="seal">${I('time',26)}</div><h1 id="heading" tabindex="-1">Stale view</h1><p>Terms or access may have changed. Current details and actions are hidden until a fresh read.</p>${B('refresh',I('reset')+'Refresh','primary')}</section>`:content(view)}
    </main></div>`);
  if(!denied)save();
  if(top)window.scrollTo(0,0);
  if(focus)focusId(focus);
}
function speak(v){$('live').textContent=v}
function show(title,body,opener){
  if(!modal.open)restoreFocus=opener;
  modal.innerHTML=`<div class="line"><h2 id="dialog-title">${title}</h2>${B('close',I('close',19),'icon','aria-label="Close"')}</div>${body}`;
  if(!modal.open)modal.showModal();
  const start=modal.querySelector('[aria-current]')||$('close');start.focus();
}
function closeDialog(){modal.close();modal.replaceChildren();focusId(restoreFocus)}
modal.addEventListener('cancel',e=>{e.preventDefault();closeDialog()});
modal.addEventListener('click',e=>{if(e.target===modal&&e.clientX!==0){const a=modal.getBoundingClientRect();if(e.clientX<a.left||e.clientX>a.right||e.clientY<a.top||e.clientY>a.bottom)closeDialog()}});
function confirm(title,body,label,action,id){
  show(title,`<div class="bodycopy">${body}</div><div class="actions">${B('cancel','Cancel','secondary')}${B('confirm',label,'primary',`data-do="${action}"`)}</div>`,id);
}
function move(n){
  const outcome=r.advance(s,n);
  if(outcome==='PAUSED')notice='R-17 is paused. Resume at the latest event as Owner before replaying the send.';
  else {
    fault='';choice=null;
    if(pin>n)pin=null;
    speak('Event '+n+', '+titleAt(n)+' in the '+role+' view.');
  }
  draw('heading',true);
}
function toolButton(id,text,desc,icon){
  return B(id,`${I(icon,20)}<span><b>${text}</b><small>${desc}</small></span>${I('next',16)}`,'tool');
}
function showTools(){
  show('Replay tools',`<p>These scenarios run entirely in this tab. Nothing is sent.</p><div class="tools">
    ${toolButton('hold','Hold a response','Switch roles, then deliver the old read.','time')}
    ${toolButton('stale','Simulate stale terms','Withdraw the view until you refresh.','reset')}
    ${toolButton('missing','Remove a target read','Inspect an incomplete readback at event 06.','book')}
    ${toolButton('deny','Open a denied link','Test an unavailable Work address.','lock')}
    ${toolButton('restart-tools','Start over','Clear the local trail and responses.','play')}
    ${toolButton('about-tools','How to replay','See the steps and boundaries.','info')}</div>`,'tools');
}
function showTerms(p,id){
  const x=p.binding;
  show('Assignment terms',`<p>${x.deliverable}.</p><div class="facts">${row('Program revision',x.revision)+row('Terms revision',x.termsRevision)}
    ${role==='operator'?row('Service due','Hour '+p.window)+row('Record','R-17 · ready')+row('Required slots','Two consecutive'):row('Independent review','Ordinary revenue')+row('Citations','E09 and E10')}
    ${row('Subdelegation','Unavailable')+row('Effect authority','None')}</div>
    <p class="muted">Assignment</p><code>${x.assignmentId}</code><p class="muted">Terms digest</p><code>${x.termsDigest}</code>
    <p class="muted">These are synthetic bindings. Only the signed server can provide actual current terms and authority.</p>`,id);
}
function handle(id,btn){
  const p=view;
  if(busy||!btn.isConnected)return;
  if(id==='recover'){location.replace(location.href.split(/[?#]/)[0]+'#work/'+fixture.work);return}
  if(!valid()){draw('heading');return}
  if(id==='close'||id==='cancel')return closeDialog();
  if(id==='tools')return showTools();
  if(id==='timeline')return show('Event trail',trail().replaceAll('id="event-','id="mobile-').replace('id="restart"','id="restart-tools"'),'timeline');
  if(btn.dataset.event){notice='';return move(Number(btn.dataset.event))}
  if(id==='about'||id==='about-tools')return show('How to replay',`<div class="bodycopy"><p>Use Next event or select a point in the trail. Changing demo roles keeps the same Work. Earlier events are read-only.</p>
    <ol><li><b>Owner</b> · Compare crew plans, then pause or resume R-17. A pause blocks new sends.</li><li><b>Operator</b> · At 05, inspect the missing reply. Return the exception or wait for 06 and return matched evidence once.</li>
    <li><b>Finance</b> · At 10, inspect E09 and E10. Select the revised comparison to challenge the ordinary revenue assumption. Reopen Owner to see the result.</li></ol>
    <p>The event controls replay public facts. They grant no authority. Assignment responses and the pause are local simulations. Reload preserves this tab’s choices when session storage is available.</p>
    <p><b>Corresponding FINNOR entry</b></p><code>${role==='owner'?'/centropy?view=work':role==='operator'?'/centropy/desk/work?workId=&lt;uuid&gt;':'/centropy/workforce?workId=&lt;uuid&gt;'}</code>
    <p>${role==='owner'?'Open the selected Work in its Investigation.':'Responses require a separate current workforce assignment.'} This offline example uses a synthetic Work ID.</p><code>${fixture.work}</code><p>Case SHA-256</p><code>${fixture.caseHash}</code></div>`,id);
  if(id==='restart'||id==='restart-tools'||id==='next'&&s.n===11)return confirm('Restart rehearsal?','<p>Clear the responses, pause and selections for this local run. The public example will start at the signed order.</p>','Restart','restart',id);
  notice='';
  if(id==='prev'||id==='next')return move(s.n+(id==='next'?1:-1));
  if(id==='latest')return move(s.head);
  if(id==='dismiss')return draw('heading');
  if(id.startsWith('role-')){
    if(role!==id.slice(5)){role=id.slice(5);choice=pin=null;fault='';speak(cap(role)+' view. Event '+s.n)}
    return draw(id,true);
  }
  if(id==='hold'){
    const version=serial,who=role,prior=structuredClone(p);
    let resolve;
    const request=new Promise(ok=>{resolve=ok});
    held=()=>resolve(prior);
    draw('release',true);
    const admittedAt=serial;
    request.then(result=>{
      // Even A → B → A and a same-role older Work read must lose.
      if(version+1!==admittedAt||admittedAt!==serial||who!==role||!valid()||result.workId!==view.workId)notice='Outdated response discarded. The current view was preserved.';
      else {notice='Current response applied.';return draw('heading',true,result)}
      draw('heading',true);
    });
    return;
  }
  if(id==='release'){const done=held;held=null;done?.();return}
  if(id==='deny'){modal.close();location.hash='work/unavailable';return}
  if(id==='stale'){fault='stale';return draw('refresh',true)}
  if(id==='refresh'){fault='';notice='Fresh local read. The selection is still attached to this Work.';return draw(pin?'pin-'+pin:choice!==null?'plan-'+choice:'heading',true)}
  if(id==='missing'){
    if(r.advance(s,6)!=='OK'){notice='Resume R-17 before replaying the send.';return draw('heading',true)}
    fault='partial';role='operator';choice=pin=null;return draw('heading',true)
  }
  if(id==='confirm'&&btn.dataset.do==='restart'){s=r.fresh();choice=pin=held=null;role='owner';fault='';return draw('heading',true)}
  if(p.status!==200)return;
  if(id.startsWith('plan-')){choice=Number(id.slice(5));draw(id);return speak(document.querySelector('.plan-note').innerText)}
  if(id.startsWith('pin-')){pin=id==='pin-current'?10:Number(id.slice(4));draw('pin-'+pin);return speak('Showing E'+num(pin)+'. '+$('estimate').innerText)}
  if(id==='terms')return showTerms(p,id);
  if(id==='jobs')return show('Crew commitments',`<p>One crew. Hours start at 1 and include the due hour. Each job must fit in consecutive slots.</p>${p.jobs.map(j=>row(j.id+' · '+j.name,cash(j.usd))+`<small>${j.duration} hour${j.duration===1?'':'s'} · Due by hour ${j.id==='A'?p.window:j.due}</small>`).join('')}
    <p>Planning grants are separate for Atlas and Beacon. B and C can trade places in the initial optimum. This rehearsal fixes B, C, D in that order for every replan.</p>`,id);
  if(id.startsWith('cite-')){
    const n=Number(id.slice(5));
    if(![9,10].includes(n)||n>p.n||role==='operator')return;
    return show('E'+num(n)+' · '+textMap[n-1][0],`<p>${fixture.data.events[n-1][2]}</p><code>case.json · events[${n-1}] · line ${16+n}</code><p>Public example · Original service period · USD</p>${p.ledger.estimateState==='Withdrawn'?'<p>Historical evidence only. The comparison is disputed.</p>':''}`,id)
  }
  if(id==='inspect'){
    const v=p.evidence;
    return show('Independent readback',`<p>Look up the original request and target separately. Never issue the change again.</p>${row('Account',p.attempt.account)+row('Request',p.attempt.request)+row('Original record','R-17 · ready')+row('Condition','false at v1 → true at v2')}
      <div class="inset">${row('Request read',v||p.requestOnly?'Applied · v1 → v2':'Unconfirmed')+row('Target read',v?'true · v2':'Unavailable')}</div>
      <p>${v?'Both reads match the account, request, record, field and version. Only readiness is confirmed.':'Outcome unknown. Return the exception or wait for independent evidence. No retry is available.'}</p>`,id)
  }
  if(id==='pause')return confirm(p.paused?'Resume R-17?':'Pause R-17?',`<p>${p.paused?'Lift the local hold on new sends. All terms and approvals must still be current.':'Block new sends for the readiness field only. Beacon commitments continue. A possible prior send must still be reconciled.'}</p>`,p.paused?'Resume':'Pause','pause',id);
  if(id==='respond'){
    const action=p.binding?.actions[0];if(!action)return;
    if(action==='VERIFY'&&p.review&&pin!==9)return confirm('Challenge the comparison?',`<p>Dispute the $50,000 ordinary revenue assumption in E09, carried into E10. The $68,000 estimate will be withdrawn in this rehearsal.</p>
      <div class="inset">${row('Review','E10 · original period')+row('Cited assumption','E09 · $50,000')+row('Judgment','Not supported')}</div>
      <p>The posting and credit stay in history. This response cannot move money or amend the ledger.</p>`,'Record challenge','VERIFY',id);
    if(action==='RETURN'||action==='DELIVER')return confirm(action==='RETURN'?'Return the exception?':'Return the evidence?',`<p>${action==='RETURN'?'Report unknown delivery to the original owner. Independent checks must continue.':'Return E06 as evidence that R-17 is ready. No service outcome is implied.'} This records your one local response without sending a field change.</p>`,'Confirm return',action,id);
  }
  if(id==='confirm'){
    const action=btn.dataset.do;
    busy=true;btn.disabled=true;
    const result=action==='pause'?r.pause(s,scope,!s.paused):
      r.submit(s,scope,p.workId,p.binding.program,r.command(p,action),fault);
    busy=false;
    if(result.status!==200)notice='The response was refused. Read the current assignment again.';
    else if(action==='VERIFY')notice='Challenge recorded against E10. The dependent estimate was withdrawn.';
    else if(action!=='pause')notice='Response saved in this rehearsal. No change was sent to the destination.';
    draw('heading',true);
  }
}
document.addEventListener('click',e=>{const btn=e.target.closest('button');if(btn&&!btn.disabled)handle(btn.id,btn)});
document.addEventListener('keydown',e=>{
  const btn=e.target.closest('button');if(!btn||e.ctrlKey||e.metaKey||e.altKey)return;
  const items=btn.closest('.roles,.trail,.ledger-tabs,.board');
  if(!items)return;
  const group=[...items.querySelectorAll('.roles button,.event,.ledger-tabs button,.scenario')];
  const i=group.indexOf(btn);if(i<0)return;
  let j;
  if(e.key==='Home')j=0;else if(e.key==='End')j=group.length-1;
  else if(['ArrowRight','ArrowDown'].includes(e.key))j=(i+1)%group.length;
  else if(['ArrowLeft','ArrowUp'].includes(e.key))j=(i-1+group.length)%group.length;
  if(j!==undefined){e.preventDefault();group[j].focus()}
});
window.addEventListener('hashchange',()=>draw('heading',true));
restore();draw();

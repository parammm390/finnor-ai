'use strict';
const fs=require('node:fs'),assert=require('node:assert/strict');
const {chromium}=require('playwright');
const {fixture:F,sha}=require('./fixtures.cjs');
const html=fs.readFileSync('08-workspace.html');
const url='http://127.0.0.1:3456/08-workspace.html';
const cases=[],shots=[],errors=[],requests=[],observedViews=[];
const check=(name,expected,observed)=>{
  assert.deepEqual(observed,expected,name);cases.push({name,expected,observed});
  console.log('PASS',name,JSON.stringify(observed));
};
(async()=>{
  const b=await chromium.launch({executablePath:process.env.CHROMIUM||chromium.executablePath(),args:['--disable-background-networking']});
  try{
    console.log('Browser',b.version(),'Playwright',require('playwright/package.json').version,'HTML SHA-256',sha(html));
    const ctx=await b.newContext({viewport:{width:1440,height:944},reducedMotion:'reduce',serviceWorkers:'block'});
    // Synthetic origin for sessionStorage. No listener. Fulfill only the HTML, before the network.
    await ctx.route('**/*',q=>{
      const req=q.request();
      if(req.isNavigationRequest()&&req.url().split('#')[0]===url&&req.method()==='GET'){
        requests.push('local document');
        return q.fulfill({status:200,contentType:'text/html; charset=utf-8',body:html});
      }
      errors.push('Unexpected request: '+req.method()+' '+req.url());return q.abort();
    });
    const p=await ctx.newPage();p.setDefaultTimeout(3800);
    p.on('pageerror',e=>errors.push(e.message));
    p.on('console',m=>{if(m.type()==='error')errors.push(m.text())});
    const l=sel=>p.locator(sel);
    const click=async id=>l('#'+id).click();
    const txt=async(sel='main')=>(await l(sel).innerText()).replace(/\s+/g,' ').trim();
    const exists=async id=>l('#'+id).isVisible();
    const focus=()=>p.evaluate(()=>document.activeElement.id);
    const key=k=>p.keyboard.press(k);
    const snap=async name=>{
      const path='results/screens/'+name+'.png';
      await p.mouse.move(1,1);await p.evaluate(()=>document.fonts.ready);
      await p.screenshot({path,fullPage:true,animations:'disabled'});shots.push(path);
    };
    const journal=()=>p.evaluate(()=>JSON.parse(sessionStorage.getItem(Object.keys(sessionStorage).find(k=>k.startsWith('centropy.rehearsal.08.')))));
    const role=async who=>click('role-'+who);
    const reset=async()=>{await click('tools');await click('restart-tools');await click('confirm')};
    const event=async n=>{
      if(await exists('timeline')){await click('timeline');await click('mobile-'+n)}
      else await click('event-'+n);
    };
    const doubleConfirm=async()=>{
      const el=await l('#confirm').boundingBox();
      await p.mouse.dblclick(el.x+el.width/2,el.y+el.height/2,{delay:8});
    };
    const checkFits=async()=>{
      const overflow=await p.evaluate(()=>[...document.querySelectorAll('body, main, .panel, .board, .scenario, dialog[open], .roles, .topbar, .change, .ledger-line, .pair, .proofrows')].filter(e=>e.clientWidth&&e.scrollWidth>e.clientWidth+1).map(e=>[e.className||e.nodeName,e.scrollWidth,e.clientWidth]));
      assert.deepEqual(overflow,[],JSON.stringify({viewport:p.viewportSize(),text:(await txt()).slice(0,95)}));
    };
    await p.goto(url);await l('#heading').waitFor();await p.evaluate(()=>document.fonts.ready);
    check('Real embedded font loaded',true,await p.evaluate(()=>document.fonts.check('400 14px Inter')&&[...document.fonts].some(f=>f.status==='loaded')));
    check('Owner, one Work and objective',[true,true,true,true],[(await txt('header')).includes('M-17'),await exists('plan-3'),(await txt()).includes('$1B'),(await txt()).includes('Unknown')]);
    await snap('01-owner');
    await l('#plan-0').focus();await key('End');await key('Enter');
    check('Keyboard select both and keep visible focus',['plan-3','true','solid',true],[await focus(),await l('#plan-3').getAttribute('aria-pressed'),await l('#plan-3').evaluate(el=>getComputedStyle(el).outlineStyle),(await txt('.plan-note')).includes('+$88,000')]);
    await click('jobs');check('Job facts visible',true,(await txt('dialog')).includes('$59,000'));
    await key('Escape');check('Escape restores trigger','jobs',await focus());
    await p.reload();check('Plan choice restored after reload','true',await l('#plan-3').getAttribute('aria-pressed'));
    await click('next');check('Changed window stale approval',[true,true],[(await txt()).includes('Stale approval'),(await journal()).n===2]);
    await event(3);await click('pause');await click('confirm');await event(5);
    check('Scoped hold blocks send but keeps booked jobs',[true,3,null,true],[(await journal()).paused,(await journal()).head,(await journal()).attempt,(await txt('.board')).includes('$159,000')]);
    await event(4);await p.reload();
    check('Revoked before dispatch, pause survives reload',[4,true,null,true],[(await journal()).head,(await journal()).paused,(await journal()).attempt,(await txt()).includes('signer withdrew')]);
    await click('pause');await click('confirm');await click('next');await role('operator');
    check('Operator sees one response and no owner numbers',[1,true,false,false],[await l('#respond').count(),(await txt()).includes('Return unknown'),(await txt()).includes('$'),await exists('pause')]);
    await click('terms');check('Current terms and assigned target',[true,true],[(await txt('dialog')).includes(F.bindings.amended.termsDigest),(await txt('dialog')).includes('Hour 5')]);await key('Escape');
    const retained=(await journal()).attempt;
    await p.reload();
    check('E05 restart remains unknown, original intent retained',[retained,'operator',true,0],[(await journal()).attempt,(await journal()).role,(await txt()).includes('Unknown'),(await journal()).actions.length]);
    await snap('05-lost-reply');
    await click('inspect');check('Missing read does not offer retry',[true,true,1],[(await txt('dialog')).includes('Unconfirmed'),(await txt('dialog')).includes('Unavailable'),await l('dialog button').count()]);await key('Escape');
    await click('respond');await doubleConfirm();
    check('Double click returns one unknown, no second submit',[[[5,'operator','RETURN']],false],[(await journal()).actions,await exists('respond')]);
    await click('next');await role('owner');check('Owner sees retained exception and matched record',[true,true],[(await txt()).includes('unresolved read at E05'),(await txt()).includes('Matched')]);
    await click('pause');await click('confirm');await click('inspect');
    check('Readback still accessible under post-send hold',true,(await txt('dialog')).includes('true · v2'));await key('Escape');
    await reset();await click('tools');await click('missing');
    check('Partial evidence, no action',[true,false],[(await txt()).includes('Incomplete read'),await exists('respond')]);
    await snap('06-partial');await click('inspect');
    check('Partial original read available, target unavailable',[true,true],[(await txt('dialog')).includes('Applied'),(await txt('dialog')).includes('Unavailable')]);await key('Escape');await click('refresh');await click('respond');await doubleConfirm();
    check('Matched return once',[[6,'operator','DELIVER']],(await journal()).actions);
    await p.reload();check('No duplicate on reload',false,await exists('respond'));
    await role('finance');await event(7);
    check('Cash first, no service or posting yet',[true,true,true],[(await txt()).includes('$150,000'),(await txt()).includes('Unverified'),(await txt()).includes('Pending')]);
    await event(8);check('Service accepted before booking',[true,true],[(await txt()).includes('Accepted'),(await txt()).includes('Pending')]);
    await event(9);await click('pin-9');await click('next');
    check('Selected E09 retained when E10 arrives, challenge blocked',[true,'true',false,true],[(await txt('#estimate')).includes('$88,000'),await l('#pin-9').getAttribute('aria-pressed'),await exists('respond'),(await txt('.net')).includes('$68,000')]);
    await click('tools');await click('stale');
    check('Stale withdraws prior content and responses',[true,false,false],[(await txt()).includes('Stale view'),(await txt()).includes('$'),await exists('respond')]);
    await click('refresh');check('Same-scope refresh restores selection and focus',['true','pin-9'],[await l('#pin-9').getAttribute('aria-pressed'),await focus()]);
    await p.reload();check('Pin survives actual document reload',['finance',10,'true'],[(await journal()).role,(await journal()).n,await l('#pin-9').getAttribute('aria-pressed')]);
    await click('tools');await click('hold');await click('release');await p.getByText(/Current response applied/).waitFor();
    check('Current response accepted, selection retained', 'true',await l('#pin-9').getAttribute('aria-pressed'));
    await click('tools');await click('hold');await role('operator');await click('release');
    await p.getByText(/Outdated response discarded/).waitFor();
    check('Delayed finance response delivered after role switch',[true,false,false,false],[(await txt()).includes('Outdated response discarded'),(await txt()).includes('$'),await exists('estimate'),await exists('respond')]);
    await role('finance');await click('tools');await click('hold');await role('owner');await role('finance');await click('release');
    await p.getByText(/Outdated response discarded/).waitFor();
    check('A-B-A scope changes also drop the old reply',true,(await txt()).includes('Outdated response discarded'));
    await click('dismiss');await click('pin-10');await click('terms');check('Scoped finance terms',true,(await txt('dialog')).includes(F.bindings.basis.termsDigest));await key('Escape');
    for(const n of [9,10]){await click('cite-'+n);check('Source link '+n,true,(await txt('dialog')).includes('line '+(16+n)));await key('Escape');assert.equal(await focus(),'cite-'+n)}
    check('Adjusted amount, recheck and challenge',['$68,000',true,true,true],[await txt('#estimate'),(await txt()).includes('$130,000'),(await txt()).includes('Recheck required'),await exists('respond')]);
    await snap('10-comparison');await click('respond');await snap('10-review');await key('Escape');
    check('Keyboard cancel, no commit',['respond',1],[await focus(),(await journal()).actions.length]);
    await key('Enter');await doubleConfirm();
    check('One challenge with two clicks',[11,[[6,'operator','DELIVER'],[10,'finance','VERIFY']],'Withdrawn',false],[(await journal()).n,(await journal()).actions,await txt('#estimate'),await exists('respond')]);
    await p.reload();await role('owner');
    check('Same Work after challenge, gross and posting historical',[true,true,true,true],[(await txt()).includes('Withdrawn'),(await txt()).includes('Booked line $150,000'),(await txt()).includes('Verified progress Unknown'),(await txt('header')).includes('M-17')]);
    await snap('11-owner');await role('finance');await event(10);check('Withdrawn state persists on older event','Withdrawn',await txt('#estimate'));check('Earlier event cannot reopen a challenge',false,await exists('respond'));await click('latest');
    await click('tools');await click('deny');await l('#recover').waitFor();
    const unavailable=await txt('#app');await p.reload();check('Denied deep link after reload, no details',[true,false,false,false],[(await txt()).includes('Work unavailable'),unavailable.includes('M-17'),unavailable.includes('$'),await exists('role-owner')]);await snap('denied');
    await p.goto(url+'#work/another');await l('#recover').waitFor();check('Missing and forbidden links show identical response',unavailable,await txt('#app'));
    await click('recover');await l('#role-finance').waitFor();check('Return to authorized selection',11,(await journal()).n);
    for(const [width,height] of [[1366,850],[360,800]]){
      await p.setViewportSize({width,height});await reset();
      for(let n=1;n<=11;n++){
        await event(n);
        for(const who of ['owner','operator','finance']){
          await role(who);await checkFits();
          const body=await txt();assert(!body.includes('Cedar'));
          if(who==='operator')assert(!body.includes('$'));
          if(who==='owner')assert(body.includes(F.data.events[n-1][1]));
          assert.equal((await journal()).n,n);
          assert.equal((await journal()).role,who);
          observedViews.push({width,n,who,heading:await txt('h1'),status:await txt('.title .badge'),action:await exists('respond')});
          if(width===360&&[[1,'owner'],[5,'operator'],[10,'finance'],[11,'finance']].some(([i,a])=>n===i&&who===a))await snap('360-'+n+'-'+who);
        }
      }
      check('11 × 3 views fit and navigated at '+width+' px',33,observedViews.filter(x=>x.width===width).length);
    }
    await reset();await click('timeline');await checkFits();await key('End');await key('Enter');
    check('360px trail via keyboard lands on event heading',[11,'heading'],[(await journal()).n,await focus()]);
    await reset();await event(10);await role('finance');await click('respond');await checkFits();await click('confirm');
    check('360px independent challenge','Withdrawn',await txt('#estimate'));
    await reset();await event(5);await role('operator');await click('respond');await checkFits();await click('confirm');
    check('360px lost reply return',[[5,'operator','RETURN']],(await journal()).actions);
    check('Browser errors and unexpected requests',[],errors);
    fs.writeFileSync('results/browser.json',JSON.stringify({browser:b.version(),html:sha(html),cases,observedViews,shots,requests,errors},null,2)+'\n');
    console.log('PASS',cases.length,'groups,',observedViews.length,'views,',shots.length,'screenshots.',requests.length,'in-memory document loads, no external requests.');
  } finally{await b.close()}
})().catch(e=>{console.error(e,errors);process.exitCode=1});

import assert from 'node:assert/strict'
import {execFileSync} from 'node:child_process'
import {createRequire} from 'node:module'
import {createServer} from 'node:http'
import {mkdtemp,readFile,writeFile,mkdir} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join,resolve} from 'node:path'
import {createHash} from 'node:crypto'
import {once} from 'node:events'

const root=resolve(process.env.FINNOR_REFRESH_ROOT??resolve(import.meta.dirname,'../..')),require=createRequire(join(root,'finnor-os/package.json'))
const output=process.argv[2],baseline=process.argv.find(a=>a.startsWith('--baseline='))?.slice(11)
assert(output?.startsWith('/')&&(!baseline||/^[a-f0-9]{40}$/.test(baseline)))
await mkdir(output,{recursive:false})
const directory=await mkdtemp(join(tmpdir(),'finnor-workspace-refresh-'))
const workspace='src/components/centropy/shell/CentropyWorkspace.tsx'
const authSource='src/components/centropy/lib/centropy-auth.tsx'
const override=baseline?execFileSync('git',['show',baseline+':'+workspace],{cwd:root,encoding:'utf8',maxBuffer:1024*1024}):null
const navigation=join(directory,'navigation.mjs')
await writeFile(navigation,`import {useSyncExternalStore} from 'react';
const subscribe=fn=>{window.addEventListener('popstate',fn);return()=>window.removeEventListener('popstate',fn)};
const current=()=>useSyncExternalStore(subscribe,()=>location.pathname+location.search,()=>location.pathname+location.search);
const push=history.pushState.bind(history)
history.pushState=(...args)=>{push(...args);window.dispatchEvent(new PopStateEvent('popstate'))}
window.__navigate=url=>history.pushState({},'',url);
export const usePathname=()=>{current();return location.pathname};
export const useSearchParams=()=>{current();return new URLSearchParams(location.search)};
export const useRouter=()=>({push:window.__navigate,replace:window.__navigate});`)
await require('esbuild').build({entryPoints:[join(root,'scripts/centropy/workspace-refresh.fixture.tsx')],
 outdir:join(directory,'assets'),bundle:true,splitting:true,format:'esm',platform:'browser',jsx:'automatic',
 external:['/fonts/*'],
 alias:{'@':join(root,'src'),'next/navigation':navigation,react:join(root,'node_modules/react'),'react-dom':join(root,'node_modules/react-dom')},
 nodePaths:[join(root,'node_modules')],
 define:{'process.env':JSON.stringify({NODE_ENV:'production',NEXT_PUBLIC_FINNOR_AUTH_PROVIDER:'workos'})},
 logLevel:'error',plugins:[{name:'pinned-workspace-baseline',setup(build){build.onLoad({filter:/CentropyWorkspace\.tsx$/},
  args=>override&&args.path===join(root,workspace)?{contents:override,loader:'tsx'}:undefined)}},
 {name:'isolated-resolved-auth-context-bridge',setup(build){build.onLoad({filter:/centropy-auth\.tsx$/},async args=>args.path===join(root,authSource)
  ?{contents:await readFile(args.path,'utf8')+'\nexport {CentropyAuthContext as __FixtureAuthContext}\n',loader:'tsx'}:undefined)}}]})
const id=n=>`10000000-0000-4000-8000-${String(n).padStart(12,'0')}`
const rootRef={entityType:'pe_fund',entityId:id(30)},at='2026-11-15T00:00:00.000Z'
let principal=1,mode='ok',held=[],pendingHash='a'.repeat(64),holdDecision=false,heldDecisions=[],extraPending=false;const calls=[],rows=[],submissions=[],settledActions=new Set()
const thread=n=>({id:id(n),title:`Authored Investigation ${n}`,summary:null,revision:1,activeWorkId:id(n+10),
 activeObjectiveLoopId:null,lastActivityAt:at,createdAt:at,summaryThroughSequence:0,activeReferences:[],unresolvedReferences:[],outcomeRefs:[]})
const pendingEffect=(workId,extra=false)=>({id:id((workId===id(50)?70:71)+(extra?2:0)),workId,actionType:'update_record',status:'pending',summary:'Authored exact effect',createdAt:at,
 groundedPayload:{},predicted:null,businessEffect:{semanticHash:pendingHash,operation:{name:'update_record'},targets:[{type:'pe_fund',id:rootRef.entityId}],
  delta:{operation:'update',values:{status:'reviewed'}},before:[],expected:{observation:'Exact recorded status'},authority:{capability:'update_record',risk:'bounded'},approval:{summary:'Human decision'},reversibility:{classification:'reversible'}},
 businessEffectStatus:'pending',canCurrentEmployeeApprove:true,critic:null,receipt:null})
const workActions=workId=>[pendingEffect(workId),...(extraPending?[pendingEffect(workId,true)]:[])].map(action=>settledActions.has(action.id)?{...action,status:'completed'}:action)
const work=workId=>({work:{id:workId,status:mode==='failed'?'failed':mode==='pending'?'running':'completed',initialInstruction:'Authored refresh regression Work',executionModel:'objective',
 currentOwnerId:null,assignedTo:null,createdAt:at,updatedAt:at,failure:mode==='failed'?{reason:'Independent Work update'}:null,recovery:null,finalOutcome:null},
 read:{limit:100,complete:true,truncatedTables:[]},planRevisions:[],receipts:[],actions:mode==='pending'?workActions(workId):[],
 businessEffects:mode==='pending'?workActions(workId).map(action=>({domainActionId:action.id,semanticHash:pendingHash,status:settledActions.has(action.id)?'verified':'pending'})):[],objectiveSteps:[],queryExecutions:[],eventWaits:[]})
const hash=value=>createHash('sha256').update(JSON.stringify(value)).digest('hex')
const projection={root:rootRef,asOf:at,nodes:[],edges:[],
 temporal:{support:'authored',completeness:'complete',baseline:null,reasons:[]},sourceStatus:[],bounds:{nodes:0,edges:0,truncated:false,maxNodes:100,maxEdges:100}}
const cut=selection=>{
 const sourceWork=selection.workId?work(selection.workId):null
 const graph=selection.root?projection:null
 const manifest={format:'centropy.canvas.cut.v1',selection,checkedAt:at,versions:{
  work:sourceWork?{payloadHash:hash(sourceWork),id:selection.workId,eventSequence:null,planRevision:null,committeeCaseId:null}:null,
  projection:graph?{payloadHash:hash(graph),authorityRevision:1,records:[],documents:[],visibleWorkIds:[]}:null,
  underwriting:null,ic:null,
 },unavailable:[]}
 return {signature:hash(manifest),manifest,sources:{work:sourceWork,projection:graph,underwriting:null,ic:null}}
}
const send=(response,status,body)=>{response.writeHead(status,{'content-type':'application/json','cache-control':'no-store'});response.end(JSON.stringify(body))}
const server=createServer(async(request,response)=>{
 const url=new URL(request.url,'http://localhost'),path=url.pathname
 if(path==='/__control'){
  const chunks=[];for await(const chunk of request)chunks.push(chunk)
  const input=JSON.parse(Buffer.concat(chunks).toString());if(input.mode)mode=input.mode;if(input.principal)principal=input.principal
  if(input.pendingHash)pendingHash=input.pendingHash
  if(typeof input.holdDecision==='boolean')holdDecision=input.holdDecision
  if(typeof input.extraPending==='boolean')extraPending=input.extraPending
  if(input.releaseDecision){for(const entry of heldDecisions)if(!entry.response.destroyed){
   if(input.rejectDecision)send(entry.response,403,{error:'AUTHORED_OLD_DECISION_REFUSED'})
   else{settledActions.add(entry.actionId);send(entry.response,200,{result:{status:'success'}})}
  };heldDecisions=[]}
  if(input.release){for(const entry of held)if(!entry.response.destroyed)send(entry.response,200,entry.selection?cut(entry.selection):{work:work(entry.workId)});held=[]}
  return send(response,200,{mode,principal,held:held.length,heldDecisions:heldDecisions.length})
 }
 if(path.startsWith('/api/')){
  calls.push({path,method:request.method})
  if(path==='/api/auth/session')return send(response,200,{session:{user:{id:id(principal)},access_token:'authored-renderer-'+principal,expires_at:Math.floor(Date.now()/1000)+3600}})
  if(path==='/api/centropy/me')return send(response,200,{userId:id(principal),employeeId:null,tenantId:id(90),role:'owner',authority:null})
  if(path==='/api/centropy/actions'&&request.method==='POST'){
   const chunks=[];for await(const chunk of request)chunks.push(chunk)
   submissions.push(JSON.parse(Buffer.concat(chunks).toString()))
   return send(response,422,{error:'AUTHORED_PAYLOAD_CAPTURE_ONLY_NO_EFFECT'})
  }
  if(path==='/api/centropy/actions/pending')return send(response,200,{actions:[...workActions(id(50)),...workActions(id(51))].filter(action=>action.status==='pending'),page:{limit:100,hasMore:false,complete:true,nextCursor:null}})
  if(/^\/api\/centropy\/actions\/[^/]+\/confirm$/.test(path)){
   const actionId=path.split('/').at(-2)
   if(holdDecision){heldDecisions.push({response,actionId});return}
   settledActions.add(actionId)
   return send(response,200,{result:{status:'success'}})
  }
  if(path==='/api/centropy/threads')return send(response,200,{threads:[thread(40),thread(41)],nextCursor:null})
  if(/^\/api\/centropy\/threads\/[^/]+\/canvas$/.test(path))return send(response,200,{state:null})
  const selectedThread=path.match(/^\/api\/centropy\/threads\/([^/]+)$/)
  if(selectedThread)return send(response,200,{thread:thread(selectedThread[1]===id(40)?40:41),messages:[]})
  const selectedWork=path.match(/^\/api\/centropy\/works\/([^/]+)$/)
  if(selectedWork){
   if(mode==='hold'){held.push({response,workId:selectedWork[1]});return}
   if(mode==='503'||mode==='404')return send(response,Number(mode),{error:mode==='404'?'PE_ENTITY_NOT_FOUND':'TEMPORARY_RENDERER_FAULT'})
   return send(response,200,{work:work(selectedWork[1])})
  }
  if(path==='/api/centropy/company-brain/canvas-cut'){
   const chunks=[];for await(const chunk of request)chunks.push(chunk)
   const selection=JSON.parse(Buffer.concat(chunks).toString())
   if(mode==='hold'){held.push({response,selection});server.emit('canvas-held');return}
   if(mode==='503'||mode==='404')return send(response,Number(mode),{error:mode==='404'?'PE_ENTITY_NOT_FOUND':'TEMPORARY_RENDERER_FAULT'})
   return send(response,200,cut(selection))
  }
  if(path==='/api/centropy/company-brain/projection')return send(response,200,projection)
  if(path==='/api/centropy/company-brain/application-projection'){
   const chunks=[];for await(const chunk of request)chunks.push(chunk)
   const input=JSON.parse(Buffer.concat(chunks).toString())
   return send(response,200,{schema:'finnor.x2.work-projection.v1',tenantId:id(90),principalId:id(principal),workId:input.workId,root:rootRef,sessions:[]})
  }
  return send(response,404,{error:'AUTHORED_RENDERER_HAS_NO_OTHER_BUSINESS_API'})
 }
 if(path==='/fonts/Inter-4.1.woff2'){response.writeHead(200,{'content-type':'font/woff2'});return response.end(await readFile(join(root,'public/fonts/Inter-4.1.woff2')))}
 if(path.startsWith('/centropy')){response.writeHead(200,{'content-type':'text/html'});return response.end('<!doctype html><html><link rel="stylesheet" href="/assets/workspace-refresh.fixture.css">'
  +(url.searchParams.has('blockedStorage')?'<script>Object.defineProperty(window,"localStorage",{configurable:true,get(){throw new DOMException("Authored storage denial","SecurityError")}})</script>':'')
  +'<div id="root"></div><script type="module" src="/assets/workspace-refresh.fixture.js"></script></html>')}
 const file=resolve(directory,path.slice(1));if(!file.startsWith(directory+'/'))return send(response,403,{})
 try{const bytes=await readFile(file);response.writeHead(200,{'content-type':path.endsWith('.css')?'text/css':path.endsWith('.woff2')?'font/woff2':'text/javascript'});response.end(bytes)}catch{return send(response,404,{})}
})
await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve))
const origin=`http://127.0.0.1:${server.address().port}`,route=n=>`/centropy/investigations/${id(n)}?root=${encodeURIComponent(JSON.stringify(rootRef))}`
const {chromium}=require('playwright'),browser=await chromium.launch({headless:true,args:['--no-sandbox','--disable-dev-shm-usage'],
 ...(process.env.FINNOR_TEST_CHROMIUM?{executablePath:process.env.FINNOR_TEST_CHROMIUM}:{})})
const page=await browser.newPage({viewport:{width:1440,height:1000}}),errors=[]
page.on('pageerror',error=>errors.push(error.message.slice(0,160)))
await page.addInitScript(()=>{window.IntersectionObserver=class{observe(){}unobserve(){}disconnect(){}takeRecords(){return[]}}})
const control=async input=>{const r=await fetch(origin+'/__control',{method:'POST',body:JSON.stringify(input)});assert(r.ok)}
const open=async()=>{await page.getByRole('combobox',{name:'Canvas section'}).selectOption({label:'Work and verification'});
 await page.locator('.ct-application-semantics[data-application-work="'+id(50)+'"]').waitFor({timeout:5000})}
const refresh=()=>page.getByRole('button',{name:'Refresh Canvas sources',exact:true}).click()
let stage='INITIAL_WORK'
try{
 await page.clock.install()
 await page.goto(origin+route(40));await open()
 rows.push({id:'actual-workspace-private-source-and-application-mount',status:'PASS'})
 const panel=page.locator('.ct-application-semantics');await panel.evaluate(node=>node.dataset.retentionProof='same-instance')
 stage='HELD_SAME_SCOPE_REFRESH';await control({mode:'hold'});await refresh()
 await page.getByText('Checking sources…',{exact:true}).waitFor()
 assert.equal(await panel.count(),1,'same-scope refresh unmounted the application instrument')
 assert.equal(await panel.getAttribute('data-retention-proof'),'same-instance')
 rows.push({id:'held-refresh-retains-same-mounted-instance',status:'PASS'})
 await control({mode:'ok',release:true});await page.getByRole('button',{name:'Refresh Canvas sources',exact:true}).waitFor()
 const workPath='/api/centropy/company-brain/canvas-cut'
 const countReads=()=>calls.filter(call=>call.path===workPath).length
 const isCut=reply=>new URL(reply.url()).pathname===workPath
 stage='SCOPED_INVALIDATION_AND_COALESCING'
 const beforeInvalidations=countReads()
 const unrelated=Array.from({length:400},(_,i)=>'deals/'+id(i+200)+'/changes')
 await page.evaluate(paths=>window.invalidateCanvas(paths),unrelated)
 await page.clock.runFor(100)
 assert.equal(countReads(),beforeInvalidations)
 // Also retain the original synchronous 100-notification shape. A batch
 // before the read starts must result in a single request.
 const syncReply=page.waitForResponse(isCut)
 await page.evaluate(paths=>window.invalidateCanvas(paths),Array(100).fill('works/'+id(50)+'/objective'))
 assert.equal((await syncReply).status(),200)
 await page.getByRole('button',{name:'Refresh Canvas sources',exact:true}).waitFor()
 await page.clock.runFor(100)
 assert.equal(countReads(),beforeInvalidations+1)
 const beforeHeld=countReads()
 await control({mode:'hold'})
 // Observe the HTTP owner holding a real request before publishing the
 // rest of the burst. A synchronous batch can finish before fetch starts.
 const firstHeld=once(server,'canvas-held',{signal:AbortSignal.timeout(5000)})
 const initialInvalidation=page.waitForRequest(isCut)
 await page.evaluate(paths=>window.invalidateCanvas(paths),['works/'+id(50)+'/objective'])
 const heldRequest=await initialInvalidation
 await firstHeld
 await page.evaluate(paths=>window.invalidateCanvas(paths),Array(99).fill('works/'+id(50)+'/objective'))
 await page.clock.runFor(100)
 await page.getByText('Checking sources…',{exact:true}).waitFor()
 assert.equal(countReads(),beforeHeld+1)
 const coalesced=page.waitForResponse(reply=>isCut(reply)&&reply.request()!==heldRequest)
 await control({mode:'ok',release:true})
 await coalesced
 await page.getByRole('button',{name:'Refresh Canvas sources',exact:true}).waitFor()
 assert.equal(countReads(),beforeHeld+2)
 rows.push({id:'canvas-scopes-and-coalesces-invalidation',status:'PASS',unrelatedSignals:unrelated.length,unrelatedReads:0,synchronousSignals:100,synchronousReads:1,selectedSignals:100,selectedReads:2})
 const beforeRetry=countReads()
 stage='RETRYABLE_SOURCE_FAILURE';await control({mode:'503'});await refresh()
 await page.getByText('Checking sources…',{exact:true}).waitFor({state:'detached'})
 assert.equal(await panel.getAttribute('data-retention-proof'),'same-instance')
 assert.equal(countReads()-beforeRetry,2)
 rows.push({id:'retryable-read-failure-retains-instance',status:'PASS',readAttempts:2,retries:1})
 stage='HARD_SOURCE_REFUSAL';await control({mode:'404'});await refresh();await panel.waitFor({state:'detached'})
 rows.push({id:'hard-refusal-clears-private-instrument',status:'PASS'})
 await control({mode:'ok'});await refresh();await open()
 stage='SAME_CREDENTIAL_AUTHORITY_INVALIDATION'
 await control({mode:'hold'})
 const oldPending=once(server,'canvas-held',{signal:AbortSignal.timeout(5000)})
 await refresh();await oldPending
 const beforeFenced=countReads()
 await control({mode:'404'})
 const denied=page.waitForResponse(r=>isCut(r)&&r.status()===404,{timeout:5000})
 await page.evaluate(()=>window.invalidateCanvasAuthority());await panel.waitFor({state:'detached'})
 await denied
 await page.evaluate(()=>{
   window.scopeReappeared=false
   new MutationObserver(()=>{if(document.querySelector('.ct-application-semantics'))window.scopeReappeared=true})
     .observe(document,{subtree:true,childList:true})
 })
 // The old HTTP handler is still held here. A new authority read must not wait for it.
 await control({release:true});await page.clock.runFor(100)
 await panel.waitFor({state:'detached'});assert.equal(await page.evaluate(()=>window.scopeReappeared),false)
 assert.equal(countReads()-beforeFenced,1)
 rows.push({id:'authority-reread-completes-before-held-cut-is-released',status:'PASS'})
 await control({mode:'ok'});await refresh();await open()
 stage='INDEPENDENT_WORK_UPDATE'
 const previousWorkReads=calls.filter(call=>call.path===workPath).length
 await control({mode:'failed'})
 await page.clock.fastForward(30_000)
 // Current workspace intentionally folds a failed Work into the recovery summary.
 await page.getByText('Independent Work update',{exact:true}).waitFor({timeout:5000})
 const details=page.getByRole('button',{name:'Details',exact:true})
 if(await details.isVisible())await details.click()
 await page.getByRole('combobox',{name:'Canvas section'}).selectOption({label:'Work and verification'})
 await page.getByText(/Failure recorded: .*Independent Work update/).waitFor({timeout:5000})
 assert.equal(calls.filter(call=>call.path===workPath).length,previousWorkReads+1)
 const expectedSelection = new URL(origin + route(40))
 expectedSelection.searchParams.set('pane','canvas')
 expectedSelection.searchParams.set('section',id(40)+'/'+id(50)+'/work:'+id(50))
 assert.equal(page.url(),expectedSelection.href)
 rows.push({id:'mounted-canvas-observes-independent-work-update',status:'PASS',virtualMilliseconds:30_000,workReads:1})
 stage='WORK_SWITCH_AND_LATE_OLD_RESPONSE';await control({mode:'hold'});await refresh()
 await page.evaluate(url=>window.__navigate(url),route(41));await panel.waitFor({state:'detached'})
 await control({mode:'ok',release:true});
 await page.getByRole('combobox',{name:'Canvas section'}).selectOption({label:'Work and verification'})
 await page.locator('.ct-application-semantics[data-application-work="'+id(51)+'"]').waitFor()
 assert.equal(await page.locator('.ct-application-semantics[data-application-work="'+id(50)+'"]').count(),0)
 rows.push({id:'work-switch-rejects-late-old-response',status:'PASS'})
 stage='PRINCIPAL_REPLACEMENT';await control({principal:2,mode:'404'})
 await page.evaluate(()=>window.dispatchEvent(new Event('focus')))
 await panel.waitFor({state:'detached'})
 assert(!calls.some(c=>/application-(?:acquire|execute|cancel)$|\/actions$/.test(c.path)))
 rows.push({id:'principal-replacement-clears-private-scope-without-effects',status:'PASS'})
 stage='PENDING_EFFECT_SAME_TARGET_REMOUNT'
 await control({mode:'pending'})
 const pendingRoute=(workId,revision)=>`/centropy/__pending-fixture?workId=${workId}&revision=${revision}`
 const navigatePending=async(workId,revision)=>{await page.evaluate(url=>window.__navigate(url),pendingRoute(workId,revision));await page.locator(`[data-pending-revision="${revision}"]`).getByRole('region',{name:'Pending governed effects'}).waitFor()}
 const note=page.getByPlaceholder('Decision note (optional)'),ack=page.getByLabel('I reviewed the exact effect, authority, and expected observation.'),confirm=page.getByRole('button',{name:'Confirm effect',exact:true})
 const card=actionId=>page.locator(`.ct-effects__card[data-workspace-control*="${actionId}:"]`)
 const choose=async(actionId=id(70))=>{await card(actionId).getByRole('button',{name:'Review exact effect',exact:true}).click();await card(actionId).getByRole('button',{name:'Confirm',exact:true}).click()}
 await navigatePending(id(50),'a');await choose();await note.fill('Exact note survives same-Work route ownership');await ack.check();await note.focus();await note.evaluate(input=>input.setSelectionRange(6,15))
 await navigatePending(id(50),'b');await note.waitFor();assert.equal(await note.inputValue(),'Exact note survives same-Work route ownership');assert(await ack.isChecked())
 await page.waitForFunction(()=>{const input=document.querySelector('[data-workspace-field="note"]');return document.activeElement===input&&input.selectionStart===6&&input.selectionEnd===15})
 rows.push({id:'actual-pending-effect-remount-retains-exact-note-ack-focus',status:'PASS'})
 stage='PENDING_EFFECT_CHANGED_HASH'
 await control({pendingHash:'b'.repeat(64)});await navigatePending(id(50),'c');await page.getByRole('button',{name:'Review exact effect',exact:true}).waitFor();assert.equal(await note.count(),0)
 await choose();assert.equal(await note.inputValue(),'');assert(!await ack.isChecked())
 rows.push({id:'changed-frozen-effect-invalidates-old-review-and-ack',status:'PASS'})
 stage='PENDING_EFFECT_IN_FLIGHT_REMOUNT'
 await note.fill('Submitted exact effect');await ack.check();await control({holdDecision:true});await confirm.click();await page.getByRole('button',{name:'Recording…',exact:true}).waitFor()
 const decisionCalls=()=>calls.filter(call=>/\/actions\/[^/]+\/confirm$/.test(call.path)).length
 assert.equal(decisionCalls(),1)
 await navigatePending(id(50),'d');await page.getByRole('button',{name:'Recording…',exact:true}).waitFor();assert(await page.getByRole('button',{name:'Recording…',exact:true}).isDisabled())
 rows.push({id:'in-flight-exact-effect-retains-lock-across-route-remount',status:'PASS'})
 stage='PENDING_EFFECT_THREAD_ROUNDTRIP_AND_LATE_SETTLEMENT'
 await control({extraPending:true})
 await navigatePending(id(51),'e');await page.getByRole('button',{name:'Review exact effect',exact:true}).first().waitFor()
 await navigatePending(id(50),'f');await choose(id(72));await note.fill('Newer unsent review after another Work');await ack.check()
 assert(await page.getByRole('button',{name:'Recording…',exact:true}).isDisabled());assert.equal(decisionCalls(),1)
 const workReadsBeforeSettlement=calls.filter(call=>call.path==='/api/centropy/works/'+id(50)).length
 const queueReadsBeforeSettlement=calls.filter(call=>call.path==='/api/centropy/actions/pending').length
 await control({holdDecision:false,releaseDecision:true});await card(id(70)).waitFor({state:'detached'});await confirm.waitFor()
 await page.waitForFunction(()=>!document.querySelector('[data-workspace-field="record"]')?.disabled)
 assert.equal(await note.inputValue(),'Newer unsent review after another Work');assert(await ack.isChecked())
 assert.equal(calls.filter(call=>call.path==='/api/centropy/works/'+id(50)).length,workReadsBeforeSettlement+1)
 assert.equal(calls.filter(call=>call.path==='/api/centropy/actions/pending').length,queueReadsBeforeSettlement+1)
 rows.push({id:'work-roundtrip-keeps-lock-canonical-settlement-retires-old-admission-keeps-newer-note',status:'PASS',canonicalWorkRereads:1,canonicalQueueRereads:1})
 stage='PENDING_EFFECT_SESSION_REVOCATION'
 await control({holdDecision:true});await confirm.click();await page.getByRole('button',{name:'Recording…',exact:true}).waitFor();await control({principal:3})
 await page.evaluate(()=>window.dispatchEvent(new Event('focus')))
 await page.getByRole('button',{name:'Review exact effect',exact:true}).waitFor();assert.equal(await note.count(),0)
 await choose(id(72));await note.fill('Current principal draft');assert(!await ack.isChecked())
 await control({holdDecision:false,releaseDecision:true,rejectDecision:true});assert.equal(await note.inputValue(),'Current principal draft');assert(!await ack.isChecked())
 rows.push({id:'principal-replacement-clears-effect-draft-lock-and-late-response',status:'PASS'})
 stage='SETTINGS_REVIEW_AND_FIELD_FOCUS_REMOUNT'
 await page.evaluate(()=>window.__navigate('/centropy/__settings-fixture?revision=a'))
 const settings=page.getByRole('dialog',{name:'Settings',exact:true});await settings.waitFor()
 await settings.getByLabel('Record area',{exact:false}).selectOption('operating-profile')
 await settings.getByRole('checkbox',{name:'Include employee',exact:true}).check()
 const title=settings.getByRole('group',{name:'title *',exact:true})
 await title.getByLabel('Value format',{exact:true}).selectOption('0')
 await title.getByRole('textbox').fill('Unsubmitted exact profile draft')
 await settings.getByRole('button',{name:'Review record change',exact:true}).click()
 const reviewed=settings.getByRole('checkbox',{name:'I reviewed this exact record change.',exact:true})
 await reviewed.check();await title.getByRole('textbox').focus();await title.getByRole('textbox').evaluate(input=>input.setSelectionRange(4,14))
 await page.evaluate(()=>window.__navigate('/centropy/__settings-fixture?revision=b'))
 await page.locator('[data-settings-revision="b"]').getByRole('dialog',{name:'Settings',exact:true}).waitFor()
 assert.equal(await settings.getByLabel('Record area',{exact:false}).inputValue(),'operating-profile')
 assert.equal(await title.getByRole('textbox').inputValue(),'Unsubmitted exact profile draft');assert(await reviewed.isChecked())
 assert((await settings.locator('.ct-record-review').innerText()).includes('Unsubmitted exact profile draft'))
 await page.waitForFunction(()=>{const input=document.querySelector('[data-workspace-field="employee.title.value"]');return document.activeElement===input&&input.selectionStart===4&&input.selectionEnd===14})
 rows.push({id:'actual-settings-remount-retains-operation-input-review-ack-and-caret',status:'PASS'})
 stage='MODEL_SELECTION_ROUTE_BACK_AND_FOCUS'
 await control({mode:'ok'});await page.goto(origin+route(40))
 const model=page.getByRole('combobox',{name:'Intelligence model',exact:true}),composer=page.getByRole('textbox',{name:'Message Centropy',exact:true})
 await model.waitFor();await model.selectOption('ergo');await composer.fill('Model selection retains the unsubmitted Investigation draft')
 assert.equal(await page.evaluate(()=>localStorage.getItem('centropy.modelSelection')),'ergo')
 const world=async()=>{await page.getByRole('button',{name:'Open World',exact:true}).click();await page.getByRole('button',{name:'Open Canvas',exact:true}).waitFor()}
 const canvas=async()=>{await page.getByRole('button',{name:'Open Canvas',exact:true}).click();await page.getByRole('button',{name:'Open World',exact:true}).waitFor()}
 await world();assert.equal(await model.inputValue(),'ergo');await canvas();assert.equal(await model.inputValue(),'ergo')
 await model.focus();await page.goBack();await page.getByRole('button',{name:'Open Canvas',exact:true}).waitFor()
 await page.waitForFunction(()=>document.activeElement===document.querySelector('[data-workspace-field="model"]'))
 assert.equal(await model.inputValue(),'ergo');assert.equal(await composer.inputValue(),'Model selection retains the unsubmitted Investigation draft')
 await page.goForward();await page.getByRole('button',{name:'Open World',exact:true}).waitFor();assert.equal(await model.inputValue(),'ergo')
 rows.push({id:'model-selection-route-back-retains-value-draft-and-picker-focus',status:'PASS',selection:'ergo'})
 stage='MODEL_SELECTION_BLOCKED_STORAGE'
 await page.goto(origin+route(40)+'&blockedStorage=1');await model.waitFor();assert.equal(await model.inputValue(),'auto')
 assert(await page.evaluate(()=>{try{void localStorage;return false}catch{return true}}))
 await model.selectOption('sonnet');await world();assert.equal(await model.inputValue(),'sonnet');await canvas();assert.equal(await model.inputValue(),'sonnet')
 await model.focus();await page.goBack();await page.getByRole('button',{name:'Open Canvas',exact:true}).waitFor()
 await page.waitForFunction(()=>document.activeElement===document.querySelector('[data-workspace-field="model"]'))
 assert.equal(await model.inputValue(),'sonnet');await page.goForward();await page.getByRole('button',{name:'Open World',exact:true}).waitFor()
 rows.push({id:'model-selection-survives-route-remount-when-storage-is-unavailable',status:'PASS',selection:'sonnet',storageDenied:true})
 stage='MODEL_SELECTION_EXACT_ACTION_PAYLOAD'
 const capture=async(selection,instruction)=>{
  await model.selectOption(selection);await composer.fill(instruction)
  const response=page.waitForResponse(value=>new URL(value.url()).pathname==='/api/centropy/actions')
  await page.getByRole('button',{name:'Send instruction',exact:true}).click();assert.equal((await response).status(),422)
  await page.waitForFunction(()=>!document.querySelector('[data-workspace-field="model"]').disabled)
  assert.equal(await composer.inputValue(),instruction);assert.equal(await model.inputValue(),selection)
  return submissions.at(-1)
 }
 const automatic=await capture('auto','Authored automatic model payload capture')
 assert.equal(Object.hasOwn(automatic,'modelSelection'),false)
 const explicit=await capture('sonnet','Authored explicit model payload capture')
 assert.equal(explicit.modelSelection,'sonnet');assert.equal(explicit.threadId,id(40));assert.equal(explicit.channel,'text')
 rows.push({id:'model-action-payload-omits-auto-and-captures-explicit-selection',status:'PASS',submissions:2,syntheticRefusalStatus:422,recordedBusinessEffects:0})
 stage='RESOLVED_OWNER_CLOSED_SHELL_HYDRATION'
 await page.goto(origin+route(40)+'&hydrateClosedShell=1');await open()
 const hydrated=await page.evaluate(()=>window.__workspaceHydration)
 assert.equal(hydrated.ownerResolvedBeforeHydration,true)
 const closedShell=await page.evaluate(markup=>{
  const body=new DOMParser().parseFromString(markup,'text/html').body
  return {elements:body.querySelectorAll('*').length,loading:!!body.querySelector('.ct-auth-state[role="status"]')?.textContent.trim()}
 },hydrated.serverMarkup)
 assert.deepEqual(closedShell,{elements:1,loading:true},'only a loading status may be rendered before hydration')
 assert(!hydrated.serverMarkup.includes('ct-app'))
 assert.deepEqual(hydrated.recoverableErrors,[],'closed server shell mismatched already-resolved owner hydration')
 const readsBeforeReconnect=calls.filter(call=>call.path==='/api/centropy/company-brain/canvas-cut').length
 await page.context().setOffline(true);await page.locator('[data-private-workspace-state="unavailable"]').waitFor()
 assert.equal(await composer.count(),0);assert.equal(await page.locator('.ct-application-semantics').count(),0)
 await page.context().setOffline(false);await open()
 assert(calls.filter(call=>call.path==='/api/centropy/company-brain/canvas-cut').length>readsBeforeReconnect)
 assert.deepEqual(await page.evaluate(()=>window.__workspaceHydration.recoverableErrors),[])
 rows.push({id:'resolved-owner-hydrates-closed-server-shell-and-offline-refuses-private-content',status:'PASS',
  serverMarkupSha256:createHash('sha256').update(hydrated.serverMarkup).digest('hex'),recoverableErrors:[],offlineContentWithdrawn:true,reconnectCanonicalReread:true})
 assert.deepEqual(errors,[])
}catch(error){rows.push({id:'workspace-refresh',status:'FAIL',stage,error:error.message.slice(0,300),browserErrors:errors,observedText:await page.locator('body').innerText().catch(()=>''),cutCalls:calls.filter(c=>c.path.endsWith('/canvas-cut')).length});process.exitCode=1
 await writeFile(join(output,'failure.html'),await page.content());await page.screenshot({path:join(output,'failure.png')}).catch(()=>undefined)
}
finally{
 const paths=[workspace,'src/components/centropy/shell/WorkspaceFrame.tsx','src/components/centropy/shell/workspace-drafts.tsx','src/components/centropy/shell/CentropyHost.tsx','src/components/centropy/shell/InvestigationWorkspace.tsx',
  'src/components/centropy/shell/WorldWorkspace.tsx',authSource,'src/components/centropy/lib/private-workspace-availability.ts',
  'src/components/centropy/thread/Composer.tsx','src/components/centropy/thread/model-catalog.ts',
  'src/components/centropy/shell/workspace-interaction.tsx','src/components/centropy/shell/workspace-canvas-contract.ts',
  'src/components/centropy/canvas/use-canvas-sources.ts','src/components/centropy/lib/use-private-request-scope.ts',
  'src/components/centropy/canvas/CanvasDocument.tsx','src/components/centropy/canvas/ApplicationSemanticsPanel.tsx',
  'src/components/centropy/thread/PendingEffects.tsx','src/components/centropy/thread/pending-effect-model.ts',
  'src/components/centropy/controls/SettingsDialog.tsx','src/components/centropy/controls/HumanControlDesk.tsx',
  'src/components/centropy/controls/CanonicalRecordForm.tsx','src/components/centropy/controls/StructuredFields.tsx',
  'scripts/centropy/workspace-refresh.fixture.tsx','scripts/centropy/verify-workspace-refresh.mjs']
 const inputs=Object.fromEntries(await Promise.all(paths.map(async path=>[path,createHash('sha256').update(path===workspace&&override?override:await readFile(join(root,path))).digest('hex')])))
 await writeFile(join(output,'result.json'),JSON.stringify({schema:'finnor.workspace-refresh-e2e.v1',status:rows.length===19&&rows.every(r=>r.status==='PASS')?'PASS':'FAIL',
  revision:execFileSync('git',['rev-parse','HEAD'],{cwd:root,encoding:'utf8'}).trim(),
  observer:createHash('sha256').update(await readFile(import.meta.filename)).digest('hex'),
  baseline:baseline??null,rows,inputs,browser:await browser.version(),calls,submissions,
  qualification:'ACTUAL_PRODUCTION_COMPONENTS_WITH_AUTHORED_HTTP_AND_NEXT_ROUTER_ADAPTER_NOT_SIGNED_PRODUCTION_ACCEPTANCE; PENDING_EFFECT_MUTATION_RESPONSES_ARE_SYNTHETIC_NO_LIVE_EFFECT; MODEL_PAYLOAD_REQUESTS_ARE_SYNTHETICALLY_REFUSED; HYDRATION_USES_ACTUAL_CLOSED_COMPONENT_SSR_AND_VERIFIED_FIXTURE_AUTH_CONTEXT_BRIDGE',
  rerun:'FINNOR_TEST_CHROMIUM=<matching local browser> node scripts/centropy/verify-workspace-refresh.mjs <new absolute evidence directory>'},null,2)+'\n')
 await browser.close();for(const entry of held)entry.response.destroy();for(const entry of heldDecisions)entry.response.destroy();server.closeAllConnections();await new Promise(resolve=>server.close(resolve))
}
assert(rows.length===19&&rows.every(row=>row.status==='PASS'),'Workspace refresh E2E failed; inspect result.json')

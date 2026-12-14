/** Disposable local identities, signed HTTP and canonical PostgreSQL owners.
 * Never reads a pre-existing database or sends a provider effect. */
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {randomUUID, createHash} from 'node:crypto';
import {once} from 'node:events';
import {createServer} from 'node:http';
import {build} from 'esbuild';
import {chromium,expect} from 'playwright/test';
import {resolve} from 'node:path';
import {seed} from '../../../packages/db/seed';
import {browserHttpFixture} from '../../v2/browser-http-fixture.mts';
import {createNativeOwnerDatabase} from '../../s7/native-owner-database.mjs';
import {stageCanvasCut} from '../../../../src/components/centropy/canvas/canvas-read-cut';
import {ingestArtifact, createBlankArtifactBytes} from '@finnor/artifacts';
import {attachCanonicalDocument} from '@finnor/private-equity';
import {OfficePackage,writeZip} from '@finnor/ooxml';

const os = resolve(import.meta.dirname, '../../..');
const cluster = await createNativeOwnerDatabase();
let http: Awaited<ReturnType<typeof browserHttpFixture>> | undefined;

try {
  const admin = `postgres://finnor:finnor@127.0.0.1:${cluster.port}/finnor`;
  await seed(admin);
  const lines = execFileSync(process.execPath,['--import','tsx','scripts/seed-phase9-e2e.ts'],{
    cwd:os,env:{...process.env,DATABASE_URL:admin,TEST_OWNER_EMAIL:'canvas-owner@fixture.invalid',PHASE9_IC_VOTING_FIXTURE:'1'},encoding:'utf8',
  }).trim().split('\n');
  const fixture = JSON.parse(lines.find(l=>l.startsWith('{')&&l.includes('"status":"seeded"'))!);
  const other = (await cluster.admin.query('SELECT DISTINCT employee_id FROM finnor_os.pe_ic_committee_membership_versions WHERE tenant_id=$1 AND employee_id<>$2 LIMIT 1',[fixture.tenantId,fixture.ownerId])).rows[0]!.employee_id;
  http = await browserHttpFixture(cluster.admin,fixture.tenantId,fixture.ownerId,other);
  const root={entityType:'pe_deal' as const,entityId:fixture.dealId};
  const select={root,workId:fixture.workId,icCaseId:fixture.icCaseId};
  const icPath='private-equity/ic/cases/'+fixture.icCaseId;
  assert.equal((await http.call('canvas-cut',select,'anonymous')).status,401);
  async function read(selection: typeof select & {icAsOf?:string|false}=select) {
    const reply=await http!.call('canvas-cut',selection);
    assert.equal(reply.status,200,JSON.stringify(reply.body));
    const frame=await stageCanvasCut(reply.body,selection);
    assert(frame.work && frame.projection && frame.underwriting && frame.ic,JSON.stringify([frame.manifest.unavailable,selection]));
    return {frame,raw:reply.body};
  }
  const first=await read();
  assert.equal(first.frame.ic!.controls.recordVote,true);
  const direct=(await http.read(icPath)).body;
  assert.equal(first.frame.manifest.versions.ic!.packetRevisionId,direct.packetRevision.id);
  const scope = {auth:{tenantId:fixture.tenantId,userId:fixture.ownerId,employeeId:fixture.ownerId,role:'owner' as const}};
  function workbook(amount:number) {
    const archive = new OfficePackage(createBlankArtifactBytes('xlsx'));
    const parts=new Map([...archive.parts].map(([name,entry])=>[name,entry.bytes]));
    const name='xl/worksheets/sheet1.xml';
    parts.set(name,Buffer.from(archive.text(name).replace('<c r="A1" t="inlineStr"><is><t></t></is></c>',`<c r="A1"><v>${amount}</v></c>`)));
    return writeZip(parts);
  }
  const bytes1=workbook(100),bytes2=workbook(120);
  assert.notDeepEqual(bytes1,bytes2);
  const artifact=await ingestArtifact(scope.auth,{title:'Supplier terms.xlsx',bytes:bytes1,origin:'manual_upload'});
  await attachCanonicalDocument(scope,{dealId:fixture.dealId,entity:{entityType:'pe_investment_case',entityId:fixture.investmentCaseId},documentId:artifact.documentId,linkRole:'source'});
  const n=(await cluster.admin.query("SELECT node->>'id' id,node->>'hash' hash FROM finnor_os.artifact_ir_snapshots s CROSS JOIN LATERAL jsonb_array_elements(s.ir->'nodes') node WHERE s.version_id=$1 AND node->>'hash' ~ '^[a-f0-9]{64}$' ORDER BY node->>'id' LIMIT 1",[artifact.version.id])).rows[0]!;
  const recommendation=await http.request(icPath+'/recommendations',{expectedCaseVersion:direct.case.version,
    outcome:'INVEST_WITH_CONDITIONS',rationale:'Review the current supplier terms against the model.',memoId:direct.case.currentMemoId,underwritingRunId:fixture.underwritingRunId,
    sources:[{source:{kind:'ARTIFACT_ANCHOR',documentId:artifact.documentId,documentVersionId:artifact.version.id,anchorId:n.id,anchorHash:n.hash},relationship:'SUPPORTS',idempotencyKey:randomUUID()}],idempotencyKey:randomUUID()});
  assert.equal(recommendation.status,201,JSON.stringify(recommendation.body));
  const amended=(await http.read(icPath)).body;
  const marked=await http.request(icPath+'/ready-for-vote',{expectedVersion:amended.case.version,expectedPacketRevision:amended.packetRevision.id});
  assert.equal(marked.status,200,JSON.stringify(marked.body));
  const awaiting=(await http.read(icPath)).body;
  const pinned={recommendationId:awaiting.case.currentRecommendationId,memoId:awaiting.case.currentMemoId,underwritingRunId:fixture.underwritingRunId};
  const opened=await http.request(icPath+'/voting/open',{...pinned,expectedCaseVersion:awaiting.case.version,expectedPacketRevision:awaiting.packetRevision.id,idempotencyKey:randomUUID()});
  assert.equal(opened.status,200,JSON.stringify(opened.body));
  const reviewed=await read();
  assert.equal(reviewed.frame.ic!.controls.recordVote,true);
  const pinOf=(result:typeof reviewed)=>result.frame.manifest.versions.ic!.evidence!.documents.find(d=>d.documentId===artifact.documentId)!;
  assert.equal(pinOf(reviewed).pinnedVersionId,artifact.version.id);
  assert.equal(pinOf(reviewed).currentVersionId,artifact.version.id);
  // This optional lane runs on the unmodified joined route. Its absence
  // on a seed-only checkout must stay observable to the integrator.
  if (process.env.FINNOR_TEST_CANVAS_JOIN === '1') {
    const fence = reviewed.frame.ic!.reviewedWork;
    assert(fence, 'The shared Canvas route has not enabled the Work precondition');
    assert.equal(fence.workId, fixture.workId);
    await cluster.admin.query(`INSERT INTO finnor_os.work_events
      (tenant_id,work_id,seq,event_type,to_status)
      SELECT tenant_id,id,COALESCE((SELECT max(seq) FROM finnor_os.work_events WHERE work_id=$1),0)+1,
        'review_observation',status FROM finnor_os.works WHERE id=$1`, [fixture.workId]);
    const stale = await http.request(icPath+'/votes',{...pinned, expectedVotingBasisVersion:reviewed.frame.ic!.case.votingBasisVersion,
      expectedPacketRevision:reviewed.frame.ic!.packetRevision!.id, reviewedWork:fence, choice:'DEFER', idempotencyKey:randomUUID()});
    assert.equal(stale.status,409,JSON.stringify(stale.body));
    assert.equal((await cluster.admin.query('SELECT id FROM finnor_os.pe_ic_votes WHERE tenant_id=$1 AND ic_case_id=$2',
      [fixture.tenantId,fixture.icCaseId])).rowCount,0);
    console.log('Write owner rejected a changed Work after the last read');
  }
  // The shell needs a thread and a Next navigation adapter. Business reads,
  // identity, the committee write and every evidence request use signed HTTP.
  const fixtureHttp=http;
  const web=resolve(os,'..');
  const compiled=await build({absWorkingDir:web,stdin:{resolveDir:web,contents:`
    import {getSupabaseBrowser} from "@/lib/centropy/supabase-browser";
    const sdk=await getSupabaseBrowser();
    const login=await sdk.auth.signInWithPassword({email:${JSON.stringify(http.loginEmail)},password:"local-disposable-no-authority"});
    if(login.error)throw login.error;
    await import("./scripts/centropy/workspace-refresh.fixture.tsx");`},
    bundle:true,format:'esm',splitting:true,outdir:'mounted-audit',platform:'browser',target:'es2022',jsx:'automatic',
    alias:{'@':resolve(web,'src')},external:['/fonts/*'],write:false,logLevel:'silent',
    define:{'process.env':JSON.stringify({NODE_ENV:'production',NEXT_PUBLIC_SUPABASE_URL:http.authOrigin,
      NEXT_PUBLIC_SUPABASE_ANON_KEY:'disposable-publishable-not-live'})},
    plugins:[{name:'navigation',setup(builder){
      builder.onResolve({filter:/^next\/navigation$/},()=>({path:'navigation',namespace:'fixture'}));
      builder.onLoad({filter:/.*/,namespace:'fixture'},()=>({resolveDir:web,contents:`
        import {useSyncExternalStore} from 'react'
        const subscribe=fn=>{addEventListener('popstate',fn);return()=>removeEventListener('popstate',fn)};
        const current=()=>useSyncExternalStore(subscribe,()=>location.href);
        const navigate=href=>{history.pushState({},'',href);dispatchEvent(new PopStateEvent('popstate'))};
        export const usePathname=()=>{current();return location.pathname};
        export const useSearchParams=()=>{current();return new URLSearchParams(location.search)};
        export const useRouter=()=>({push:navigate,replace:navigate});`}));
    }}]});
  const thread={id:randomUUID(),title:'Supplier terms',summary:null,revision:1,activeWorkId:fixture.workId,
    activeObjectiveLoopId:null,lastActivityAt:direct.asOf,createdAt:direct.asOf,summaryThroughSequence:0,
    activeReferences:[],unresolvedReferences:[],outcomeRefs:[]};
  const destination='/centropy/investigations/'+thread.id;
  const aggregate='company-brain/canvas-cut', doc='documents/'+artifact.documentId+'/artifact';
  const allowed=new Set(['GET me','POST '+aggregate,'GET '+icPath,'POST '+icPath+'/votes',
    'GET '+doc,'GET '+doc+'/ir/'+artifact.version.id]);
  const adjacent=['POST company-brain/application-projection','GET workforce/execution-programs',
    'POST company-brain/institution-read','GET organization/transformation-programs/read',
    'GET organization/transformation-programs/offers','GET organization/transformation-programs/packets'];
  for(const route of adjacent) allowed.add(route);
  const billing:Record<string,{starts:number,finished:number,status:Record<string,number>,bytes:number,elapsedMs:number}>={};
  const calls:string[]=[], cuts:string[]=[], sizes:number[]=[], errors:string[]=[];
  // Independently observe the fixture's decision facts in PostgreSQL rather
  // than reusing stageCanvasCut or the presenter to decide what is correct.
  type Expected={ packet:string; basis:string; eligible:boolean; rationale:string; historical:boolean; head:string; seq:number|null };
  const witnesses=new Map<string,Expected>();
  const invalid=new Set<string>();
  const timings:number[]=[];
  let streaming = false, lowWater = -1;
  const intervals: Array<{from:number,observed:number,through:number}> = [];
  async function witness(data:Record<string,any>, lower:number) {
    const { versions, checkedAt }=data.manifest;
    if (!versions.ic || !versions.work || !versions.underwriting) return;
    const start=performance.now();
    const observed=(await cluster.admin.query(`
      SELECT c.version,c.vote_set_version,c.voting_basis_version,c.state,c.current_recommendation_id,c.current_memo_id,
        c.primary_underwriting_run_id, r.rationale, u.input_hash,u.result_hash,i.version AS investment_version,
        h.version_id, v.byte_sha256, m.voting_eligible AND m.effective_from <= $6
          AND (m.effective_until IS NULL OR $6 < m.effective_until) AND person.status='active' AS eligible,
        EXISTS (SELECT 1 FROM finnor_os.pe_ic_votes vote WHERE vote.tenant_id=c.tenant_id AND vote.ic_case_id=c.id
          AND vote.employee_id=m.employee_id AND vote.voting_basis_version=c.voting_basis_version) AS voted,
        (SELECT max(seq) FROM finnor_os.work_events WHERE tenant_id=c.tenant_id AND work_id=$4) AS seq
      FROM finnor_os.pe_ic_cases c
      JOIN finnor_os.pe_ic_recommendations r ON r.tenant_id=c.tenant_id AND r.id=c.current_recommendation_id
      JOIN finnor_os.pe_investment_cases i ON i.tenant_id=c.tenant_id AND i.id=c.investment_case_id
      JOIN finnor_os.underwriting_runs u ON u.tenant_id=c.tenant_id AND u.id=c.primary_underwriting_run_id
      JOIN finnor_os.pe_ic_committee_membership_versions m ON m.tenant_id=c.tenant_id
        AND m.committee_config_version_id=c.committee_config_version_id AND m.employee_id=$3
      JOIN finnor_os.users person ON person.tenant_id=c.tenant_id AND person.id=m.employee_id
      JOIN finnor_os.document_version_heads h ON h.tenant_id=c.tenant_id AND h.document_id=$5
        AND h.kind='current' AND h.head_key='default'
      JOIN finnor_os.document_versions v ON v.tenant_id=h.tenant_id AND v.id=h.version_id
      WHERE c.tenant_id=$1 AND c.id=$2`,[fixture.tenantId,fixture.icCaseId,fixture.ownerId,fixture.workId,
        artifact.documentId,checkedAt])).rows[0];
    assert(observed);
    const mv=versions.ic, pin=mv.evidence.documents.find((r:{documentId:string})=>r.documentId===artifact.documentId);
    assert.equal(mv.caseVersion,observed.version);
    assert.equal(mv.voteSetVersion,observed.vote_set_version);
    assert.equal(mv.recommendationId,observed.current_recommendation_id);
    assert.equal(mv.memoId,observed.current_memo_id);
    assert.equal(mv.pinnedRun.id,observed.primary_underwriting_run_id);
    assert.equal(mv.pinnedRun.inputHash,observed.input_hash);
    assert.equal(mv.pinnedRun.resultHash,observed.result_hash);
    assert.equal(versions.underwriting.investmentCaseVersion,observed.investment_version);
    if (lower < 0) assert.equal(versions.work.eventSequence,observed.seq);
    else {
      // A concurrent writer can advance the tip after the owner's read.
      // Require the real event, with lower and upper bounds from separate
      // database reads on either side of the signed request.
      const value=versions.work.eventSequence;
      assert(Number.isSafeInteger(value) && lower<=value && value<=observed.seq);
      const hit=await cluster.admin.query("select 1 from finnor_os.work_events where tenant_id=$1 and work_id=$2 and seq=$3",
        [fixture.tenantId,fixture.workId,value]);
      assert.equal(hit.rowCount,1);
      intervals.push({from:lower,observed:value,through:observed.seq});
    }
    assert.equal(pin.pinnedContentHash,createHash('sha256').update(bytes1).digest('hex'));
    assert.equal(pin.currentVersionId,observed.version_id);
    assert.equal(pin.currentContentHash,observed.byte_sha256);
    const historical=observed.version_id!==artifact.version.id;
    const eligible=observed.eligible && !observed.voted && !historical && observed.state==='VOTING';
    assert.equal(data.sources.ic.controls.recordVote,eligible);
    const opened=reviewed.frame.ic!.packetRevision!.id;
    assert.equal(mv.packetRevisionId===opened,!historical);
    witnesses.set(data.signature,{ packet:mv.packetRevisionId,basis:opened,eligible,historical,
      head:observed.version_id,seq:versions.work.eventSequence,rationale:observed.rationale });
    timings.push(performance.now()-start);
  }
  let jsBytes=0, mode:'live'|'missing'|'duplicate'|'delay'='live';
  let release=()=>{}, reached=()=>{};
  let changeValue=false;
  const citationReads:{version:string|null;bytes:number}[]=[];
  const host=createServer(async(req,res)=>{
    const url=new URL(req.url!,'http://127.0.0.1');
    const path=url.pathname.replace(/^\/api\/centropy\//,'');
    function send(status:number,value:unknown) {
      res.writeHead(status,{'content-type':'application/json','cache-control':'private, no-store'});
      res.end(JSON.stringify(value));
    }
    try {
      if(path===destination){
        res.writeHead(200,{'content-type':'text/html'});
        res.end('<!doctype html><title>Review</title><link href="/stdin.css" rel="stylesheet"><div id="root"></div><script type="module" src="/stdin.js"></script>');return;
      }
      const asset=compiled.outputFiles.find(file=>file.path===resolve(web,'mounted-audit','.'+path));
      if(asset){
        const css=path.endsWith('.css');
        if(!css)jsBytes+=asset.contents.length;
        res.writeHead(200,{'content-type':css?'text/css':'text/javascript'});res.end(asset.contents);return;
      }
      if(path==='threads')return send(200,{threads:[thread],nextCursor:null});
      if(path==='threads/'+thread.id)return send(200,{thread,messages:[]});
      if(path==='threads/'+thread.id+'/canvas')return send(200,{state:null});
      const op=req.method+' '+path;
      calls.push(op);
      if(!allowed.has(op))return send(404,{error:'OUTSIDE_FIXTURE'});
      const started=performance.now();
      const row=adjacent.includes(op)?(billing[op]??={starts:0,finished:0,status:{},bytes:0,elapsedMs:0}):null;
      if(row)row.starts++;
      const parts:Buffer[]=[];for await(const part of req)parts.push(Buffer.from(part));
      const lower=streaming ? lowWater : -1;
      const upstream=await fetch(fixtureHttp.origin+'/api/'+path+url.search,{method:req.method!,
        headers:{authorization:req.headers.authorization??'','content-type':'application/json'},
        ...(parts.length?{body:Buffer.concat(parts).toString()}:{}),signal:AbortSignal.timeout(15000)});
      const data=await upstream.json() as Record<string,any>;
      if(row){
        row.finished++;
        row.status[String(upstream.status)]=(row.status[String(upstream.status)]??0)+1;
        row.bytes+=Buffer.byteLength(JSON.stringify(data));
        row.elapsedMs+=performance.now()-started;
      }
      if(path===aggregate && upstream.ok && data.manifest.selection.workId && data.manifest.selection.root) {
        cuts.push(data.signature);sizes.push(Buffer.byteLength(JSON.stringify(data)));
        if(mode==='missing'||mode==='duplicate') invalid.add(data.signature);
        else await witness(data,lower);
        if(mode==='missing') delete data.sources.ic;
        if(mode==='duplicate') data.sources.underwriting.runs.push(data.sources.underwriting.runs[0]);
        if(mode==='delay') { reached();await new Promise<void>(yes=>{release=yes;}); }
      }
      if(path===doc || path.startsWith(doc+'/ir/')) {
        citationReads.push({version:url.searchParams.get('versionId')??path.split('/').at(-1)!,bytes:Buffer.byteLength(JSON.stringify(data))});
        // Alter one literal in the fixture response, leaving the original identity
        // and hash untouched. The reviewer must never be shown this as verified.
        const node=data.node??data.nodes?.[0];
        if(changeValue && node?.id===n.id) { node.data.value='999';changeValue=false; }
      }
      send(upstream.status,data);
    } catch(error){errors.push(String(error));send(500,{});}
  });
  host.listen(0,'127.0.0.1');await once(host,'listening');
  const address=host.address();assert(address&&typeof address==='object');
  const browser=await chromium.launch({headless:true,...(process.env.FINNOR_TEST_CHROMIUM?{executablePath:process.env.FINNOR_TEST_CHROMIUM}:{}),
    args:['--no-sandbox','--disable-dev-shm-usage']});
  try {
    const page=await browser.newPage({viewport:{width:1440,height:1000}});
    page.setDefaultTimeout(12000);
    page.on('pageerror',error=>errors.push(error.message));
    // Intercept only the four complete payload digests at the actual atomic
    // admission point. No reimplementation of the hook, renderer or validator.
    const frames:{ signature:string; state:string; packet:string; enabled:boolean; pending:boolean; hasChoice:boolean;
      hasReview:boolean; confirming:boolean; submitting:boolean; text:string }[]=[];
    await page.exposeFunction('captureDecision',(frame:typeof frames[number])=>frames.push(frame));
    await page.addInitScript({content:`
      let previous='';
      function observe() {
        const review=document.querySelector('[aria-label="Decision review"]');
        if (!review) { previous='';return; }
        const signature=review.closest('[data-canvas-cut]')?.dataset.canvasCut;
        const enabled=!!review.querySelector('.ct-ic-vote__primary:not(:disabled)');
        const vote=review.querySelector('.ct-ic-vote');
        const frame={signature,state:review.dataset.reviewState,packet:review.dataset.packet,enabled,
          pending:review.innerText.includes('Checking the latest decision before you can act.'),
          hasChoice:!!vote?.querySelector('select')?.value,hasReview:!!vote?.querySelector('.ct-ic-vote__primary'),
          confirming:!!vote?.querySelector('.ct-ic-vote__review'),submitting:!!vote?.querySelector('textarea[readonly]'),
          text:review.innerText};
        const value=JSON.stringify(frame);
        if(value!==previous) { previous=value;void window.captureDecision(frame); }
      }
      const watch=()=>{observe();requestAnimationFrame(watch);};
      requestAnimationFrame(watch);
    `});
    await page.addInitScript(()=>{
      const native=crypto.subtle.digest.bind(crypto.subtle);
      const pending=new Map<string,()=>void>();
      const w=window as any;
      w.gate={pending,armed:false};
      crypto.subtle.digest=async(algorithm,bytes)=>{
        const digest=native(algorithm,bytes);
        if(w.gate.armed){
          let row;try{row=JSON.parse(new TextDecoder().decode(bytes));}catch{return digest;}
          const owner=row.work&&row.actions?'work':row.nodes&&row.edges?'projection':row.runs?'underwriting':row.committee?'ic':'';
          if(owner)await new Promise<void>(ok=>{if(pending.has(owner))throw Error('duplicate validation');pending.set(owner,ok);});
        }
        return digest;
      };
    });
    const route='http://127.0.0.1:'+address.port+destination+'?root='+encodeURIComponent(JSON.stringify(root))+'&icCaseId='+fixture.icCaseId;
    const review=page.getByRole('region',{name:'Decision review'});
    const vote=page.getByRole('region',{name:'Official committee vote'});
    const choice=vote.locator('select'), rationale=vote.locator('textarea');
    const changed=async(paths:string[])=>page.evaluate(p=>(window as any).invalidateCanvas(p),paths);
    const refresh=async()=>page.getByRole('button',{name:'Refresh Canvas sources',exact:true}).click();
    const ready=async(timeout=5000)=>{
      await expect(review).toHaveAttribute('data-review-state','vote',{timeout});
      await expect(choice).toBeEnabled();
      assert.equal(await review.getAttribute('data-packet'),reviewed.frame.ic!.packetRevision!.id);
      assert.match(await review.innerText(),/Review the current supplier terms against the model/);
    };
    await page.goto(route);
    await ready();
    const firstOpenMs=await page.evaluate(()=>performance.now()), initialJs=jsBytes,initialCalls=calls.length;
    assert(!calls.some(op=>op.startsWith('GET '+doc)));
    const cite=review.getByRole('button',{name:/Open citation/});
    await cite.focus();
    const disclosure=performance.now();
    await page.keyboard.press('Enter');
    const anchor=page.getByRole('article',{name:'Verified citation'});
    await expect(anchor).toContainText(n.hash);
    await expect(anchor).toContainText(artifact.version.id);
    await expect(anchor).toContainText('A1');
    await expect(anchor).toContainText('100');
    const disclosureMs=performance.now()-disclosure;
    await page.keyboard.press('Escape');await expect(cite).toBeFocused();
    assert.equal(page.url(),route);
    const disclosureJs=jsBytes-initialJs;
    console.log('FIRST_CITATION '+JSON.stringify({reads:citationReads.length,bytes:citationReads.reduce((n,row)=>n+row.bytes,0),disclosureMs}));
    const captures=process.env.FINNOR_TEST_REVIEW_CAPTURES;
    if(captures) {
      await page.setViewportSize({width:1440,height:1450});
      await review.screenshot({path:resolve(captures,'current-review.png')});
      await page.setViewportSize({width:1440,height:1000});
    }
    changeValue=true;
    await cite.click();
    const dialog=page.getByRole('dialog',{name:'Cited evidence'});
    await expect(dialog.locator('article, [role=alert]')).toBeVisible();
    assert(!changeValue,'Expected the response carrying the source cell');
    assert.equal(await anchor.count(),0,'An altered workbook literal was shown as a verified citation');
    await expect(dialog.getByRole('alert')).toContainText('could not be verified');
    await page.keyboard.press('Escape');await expect(cite).toBeFocused();
    assert.equal(citationReads.length,2,'Each disclosure must read exactly one cited anchor');

    await page.setViewportSize({width:390,height:844});
    const pane=page.getByRole('group',{name:'Workspace view'}).getByRole('button',{name:'Canvas',exact:true});
    await pane.click();
    await expect(pane).toHaveAttribute('aria-pressed','true');
    await cite.focus();await page.keyboard.press('Enter');
    await expect(anchor).toContainText(artifact.version.id);
    assert(await anchor.evaluate(el=>el.scrollWidth<=el.clientWidth+1));
    await page.keyboard.press('Escape');await expect(cite).toBeFocused();
    await page.setViewportSize({width:1440,height:1000});
    function orders(owners:string[]):string[][] {
      return owners.length?owners.flatMap(owner=>orders(owners.filter(k=>k!==owner)).map(tail=>[owner,...tail])):[[]];
    }
    const times:number[]=[];
    await choice.selectOption('APPROVE');await rationale.fill('Review supplier terms');
    for(const order of orders(['work','projection','underwriting','ic'])){
      // Each block uses a real login. A token change intentionally withdraws
      // the mounted cut and is tested separately from completion order.
      if(times.length && times.length%8===0){
        await expect(rationale).toHaveValue('Review supplier terms');
        await page.reload();await ready();
        await choice.selectOption('APPROVE');await rationale.fill('Review supplier terms');
      }
      const old=await page.locator('[data-canvas-cut]').getAttribute('data-canvas-cut');
      await page.evaluate(()=>{(window as any).gate.armed=true;});
      const start=performance.now();
      await refresh();
      await page.waitForFunction(()=>(window as any).gate.pending.size===4);
      for(const [index,key] of order.entries()){
        await page.evaluate(async name=>{
          const gate=(window as any).gate;
          gate.pending.get(name)();gate.pending.delete(name);
          if(!gate.pending.size)gate.armed=false;
          await new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)));
        },key);
        if(index<3){
          assert.equal(await page.locator('[data-canvas-cut]').getAttribute('data-canvas-cut'),old);
          await expect(vote.getByRole('button',{name:'Review official vote'})).toBeDisabled();
        }
      }
      await ready();
      await expect(page.locator('[data-canvas-cut]')).toHaveAttribute('data-canvas-cut',cuts.at(-1)!);
      times.push(performance.now()-start);
    }
    assert.equal(times.length,24);
    await expect(rationale).toHaveValue('Review supplier terms');
    await expect(choice).toHaveValue('APPROVE');
    assert(!calls.some(op=>op.endsWith('/votes')));
    console.log('Signed validation orders',times.length);
    await page.reload();await ready();
    const unrelated=randomUUID();
    await cluster.admin.query(`INSERT INTO finnor_os.works
      (tenant_id,id,initial_channel,initial_instruction,created_by) VALUES ($1,$2,'text','Independent review',$3)`,
      [fixture.tenantId,unrelated,fixture.ownerId]);
    async function event(id:string) {
      return (await cluster.admin.query(`INSERT INTO finnor_os.work_events
        (tenant_id,work_id,seq,event_type,to_status)
        SELECT tenant_id,id,COALESCE((SELECT max(seq) FROM finnor_os.work_events WHERE work_id=$1),0)+1,
          'review_observation',status FROM finnor_os.works WHERE id=$1 RETURNING seq`,[id])).rows[0].seq;
    }
    let phase='ordinary';
    const fanout:Record<string,Record<string,number>>={};
    page.on("request",request=>{
      const u=new URL(request.url());
      if(!u.pathname.startsWith('/api/centropy/'))return;
      const key=request.method()+' '+u.pathname.slice('/api/centropy/'.length).replace(/[a-f0-9]{8}-[a-f0-9-]{27}/ig,':id');
      const scope=fanout[phase]??={};
      scope[key]=(scope[key]??0)+1;
    });
    const normalAt=cuts.length;
    await event(unrelated);
    await event(fixture.workId);
    const ordinary=performance.now();
    await changed(['works/'+unrelated,'works/'+fixture.workId]);
    await expect.poll(()=>cuts.length-normalAt).toBeGreaterThanOrEqual(1);
    await ready();
    const normalMs=performance.now()-ordinary;
    const normalReads=cuts.length-normalAt;
    assert.equal(normalReads,1);
    phase="unrelated";
    const before=cuts.length;
    const signals:string[]=[];
    let seq=0;
    for(let i=0;i<100;i++){
      await event(unrelated);signals.push('works/'+unrelated);
      seq=await event(fixture.workId);signals.push('works/'+fixture.workId);
    }
    console.log('Committed 200 Work observations');
    await changed(signals.filter((_,i)=>i%2===0));
    await ready();
    assert.equal(cuts.length,before);
    phase="batched";
    const loaded=performance.now();
    await changed(signals);
    await expect.poll(()=>cuts.length-before).toBe(1);
    await ready();
    const loadedMs=performance.now()-loaded;
    const burstReads=cuts.length-before;
    assert.equal(burstReads,1);
    const afterBurst=await read();
    assert.equal(afterBurst.frame.manifest.versions.work!.eventSequence,seq);
    // Additional stress with an independent browser task per durable event.
    await choice.selectOption('APPROVE');await rationale.fill('Review supplier terms');
    phase="individual";
    const flowStart=performance.now(), baseline=cuts.length;
    const delivery: {seq:number,atMs:number}[]=[];
    lowWater=seq;
    streaming=true;
    for(let j=0;j<100;j++){
      await event(unrelated);await changed(['works/'+unrelated]);
      seq=await event(fixture.workId);
      lowWater=seq;
      delivery.push({seq,atMs:performance.now()-flowStart});
      await changed(['works/'+fixture.workId]);
    }
    await ready();
    const latest=await page.locator('[data-canvas-cut]').getAttribute('data-canvas-cut');
    assert(latest);
    assert.equal(witnesses.get(latest)?.seq,seq);
    phase="afterIndividual";
    const settled=performance.now()-flowStart;
    const reads=cuts.length-baseline;
    assert(reads>0);
    streaming=false;
    assert.equal((await read()).frame.manifest.versions.work!.eventSequence,seq);
    assert(!calls.some(op=>op.endsWith('/votes')));
    assert.equal(await choice.inputValue(),'APPROVE');
    assert.equal(await rationale.inputValue(),'Review supplier terms');
    console.log("STREAM_OBSERVATIONS "+JSON.stringify({pairs:100,reads,intervals,settled,delivery,
      afterLastMs:settled-delivery.at(-1)!.atMs,afterFirstMs:settled-delivery[0]!.atMs}));
    // Account for owner reads released by the final cut, even when they
    // finish after the primary decision is actionable.
    const panels=['GET workforce/execution-programs','POST company-brain/application-projection'];
    const panelReads=(op:string)=>calls.filter(call=>call===op).length;
    const panelStart=panels.map(panelReads);
    // Hold an older snapshot until a selected notification arrives in
    // a different browser task. The second read must still happen exactly once.
    const ahead=cuts.length;
    const arrived=new Promise<void>(ok=>{reached=ok;});
    mode='delay';
    await refresh();await arrived;
    const delayed=cuts.at(-1)!;
    await event(unrelated);
    seq=await event(fixture.workId);
    await changed(signals);
    await expect(vote.getByRole('button',{name:'Review official vote'})).toBeDisabled();
    // Separate browser tasks while the aggregate is deliberately held.
    // A synchronous React batch alone cannot satisfy this check.
    const heldStart=panels.map(panelReads);
    for(let i=0;i<8;i++){
      await changed(['works/'+fixture.workId]);
      await page.evaluate(()=>new Promise<void>(ok=>requestAnimationFrame(()=>ok())));
    }
    for(const [index,op] of panels.entries()){
      assert(panelReads(op)-heldStart[index]!<=1,'Repeated '+op+' during one held decision');
    }
    const beforeRelease=panels.map(panelReads);
    mode='live'; release();
    await expect.poll(()=>cuts.length-ahead).toBe(2);
    await ready();
    assert.equal(cuts.length-ahead,2);
    assert.equal(witnesses.get(cuts.at(-1)!)?.seq,seq);
    assert(!frames.some(f=>f.signature===delayed));
    for(const [index,op] of panels.entries()){
      await expect.poll(()=>panelReads(op)).toBeGreaterThan(beforeRelease[index]!);
    }
    console.log("FANOUT "+JSON.stringify(fanout));
    console.log("TRAILING_READS "+JSON.stringify(panels.map((op,i)=>({
      op,throughNextDecision:panelReads(op)-panelStart[i]!,whileHeld:beforeRelease[i]!-heldStart[i]!,
      afterRelease:panelReads(op)-beforeRelease[i]!,
    }))));
    for(const fault of ['missing','duplicate'] as const){
      mode=fault;
      await refresh();
      await expect(review).toHaveCount(0);
      await expect(choice).toHaveCount(0);
      mode='live';await refresh();await ready();
    }
    await page.context().setOffline(true);
    await expect(review).toHaveCount(0);
    await page.context().setOffline(false);
    await ready();
    console.log('Verified transport faults and offline recovery');
    const cdp=await page.context().newCDPSession(page);
    await cdp.send('Emulation.setCPUThrottlingRate',{rate:4});
    const slow=performance.now();
    await page.reload();await ready(20000);
    const slowOpenMs=performance.now()-slow;
    await cdp.send('Emulation.setCPUThrottlingRate',{rate:1});
    console.log('Throttled open',slowOpenMs,'ms');
    const reviewer=performance.now();
    await choice.selectOption('DEFER');
    await rationale.fill('Verify the cited payment term');
    await vote.getByRole('button',{name:'Review official vote'}).click();
    await vote.getByRole('checkbox').check();
    // The IC packet itself stays eligible while a selected Work commit is
    // missed by the notification channel. A stale confirmation cannot travel.
    const oldCut=await page.locator('[data-canvas-cut]').getAttribute('data-canvas-cut');
    await event(fixture.workId);
    const retryAt=performance.now();
    await vote.getByRole('button',{name:'Record my vote'}).click();
    await expect(page.locator('[data-canvas-cut]')).not.toHaveAttribute('data-canvas-cut',oldCut!);
    assert.equal(calls.filter(c=>c.endsWith('/votes')).length,0,'Confirmation crossed a missed Work revision');
    await ready();
    await expect(choice).toHaveValue('DEFER');
    await expect(rationale).toHaveValue('Verify the cited payment term');
    await vote.getByRole('button',{name:'Review official vote'}).click();
    await vote.getByRole('checkbox').check();
    const retryMs=performance.now()-retryAt;
    await event(unrelated);
    const saved=page.waitForResponse(r=>r.url().endsWith('/votes'));
    await vote.getByRole('button',{name:'Record my vote'}).click();
    const result=await saved;
    assert(result.ok(),String(result.status()));
    const receipt=await result.json();
    const votes=await cluster.admin.query(`SELECT id,choice,packet_revision_id,voting_basis_version,employee_id
      FROM finnor_os.pe_ic_votes WHERE tenant_id=$1 AND ic_case_id=$2`,[fixture.tenantId,fixture.icCaseId]);
    assert.equal(votes.rowCount,1);
    const row=votes.rows[0];
    assert.equal(row.id,receipt.vote.id);assert.equal(row.choice,'DEFER');assert.equal(row.employee_id,fixture.ownerId);
    assert.equal(row.packet_revision_id,reviewed.frame.ic!.packetRevision!.id);
    await expect(review.getByText(/Recorded votes/)).toBeVisible();
    const automationMs=performance.now()-reviewer;
    const peer=await http.read(icPath,'other');
    const peerCanVote=peer.status===200 && peer.body.controls.recordVote;
    await rationale.focus();
    const start=performance.now();
  const replacement=await ingestArtifact(scope.auth,{title:'Supplier terms.xlsx',bytes:bytes2,origin:'manual_upload',documentId:artifact.documentId,parentVersionId:artifact.version.id,expectedHead:artifact.version.id});
    const acknowledged=performance.now();
    await changed(['documents/'+artifact.documentId]);
    await expect(review).toHaveAttribute('data-review-state','renew');
    const refreshedMs=performance.now()-acknowledged;
    await expect(rationale).toBeFocused();
    await expect(rationale).toHaveValue('Verify the cited payment term');
    await expect(review).toContainText(replacement.version.id.slice(-8));
    await review.getByText(/Recorded votes/).click();
    await expect(review).toContainText('Historical vote');
    await expect(review).toContainText(row.packet_revision_id);
    assert.equal(await review.getByText(/Refreshing the case/).count(),0,"Historical evidence cannot keep the pending vote notice");
    await expect(review.locator('.ct-ic-vote__notice')).toHaveCount(0);
    if(captures) {
      await page.setViewportSize({width:1440,height:1850});
      await review.screenshot({path:resolve(captures,'historical-vote.png')});
      await page.setViewportSize({width:1440,height:1000});
    }
    const prevCount=citationReads.length;
    const past=review.getByRole('button',{name:/Open earlier citation/});
    await past.click();
    await expect(anchor).toContainText(n.hash);
    const earlierEvidence=anchor.getByRole('region',{name:'Earlier citation'});
    await expect(earlierEvidence.locator('dd').first()).toHaveText('100');
    assert.deepEqual(citationReads.slice(prevCount).map(x=>x.version),[artifact.version.id]);
    await anchor.getByRole('button',{name:'Compare the same cell'}).click();
    const replacementEvidence=anchor.getByRole('region',{name:'Replacement at review'});
    await expect(replacementEvidence.locator('dd').first()).toHaveText('120');
    await expect(replacementEvidence).toContainText(replacement.version.id);
    await expect(earlierEvidence.locator('dd').first()).toHaveText('100');
    assert.deepEqual(citationReads.slice(prevCount).map(x=>x.version),[artifact.version.id,replacement.version.id]);
    if(captures) await dialog.screenshot({path:resolve(captures,'workbook-comparison.png')});
    await anchor.getByRole('button',{name:'Hide comparison'}).click();
    await expect(replacementEvidence).toHaveCount(0);
    changeValue=true;
    await anchor.getByRole('button',{name:'Compare the same cell'}).click();
    await expect(anchor.getByRole('alert')).toContainText('replacement cell could not be verified');
    assert(!changeValue);
    await expect(earlierEvidence.locator('dd').first()).toHaveText('100');
    await expect(replacementEvidence).toHaveCount(0);
    await expect(anchor.locator('dd')).toHaveText(['100']);
    await page.keyboard.press('Escape');await expect(past).toBeFocused();
    const query={view:'citation',anchorId:n.id,versionId:artifact.version.id};
    const missingVersion=await http.readResponse(doc,{view:'citation',anchorId:n.id});
    assert.equal(missingVersion.status,400);await missingVersion.body?.cancel();
    const wrongAnchor=await http.readResponse(doc,{...query,anchorId:n.id+'-absent'});
    assert.equal(wrongAnchor.status,404);await wrongAnchor.body?.cancel();
    const afterChange=await http.readResponse(doc,query);
    assert.equal(afterChange.status,200);
    assert.equal(afterChange.headers.get('cache-control'),'private, no-store');
    const exact=await afterChange.json() as Record<string,any>;
    assert.equal(exact.versionId,artifact.version.id);
    assert.equal(exact.node.hash,n.hash);
    assert.equal(String(exact.node.data.value),'100');
    assert.deepEqual(Object.keys(exact).sort(),['byteSha256','documentId','kind','node','semanticHash','title','versionId']);
    console.log('CITATION_CHECKS '+JSON.stringify({first:100,second:120,readsIncludingRejectedRetry:citationReads.slice(prevCount).length,alteredRejected:true,alteredComparisonRejected:true,missingPin:missingVersion.status,missingAnchor:wrongAnchor.status}));

    const head=await read();
    assert.equal(pinOf(head).currentVersionId,replacement.version.id);
    assert.equal(head.frame.ic!.controls.recordVote,false);
    assert.equal(await review.getAttribute('data-packet'),head.frame.ic!.packetRevision!.id);
    assert.equal(calls.filter(c=>c.endsWith('/votes')).length,1);
    // Deny a still-authenticated employee while an older successful read is held.
    const captured=new Promise<void>(ok=>{reached=ok;});
    mode='delay';await refresh();await captured;
    await cluster.admin.query("UPDATE finnor_os.users SET status='suspended' WHERE tenant_id=$1 AND id=$2",
      [fixture.tenantId,fixture.ownerId]);
    mode='live';
    const refusal=page.waitForResponse(r=>r.url().endsWith(aggregate)&&[401,403,404].includes(r.status()));
    await page.evaluate(()=>(window as any).invalidateCanvasAuthority());
    await expect(review).toHaveCount(0);release();await refusal;
    await expect(page.locator('[data-canvas-cut]')).toHaveCount(0);
    const withdrawn=await http.readResponse(doc,query);
    assert([401,403,404].includes(withdrawn.status));
    await withdrawn.body?.cancel();
    await expect(dialog).toHaveCount(0);
    assert.deepEqual(errors,[]);
    assert(frames.length>=24);
    for(const frame of frames) {
      assert(!invalid.has(frame.signature),'Malformed response reached a frame');
      const expected=witnesses.get(frame.signature);
      assert(expected,'No durable readback for visible decision');
      assert.equal(frame.packet,expected.packet);
      assert(frame.text.includes(expected.rationale),'Recommendation disagreed with the decision');
      if(frame.enabled || frame.state==='vote') assert(expected.eligible,'Ineligible vote displayed');
      if(frame.pending) assert(!frame.enabled && frame.state!=='vote','Action survived a superseded cut');
      if(expected.eligible && !frame.pending) {
        assert.equal(frame.state,'vote','Eligible decision lost its vote path');
        assert(frame.confirming || frame.hasReview,'No visible review or confirmation control');
        if(frame.hasChoice && !frame.confirming && !frame.submitting) assert(frame.enabled,'Eligible draft cannot be reviewed');
      }
      if(expected.historical) {
        assert(frame.text.includes(expected.head.slice(-8)));
        assert.equal(frame.enabled,false);
      }
    }
    assert(frames.some(f=>witnesses.get(f.signature)?.historical && f.text.includes('Historical vote')));
    const evidence=frames.map(({text:description,...frame})=>({
      ...frame,labelDigest:createHash('sha256').update(description).digest('hex'),...witnesses.get(frame.signature) && {seq:witnesses.get(frame.signature)!.seq,
        eligible:witnesses.get(frame.signature)!.eligible,historical:witnesses.get(frame.signature)!.historical},
    }));
    if (process.env.FINNOR_TEST_FRAME_TRACE==='1') console.log('DECISION_TRACE '+JSON.stringify(evidence));
    console.log(JSON.stringify({status:'PASS',profile:'Disposable database, signed loopback, authored thread and Next navigation, scripted reviewer',
      renderedTransitions:frames.length,verifiedSnapshots:witnesses.size,independentSqlMs:timings.reduce((a,b)=>a+b,0),
      normalReads,normalMs,loadedMs,firstOpenMs,slowOpenMs,slowWithinFiveSeconds:slowOpenMs<=5000,initialJs,initialCalls,disclosureMs,disclosureJs,orders:times.length,
      gatedRefreshP99Ms:Math.max(...times),retryMs,automationMs,workbookWriteMs:acknowledged-start,refreshedMs,
      peerCanVote,selectedEvents:100,otherEvents:100,burstReads,inFlightRetries:1,jsBytes,requests:calls.length,
      cutCount:cuts.length,cutBytes:sizes.reduce((a,b)=>a+b,0),refused:1,corrupted:2},null,2));
  } catch(error) {
    console.error({errors,cuts:cuts.length,last:calls.slice(-6)});
    throw error;
  } finally {
    console.log('ADJACENT_DUE '+JSON.stringify(billing));
    release();await browser.close();host.closeAllConnections();host.close();
  }
} finally {
  await http?.close();
  await cluster.stop();
}

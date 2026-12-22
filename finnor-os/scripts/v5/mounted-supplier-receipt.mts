// Disposable browser qualification. Render the real Employee Desk, session provider and fetch client.
// Only the standalone page host/pass-through proxy and test identity provider are replaced.
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {once} from 'node:events';
import {readFile,writeFile} from 'node:fs/promises';
import {createServer} from 'node:http';
import {resolve,join} from 'node:path';
import {build} from 'esbuild';
import {chromium,expect} from 'playwright/test';
type BrowserInput={origin:string;authOrigin:string;loginEmail:string;workId:string;effectId:string;receiptDigest:string;
  documentId:string;versionId:string;sourceHash:string;directory:string;revision:string;grossText:string;
  tenantId:string;employeeId:string;correctionIds?:string[];deadline:string;
  withdrawAccess?: () => Promise<{employeeId: string; committedAt: string}>};
type WatchInput = Pick<BrowserInput, "origin"|"authOrigin"|"loginEmail"|"workId"|"tenantId"|"employeeId"|
  "documentId"|"versionId"|"directory"|"revision"> & {monitored:true; previousVersionId:string};
const sha=(b:Buffer)=>createHash('sha256').update(b).digest('hex');
export async function checkMountedSupplierReceipt(f:BrowserInput|WatchInput) {
  for(const origin of [f.origin,f.authOrigin])assert.match(origin,/^http:\/\/127\.0\.0\.1:\d+$/);
  const root=resolve(import.meta.dirname,'../../..');
  const [baseCss, font] = await Promise.all([
    readFile(join(root, 'src/components/centropy/shell/centropy-base.css')),
    readFile(join(root, 'public/fonts/Inter-4.1.woff2')),
  ]);
  const boot=[
    'import {createRoot} from "react-dom/client";',
    'import {getSupabaseBrowser} from "@/lib/centropy/supabase-browser";',
    'import {CentropyAuthProvider} from "@/components/centropy/lib/centropy-auth";',
    'import {onCentropyRequest} from "@/components/centropy/lib/api";',
    'window.__finishedGetPaths=[];onCentropyRequest(e=>{if(e.method==="GET")window.__finishedGetPaths.push(e.path)});',
    'import {EmployeeDeskWork} from "@/components/centropy/canvas/EmployeeDesk";',
    'const sdk=await getSupabaseBrowser();',
    'const login=await sdk.auth.signInWithPassword({email:'+JSON.stringify(f.loginEmail)+',password:"local-disposable-no-authority"});',
    'if(login.error)throw login.error;',
    'window.__signedIn=!!login.data.session;sdk.auth.onAuthStateChange((_,s)=>{window.__signedIn=!!s});',
    'window.__fixtureSignOut=()=>sdk.auth.signOut();',
    'window.__fixtureHasSession=async()=>!!(await sdk.auth.getSession()).data.session;',
    'createRoot(document.getElementById("root")).render(<CentropyAuthProvider><EmployeeDeskWork workId={new URLSearchParams(location.search).get("workId")}/></CentropyAuthProvider>);'
  ].join('\n');
  const compiled=await build({absWorkingDir:root,stdin:{contents:boot,loader:'tsx',resolveDir:root},bundle:true,format:'esm',platform:'browser',
    target:'es2022',jsx:'automatic',outdir:'receipt-assets',alias:{'@':join(root,'src')},write:false,logLevel:'silent',
    define:{'process.env':JSON.stringify({NODE_ENV:'production',NEXT_PUBLIC_SUPABASE_URL:f.authOrigin,NEXT_PUBLIC_SUPABASE_ANON_KEY:'disposable-publishable-not-live'})}});
  const script = compiled.outputFiles.find(file => file.path.endsWith(".js"));
  const styles = compiled.outputFiles.find(file => file.path.endsWith(".css"));
  assert(script && styles?.contents.length, "The Desk must be measured with its styles loaded");
  const desk='/centropy/desk/work',doc='/api/centropy/documents/'+f.documentId,work='/api/centropy/works/'+f.workId;
  type Identity = {tenantId:string; employeeId:string; authorityRevision:number};
  const calls:Array<{path:string,status:number,corrupted:boolean,identity?:Identity}>=[],checks:string[]=[];
  let actionable:Record<string,unknown> | undefined;
  let corruptNext=false;
  let gate: { capture: () => void; release: Promise<void> } | undefined;
  let resume = () => {};
  let heldWorkRefusal: Promise<void> | undefined;
  let releaseWorkRefusal = () => {};
  function holdNextResponse() {
    let capture!: () => void;
    const captured = new Promise<void>(done => { capture = done; });
    gate = { capture, release: new Promise<void>(done => { resume = done; }) };
    return captured;
  }
  const byteCalls = () => calls.filter(call => call.path.startsWith(doc) && !call.path.includes("view=version-access"));
  const host=createServer(async(req,res)=>{
    try{
      const url=new URL(req.url??'/', 'http://127.0.0.1');
      if(req.method==='GET'&&url.pathname===desk){res.writeHead(200,{'content-type':'text/html'});res.end('<!doctype html><meta name="viewport" content="width=device-width, initial-scale=1"><title>Supplier review</title><link rel="stylesheet" href="/centropy-base.css"><link rel="stylesheet" href="/receipt-test.css"><div id="root"></div><script type="module" src="/receipt-test.js"></script>');return;}
      if(req.method==='GET'&&url.pathname==='/centropy-base.css'){res.writeHead(200,{'content-type':'text/css'});res.end(baseCss);return;}
      if(req.method==='GET'&&url.pathname==='/fonts/Inter-4.1.woff2'){res.writeHead(200,{'content-type':'font/woff2'});res.end(font);return;}
      if(req.method==='GET'&&url.pathname==='/receipt-test.js'){res.writeHead(200,{'content-type':'text/javascript'});res.end(script.contents);return;}
      if(req.method==='GET'&&url.pathname==='/receipt-test.css'){res.writeHead(200,{'content-type':'text/css'});res.end(styles.contents);return;}
      const citation='monitored' in f && url.pathname===doc+'/artifact' && url.searchParams.get('view')==='citation' &&
        [f.previousVersionId,f.versionId].includes(url.searchParams.get('versionId')??'');
      if(req.method!=='GET'||(!citation&&!['/api/centropy/me',work,doc].includes(url.pathname))||
        (url.pathname===work&&url.searchParams.get('view')!=='desk'&&
         !('correctionIds' in f && f.correctionIds && url.searchParams.get('view')==='supplier-economic-history' &&
           url.searchParams.get('effectId')===f.effectId && url.searchParams.get('receiptDigest')===f.receiptDigest))||(url.pathname===doc&&url.searchParams.get('versionId')!==f.versionId)){res.writeHead(404);res.end();return;}
      const upstream=await fetch(f.origin+url.pathname.replace('/api/centropy/','/api/')+url.search,{
        headers:{authorization:req.headers.authorization??''},signal:AbortSignal.timeout(10000)});
      const isWorkbook = url.pathname===doc && !url.searchParams.has("view");
      const bytes=Buffer.from(await upstream.arrayBuffer()), corrupt=corruptNext&&isWorkbook&&upstream.ok;
      if(corrupt){assert(bytes.length>0);bytes[0]=bytes[0]!^1;corruptNext=false;}
      let identity: Identity | undefined;
      if (url.pathname === "/api/centropy/me" && upstream.ok) {
        const me = JSON.parse(bytes.toString("utf8"));
        assert.equal(me.userId, f.employeeId);
        assert.equal(me.employeeId, f.employeeId);
        assert.equal(me.tenantId, f.tenantId);
        assert.equal(me.authority.employeeId, f.employeeId);
        assert(Number.isSafeInteger(me.authority.revision) && me.authority.revision > 0);
        identity = {tenantId:me.tenantId, employeeId:me.employeeId, authorityRevision:me.authority.revision};
      }
      calls.push({path:url.pathname+url.search,status:upstream.status,corrupted:corrupt,...(identity ? {identity} : {})});
      if(gate&&isWorkbook&&upstream.ok){const held=gate;gate=undefined;held.capture();await held.release;}
      if (url.pathname === work && [401,403,404].includes(upstream.status)) await heldWorkRefusal;
      res.writeHead(upstream.status,{'content-type':upstream.headers.get('content-type')??'application/octet-stream','cache-control':'private, no-store'});res.end(bytes);
    }catch{res.writeHead(500);res.end();}
  });
  host.listen(0,'127.0.0.1');await once(host,'listening');
  const address=host.address();assert(address&&typeof address==='object');
  const browser=await chromium.launch({headless:true, ...(process.env.FINNOR_TEST_CHROMIUM ? {executablePath:process.env.FINNOR_TEST_CHROMIUM}:{}),
    args:['--no-sandbox','--disable-dev-shm-usage']});
  const page=await browser.newPage({acceptDownloads:true});page.setDefaultTimeout(12000);
  const errors:string[]=[];page.on('pageerror',e=>errors.push(e.message));
  const transitions:Array<{event:string;at:string;session:boolean;visible:number;controls:number;downloads:number;docCalls:number;digest?:string}>=[];
  let downloads=0;page.on('download',()=>{downloads++;});
  let failure:string|undefined;
  let financeHistory:Record<string,unknown>|undefined;
  let remoteRevocation: {employeeId:string;committedAt:string;observedAt:string;status:number;
    artifactRefusalStatus:number;artifactRefusalAt:string;sessionStillPresent:boolean} | undefined;
  try{
    await page.goto('http://127.0.0.1:'+address.port+desk+'?workId='+f.workId);
    if ('monitored' in f) {
      const history = page.getByRole('button',{name:'Inspect decision history'});
      await history.focus();
      await page.keyboard.press('Enter');
      const review = page.getByRole('region',{name:'Decision history'});
      await expect(review.getByText('Supplier rebate changed')).toBeVisible();
      await expect(review).toContainText('16.00 USD → 22.00 USD');
      await expect(review).toContainText('25.00 USD → 32.00 USD');
      await expect(review).toContainText('9.00 USD → 10.00 USD');
      await expect(review).toContainText('This watch is read-only.');
      await expect(review.getByRole('button',{name:/approve|authorize|download|post credit/i})).toHaveCount(0);
      checks.push('Keyboard access to read-only net, gross and cost comparison without approval or payout controls.');
      const terms = review.locator('summary').filter({hasText:'Changed terms and cited cells'});
      await terms.focus();
      await page.keyboard.press('Enter');
      const comparison = review.getByRole('region',{name:'Rebate comparison'});
      await expect(comparison.getByRole('cell',{name:'2500'})).toBeVisible();
      await expect(comparison.getByRole('cell',{name:'3200'})).toBeVisible();
      await review.screenshot({path:join(f.directory,'mounted-rebate-watch.png')});
      assert.equal(byteCalls().length,0);
      await comparison.getByRole('button',{name:'Compare credit cap'}).click();
      const dialog = page.getByRole('dialog',{name:'Cited evidence'});
      await expect(dialog.getByRole('region',{name:'Earlier citation'}).getByText('2500',{exact:true})).toBeVisible();
      await dialog.getByRole('button',{name:'Compare the same cell'}).click();
      await expect(dialog.getByRole('region',{name:'Replacement at review'}).getByText('3200',{exact:true})).toBeVisible();
      const reads = calls.filter(c => c.path.startsWith(doc+'/artifact'));
      assert.deepEqual(reads.map(c => [new URL(c.path,f.origin).searchParams.get('versionId'),c.status]),
        [[f.previousVersionId,200],[f.versionId,200]]);
      await dialog.screenshot({path:join(f.directory,'mounted-rebate-citation.png')});
      checks.push('Verified both exact credit cap cell values and version identities via signed citation reads.');
      await page.keyboard.press('Escape');
      await terms.click();
      await page.setViewportSize({width:390,height:840});
      await review.screenshot({path:join(f.directory,'mounted-rebate-mobile.png')});
      assert(await page.evaluate(()=>document.documentElement.scrollWidth<=window.innerWidth &&
        Array.from(document.querySelectorAll('.ct-employee-desk')).every(el=>el.scrollWidth<=el.clientWidth)),'Page overflow at 390 px');
      await page.evaluate(()=>(window as unknown as {__fixtureSignOut:()=>Promise<void>}).__fixtureSignOut());
      await expect(review).toHaveCount(0);
      assert.equal(downloads,0);
      assert.deepEqual(errors,[]);
      checks.push('No page overflow at 390 px. Sign-out withdrew the comparison without downloading a workbook.');
      return;
    }
    const disclosure=page.locator('summary').filter({hasText:'Verified supplier credit receipt'});
    const sample=async(event:string,digest?:string)=>{
      const session=await page.evaluate(()=>(window as unknown as {__signedIn:boolean}).__signedIn);
      transitions.push({event,at:new Date().toISOString(),session,visible:await disclosure.count(),
        controls:await page.getByRole('button',{name:'Download cited workbook',exact:true}).count(),
        downloads,docCalls:calls.filter(c=>c.path.startsWith(doc)).length,digest});
    };
    await disclosure.waitFor({timeout:12000});
    assert.equal(byteCalls().length,0);
    await disclosure.focus();await page.keyboard.press('Enter');
    await expect(page.getByText(f.receiptDigest,{exact:true})).toBeVisible();
    await expect(page.getByText(f.versionId,{exact:true}).last()).toBeVisible();
    await expect(page.getByText(f.sourceHash,{exact:true})).toBeVisible();
    await expect(page.getByText('The supplier posted '+f.grossText+' at settlement.',{exact:false})).toBeVisible();
    assert.equal(byteCalls().length,0);
    const button=page.getByRole('button',{name:'Download cited workbook',exact:true});
    await expect(button).toBeVisible();
    await expect(button).toBeEnabled();
    await button.click({trial:true});
    const identity = calls.slice().reverse().find(c => c.path === "/api/centropy/me")?.identity;
    assert(identity && calls.some(c => c.path === work + "?view=desk" && c.status === 200));
    const at = new Date().toISOString();
    assert(Date.parse(at) <= Date.parse(f.deadline), "Actionable receipt missed the original deadline");
    actionable = {at, ...identity, workId:f.workId, effectId:f.effectId, receiptDigest:f.receiptDigest,
      sourceVersionId:f.versionId, sourceSha256:f.sourceHash, callsObserved:calls.length};
    checks.push('Exact signed Work receipt and caveat reached by keyboard; no source fetch on open.');
    if(f.correctionIds){
      const history=page.locator('summary').filter({hasText:'Finance history and corrections'});
      await history.focus();await page.keyboard.press('Enter');
      const panel=page.locator('[aria-label="Finance history"]');
      await expect(panel.getByRole('heading',{name:'Reconciliation required'})).toBeVisible();
      const ids=panel.locator('[aria-label="Corrections"] code');
      await expect(ids).toHaveCount(f.correctionIds.length);
      assert.deepEqual(await ids.allTextContents(),f.correctionIds);
      await expect(panel.getByText('Profit and cash received remain unverified.',{exact:false})).toBeVisible();
      const observedAt=new Date().toISOString();
      assert(f.deadline && Date.parse(observedAt)<=Date.parse(f.deadline),"Employee readback missed original deadline");
      financeHistory={workId:f.workId,effectId:f.effectId,receiptDigest:f.receiptDigest,
        status:"RECONCILIATION_REQUIRED",correctionIds:f.correctionIds,observedAt};
    }
    await page.screenshot({path:join(f.directory,'mounted-supplier-receipt.png'),fullPage:true});
    const [saved]=await Promise.all([page.waitForEvent('download'),button.click()]);
    const path=await saved.path();assert(path);const downloadedHash=sha(await readFile(path));assert.equal(downloadedHash,f.sourceHash);
    await expect(page.getByText('Downloaded the exact cited version.')).toBeVisible();
    checks.push('Requested immutable version via signed document owner; independently hashed downloaded browser file.');
    const transfer=doc+"?versionId="+f.versionId, confirmation=transfer+"&view=version-access";
    const documentCalls=()=>calls.filter(c=>c.path.startsWith(doc));
    assert.deepEqual(documentCalls(),[transfer,confirmation,confirmation].map(path=>({path,status:200,corrupted:false})));
    // Chromium may refresh the authenticated view on return from a download.
    // Re-open only the same signed receipt. Never replay the byte request.
    const openReceipt=async()=>{
      await expect(disclosure).toBeVisible();
      if (!await button.isVisible()) await disclosure.click();
      await expect(page.getByText(f.receiptDigest,{exact:true})).toBeVisible();
      await expect(button).toBeVisible();
    };
    await openReceipt();
    await sample("saved",downloadedHash);
    corruptNext=true;await button.click();
    await expect(page.getByText('The cited version could not be verified or downloaded.',{exact:false})).toBeVisible();
    assert.equal(downloads,1);checks.push('A one-byte transport error yielded an explicit hold, no wrong workbook and no fallback.');
    assert.deepEqual(documentCalls().slice(3),[{path:transfer,status:200,corrupted:true}]);
    await sample("corrupt-blocked");
    // Hold an already authorized, correct byte response in transit. Wait below
    // for the real fetch client's completion notification, not an arbitrary sleep.
    const captured=holdNextResponse();await button.click();
    await Promise.race([captured,new Promise<never>((_,no)=>{const t=setTimeout(()=>no(Error('Signed download was not captured')),10000);t.unref();})]);
    await page.evaluate(()=> (window as unknown as {__fixtureSignOut:()=>Promise<unknown>}).__fixtureSignOut());
    await expect(disclosure).toHaveCount(0);await expect(page.getByText(f.receiptDigest,{exact:true})).toHaveCount(0);
    checks.push('Signing out removes the already-open receipt and download control.');
    // Two independent publication checks, three actual byte requests.
    assert.deepEqual(documentCalls().slice(4),[{path:transfer,status:200,corrupted:false}]);
    const expected=5;
    resume();
    await page.waitForFunction(({path, count})=>(window as unknown as {__finishedGetPaths:string[]}).__finishedGetPaths.filter(p=>p===path).length===count,
      {path:'/documents/'+f.documentId, count:expected});
    assert.equal(downloads,1);assert.deepEqual(errors,[]);assert.equal(byteCalls().length,3);
    assert.equal(documentCalls().length,expected);
    assert.equal(documentCalls().filter(c=>c.path===confirmation).length,2);
    checks.push('Already-authorized intact bytes delivered after sign-out finished the real client request without creating a second download.');
    await sample("signed-out");
    if (f.withdrawAccess) {
      await page.reload();
      await disclosure.waitFor();
      await disclosure.click();
      const captured = holdNextResponse();
      await button.click();
      await Promise.race([captured, new Promise<never>((_,reject) => {
        const timer = setTimeout(() => reject(Error("The remotely withdrawn read did not reach the browser proxy")), 10000);
        timer.unref();
      })]);
      heldWorkRefusal = new Promise<void>(done => { releaseWorkRefusal = done; });
      await sample("pending");
      const withdrawal = await f.withdrawAccess();
      const artifactRefusal = page.waitForResponse(response => response.url().includes(doc + "?")
        && response.url().includes("view=version-access") && [401,403,404].includes(response.status()));
      resume();
      const refused = await artifactRefusal;
      await refused.finished();
      const artifactRefusalAt = new Date().toISOString();
      // The artifact denial must withdraw the Desk receipt while the Work
      // denial is still withheld. Its disappearance is not evidence that the
      // independent Work request has reached the server yet.
      await expect(disclosure).toHaveCount(0);
      await expect(page.getByText(f.receiptDigest,{exact:true})).toHaveCount(0);
      await sample("document-denied");
      const workRefusal = page.waitForResponse(response =>
        new URL(response.url()).pathname===work && [401,403,404].includes(response.status()));
      releaseWorkRefusal();
      const deniedWork = await workRefusal;
      await deniedWork.finished();
      const newWork = calls.slice().reverse().find(call => call.path.startsWith(work));
      assert(newWork && [401,403,404].includes(newWork.status));
      assert.equal(newWork.status,deniedWork.status());
      await expect(disclosure).toHaveCount(0);
      await expect(page.getByText(f.receiptDigest,{exact:true})).toHaveCount(0);
      const sessionStillPresent = await page.evaluate(() => (window as unknown as {__fixtureHasSession:()=>Promise<boolean>}).__fixtureHasSession());
      assert.equal(sessionStillPresent,true);
      assert.equal(downloads,1);
      assert.equal(byteCalls().length,4);
      assert.deepEqual(documentCalls().slice(expected),[
        {path:transfer,status:200,corrupted:false},
        {path:confirmation,status:refused.status(),corrupted:false},
      ]);
      await sample("work-denied");
      remoteRevocation = {...withdrawal,observedAt:new Date().toISOString(),status:newWork.status,
        artifactRefusalStatus:refused.status(),artifactRefusalAt,sessionStillPresent};
      checks.push('Remote suspension while still signed in removed the original Work and withheld its previously authorized bytes.');
    }
  }catch(e){
    failure=String(e);
    if ('monitored' in f) await page.screenshot({path:join(f.directory,'watch-failure.png'),fullPage:true}).catch(()=>{});
    throw e;
  }
  finally{
    resume();
    releaseWorkRefusal();
    try{await writeFile(join(f.directory,'monitored' in f?'mounted-rebate-watch.json':'mounted-supplier-receipt.json'),JSON.stringify({
      status:failure?'FAIL':'PASS',revision:f.revision,workId:f.workId,
      ...('monitored' in f ? {previousVersionId:f.previousVersionId} : {effectId:f.effectId,receiptDigest:f.receiptDigest,sourceSha256:f.sourceHash}),
      sourceVersionId:f.versionId,browser:browser.version(),checks,calls,actionable,transitions,downloads,errors,failure,remoteRevocation,financeHistory,
      scope:'Real Chromium, production EmployeeDeskWork, CentropyAuthProvider, fetch and download; actual signed disposable owner routes. Standalone page host and pass-through proxy; not a full deployed Next install or measured product p95.'
    },null,2)+'\n');}finally{await browser.close();host.closeAllConnections();await new Promise<void>(ok=>host.close(()=>ok()));}
  }
}

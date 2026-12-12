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
  documentId:string;versionId:string;sourceHash:string;directory:string;revision:string;grossText:string};
const sha=(b:Buffer)=>createHash('sha256').update(b).digest('hex');
export async function checkMountedSupplierReceipt(f:BrowserInput) {
  for(const origin of [f.origin,f.authOrigin])assert.match(origin,/^http:\/\/127\.0\.0\.1:\d+$/);
  const root=resolve(import.meta.dirname,'../../..');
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
    'window.__fixtureSignOut=()=>sdk.auth.signOut();',
    'createRoot(document.getElementById("root")).render(<CentropyAuthProvider><EmployeeDeskWork workId={new URLSearchParams(location.search).get("workId")}/></CentropyAuthProvider>);'
  ].join('\n');
  const compiled=await build({absWorkingDir:root,stdin:{contents:boot,loader:'tsx',resolveDir:root},bundle:true,format:'esm',platform:'browser',
    target:'es2022',jsx:'automatic',loader:{'.css':'empty'},alias:{'@':join(root,'src')},write:false,logLevel:'silent',
    define:{'process.env':JSON.stringify({NODE_ENV:'production',NEXT_PUBLIC_SUPABASE_URL:f.authOrigin,NEXT_PUBLIC_SUPABASE_ANON_KEY:'disposable-publishable-not-live'})}});
  assert.equal(compiled.outputFiles.length,1);
  const desk='/centropy/desk/work',doc='/api/centropy/documents/'+f.documentId,work='/api/centropy/works/'+f.workId;
  const calls:Array<{path:string,status:number,corrupted:boolean}>=[],checks:string[]=[];
  let corruptNext=false,delayNext=false;
  let witnessed!:()=>void,resume!:()=>void;
  const captured=new Promise<void>(ok=>{witnessed=ok}),release=new Promise<void>(ok=>{resume=ok});
  const host=createServer(async(req,res)=>{
    try{
      const url=new URL(req.url??'/', 'http://127.0.0.1');
      if(req.method==='GET'&&url.pathname===desk){res.writeHead(200,{'content-type':'text/html'});res.end('<!doctype html><title>Supplier receipt</title><div id="root"></div><script type="module" src="/receipt-test.js"></script>');return;}
      if(req.method==='GET'&&url.pathname==='/receipt-test.js'){res.writeHead(200,{'content-type':'text/javascript'});res.end(compiled.outputFiles[0]!.contents);return;}
      if(req.method!=='GET'||!['/api/centropy/me',work,doc].includes(url.pathname)||
        (url.pathname===work&&url.searchParams.get('view')!=='desk')||(url.pathname===doc&&url.searchParams.get('versionId')!==f.versionId)){res.writeHead(404);res.end();return;}
      const upstream=await fetch(f.origin+url.pathname.replace('/api/centropy/','/api/')+url.search,{
        headers:{authorization:req.headers.authorization??''},signal:AbortSignal.timeout(10000)});
      const bytes=Buffer.from(await upstream.arrayBuffer()), corrupt=corruptNext&&url.pathname===doc&&upstream.ok;
      if(corrupt){assert(bytes.length>0);bytes[0]=bytes[0]!^1;corruptNext=false;}
      calls.push({path:url.pathname+url.search,status:upstream.status,corrupted:corrupt});
      if(delayNext&&url.pathname===doc&&upstream.ok){delayNext=false;witnessed();await release;}
      res.writeHead(upstream.status,{'content-type':upstream.headers.get('content-type')??'application/octet-stream','cache-control':'private, no-store'});res.end(bytes);
    }catch{res.writeHead(500);res.end();}
  });
  host.listen(0,'127.0.0.1');await once(host,'listening');
  const address=host.address();assert(address&&typeof address==='object');
  const browser=await chromium.launch({headless:true, ...(process.env.FINNOR_TEST_CHROMIUM ? {executablePath:process.env.FINNOR_TEST_CHROMIUM}:{}),
    args:['--no-sandbox','--disable-dev-shm-usage']});
  const page=await browser.newPage({acceptDownloads:true});page.setDefaultTimeout(12000);
  const errors:string[]=[];page.on('pageerror',e=>errors.push(e.message));
  let downloads=0;page.on('download',()=>{downloads++;});
  let failure:string|undefined;
  try{
    await page.goto('http://127.0.0.1:'+address.port+desk+'?workId='+f.workId);
    const disclosure=page.locator('summary').filter({hasText:'Verified supplier credit receipt'});
    await disclosure.waitFor({timeout:12000});
    assert.equal(calls.filter(c=>c.path.startsWith(doc)).length,0);
    await disclosure.focus();await page.keyboard.press('Enter');
    await expect(page.getByText(f.receiptDigest,{exact:true})).toBeVisible();
    await expect(page.getByText(f.versionId,{exact:true}).last()).toBeVisible();
    await expect(page.getByText(f.sourceHash,{exact:true})).toBeVisible();
    await expect(page.getByText('The supplier posted '+f.grossText+' at settlement.',{exact:false})).toBeVisible();
    assert.equal(calls.filter(c=>c.path.startsWith(doc)).length,0);
    checks.push('Exact signed Work receipt and caveat reached by keyboard; no source fetch on open.');
    const button=page.getByRole('button',{name:'Download cited workbook',exact:true});
    const [saved]=await Promise.all([page.waitForEvent('download'),button.click()]);
    const path=await saved.path();assert(path);assert.equal(sha(await readFile(path)),f.sourceHash);
    await expect(page.getByText('Downloaded the exact cited version.')).toBeVisible();
    checks.push('Requested immutable version via signed document owner; independently hashed downloaded browser file.');
    corruptNext=true;await button.click();
    await expect(page.getByText('The cited version could not be verified or downloaded.',{exact:false})).toBeVisible();
    assert.equal(downloads,1);checks.push('A one-byte transport error yielded an explicit hold, no wrong workbook and no fallback.');
    // Hold an already authorized, correct byte response in transit. Wait below
    // for the real fetch client's completion notification, not an arbitrary sleep.
    delayNext=true;await button.click();
    await Promise.race([captured,new Promise<never>((_,no)=>{const t=setTimeout(()=>no(Error('Signed download was not captured')),10000);t.unref();})]);
    await page.evaluate(()=> (window as unknown as {__fixtureSignOut:()=>Promise<unknown>}).__fixtureSignOut());
    await expect(disclosure).toHaveCount(0);await expect(page.getByText(f.receiptDigest,{exact:true})).toHaveCount(0);
    checks.push('Signing out removes the already-open receipt and download control.');
    resume();
    await page.waitForFunction(path=>(window as unknown as {__finishedGetPaths:string[]}).__finishedGetPaths.filter(p=>p===path).length===3,
      '/documents/'+f.documentId);
    assert.equal(downloads,1);assert.deepEqual(errors,[]);assert.equal(calls.filter(c=>c.path.startsWith(doc)).length,3);
    checks.push('Already-authorized intact bytes delivered after sign-out finished the real client request without creating a second download.');
  }catch(e){failure=String(e);throw e;}
  finally{
    resume();
    try{await writeFile(join(f.directory,'mounted-supplier-receipt.json'),JSON.stringify({
      status:failure?'FAIL':'PASS',revision:f.revision,workId:f.workId,effectId:f.effectId,receiptDigest:f.receiptDigest,
      sourceVersionId:f.versionId,sourceSha256:f.sourceHash,browser:browser.version(),checks,calls,downloads,errors,failure,
      scope:'Real Chromium, production EmployeeDeskWork, CentropyAuthProvider, fetch and download; actual signed disposable owner routes. Standalone page host and pass-through proxy; not a full deployed Next install or measured product p95.'
    },null,2)+'\n');}finally{await browser.close();host.closeAllConnections();await new Promise<void>(ok=>host.close(()=>ok()));}
  }
}

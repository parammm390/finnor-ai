// Real generated form + fetch adapter mounted locally; all business responses are
// retained owner receipts or explicitly marked negative controls, never a live tenant.
import assert from 'node:assert/strict'
import {createServer} from 'node:http'
import {readFile,writeFile} from 'node:fs/promises'
import {createRequire} from 'node:module'
import {fileURLToPath} from 'node:url'
import {resolve} from 'node:path'
import {chromium,expect} from '@playwright/test'
const root=fileURLToPath(new URL('../../',import.meta.url))
const checked=JSON.parse(await readFile(resolve(root,'src/components/centropy/canvas/__fixtures__/observed-calculation.json'),'utf8'))
const {build}=createRequire(new URL('../../finnor-os/package.json',import.meta.url))('esbuild')
const boot=`import {createRoot} from "react-dom/client"; import {ArtifactRecordControls} from "@/components/centropy/canvas/ArtifactRecordControls"; const q=new URLSearchParams(location.search); localStorage.setItem("centropy_admin_key","disposable-form-replay-only"); createRoot(document.querySelector('main')).render(<ArtifactRecordControls documentId={q.get('doc')} versionId={q.get('version')} kind="xlsx" anchors={[]}/>);`
const {outputFiles}=await build({absWorkingDir:root,stdin:{contents:boot,loader:'tsx',resolveDir:root},bundle:true,format:'esm',platform:'browser',target:'es2022',jsx:'automatic',loader:{'.css':'empty'},alias:{'@':resolve(root,'src')},write:false,logLevel:'silent',define:{'process.env':JSON.stringify({NODE_ENV:'production',NEXT_PUBLIC_CENTROPY_TEST_MODE:'1',NEXT_PUBLIC_SUPABASE_URL:'http://127.0.0.1:1',NEXT_PUBLIC_SUPABASE_ANON_KEY:'unused-local-app-key'})}})
let current=null
const server=createServer(async(req,res)=>{
 const record=(code,data,type='application/json')=>{res.writeHead(code,{'content-type':type,'cache-control':'no-store'});res.end(type==='application/json'?JSON.stringify(data):data)}
 const url=new URL(req.url,'http://127.0.0.1')
 if(req.method==='GET'&&url.pathname==='/')return record(200,'<!doctype html><html><body><main></main><script type="module" src="/ui.js"></script></body></html>','text/html')
 if(req.method==='GET'&&url.pathname==='/ui.js')return record(200,outputFiles[0].contents,'text/javascript')
 if(!current)return record(404,{})
 const p='/api/centropy/documents/'+current.doc+'/artifact'
 if(req.method==='POST'&&url.pathname===p+'/recalculate'){
   let body='';for await(const x of req)body+=x;current.posts.push(JSON.parse(body));return record(200,current.wire)
 }
 if(req.method==='GET'&&url.pathname===p){
   const v=url.searchParams.get('versionId');current.reads.push(v);if(current.metadataHold)await current.metadataHold
   if(v!==current.wire.versionId)return record(404,{})
   return record(200,{documentId:current.doc,version:{id:v,parent_version_id:current.sibling?checked.fresh.versionId:current.source,origin:'readback'},semantic:{calculationStatus:current.wrongMeta?'stale':'verified'}})
 }
 return record(404,{})
})
await new Promise((ok,no)=>{server.on('error',no);server.listen(0,'127.0.0.1',ok)})
const origin='http://127.0.0.1:'+server.address().port
const binary=process.env.FINNOR_TEST_CHROMIUM
const browser=await chromium.launch({headless:true,...(binary?{executablePath:binary}:{}),args:['--disable-dev-shm-usage']})
const select=outputs=>outputs.map(({worksheetId,address})=>({worksheetId,address}))
const cases=[
 ['stale',checked.stale,'Workbook recalculation not verified',[],select(checked.partial.outputs)],
 ['partial',checked.partial,'Requested ranges verified; workbook not verified',[],select(checked.partial.outputs)],
 ['fresh',checked.fresh,'Saved workbook version verified',[checked.fresh.versionId],select(checked.fresh.outputs)],
 ['historical',checked.historical,'Previously verified workbook version',[checked.historical.versionId],select(checked.historical.outputs)],
 ['legacy',checked.legacy.response,'Earlier service marked this version verified',[checked.legacy.response.versionId],select(checked.legacy.response.outputs)],
 ['unavailable-contract', {status:'verified',versionId:checked.historical.versionId,outputSource:'stored_readback',outputStatus:'unavailable',outputs:[],reason:'EXCEL_HISTORICAL_RANGE_MAPPING_UNAVAILABLE'},'Previously verified workbook version',[checked.historical.versionId],[{worksheetId:'historical-workbook-sheet-id',address:'D5'}]],
 ['wrong-historical-child',{...checked.historical,versionId:checked.independentlyAdvancedVersion},null,[checked.independentlyAdvancedVersion],select(checked.historical.outputs)],
 ['mismatched-meta',checked.fresh,null,[checked.fresh.versionId],select(checked.fresh.outputs)],
]
const results=[]
try{
 for(const [key,wire,title,reads,ranges] of cases){
  const doc=key==='legacy'?checked.legacy.documentId:checked.documentId,source=key==='legacy'?checked.legacy.source:checked.source
  current={doc,source,wire,posts:[],reads:[],sibling:key==='wrong-historical-child',wrongMeta:key==='mismatched-meta'}
  let releaseMetadata;let checkedPending=false
  if(key==='fresh')current.metadataHold=new Promise(ok=>{releaseMetadata=ok})
  const page=await browser.newPage();try{
   const errors=[];page.on('pageerror',e=>errors.push(e.message))
   await page.goto(origin+'/?'+new URLSearchParams({doc,version:source}))
   await page.getByText('Manage exact artifact records',{exact:true}).click()
   const area=page.getByRole('region',{name:'Artifact source records',exact:true})
   await area.getByLabel('Record operation').selectOption('http.post.documents.$id.artifact.recalculate')
   for(let i=0;i<ranges.length;i++){
    await area.getByRole('button',{name:'Add ranges',exact:true}).click()
    await area.getByLabel(/^worksheet (?:id|reference)/i).nth(i).fill(ranges[i].worksheetId)
    await area.getByLabel(/^address/i).nth(i).fill(ranges[i].address)
   }
   await area.getByRole('button',{name:'Review record change'}).click()
   await area.getByRole('checkbox',{name:'I reviewed this exact record change.'}).check()
   await area.getByRole('button',{name:'Record reviewed change'}).click()
   if(releaseMetadata){
    await expect.poll(()=>current.reads.length).toBe(1)
    await expect(area.getByRole('status')).toHaveText('Checking the calculation receipt')
    await expect(area.getByRole('link',{name:/Open exact/})).toHaveCount(0)
    checkedPending=true;releaseMetadata()
   }
   if(title)await expect(area.getByText(title,{exact:true})).toBeVisible();else {
    await expect(area.getByRole('alert')).toContainText('exact saved workbook version could not be independently verified')
    await expect(area.getByRole('status')).toHaveText('Calculation response not independently confirmed')
   }
   const headers=await area.locator('[role=status] > strong').allTextContents()
   if(title){assert.deepEqual(headers,[title]);await expect(area.getByRole('alert')).toHaveCount(0)}
   else assert(!headers.includes('Saved workbook version verified'))
   assert.deepEqual(current.posts,[{versionId:source,ranges}]);assert.deepEqual(current.reads,reads);assert.deepEqual(errors,[])
   const link=area.getByRole('link',{name:key==='legacy'?/Open exact saved version/:/Open exact verified version/})
   if(title&&wire.status==='verified'){
    await expect(link).toHaveCount(1);assert.equal(new URL(await link.getAttribute('href'),origin).searchParams.get('artifactVersionId'),wire.versionId)
    if(key==='historical')assert.notEqual(wire.versionId,checked.independentlyAdvancedVersion)
   } else await expect(link).toHaveCount(0)
   if(key==='partial'){
    await expect(area.getByRole('status')).toContainText('1 of 47 formula cells')
    await area.getByText('Requested range observations (1)',{exact:true}).click()
    await expect(area.locator('strong .ct-facts').filter({hasText:'Summary'}).locator(':scope > span')).toHaveText(['Summary','D5'])
    await expect(area.getByText(String(wire.outputs[0].value.values[0][0]),{exact:true})).toBeVisible()
   }
   if(key==='unavailable-contract')await expect(area.getByRole('status')).toContainText('No current provider values were substituted')
   assert.equal(new URL(page.url()).searchParams.get('version'),source)
   results.push({case:key,title,posts:current.posts.length,metadataVersions:current.reads,pendingMetadataWasHeld:checkedPending,pinnedNavigationWasAutomatic:false,pageErrors:errors})
  }finally{releaseMetadata?.();await page.close()}
 }
}finally{await browser.close();server.closeAllConnections();await new Promise(r=>server.close(r))}
const text=JSON.stringify({scope:'Local mount of real generated form in the registered disposable test mode; not a signed-session proof. The HTTP fixture replays exact separately captured backend reply bodies; this is not live provider egress or a deployed Next installation. Unavailable, wrong-historical-child and mismatched-meta cases are deliberately constructed controls.',source:checked.origin,results},null,2)+'\n'
if(process.argv[2])await writeFile(process.argv[2],text,{flag:'wx'})
console.log(text)

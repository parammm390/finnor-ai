// Exercise pinned FINNOR library code, not a look-alike reimplementation.
import {readFileSync,writeFileSync} from 'node:fs';
import {pathToFileURL} from 'node:url';
import {join} from 'node:path';
const [repo,here,out]=process.argv.slice(2);
if(!repo || !here || !out) throw new Error('Supply the exact FINNOR checkout, frozen campaign and fresh output directory');
const src=(p:string)=>import(pathToFileURL(join(repo,'finnor-os',p)).href);
const {OfficePackage}=await src('packages/ooxml/src/index.ts');
const {parseWorkbook,patchWorkbook}=await src('packages/spreadsheet-ir/src/index.ts');
const {solvePeriodicIrr,solveXirr}=await src('packages/underwriting/src/returns.ts');
const {CanonicalPreimageV1}=await src('packages/governed-execution/src/protocol.ts');
const {createPrivateKey,createPublicKey}=await import('node:crypto');
const privateKey=createPrivateKey(readFileSync(join(out,'fixture-key.pem'))), publicKey=createPublicKey(privateKey);
const c=JSON.parse(readFileSync(join(here,'cases.json'),'utf8'));
const office:any[]=[],returns:any[]=[],proof:any[]=[];
for(const [file,sheet,addr,value] of c.office){
 const start=performance.now(),cpu=process.cpuUsage();
 try{const bytes=readFileSync(join(repo,'finnor-os/tests/artifact-corpus',file)),pkg=new OfficePackage(bytes);
 const ir=parseWorkbook(pkg),prev=ir.nodes.find((x:any)=>x.kind==='cell'&&x.data.sheet===sheet&&x.data.address===addr);
 if (!prev)throw Error('predeclared cell not found');
 const changed=patchWorkbook(pkg,[{type:'set_value',sheetId:prev.data.sheetId,address:addr,value,expectedHash:prev.hash}]);
 writeFileSync(join(out,'finnor-'+file),changed);const next=parseWorkbook(new OfficePackage(changed));
 const found=next.nodes.find((x:any)=>x.id===prev.id); let staleDenied=false;
 try{patchWorkbook(new OfficePackage(changed),[{type:'set_value',sheetId:prev.data.sheetId,address:addr,value,expectedHash:prev.hash}]);}catch(e:any){staleDenied=e.code==='STALE_ANCHOR';}
 office.push({file,value:found.data.value,staleDenied,elapsedMs:performance.now()-start,cpu:process.cpuUsage(cpu)});}
 catch(e:any){office.push({file,error:e.code||e.message,elapsedMs:performance.now()-start});}
}
for(const [id,dates,amounts] of c.returns){const f=dates.map((date:string,i:number)=>({date,amount:String(amounts[i]),type:i===0?'initial_investment':'exit_distribution'}));
 const row:any={id}; for(const [k,fn] of Object.entries({irr:solvePeriodicIrr,xirr:solveXirr})){const s=performance.now();try{row[k]={rate:fn(f)}}catch(e:any){row[k]={error:e.code||e.message}}row[k].elapsedMs=performance.now()-s;}returns.push(row);}
const inputs=JSON.parse(readFileSync(join(out,'cases-traces.json'),'utf8'));
for(const t of inputs){const s=performance.now();const p=CanonicalPreimageV1.encode(t.intent);const signature=p.sign(privateKey);
 const bad=structuredClone(t.intent);bad.grossMinor=String(BigInt(bad.grossMinor)+1n);
 proof.push({id:t.id,canonical:p.copyBytes().toString('base64'),sha256:p.digest(),signature:signature.toString('base64'),selfVerified:p.verify(publicKey,signature),changedRejected:!CanonicalPreimageV1.encode(bad).verify(publicKey,signature),elapsedMs:performance.now()-s});}
writeFileSync(join(out,'candidate.json'),JSON.stringify({node:process.version,office,returns,proof},null,2));

// Usage: node --import tsx benchmark-held-portfolio.mjs /absolute/baseline/checkout
// Measures only the canonical in-process S5 decision; no signup, RPC or DB calls.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { availableParallelism, loadavg, totalmem } from 'node:os';
import { resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { performance } from 'node:perf_hooks';
const relative='finnor-os/packages/epistemic-runtime/src/allocation-resource-check.ts';
if(process.argv[2]==='--child'){
  // A fresh process loads exactly one checkout, parses the original serialized
  // request and hashes its own whole output. The external clock includes startup.
  const [, , ,cut,wirePath,expected,countText]=process.argv, count=Number(countText);
  assert(Number.isSafeInteger(count)&&count>0&&count<=1000);
  const { verifyCanonicalResourceSchedules:verify }=await import(pathToFileURL(resolve(cut,relative)).href);
  const { allocationDerivedQuantity:q }=await import(pathToFileURL(resolve(cut,relative.replace('resource-check','contracts'))).href);
  const bytes=readFileSync(wirePath,'utf8');let actual;
  for(let i=0;i<count;i++){
    const wire=JSON.parse(bytes);for(const path of wire.paths)path.increment=new Map(Object.entries(path.increment).map(([id,values])=>[id,values.map(q)]));
    actual=createHash('sha256').update(JSON.stringify(verify(wire))).digest('hex');assert.equal(actual,expected);
  }
  console.log(JSON.stringify({actual,count,peakKiB:process.resourceUsage().maxRSS,cpu:process.cpuUsage()}));
}else{
const { verifyCanonicalResourceSchedules:after }=await import('../../packages/epistemic-runtime/src/allocation-resource-check.ts');
const { digest, hydrate, portfolioWire }=await import('./held-portfolio-fixture.mjs');
const { controls }=await import('./test-held-portfolio.mjs');
const baseRoot=resolve(process.argv[2]);const baseCut=process.env.FINNOR_S5_CONTROL==='315'?'6a72308aafe7aba7a08cdc62be5830dfaf23c48e':'c9ffcaf1e57860c827e12165e20866ca8be16f80';
const sourceAtCut=spawnSync('git',['-C',baseRoot,'show',`${baseCut}:${relative}`],{encoding:'utf8'});
assert.equal(sourceAtCut.status,0,sourceAtCut.stderr);assert.equal(readFileSync(resolve(baseRoot,relative),'utf8'),sourceAtCut.stdout);
const before=(await import(pathToFileURL(resolve(baseRoot,relative)).href)).verifyCanonicalResourceSchedules;
const sides={before,after};
const cases={ordinaryOpen:{periods:1,held:0,ordinary:true},ordinaryHeld:{periods:1,held:1,ordinary:true},loaded:{periods:24,held:192}};
const modeNames=['inMemory','wireToResult'];
const compiled=Object.fromEntries(Object.entries(cases).map(([name,parameters])=>{
  const wire=portfolioWire(parameters),json=JSON.stringify(wire),ready=hydrate(wire),expected=before(ready);
  assert.deepEqual(after(ready),expected);assert.equal(expected.feasible,name!=='ordinaryHeld');
  return [name,{parameters,json,ready,expected:JSON.stringify(expected),digest:digest(expected),bytes:Buffer.byteLength(json)}];
}));
function trial(side,which,mode,n){
  const {ready,json,expected}=compiled[which],verify=sides[side];let mismatches=0,feasible=0,denied=0;
  const begin=performance.now(),cpu=process.cpuUsage();
  for(let i=0;i<n;i++){
    const input=mode==='wireToResult'?hydrate(JSON.parse(json)):ready,result=verify(input);
    if(result.feasible)feasible++;else denied++;
    // Each returned witness and amount is consumed in BOTH modes. The first
    // avoids fresh input parsing only; neither mode times an unobserved return.
    if(JSON.stringify(result)!==expected)mismatches++;
  }
  const d=process.cpuUsage(cpu),wallMs=performance.now()-begin;
  assert.equal(mismatches,0);assert.equal(n,feasible+denied);
  return {side,which,mode,n,wallMs,cpuMs:(d.user+d.system)/1000,userMs:d.user/1000,systemMs:d.system/1000,feasible,denied,mismatches};
}
if(process.argv[3]==='--freeze'){
  for(const [name,c] of Object.entries(compiled))writeFileSync(resolve(process.argv[4],name+'.json'),c.json,{flag:'wx'});
  console.log(JSON.stringify(Object.fromEntries(Object.entries(compiled).map(([name,c])=>[name,c.digest]))));
}else{
  const behavioral=[controls(before),controls(after)];assert.deepEqual(behavioral[0],behavioral[1]);
  for(const side of ['before','after'])for(const name of Object.keys(cases))for(const mode of modeNames)trial(side,name,mode,name==='loaded'?2:128);
  const trials=[];
  for(let round=0;round<9;round++)for(const name of Object.keys(cases))for(const mode of modeNames){
    for(const side of (round%2?['after','before']:['before','after']))trials.push({round,...trial(side,name,mode,name==='loaded'?3:512)});
  }
  const stats={};for(const name of Object.keys(cases))for(const mode of modeNames){const label=`${name}/${mode}`,summary={};
    for(const k of ['cpuMs','wallMs'])for(const side of ['before','after']){const v=trials.filter(t=>t.which===name&&t.mode===mode&&t.side===side).map(t=>t[k]/t.n).sort((a,b)=>a-b);
      (summary[k]??={})[side]={min:v[0],median:v[4],max:v[8]};}
    for(const k of ['cpuMs','wallMs'])summary[k].multiple=summary[k].before.median/summary[k].after.median;
    stats[label]=summary;}
  // Paired individual wire latencies. Denials stay in the same timed loop.
  // Keep the original batch comparison separate from these order statistics.
  const tails={};
  if(process.env.FINNOR_S5_CONTROL==='315')for(const name of Object.keys(cases)){
    const sides={before:[],after:[]};
    for(let i=0;i<101;i++)for(const side of (i%2?['after','before']:['before','after']))
      sides[side].push(trial(side,name,'wireToResult',1));
    tails[name]=Object.fromEntries(Object.entries(sides).map(([side,samples])=>{
      const times=samples.map(s=>s.wallMs).sort((a,b)=>a-b);
      return [side,{n:times.length,p95:times[95],p99:times[99],maximum:times[100],
        denied:samples.reduce((sum,s)=>sum+s.denied,0),cpuMs:samples.reduce((sum,s)=>sum+s.cpuMs,0)}];
    }));
  }
  const current=fileURLToPath(new URL('../../packages/epistemic-runtime/src/allocation-resource-check.ts',import.meta.url));
  console.log(JSON.stringify({schema:'finnor.s5.held-resource-paired-check.v1',baseCut,baselineFile:digest(sourceAtCut.stdout),candidateFile:digest(readFileSync(current,'utf8')),
    versions:{node:process.version,v8:process.versions.v8},machine:{cpusVisible:availableParallelism(),loadavg:loadavg(),totalmem:totalmem(),processPeakRSSBytes:process.resourceUsage().maxRSS*1024},
    limits:'local in-process S5 resource checker under shared host load; no signed/hosted/authority/field result',cases:Object.fromEntries(Object.entries(compiled).map(([k,v])=>[k,{parameters:v.parameters,inputDigest:digest(v.json),inputBytes:v.bytes,resultDigest:v.digest}])),behavioral,stats,trials,tails},null,2));
}
}

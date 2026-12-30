/** Data-only regression run. Does not use credentials or start a database. */
import assert from "node:assert/strict";
import {createHash} from "node:crypto";
import {readFileSync} from "node:fs";
import {join} from "node:path";
import {fileURLToPath} from "node:url";
import {findVentures} from "../../packages/orchestration/src/venture-discovery";
import {VentureBook} from "../../packages/shared-types/src/venture-discovery";
import {bundles} from "../../packages/shared-types/src/venture-bundles";
import {qualify} from "./qualify";

const studies=fileURLToPath(new URL("./studies/",import.meta.url));
const root=process.argv[2]??join(studies,"replay");
const get=(file:string)=>JSON.parse(readFileSync(join(root,file+".json"),"utf8"));
const study=(file:string)=>JSON.parse(readFileSync(join(studies,file+".json"),"utf8"));
const hash=(file:string)=>createHash("sha256").update(readFileSync(file)).digest("hex");
const lock=study("lock");
for(const [name,h] of Object.entries(get("checksums")))assert.equal(hash(join(root,name)),h,name);
assert.equal(hash(join(root,"frozen.json")),lock.discovery);
for(const [name,h] of [["ideas.json",lock.ideas],["disposition.json",lock.decisions],["design.md",lock.plan]])assert.equal(hash(join(studies,name)),h);
for(const [name,trial] of [["bundles","bundle-lock"],["markets","market-lock"]])
  assert.equal(hash(join(root,trial+".json")),readFileSync(join(studies,name+".sha256"),"utf8").trim());

const first=get("frozen"),second=get("new");
const ids=new Set([...Object.keys(study("disposition")),...study("ideas").map((i:{id:string})=>i.id)]);
assert.deepEqual(new Set(first.candidates.map((c:{id:string})=>c.id)),ids);
const existing=new Set(get("edgar/manifest").map((m:{cik:number})=>m.cik).filter(Boolean));
for(const entry of get("second/manifest"))if(entry.cik)assert.ok(!existing.has(entry.cik));
for(const [f,folder] of [[first,"edgar"],[second,"second"]]){
  const index=get(folder+"/manifest");
  assert.equal(f.candidates.length,24);
  for(const c of f.candidates){
    const evidence=c.evidence.slice(0,3);
    const book=VentureBook.parse({cutoff:f.cutoff,evidence});
    assert.equal(new Set(book.evidence.map(r=>r.issuer)).size,3);
    for(const s of c.evidence){
      assert.ok(index.some((r:{url:string; date:string; cik:number})=>r.url===s.url&&r.date===s.date&&String(r.cik)===s.issuer));
      assert.equal(s.id,createHash("sha256").update([s.url,s.role,s.text].join("\n")).digest("hex").slice(0,14));
    }
  }
}
const checked=qualify(first,study("affiliations"));
const review=qualify(second,study("affiliations"));
assert.equal(checked.filter(r=>r.reasons.length).length,5);
assert.equal(review.filter(r=>r.reasons.length).length,3);
let visible=0;
for(const {id,also,category,specific,...draft} of study("ideas")){
  const record=checked.find(r=>r.id===id)!;
  const packet=VentureBook.parse({cutoff:first.cutoff,evidence:record.sources,
    drafts:[{sources:record.sources.map(s=>s.id),draft}]});
  const evaluation=findVentures(packet);
  assert.equal(evaluation.leads.length,record.reasons.length?0:1);
  assert.equal(evaluation.verifiedProfit,null);
  visible+=evaluation.leads.length;
}
assert.equal(visible,7);
const example=VentureBook.parse(study("observations"));
const signed=get("signed");
assert.deepEqual(signed.first,findVentures(example));
assert.deepEqual(signed.afterWithdrawal,findVentures({...example,evidence:example.evidence.filter(s=>s.ticker!=="WM")}));
assert.deepEqual(signed.ownerFrozen,["other"]);
assert.equal(signed.measures.netProfit,null);
const {early,later}=get("purchases");
assert.equal(early.length+later.length,3211);
assert.deepEqual(bundles(early),get("bundle-lock"));
const combinations=bundles(early,later);
assert.equal(combinations.length,12);
assert.deepEqual(combinations.flatMap(r=>r.combined.map(s=>s.id)).sort(),["036300-2025","056917-2025","065051-2025"]);
for(const o of combinations){
  const check=get("context-check")[o.topic];
  assert.equal(check.supported,check.witnesses.length===2);
  for(const link of check.witnesses){
    assert.ok(o.one.some(r=>r.id===link.first)&&o.two.some(r=>r.id===link.second));
    assert.ok(link.score>=link.threshold);
  }
}
const audit=get("audit");
assert.deepEqual([audit.filings.total,audit.filings.matched,audit.filings.exact,audit.filings.comparison],[48,41,27,2]);
for(const r of Object.values(audit.purchases.rows) as {strict:number}[])assert.equal(r.strict,0);
const markets=get("markets");
assert.deepEqual([markets.topHits,markets.controlHits,markets.passed,get("ground").specific],[7,0,true,0]);
assert.deepEqual(get("capital").results.map((r:{flagged:number;persisted:number;screenPassed:boolean})=>[r.flagged,r.persisted,r.screenPassed]),[[6,2,false],[6,3,false]]);
const hotel=get("hotel").curves.Overall[20];
assert.deepEqual([hotel.eligible,hotel.checked,hotel.model,hotel.shortest],[22522,4331,196,211]);
for(const suffix of ["","-mgp"]){
  const f=get("redesign"+suffix),old=get("standby"+suffix);
  assert.equal(old.districts,59);
  assert.equal(f.passed,suffix==="-mgp");
  for(const k of ["independent","peak","flat","mean"]){
    let total=0,budget=0;
    for(const r of f.rows){
      assert.equal(r.records.length,10);
      if(k!=="independent")budget+=r.reserved[k];
      for(const m of r.records){
        if(k!=="independent")assert.equal(m[k],Math.max(m.actual-r.reserved[k],0));
        total+=m[k];
      }
    }
    if(k!=="independent")assert.equal(budget,f.monthlyBudget);
    assert.equal(total,f[k]);
  }
}
console.log("Verified source references, both cohorts, signed replay, 8 drafts, 12 combinations, negative controls and all experimental totals.");

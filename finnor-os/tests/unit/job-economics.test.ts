import { expect, it } from "vitest";
import { analyzeJobs, exercise, readJobs, selectSetting } from "../../packages/orchestration/src/job-economics";

function receipts(lot: number, scale = 1) {
  return Array.from({ length: 48 }, (_, i) => {
    const u = 3 + i % 6, v = u + (i % 4 < 2 ? 1 : -1);
    return ["b", "a"].map(lane => ({
      process: "press", jobId: "run." + lot + "." + i, currency: "USD", accepted: true,
      inputs: { lane, u, v }, uncertainty: String(scale), setupCost: String(15 * scale), leadTimeMs: 2500,
      device: "machine." + lot, operator: "team." + lot,
      cost: String(scale * (180 + (lot * i) % 17 - (lane === "a" ? 0 : u < v ? 27 : -31))),
    }));
  }).flat();
}

it("synthesizes a measurement from repeated work without a specified control, axis or threshold", () => {
  for (const scale of [1,100]) {
    const history = readJobs(receipts(1, scale).reverse())!;
    const fit = analyzeJobs(history)!;
    expect(history.axis).toBe("lane");
    expect(fit.predicted).toBe(575 * scale * 10000);
    expect(fit.single).toBeLessThan(fit.predicted);
    const fresh = readJobs(receipts(2,scale))!;
    for (const j of fresh.jobs) expect(selectSetting(fit.rule, j.inputs)).toBe(j.inputs.u! < j.inputs.v! ? "b" : "a");
    expect(exercise(fit,fresh)).toMatchObject({ valid: true, stressed: fit.predicted });
    const defective = receipts(3,scale);
    defective[0]!.accepted = false;
    expect(exercise(fit,readJobs(defective)!)).toMatchObject({ valid: false });
  }
});
it("refuses isolated settings, incomplete support and confounded changes", () => {
  expect(readJobs(receipts(0).slice(1))).toBeNull();
  const ambiguous = receipts(0);
  for (const row of ambiguous) if (row.inputs.lane === "a") row.inputs.u++;
  expect(readJobs(ambiguous)).toBeNull();
  const invariant = receipts(0);
  for (const row of invariant) row.cost = "22";
  expect(analyzeJobs(readJobs(invariant)!)).toBeNull();
});

import { createHash } from "node:crypto";
import { investigateJobs, type JobSource, type Inquiry } from "../../packages/orchestration/src/job-investigation";

function source(i:number,rows: ReturnType<typeof receipts>,time=i*1000):JobSource {
  const content=JSON.stringify(rows);
  return {id:"source"+i,version:"book"+i,process:rows[0]!.process,original:true,content,
    digest:createHash("sha256").update(content).digest("hex"),committed:time,known:time,asOf:time,expires:240000};
}
function open():Inquiry {
  return {now:1200,until:200000,scope:"company-a",currency:"USD",cash:4000000,fallback:1800000,
    sources:[source(1,receipts(1))],history:[]};
}
function commit(c:Inquiry) {
  const draft=investigateJobs(c)!;
  expect(draft).not.toBeNull();
  c.history.push({at:c.now+1,key:draft.key});
  c.now+=1000;
  return draft;
}
it("discards the late distraction, charges setup and does not convert a borrowed confirmation into savings",()=>{
  const q=open();
  const rush=receipts(1);
  rush.forEach(r=>{r.process="urgent"; r.leadTimeMs=199000; r.cost=String(Number(r.cost)*100)});
  q.sources.push(source(99,rush,1100));
  expect(commit(q)).toMatchObject({process:"press",projected:null});
  q.sources.push(source(2,receipts(2)));
  expect(commit(q).projected).toBeNull();
  const finish=(last:JobSource)=>investigateJobs({...q,sources:[...q.sources,last]});
  expect(finish(source(3,receipts(3)))?.projected).toBe("560");
  const copied=receipts(2);
  copied.forEach((row,i)=>{row.device="another";row.operator="else";row.cost=String(Number(row.cost)+5);row.jobId="v"+Math.floor(i/2)});
  expect(finish(source(3,copied))?.projected).toBeNull();
  expect(finish(source(3,receipts(3),1201))).toBeNull();
  expect(finish({...source(3,receipts(3)),original:false})?.projected).toBeNull();
  expect(investigateJobs({...q,cash:0})).toBeNull();
  expect(investigateJobs({...q,scope:"different"})).toBeNull();
  expect(investigateJobs({...q,now:197500})).toBeNull();
});
function reversed(i:number) {
  return receipts(i).map(r=>({...r,inputs:{...r.inputs,lane:r.inputs.lane==="b"?"a":"b"}}));
}
it.each([
  [false,false,"instrument disagreement"],
  [true,true,"a process change"],
  [true,false,"a transient exception"],
  [false,true,"unresolved disagreement"],
] as const)("changes the experiment after an identical discrepancy (%s, %s)",(repeatFlip,unseenFlip,expected)=>{
  const c=open();
  commit(c);
  c.sources.push(source(2,reversed(2)));
  const next=commit(c);
  expect(next.content).toContain("remeasure the same jobs");
  expect(next.projected).toBeNull();
  const onNewMeter=(batch: ReturnType<typeof receipts>)=>batch.map(r=>({...r,operator:"clerk3",device:"meter3"}));
  const repeat=onNewMeter(repeatFlip?reversed(2):receipts(2));
  c.sources.push(source(3,repeat));
  const pending=commit(c);
  expect(pending.projected).toBeNull();
  c.sources.push(source(4,onNewMeter(unseenFlip?reversed(4):receipts(4))));
  const result=investigateJobs(c)!;
  expect(result.summary).toContain(expected);
  expect(result.projected).toBeNull();
  const broken=onNewMeter(repeat);
  broken[0]!.jobId="substitute";
  c.sources[2]=source(3,broken);
  expect(investigateJobs(c)).toBeNull();
});
it("finds a second exception that the first policy misses and prices it only on two additional books",()=>{
  const c=open();
  c.sources=[];
  const wave=(n:number)=>{
    const work=Array.from({length:144},(_,i)=>{
      const group=i%6, x=(i%2), blade=(i%12===0?1:0);
      const cost=300+(i*n%19);
      return ["a","b"].map(lane=>({
        ...receipts(n)[0]!, jobId:n+"."+i, inputs:{lane,u:x,v:blade,batch:group},
        cost:String(cost-(lane==="a"?0:x ? -40 : n>=3 && blade===1 ? -19 : 31)),
      }));
    }).flat();
    c.sources.push(source(n,work,n*1000));
    return commit(c);
  };
  const start=wave(1);
  expect(start.rule.then).toBeUndefined();
  expect(wave(2).projected).toBeNull();
  const first=wave(3);
  expect(first.content).toContain("exception");
  expect(first.rule.then).toBeUndefined();
  expect(first.projected).not.toBeNull();
  expect(wave(4).rule.then).toBeUndefined();
  const second=wave(5);
  expect(second.rule.then).toBeDefined();
  expect(Number(second.projected)).toBeGreaterThan(Number(first.projected));
});

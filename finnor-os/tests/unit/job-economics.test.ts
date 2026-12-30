import { expect, it } from "vitest";
import { analyzeJobs, exercise, jobRows, readJobs, selectSetting } from "../../packages/orchestration/src/job-economics";

function receipts(lot: number, scale = 1, identify=false) {
  return Array.from({ length: 48 }, (_, i) => {
    const u = 3 + i % 6, v = u + (i % 4 < 2 ? 1 : -1);
    return ["b", "a"].map(lane => ({
      process: "press", jobId: "run." + lot + "." + i, currency: "USD", accepted: true,
      inputs: { lane, u, v }, ...(identify ? {inUse:lane==="a"} : {}), uncertainty: String(scale), setupCost: String(15 * scale), leadTimeMs: 2500,
      device: "machine." + lot, operator: "team." + lot,
      cost: String(scale * (180 + (97 + 2 * lot) * i - (lane === "a" ? 0 : u < v ? 27 : -31))),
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

it("learns a separating direction from within-job costs across names, scales and reversed effects",()=>{
  for(const [x,y,scale] of [["load","time",1],["zeta","alpha",29]] as const) {
    for(const [a,b,cut] of [[5,2,46],[7,-3,24]] as const) {
      function batch(lot:number,reverse=false,width=11,height=14) {
        return Array.from({length:width*height},(_,i)=>{
          const u=1+i%width,v=1+Math.floor(i/width);
          const choose=(a*u+b*v<=cut)!==reverse;
          return ["r","s"].map(setting=>({jobId:"task"+lot+"."+i,process:"unknown",currency:"USD",accepted:true,
            inputs:{setting,[x]:u*scale,[y]:v},inUse:setting==="r",device:"meter"+lot,operator:"crew"+lot,
            cost:String(400+17*i+lot*i%31+(setting==="r"?0:choose?-24-lot:24+lot)),
            uncertainty:"1",setupCost:"6",leadTimeMs:1000}));
        }).flat();
      }
      const history=readJobs(batch(1).reverse())!;
      const plan=analyzeJobs(history)!;
      const fresh=readJobs(batch(2))!;
      const errors=fresh.jobs.filter(job=>selectSetting(plan.rule,job.inputs)!==
        (job.paid.r!.cost<job.paid.s!.cost?"r":"s"));
      expect(errors).toHaveLength(0);
      expect(plan.rival).toBeDefined();
      expect(exercise(plan,fresh).valid).toBe(true);
      expect(exercise(plan,readJobs(batch(3,true))!).valid).toBe(false);
      // In the narrow design a rescaled simple threshold already agrees
      // on all but seven or eight jobs. Do not relax the signs rule.
      const narrow=analyzeJobs(readJobs(batch(1,false,13,11))!);
      if (scale===29) expect(narrow?.rule.first.quantity.op).not.toBe("projection");
      else expect(narrow?.rule.first.quantity.op).toBe("projection");
    }
  }
});

import { createHash } from "node:crypto";
import { investigateJobs, type JobSource, type Inquiry } from "../../packages/orchestration/src/job-investigation";

function source(i:number,rows: {process:string}[],time=i*1000):JobSource {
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
  q.sources.push(source(2,receipts(2,1,true)));
  expect(commit(q).projected).toBeNull();
  const finish=(last:JobSource)=>investigateJobs({...q,sources:[...q.sources,last]});
  expect(finish(source(3,receipts(3,1,true)))?.projected).toBe("510");
  const copied=receipts(2);
  copied.forEach((row,i)=>{row.device="another";row.operator="else";row.cost=String(Number(row.cost)+5);row.jobId="v"+Math.floor(i/2)});
  expect(finish(source(3,copied))?.projected).toBeNull();
  expect(finish(source(3,receipts(3),1201))).toBeNull();
  expect(finish({...source(3,receipts(3)),original:false})).toBeNull();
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
      const cost=300+i*(151+2*n);
      return ["a","b"].map(lane=>({
        ...receipts(n)[0]!, inUse:lane==="a", jobId:n+"."+i, inputs:{lane,u:x,v:blade,batch:group},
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

function flatCost(lot:number,current?:string) {
  return receipts(lot).map(r=>({...r,
    ...(current===undefined ? {} : {inUse:r.inputs.lane===current}),
    cost:String(72+(97+2*lot)*Number(r.jobId.split(".").at(-1))+(r.inputs.lane==="a" ? 11 : 0)),
  }));
}
it("finds a uniform switch but never invents the paid alternative",()=>{
  const c=open();
  c.sources=[source(1,flatCost(1).reverse())];
  const opening=commit(c);
  expect(opening.projected).toBeNull();
  expect(opening.content).toContain("Verify which setting is in use");
  for (const [a,z,want] of [["a","a","372"],[undefined,undefined,null],["a","b",null],["b","b",null]] as const) {
    const q=structuredClone(c);
    q.sources.push(source(2,flatCost(2,a)));
    expect(commit(q).projected).toBeNull();
    q.sources.push(source(3,flatCost(3,z)));
    expect(investigateJobs(q)?.projected).toBe(want);
  }
  const already=flatCost(1,"b");
  expect(analyzeJobs(readJobs(already)!)).toBeNull();
  already[0]!.inUse=!already[0]!.inUse;
  expect(readJobs(already)).toBeNull();
});
it("uses routine single executions to request a crossover and refuses another observational sample",()=>{
  const q=open(), routine=(i:number)=>flatCost(i).map(r=>({...r,jobId:r.jobId+r.inputs.lane}));
  q.sources=[source(1,routine(1))];
  const deployed=source(1,routine(1).map(r=>({...r,inUse:true})));
  expect(investigateJobs({...q,sources:[deployed]})?.content).toContain("Current practice unknown");
  const matched=commit(q);
  expect(matched.content).toContain("Selection bias");
  expect(matched.projected).toBeNull();
  const follow=structuredClone(q);
  follow.sources.push(source(2,routine(2)));
  expect(commit(follow).projected).toBeNull();
  follow.sources.push(source(3,flatCost(3,"a")));
  expect(investigateJobs(follow)?.projected).toBeNull();
  q.sources.push(source(2,flatCost(2,"a")));
  expect(commit(q).projected).toBeNull();
  q.sources.push(source(3,flatCost(3,"a")));
  expect(investigateJobs(q)?.projected).toBe("372");
  q.sources[0]=source(1,routine(1).slice(1));
  expect(investigateJobs(q)).toBeNull();
});
it("identifies an unobserved combination that could distinguish tied explanations",()=>{
  const tied=flatCost(1).map((r,i)=>{
    const code=Math.floor(i/2)%2;
    return {...r,inputs:{lane:r.inputs.lane,u:code,v:code},
      cost:String((r.inputs.lane==="a")===(code===1)?25:80)};
  });
  const draft=analyzeJobs(readJobs(tied)!)!;
  expect(draft.probe).toMatch(/u=0, v=1|u=1, v=0/);
  expect(draft.probe).toContain("Tied rival");
  expect(draft.rule.first.quantity.a).toBe("u");
});
it("does not sell an interval when only its extremes were tested",()=>{
  const batch=(lot:number)=>flatCost(lot).map((r,i)=>{
    const first=i%4<2;
    return {...r,inputs:{lane:r.inputs.lane,u:first?2:8,v:10},
      cost:String(88+(i*lot)%7+((r.inputs.lane==="a")===first?0:21))};
  });
  const draft=analyzeJobs(readJobs(batch(1))!)!;
  expect(draft.support[0]!.gap).toContain("u at 3");
  expect(exercise(draft,readJobs(batch(2))!).valid).toBe(true);
  const gap=batch(2);
  for (const row of gap) if(row.inputs.u===2) row.inputs.u=3;
  expect(exercise(draft,readJobs(gap)!).valid).toBe(false);
});
it("retains numerical misses even when the lower result covers the alternative",()=>{
  const c=open();
  c.sources=[source(1,flatCost(1,"a"))];
  commit(c);
  const short=flatCost(2,"a").map(row=>({...row,cost:String(Number(row.cost)+(row.inUse?0:3))}));
  c.sources.push(source(2,short));
  expect(commit(c).content).toContain("Forecast missed by 141");
  c.sources.push(source(3,flatCost(3,"a")));
  expect(investigateJobs(c)?.projected).toBe("267");
  expect(investigateJobs({...c,now:2999})).toBeNull();
});

it("measures displacement against the actual choices even when the current schedule beats every constant",()=>{
  const work=(n:number,misses:number)=>receipts(n).map((r,i)=>{
    const favorable=r.inputs.u<r.inputs.v;
    const paid=favorable && (Math.floor(i/8)*2+Math.floor(i/2)%4)>=misses ? "b" : "a";
    return {...r,inUse:r.inputs.lane===paid};
  });
  const c=open();
  expect(commit(c).content).toContain("Current practice unknown");
  for (const [left,right,want] of [[12,12,"210"],[12,0,null],[0,0,null],[12,9,null]] as const) {
    const q=structuredClone(c);
    q.sources.push(source(2,work(2,left)));
    expect(commit(q).projected).toBeNull();
    q.sources.push(source(3,work(3,right)));
    expect(investigateJobs(q)?.projected).toBe(want);
  }
  c.sources.push(source(2,receipts(2)));
  commit(c);
  c.sources.push(source(3,receipts(3)));
  expect(investigateJobs(c)?.projected).toBeNull();
  expect(analyzeJobs(readJobs(work(1,0))!)).toBeNull();
  expect(analyzeJobs(readJobs(work(1,12))!)!.predicted).toBe(2750000);
});
it("matches exhaustive assignment on repeated nonmonotone work and refuses an unseen category",()=>{
  const ledger=(n:number)=>readJobs(Array.from({length:128},(_,i)=>
    ["left","right"].map((lane,k)=>({...receipts(n)[0]!,jobId:n+"-"+i,inUse:k===0,
      inputs:{lane,grade:"id"+(i%8)},cost:String(80+(i*n%7)+(k===i%2?0:18))}))).flat())!;
  const train=ledger(1);
  const fit=analyzeJobs(train)!;
  const price=(choose:(x:number)=>string)=>train.jobs.reduce((p,j)=>
    p+j.paid[choose(Number(String(j.inputs.grade).slice(2)))]!.cost,0);
  const optimal=Math.min(...Array.from({length:256},(_,mask)=>price(i=>(mask>>i)&1?"right":"left")));
  expect(fit.rule.first.table).toHaveLength(8);
  expect(price(i=>selectSetting(fit.rule,{grade:"id"+i}))).toBe(optimal);
  const fresh=ledger(2);
  expect(exercise(fit,fresh)).toMatchObject({valid:true,stressed:63*16*10000});
  fresh.jobs[0]!.inputs.grade="external";
  expect(exercise(fit,fresh).valid).toBe(false);
});
it("holds unresolved terms and limits the paid conversion below a whole-account charge",()=>{
  const q=open(), terms=JSON.stringify({process:"press",currency:"USD",axis:"lane",setting:"b",
    jobCount:48,atLeast:26,additionalCharge:"700"});
  const contract=(content:string)=>({...source(7,flatCost(1),1050),content,process:"",
    digest:createHash("sha256").update(content).digest("hex")});
  q.sources=[source(1,flatCost(1,"a")),contract("Conditional charge on the account")];
  expect(investigateJobs(q)).toBeNull();
  q.sources[1]=contract(terms);
  const opening=commit(q);
  expect(opening.rule.limit?.count).toBe(25);
  expect(opening.projected).toBeNull();
  expect(()=>selectSetting(opening.rule,{})).toThrow(RangeError);
  expect(selectSetting(opening.rule,{},24)).toBe("b");
  expect(selectSetting(opening.rule,{},25)).toBe("a");
  q.sources.push(source(2,flatCost(2,"a")));
  expect(commit(q).projected).toBeNull();
  q.sources.push(source(3,flatCost(3,"a")));
  // The original repeated margins can no longer displace the renewal.
  expect(investigateJobs(q)?.projected).toBeNull();
  const varied=(n:number)=>flatCost(n,"a").map(row=>({...row,
    cost:(Number(row.cost)+(row.inUse?(3-n)/10:0)).toFixed(2)}));
  q.history=[];
  q.now=1200;
  q.sources=[source(1,varied(1)),contract(terms)];
  expect(commit(q).projected).toBeNull();
  q.sources.push(source(2,varied(2)));
  expect(commit(q).projected).toBeNull();
  q.sources.push(source(3,varied(3)));
  const decision=investigateJobs(q)!;
  expect(decision.projected).toBe("201");
  expect(decision.content).toContain("700");
  const removed=structuredClone(q);
  removed.sources.splice(1,1);
  expect(investigateJobs(removed)).toBeNull();
  q.sources[1]=contract(terms.replace("700","400"));
  expect(investigateJobs(q)).toBeNull();
});

it("rejects ambiguous terms and nested measurements before decoding a job",()=>{
  const original=JSON.stringify(flatCost(1,"a"));
  expect(readJobs(jobRows(original))).not.toBeNull();
  for (const raw of [
    original.replace('"lane":',String.raw`"la\u006ee" : "z", "lane":`),
    original.replace('"cost":','"cost":"55","cost":'),
    original.replace('"leadTimeMs":2500','"leadTimeMs":2500.00000000000001'),
    String.raw`{"charge":"4","ch\u0061rge":"7"}`,
    String.raw`[{"a":[{"x":"}","x":1}]}]`,
  ]) expect(jobRows(raw)).toBeNull();
  const tricky=JSON.stringify([{a:'},"x":"',b:1},{a:'{',b:2}]);
  expect(jobRows(tricky)).toEqual(JSON.parse(tricky));
});
it("challenges a stable policy with later books and never raises its price after a favorable look",()=>{
  const q=open();
  const wave=(n:number,shift:number)=>{
    const rows=flatCost(n,"a").map(r=>({...r,cost:String(Number(r.cost)+(r.inUse?0:shift))}));
    q.sources.push(source(n,rows));
    return commit(q);
  };
  q.sources=[];
  wave(1,0); wave(2,0);
  expect(wave(3,0).projected).toBe("372");
  const saved=structuredClone(q);
  // Two price pairs can also be explained by a change of scale
  // plus a fixed fee. Omit both and then the next largest win.
  const fourth=wave(4,2);
  expect(fourth.content).toContain("46 distinguishable");
  expect(fourth.projected).toBe("300");
  expect(wave(5,-5).projected).toBe("300");
  Object.assign(q,saved);
  expect(wave(4,12).projected).toBeNull();
});
it("separates decisions invisible in every one- and two-input margin",()=>{
  const book=(n:number)=>Array.from({length:96},(_,id)=>{
    const u=id%2,v=id>>1&1,w=id>>2&1;
    const code={u:u?"m":"n",v:v?"r":"s",w:w?"h":"j",noise:id%3};
    return ["a","b"].map((lane,k)=>({...receipts(n)[0]!,jobId:n+"."+id,
      inputs:{...code,lane},inUse:k===0,cost:String(99+(id*n%17)+(k===(u^v^w)?0:25))}));
  }).flat();
  const history=readJobs(book(1))!;
  const fit=analyzeJobs(history)!;
  expect(fit.rule.first.joint).toEqual(["u","v","w"]);
  expect(fit.single).toBe(0);
  expect(fit.predicted).toBe(47*23*10000);
  const fresh=readJobs(book(2).reverse())!;
  expect(exercise(fit,fresh)).toMatchObject({valid:true,stressed:fit.predicted});
  const stale=readJobs(book(3))!;
  for (const j of stale.jobs) if(j.inputs.u==="m" && j.inputs.v==="r" && j.inputs.w==="j") {
    const {a,b}=j.paid;
    j.paid={a:b!,b:a!};
  }
  expect(exercise(fit,stale).valid).toBe(false);
  expect(()=>selectSetting(fit.rule,{u:"s",v:"r",w:"j"})).toThrow(RangeError);
  const q=open();
  q.sources=[];
  for (const i of [1,2,3]) {
    q.sources.push(source(i,book(i)));
    expect(commit(q).projected).toBe(i===3?"491":null);
  }
});

it("rejects impossible splits without discarding feasible fixed switches on small books",()=>{
  for (let n=16;n<=20;n++) {
    const q=open();
    q.fallback=0;
    q.sources=[source(1,receipts(1,1,true).slice(0,n*2))];
    // The multivariate comparison also has a closer one-input rival.
    // Even at twenty jobs its changed subset is too small.
    expect(investigateJobs(q)).toBeNull();
    const one=receipts(1,1,true).slice(0,n*2).map(r=>({...r,
      inputs:{lane:r.inputs.lane,side:r.inputs.u<r.inputs.v?"left":"right"}}));
    q.sources=[source(1,one)];
    expect(investigateJobs(q)!==null).toBe(n===20);
    q.sources=[source(1,flatCost(1,"a").slice(0,n*2))];
    expect(investigateJobs(q)?.content).toContain("10 changes per contrast");
  }
});

it("requires distinguishable work even under invoice rebasing, repeated rows and changed job numbers",()=>{
  const q=open();
  q.sources=[source(1,flatCost(1,"a"))];
  commit(q);
  const relabel=(count:number)=>flatCost(1,"a").map((r,i)=>({...r,
    jobId:"reissued"+Math.floor(i/2),device:"line4",operator:"unit4",
    cost:(Number(r.cost)+23+(i<2*count?0.0001:0)).toFixed(4),
  })).reverse();
  for (const n of [0,1,9]) {
    const held=investigateJobs({...q,sources:[...q.sources,source(2,relabel(n))]});
    expect(held?.projected).toBeNull();
    expect(held?.summary).toContain("repeated");
  }
  q.sources.push(source(2,flatCost(3,"a")));
  expect(commit(q).summary).toContain("First comparison cleared");
});

it("checks the design against a simpler rival even when both fixed comparisons have enough changes",()=>{
  const sample=(n:number)=>readJobs(Array.from({length:n},(_,id)=>{
    const row=id%4,section=id>>2&1;
    const best=section^(row===3?1:0);
    return ["a","b"].map((lane,k)=>({...receipts(2)[0]!,jobId:"cell."+id,
      inputs:{lane,section:section?"red":"blue",row:"g"+row},inUse:k===0,
      cost:String(90+id+(k===best?0:15))}));
  }).flat())!;
  expect(analyzeJobs(sample(32))).toBeNull();
  const design=analyzeJobs(sample(48))!;
  expect(design.rule.first.joint).toHaveLength(2);
  expect(design.rival).toBeDefined();
  expect(exercise(design,sample(48)).checks?.at(-1)?.changed).toBe(12);
});

it("registers a safe fixed alternative when an exception cannot be distinguished",()=>{
  const book=(lot:number,rare:number,price=64,installed="current")=>Array.from({length:60},(_,i)=>
    ["current","ordinary","special"].map(lane=>({
      ...receipts(lot)[0]!,jobId:"entry."+lot+"."+i,inputs:{lane,size:i<rare?"small":"large"},
      inUse:lane===installed,cost:String(40+(97+2*lot)*i+(lane==="ordinary"?50:
        lane==="special"?(i<rare?43:88):i===0?price:64)),
    }))).flat();
  for(const rare of [4,6,9]) {
    const q=open();
    q.sources=[source(1,book(1,rare).reverse())];
    const choice=commit(q);
    expect(choice.rule.first.low).toBe("ordinary");
    expect(choice.rule.first.high).toBe("ordinary");
    expect(choice.content).toContain("every changed job");
    expect(choice.projected).toBeNull();
    q.sources.push(source(2,book(2,rare)));
    expect(commit(q).summary).toContain("First comparison cleared");
    const last=(price:number)=>investigateJobs({...q,sources:[...q.sources,source(3,book(3,rare,price))]});
    expect(last(64)?.projected).toBe("645");
    // A single unprofitable job, including a zero after errors,
    // vetoes this switch even if the aggregate remains attractive.
    for(const price of [50,52]) {
      expect(last(price)?.projected).toBeNull();
      expect(analyzeJobs(readJobs(book(1,rare,price))!)).toBeNull();
    }
    expect(analyzeJobs(readJobs(book(1,rare,64,"ordinary"))!)).toBeNull();
    expect(analyzeJobs(readJobs(book(1,rare).map(({inUse,...row})=>row))!)).toBeNull();
  }
  const larger=analyzeJobs(readJobs(book(1,10))!)!;
  expect(larger.rule.first.low).not.toBe(larger.rule.first.high);
});

it("checks the changed part of each contrast even when a third charge varies",()=>{
  const book=(lot:number,copied=0,weak=false,losses=0)=>readJobs(Array.from({length:64},(_,i)=>{
    const donor=i<copied ? 1+i%2 : lot;
    const base=700+(101+donor*2)*i+(donor!==lot ? 31 : 0);
    return ["a","b","c"].map(lane=>({
      ...receipts(lot)[0]!,jobId:"p."+lot+"."+i,inputs:{lane,order:i},inUse:lane==="a",
      cost:String(base+(lane==="a"?0:lane==="c"?100+lot*i:i>=32?31:
        i>=32-losses?1:weak && i>=copied?-3:-27)),
    }));
  }).flat())!;
  const opening=book(1),first=book(2);
  const rule=analyzeJobs(opening)!;
  const confirm=(copied:number,weak=false,losses=0)=>exercise(rule,book(3,copied,weak,losses),
    false,{seen:[opening,first],displaced:1800000});
  expect(confirm(0).valid).toBe(true);
  for (const n of [23,27,32]) {
    const tested=confirm(n);
    expect(tested.checks![0]!.remaining).toBeLessThan(10);
    expect(tested.valid).toBe(false);
  }
  // Sufficient distinct jobs, but the possible repeats carry either
  // the entire material margin or the required favorable signs.
  for(const [weak,losses] of [[true,0],[false,4]] as const) {
    const held=book(3,16,weak,losses);
    expect(exercise(rule,held).valid).toBe(true);
    const tested=confirm(16,weak,losses);
    expect(tested.checks![0]!.remaining).toBeGreaterThanOrEqual(10);
    expect(tested.valid).toBe(false);
  }
});
it("withholds repetitive receipts even when an unfiltered mixed-use estimate would pay",()=>{
  const repeated=(n:number)=>readJobs(receipts(n).map((r,i)=>{
    const j=Math.floor(i/2), favorable=r.inputs.u<r.inputs.v;
    return {...r,cost:String(180+(n*j)%17-(r.inputs.lane==="a"?0:favorable?27:-31)),
      ...(n===1?{}:{inUse:r.inputs.lane===(favorable&&j>=24?"b":"a")})};
  }))!;
  const a=repeated(1),b=repeated(2),c=repeated(3),t=analyzeJobs(a)!;
  expect(exercise(t,c)).toMatchObject({valid:true,stressed:2750000});
  const result=exercise(t,c,false,{seen:[a,b],displaced:1800000});
  expect(result.valid).toBe(false);
  expect(result.checks![2]!.remaining).toBeLessThan(10);
});

it("retains a supported split when a smaller exception cannot be tested",()=>{
  const sheet=(wave:number,loss=false)=>Array.from({length:72},(_,i)=>
    ["old","east","west","fast"].map((lane,k)=>{
      const blue=i%2===0;
      const prices=[220,blue?180:290,blue?285:175,blue&&i<12?176:320];
      return {...receipts(wave)[0]!,jobId:"batch."+wave+"."+i,
        inputs:{lane,area:blue?"blue":"gold",shift:i<12?"early":"late"},
        inUse:k===0,cost:String(i*(149+2*wave)+(loss&&i===0&&k===1?240:prices[k]!))};
    })).flat();
  const q=open();
  q.sources=[source(1,sheet(1))];
  const plan=commit(q);
  expect(plan.rule.first.quantity.a).toBe("area");
  expect(plan.rule.first.high).not.toBe(plan.rule.first.low);
  expect(plan.content).toContain("every changed job");
  q.sources.push(source(2,sheet(2)));
  expect(commit(q).projected).toBeNull();
  const quote=(loss:boolean)=>investigateJobs({...q,sources:[...q.sources,source(3,sheet(3,loss))]});
  expect(Number(quote(false)?.projected)).toBeGreaterThan(180);
  expect(quote(true)?.projected).toBeNull();
});

it("removes independent group rebasing from a decision as well as from its sign count",()=>{
  const work=(n:number,reuse:number)=>readJobs(Array.from({length:60},(_,i)=>
    ["paid","new"].map(lane=>{
      const old=i<reuse;
      const base=90+(old?99:97+2*n)*i+(old?(i%3)*30*n:0);
      return {...receipts(n)[0]!,jobId:n+"."+i,inUse:lane==="paid",
        inputs:{lane,bucket:"u"+(i%3)},cost:String(base+(lane==="paid"?22:0))};
    })).flat())!;
  const a=work(1,0),t=analyzeJobs(a)!;
  const check=(n:number)=>exercise(t,work(2,n),false,{seen:[a],displaced:0});
  expect(check(0).valid).toBe(true);
  expect(check(60).valid).toBe(false);
  const partial=check(18);
  expect(partial.valid).toBe(true);
  expect(partial.stressed).toBe(41*20*10000);
});

it("makes extra inputs beat the best smaller table even when a single input helps",()=>{
  const rows=(lot:number,size:number,exception=17)=>Array.from({length:12*size},(_,i)=>{
    const row=i%3,side=i%6<3,finish=i%12<6;
    const margin=row===0 && side && finish ? exception : side===(row===1) ? 37 : -37;
    const price=200+(89+lot*2)*i;
    return ["a","b"].map(lane=>({...receipts(lot)[0]!,jobId:lot+"."+i,inUse:lane==="a",
      inputs:{lane,row:"group"+row,side:side?"left":"right",finish:finish?"wet":"dry"},
      cost:String(price-(lane==="b"?margin:0))}));
  }).flat();
  for (const size of [8,12]) {
    const fit=analyzeJobs(readJobs(rows(1,size))!)!;
    if(size===8) {
      expect(fit.protectPaidJobs).toBe(true);
      expect(fit.rule.first.joint).toEqual(["row","side"]);
    } else {
      expect(fit.rule.first.joint).toEqual(["finish","row","side"]);
      expect(fit.coarser?.first.joint).toEqual(["row","side"]);
      expect(fit.lowerMargin).toBe(11*15*10000);
      expect(fit.rival).toBeDefined();
      const held=exercise(fit,readJobs(rows(2,size))!);
      expect(held.checks?.at(-1)).toMatchObject({changed:12,wins:12});
    }
    const inquiry=open();
    inquiry.sources=[];
    for (const lot of [1,2]) {
      inquiry.sources.push(source(lot,rows(lot,size)));
      expect(commit(inquiry).projected).toBeNull();
    }
    const price=(margin:number)=>investigateJobs({...inquiry,sources:[...inquiry.sources,source(3,rows(3,size,margin))]});
    expect(Number(price(16)?.projected)).toBeGreaterThan(180);
    if (size===12) {
      expect(price(16)?.content).toContain("Margin over the smaller table");
      expect(price(-17)?.projected).toBeNull();
    }
    if (size===8) {
      expect(price(-17)?.rule.first.joint).toEqual(["row","side"]);
      const damaged=rows(3,size);
      damaged.find(r=>r.inputs.row==="group1" && r.inputs.side==="left" && r.inputs.lane==="b")!.cost="99999";
      expect(investigateJobs({...inquiry,sources:[...inquiry.sources,source(3,damaged)]})?.projected).toBeNull();
    }
  }
});

it("does not let the name of a setting decide a tied group on a smaller table",()=>{
  for (const reverse of [false,true]) {
    const rows=Array.from({length:64},(_,i)=>{
      const left=i%2===0,right=i%4<2,edge=i%8<4;
      const choose=(left!==right) || (edge && left && right);
      return ["first","last"].map((lane,k)=>({...receipts(1)[0]!,jobId:"job."+i,
        inputs:{lane,left:left?"up":"down",right:right?"inside":"outside",edge:edge?"wet":"dry"},
        inUse:Boolean(k)===reverse,cost:String(300+i+(Boolean(k)!==(choose!==reverse)?27:0))}));
    }).flat();
    const book=readJobs(rows)!;
    const fit=analyzeJobs(book)!;
    expect(fit.rule.first.joint).toEqual(["edge","left","right"]);
    expect(fit.coarser).toBeUndefined();
    expect(exercise(fit,book).valid).toBe(true);
    for(const job of book.jobs) expect(job.paid[selectSetting(fit.rule,job.inputs)]!.cost).toBe(
      Math.min(...Object.values(job.paid).map(r=>r.cost)));
  }
});

it("excludes scaled charges even with different factors per job or a common fixed fee",()=>{
  const origin=flatCost(1,"a");
  const before=readJobs(origin)!;
  const test=analyzeJobs(before)!;
  for(const mode of ["perJob","withFee","partial"]) {
    const later=flatCost(2,"a").map((r,i)=>{
      const id=Math.floor(i/2);
      if (mode==="partial" && id>=16) return r;
      const scale=mode==="withFee"?3:2+id%5;
      return {...r,cost:String(scale*Number(origin[i]!.cost)+(mode==="withFee"?19:0))};
    });
    const control={seen:[before],displaced:0};
    const check=exercise(test,readJobs(later.reverse())!,false,control);
    if (mode==="partial") {
      expect(check.checks![0]!.remaining).toBeLessThanOrEqual(32);
      expect(check.stressed!).toBeLessThanOrEqual(31*9*10000);
    } else {
      expect(check.valid).toBe(false);
      expect(check.checks![0]!.remaining).toBe(0);
      expect(check.stressed).toBe(0);
    }
  }
});

it("checks proportional reuse on signed amounts beyond floating point cross product precision",()=>{
  const source=flatCost(1,"a");
  const book=(n:number,fee:number)=>readJobs(flatCost(n,"a").map(({cost:_,...row},i)=>({
    ...row,refunded:"0",outlay:String(fee),
    billed:((245000000101-Number(source[i]!.cost)*10000)*n/10000).toFixed(4),
  })))!;
  const first=book(1,0),test=analyzeJobs(first)!;
  for(const fee of [0,31]) {
    const observed=exercise(test,book(3,fee),false,{seen:[first],displaced:0});
    expect(observed.valid).toBe(false);
    expect(observed.checks![0]!.remaining).toBe(0);
  }
});

it("does not count a newly rounded tariff on previously observed charges as new volume",()=>{
  const opening=flatCost(1,"a");
  const before=readJobs(opening)!;
  const test=analyzeJobs(before)!;
  const reserve={seen:[before],displaced:0};
  for(const places of [2,3,4]) {
    const later=flatCost(2,"a").map((row,i)=>({
      ...row,cost:(Number(opening[i]!.cost)*1.03729+2.0481).toFixed(places),
    }));
    const check=exercise(test,readJobs(later.reverse())!,false,reserve);
    expect(check.valid).toBe(false);
    expect(check.checks![0]!.remaining).toBe(0);
  }
  const fresh=flatCost(2,"a").map((row,i)=>({
    ...row,cost:(Number(row.cost)*1.03729+2.0481+(Math.floor(i/2)%7)*0.05).toFixed(2),
  }));
  expect(exercise(test,readJobs(fresh)!,false,reserve).valid).toBe(true);
});

it("requires support from distinct price relationships before counting allocations as independent work",()=>{
  const earlier=readJobs(flatCost(1,"a"))!;
  const test=analyzeJobs(earlier)!;
  for (const lots of [1,3,6,12,48]) {
    const rows=flatCost(2,"a").map((row,i)=>{
      const j=Math.floor(i/2), n=j%lots, units=1+Math.floor(j/lots);
      return {...row,cost:String(units*(1403+17*n+(row.inputs.lane==="a"?29:0)))};
    });
    const check=exercise(test,readJobs(rows.reverse())!,false,{seen:[earlier],displaced:0});
    expect(check.valid).toBe(lots>=12);
    if (lots<10) expect(check).toMatchObject({unsupported:true});
    if (lots===12) expect(check.stressed).toBeLessThanOrEqual((11*(10*29-8))*10000);
  }
});

it("does not infer independent measurements from a common service charge and rounding",()=>{
  const earlier=readJobs(flatCost(1,"a"))!;
  const test=analyzeJobs(earlier)!;
  for(const fee of [0,84300]) for(const rounded of [false,true]) for(const lots of [2,7,16]) {
    const entries=flatCost(2,"a").map((row,i)=>{
      const j=Math.floor(i/2), n=j%lots, weight=2+Math.floor(j/lots);
      const rate=321355+7009*n+(row.inputs.lane==="a"?51861+203*n:0);
      const price=weight*rate+fee;
      return {...row,cost:(price/10000).toFixed(rounded?2:4)};
    });
    for(const data of [entries,[...entries].reverse()]) {
      const check=exercise(test,readJobs(data)!,false,{seen:[earlier],displaced:0});
      expect(check.valid,JSON.stringify({fee,rounded,lots})).toBe(lots===16);
      if(lots<10) expect(check).toMatchObject({unsupported:true});
    }
  }
});

it("challenges changed price levels when multiple independent offsets each preserve a set of contrasts",()=>{
  const entries=flatCost(1,"a").map((r,i)=>({...r,
    cost:String(200+79*Math.floor(i/2)+(r.inUse?15+Math.floor(i/2)*2:0))}));
  const book=readJobs(entries)!;
  const test=analyzeJobs(book)!;
  for (const moved of [false,true]) {
    const later=flatCost(2,"a").map((r,i)=>{
      const j=Math.floor(i/2);
      return {...r,cost:(Number(entries[i]!.cost)+((j%5)+1)*11.74+(moved&&r.inUse?0.23*j+1:0)).toFixed(2)};
    });
    const check=exercise(test,readJobs(later.reverse())!,false,{seen:[book],displaced:0});
    expect(check.valid).toBe(moved);
    if(!moved) expect(check).toMatchObject({unsupported:true});
  }
});

it("does not price a second book delivered before a separate replication decision", () => {
  const c = open();
  commit(c);
  c.sources.push(source(2, receipts(2, 1, true)));
  c.now = 3300;
  // A backfill arrives before the first comparison has even been evaluated.
  c.sources.push(source(3, receipts(3, 1, true)));
  expect(investigateJobs(c)?.projected).toBeNull();
  c.history.push({ at: 3200, key: c.history[0]!.key });
  expect(investigateJobs(c)?.projected).toBeNull();
});

it("distinguishes a recorded prediction from a live request and enforces both response cutoffs",()=>{
  const c=open();
  commit(c);
  c.sources.push(source(2,receipts(2,1,true)));
  commit(c);
  c.sources.push(source(3,receipts(3,1,true)));
  expect(investigateJobs(c)?.projected).toBe("510");
  for (const [i,arrival] of [2000,3000].entries()) {
    const h=c.history[i]!;
    for (const requestUntil of [0,arrival,NaN]) {
      c.history[i]={...h,requestUntil};
      expect(investigateJobs(c)?.projected).toBeNull();
    }
    c.history[i]={...h,requestUntil:arrival+1};
    expect(investigateJobs(c)?.projected).toBe("510");
  }
});

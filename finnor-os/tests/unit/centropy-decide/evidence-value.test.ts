import { describe, expect, it } from "vitest";
import { decimal, fixed } from "../../../packages/orchestration/src/mandate-intake";
import { compareExperiments, type Study } from "../../../packages/orchestration/src/centropy-decide/experiments";
import { designMeasurement, minimumReliabilityBps, planComparison } from "../../../packages/orchestration/src/centropy-decide/measurement";

const companyId = "40000000-0000-4000-8000-000000000011";
const w = { now:1000, until:3000, feeCap:fixed("500"), cash:fixed("1000") };

describe("conditional value of a comparison", () => {
  function assess(fee:string, delay=400, cash=w.cash) {
    return planComparison({ ...w, cash, replacementCeiling:fixed("180"),
      replacement:()=>({key:"renew",net:fixed("180")}) }, fixed("537"),fixed("15"),"validate",{
      version:1, companyId, process:"trial", currency:"USD",
      validation:{fee,maximumMs:delay}, replication:{fee:"40",maximumMs:400},
      calibration:{rejected:5,overturned:1,confirmed:4},
    });
  }
  it("charges the second inspection only on a passing branch and reverses on a cent or the exclusive cutoff",()=>{
    const {policy:p} = assess("20");
    expect(p.choice).toBe("validate");
    // Enumerate ten equally weighted histories, including failed checks.
    const gains = [160,160,160,160,160,120,477,477,477,477];
    expect(p.numerator).toBe(fixed(String(gains.reduce((a,b)=>a+b))));
    expect(decimal(p.numerator!/p.mass!)).toBe("282.8");
    expect(p.maximumFees).toBe(fixed("60"));
    expect(p.branches.find(b=>b.answer==="reject")?.policy.choice).toBe("renew");
    expect(p.branches.find(b=>b.answer==="pass")?.policy.choice).toBe("replicate");
    expect(assess("122.79").policy.choice).toBe("validate");
    expect(assess("122.80").policy.choice).toBe("renew");
    expect(assess("122.81").policy.choice).toBe("renew");
    expect(assess("20",1600).policy.choice).toBe("renew");
    expect(assess("20",1599).policy.choice).toBe("validate");
    expect(assess("20",400,fixed("74.9999")).policy.choice).toBe("renew");
  });
  it("does not assign probabilities to an unsupported forecast",()=>{
    const r=planComparison({ ...w, replacementCeiling:8n, replacement:()=>({key:"safe",net:8n}) },13n,0n,"validate");
    expect(r.policy).toMatchObject({ choice:"validate", numerator:null, mass:null,worst:8n,best:13n,maximumFees:0n });
    expect(r.authorityGranted).toBe(false);
  });
  it("prices a fallback reservation against waiting, acting and an irreversible refusal",()=>{
    const cut: Study = { ...w, cash:20n, feeCap:5n, weights:[4n,3n,3n], maxSteps:2,maxNodes:100,
      alternatives:[
        {key:"old",cash:15n,net:[50n,50n,50n],until:1010},
        {key:"new",cash:12n,net:[84n,null,null],until:1100},
        {key:"extended",cash:15n,net:[50n,50n,50n],until:1100,requires:{option:"held"}},
        {key:"substitute",cash:1n,net:[25n,25n,25n],until:1100},
      ],probes:[
        {id:"option",kind:"reserve",fee:1n,hold:2n,maximumMs:3,until:1010,answers:["held","held","held"]},
        {id:"check",kind:"observe",fee:2n,maximumMs:10,until:1100,answers:["match","refused","timeout"]},
        {id:"free",kind:"wait",fee:0n,maximumMs:120,until:1250,answers:["match","refused","timeout"]},
      ] };
    const result=compareExperiments(cut);
    expect(result.policy).toMatchObject({choice:"option", numerator:606n,worst:47n});
    const answers=result.policy.branches[0]!.policy.branches;
    expect(answers.map(b=>b.policy.choice)).toEqual(["new","extended","extended"]);
    expect(compareExperiments({...cut,cash:19n}).policy.choice).toBe("old");
    expect(compareExperiments({...cut,feeCap:0n}).policy.choice).toBe("old");
    const wait = structuredClone(cut);
    wait.probes[2]!.maximumMs=9;
    expect(compareExperiments(wait).policy.choice).toBe("free");
    const stopped=compareExperiments({...cut,maxNodes:1});
    expect(stopped.complete).toBe(false);
    expect(stopped.gap).toBe(136n);
    expect(stopped.policy.choice).toBe("old");
    expect(compareExperiments({...cut,deadlineMs:0}).complete).toBe(false);
  });
  it("recomputes the smallest sufficient calibration, including strict ties and impossible gains",()=>{
    for (const [a,b,c] of [[321,150,212],[144,130,141],[83,34,82],[500,0,500],[500,10,7]]) {
      const oracle=Array.from({length:10001},(_,i)=>i).find(i=>i*a!+(10000-i)*b!>10000*c!);
      expect(minimumReliabilityBps(BigInt(a!),BigInt(b!),BigInt(c!))).toBe(oracle??null);
    }
  });
});

// Independent ex ante price oracle. Exhaust exactly the allowed integer
// measurements, with no probe as a real rival. A whole group must share
// one later ordering decision even when the true bill differs within it.
function enumerate(load:number[], fees:number, rival:number, weights:number[]) {
  const mass=weights.reduce((x,y)=>x+y);
  const tariff=load.map(v=>40+10*v);
  const evaluate=(input:number[],cost:number)=>{
    let value=cost*mass;
    for(const signal of new Set(input)){
      let switchCost=0,stayCost=0;
      input.forEach((v,i)=>{
        if (v!==signal) return;
        switchCost+=tariff[i]!*weights[i]!;
        stayCost+=rival*weights[i]!;
      });
      value+=Math.min(switchCost,stayCost);
    }
    return value;
  };
  let best=evaluate([0,0,0,0],0);
  for(let p=1;p<=4;p++)for(let s=1;s<=p;s++)for(let d=1;d<=p;d++)for(let a=1;a<=p;a++)
    best=Math.min(best,evaluate([p,s,d,a],fees*p));
  return {best,evaluate,mass};
}
function book(load:number[],names:string[],fee=2,avoid=130,weights=[1,1,1,1]){
  const fields=(values:number[])=>Object.fromEntries(names.map((k,i)=>[k,values[i]]));
  return {version:1, companyId, currency:"USD", process:"batch",
    observations:[3,7,13].map(n=>({jobId:"lot"+n,inputs:fields(names.map(()=>n)),charge:String(40+10*n)})),
    order:{inputs:fields(load),avoidable:String(avoid)}, calibration:fields(weights),
    sample:{maximumMs:900,baseFee:"0",bounds:Object.fromEntries(names.map((name,i)=>[
      name,{min:1,max:4,...(i && {atMost:names[0]}),unitFee:i?"0":String(fee)}]))}};
}

describe("synthesized discriminating measurements",()=>{
  it("releases liquidity only after the signal excludes the expensive case",()=>{
    const b=book([16,4,4,4],["n","k","j","y"]);
    const result=designMeasurement(b,{...w,cash:fixed("84")})!;
    expect(result.policy.kind).toBe("design");
    expect(result.policy.numerator).toBe(fixed("134"));
    expect(result.reliability).toBe(10000);
    expect(designMeasurement(b,{...w,cash:fixed("83.99")})!.probe).toBeUndefined();
  });
  it("matches all samples and no query across changed loads, fees, priors and irrelevant names",()=>{
    const loads=[[16,4,4,4],[16,16,4,16],[16,16,4,4],[4,4,4,4]];
    for (const load of loads) for(const weights of [[1,1,1,1],[7,2,1,3]]) for(const fee of [2,13,90]){
      const oracle=enumerate(load,fee,130,weights);
      const samples=[];
      for(const names of [["p","s","d","a"],["pulse","zinc","colour","turn"]]){
        const r=designMeasurement(book(load,names,fee,130,weights),w)!;
        expect(r.tested).toBe(100);
        expect(r.complete).toBe(true);
        expect(fixed("130")*r.policy.mass!-r.policy.numerator!).toBe(fixed(String(oracle.best)));
        if (r.probe) {
          const sample=JSON.parse(r.probe.id);
          const values=names.map(k=>sample[k]);
          expect(oracle.evaluate(values,fee*values[0])).toBe(oracle.best);
          samples.push(values);
        } else samples.push(null);
      }
      expect(samples[1]).toEqual(samples[0]);
    }
  });
  it("checks the reliability crossover of the chosen action against every incorrect answer",()=>{
    const names=["w","v","t","q"];
    for (const load of [[16,4,4,4],[16,16,4,16],[16,16,4,4],[4,4,4,4]]) {
      const result=designMeasurement(book(load,names),w)!;
      const charges=load.map(n=>40+10*n);
      const noTest=Math.min(4*130,charges.reduce((v,c)=>v+c));
      const probe=result.probe;
      if (!probe) {
        expect(result.reliability).toBeNull();
        expect(charges.every(c=>c<=130)).toBe(true);
        continue;
      }
      const quantities=JSON.parse(probe.id);
      const reports=names.map(k=>Number(quantities[k]));
      const fee=2*reports[0]!;
      // Build a new decision table from the actual grouped invoices.
      const invoice=(signal:number,truth:number)=>{
        const group=charges.filter((_,j)=>reports[j]===signal);
        return fee+(group.reduce((x,y)=>x+y)<130*group.length ? charges[truth]! : 130);
      };
      const correct=reports.reduce((s,n,i)=>s+invoice(n,i),0);
      const worst=reports.reduce((s,n,i)=>s+Math.max(...reports.filter(m=>m!==n).map(m=>invoice(m,i))),0);
      const oracle=Array.from({length:10001},(_,i)=>i).find(i=>correct*i+worst*(10000-i)<noTest*10000);
      expect(result.reliability).toEqual(oracle);
    }
  });
  it("learns different slopes and intercepts, rejects an inconsistent account and declines late information",()=>{
    const b=book([7,2,1],["length","cycles","heat"],1,100,[1,2,3]);
    b.observations.forEach((row,i)=>{
      const x=i+1;
      row.inputs={length:2*x,cycles:x,heat:3*x};
      row.charge=String(12+18*x);
    });
    b.order.avoidable="58";
    const r=designMeasurement(b,w)!;
    expect(r.rules.map(r=>r.rate).sort()).toEqual(["18","6","9"]);
    expect(r.probe).toBeDefined();
    expect(designMeasurement(b,{...w,until:w.now+900})?.probe).toBeUndefined();
    expect(designMeasurement(b,{...w,feeCap:0n})?.probe).toBeUndefined();
    b.observations[2]!.charge="999.1";
    expect(designMeasurement(b,w)).toBeNull();
  });
});

import { it, expect } from "vitest";
import { deriveMargin, predictMargin } from "../../../packages/capability-evolution/src/search-process";
import { designOperatingTest, evaluateOperatingTest, marginValue } from "../../../packages/orchestration/src/operating-experiment";
import { learnMargin, replayMargin } from "../../../packages/orchestration/src/margin-learning";

const terms = { id:"scope", features:["load","state"],unit:"USD",ticksPerUnit:10,volume:192,fixedCost:1,materiality:1 };
function sample(stage:number) {
  let seed=133+stage*37;
  const pick=()=> (seed=(seed*16807)%2147483647)%181-90;
  const seen = new Set<string>();
  return {error:0,operator:"observer"+stage,instrument:"instrument"+stage,
    rows:Array.from({length:192},(_,i)=>{
      let x:number[];
      do { x=[pick(),pick()]; } while(seen.has(String(x)));
      seen.add(String(x));
      const control=10000+stage*300+i;
      const gain=151-4*x[0]!+2*x[1]!+9*Math.min(0,x[0]!-13);
      return {id:stage+"-"+i,x,control,alternative:control-gain,placebo:0,intact:true};
    })};
}
it("discovers a continuous change in marginal cost from history and independently reprices unseen inputs",async()=>{
  const history=sample(0),base=designOperatingTest(terms,history)!;
  const next=await learnMargin(base,history,Date.now()+1600);
  const m=next.rule.margin;
  expect(m).toBeDefined();
  if(!m) throw Error("missing method");
  expect(m.program.hinge).toBeDefined();
  for (let n=-100;n<=100;n++) {
    const {numerator,denominator}=marginValue(m,[n,5]);
    expect(numerator).toBe(denominator*BigInt(161-4*n+9*Math.min(0,n-13)));
  }
  const a=sample(1), b=sample(2);
  expect(await replayMargin(m,[a,b],Date.now()+1500)).toBe(true);
  const result=evaluateOperatingTest(next,a,b);
  expect(result.status,JSON.stringify(result)).toBe("supported");
  b.rows[170]!.alternative++;
  expect(evaluateOperatingTest(next,a,b).forecastTicks).toBeNull();
});
it("identifies new axes and knots without storing a case table, and refuses a single contradicted label",async()=>{
  for (const [k,c] of [[-8,3],[17,-5],[0,9]] as const) {
    const rows=Array.from({length:120},(_,i)=>[i*i%17,i-60,2+(i*i%17)+c*Math.max(0,i-60-k)]);
    const fit=await deriveMargin(rows,null,Date.now()+1300);
    expect(fit.program?.hinge).toEqual([2,k,c]);
    if(!fit.program) throw Error("no fit");
    expect(await predictMargin([[1,k-1],[1,k+2]],fit.program,null,Date.now()+1000)).toBe(c<0?"+-":"++");
    rows[77]![2]!++;
    expect((await deriveMargin(rows,null,Date.now()+1200)).program).toBeNull();
  }
});

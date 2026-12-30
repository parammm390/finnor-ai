import { createHash, randomBytes } from "node:crypto";
import { expect, it } from "vitest";
import { compareJourneys, type ActivitySource } from "../../../packages/orchestration/src/mandate-journeys";
import type { Registration } from "../../../packages/orchestration/src/centropy-world/prospective";
import type { Review } from "../../../packages/orchestration/src/centropy-world/statement";
import { ResearchEvidence } from "../../../packages/shared-types/src/mission-ports";

// Generate only after the test starts. WORLD_SEED reproduces a particular
// population. Case IDs, treatment orientation and truth stay outside product.
const seed = process.env.WORLD_SEED ?? randomBytes(16).toString("hex");
if (!/^[a-f0-9]{32}$/.test(seed)) throw Error("Expected a 128-bit hex population seed");
console.info("WORLD_SEED="+seed);
function population(name:string) {
  let counter=0;
  const draw=()=>createHash("sha256").update([name,seed,counter++].join("/")).digest();
  const int=(n:number)=>draw().readUInt32LE()%n;
  const id=()=>draw().toString("hex").slice(0,16);
  const uuid=()=>id().slice(0,8)+"-"+id().slice(0,4)+"-4"+id().slice(0,3)+"-a"+id().slice(0,3)+"-"+id().slice(0,12);
  function shuffle<T>(rows:T[]) {
    const result=rows.slice();
    for(let i=result.length-1;i>0;i--) {
      const j=int(i+1);
      [result[i],result[j]]=[result[j]!,result[i]!];
    }
    return result;
  }
  const companyId=uuid(),workId=uuid();
  function book(rows:object[],day=8,families:string[]=[]):ActivitySource {
    const content=JSON.stringify(shuffle(rows).map(r=>Object.fromEntries(shuffle(Object.entries(r)))));
    return {companyId,content,families,committedAt:at(day),versionNumber:1,origin:{
      sourceId:uuid(),versionId:uuid(),contentHash:createHash("sha256").update(content).digest("hex"),
      asOf:at(day),knownAt:at(day),expiresAt:null,derivedFrom:[]}};
  }
  function review(books:ActivitySource[],target="100",registrations?: Map<string,Registration>) {
    const reviews:Review[]=[];
    const result=compareJourneys(shuffle(books),"USD",[],3,{workId,now:at(20),until:at(28),periodEnd:at(28),
      locks:new Map(),reviews,target,registrations});
    expect(result.limited).toBe(false);
    expect(reviews).toHaveLength(1);
    const r=reviews[0]!, {sourceId,versionId,contentHash}=r.origin;
    ResearchEvidence.parse({sourceId,versionId,contentHash,topics:r.topics});
    return {text:r.topics.join(" "),r};
  }
  return {int,id,book,review};
}
const at=(d:number)=>new Date(Date.UTC(2026,0,d)).toISOString();

it("tests unknown cases after freezing the model, including reversals and unsupported domains",()=>{
  const {int,id,book,review}=population("routing");
  for(let i=0;i<40;i++) {
    const process=id(),written=id(),other=id(),currency="USD",below=Boolean(int(2));
    const policy=book([{process,currency,route:written,policyAt:at(1)}],2);
    const threshold=200+int(3000), margin=1+int(80);
    const create=(quotes:number[],day:number)=>quotes.flatMap(q=>[written,other].map(route=>({
      caseId:id(),process,currency,route,requestedAt:at(day),maxContribution:String(q),
    })));
    function close(rows:ReturnType<typeof create>,day:number,flip=false) {
      return rows.map(r=>{
        const correct=(r.route===other)===((Number(r.maxContribution)<=threshold)===below);
        return {process,currency,caseId:r.caseId,occurredAt:at(day),status:correct!==flip?"delivered":"refused",
          contribution:String(correct!==flip?margin:0)};
      });
    }
    const old=[3,4,5].flatMap(day=>create([threshold-90,threshold,threshold+90],day));
    const books=[policy,book(old,6),book(close(old,6),7)];
    const first=review(books).r;
    expect(first.topics[0]).toContain((below?"at or below ":"above ")+"USD "+threshold+",");
    const locked=new Map([[policy.origin.versionId,{forecast:first.topics[0]!,at:Date.parse(at(9)),revision:3,
      versions:new Set(first.versions)}]]);
    // Neither quote nor any case ID appeared in training.
    const n=1+int(7);
    const fresh=create(Array.from({length:n},()=>[threshold-int(89)-1,threshold+int(89)+1]).flat(),12);
    const register=book(fresh,13);
    const run=(result:ActivitySource)=>review([...books,register,result],"100",locked);
    for(const flip of [false,true]) {
      const outcome=run(book(close(fresh,14,flip),15));
      const diff=margin*n*(flip?-1:1);
      expect(outcome.r.topics[0]).toBe(first.topics[0]);
      expect(outcome.text).toContain("against written "+diff+", against other "+diff);
    }
    expect(run(book(close(fresh,14).slice(1),15)).r.disputed).toBe(true);
    expect(run(book(close(fresh,14),10)).r.disputed).toBe(true);
    const outside=create([threshold-91,threshold+91],12);
    expect(review([...books,book(outside,13),book(close(outside,14),15)],"100",locked).r.disputed).toBe(true);
    const changed=book(close(old,6,true),7);
    expect(review([policy,books[1]!,changed,register,book(close(fresh,14),15)],"100",locked).r.disputed).toBe(true);
  }
},30000);

it("independently enumerates free units and searches for the first feasible quantity",()=>{
  const {int,id,book,review}=population("inventory");
  for(let i=0;i<48;i++) {
    const base={process:id(),currency:"USD",through:at(28),unit:id()};
    const lots=Array.from({length:2+int(9)},()=>({ ...base,lotId:id(),referenceAt:at(6),
      grossUnits:String(80+int(111)),reservedUnits:String(int(30)),blockedUnits:String(int(50))}));
    const free=lots.flatMap(l=>Array.from({length:Number(l.grossUnits)},(_,n)=>n)
      .filter(n=>n>=Number(l.reservedUnits) && n<Number(l.grossUnits)-Number(l.blockedUnits))).length;
    const variable=int(55),tax=int(37),cost=int(220),unit=1+int(80),target=1+int(16000);
    const measurement=book([{...base,measuredAt:at(4),availableUnits:String(free),fixedCost:String(cost),perUnit:String(unit)}]);
    const ledger=book([{...base,referenceAt:at(6),fixedCost:String(cost),proceeds:String(variable+tax+unit),
      variableCost:String(variable),unitTax:String(tax)}]);
    const analyze=(rows:typeof lots)=>review([measurement,ledger,book(rows)],String(target));
    const result=analyze(lots);
    let required=0,net=-cost;
    while(net<target) {required++;net+=unit;}
    const ceiling=Array.from({length:free},()=>unit).reduce((a,b)=>a+b,-cost);
    expect(result.text).toContain(required+" units required");
    expect(result.text).toContain("USD ceiling "+ceiling+", residual "+Math.max(target-ceiling,0));
    expect(analyze([...lots,lots[0]!]).r.disputed).toBe(true);
    expect(analyze(lots.slice(1)).r.disputed).toBe(true);
    expect(review([measurement,book(lots)]).r.disputed).toBe(true);
  }
});

it("scores identical randomized workloads from per-trial results and retains real failures",()=>{
  const {int,id,book,review}=population("methods");
  for(let i=0;i<32;i++) {
    const key={process:id(),currency:"USD",through:at(28),capability:id()};
    const size=4+int(25),penalty=3+int(100);
    const workload=Array.from({length:size},(_,j)=>({trialId:id(),input:(j+1)*3+int(2)}));
    // Execute two candidate unit converters against an independently
    // specified rounding rule. No pass totals supplied to the reader.
    const methods=[(x:number)=>Math.trunc(x/3),(x:number)=>Math.ceil(x/3)];
    const outcomes=methods.map(f=>workload.map(w=>f(w.input)*3>=w.input && (f(w.input)-1)*3<w.input));
    const quotes=methods.map((_,j)=>({...key,method:id(),measuredAt:at(2),integrationMs:String(1+int(1000)),
      rightsUntil:at(29),integrationCost:"2",runningCost:"1",price:String(j?penalty+1:1),
      failureCost:String(penalty),requiredTrials:String(size)}));
    const runs=quotes.flatMap((q,j)=>workload.map((w,k)=>({...key,method:q.method,trialId:w.trialId,
      benchmarkAt:at(4),verdict:outcomes[j]![k]?"pass":"fail"})));
    const totals=quotes.map((q,j)=>Number(q.price)+3+outcomes[j]!.filter(x=>!x).length*penalty);
    const best=Math.min(...totals);
    const result=review([book(quotes),book(runs)]);
    expect(result.text).toContain("USD "+best+" over "+size+" trials");
    expect(result.text).toContain(totals[0]===totals[1]?"No unique cost leader":"Cost row");
    for(const invalid of [runs.slice(1),[...runs,runs[0]!],[...runs.slice(1),{...runs[0]!,trialId:id()}]])
      expect(review([book(quotes),book(invalid)]).r.disputed).toBe(true);
    const owner=id();
    expect(review([book(quotes,6,[owner]),book(runs,7,[owner])]).r.disputed).toBe(true);
  }
});

it("cross-foots shuffled orders against an independently enumerated journal and a separate bank",()=>{
  const {int,id,book,review}=population("lines");
  for(let i=0;i<32;i++) {
    const process=id(),currency="USD", sales=[], jobs=[], dispositions=[], invoices=[], payments=[], credits=[], journal=[];
    let total=0,free=0,exposure=0;
    const n=2+int(12);
    for(let j=0;j<n;j++) {
      const order={process,caseId:id()}, line={...order,currency,invoiceLineId:id()};
      sales.push({...order,requestedAt:at(1),route:"regular",currency,maxContribution:"1000"});
      jobs.push({...order,route:"regular",startedAt:at(2),finishedAt:at(3)});
      dispositions.push({...order,currency,occurredAt:at(4),contribution:"30",status:"delivered"});
      // Generate the underlying ledger first, then derive the gross bill.
      const held=int(20),refund=1+int(18),profit=4*(1+int(35)),share=1+int(4),risk=1+int(25);
      const tax=5+int(15),cost=20+int(40),eliminated=2+int(16),net=share*(profit/4);
      const amount=cost+profit+tax+eliminated+refund;
      invoices.push({...line,billedAt:at(5),amount:String(amount),unit:id(),quantity:String(1+int(9)),tax:String(tax),
        cost:String(cost),ownershipBps:String(share*2500),exposure:String(risk),eliminated:String(eliminated)});
      credits.push({...line,returnId:id(),returnedAt:at(6),amount:String(refund)});
      payments.push({...line,paymentId:id(),paidAt:at(7),amount:String(amount),restricted:String(held),refund:String(refund)});
      const cash=cost+profit+tax+eliminated-held;
      journal.push({...line,closedAt:at(8),net:String(net),cash:String(cash),returns:String(refund)});
      total+=net;free+=cash;exposure+=risk;
    }
    const common=[book(sales),book(jobs),book(dispositions),book(invoices),book(credits),book(journal)];
    const good=review([...common,book([...payments,payments[0]!])]);
    expect(good.text).toContain("owner share "+total+", unrestricted receipts "+free+", contractual exposure "+exposure);
    const first=payments[0]!;
    for(const invalid of [{...first,paidAt:at(3)},{...first,amount:String(Number(first.amount)+1),restricted:String(Number(first.restricted)+1)},
      {...first,refund:String(Number(first.refund)+1)}, {...first,paymentId:payments[1]!.paymentId}]) {
      const rejected=review([...common,book([invalid,...payments.slice(1)])]);
      expect(rejected.r.disputed).toBe(true);
      expect(rejected.text).not.toContain("owner share");
    }
  }
},30000);

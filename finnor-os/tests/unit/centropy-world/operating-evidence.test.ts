import { createHash, randomUUID } from "node:crypto";
import { expect, it } from "vitest";
import { compareJourneys, type ActivitySource } from "../../../packages/orchestration/src/mandate-journeys";
import { observationRows } from "../../../packages/orchestration/src/centropy-world/exports";
import type { Review } from "../../../packages/orchestration/src/centropy-world/statement";
import { MissionEvidence } from "../../../packages/shared-types/src/mission-evidence";
import { ResearchEvidence } from "../../../packages/shared-types/src/mission-ports";

const companyId = randomUUID(), workId = randomUUID();
const at = (day: number) => new Date(Date.UTC(2025,2,day)).toISOString();
function source(rows: unknown[] | string, ...families: string[]): ActivitySource {
  const content = typeof rows === "string" ? rows : JSON.stringify(rows);
  return { content, companyId, families, origin: { sourceId:randomUUID(),versionId:randomUUID(),
    asOf:at(10), knownAt:at(11), expiresAt:null, derivedFrom:[],
    contentHash:createHash("sha256").update(content).digest("hex") } };
}
function review(books: ActivitySource[],target = "23000000") {
  const reviews: Review[] = [];
  const context = { workId, now:at(12), locks:new Map(), until:at(29), periodEnd:at(29), target, reviews };
  const before = compareJourneys(books,"USD",[],1,context);
  reviews.length = 0;
  const cut = compareJourneys(books,"USD",before.journeys,2,context);
  MissionEvidence.parse({ ...cut, origins:books.map(b=>b.origin),recheckAt:null });
  for (const r of reviews) {
    const { sourceId,versionId,contentHash } = r.origin;
    ResearchEvidence.parse({ sourceId,versionId,contentHash,topics:r.topics });
  }
  return { ...cut, reviews, summary: reviews.flatMap(r => r.topics).join(" ") };
}

const key = { process:"weaving", currency:"USD", through:at(29) };
const measured = { ...key, unit:"roll", availableUnits:"15000", perUnit:"1000", fixedCost:"1200000" };
it("checks exact physical headroom and refuses unsupported, affiliated or drifting references", () => {
  const count = source([{...measured,measuredAt:at(6)}],"owner");
  const calibration = {...measured,referenceAt:at(8)};
  const check = source([calibration],"audit");
  const result = review([count,check]);
  expect(result.summary).toContain("24200 units required");
  expect(result.summary).toContain("USD ceiling 13800000, residual 9200000");
  expect(result.reviews[0]?.versions).toEqual([count.origin.versionId,check.origin.versionId].sort());
  const independent = {...key,unit:measured.unit,referenceAt:at(7)};
  const lots = source([{...independent,lotId:"east",grossUnits:"10000",reservedUnits:"500",blockedUnits:"100"},
    {...independent,lotId:"west",grossUnits:"6200",reservedUnits:"450",blockedUnits:"150"}],"inventory");
  const ledger = source([{...independent,proceeds:"1725",variableCost:"500",unitTax:"225",fixedCost:"1200000"}],"costs");
  const reconstructed = review([lots,ledger,count]);
  expect(reconstructed.summary).toContain("Reconciled 2 inventory lots");
  expect(reconstructed.summary).toContain("24200 units required");
  expect(reconstructed.summary).toContain("USD ceiling 13800000, residual 9200000");
  expect(review([lots,{...ledger,families:["inventory"]},count]).reviews[0]?.disputed).toBe(true);
  for (const missing of [[count],[count,source([calibration],"owner")],
    [count,check,source([],"audit","owner")],
    [count,{...check,origin:{...check.origin,derivedFrom:[count.origin.versionId]}}],
    [count,{...check,origin:{...check.origin,knownAt:at(13)}}],
    [count,{...check,origin:{...check.origin,expiresAt:at(12)}}]]) {
    expect(review(missing).summary).toContain("reliability unsupported");
    expect(review(missing).summary).not.toContain("ceiling");
  }
  for (const change of [{unit:"kg"},{perUnit:"1000.01"},{availableUnits:"0"},{fixedCost:"1200001"}])
    expect(review([count,source([{...calibration,...change}])]).summary).toContain("drift");
  expect(review([count,source([{...calibration,currency:"EUR"}])]).reviews[0]?.disputed).toBe(true);
});

it("rounds up fractional deliveries and keeps the last sub-cent across many unit systems", () => {
  for (let i = 1n; i<=40n; i++) {
    const unit = 2n*i+1n, cost = i*i, n = 7n*i, goal = unit*n-cost;
    const row = {...key, unit:"lot"+i, availableUnits:String(n), perUnit:String(unit), fixedCost:String(cost)};
    const result = review([source([{...row,measuredAt:at(2)}]),source([{...row,referenceAt:at(7)}])],goal+".000000000001");
    expect(result.summary).toContain((n+1n)+" units required");
    expect(result.summary).toContain("residual 0.000000000001");
  }
});

it("uses separate benchmark failures, costs, rights and time, without selecting an operation", () => {
  const terms = {...key,capability:"inspect",measuredAt:at(2),integrationMs:"3000",rightsUntil:at(30),
    integrationCost:"2",runningCost:"3",failureCost:"8",requiredTrials:"100"};
  const offers = [{...terms,method:"build",price:"26"},{...terms,method:"buy",price:"31"}];
  const trials = offers.map((o,i) => ({...key,capability:o.capability,method:o.method,benchmarkAt:at(7),
    trials:o.requiredTrials,failures:i?"0":"3"}));
  const costs = source(offers,"vendor"), independent = source(trials,"lab");
  const checked = review([independent,costs]);
  expect(checked.reviews[0]?.origin.versionId).toBe(costs.origin.versionId);
  expect(checked.reviews[0]?.recheckAt).toBe(Date.parse(at(29))-3000);
  expect(checked.summary).toContain("Cost row 2 had 0 failed trials");
  expect(checked.summary).toContain("USD 36 over 100 trials");
  expect(checked.summary).toContain("change the apparent preference");
  expect(review([costs,source(trials,"vendor")]).summary).toContain("unsupported");
  expect(review([costs,source(trials.slice(1))]).summary).toContain("unsupported");
  for (const change of [{rightsUntil:at(25)},{integrationMs:"99999999999"}]) {
    const limited = review([source([offers[0],{...offers[1],...change}]),independent]);
    expect(limited.summary).toContain("1 of 2");
    expect(limited.summary).toContain("USD 55");
  }
});

function records() {
  const order = {caseId:"lot-7",process:"tolling"};
  const line = {...order,invoiceLineId:"line7",currency:"USD"};
  const intake = source([{...order,route:"mill",requestedAt:at(1),dueAt:at(3),maxContribution:"100",currency:"USD"}]);
  const log = source([{...order,route:"mill",operatorId:"a1",startedAt:at(2),finishedAt:at(4)}]);
  const events = source([{...order,currency:"USD",status:"delivered",contribution:"12",occurredAt:at(5)}]);
  const report = source([{...order,exceptionAt:at(3)}]);
  const invoice = source(["Process,Case ID,Invoice Line ID,Currency,Billed At,Amount,Unit,Quantity,Tax,Cost,Exposure,Ownership Bps,Eliminated",
    ["tolling","lot-7","line7","USD",at(6),"100","yard","25","8","20","19","5000","4"].join(",")].join("\r\n"));
  const credit = {...line,returnId:"r7",returnedAt:at(7),amount:"8"};
  const cash = {...line,paymentId:"p7",paidAt:at(8),amount:"100",restricted:"7",refund:"8"};
  const close = {...line,closedAt:at(9),net:"30",cash:"85",returns:"8"};
  return {line,books:[intake,log,events,report,invoice,source([credit]),source([cash,cash])],close};
}
it("traces a line to a separate close, keeps exposure distinct and tests an informal report against timing", () => {
  const {books,close} = records();
  const resolved = review([...books,source([close])]);
  expect(resolved.summary).toContain("1 of 1 reported exceptions");
  expect(resolved.summary).toContain("USD owner share 30, unrestricted receipts 85, contractual exposure 19");
  expect(resolved.summary).not.toContain("lot-7");
  expect(review(books).summary).toContain("Close unresolved");
  for (const change of [{returns:"0"},{net:"30.000000000001"},{cash:"92"},{closedAt:at(5)}])
    expect(review([...books,source([{...close,...change}])]).summary).toContain("disagrees");
  expect(review([...books.slice(0,-1),source([close])]).summary).toContain("Close unresolved");
});

it("keeps unbilled work, billed-only cases, cancelled arrivals and orphan postings in coverage", () => {
  const {line,books} = records();
  const unknown = {...line,caseId:"never-queued",invoiceLineId:"outside"};
  const billed = source([{...unknown,billedAt:at(4),unit:"piece",quantity:"1",amount:"40"}]);
  const extra = {process:line.process,caseId:"cancelled"};
  const events = source([{...extra,occurredAt:at(3),currency:"USD",contribution:"0",status:"cancelled"}]);
  const intake = source([{...extra,route:"mill",requestedAt:at(1),currency:"USD",maxContribution:"40"}]);
  const off = source([{process:line.process,caseId:"walk-in",route:"mill",startedAt:at(1),finishedAt:at(3)}]);
  const result = review([...books.filter((_,i)=>i!==4),billed,off,events,intake]);
  expect(result.summary).toContain("2 requests, 1 without tickets, 1 off-queue jobs, 0 refused, 1 cancelled");
  expect(result.summary).toContain("2 worked without billing, 1 billed without work, 1 billed outside intake, 1 unlinked lines");
  expect(result.reviews[0]?.disputed).toBe(true);
});

it("refuses duplicate columns, ragged or malformed delimited input without accepting a favorable prefix", () => {
  for (const table of ["Process,Case ID,case_id\nx,a,a","process,caseId\nx,a\nx","process,caseId\nx,\"unclosed",
    'process,caseId\nx,"quoted"suffix','{"process":"pack","caseId":"x"}\n{"broken":']) {
    expect(review([source(table)]).limited).toBe(true);
  }
  expect(observationRows("process\tcase_id\tNote\r\na\tb\t\"line\nbreak\"")).toEqual([{process:"a",caseId:"b",Note:"line\nbreak"}]);
  expect(observationRows("process;caseId;__proto__\nx;007;data")?.[0]).toHaveProperty("caseId","007");
  expect(observationRows("process\tcase_id\tdue_at\nx\t003\t\n")).toEqual([{process:"x",caseId:"003"}]);
  expect(observationRows("ordinary policy prose")).toEqual([]);
});

it("keeps one-lane closes disputed when a request, delivery or return contradicts the event order", () => {
  const {books,close} = records();
  for (const [index,change] of [[0,{requestedAt:at(6)}],[2,{occurredAt:at(2)}],[1,{route:"other"}],
    [2,{status:"refused"}],[5,{returnedAt:at(2)}]] as const) {
    const revised = books.map((b,i) => index === i ? source([{...JSON.parse(b.content)[0],...change}]) : b);
    const result = review([...revised,source([close])]);
    expect(result.reviews[0]?.disputed).toBe(true);
    expect(result.summary).not.toContain("owner share");
  }
});

it("locks the incumbent and the quote search before judging a hidden day, including a reversal", () => {
  const tickets = [], arrivals = [], outcomes = [];
  for (const d of [1,2,3]) for (const lane of [0,1]) for (const band of [0,1,2]) {
    const when = (hour:number)=>new Date(Date.UTC(2025,2,d,hour)).toISOString();
    const key = {caseId:[d,lane,band].join("-"),process:"cut"};
    const route = lane ? "lathe" : "saw";
    tickets.push({...key,route,startedAt:when(3),finishedAt:when(4+lane),operatorId:"crew"+band});
    arrivals.push({...key,route,requestedAt:when(2),currency:"USD",maxContribution:String(30+20*band)});
    const winning = (lane === 0) === (band < 2);
    outcomes.push({...key,occurredAt:when(7),status:"delivered",currency:"USD",contribution:winning?"25":"5"});
  }
  const work = source(tickets), intake = source(arrivals);
  const reviews: Review[] = [];
  const context = {workId,now:at(12),until:at(29),locks:new Map(),reviews};
  const first = compareJourneys([work],"USD",[],1,context);
  expect(first.journeys[0]?.forecast).toMatchObject({faster:"saw",revision:2});
  expect(first.journeys[0]?.forecast.check).toContain("Hold the latest");
  expect(reviews).toEqual([]);
  const all = [...outcomes];
  const score = (rows:typeof all) => {
    reviews.length=0;
    const r = compareJourneys([source(rows),intake,work],"USD",first.journeys,2,context);
    expect(r.journeys[0]?.forecast).toEqual(first.journeys[0]?.forecast);
    return reviews.flatMap(x=>x.topics);
  };
  const earlier = score([...outcomes].reverse());
  expect(earlier[0]).toContain("at or below USD 50");
  expect(earlier[1]).toContain("3 matched pairs. Difference in USD against faster 20, against the best prior constant 20");
  const later = score(outcomes.map(o => !o.caseId.startsWith("3-") ? o : {...o,contribution:o.contribution==="5"?"25":"5"}));
  expect(later[0]).toEqual(earlier[0]);
  expect(later[1]).toContain("against faster -20");
  expect(later[2]).toContain("failed");
  expect(score(outcomes.slice(1))).toEqual([]);
  expect(score(outcomes.map((o,i)=>i ? o : {...o,occurredAt:at(4)}))).toEqual([]);
});

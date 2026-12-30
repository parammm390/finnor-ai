import { it, expect } from "vitest";
import { assignmentCapacityKey, advanceStrategyWork, strategyGoalDigest, compareStrategies, resolveStrategyBook,
  type StrategyOwners, type StrategyCheckpoint } from "@finnor/orchestration/strategies";
import { ReadOnlyInformationActionExecutor } from "../../packages/epistemic-runtime/src/information-actions";
import { testEvidence, testState } from "../../packages/epistemic-runtime/src/test-support";
import { initialAcquisitionUsage } from "../../packages/epistemic-runtime/src/state";
import { epistemicHash } from "../../packages/epistemic-runtime/src/source-precedence";
import type { InformationObservation } from "../../packages/epistemic-runtime/src/contracts";
import { exclusiveMarket, strategyFixture, need, route } from "../helpers/strategies";
import { marketFixture } from "../../scripts/w4/market-fixture";
import { compileOperatingProgram } from "../../packages/private-equity/src/demand-to-business/compiler";
import { COST_CATEGORIES } from "../../packages/private-equity/src/demand-to-business/contracts";

it("bounds the remaining priced schedule search without claiming the open market is exhausted",()=>{
  const {book,ctx}=strategyFixture();
  const full=compareStrategies(book,ctx);
  const limited=compareStrategies(book,{...ctx,maxNodes:2});
  expect(limited.search.interrupted).toBe(true);
  expect(limited.best).not.toBeNull();
  expect(limited.search.pricedUpperMinor).toBeTruthy();
  expect(BigInt(limited.search.pricedUpperMinor!)).toBeGreaterThanOrEqual(BigInt(full.best!.netMinor));
  expect(BigInt(limited.search.pricedGapMinor!)).toBe(BigInt(limited.search.pricedUpperMinor!)-BigInt(limited.best!.netMinor));
  expect(full.search.pricedGapMinor).toBe("0");
  expect(full.search.pricedUpperMinor).toBe(full.best!.netMinor);
  expect(limited.outsideBoundMinor).toBeNull();
});

function lab(expand = false) {
  const { book, ctx, at } = expand ? exclusiveMarket("2000000000000") : strategyFixture();
  if (!expand) {
    book.methods[1]!.requires = ["gauge"];
    book.methods[1]!.failure = "Discard if any offcut is narrower than the jig";
  }
  book.experiments = [0,1,2].map(i => ({ id: ["private","sample","survey"][i]!,
    kind: expand ? "expand-universe" : "verify-input", test: expand ? "substitute" : "gauge",
    maximumMs: 1000, costUnits: i + 1, source: "line-measurements", validUntil: at(400) }));
  const receipts = new Map<string, InformationObservation>();
  const dispatched: string[] = [];
  let checkpoint: StrategyCheckpoint = {
    goalDigest: strategyGoalDigest(book, ctx), usage: initialAcquisitionUsage(), attempts: [],
    budget: { maxActions: 1, maxCostUnits: 4, maxLatencyMs: 1000, maxUserInterruptions: 0, deadline: at(401) },
  };
  const owners: StrategyOwners = {
    load: async () => ({ ctx, book, checkpoint: structuredClone(checkpoint) }),
    authorize: a => a.requiredInput.query.method === "private" ? null : ["gauge-read", "permitted-use"],
    reserve: async (previous, next) => {
      if (previous !== epistemicHash(checkpoint)) return false;
      checkpoint = structuredClone(next); return true;
    },
    executor: new ReadOnlyInformationActionExecutor([{
      id: "SOURCE_TRUTH_OBSERVATION", execute: async a => {
        dispatched.push(String(a.requiredInput.query.method));
        const measuredWidths = [41, 44, 42, 40];
        const passed = Math.min(...measuredWidths) >= 40;
        const propositionId = a.expectedInformation.propositionIds[0]!;
        const evidence = testEvidence({ state: testState(), tenantId: ctx.tenantId, id: "original-gauge-reading", propositionId,
          observedAt: at(0), ingestedAt: at(0), value: Number(passed), kind: "PROVIDER_OBSERVATION", confidence: "VERIFIED" });
        return { actionId: a.id, adapterId: a.adapterId, tenantId: ctx.tenantId, observedAt: at(0),
          outcome: "OBSERVED", propositionIds: [propositionId], evidence: [evidence] };
      },
    }]),
    record: async (id, result) => { receipts.set(id, structuredClone(result)) },
    readback: async id => receipts.get(id) ?? null,
  };
  return { owners, book, ctx, receipts, dispatched, read: () => checkpoint };
}

it("commissions the cheapest permitted read, changes feasibility, resumes, and invalidates on revocation", async () => {
  const l = lab();
  const before = compareStrategies(l.book, l.ctx);
  expect(before.best?.netMinor).toBe("15900000");
  const first = await advanceStrategyWork(l.owners);
  expect(first).toMatchObject({ state: "replanned", review: { best: { netMinor: "24700000" } } });
  expect(l.dispatched).toEqual(["sample"]);
  expect(l.read().usage).toMatchObject({ actions: 1, costUnits: 2 });
  const again = await advanceStrategyWork({ ...l.owners });
  expect(again).toMatchObject({ review: { best: { netMinor: "24700000" } }, commissioned: null });
  expect(await advanceStrategyWork({ ...l.owners, authorize: () => null })).toMatchObject({
    review: { best: { netMinor: "15900000" } }, commissioned: null });
  expect(l.dispatched).toHaveLength(1);
  l.book.goal.targetMinor = "1";
  expect(await advanceStrategyWork(l.owners)).toMatchObject({ state: "hold" });
});

it("never buys a denied or over-budget experiment, and preserves charges when a receipt is lost", async () => {
  const l = lab();
  l.read().budget.maxCostUnits = 1;
  expect(await advanceStrategyWork(l.owners)).toMatchObject({ commissioned: null });
  expect(l.dispatched).toHaveLength(0);
  const lost = lab();
  const result = await advanceStrategyWork({ ...lost.owners, record: async () => {} });
  expect(result).toMatchObject({ state: "await-readback", review: { best: { netMinor: "15900000" } } });
  expect(await advanceStrategyWork(lost.owners)).toMatchObject({ state: "await-readback", commissioned: null });
  expect(lost.dispatched).toHaveLength(1);
  expect(lost.read().usage.costUnits).toBe(2);
  lost.read().usage.costUnits = 0;
  expect(await advanceStrategyWork(lost.owners)).toMatchObject({ state: "hold" });
});

it("investigates a new source beyond a signed universe while keeping the original incumbent", async () => {
  const l = lab(true);
  const result = await advanceStrategyWork(l.owners);
  expect(result).toMatchObject({ state: "replanned", review: { outsideBoundMinor: "800000000000" } });
  expect(l.read().attempts[0]!.action.requiredInput.query.question).toContain("outside");
  expect(l.dispatched).toEqual(["sample"]);
});

it("fails closed on missing authority records and on a simultaneous rival reservation", async () => {
  const l = lab();
  const raw = structuredClone(l.book);
  expect(resolveStrategyBook({ ...raw, goal: { ...raw.goal, reservedDecisions: undefined } }, l.ctx))
    .toMatchObject({ status: "hold", missing: ["goal.reservedDecisions"] });
  await Promise.all([advanceStrategyWork(l.owners), advanceStrategyWork(l.owners)]);
  expect(l.dispatched).toHaveLength(1);
});

function venture() {
  const { book, ctx, at } = strategyFixture();
  const f = marketFixture(ctx.now), { input, identity } = f;
  Object.assign(input.scope, { tenantId: ctx.tenantId, principalId: ctx.principalId, workId: ctx.workId });
  input.originalDeadlineAt = at(365);
  const company = input.scope.companyId;
  const failure = { ...need("checked-reconciliation", "500"), incidents: 2,
    business: company, workflow: "Accounting repeatedly repairs invalid remittances after the close" };
  book.needs = [failure];
  const repair = { ...route("repair"), output: failure.missingInput, business: company, units: 2,
    kind: "existing" as const, workflow: "Keep the two manual corrections", unitCostMinor: "400" };
  book.methods = [repair,
    { ...repair, id: "terms", kind: "contract", workflow: "Pay only after a corrected file is accepted",
      mechanism: "Move the rework obligation to the submitting party", displacedParty: "submitting party",
      receiptDelay: 14, unitCostMinor: "210", financingAndTaxMinor: "30" },
    { ...repair, id: "schema", kind: "technology", workflow: "Validate before import",
      mechanism: "Reject malformed remittance lines before they post", unitCostMinor: "200" }];
  const program = compileOperatingProgram(input, identity, ctx.now);
  ctx.market = { workInputId: ctx.workInputId, input, identity, program, originals: [], effects: [], current: true,
    pilot: { ...route("preflight"), business: company, units: 2, setupMinor: "100" },
    willingness: program.assignedExposure.map(a => ({ buyerId: a.buyerId, termsDigest: a.termsDigest, quantity: 1,
      maximumMinor: "1000", currency: "USD", source: "buyer-limit-" + a.buyerId, validUntil: at(10) })) };
  return { book, ctx, f, program, market: ctx.market };
}

it("constructs a service from recurring internal repairs and compares the contract, redesign and current process", () => {
  const { book, ctx, market } = venture();
  const d = compareStrategies(book, ctx);
  expect(d.options.map(o => [o.kind, o.netMinor])).toEqual([
    ["existing","200"], ["technology","600"], ["contract","550"], ["new-venture","700"] ]);
  expect(d.best?.netMinor).toBe("700");
  expect(d.strongestRejected?.netMinor).toBe("600");
  expect(d.reverseIf?.additionalNetMinor).toBe("101");
  expect(d.market?.program.offers[0]?.capabilityIds).toEqual(["ingest", "reconcile"]);
  expect(d.contactAuthorized).toBe(false);
  market.willingness[0]!.maximumMinor = "999";
  expect(compareStrategies(book, ctx).best?.netMinor).toBe("600");
  market.willingness[0]!.maximumMinor = "1000";
  market.current = false;
  expect(compareStrategies(book, ctx).best?.netMinor).toBe("600");
  book.needs[0]!.incidents = 1;
  market.current = true;
  expect(compareStrategies(book, ctx).market?.packages).toEqual([]);
});

it("stops new demand at a loss while carrying delivery, warranty and a refund request", () => {
  const { book, ctx, f, market, program } = venture();
  const { scope } = f.input, a = program.assignedExposure[0]!, at = f.iso(0);
  market.effects.push({ ...a, ref: f.ref("S6"), kind: "OFFER", state: "VERIFIED",
    quantity: 1, amount: null, originalIdentityReadback: true });
  const record = (authorId: string) => ({ ref: f.source(), authorId, consentCurrent: true, receivedAt: at, evidenceClass: "CONTROLLED" as const });
  market.originals.push({ ...record(a.buyerId), role: "BUYER", body: {
    ...a, scope, at, kind: "RESPONSE", response: "ACCEPTED", quantity: 1 } });
  market.originals.push({ ...record(a.buyerId), role: "BUYER", receivedAt: f.iso(1), body: {
    ...a, scope, at: f.iso(1), kind: "REFUND", status: "REQUESTED", amount: f.money("100"),
    requestSourceId: null, accountingRef: null, effectRef: null } });
  for (const category of COST_CATEGORIES) market.originals.push({ ...record(f.accountant), role: "ACCOUNTANT",
    body: { kind: "COST", scope, at, itemId: category, category, expense: f.money(category === "TAX" ? "10" : "0"),
      cash: f.money("0"), additionalTerminalLiability: f.money("0"), accountingRef: f.ref("S7"),
      treatment: "NO_DUPLICATE_EXPENSE_OR_TERMINAL_LIABILITY" } });
  const d = compareStrategies(book, { ...ctx, now: ctx.now + 3600000 });
  expect(d.market?.observed.decision).toBe("STOP");
  expect(d.market?.observed.commitments[0]?.continuingObligations).toEqual(expect.arrayContaining([
    "ORIGINAL_DELIVERY_ACCEPTANCE","SUPPORT_WARRANTY","REFUND_REQUEST"]));
  expect(d.options.find(o => o.kind === "new-venture")?.blockers).toContain("no-new-exposure");
  expect(d.recognizedProfitMinor).toBeNull();
});

it("adds a newly observed supplier outside the signed universe without extending the old proof", async () => {
  const l = lab(true);
  const before = compareStrategies(l.book, l.ctx);
  expect(before.outsideBoundMinor).toBe("800000000000");
  const substitute = { ...route("overnight"), source: "line-measurements", kind: "partnership" as const,
    output: "west", earliest: 1, latest: 1, workflow: "Have the toll processor take overnight delivery",
    mechanism: "An independently observed second shift can process the same west order before close",
    opportunityCostMinor: "100000" };
  const calls: string[] = [];
  l.owners.discoveredMethods = async fact => {
    calls.push(fact.id);
    return [substitute];
  };
  const next = await advanceStrategyWork(l.owners);
  expect(calls).toEqual(["original-gauge-reading"]);
  expect(next).toMatchObject({ state: "replanned", previous: { netMinor: "1200000000000" },
    review: { best: { netMinor: "2399999900000" }, outsideBoundMinor: null, ceiling: { accepted: false },
      recognizedProfitMinor: null, objectiveSatisfied: false } });
  expect(l.book.methods).toHaveLength(2);
  const resumed = await advanceStrategyWork(l.owners);
  expect(resumed).toMatchObject({ commissioned: null, review: { best: { netMinor: "2399999900000" } } });
  expect(l.dispatched).toHaveLength(1);
  expect(await advanceStrategyWork({ ...l.owners, authorize: () => null })).toMatchObject({
    review: { best: { netMinor: "1200000000000" }, outsideBoundMinor: "800000000000" } });
});

it("recomputes the service frontier from raw cost and demand without cross-revision or consent leakage", () => {
  const { ctx, book, market, f } = venture();
  const before = compareStrategies(book, ctx);
  expect(before.market?.packages[0]?.invalidateIf).toMatchObject({ buyerLimitBelowMinor: "1000", minimumIndependentBuyers: 2 });
  // Independent arithmetic from the original two buyer prices, four unit
  // charges, financed contract and internal correction costs.
  for (const setup of [0, 99, 200, 201, 801]) for (const cap of [999, 1000, 1250]) {
    market.willingness[0]!.maximumMinor = String(cap);
    market.pilot.setupMinor = String(setup);
    const legal = [0, 2 * (500 - 400), 2 * (500 - 210) - 30, 2 * (500 - 200)];
    if (cap >= 1000) legal.push(2 * (1000 - 200 - 300 - 50 - 50) - setup);
    expect(compareStrategies(book, ctx).best?.netMinor).toBe(String(Math.max(...legal)));
  }
  market.willingness.length = 0;
  const empty = compareStrategies(book, ctx);
  expect(empty.options.find(o => o.kind === "new-venture")?.units).toBe(0);
  const excluded = f.input.population[0]!.consentSource.sourceId;
  expect(compareStrategies(book, { ...ctx, canRead: (_, ref) => ref !== excluded }).market).toBeNull();
  market.workInputId = "earlier-revision";
  expect(compareStrategies(book, ctx).market).toBeNull();
});

import {crewFacts,patternFacts,sceneryFacts,storageFacts,fieldFixture,trillionMandate} from "../helpers/strategies";

it("reconstructs complementary changes from orders, retains both orders and stops optional loss",()=>{
  const {book,ctx}=crewFacts();
  const result=compareStrategies(book,{...ctx,maxNodes:256}), f=result.field!;
  expect(result.search.visited).toBeLessThanOrEqual(256);
  expect(result.search.complete).toBe(true);
  expect(result.goal.wording).toBe(trillionMandate);
  expect(f.unchanged?.netMinor).toBe("15900000");
  const orders=(rows:typeof result.tiedSchedules)=>rows.map(s=>s.map(t=>t.id.split(":").at(-1)).join("")).sort();
  expect(orders(result.tiedSchedules)).toEqual(["BCD","CBD"]);
  expect(orders(f.jointClose!.orders)).toEqual(["BCDA","CBDA"]);
  expect(f.jointClose).toMatchObject({capacityOnlyMinor:"15900000",amendmentOnlyMinor:"15900000",bothMinor:"24700000",
    interactionMinor:"8800000",optionalNetMinor:"-180000",requireTogether:true,availableToRelyOn:false});
  expect(f.currentPlan?.netMinor).toBe("15900000");
  expect(f.assignments.reservation).toBeNull();
  for(const cap of [0,4,12]){
    const limited=compareStrategies(book,{...ctx,maxNodes:cap});
    expect(limited.search.complete).toBe(false);
    expect(limited.field?.decision).toBe("hold");
    expect(limited.field?.jointClose).toBeNull();
    expect(limited.search.visited).toBeLessThanOrEqual(cap);
  }
});

it("prices fallback after either answer, never promotes a poll and treats a binding menu separately",()=>{
  const {book,field,ctx}=storageFacts();
  const review=()=>compareStrategies(book,ctx).field!;
  const a=review();
  expect(a.currentPlan?.netMinor).toBe("3800000");
  expect(a.currentPlan?.supplement?.feeMinor).toBe("800000");
  expect(a.inquiries[0]).toMatchObject({expectedMinor:"3780000",favorableMinor:"3900000",fallbackMinor:"3600000"});
  expect(a.inquiries[1]).toMatchObject({expectedMinor:null,status:"contract-acceptance-unknown"});
  field.demands.reverse();field.demands[0]!.problem="Updated request description";
  expect(review().currentPlan).toEqual(a.currentPlan);
  field.capacity=[];
  const b=review();
  expect(b.currentPlan?.netMinor).toBe("2400000");
  expect(b.inquiries[0]).toMatchObject({expectedMinor:"3220000",favorableMinor:"3900000",fallbackMinor:"2200000"});
  expect(b.decision).toBe("paid-test");
  field.inquiries[1]!.contractBps=5500;
  expect(review().decision).toBe("binding-choice");
  field.inquiries[1]!.contractBps=4000;
  expect(review().decision).toBe("paid-test");
  ctx.hasRight=(_,r)=>r!=="contact";
  expect(review().decision).toBe("request-permission");
  expect(review().inquiries.every(q=>!q.contactAuthorized)).toBe(true);
  field.capacity.push({...storageFacts().field.capacity[0]!,feeIfUsedMinor:"2000000"});
  expect(review().currentPlan?.netMinor).toBe("2600000");
});

it("finds a payer by chaining a discarded output to an unmet input and computes the displaced use",()=>{
  const {book,field,ctx}=sceneryFacts();
  const read=()=>compareStrategies(book,ctx);
  const a=read();
  expect(a.field?.winners[0]).toMatchObject({payer:"Art courier",chain:["cuts","lining"],costMinor:"400000",
    netMinor:"820000",beneficiaryName:"Museum registrar",classifiedAs:"unvalidated service"});
  expect(a.field?.removeFavorite?.best?.netMinor).toBe("440000");
  expect(a.field?.changeVsRivalMinor).toBe("380000");
  expect(a.field?.firstDisproof).toContain("Gauge");
  expect(a.field?.firstDisproofMinor).toBe("2000");
  expect(a.field?.calendar[0]?.possibleReceiptMinor).toBe("1220000");
  expect(a.field?.newBusinessEstablished).toBe(false);
  expect(a.contactAuthorized).toBe(false);expect(a.recognizedProfitMinor).toBeNull();
  field.activities[2]!.displacedMinor="600000";
  expect(read().best?.netMinor).toBe("440000");
  field.activities[2]!.displacedMinor="30000";
  field.activities[2]!.right="resale";
  ctx.hasRight=(_,r)=>r!=="resale";
  expect(read().best?.netMinor).toBe("440000");
  ctx.hasRight=()=>true;
  field.demands[1]!.consent="absent";
  expect(read().best?.netMinor).toBe("440000");
  field.demands.pop();
  expect(read().best?.netMinor).toBe("440000");
});

it("prevents duplicate recovery, capacity alias inflation, unsupported transformations and conflicting claims",()=>{
  const {book,field,ctx,demand,activity}=fieldFixture();
  field.aliases=[{name:"alternate",resource:"line"}];
  const a=demand("recovery",100000,"receipt",1);
  field.demands=[a,{...a,id:"renamed",source:"second"}];
  const step=activity("inspect","receipt");
  field.activities=[step,{...step,id:"same",asset:"alternate"}];
  const read=()=>compareStrategies(book,ctx);
  expect(read().best?.netMinor).toBe("10000000");expect(read().options).toHaveLength(1);
  field.demands[1]!.valueMinor="10000001";
  expect(read().field?.decision).toBe("hold");
  expect(read().field?.conflicts.length).toBeGreaterThan(0);
  field.demands=[a,demand("different",100001,"receipt",1)];
  field.activities.forEach(c=>c.perUnit=40);
  expect(read().best?.netMinor).toBe("10000100");
  field.activities.forEach(c=>c.origin="research");
  expect(read().best?.netMinor).toBe("0");expect(read().field?.research.length).toBeGreaterThan(0);
  field.aliases.push({name:"line",resource:"alternate"});
  expect(read).toThrow();
});

it("uses a licensable right when the fabrication path is removed and retains the internal fallback",()=>{
  const {book,ctx,field}=patternFacts();
  const now=()=>compareStrategies(book,ctx).field!;
  const f=now();
  expect(f.currentPlan?.netMinor).toBe("820000");
  expect(f.unchanged?.netMinor).toBe("440000");
  expect(f.removeFavorite?.winners[0]).toMatchObject({payer:"Case rental depot",chain:["archive","format"],
    kind:"contract",netMinor:"600000",costMinor:"160000"});
  expect(f.displacedUses[0]?.payer).toBe("Case rental depot");
  field.activities=field.activities.filter(x=>x.id!=="cuts");
  expect(now().currentPlan).toEqual(f.removeFavorite?.best);
  expect(now().firstDisproofMinor).toBe("500");
  field.activities.find(x=>x.id==="archive")!.right="license";
  ctx.hasRight=(_,r)=>r!=="license";
  expect(now().currentPlan?.netMinor).toBe("440000");
  expect(now().newBusinessEstablished).toBe(false);
});

it("keeps the cheaper start of the same job, with one unchanged dispatch identity per generation",()=>{
  const {book,field,ctx}=storageFacts();
  field.demands.pop();field.amendments=[];field.inquiries=[];
  field.demands[0]!.by=2;
  field.limits[0]!.available=[10,40];
  const a=compareStrategies(book,ctx).field!;
  expect(a.currentPlan?.netMinor).toBe("2400000");
  expect(a.currentPlan?.schedule[0]!.start).toBe(1);
  expect(a.currentPlan?.supplement).toBeUndefined();
  const d=field.calendar.startAt;
  expect(assignmentCapacityKey(a.revision,1,d)).not.toBe(assignmentCapacityKey(a.revision,2,d));
  expect(()=>assignmentCapacityKey(a.revision,0,d)).toThrow();
  expect(()=>assignmentCapacityKey("",1,d)).toThrow();
});

import { archiveFacts } from "../helpers/strategies";

it("re-optimizes the fallback after an information fee consumes approval capacity",()=>{
  const {book,ctx,field}=storageFacts();
  book.goal.approvalLimitMinor="800000";
  field.inquiries[0]!.contractBps=9900;
  const p=compareStrategies(book,ctx).field!;
  expect(p.currentPlan?.netMinor).toBe("3800000");
  expect(p.inquiries[0]).toMatchObject({onRefusal:{netMinor:"2400000"},fallbackMinor:"2200000",
    favorableMinor:"3900000",expectedMinor:"3883000",withinCostLimit:true});
  expect(p.decision).toBe("paid-test");
  book.goal.approvalLimitMinor="199999";
  expect(compareStrategies(book,ctx).field?.inquiries[0]).toMatchObject({withinCostLimit:false,expectedMinor:null});
});

it("compares against idle even when all incumbent jobs lose money",()=>{
  const x=fieldFixture();
  x.field.activities=[{...x.activity("cut","paper"),deliveryMinor:"120000"}];
  x.field.demands=[x.demand("book",500,"paper",1)];
  const f=compareStrategies(x.book,x.ctx).field!;
  expect(f.currentPlan?.netMinor).toBe("0");
  expect(f.unchanged?.netMinor).toBe("0");
  expect(f.strongestDisplaced?.netMinor).toBe("-70000");
});

it("finds two exact portfolios on wider order books under the same 256-node cap",()=>{
  const x=fieldFixture();
  x.field.activities=[x.activity("press","label")];
  const orders=[[6,22],[10,17],[15,29],[11,33],[9,30],[10,21],[7,17],[30,55],
    [17,13],[25,23],[4,3],[20,37],[24,35],[13,31],[2,6],[20,22]];
  x.field.demands=orders.map(([q,v],i)=>x.demand("id"+i,v!,"label",1,q!));
  // Keep two witnesses per exact used quantity. No density sorting.
  const dp:number[][]=Array.from({length:61},()=>[]);
  dp[0]=[0];
  for(const [q,v] of orders)for(let i=60;i>=q!;i--)
    dp[i]=[...dp[i]!,...dp[i-q!]!.map(n=>n+v!*100)].sort((a,b)=>b-a).slice(0,2);
  const expected=dp.flat().sort((a,b)=>b-a).slice(0,2).map(String);
  const review=compareStrategies(x.book,{...x.ctx,maxNodes:256});
  expect(review.search.complete).toBe(true);
  expect([review.best?.netMinor,review.strongestRejected?.netMinor]).toEqual(expected);
  expect(review.search.visited).toBeLessThanOrEqual(256);
});

it("prices an authorized source once, keeps all downstream costs and withholds pooling between windows",()=>{
  const x=archiveFacts(),{field,ctx,book}=x;
  const review=()=>compareStrategies(book,ctx).field!;
  const f=review();
  expect(f.ownerBrief.sharedLots[0]).toMatchObject({allIndividuallyUnprofitable:true,
    chargesAvoidedMinor:"1800000",capacitySaved:"60"});
  expect(f.currentPlan).toMatchObject({netMinor:"1200000",totalCostMinor:"1200000",exposureMinor:"1195000"});
  expect(f.calendar.reduce((s,c)=>s+BigInt(c.costsMinor)+BigInt(c.displacedMinor),0n)).toBe(1200000n);
  expect(f.removeFavorite?.best?.netMinor).toBe("320000");
  field.activities[2]!.reuse!.maxUses=2;
  expect(review().currentPlan?.netMinor).toBe("600000");
  field.activities[2]!.reuse!.right="derivatives";
  ctx.hasRight=(_,r)=>r!=="derivatives";
  expect(review().currentPlan?.netMinor).toBe("320000");
  ctx.hasRight=()=>true;
  field.demands.pop();
  Object.assign(field.demands[3]!,{earliest:1,by:2});
  expect(review().currentPlan?.netMinor).toBe("320000");
  delete field.activities[2]!.reuse;
  expect(review().ownerBrief.sharedLots).toHaveLength(0);
});

it("checks a whole price negotiation against all feasible alternatives",()=>{
  const x=archiveFacts(),{book,ctx,field}=x;
  const quote=()=>compareStrategies(book,ctx).field!;
  const t=quote().ownerBrief.terms!;
  expect(t.premiumMinor).toBe("880000");
  expect(t.uniformDiscountBpsAtMost).toBe(3666);
  expect(t.minimumGroups.map(g=>g.netMinor).sort()).toEqual(["400000","500000","600000"]);
  expect(t.discountRules).toHaveLength(7);
  const original=field.demands.slice(2).map(d=>Number(d.valueMinor));
  for(const reductions of [[0,0,0],[400000,0,0],[0,400000,0],[0,0,100000],[400000,400000,100000],
    [400000,400000,79999],[400000,400000,80001],[0,0,650000]]){
    const discount=new Map(field.demands.slice(2).map((d,i)=>[d.payer,reductions[i]!]));
    const passes=t.discountRules.every(r=>r.payers.reduce((s,payer)=>s+discount.get(payer)!,0)<Number(r.headroomMinor));
    field.demands.slice(2).forEach((d,i)=>d.valueMinor=String(original[i]!-reductions[i]!));
    expect(quote().winners.length===3).toBe(passes);
  }
});

it("prices correlated evidence, ignores a cheap uninformative signal and asks only on a material branch",()=>{
  const {book,ctx,field}=archiveFacts(true);
  ctx.hasRight=(_,r)=>r==="internal-review";
  const run=()=>compareStrategies(book,{...ctx,now:Date.parse(field.calendar.startAt)-86400000,
    maxNodes:256,deadlineMs:Date.now()+10000}).field!;
  const f=run();
  expect(f.currentPlan?.netMinor).toBe("320000");
  expect(f.strategyTree).toMatchObject({expectedMinor:"442250",denominator:10000,
    expectedChecksNumerator:12500,expectedPermissionRequestsNumerator:2500,
    root:{test:{activity:"warp",costMinor:"9000"},pass:{test:{activity:"relief",permissionRequired:true}},
      fail:{kind:"stop"},worstNetMinor:"308000",expectedTestMinor:"9750"}});
  expect(f.ownerBrief.attention).toBeNull();
  const known=(passed:boolean)=>({passed,id:"input",source:"primary",observedAt:new Date(ctx.now).toISOString(),
    validUntil:field.activities[0]!.validUntil});
  ctx.evidence=(_,id)=>id==="warp"?known(true):null;
  expect(run()).toMatchObject({decision:"request-permission",strategyTree:{expectedMinor:"845000"},
    ownerBrief:{attention:{activity:"relief",costMinor:"3000"}}});
  ctx.evidence=(_,id)=>id==="warp"?known(false):null;
  expect(run()).toMatchObject({decision:"retain-feasible-plan",strategyTree:{expectedMinor:"320000",root:{kind:"stop"}}});
  ctx.evidence=(_,id)=>id==="glyph"?known(false):null;
  expect(run().decision).toBe("hold");
  ctx.evidence=()=>null;
  field.uncertainty!.states[0]!.bps--;
  expect(resolveStrategyBook(book,ctx).status).toBe("hold");
});

it("keeps the inspection budget, deadline and missing evidence separate from the business calendar",()=>{
  const {book,field,ctx}=archiveFacts(true);
  const inspect=(n:number,deadlineMs:number)=>compareStrategies(book,{...ctx,maxNodes:n,deadlineMs}).field!;
  const blocked=inspect(12,Date.now()+10000);
  expect(blocked.decision).toBe("hold");
  expect(blocked.strategyTree).toBeNull();
  expect(blocked.ownerBrief.attention).toBeNull();
  for(const a of field.activities)if(a.falsifier)a.falsifier.maximumMs=60000;
  expect(inspect(256,Date.now()+10000).strategyTree?.root.kind).toBe("stop");
  for(const a of field.activities)if(a.falsifier)a.falsifier.maximumMs=1000;
  book.goal.liquidityFloorMinor=book.goal.openingMinor;
  expect(inspect(256,Date.now()+10000).strategyTree?.expectedMinor).toBe("0");
  field.uncertainty!.validUntil=new Date(ctx.now).toISOString();
  expect(inspect(256,Date.now()+10000).decision).toBe("hold");
});

it("witnesses the smallest adverse probability transfer, including conditioned records",()=>{
  const {book,ctx,field}=archiveFacts(true);
  const read=()=>compareStrategies(book,ctx).field!.strategyTree!;
  const t=read(),limit=t.sensitivity!;
  expect(limit.firstAdverseBps).toBe(1853);
  expect(limit.strictThroughBps).toBe(1852);
  expect(limit.atTie!.moves).toMatchObject([{from:"PP",to:"PF"}]);
  // An independent substitution into the three realized cash outcomes.
  const margin=(bps:number)=>(2000-bps)*968000+(500+bps)*308000+7500*311000-10000*320000;
  expect(margin(1852)).toBeGreaterThan(0);
  expect(margin(1853)).toBeLessThan(0);
  const {numerator,denominator}=limit.atTie!;
  expect(BigInt(numerator)*660000n).toBe(BigInt(denominator)*122250n);
  const at=field.calendar.startAt;
  ctx.evidence=(_,id)=>id==="warp"?{id:"pass",source:"primary",observedAt:new Date(ctx.now).toISOString(),passed:true,validUntil:at}:null;
  expect(read().sensitivity?.firstAdverseBps).toBe(7955);
  ctx.evidence=()=>null;
  for(const a of field.activities)if(a.falsifier)a.falsifier.costMinor="9900000";
  expect(read().sensitivity).toBeNull();
});

it("uses a separately permitted asset measurement after a buyer leaves without restoring that sale",()=>{
  const {book,ctx,field}=archiveFacts(true);
  const run=()=>compareStrategies(book,{...ctx,maxNodes:256}).field!;
  ctx.hasRight=(_,right)=>right==="internal-review";
  field.demands[4]!.consent="absent";
  field.uncertainty!.states=[{bps:5000,failed:[]},{bps:5000,failed:["warp","glyph"]}];
  const measured=run();
  expect(measured.strategyTree).toMatchObject({expectedMinor:"459500",root:{
    test:{activity:"glyph",costMinor:"500",permissionRequired:false},fail:{payers:["Documentary studio"]}}});
  expect(measured.strategyTree!.root.pass!.payers!.slice().sort()).toEqual(["Restoration foundry","Tactile publisher"]);
  expect(measured.assignments.contactAllowed).toBe(false);
  const check=field.activities[5]!.falsifier!;
  check.right="contact";
  expect(run().strategyTree).toMatchObject({expectedMinor:"451000",root:{test:{activity:"warp"}}});
  check.right="external-proof";
  expect(run().ownerBrief.attention).toMatchObject({type:"permission",activity:"glyph",costMinor:"500"});
  field.activities[5]!.right="withheld-method";
  expect(run().strategyTree!.root.test?.activity).toBe("warp");
});

it("does not count two contacts for one canonical customer as two independent price observations", () => {
  const { book, ctx, market, f } = venture();
  const [first, second] = market.input.population;
  second!.customerRef = { ...first!.customerRef, version: "later" };
  market.program = compileOperatingProgram(market.input, f.identity, ctx.now);
  const result = compareStrategies(book, ctx);
  expect(result.best?.netMinor).toBe("600");
  expect(result.market?.packages[0]?.paying).toBeLessThan(2);
});

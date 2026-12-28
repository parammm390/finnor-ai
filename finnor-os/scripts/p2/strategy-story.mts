import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import type pg from "pg";
import { receiveWork, withTenantTransaction } from "@finnor/db";
import { createEvidenceSource, appendEvidenceVersion } from "@finnor/memory";
import { createMetricSeries, type PeMutationContext } from "@finnor/private-equity";
import { attachEvidenceTx } from "../../packages/private-equity/src/repository";
import { putAllocationResource } from "../../packages/private-equity/src/allocation-store";
import { strategyFixture, storageFacts, sceneryFacts, patternFacts, crewFacts, archiveFacts, trillionMandate } from "../../tests/helpers/strategies";
import { reserveStrategyCapacity, strategySourceSnapshot } from "../../packages/orchestration/src/strategy-native";
import { nativeHttpFixture } from "../p7/native-http-fixture.mjs";

export async function strategyStory(e: { admin: pg.Client; ctx: PeMutationContext; actor: string; tenant: string;
  foreignTenant:string; foreignActor:string; companies: { A: string; foreign:string } }) {
  const fieldJourney=await inspectField(e.admin,e.foreignTenant,e.foreignActor,e.companies.foreign);
  const { actor, tenant, ctx } = e, other = randomUUID();
  await e.admin.query("INSERT INTO finnor_os.users(id,tenant_id,email,role,status) VALUES($1,$2,$3,'owner','active')",
    [other, tenant, other + "@strategy.invalid"]);
  const { book, ctx: model } = strategyFixture(), root = { entityType: "external_organization" as const, entityId: e.companies.A };
  const work = await receiveWork({ tenantId: tenant, userId: actor, instruction: book.goal.wording, channel: "console",
    idempotencyKey: randomUUID() });
  const registry = await createMetricSeries(ctx, { subjectType: root.entityType, subjectId: root.entityId,
    metricKey: "strategy_" + randomUUID(), name: "Reviewed records", unit: "count", frequency: "annual" });
  const source = (title: string) => createEvidenceSource(tenant, { sourceKey: randomUUID(), sourceType: "primary_document", title });
  async function attach(id: string, field: string, value: unknown) {
    const content = JSON.stringify(value);
    const v = await appendEvidenceVersion(tenant, id, { content, snapshot: { [field]: content }, asOf: new Date() });
    await withTenantTransaction(tenant, { userId: actor }, (_db, c) => attachEvidenceTx(c, ctx, {
      dealId: null, worldRoot: root, entity: { entityType: "pe_metric_series", entityId: String(registry.row.id) },
      evidenceSourceId: id, evidenceVersionId: v.versionId, relationship: "supports",
    }));
    return v.versionId;
  }
  const ledger = await source("Portfolio operating record"), sample = await source("Independent gauge reading");
  const at = (days: number) => new Date(now + days * 86400000).toISOString(), now = Date.now();
  const { ref, priorRef, revision, ...resource } = model.allocation.resources[0]!;
  const horizon = { ...book.goal.horizon, startAt: at(1) }, validUntil = at(400);
  await putAllocationResource(ctx, { ...resource, tenantId: tenant, ownerRef: { ...resource.ownerRef, id: actor },
    horizon, asOf: at(-1), knowledgeAt: at(-1), validUntil, permittedRoots: [root] }, null);
  Object.assign(book.goal, { horizon, untilExclusive: at(366), root, source: ledger.id,
    baselineRef: ledger.id + "#prior", comparatorRef: ledger.id + "#ordinary" });
  for (const row of [...book.needs, ...book.methods]) Object.assign(row, { source: ledger.id, business: root.entityId, validUntil });
  for (const m of book.methods) m.rights = ["internal-review"];
  book.methods[1]!.requires = ["gauge"];
  book.experiments.push({ id: "sample", test: "gauge", source: sample.id, validUntil, maximumMs: 5000,
    costUnits: 1, kind: "verify-input" });
  const bookVersionId = await attach(ledger.id, "strategyV1", book);
  const reading = { workInputId: work.workInputId, bookVersionId, optionId: "B:B", test: "gauge", passed: true, validUntil };
  await attach(sample.id, "strategyObservation", reading);
  const http = await nativeHttpFixture(e.admin, tenant, actor, other);
  try {
    const op = "economic-orchestration-strategies";
    const query = () => ({ root, workId: work.workId, workInputId: work.workInputId, sourceId: ledger.id,
      deadlineAt: new Date(Date.now() + 10000).toISOString() });
    const probe = () => ({ ...query(), observationSourceIds: [sample.id] });
    const before = await http.call(op, query());
    assert.equal(before.status, 200, JSON.stringify(before.body));
    assert.equal(before.body.review.best.netMinor, "15900000");
    const result = await http.call(op, probe());
    assert.equal(result.status, 200, JSON.stringify(result.body));
    assert.equal(result.body.review.best.netMinor, "24700000");
    assert.equal(result.body.review.incumbent.netMinor, "15900000");
    assert.equal(result.body.review.contactAuthorized, false);
    assert.equal(result.body.review.recognizedProfitMinor, null);
    assert.equal(result.body.review.goal.wording, book.goal.wording);
    assert.equal(result.body.probe.test, "gauge");
    assert.equal((await http.call(op, probe(), "other")).status, 404);
    assert.equal((await http.call(op, probe(), "anonymous")).status, 401);
    assert.equal((await http.call(op, { ...probe(), authorityGranted: true })).status, 400);
    assert.equal((await http.call(op, { ...probe(), workInputId: randomUUID() })).status, 404);
    await attach(sample.id, "strategyObservation", { ...reading, passed: false });
    const correction = await http.call(op, probe());
    assert.equal(correction.body.review.best.netMinor, "15900000");
    const count = await e.admin.query("SELECT count(*)::int AS n FROM finnor_os.s5_reservations WHERE tenant_id=$1", [tenant]);
    assert.equal(count.rows[0].n, 0);
    return { fieldJourney, http: http.observed, before: before.body.review.best, after: result.body.review.best,
      correction: correction.body.review.best, reservations: count.rows[0].n, recognizedProfitMinor: null };
  } finally { await http.close() }
}

/** Same signed application boundary, different installation of the controlled
 * fixture. Only primary records change between questions on this Work. */
async function inspectField(admin:pg.Client,tenant:string,actor:string,company:string) {
  const ctx:PeMutationContext={auth:{tenantId:tenant,userId:actor,employeeId:actor,role:"owner"},
    provenance:{sourceSystem:"p4:e2e",createdBy:actor}};
  const other=randomUUID(),root={entityType:"external_organization" as const,entityId:company};
  await admin.query("INSERT INTO finnor_os.users(id,tenant_id,email,role,status) VALUES($1,$2,$3,'owner','active')",
    [other,tenant,other+"@strategy.invalid"]);
  const work=await receiveWork({tenantId:tenant,userId:actor,instruction:trillionMandate,channel:"console",idempotencyKey:randomUUID()});
  const registry=await createMetricSeries(ctx,{subjectType:root.entityType,subjectId:company,metricKey:"observation_"+randomUUID(),
    name:"Independent operating observations",unit:"count",frequency:"annual"});
  const ledger=await createEvidenceSource(tenant,{sourceKey:randomUUID(),sourceType:"primary_document",title:"Unfilled requests and operating terms"});
  const start=Date.now(),dt=(d:number)=>new Date(start+d*86400000).toISOString();
  const ends=new Date(start);ends.setUTCFullYear(ends.getUTCFullYear()+1);
  // S5 resources are immutable in unit and horizon. Give the hourly case
  // its own disposable run, without reinterpreting the daily warehouse cut.
  const crew=process.env.FINNOR_STRATEGY_CREW==="1"?crewFacts():null;
  const storage=storageFacts(),scenery=sceneryFacts(),primary=crew??storage;
  const horizon={...primary.field.calendar,startAt:dt(1)};
  const {ref,priorRef,revision,...r}=primary.ctx.allocation.resources[0]!;
  await putAllocationResource(ctx,{...r,tenantId:tenant,ownerRef:{...r.ownerRef,id:actor},horizon,asOf:dt(-1),
    knowledgeAt:dt(-1),validUntil:dt(400),permittedRoots:[root]},null);
  const http=await nativeHttpFixture(admin,tenant,actor,other);
  const op="economic-orchestration-strategies", seen:unknown[]=[];
  const query=()=>({root,workId:work.workId,workInputId:work.workInputId,sourceId:ledger.id,deadlineAt:new Date(Date.now()+10000).toISOString()});
  async function review(label:string,original:ReturnType<typeof storageFacts>){
    const {book,field}=original;
    Object.assign(book.goal,{source:ledger.id,root,baselineRef:ledger.id+"#prior",comparatorRef:ledger.id+"#ordinary",
      untilExclusive:ends.toISOString(),horizon:{startAt:dt(0),periods:2,periodMs:(ends.getTime()-start)/2}});
    field.calendar=horizon;
    for(const row of [...field.demands,...field.activities,...field.capacity,...field.amendments,...field.inquiries,...field.uncertainty?[field.uncertainty]:[]])
      Object.assign(row,{source:ledger.id,validUntil:dt(400)});
    const content=JSON.stringify(book);
    const snapshot=strategySourceSnapshot(book);
    if(original.field.demands.length===16){
      const {strategyOrdersB,...incomplete}=snapshot;
      assert.ok(strategyOrdersB);
      const bad=await appendEvidenceVersion(tenant,ledger.id,{content:JSON.stringify(incomplete),snapshot:incomplete,asOf:new Date()});
      await withTenantTransaction(tenant,{userId:actor},(_db,c)=>attachEvidenceTx(c,ctx,{
        dealId:null,worldRoot:root,entity:{entityType:"pe_metric_series",entityId:String(registry.row.id)},
        evidenceSourceId:ledger.id,evidenceVersionId:bad.versionId,relationship:"supports"}));
      const held=await http.call(op,query());
      assert.deepEqual(held.body.missing,["incomplete-strategy-sections"]);
      assert.equal(held.body.status,"hold");assert.equal(held.body.authorityGranted,false);
      const tampered={...snapshot,strategyOrdersB:JSON.stringify([])};
      const mismatch=await appendEvidenceVersion(tenant,ledger.id,{content:JSON.stringify(tampered),snapshot:tampered,asOf:new Date()});
      await withTenantTransaction(tenant,{userId:actor},(_db,c)=>attachEvidenceTx(c,ctx,{
        dealId:null,worldRoot:root,entity:{entityType:"pe_metric_series",entityId:String(registry.row.id)},
        evidenceSourceId:ledger.id,evidenceVersionId:mismatch.versionId,relationship:"supports"}));
      const invalid=await http.call(op,query());
      assert.equal(invalid.body.status,"hold");
      assert.deepEqual(invalid.body.missing,["strategy-section-identity"]);
    }
    const v=await appendEvidenceVersion(tenant,ledger.id,{content,snapshot,asOf:new Date()});
    await withTenantTransaction(tenant,{userId:actor},(_db,c)=>attachEvidenceTx(c,ctx,{
      dealId:null,worldRoot:root,entity:{entityType:"pe_metric_series",entityId:String(registry.row.id)},
      evidenceSourceId:ledger.id,evidenceVersionId:v.versionId,relationship:"supports"}));
    const t=performance.now(), response=await http.call(op,{...query(),deadlineAt:new Date(Date.now()+10000).toISOString()});
    const elapsedMs=performance.now()-t;
    assert.equal(response.status,200,JSON.stringify(response.body));
    const result=response.body.review;
    assert(result?.field && result.search.complete,JSON.stringify(response.body).slice(0,500));
    assert.equal(result.field.lineage.mandateRevision,v.versionId);
    assert.equal(response.body.costs.initialNodes,0);
    assert.equal(response.body.costs.visited,result.search.visited);
    assert.ok(response.body.costs.visited<=response.body.costs.limit);
    assert.equal(result.field.scope.workInputId,work.workInputId);
    assert.equal(result.goal.wording,trillionMandate);
    assert.equal(result.recognizedProfitMinor,null);assert.equal(result.field.verifiedCashMinor,null);
    assert(!result.contactAuthorized && !result.reservationCreated && !result.field.newBusinessEstablished);
    seen.push({label,elapsedMs,sourceSections:Object.keys(snapshot),sourceVersion:v.versionId,revision:result.field.revision,
      currentMinor:result.best.netMinor,decision:result.field.decision,preference:result.field.economicPreference,
      alternatives:result.field.inquiries.map((a:{kind:string;expectedMinor:string|null})=>[a.kind,a.expectedMinor]),
      original:JSON.parse(content),scope:result.field.scope,deadlineMs:result.field.deadlineMs,
      firstTest:result.field.firstDisproof,firstTestMinor:result.field.firstDisproofMinor,
      rival:result.field.strongestDisplaced?.netMinor,unchanged:result.field.unchanged?.netMinor,
      replacement:result.field.removeFavorite?.winners.map((w:{payer:string})=>w.payer),
      winner:result.field.winners.map((a:{payer:string})=>a.payer),witnesses:response.body.witnesses,
      costs:response.body.costs,resource:response.body.allocationDigest,search:result.search,
      joint:result.field.jointClose,ties:result.tiedSchedules,walkAway:result.field.walkAway,
      ownerBrief:result.field.ownerBrief,policy:result.field.strategyTree,plan:result.field.currentPlan,
      cashSchedule:result.field.calendar,answer:result.field.answer});
    return result;
  }
  try {
    if(crew) {
      const m=await review("one crew",crew);
      assert.equal(m.field.unchanged.netMinor,"15900000");
      assert.equal(m.search.cap,256);
      const orders=(s:{id:string}[][])=>s.map(q=>q.map(r=>r.id.split(":").at(-1)).join("")).sort();
      assert.deepEqual(orders(m.tiedSchedules),["BCD","CBD"]);
      const joint=m.field.jointClose;
      assert.deepEqual(orders(joint.orders),["BCDA","CBDA"]);
      assert.deepEqual([joint.capacityOnlyMinor,joint.amendmentOnlyMinor,joint.bothMinor,joint.optionalNetMinor],
        ["15900000","15900000","24700000","-180000"]);
      assert(joint.requireTogether && !joint.availableToRelyOn && joint.optionalDecision==="decline");
      crew.field.capacity=[];
      const altered=await review("overtime withdrawn",crew);
      assert.equal(altered.field.jointClose,null);assert.equal(altered.best.netMinor,"15900000");
      assert.equal((await admin.query("SELECT count(*)::int n FROM finnor_os.s5_reservations WHERE tenant_id=$1",[tenant])).rows[0].n,0);
      return {work:work.workId,originalInput:work.workInputId,instruction:trillionMandate,observations:seen,http:http.observed,
        reservationCount:0,contactCount:0,verifiedCashMinor:null,recognizedProfitMinor:null};
    }
    const a=await review("available",storage);
    assert.equal(a.best.netMinor,"3800000");
    assert.equal(a.field.inquiries[0].expectedMinor,"3780000");
    assert.equal(a.field.inquiries[1].expectedMinor,null);
    const original={...query(),deadlineAt:new Date(a.field.deadlineMs).toISOString(),observationSourceIds:[],maxNodes:256};
    const binding={planRevision:a.field.revision,generation:1,budgetParent:randomUUID(),proposalId:randomUUID()};
    const assign=()=>reserveStrategyCapacity(ctx,original,binding,new AbortController().signal);
    await assert.rejects(assign,/MISSING_APPROVED_STRATEGY_ASSIGNMENT/);
    await assert.rejects(reserveStrategyCapacity(ctx,{...original,deadlineAt:new Date(a.field.deadlineMs-1).toISOString()},
      binding,new AbortController().signal),/STALE_STRATEGY_REVISION/);
    storage.field.demands[0]!.problem="Updated description on the receiving dock";
    const b=await review("irrelevant edit",storage);
    assert.deepEqual(b.best,a.best);
    await assert.rejects(assign,/STALE_STRATEGY_REVISION/);
    assert.equal(b.field.decision,a.field.decision);
    storage.field.capacity=[];
    const c=await review("supply withdrawn",storage);
    assert.equal(c.best.netMinor,"2400000");assert.equal(c.field.inquiries[0].expectedMinor,"3220000");
    assert.equal(c.field.economicPreference,"paid-test");
    assert.equal(c.field.decision,"request-permission");assert.notEqual(c.field.revision,b.field.revision);
    const d=await review("new industry",scenery);
    assert.equal(d.best.netMinor,"820000");
    assert.equal(d.field.winners[0].payer,"Art courier");
    assert.equal(d.field.firstDisproofMinor,"2000");assert.equal(d.field.disproofRequiresPermission,true);
    assert.equal(d.field.removeFavorite.best.netMinor,"440000");
    scenery.field.activities[2]!.displacedMinor="600000";
    const k=await review("displacement corrected",scenery);
    assert.equal(k.best.netMinor,"440000");
    const archives=patternFacts();
    const m=await review("archive and depot request found",archives);
    assert.equal(m.best.netMinor,"820000");
    assert.equal(m.field.removeFavorite.winners[0].payer,"Case rental depot");
    assert.equal(m.field.removeFavorite.best.netMinor,"600000");
    archives.field.activities=archives.field.activities.filter(a=>a.id!=="cuts");
    const n=await review("offcuts unavailable",archives);
    assert.deepEqual(n.best,m.field.removeFavorite.best);
    assert.equal(n.field.firstDisproofMinor,"500");
    archives.field.demands.find(d=>d.id==="size")!.consent="absent";
    const o=await review("depot permission withdrawn",archives);
    assert.equal(o.best.netMinor,"440000");
    const wide=storageFacts();
    wide.field.amendments=[];wide.field.capacity=[];wide.field.inquiries=[];
    wide.field.demands=Array.from({length:16},(_,i)=>wide.demand("order"+i,1000*(16-i),"space",1,10));
    wide.field.limits[0]!.available=[60,40];
    const large=await review("sixteen competing orders",wide);
    assert.equal(large.best.netMinor,"8100000");assert.equal(large.strongestRejected.netMinor,"8000000");
    const tight=storageFacts();
    tight.book.goal.approvalLimitMinor="800000";
    tight.field.inquiries[0]!.contractBps=9900;
    const fee=await review("test competes for the same budget",tight);
    assert.equal(fee.field.inquiries[0].expectedMinor,"3883000");
    assert.equal(fee.field.inquiries[0].onRefusal.netMinor,"2400000");
    assert.equal(fee.field.decision,"request-permission");
    const sharing=archiveFacts();
    const shared=await review("one master with independent uses",sharing);
    assert.equal(shared.best.netMinor,"1200000");
    assert.equal(shared.field.unchanged.netMinor,"200000");
    assert.equal(shared.field.removeFavorite.best.netMinor,"320000");
    assert.equal(shared.field.ownerBrief.sharedLots[0].allIndividuallyUnprofitable,true);
    assert.equal(shared.best.reuseCredits.length,2);
    const terms=shared.field.ownerBrief.terms;
    assert.equal(terms.premiumMinor,"880000");
    assert.equal(terms.minimumGroups.length,3);
    assert.equal(terms.discountRules.length,7);
    assert.equal(terms.uniformDiscountBpsAtMost,3666);
    const reduced=archiveFacts();
    for(const [i,amount] of [400000,400000,100000].entries()){
      const buyer=reduced.field.demands[2+i]!;
      buyer.valueMinor=String(Number(buyer.valueMinor)-amount);
    }
    const repriced=await review("combined concessions",reduced);
    assert.equal(repriced.best.netMinor,"320000");
    assert.equal(repriced.strongestRejected.netMinor,"300000");
    sharing.field.activities[2]!.reuse!.maxUses=2;
    const limited=await review("rights limited to two uses",sharing);
    assert.equal(limited.best.netMinor,"600000");
    sharing.field.activities[2]!.reuse!.right="additional-release";
    const revoked=await review("reuse withdrawn",sharing);
    assert.equal(revoked.best.netMinor,"320000");
    const specimen=await createEvidenceSource(tenant,{sourceKey:randomUUID(),sourceType:"primary_document",title:"Signed registration check"});
    const joint=archiveFacts(true);
    joint.book.experiments=[{id:"register",kind:"verify-input",test:"inspect.warp",source:specimen.id,
      costUnits:1,maximumMs:5000,validUntil:dt(400)}];
    const uncertain=await review("correlated inspection outcomes",joint);
    assert.equal(uncertain.field.strategyTree.expectedMinor,"442250");
    assert.equal(uncertain.field.strategyTree.root.test.activity,"warp");
    assert.equal(uncertain.field.strategyTree.sensitivity.firstAdverseBps,1853);
    assert.equal(uncertain.field.ownerBrief.attention,null);
    const records:unknown[]=[];
    async function inspect(passed:boolean,correctInput=true){
      const datum={workInputId:correctInput?work.workInputId:randomUUID(),bookVersionId:uncertain.field.lineage.mandateRevision,
        test:"inspect.warp",optionId:"warp",passed,validUntil:dt(2)};
      const content=JSON.stringify(datum);
      const version=await appendEvidenceVersion(tenant,specimen.id,{content,snapshot:{strategyObservation:content},asOf:new Date()});
      await withTenantTransaction(tenant,{userId:actor},(_db,c)=>attachEvidenceTx(c,ctx,{
        dealId:null,worldRoot:root,entity:{entityType:"pe_metric_series",entityId:String(registry.row.id)},
        evidenceSourceId:specimen.id,evidenceVersionId:version.versionId,relationship:"supports"}));
      const startAt=performance.now();
      const response=await http.call(op,{...query(),observationSourceIds:[specimen.id]});
      const elapsedMs=performance.now()-startAt;
      assert.equal(response.status,200,JSON.stringify(response.body));
      const result=response.body.review, field=result?.field;
      assert.ok(field?.complete,JSON.stringify(response.body).slice(0,350));
      assert.equal(field.scope.workInputId,work.workInputId);
      assert.ok(response.body.costs.initialNodes>0);
      assert.ok(response.body.costs.visited<=response.body.costs.limit);
      assert.equal(field.scope.workId,work.workId);
      assert.equal(field.lineage.mandateRevision,datum.bookVersionId);
      assert.equal(field.lineage.evidenceVersions.includes(version.versionId),correctInput);
      assert.equal(field.strategyTree.known.length,correctInput?1:0);
      assert(!result.reservationCreated&&!result.contactAuthorized&&!result.objectiveSatisfied);
      assert.equal(result.recognizedProfitMinor,null);assert.equal(field.verifiedCashMinor,null);
      records.push({datum,witness:version.versionId,elapsedMs,revision:field.revision,decision:field.decision,
        cut:field.lineage,scope:field.scope,ownerBrief:field.ownerBrief,policy:field.strategyTree,
        costs:response.body.costs,answer:field.answer,search:result.search});
      return field;
    }
    const foreign=await inspect(true,false);
    assert.equal(foreign.strategyTree.expectedMinor,"442250");
    const pass=await inspect(true);
    assert.equal(pass.strategyTree.expectedMinor,"845000");
    assert.equal(pass.decision,"request-permission");
    assert.equal(pass.strategyTree.sensitivity.firstAdverseBps,7955);
    assert.equal(pass.ownerBrief.attention.costMinor,"3000");
    const fail=await inspect(false);
    assert.notEqual(fail.revision,pass.revision);
    assert.equal(fail.ownerBrief.attention,null);
    assert.equal(fail.strategyTree.root.kind,"stop");
    assert.equal(fail.strategyTree.expectedMinor,"320000");
    const independent=archiveFacts(true);
    independent.field.demands[4]!.consent="absent";
    independent.field.uncertainty!.states=[{bps:5000,failed:[]},{bps:5000,failed:["warp","glyph"]}];
    const signal=await review("asset evidence survives a lost buyer",independent);
    assert.equal(signal.field.strategyTree.root.test.activity,"glyph");
    assert.equal(signal.field.strategyTree.expectedMinor,"459500");
    assert.ok(!signal.field.strategyTree.root.pass.payers.includes("Sign maker"));
    assert.equal(signal.field.strategyTree.root.fail.payers[0],"Documentary studio");
    independent.field.activities[5]!.falsifier!.right="contact";
    const withdrawn=await review("that check would require contact",independent);
    assert.equal(withdrawn.field.strategyTree.root.test.activity,"warp");
    assert.equal(withdrawn.field.strategyTree.expectedMinor,"451000");
    const q={...query(),deadlineAt:new Date(Date.now()+10000).toISOString()};
    assert.equal((await http.call(op,q,"other")).status,404);
    assert.equal((await http.call(op,q,"invalid")).status,401);
    assert.equal((await http.call(op,{...q,planRevision:d.field.revision})).status,400);
    const holds=await admin.query("SELECT count(*)::int n FROM finnor_os.s5_reservations WHERE tenant_id=$1",[tenant]);
    assert.equal(holds.rows[0].n,0);
    return {work:work.workId,originalInput:work.workInputId,instruction:trillionMandate,observations:seen,http:http.observed,
      sectionHolds:["incomplete-strategy-sections","strategy-section-identity"],inspections:records,reservationDenials:{noApproval:"MISSING_APPROVED_STRATEGY_ASSIGNMENT",deadlineChanged:"STALE_STRATEGY_REVISION",
        sourceChanged:"STALE_STRATEGY_REVISION"},
      reservationCount:0,contactCount:0,verifiedCashMinor:null,recognizedProfitMinor:null};
  } finally {await http.close();}
}

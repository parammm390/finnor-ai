import { transactionDb, PRODUCTION_JOB_CONTRACTS } from "@finnor/db";
import { createEvidenceSourceTx, appendEvidenceVersionTx } from "@finnor/memory";
import { parseAllocationResource } from "../../packages/epistemic-runtime/src/allocation-contracts";
import { putAllocationResource } from "../../packages/private-equity/src/allocation-store";
import { workforceActorSchema } from "../../packages/workforce/src/execution-program/schema";
import { intakeWorkforceExecution } from "../../packages/orchestration/src/workforce-execution/runtime";
import { runWorkforceExecutionJob } from "../../packages/orchestration/src/workforce-execution/worker";
import { JobQueue } from "../../apps/worker/src/queue";
import { GET as workforceRead } from "../../apps/api/app/api/workforce/execution-programs/[id]/route";
import { POST as workforceAction } from "../../apps/api/app/api/workforce/execution-programs/[id]/actions/route";
import { economicHash } from "../../packages/epistemic-runtime/src/economic-attribution";
import * as programme from "../../packages/private-equity/src/enterprise-field-programme";
import { registerEnterpriseFieldTestMandate, appendEnterpriseFieldTestEntry, reconcileEnterpriseFieldTestLedger,
  readEnterpriseFieldTestValue }
  from "../../packages/private-equity/src/enterprise-field-test-ledger";
import type { FinanceProjectionV1 } from "../../packages/shared-types/src/finance-projection-v1";
import { randomUUID } from "node:crypto";
import { resolve } from "node:path";
import { mkdir, writeFile } from "node:fs/promises";
import { createNativeOwnerDatabase } from "../../scripts/s7/native-owner-database.mjs";
import { installVerticalFixtureSeam } from "../vertical-fixture-seam";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { closePool, receiveWork, withTenantTransaction } from "@finnor/db";
import { ownedHttp } from "../../scripts/v5/owned-http.mts";
import { economicFixture } from "../../scripts/s7/economic-fixtures.mts";
import { GET } from "../../apps/api/app/api/works/[id]/route";
import { readCapabilityEconomicExperience } from "../../packages/capability-evolution/src/experience";
import { assessEconomicAttribution } from "../../packages/epistemic-runtime/src/economic-attribution";
import { economicAssessmentKnowledgeCut, economicHistoryHasNewNotices, economicHistoryManifest,
  listStoredEconomicHistory, persistEconomicRecord, persistEconomicRecordTx,
  type EconomicRecordInput } from "../../packages/private-equity/src/economic-store";
import { readEnterpriseEconomicLearningAssessment as learn, reconcileEnterpriseEconomicAggregate as aggregate }
  from "../../packages/private-equity/src/enterprise-economic-consumers";

describe("private mandate finance at a committed Work cut", () => {
  let fixture: Awaited<ReturnType<typeof createNativeOwnerDatabase>>;
  let admin: typeof fixture.admin;
  const tenantId = randomUUID(), owner = randomUUID(), reviewer = randomUUID(), peer = randomUUID(), recipient = randomUUID();
  const auth = { tenantId, userId: owner, employeeId: owner, role: "owner" as const };
  const ctx = { auth };
  let http: Awaited<ReturnType<typeof ownedHttp>>;
  beforeAll(async () => {
    // CI runs every assertion. Give the worker its own queue and never consume a shared job.
    for (const key of ["NODE_ENV","AUTH_DEV_BYPASS","SECRETS_PROVIDER","FINNOR_TEST_MANAGED_EXTENSIONS",
      "LOG_LEVEL","FINNOR_CAPABILITY_WORKER_DATABASE_URL","DATABASE_URL"]) vi.stubEnv(key,process.env[key]);
    await closePool();
    fixture = await createNativeOwnerDatabase();
    admin = fixture.admin;
    vi.stubEnv("DATABASE_URL",fixture.appUrl);
    vi.stubEnv("AUTH_DEV_BYPASS","0");
    const setup = new URL(fixture.appUrl);
    if (!admin.user || !admin.password) throw new Error("Disposable fixture initialization failed");
    setup.username = admin.user;
    setup.password = admin.password;
    await installVerticalFixtureSeam(setup.href);
    await admin.query("INSERT INTO finnor_os.tenants(id,name) VALUES($1,'Controlled finance test')", [tenantId]);
    for (const id of [owner, reviewer, peer, recipient]) {
      await admin.query("INSERT INTO finnor_os.users(id,tenant_id,email,role) VALUES($1,$2,$3,$4)",
        [id, tenantId, id + "@example.test", id === reviewer || id === recipient ? "participant" : "owner"]);
    }
    for (const name of ["AUTH_DEV_BYPASS","SUPABASE_URL","SUPABASE_SERVICE_ROLE_KEY","RATE_LIMIT_PER_MINUTE","RATE_LIMIT_IP_PER_MINUTE"])
      vi.stubEnv(name, process.env[name]);
    vi.stubEnv("FINNOR_AUTH_PROVIDER","supabase");
    http = await ownedHttp(resolve(import.meta.dirname, "../../.."), admin);
  },120000);
  afterEach(() => vi.restoreAllMocks());
  afterAll(async () => {
    try { await http?.close(); }
    finally { try { await fixture?.stop(); } finally { vi.unstubAllEnvs(); } }
  },30000);

  async function get(id: string, actor = owner, query = "view=mandate", signal?: AbortSignal) {
    return GET(new Request(http.origin + "/api/works/" + id + "?" + query,
      { signal, headers: { authorization: "Bearer " + await http.issue(actor) } }), { params: Promise.resolve({ id }) });
  }
  const create = () => receiveWork({ tenantId, userId: owner, channel: "console", instruction: "Restricted example " + randomUUID() });

  // The mandate selector must never return the unrestricted default response.
  it("never falls through to the general Work payload for a missing or ambiguous mandate", async () => {
    const { workId } = await create();
    for (const query of ["view=mandate", "view=desk&view=mandate", "view=mandate&assessmentId=foreign"]) {
      const answer = await get(workId, owner, query);
      expect(answer.status).toBe(404);
      expect(answer.headers.get("cache-control")).toContain("no-store");
      expect(await answer.json()).toEqual({ error: "Work not found" });
    }
  });

  // A real correction is uncommitted during the original read. No test clock or modified SQL timestamps.
  it("withdraws direct and aggregate learning on a newly visible equal-time correction only for its own origin", async () => {
    const fixture = economicFixture(4, 5, 3).input;
    const common = { rightsRef: "generated", horizon: "H1", uncertainty: "GENERATED", validAt: fixture.lookAt } as const;
    const save = async (input: Pick<EconomicRecordInput, "kind" | "payload" | "estimandId">) =>
      (await persistEconomicRecord(ctx, { ...common, ...input, idempotencyKey: randomUUID() })).record;
    const start = () => save({ kind: "PREREGISTRATION", payload: { estimand: fixture.estimand, fixture: randomUUID() } });
    const a = await start(), b = await start();
    const [cutA, cutB] = await withTenantTransaction(tenantId, { userId: owner }, async (_, c) => {
      const { record } = await persistEconomicRecordTx(ctx, { ...common, kind: "CORRECTION", estimandId: a.ref.id,
        payload: { reason: "Reopen comparator" }, idempotencyKey: randomUUID() }, c);
      const reads = await Promise.all([a,b].map(origin => listStoredEconomicHistory(ctx, origin.ref.id, record.knowledgeAt)));
      expect(reads[0]!.complete).toBe(true);
      expect(reads[0]!.records.some(row => row.ref.id === record.ref.id)).toBe(false);
      return reads.map(economicHistoryManifest);
    });
    const assessment = assessEconomicAttribution(fixture);
    const make = (estimandId: string, nativeHistory: typeof cutA) => save({ kind: "ASSESSMENT", estimandId,
      payload: { assessment, inputs: fixture, nativeHistory } });
    const x = await make(a.ref.id, cutA), y = await make(b.ref.id, cutB);
    const current = await listStoredEconomicHistory(ctx, a.ref.id);
    expect(current.records.find(r => r.kind === "CORRECTION")?.knowledgeAt).toBe(cutA!.knowledgeAt);
    const group = (id: string) => aggregate(ctx, { level: "COMPANY", assessmentIds: [id],
      ownerBoundaryRef: fixture.estimand.ownerBoundaryRef, idempotencyKey: randomUUID() });
    const ax = await group(x.ref.id), by = await group(y.ref.id);
    const qualifications = await Promise.all([x, ax.record, y, by.record].map(async r =>
      (await learn(ctx, { assessmentId: r.ref.id })).qualification));
    expect(qualifications).toEqual(["NEW_ECONOMIC_NOTICES_REQUIRE_REASSESSMENT","NEW_ECONOMIC_NOTICES_REQUIRE_REASSESSMENT",
      "OWNER_VERSIONED_QUALIFICATION_ONLY","OWNER_VERSIONED_QUALIFICATION_ONLY"]);
    expect(ax.record.payload.observedOwnerWealth).toBeNull();
    expect(by.record.payload.observedOwnerWealth).not.toBeNull();
    const extra = await start();
    const z = await make(extra.ref.id,economicHistoryManifest(await listStoredEconomicHistory(ctx,extra.ref.id)));
    const overlapping = {level:"COMPANY" as const,assessmentIds:[y.ref.id,z.ref.id],
      ownerBoundaryRef:fixture.estimand.ownerBoundaryRef,idempotencyKey:randomUUID()};
    const withheld = await aggregate(ctx,overlapping);
    expect(withheld.record.payload.overlappingItemIds).not.toHaveLength(0);
    expect(withheld.record.payload.observedOwnerWealth).toBeNull();
    expect(withheld.record.payload.aggregateCausalCreditIdentified).toBe(false);
    await expect(aggregate(ctx,{...overlapping,idempotencyKey:randomUUID(),jointAssessmentId:y.ref.id}))
      .rejects.toThrow("JOINT_ASSESSMENT_MUST_BE_DISTINCT_FROM_COMPONENTS");
  });

  // Regression property
  it("withdraws a benchmark on an unseen equal-time cost and keeps the cost in the independently refreshed cut", async () => {
    const input = economicFixture(4,5,3).input;
    const common = {rightsRef:"controlled",horizon:"H1" as const,validAt:input.lookAt,uncertainty:"GENERATED"};
    const subject = (await persistEconomicRecord(ctx,{...common,kind:"PREREGISTRATION",idempotencyKey:randomUUID(),
      payload:{estimand:input.estimand}})).record;
    const estimandId = subject.ref.id;
    const first = await withTenantTransaction(tenantId,{userId:owner},async (_,client) => {
      const row = (await persistEconomicRecordTx(ctx,{...common,kind:"COST",estimandId,idempotencyKey:randomUUID(),
        payload:{costId:"unseen",minor:"15001"}},client)).record;
      const history = await listStoredEconomicHistory(ctx,estimandId,row.knowledgeAt);
      expect(history.records.some(v=>v.ref.id===row.ref.id)).toBe(false);
      return economicHistoryManifest(history);
    });
    const score = async (nativeHistory: typeof first) => (await persistEconomicRecord(ctx,{...common,kind:"ASSESSMENT",
      estimandId,idempotencyKey:randomUUID(),payload:{nativeHistory,assessment:assessEconomicAttribution(input),inputs:input}})).record;
    const old = await score(first);
    const latest = await listStoredEconomicHistory(ctx,estimandId);
    expect(latest.records.find(v=>v.kind==="COST")?.knowledgeAt).toBe(first.knowledgeAt);
    // This is the pinned benchmark's actual call shape.
    expect(economicHistoryHasNewNotices(latest,economicAssessmentKnowledgeCut(old))).toBe(true);
    const current = await score(economicHistoryManifest(latest));
    expect(economicHistoryHasNewNotices(latest,economicAssessmentKnowledgeCut(current))).toBe(false);
    const group = {level:"COMPANY" as const,ownerBoundaryRef:input.estimand.ownerBoundaryRef,
      assessmentIds:[current.ref.id],idempotencyKey:randomUUID()};
    const valid = await aggregate(ctx,group);
    expect(valid.record.payload.observedOwnerWealth).not.toBeNull();
    await persistEconomicRecord(ctx,{...common,kind:"CORRECTION",estimandId,idempotencyKey:randomUUID(),
      validAt:new Date(Date.parse(input.lookAt)-86400000).toISOString(),payload:{reason:"backdated correction"}});
    expect((await learn(ctx,{assessmentId:valid.record.ref.id})).learningEligibility).toBe("WITHDRAWN");
    await expect(aggregate(ctx,group)).rejects.toThrow("AGGREGATE_REASSESSMENT_REQUIRED");
  });

  const ref = (source: string, id: string) => ({ owner: source, id, version: "1", contentDigest: economicHash(id) });
  const journal = ref("FINANCIAL_SOURCE", "destination");
  const date = (offset = 0) => new Date(Date.now() + offset).toISOString();

  async function enroll(work: {workId: string; workInputId: string}, company = "Atlas", booked = "150000", unwind = "-20000") {
    const start = date(1200), deadline = date(3600000), end = new Date(start);
    end.setUTCFullYear(end.getUTCFullYear()+1);
    const mandate = {
      schema: "finnor.field-test-mandate.v1", version: "s7-field-test-net-profit-v1", semanticOwner: "S7",
      key: randomUUID(), episodeId: work.workInputId, reportingEntityId: company, reportingEntityRef: ref("BUSINESS_OWNER", company),
      accountingBasis: "controlled", currency: "USD", annualRevenueBaseline: "100000000", targetAdditionalNetProfit: "1000000000",
      periodStartAt: start, periodEndAt: end.toISOString(),
      horizonMonths: 12, registeredAt: date(-1000), rightsGrantRef: ref("BUSINESS_OWNER", "rights"),
      comparatorProtocolRef: ref("INDEPENDENT_VALUER","ordinary"), eligiblePopulationRef: ref("BUSINESS_OWNER","roster"),
      counterfactualMethod: "DESIGN_BASED_CLUSTER_CONTROL", independentFinanceReviewerRef: ref("FINANCIAL_SOURCE",peer),
      independentCausalReviewerRef: ref("INDEPENDENT_VALUER",reviewer),
      excludedGainCategories: ["MARKET_GAIN","UNRELATED_ACQUISITION_GAIN"], correctionOf: null,
      priceLeakagePilot: {contractFamilyRef: ref("BUSINESS_OWNER","contract"), eligibilityRuleRef: ref("BUSINESS_OWNER","eligibility"),
        decisionRuleRef: ref("BUSINESS_OWNER","decision"), ledgerDestinationRef: journal,
        sourceIssuers: [{owner:"BUSINESS_OWNER",principalId:owner},{owner:"FINANCIAL_SOURCE",principalId:peer},
          {owner:"INDEPENDENT_VALUER",principalId:reviewer},{owner:"CONTROL_SOURCE",principalId:recipient}], shadowUntil:start,reversalWindowDays:30,
        eligibleLines:[{interventionId:"a",invoiceLineId:"A",clusterId:"one",arm:"FINNOR",deadline},
          {interventionId:"b",invoiceLineId:"refused",clusterId:"two",arm:"CONTROL",deadline}]},
    };
    const registration = await registerEnterpriseFieldTestMandate(ctx,{mandate,rightsRef:"generated"});
    const mandateRecordId = registration.ref.id;
    const enter = async (credit = false, entity = company, lineId = credit ? "credit" : "line-A",
      canonicalObjectId = work.workId + ":" + lineId) => {
      const at = date();
      const amount = credit ? unwind : booked;
      const request = {mandateRecordId,entryKind:"ACCOUNTING_LINE" as const,validAt:at,idempotencyKey:randomUUID(),
        entry:{lineId,canonicalObjectId,interventionId:"a",reportingEntityId:entity,currency:"USD",
          accrualAt:at,periodCloseAt:at,recognitionClass:"REALIZED_OPERATING_REVENUE",amount:{lower:amount,upper:amount},
          costCategory:null,sourceRef:ref("FINANCIAL_SOURCE","source:"+lineId),
          controllerSignoffRef:ref("FINANCIAL_SOURCE","controller:"+lineId),supersedesLineId:null,
          priceLeakageBasis:{kind:credit ? "REVERSAL" : "POSTING",destinationRef:journal,reversesLineId:credit ? "line-A":null}}};
      const row = await appendEnterpriseFieldTestEntry(ctx, request);
      expect((await appendEnterpriseFieldTestEntry(ctx,request)).ref).toEqual(row.ref);
      return row.ref.id;
    };
    await new Promise(resolve => setTimeout(resolve, Math.max(0, Date.parse(start)-Date.now()+5)));
    return {enter,mandateRecordId, ...work};
  }

  async function read(id: string): Promise<FinanceProjectionV1> {
    const res = await get(id);
    const body = await res.json();
    expect(res.status,JSON.stringify(body)).toBe(200);
    expect(res.headers.get("cache-control")).toContain("no-store");
    return body.finance;
  }

  // Only the missing 02 input is supplied. Signed ingress, Work, W2 and S7 remain native.
  function operating() {
    type Cut = programme.FinanceOperatingCut;
    const evidence: { [K in 'grossReceipt'|'service'|'comparison']: NonNullable<Cut[K]> } &
      Pick<Cut,'cashBasis'> = {
      grossReceipt:{ref:"bank",minor:"15000000",appliedMinor:null},
      service:{unitId:"A",activationRef:"activation",acceptanceRef:"acceptance",controllerRef:"controller:line-A",
        contractRef:"contract",policy:"controlled",postingRef:"",adjustmentRef:null as string | null},
      comparison:{ordinaryRef:"ordinary",ordinaryMinor:"5000000",reviewerId:reviewer,roster:["A","refused"],
        expenses:[{ref:"case",minor:"1200000"}],costsComplete:true,controlComplete:true,exclusiveUnit:true,
        alternative:{ref:"selected-only",ordinaryMinor:"3000000",roster:["A"]}},
    };
    const observed = new Map<string,string>(), expiresAt = date(60000);
    const cut = (scope: programme.FinanceOperatingScope) => {
      const cutDigest = economicHash([scope,evidence]);
      const knowledgeAt = observed.get(cutDigest) ?? date();
      observed.set(cutDigest,knowledgeAt);
      return {scope, knowledgeAt, expiresAt, cutDigest, ...structuredClone(evidence)};
    };
    const reader = vi.spyOn(programme,"readFinanceOperatingCut").mockImplementation(async (_,scope) => cut(scope));
    return {evidence, reader, cut};
  }

  it("restricts the signed view, keeps the gate open, and isolates a single original-period credit",async () => {
    const {workId,enter} = await enroll(await create());
    expect(await read(workId)).toMatchObject({gate:"OPEN",modeledChange:null,grossReceipt:null,releaseAuthorityGranted:false});
    const denied = [];
    for (const actor of [peer,reviewer]) {
      const res = await get(workId,actor);
      expect(res.status).toBe(404);
      const body = await res.text();
      expect(body).not.toMatch(/Atlas|journal|finance|mandateRef/);
      denied.push({actor:actor === peer ? "other owner":"assigned role without owner access",
        status:res.status,cache:res.headers.get("cache-control"),body:JSON.parse(body)});
    }
    const {evidence} = operating();
    expect(await read(workId)).toMatchObject({grossReceipt:{minor:"15000000"},earnedService:null,modeledChange:null});
    evidence.service.postingRef = await enter();
    const first = await read(workId);
    expect(first).toMatchObject({earnedService:{minor:"15000000"},modeledChange:{minor:"8800000"},additionalNet:null,
      appliedCash:null,incrementalCash:null,ownerDistribution:null,independentlyVerifiedProfit:null,gate:"OPEN"});
    evidence.service.adjustmentRef = await enter(true);
    const revised = await read(workId);
    expect(revised.revision).not.toBe(first.revision);
    expect(revised.journal[0]).toEqual(first.journal[0]);
    expect(revised.journal.map(row => row.amount.minor)).toEqual(["15000000","-2000000"]);
    expect(revised).toMatchObject({modeledChange:{minor:"6800000"},grossReceipt:first.grossReceipt,
      supersession:{predecessor:first.journal[0]!.ref.id},earnedService:{minor:"13000000"},appliedCash:null});
    expect((await read(workId)).supersession).toEqual(revised.supersession);
    expect(revised).toMatchObject({bridge:{ordinary:{minor:"5000000"},expenseTotal:{minor:"1200000"},
      alternative:{change:{minor:"8800000"},difference:{minor:"2000000"},omittedUnits:1,selection:"SELECTED_SUBSET"}},
      modeledBasis:"SERVICE_PRETAX",objective:{kind:"ADDITIONAL_NET_PROFIT",target:{minor:"100000000000"},
        illustrativeGap:null,qualifiedGap:null},
      attribution:{lower:null,status:"UNIDENTIFIED"}});
    expect(revised.reasons).toContain("ALTERNATIVE_EXCLUDES_REGISTERED_UNITS");
    expect(revised.reasons).toContain("PRETAX_MODEL_CANNOT_MEASURE_NET_TARGET");
    expect(first.modeledChange?.minor).toBe("8800000");
    // Capture the actual signed handler replies without bearer tokens, tenant
    // identifiers or private citations. This export is test-only and opt-in.
    const directory = process.env.FINNOR_TEST_EVIDENCE_DIR;
    if (directory) {
      const reply = await get(workId);
      const {finance} = await reply.json();
      expect(reply.status).toBe(200);
      expect(finance.revision).toEqual(revised.revision);
      const {revision,comparison,phase,modeledBasis,modeledChange,grossReceipt,appliedCash,additionalNet,
        independentlyVerifiedProfit,incrementalCash,ownerDistribution,learningEligibility,gate,
        trainingAuthorityGranted,executionAuthorityGranted,releaseAuthorityGranted} = finance;
      await mkdir(directory,{recursive:true});
      await writeFile(resolve(directory,"signed-finance.json"),JSON.stringify({
        scope:"Generated signatures, native Work handler and PostgreSQL. Only the operating input is simulated.",
        request:"GET /api/works/{sameWorkId}?view=mandate",denied,
        owner:{status:reply.status,cache:reply.headers.get("cache-control"),revision,comparison,phase,
          modeledBasis,modeledChange,grossReceipt,appliedCash,additionalNet,independentlyVerifiedProfit,
          incrementalCash,ownerDistribution,learningEligibility,gate,trainingAuthorityGranted,
          executionAuthorityGranted,releaseAuthorityGranted},
      },null,2)+"\n",{mode:0o600});
    }
  });

  // Generated non-production directory and budget, following the native W2 recovery fixture.
  async function assignmentProgram() {
    const workId = randomUUID(), sourceIds: string[] = [], role = randomUUID();
    const start = Date.now(), iso = (ms=0) => new Date(start+ms).toISOString(), expires = iso(3600000);
    for (const id of [owner, reviewer, peer, recipient])
      await admin.query("INSERT INTO finnor_os.employee_actor_profiles(tenant_id,principal_id,actor_kind) VALUES($1,$2,$3)",
        [tenantId,id,id === reviewer || id === recipient ? "HUMAN":"SERVICE"]);
    await admin.query("INSERT INTO finnor_os.employee_roles(id,tenant_id,key,name) VALUES($1,$2,'fixture','Participant')",[role,tenantId]);
    for (const userId of [reviewer,recipient]) await admin.query(`INSERT INTO finnor_os.employee_role_assignments(tenant_id,employee_id,role_id,resource_scope)
      VALUES($1,$2,$3,'{"kind":"tenant"}'::jsonb)`,[tenantId,userId,role]);
    for (const capability of ["query:work","action:workforce_assign_contract","action:workforce_respond_contract"])
      await admin.query(`INSERT INTO finnor_os.role_authority_grants(tenant_id,role_id,capability,resource_type,effect,max_risk)
        VALUES($1,$2,$3,'*','allow','low')`,[tenantId,role,capability]);
    for (const id of [owner,reviewer,peer,recipient]) {
      const human = id === reviewer || id === recipient;
      const actor = workforceActorSchema.parse({id,tenantId,identityRef:ref("identity",id),
        kind:human ? "INTERNAL_HUMAN":"COMPUTATIONAL_CELL",status:"CURRENT",
        capabilities:[{skill:id === reviewer ? "finance-review":id === recipient ? "finance-reassessment":"analysis",scope:"Atlas",evidenceRef:ref("S1","skill:"+id),
          certainty:"OBSERVED",validUntil:expires}],
        availability:{kind:"OBSERVED",ref:ref("S1","schedule:"+id),validUntil:expires,
          slots:[{startAt:iso(-60000),endAt:expires,capacity:"1",committed:"0"}],maxConcurrent:1,
          humanLimits:human ? {kind:"OBSERVED",maxEffortSeconds:"100",alreadyCommittedSeconds:"0",
            fatigue:"WITHIN_LIMIT",ref:ref("S1","controlled-limits")} : {kind:"NOT_HUMAN"}}});
      const snapshot = {schema:"finnor.workforce-actor-evidence.v1",canonical:{kind:"USER",id,principalId:id},actor,
        qualification:"AUTHORIZED_SOURCE_ASSERTION_NOT_PROTECTED_QUALIFICATION"};
      await withTenantTransaction(tenantId,{userId:owner},async (_,c) => {
        const db = transactionDb(c), source = await createEvidenceSourceTx(db,tenantId,{
          sourceKey:"controlled:"+id,sourceType:"workforce_actor_evidence",title:"Generated assignment test"});
        await appendEvidenceVersionTx(db,tenantId,source.id,{content:JSON.stringify(snapshot),snapshot});
        sourceIds.push(source.id);
      });
    }
    const rights = (await admin.query("SELECT revision FROM finnor_os.authority_states WHERE tenant_id=$1",[tenantId])).rows[0].revision;
    const horizon = {startAt:iso(-60000),periodMs:3600000,periods:1};
    const resource = await putAllocationResource(ctx,parseAllocationResource({
      schema:"finnor.allocation-resource.v1",resourceId:"operations",resourceClass:"COMPUTE",tenantId,
      ownerRef:ref("BUSINESS_OWNER",owner),legalEntityRef:ref("S1",tenantId),scopeRef:ref("BUSINESS_OWNER",owner),
      permittedRoots:[{entityType:"work",entityId:workId}],rightsRef:`authority:${tenantId}:${rights}`,
      unit:"workforce-operation",currency:null,kind:"CUMULATIVE_EXPENDITURE",horizon,sourceRef:ref("BUSINESS_OWNER","capacity"),
      asOf:iso(),knowledgeAt:iso(),validUntil:expires,beliefPins:[],
      availability:[0,1].map(() => ({amount:"10",basis:"REPORTED_AVAILABLE"})),
      existingUse:["0","0"],safetyMargin:"0",covenants:[],revoked:false,qualification:"AUTHENTICATED_OWNER_ASSERTION_UNADMITTED",
    }),null);
    const demand = (quantity: string) => ({resourceId:resource.resourceId,unit:resource.unit,kind:resource.kind,
      horizon,quantities:[quantity,"0"],minimumQuantities:["0","0"]});
    const dataScopes = ["work:self"], purposes = ["finance-review"];
    const ceiling = {capabilities:["query:work"],dataScopes,purposes:[...purposes,"finance-reassessment"],effects:[],validFrom:iso(-60000),
      validUntil:expires,allowSubdelegation:false};
    const original = {schema:"finnor.workforce-original-outcome.v1",sourceClass:"CONTROLLED_ACTOR_RECORDS",actorSourceIds:sourceIds,
      resources:{resourceRefs:[resource.ref],schedules:[{resourceId:resource.resourceId,quantities:["10","0"]}]},
      outcome:{deadline:expires,ceiling,resourceLimits:[demand("10")],
        criteria:[{id:"criterion",checkerActorId:peer,evidenceCustodianActorId:owner,acceptance:{kind:"EXACT_JSON",expected:"review"}}],
        tasks:[{id:"finance-line:line-A",parentTaskId:null,dependsOn:[],returnTo:[],delegatorActorId:owner,criterionId:"criterion",
          requiredCapabilities:[{skill:"finance-review",scope:"Atlas"}],allowedActorKinds:["INTERNAL_HUMAN"],
          assignmentMode:"INTERNAL_AUTHORIZED",ceiling,terms:{revision:1,deliverable:"Review ordinary basis",
            compensation:{value:"0",unit:"USD"},subdelegation:false,expiresAt:expires},
          dueAt:expires,slot:{startAt:iso(-60000),endAt:expires},effortSeconds:"1",demand:[demand("1")],
          context:{dataScopes,purposes,includesCredentials:false},effectId:null}]},
      operations:[{taskId:"finance-line:line-A",computation:{kind:"PARTICIPANT_INPUT",prompt:"Check the comparison"}}]};
    // A separately assigned controller cannot use the original reviewer’s authority.
    const task = original.outcome.tasks[0]!;
    original.outcome.criteria.push({...original.outcome.criteria[0]!,id:"collect-check"});
    original.outcome.tasks.push({...task,id:"finance-reassessment:line-A",criterionId:"collect-check",
      context:{...task.context,purposes:["finance-reassessment"]},requiredCapabilities:[{skill:"finance-reassessment",scope:"Atlas"}],
      terms:{...task.terms,deliverable:"Check the new independent comparison evidence"}});
    original.operations.push({taskId:"finance-reassessment:line-A",computation:{kind:"PARTICIPANT_INPUT",prompt:"Collect documentation"}});
    const accepted = await intakeWorkforceExecution(auth,{workId,idempotencyKey:randomUUID(),original});
    const id = accepted.id;
    const jobId = (await admin.query("SELECT job_id FROM finnor_os.w2_programs WHERE tenant_id=$1 AND id=$2",[tenantId,id])).rows[0].job_id;
    const db = process.env.DATABASE_URL!;
    const worker = new URL(fixture.workerUrl);
    expect([worker.hostname,worker.port,worker.pathname,worker.username]).toEqual(
      ["127.0.0.1",new URL(db).port,new URL(db).pathname,"finnor_worker"]);
    // One fresh disposable database, one eligible W2 job. No global worker loop.
    expect(worker.port).toBe(String(fixture.port));
    expect(db).toBe(fixture.appUrl);
    const ready = await admin.query("SELECT id FROM finnor_os.jobs WHERE type='run_workforce_execution_v1' AND status='queued'");
    expect(ready.rows).toEqual([{id:jobId}]);
    await closePool();
    try {
      vi.stubEnv("DATABASE_URL",worker.href);
      const queue = new JobQueue(randomUUID(),60,null);
      let error: unknown;
      queue.register("run_workforce_execution_v1",async (payload,execution) => {
        try {
          expect(payload).toMatchObject({tenantId,principalId:owner,programId:id,phase:"COMPILE"});
          expect(execution?.jobId).toBe(jobId);
          await runWorkforceExecutionJob(payload,execution);
        }
        catch (e) { error=e; throw e; }
      },PRODUCTION_JOB_CONTRACTS.run_workforce_execution_v1);
      await queue.tick(new AbortController().signal);
      if (error) throw error;
    } finally {
      await closePool();
      vi.stubEnv("DATABASE_URL",db);
    }
    const result = (await admin.query("SELECT status,last_error,program IS NOT NULL AS compiled FROM finnor_os.w2_programs WHERE id=$1",[id])).rows[0];
    expect(result,JSON.stringify(result)).toMatchObject({compiled:true});
    const path = http.origin + "/api/workforce/execution-programs/" + id;
    const options = {params:Promise.resolve({id})};
    const headers = async (actor: string) => ({authorization:"Bearer " + await http.issue(actor),"content-type":"application/json"});
    const view = async (actor=reviewer) => {
      const reply = await workforceRead(new Request(path,{headers:await headers(actor)}),options);
      const body = await reply.json();
      expect(reply.status,JSON.stringify(body)).toEqual(200);
      return body;
    };
    const post = async (body: unknown, actor=reviewer) => workforceAction(new Request(path+"/actions",
      {method:"POST",headers:await headers(actor),body:JSON.stringify(body)}),options);
    return {workId,workInputId:accepted.workInputId,view,post,id};
  }

  it("holds only the cited claim on a signed independent return with the protected writer offline",async () => {
    const program = await assignmentProgram();
    const {enter,workId,mandateRecordId} = await enroll(program);
    const {evidence,reader} = operating();
    evidence.service.postingRef = await enter();
    const own = await program.view(recipient);
    expect(own.assignments).toHaveLength(1);
    const assigned = own.assignments[0].assignment;
    const collection = {assignmentId:assigned.id,termsRevision:assigned.terms.revision,termsDigest:assigned.termsDigest};
    const received = await program.post({...collection,action:"ACCEPT",expectedRevision:own.revision,idempotencyKey:randomUUID()},recipient);
    expect(received.status,await received.text()).toBe(200);
    const offer = await program.view();
    expect(offer.assignments).toHaveLength(1);
    const a = offer.assignments[0].assignment;
    const base = {assignmentId:a.id,termsRevision:a.terms.revision,termsDigest:a.termsDigest};
    const accept = await program.post({...base,idempotencyKey:randomUUID(),action:"ACCEPT",expectedRevision:offer.revision});
    expect(accept.status,await accept.text()).toBe(200);
    const accepted = await program.view();
    expect(accepted.financeReviews,JSON.stringify(accepted.availableActions)).toHaveLength(1);
    const challenge = (workRevision: string) => ({...base,idempotencyKey:randomUUID(),action:"RETURN",
      expectedRevision:accepted.revision,reason:"Ordinary comparison omitted refusals",
      financeChallenge:{lineId:"line-A",workRevision,basis:"ORDINARY_COMPARISON",desiredEvidence:"Full ordinary roster"}});
    evidence.service.adjustmentRef = await enter(true);
    const reconcile = (priorReconciliationId?: string) => reconcileEnterpriseFieldTestLedger(ctx,{
      mandateRecordId,asOf:date(),elapsedMonths:0,...(priorReconciliationId ? {priorReconciliationId} : {}),
      intendedActions:[],interventionChanges:[],authorizations:[],executionOutcomes:[],accountingLines:[],
      counterfactuals:[],opportunities:[],restatementNotices:[],allIncrementalCostsBookedOnce:false,idempotencyKey:randomUUID()});
    const assessment = await reconcile();
    const qualified = () => learn(ctx,{assessmentId:assessment.ref.id});
    expect((await qualified()).qualification).toBe("OWNER_VERSIONED_QUALIFICATION_ONLY");
    const historical = await read(workId);
    expect(historical.assessmentRef).toEqual(assessment.ref);
    expect(historical.modeledChange?.minor).toBe("6800000");
    expect((await program.post(challenge(accepted.financeReviews[0].workRevision))).status).toBe(409);
    const valid = challenge((await program.view()).financeReviews[0].workRevision);
    const limited = await program.view(recipient);
    expect(limited.financeReviews).toBeUndefined();
    expect(limited.availableActions[assigned.id]).toContain("RETURN");
    expect((await program.post({...valid,...collection},recipient)).status).toBe(403);
    expect((await program.post(valid,recipient)).status).toBe(404);
    expect((await get(workId,recipient)).status).toBe(404);
    const fake = {...valid,financeChallenge:{...valid.financeChallenge,signer:owner}};
    expect((await program.post(fake)).status).toBe(400);
    expect((await program.post(valid,peer)).status).toBe(403);
    expect((await program.post({...valid,financeChallenge:{...valid.financeChallenge,lineId:"other"}})).status).toBe(403);
    const records = async () => (await listStoredEconomicHistory(ctx,mandateRecordId)).records.map(row => row.ref);
    expect((await program.post({...valid,action:"VERIFY",financeChallenge:undefined})).status).toBe(403);
    expect((await readEnterpriseFieldTestValue(ctx,assessment.ref.id)).status).toBe("AS_RECONCILED");
    const before = await records();
    const response = await program.post(valid);
    expect(response.status,await response.text()).toBe(200);
    expect(await (await program.post(valid)).json()).toMatchObject({semanticReplay:true});
    expect((await program.post({...valid,reason:"Changed request under the same key"})).status).toBe(409);
    expect(await records()).toEqual(before);
    expect(await readEnterpriseFieldTestValue(ctx,assessment.ref.id)).toMatchObject({
      status:"RECONCILIATION_REQUIRED",recognized:null,attributed:null,
    });
    expect(await qualified()).toMatchObject({assessment:null,qualification:"NEW_ECONOMIC_NOTICES_REQUIRE_REASSESSMENT",
      learningEligibility:"WITHDRAWN",estimatorPromotionGranted:false});
    const result = await read(workId);
    expect((await read(workId)).supersession).toEqual(result.supersession);
    expect(result).toMatchObject({comparison:"WITHDRAWN",journal:historical.journal,grossReceipt:historical.grossReceipt,
      modeledChange:null,learningEligibility:"WITHDRAWN",supersession:{reason:"FINANCE_COMPARISON_CHALLENGED"},gate:"OPEN"});
    expect(result.revision).not.toBe(historical.revision);
    expect(result).toMatchObject({bridge:null,modeledCashChange:null,objective:{illustrativeGap:null},
      dispute:{status:"HELD",reason:valid.reason,requestedEvidence:valid.financeChallenge.desiredEvidence}});
    for (const query of ["","view=desk","view=desk&history=decision"]) {
      const delivery = await get(workId,owner,query);
      const page = await delivery.json();
      expect(delivery.status,query + " " + JSON.stringify(page.error)).toBe(200);
      expect(delivery.headers.get("cache-control")).toContain("no-store");
      expect(page.work.financeStatus,query).toMatchObject({phase:"held",comparison:"WITHDRAWN",
        learningEligibility:"WITHDRAWN",executionAuthorityGranted:false,releaseAuthorityGranted:false});
      expect(JSON.stringify(page.work.financeStatus)).not.toMatch(/6800000|5500000|journal|line-A|refusals/);
    }
    const stored = await admin.query(`SELECT body->'financeChallenge' AS citation FROM finnor_os.w2_events
      WHERE tenant_id=$1 AND program_id=$2 AND kind='STATUS_OBSERVATION' AND body ? 'financeChallenge'`,[tenantId,program.id]);
    expect(stored.rows).toHaveLength(1);
    const wakes = async () => (await admin.query(`SELECT source_event_id,resource_id,correlation_id,payload,instruction_eligible
      FROM finnor_os.integration_events WHERE tenant_id=$1 AND work_id=$2 AND source='mandate_finance'
      AND event_type='finance.recheck_required' ORDER BY source_event_id`,[tenantId,workId])).rows;
    const heldEvents = await wakes();
    expect(heldEvents.map(row=>row.source_event_id)).toEqual([
      ...historical.journal.map(row=>row.ref.contentDigest),assessment.ref.contentDigest,result.dispute!.key].sort());
    for (const event of heldEvents) expect(event).toMatchObject({resource_id:workId,correlation_id:program.workInputId,
      payload:{executionAuthorityGranted:false},instruction_eligible:false});
    expect(JSON.stringify(heldEvents)).not.toMatch(/Atlas|refusals|ordinary|6800000|line-A/i);
    expect(stored.rows[0].citation).toMatchObject({...valid.financeChallenge,signer:reviewer,mandateId:mandateRecordId,
      lineRef:evidence.service.postingRef,reason:valid.reason,workId});
    await expect(learn(ctx,{assessmentId:assessment.ref.id,protectedReadback:true})).rejects.toThrow("ECONOMIC_REASSESSMENT_REQUIRED");
    const experience = {recordRef:assessment.ref,knowledgeCut:date()};
    expect((await readCapabilityEconomicExperience(ctx,{...experience,requireProtected:false})).qualification)
      .toBe("NEW_ECONOMIC_NOTICES_REQUIRE_REASSESSMENT");
    await expect(readCapabilityEconomicExperience(ctx,{...experience,requireProtected:true}))
      .rejects.toThrow("ECONOMIC_REASSESSMENT_REQUIRED");
    // A failed correction cannot erase the outstanding return or the journal.
    await expect(withTenantTransaction(tenantId,{userId:owner},async (_,c) => {
      await persistEconomicRecordTx(ctx,{kind:"CORRECTION",estimandId:mandateRecordId,rightsRef:"generated",
        validAt:date(),idempotencyKey:randomUUID(),horizon:"H1",uncertainty:"GENERATED",payload:{reason:"rollback probe"}},c);
      throw new Error("abort correction");
    })).rejects.toThrow("abort correction");
    expect(await records()).toEqual(before);
    expect(await wakes()).toEqual(heldEvents);
    reader.mockResolvedValueOnce(null);
    expect(await read(workId)).toMatchObject({journal:historical.journal,comparison:"WITHDRAWN",
      supersession:result.supersession,nextStep:"REVIEW_NOTICE",modeledChange:null});
    // Lose the first response and reopen both views from a fresh application pool.
    await closePool();
    expect((await read(workId)).supersession).toEqual(result.supersession);
    const start = await program.post({...collection,action:"START",expectedRevision:(await program.view(recipient)).revision,
      idempotencyKey:randomUUID()},recipient);
    expect(start.status,await start.text()).toBe(200);
    expect((await program.view(recipient)).financeReassessments).toBeUndefined();
    const successor = await reconcile(assessment.ref.id);
    expect((await read(workId)).modeledChange).toBeNull();
    const assignedReview = await program.view(recipient);
    expect(assignedReview.financeReassessments).toHaveLength(1);
    expect(assignedReview.financeReviews).toBeUndefined();
    const {workRevision,lineId,challengeKey} = assignedReview.financeReassessments[0];
    evidence.comparison.ordinaryMinor = "5500000";
    const comparisonDigest = economicHash({assessmentId:successor.ref.id,challengeKey,
      comparison:evidence.comparison,service:evidence.service});
    const responseBody = {...collection,idempotencyKey:randomUUID(),action:"DELIVER",expectedRevision:assignedReview.revision,
      value:"REVIEWED_COMPARISON",financeReassessment:{workRevision,lineId,challengeKey,comparisonDigest}};
    expect((await program.post(responseBody,reviewer)).status).toBe(404);
    expect((await program.post({...responseBody,financeReassessment:{...responseBody.financeReassessment,
      challengeKey:"f".repeat(64)}},recipient)).status).toBe(409);
    const submitted = await program.post(responseBody,recipient);
    expect(submitted.status,await submitted.text()).toBe(200);
    expect(await (await program.post(responseBody,recipient)).json()).toMatchObject({semanticReplay:true});
    const next = await read(workId);
    expect(next).toMatchObject({journal:historical.journal,assessmentRef:successor.ref,modeledChange:{minor:"6300000"},
      learningEligibility:"UNVERIFIED",independentlyVerifiedProfit:null,gate:"OPEN",
      supersession:{reason:"INDEPENDENT_COMPARISON_REVIEWED"}});
    expect((await qualified()).learningEligibility).toBe("WITHDRAWN");
    expect((await learn(ctx,{assessmentId:successor.ref.id})).learningEligibility).toBe("UNVERIFIED");
    await expect(readCapabilityEconomicExperience(ctx,{recordRef:successor.ref,knowledgeCut:date(),requireProtected:true}))
      .rejects.toThrow("INDEPENDENT_FIELD_EVIDENCE_REQUIRED");
    expect((await readEnterpriseFieldTestValue(ctx,assessment.ref.id)).status).toBe("RECONCILIATION_REQUIRED");
    const delivery = await admin.query(`SELECT body->'financeReassessment' AS decision,
      body->>'authenticatedPrincipal' AS signer FROM finnor_os.w2_events WHERE tenant_id=$1 AND program_id=$2
      AND kind='DELIVERY' AND body ? 'financeReassessment'`,[tenantId,program.id]);
    expect(delivery.rows).toMatchObject([{signer:recipient,decision:{...responseBody.financeReassessment,
      assessmentId:successor.ref.id,mandateId:mandateRecordId}}]);
    expect(await records()).toEqual([...before,successor.ref]);
    expect((await wakes()).map(row=>row.source_event_id)).toEqual([
      ...heldEvents.map(row=>row.source_event_id),successor.ref.contentDigest,next.dispute!.responseKey].sort());
    const status = (state:string) => admin.query("UPDATE finnor_os.users SET status=$3 WHERE tenant_id=$1 AND id=$2",
      [tenantId,recipient,state]);
    try {
      await status("suspended");
      expect(await read(workId)).toMatchObject({comparison:"WITHDRAWN",journal:historical.journal,modeledChange:null});
      expect((await learn(ctx,{assessmentId:successor.ref.id})).learningEligibility).toBe("WITHDRAWN");
    } finally {await status("active");}
    evidence.comparison.ordinaryMinor = "5000000";
    expect((await read(workId)).modeledChange).toBeNull();
    expect((await learn(ctx,{assessmentId:successor.ref.id})).learningEligibility).toBe("WITHDRAWN");
    expect((await readEnterpriseFieldTestValue(ctx,successor.ref.id)).status).toBe("RECONCILIATION_REQUIRED");
  },45000);

  it("keeps absent evidence unknown and distinguishes zero full-year change from a loss",async () => {
    const {workId,enter} = await enroll(await create());
    const posting = await enter();
    const pending = await read(workId);
    expect(pending).toMatchObject({journalQualification:"REPORTED_ONLY",earnedService:null,modeledChange:null});
    expect(pending.reasons).toContain("OPERATING_CUT_UNAVAILABLE");
    const {evidence,reader,cut} = operating();
    evidence.service.postingRef = posting;
    const {comparison,service} = evidence;
    for (const patch of [{acceptanceRef:""},{activationRef:""},{contractRef:"different"},
      {policy:"another"},{controllerRef:"unbound"},{postingRef:"detached"}]) {
      const original = {...service};
      Object.assign(service,patch);
      expect(await read(workId)).toMatchObject({earnedService:null,modeledChange:null,grossReceipt:{minor:"15000000"}});
      Object.assign(service,original);
    }
    for (const patch of [{controlComplete:false},{costsComplete:false},{exclusiveUnit:false},{roster:["A"]},
      {reviewerId:owner},{ordinaryRef:"other"},{expenses:[]},{expenses:[...comparison.expenses,...comparison.expenses]},
      {expenses:[{minor:"12.5",ref:"expense"}]}]) {
      const original = {...comparison};
      Object.assign(comparison,patch);
      expect(await read(workId)).toMatchObject({modeledChange:null,learningEligibility:"WITHDRAWN",gate:"OPEN"});
      Object.assign(comparison,original);
    }
    comparison.ordinaryMinor = "15000000";
    comparison.expenses = [{ref:"audited-zero-incremental-cost",minor:"0"}];
    expect((await read(workId)).modeledChange?.minor).toBe("0");
    comparison.expenses = [{ref:"extra-trip",minor:"10000"}];
    expect((await read(workId)).modeledChange?.minor).toBe("-10000");
    reader.mockImplementationOnce(async (_,scope) => ({...cut(scope),expiresAt:date(-1)}));
    expect((await get(workId)).status).toBe(404);
    reader.mockImplementationOnce(async (_,scope) => ({...cut(scope),knowledgeAt:date(10000)}));
    expect((await get(workId)).status).toBe(404);
    reader.mockImplementationOnce(async (_,scope) => cut(scope)).mockResolvedValueOnce(null);
    expect((await get(workId)).status).toBe(404);
    reader.mockImplementationOnce(async (_,scope) => cut(scope)).mockImplementationOnce(async (_,scope) => cut(scope))
      .mockImplementationOnce(async (_,scope) => ({...cut(scope),comparison:{...comparison,ordinaryMinor:"0"}}));
    expect((await get(workId)).status).toBe(404);
    const cancel = new AbortController();
    reader.mockImplementationOnce(async (_,scope) => {cancel.abort();return cut(scope);});
    const stopped = await get(workId,owner,"view=mandate",cancel.signal);
    expect(stopped.status).toBe(499);
    expect(await stopped.text()).not.toContain("Atlas");
  },30000);

  it("denies cross-company cut replay, competing mandates and ownership loss during a signed read",async () => {
    const [atlas,beacon] = await Promise.all([enroll(await create()),enroll(await create(),"Beacon")]);
    const {reader,cut,evidence} = operating();
    evidence.service.postingRef = await atlas.enter();
    expect((await read(atlas.workId)).modeledChange?.minor).toBe("8800000");
    const atlasScope = reader.mock.calls[0]![1];
    reader.mockImplementationOnce(async () => cut(atlasScope));
    const foreign = await get(beacon.workId);
    expect(foreign.status).toBe(404);
    expect(await foreign.json()).toEqual({error:"Work not found"});
    const shared = await enroll(await create(),"Beacon");
    await shared.enter(false,"Beacon","line-A",atlas.workId+":line-A");
    expect(await read(atlas.workId)).toMatchObject({modeledChange:null,earnedService:null,
      supersession:{reason:"JOURNAL_RECONCILIATION_REQUIRED"}});
    expect((await read(shared.workId)).modeledChange).toBeNull();
    await beacon.enter(false,"Atlas");
    const duplicate = await read(beacon.workId);
    expect(duplicate).toMatchObject({journal:[],modeledChange:null,earnedService:null});
    expect(JSON.stringify(duplicate)).not.toContain("Atlas");
    reader.mockImplementationOnce(async (_,scope) => {
      const revoked = await admin.query("UPDATE finnor_os.works SET current_owner_id=$3 WHERE tenant_id=$1 AND id=$2",
        [tenantId,atlas.workId,peer]);
      expect(revoked.rowCount).toBe(1);
      return cut(scope);
    });
    const denied = await get(atlas.workId);
    expect(denied.status).toBe(404);
    expect(await denied.json()).toEqual({error:"Work not found"});
    await enroll(beacon,"Another");
    expect((await get(beacon.workId)).status).toBe(404);
  },30000);

  it("withdraws both claims to one journal object in the same entity and only those claims", async () => {
    const [first, second, separate] = await Promise.all([enroll(await create()),enroll(await create()),enroll(await create())]);
    const {evidence} = operating();
    const a = await first.enter(), b = await separate.enter();
    const assessment = await reconcileEnterpriseFieldTestLedger(ctx,{
      mandateRecordId:first.mandateRecordId,asOf:date(),elapsedMonths:0,
      intendedActions:[],interventionChanges:[],authorizations:[],executionOutcomes:[],accountingLines:[],
      counterfactuals:[],opportunities:[],restatementNotices:[],allIncrementalCostsBookedOnce:false,idempotencyKey:randomUUID()});
    const learnFirst = () => learn(ctx,{assessmentId:assessment.ref.id});
    const report = async (workId: string, postingRef: string) => {
      evidence.service.postingRef = postingRef;
      return read(workId);
    };
    const before = await report(first.workId,a);
    expect(before.modeledChange?.minor).toBe("8800000");
    expect((await learnFirst()).learningEligibility).toBe("UNVERIFIED");
    const other = await report(separate.workId,b);
    expect(other.modeledChange).toEqual(before.modeledChange);
    // Another registration calls the same posting by a different local name.
    const copy = await second.enter(false,"Atlas","alias",first.workId+":line-A");
    evidence.service.controllerRef = "controller:alias";
    const duplicate = await report(second.workId,copy);
    evidence.service.controllerRef = "controller:line-A";
    const revised = await report(first.workId,a);
    for (const result of [revised,duplicate]) {
      expect.soft(result).toMatchObject({earnedService:null,modeledChange:null,appliedCash:null,
        learningEligibility:"WITHDRAWN",gate:"OPEN"});
      expect(result.journal).toHaveLength(1);
    }
    expect(revised.journal).toEqual(before.journal);
    expect.soft((await readEnterpriseFieldTestValue(ctx,assessment.ref.id)).status).toBe("RECONCILIATION_REQUIRED");
    expect.soft(await learnFirst()).toMatchObject({learningEligibility:"WITHDRAWN",assessment:null});
    expect((await report(separate.workId,b)).modeledChange).toEqual(other.modeledChange);
  },30000);

  it("bounds application by both settled bank cash and the matching open journal balance", async () => {
    const {workId,enter} = await enroll(await create(),"Estuary","600","-150");
    const {evidence} = operating();
    const bank = evidence.grossReceipt;
    Object.assign(bank,{minor:"90000",refundsComplete:true,refunds:[],applicationRef:"posted-to-open-item",
      appliedMinor:"40000",reconciledAdjustmentRef:null});
    const unmatched = await read(workId);
    expect.soft(unmatched).toMatchObject({grossReceipt:{minor:"90000"},netCash:{minor:"90000"},appliedCash:null});
    evidence.service.postingRef = await enter();
    expect((await read(workId)).appliedCash?.minor).toBe("40000");
    const credit = await enter(true);
    evidence.service.adjustmentRef = credit;
    bank.reconciledAdjustmentRef = credit;
    bank.appliedMinor = "45001";
    expect.soft(await read(workId)).toMatchObject({earnedService:{minor:"45000"},netCash:{minor:"90000"},appliedCash:null});
    bank.appliedMinor = "45000";
    expect((await read(workId)).appliedCash?.minor).toBe("45000");
    bank.applicationRef = evidence.service.postingRef;
    expect.soft((await read(workId)).appliedCash).toBeNull();
    bank.applicationRef = "posted-to-open-item";
    bank.refunds = [{ref:"refund",minor:"90000"}];
    expect((await read(workId)).appliedCash).toBeNull();
    bank.appliedMinor = "0";
    expect(await read(workId)).toMatchObject({netCash:{minor:"0"},appliedCash:{minor:"0"},incrementalCash:null});
  },30000);

  it("separates the controller, acceptance and bank application even when identifiers are reused", async () => {
    const {workId,enter} = await enroll(await create(),"Harbor","340","-40");
    const {evidence} = operating();
    evidence.service.postingRef = await enter();
    Object.assign(evidence.grossReceipt,{minor:"29000",refundsComplete:true,refunds:[],
      reconciledAdjustmentRef:null,applicationRef:evidence.service.acceptanceRef,appliedMinor:"22000"});
    const reused = await read(workId);
    expect.soft(reused).toMatchObject({appliedCash:null,netCash:{minor:"29000"},earnedService:{minor:"34000"}});
    evidence.grossReceipt.applicationRef = "application";
    evidence.service.acceptanceRef = evidence.service.postingRef;
    expect.soft(await read(workId)).toMatchObject({earnedService:null,modeledChange:null,netCash:{minor:"29000"}});
  },30000);

  it("withdraws on a duplicate adjustment or a withdrawn assessor without deleting historical rows",async () => {
    const {enter,workId} = await enroll(await create());
    const {evidence} = operating();
    evidence.service.postingRef = await enter();
    evidence.service.adjustmentRef = await enter(true);
    const original = await read(workId);
    expect(original.modeledChange?.minor).toBe("6800000");
    const status = (next: string) => admin.query("UPDATE finnor_os.users SET status=$3 WHERE tenant_id=$1 AND id=$2",
      [tenantId,reviewer,next]);
    try {
      await status("suspended");
      expect(await read(workId)).toMatchObject({journal:original.journal,modeledChange:null,
        supersession:{reason:"ASSESSOR_UNAVAILABLE"},learningEligibility:"WITHDRAWN"});
    } finally {await status("active");}
    await enter(true,"Atlas","second-credit");
    const invalid = await read(workId);
    expect(invalid).toMatchObject({modeledChange:null,earnedService:null,supersession:{reason:"JOURNAL_RECONCILIATION_REQUIRED"}});
    expect(invalid.journal.slice(0,2)).toEqual(original.journal);
  });

  it("separates a second company's accrual bridge, bank refund and application through a post-close adjustment",async () => {
    const {workId,enter,mandateRecordId} = await enroll(await create(),"Mariner","100000","-10000");
    const {evidence} = operating();
    const bank = evidence.grossReceipt;
    bank.minor = "10000000";
    const posting = await enter();
    // Accounting preceded acceptance. The new service match cannot backfill an earlier read.
    expect((await read(workId)).earnedService).toBeNull();
    evidence.service.postingRef = posting;
    Object.assign(evidence.comparison,{ordinaryMinor:"1000000",illustrativeTaxBps:1500,
      expenses:[{ref:"case",minor:"1200000"},{ref:"programme",minor:"600000"},{ref:"lost-margin",minor:"200000"}],
      alternative:{ref:"all-enrolled",ordinaryMinor:"1400000",roster:["refused","A"]}});
    const before = await read(workId);
    expect(before.modeledChange?.minor).toBe("7000000");
    expect(before.nextStep).toBe("INDEPENDENT_ASSESSMENT");
    const credit = await enter(true);
    expect((await read(workId)).modeledChange).toBeNull();
    evidence.service.adjustmentRef = credit;
    Object.assign(bank,{refunds:[{ref:"bank-return",minor:"1000000"}],refundsComplete:true,
      applicationRef:"application",appliedMinor:"6000000",reconciledAdjustmentRef:credit});
    evidence.cashBasis = {costs:[{ref:"paid-costs",minor:"2000000"}],paidTax:{ref:"paid-tax",minor:"900000"},
      ordinaryApplication:{ref:"ordinary-application",minor:"1000000"},complete:true};
    const next = await read(workId);
    expect(next).toMatchObject({grossReceipt:{minor:"10000000"},refundTotal:{minor:"1000000"},netCash:{minor:"9000000"},
      earnedService:{minor:"9000000"},appliedCash:{minor:"6000000"},modeledChange:{minor:"6000000"},
      cashBridge:{receiptRef:"bank",applicationRef:"application",refunds:[{ref:"bank-return",amount:{minor:"1000000"}}],
        costs:[{ref:"paid-costs",amount:{minor:"2000000"}}],paidTax:{ref:"paid-tax",amount:{minor:"900000"}},
        ordinaryApplication:{ref:"ordinary-application",amount:{minor:"1000000"}}},
      objective:{illustrativeGap:{minor:"99994900000"},qualifiedGap:null},
      bridge:{illustrativeTaxBps:1500,illustrativeAfterTax:{minor:"5100000"},alternative:{change:{minor:"5600000"},selection:"SAME_ROSTER"}},
      modeledCashChange:{minor:"2100000"},incrementalCash:null,ownerDistribution:null,independentlyVerifiedProfit:null,gate:"OPEN"});
    bank.refunds!.push({...bank.refunds![0]!});
    expect(await read(workId)).toMatchObject({netCash:null,appliedCash:null,modeledCashChange:null,modeledChange:next.modeledChange});
    bank.refunds!.pop();
    evidence.cashBasis.paidTax.ref = "case";
    expect((await read(workId)).modeledCashChange).toBeNull();
    const at = date();
    await appendEnterpriseFieldTestEntry(ctx,{mandateRecordId,entryKind:"RESTATEMENT",validAt:at,idempotencyKey:randomUUID(),
      entry:{noticeId:"re-open",kind:"LATE_COST",affectedInterventionIds:["a"],affectedLineIds:["line-A"],
        effectiveAt:before.knowledgeAt,recordedAt:at,reason:"Late programme charge",sourceRef:ref("FINANCIAL_SOURCE","late-charge"),
        resolvedByReconciliationRef:null}});
    expect(await read(workId)).toMatchObject({journal:next.journal,bridge:null,modeledChange:null,learningEligibility:"WITHDRAWN",nextStep:"REVIEW_NOTICE"});
  },30000);
});

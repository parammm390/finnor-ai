import universalActions, { acknowledgeDelegation, acceptDelegation, completeDelegation }
  from "../../../packages/domain-plugins/universal-actions/index";
import { ScopedToolRegistry, ToolRegistry } from "@finnor/tools";
import { replayWorldEvidenceTx } from "../../../packages/orchestration/src/centropy-world/replay";
import { randomUUID, randomInt } from "node:crypto";
import pg from "pg";
import { assembleOperatingContext } from "../../../packages/orchestration/src/operating-context";
import { it, expect, vi } from "vitest";
import { canExerciseAuthorityBatchTx } from "../../../packages/authority/src/index";
import { domainActions, closePool, configureTenantVertical, transactionClient, withTenant } from "@finnor/db";
import { createEvidenceSourceTx, appendEvidenceVersionTx } from "@finnor/memory";
import { createFund } from "@finnor/private-equity";
import { createDefaultPluginRegistry } from "@finnor/orchestration";
import { configureAgentProfile } from "../../../packages/orchestration/src/workforce-runtime";
import { assertDisposableDatabaseTarget } from "../../../packages/db/production-target-guard";
import { COMPUTE_CUTOVER_EPOCH } from "../../../packages/db/compute-contract";
import { MissionRevision, type MandateRevision } from "../../../packages/shared-types/src/mission-ports";
import { browserHttpFixture } from "../../../scripts/v2/browser-http-fixture.mjs";
import { startHeartbeat } from "../../../apps/worker/src/heartbeat";
import { JobQueue } from "../../../apps/worker/src/queue";
import { PRODUCTION_JOB_CONTRACTS } from "../../../apps/worker/src/job-contracts";
import { runObjectiveIteration } from "../../../apps/worker/src/handlers/run-objective-iteration";
import { readWorkerFleetReadiness } from "../../../apps/api/lib/worker-readiness";

const database = process.env.ADMIN_DATABASE_URL ?? process.env.DATABASE_URL;

// Only the fixture enrolls the population. The authenticated route creates
// the Work, the registered handler asks the question, and an authorized
// read performs a fresh inspection. No fabricated Work or revision writes.
it.skipIf(!database)("rechecks an off-page correction, targeted reply and revocation through signed Work", async () => {
  assertDisposableDatabaseTarget(database, "WORLD inspection");
  const admin = new pg.Client({ connectionString: database });
  const tenantId = randomUUID(), userId = randomUUID(), other = randomUUID(), companyId = randomUUID(), role = randomUUID();
  const auth = { tenantId, userId, employeeId: userId, role: "owner" as const };
  const stop = new AbortController();
  let heartbeat: ReturnType<typeof startHeartbeat> | undefined;
  let http: Awaited<ReturnType<typeof browserHttpFixture>> | undefined;
  const rolePassword = randomUUID();
  const connection = (name: string) => {
    const url = new URL(database);
    url.username = name;
    url.password = rolePassword;
    return url.toString();
  };
  await admin.connect();
  try {
    expect((await admin.query("SHOW track_commit_timestamp")).rows[0].track_commit_timestamp).toBe("on");
    await admin.query(`ALTER ROLE finnor_app LOGIN PASSWORD '${rolePassword}'; ALTER ROLE finnor_worker LOGIN PASSWORD '${rolePassword}'`);
    expect((await admin.query("SELECT count(*)::int AS n FROM pg_roles WHERE rolname IN ('finnor_worker','finnor_app') AND NOT rolsuper AND NOT rolbypassrls")).rows[0].n).toBe(2);
    await admin.query("SET app.test_vertical_mode='explicit'");
    await admin.query("INSERT INTO finnor_os.tenants(id,client_key,name) VALUES($1,$2,'Observation lab')",[tenantId,randomUUID()]);
    await admin.query(`INSERT INTO finnor_os.users(id,tenant_id,email,role,status,display_name)
      VALUES($1,$3,$4,'owner','active','Owner'),($2,$3,$5,'owner','active','Other')`,
      [userId,other,tenantId,userId+"@test.invalid",other+"@test.invalid"]);
    await admin.query(`INSERT INTO finnor_os.external_organizations(id,tenant_id,organization_key,name,kind)
      VALUES($1,$2,$3,'Operating business','other')`,[companyId,tenantId,randomUUID()]);
    async function grant(id: string, effect: "allow" | "deny", sources: string[] = []) {
      await admin.query("INSERT INTO finnor_os.employee_roles(id,tenant_id,key,name) VALUES($1,$2,$3,'Observation role')",
        [id,tenantId,randomUUID()]);
      await admin.query("INSERT INTO finnor_os.employee_role_assignments(tenant_id,employee_id,role_id,resource_scope) VALUES($1,$2,$3,$4)",
        [tenantId,userId,id,sources.length ? {kind:"resources",resourceType:"evidence_source",resourceIds:sources} : {kind:"tenant"}]);
      await admin.query(`INSERT INTO finnor_os.role_authority_grants(tenant_id,role_id,capability,resource_type,effect,max_risk,approval_required)
        VALUES($1,$2,$3,$4,$5,'high',false)`,[tenantId,id,sources.length ? "query:evidence_source" : "*",
        sources.length ? "evidence_source" : "*",effect]);
    }
    await grant(role, "allow");
    await closePool();
    vi.stubEnv("DATABASE_URL",connection("finnor_app"));
    vi.stubEnv("SECRETS_PROVIDER","env");
    await configureTenantVertical({ tenantId, verticalKey: "private_equity", expectedVersion: 0, createdBy: userId, sourceSystem: "integration:world" });
    const root = { entityType: "pe_fund", entityId: String((await createFund({ auth }, { name: "Observation fund", baseCurrency: "USD" })).row.id) };
    await configureAgentProfile(tenantId, createDefaultPluginRegistry(), { key: "reader-"+randomUUID(), name: "Reader", actor: auth,
      capabilityGrants: [{ kind: "query", capability: "query:pe_world_state" }, { kind: "check", capability: "check:objective_success" }],
      autonomyLimits: { maxActions: 1, maxQueries: 11, maxReplans: 8, maxPlannerCalls: 8, maxWallClockMs: 120000 } });
    heartbeat = startHeartbeat(1000,stop.signal);
    await vi.waitFor(async () => {
      const fleet = await readWorkerFleetReadiness();
      expect((fleet.legacyCompatibleWorkers ?? 0) > 0 || fleet.computeReady).toBe(true);
    }, { timeout: 10000 });
    http = await browserHttpFixture(admin,tenantId,userId,other);
    const opened = await http.request("actions",{ instruction: "Earn USD 5000 in incremental net profit over the next eight months.",
      channel: "text", idempotencyKey: randomUUID(), activeContext: {version: 1, source: "text", capturedAt: new Date().toISOString(),
        selectedEntities: [], excludedEntities: [], businessRoot: root, filters: [],
        surface: {id:"world",route:"/centropy",spatialState:"detail"} } });
    expect(opened.status).toBe(202);
    const { workId, workInputId } = opened.body;
    const read = async (): Promise<MandateRevision> => {
      const result = await http!.read("works/"+workId);
      expect(result.status).toBe(200);
      return result.body.work.mandateProgress;
    };
    type Options = { sourceId?: string; snapshot?: Record<string,unknown>; metadata?: Record<string,unknown>; asOf?: Date };
    const store = (content: string, options: Options = {}) => withTenant(tenantId, async db => {
      const id = options.sourceId ?? (await createEvidenceSourceTx(db,tenantId,{ sourceType:"tenant_observation", sourceKey:randomUUID(),
        title:"Posted report", metadata:options.metadata })).id;
      return appendEvidenceVersionTx(db,tenantId,id,{content, snapshot:options.snapshot, asOf:options.asOf,
        entityRefs:[{type:root.entityType,id:root.entityId},{type:"external_organization",id:companyId}]});
    },userId);
    const outcomes: {process:string; caseId:string; currency:string; status:string; contribution:string; occurredAt:string}[] = [];
    const tickets = [], requests = ["Process,Case ID,Route,Requested at,Max contribution,Currency"];
    const roster = new Set<string>();
    for (const day of ["2025-04-01","2025-04-02"]) for (const n of [0,1]) for (const route of ["A","B"]) {
      const key = { process:"fulfil",caseId:day+"-"+route+n };
      roster.add(key.caseId);
      const time = (min: number) => day+"T1"+n+":"+min+":00Z";
      requests.push([key.process,key.caseId,route,time(10),"100","USD"].join(","));
      tickets.push({...key,route,startedAt:time(11),finishedAt:time(route==="A"?15:30),operatorId:"shift"+n});
      outcomes.push({...key,currency:"USD",status:"delivered",contribution:route==="A"?"60":"50",occurredAt:time(40)});
    }
    await store(JSON.stringify(tickets));
    const register = await store(requests.join("\n"));
    await store(JSON.stringify(outcomes.slice(1)));
    // A snapshot omitting lineage cannot override an explicit source-level parent.
    const copy = await store(JSON.stringify([outcomes[0]]),{ metadata:{derivedFrom:[register.versionId]}, snapshot:{derivedFrom:[]} });
    const future = await store(JSON.stringify([outcomes[0]]),{ asOf:new Date(Date.now()+86400000) });
    const otherWork = await store(JSON.stringify([outcomes[0]]),{ metadata:{workId:randomUUID()} });
    const history = async () => (await admin.query(`SELECT body FROM finnor_os.work_mandate_revisions
      WHERE tenant_id=$1 AND work_id=$2 ORDER BY revision`,[tenantId,workId])).rows.map(x => MissionRevision.parse(x.body));
    async function advanceUntil(done: (r: MandateRevision) => boolean) {
      const cut = (await admin.query("SELECT * FROM finnor_os.compute_plane_cutover WHERE singleton")).rows[0];
      await closePool();
      vi.stubEnv("DATABASE_URL",connection("finnor_worker"));
      vi.stubEnv("FINNOR_ENVIRONMENT","staging");
      try {
        await admin.query(`UPDATE finnor_os.compute_plane_cutover SET state='authoritative',accepted_job_epoch=$1,
          minimum_claim_epoch=$1,enforce_known_job_types=true,activated_release_sha=repeat('a',40),activated_at=now()
          WHERE singleton`,[COMPUTE_CUTOVER_EPOCH]);
        for (let i=0; i<6; i++) {
          const r = (await history()).at(-1)!;
          if (done(r)) return r;
          const {rows:[job]} = await admin.query(`SELECT id,workload_class FROM finnor_os.jobs
            WHERE tenant_id=$1 AND payload->>'workId'=$2 AND type='run_objective_iteration'
              AND status='queued' AND run_at<=clock_timestamp() ORDER BY run_at,id LIMIT 1`,[tenantId,workId]);
          expect(job).toBeDefined();
          const q = new JobQueue("world-"+randomUUID(),30,job.workload_class,{tenantId,jobId:job.id});
          q.register("run_objective_iteration",runObjectiveIteration,PRODUCTION_JOB_CONTRACTS.run_objective_iteration);
          expect(await q.tick()).toBe(true);
          expect((await admin.query("SELECT status FROM finnor_os.jobs WHERE id=$1",[job.id])).rows[0].status).toBe("completed");
        }
        throw Error("No observation in the bounded worker episode");
      } finally {
        await admin.query(`UPDATE finnor_os.compute_plane_cutover SET state=$1,accepted_job_epoch=$2,minimum_claim_epoch=$3,
          enforce_known_job_types=$4,activated_release_sha=$5,activated_at=$6 WHERE singleton`,
          [cut.state,cut.accepted_job_epoch,cut.minimum_claim_epoch,cut.enforce_known_job_types,cut.activated_release_sha,cut.activated_at]);
        await closePool();
        vi.unstubAllEnvs();
        vi.stubEnv("DATABASE_URL",connection("finnor_app"));
        vi.stubEnv("SECRETS_PROVIDER","env");
      }
    }
    // A second tenant can have records carrying identical external keys.
    // Its record must stay invisible, including through a corrected edition.
    const foreign = randomUUID(), outsider = randomUUID();
    await admin.query("INSERT INTO finnor_os.tenants(id,client_key,name) VALUES($1,$2,'Another tenant')",[foreign,randomUUID()]);
    await admin.query(`INSERT INTO finnor_os.users(id,tenant_id,email,role,status,display_name)
      VALUES($1,$2,$3,'owner','active','Outside owner')`,[outsider,foreign,outsider+"@test.invalid"]);
    const foreignReport = (sourceId?: string) => withTenant(foreign, async db => {
      const id = sourceId ?? (await createEvidenceSourceTx(db,foreign,{sourceType:"tenant_observation",
        sourceKey:randomUUID(),title:"Separate"})).id;
      return appendEvidenceVersionTx(db,foreign,id,{content:JSON.stringify([{...outcomes[0], contribution: sourceId?"88":"99"}]),
        entityRefs:[{type:root.entityType,id:root.entityId},{type:"external_organization",id:companyId}]});
    },outsider);
    const external = await foreignReport();
    // File the written process before the training books. Only the reader
    // chooses a rule. The later requests do not even exist at registration.
    const processKey = randomUUID(), incumbent = randomUUID(), alternative = randomUUID();
    const routePolicy = await store(JSON.stringify([{process:processKey,route:incumbent,
      policyAt:"2024-01-01T00:00:00Z",currency:"USD"}]));
    const boundary = randomInt(100,500);
    const enroll = (at:string,quotes:number[]) => quotes.flatMap(q=>[alternative,incumbent].map(route=>({
      process:processKey,caseId:randomUUID(),currency:"USD",route,maxContribution:String(q),requestedAt:at,
    })));
    const settle = (population:ReturnType<typeof enroll>,at:string,reverse=false) => population.map(r=>{
      const success = ((Number(r.maxContribution)<=boundary)===(r.route===alternative))!==reverse;
      return {process:r.process,caseId:r.caseId,currency:r.currency,occurredAt:at,
        status:success?"delivered":"lost",contribution:success?"77":"0"};
    });
    const training = [1,2,3].flatMap(d=>enroll("2025-05-0"+d+"T00:00:00Z",[boundary-50,boundary,boundary+80]));
    await store(JSON.stringify(training));
    await store(JSON.stringify(settle(training,"2025-05-04T00:00:00Z")));
    const report = (m:MandateRevision) => m.research.find(r=>r.versionId===routePolicy.versionId)?.topics;
    const question = await advanceUntil(r => Boolean(r.fieldEvidence?.journeys[0]?.probe));
    const observed = question.fieldEvidence!.journeys[0]!;
    expect(observed.routes.reduce((n,r) => n+r.arrivals!,0)).toBe(roster.size);
    expect(observed).toMatchObject({lower:"-20",upper:"80",probe:{versionId:register.versionId,row:1}});
    const initial = (await history()).find(x => x.revision===observed.forecast.revision)!;
    expect(initial.fieldEvidence!.journeys[0]!.outcomes).toEqual([]);
    for (const source of [copy,future,otherWork,external]) expect(JSON.stringify(question)).not.toContain(source.versionId);
    expect(report(initial)?.[0]).toContain("at or below USD "+boundary);
    const responseTo = { version:1,workId,workInputId,revision:question.revision,evidenceDigest:question.evidenceDigest,
      versionId:register.versionId,row:observed.probe!.row };
    const pin = { responseTo };
    const malformed = await store(JSON.stringify(outcomes.slice(0,2)),{snapshot:pin});
    const stale = await store(JSON.stringify([outcomes[0]]),{snapshot:{responseTo:{...responseTo,workInputId:randomUUID()}}});
    expect((await read()).fieldEvidence).toEqual(question.fieldEvidence);
    // A later correction cannot strip a response restriction and reappear
    // as a free-standing witness for the same request.
    const unpinned = await store(JSON.stringify([{...outcomes[0],contribution:"70"}]),{sourceId:stale.sourceId});
    const badCompany = await store(JSON.stringify([outcomes[0]]),{snapshot:{companyId:randomUUID()}});
    await foreignReport(external.sourceId);
    expect((await read()).fieldEvidence).toEqual(question.fieldEvidence);
    const answer = await store(JSON.stringify([outcomes[0]]),{snapshot:pin});
    const affirmative = await advanceUntil(r => Boolean(r.fieldEvidence?.journeys[0]?.outcomes.includes(answer.versionId)));
    expect(affirmative.fieldEvidence!.journeys[0]).toMatchObject({choice:"test_faster",lower:"40",upper:"40"});
    for (const s of [malformed,stale,unpinned,badCompany]) expect(JSON.stringify(affirmative)).not.toContain(s.versionId);
    const stamp = (await admin.query("SELECT clock_timestamp() AS stamp")).rows[0].stamp.toISOString();
    const replay = (asOf:string, actor=userId) => withTenant(tenantId,db=>replayWorldEvidenceTx(db,
      {...auth,userId:actor,employeeId:actor},workId,asOf),actor);
    const fresh = enroll(new Date().toISOString(),[boundary-randomInt(1,50),boundary+randomInt(1,80)]);
    await store(JSON.stringify(fresh));
    expect(report(await read())?.join(" ")).toContain("Complete the later matched population");
    const timestamp = new Date().toISOString();
    const result = await store(JSON.stringify(settle(fresh,timestamp)));
    const better = report(await read());
    expect(better?.[0]).toEqual(report(initial)?.[0]);
    expect(better?.[2]).toContain("2 later pairs. USD difference against written 77, against other 77");
    await store(JSON.stringify(settle(fresh,timestamp,true)),{sourceId:result.sourceId});
    const worse = report(await read());
    expect(worse?.[0]).toEqual(report(initial)?.[0]);
    expect(worse?.[2]).toContain("against written -77, against other -77");
    const correction = await store(JSON.stringify([{...outcomes[0],status:"refused",contribution:"0"}]),
      {sourceId:answer.sourceId,snapshot:pin});
    for (let i=0;i<19;i++) await store("Routine note "+i);
    const changed = await read();
    expect(changed.fieldEvidence!.journeys[0]).toMatchObject({choice:"protect_access",lower:"-20",upper:"-20",
      forecast:observed.forecast,outcomes:expect.arrayContaining([correction.versionId])});
    expect(JSON.stringify(changed)).not.toContain(answer.versionId);
    expect((await history()).find(r => r.revision===affirmative.revision)).toEqual(affirmative);
    const past = await replay(stamp);
    expect(past?.cut).toEqual(affirmative.fieldEvidence);
    expect(past?.changes).toEqual([{basis:observed.forecast.basis,replaced:[{from:answer.versionId,to:correction.versionId}]}]);
    expect(past?.uses.find(r=>r.versionId===answer.versionId)?.firstCommittedAt).toBe(past?.committedAt);
    expect(await replay(stamp,other)).toBeNull();
    expect(await replay(new Date(Date.now()+3600000).toISOString())).toBeNull();
    const plain = await store("Supplier invoice, refunds and capacity observations");
    const beforeDeny = await read();
    expect(beforeDeny.research.map(s=>s.versionId)).toContain(plain.versionId);
    await grant(randomUUID(),"deny",[answer.sourceId,plain.sourceId]);
    const withheld = await read();
    expect(await replay(stamp)).toBeNull();
    expect(withheld.fieldEvidence!.journeys[0]).toMatchObject({choice:"measure",lower:"-20",upper:"80"});
    expect(JSON.stringify(withheld)).not.toContain(correction.versionId);
    expect(JSON.stringify(withheld)).not.toContain(plain.versionId);
    await store(JSON.stringify([{...outcomes[0],contribution:"95"}]),{sourceId:answer.sourceId,snapshot:pin});
    await store(JSON.stringify(Array.from({length:4097},()=>({}))),{sourceId:plain.sourceId});
    expect(await read()).toEqual(withheld);
    expect((await http.read("works/"+workId,"other")).status).toBe(404);
    const billing = await store(["Process,Case ID,Invoice Line ID,Currency,Billed At,Amount,Unit,Quantity",
      ["fulfil",tickets[1]!.caseId,"txn9","USD","2025-04-04T09:00:00Z","80","box","1"].join(",")].join("\n"));
    const joined = await read();
    expect(joined.fieldEvidence?.origins.map(r=>r.versionId)).toContain(billing.versionId);
    expect(joined.research.find(s=>s.versionId===billing.versionId)?.topics.join(" ")).toContain("7 worked without billing");
    const opts = {workId,instruction:"Compare the evidence",includeMemory:true};
    const now = new Date().toISOString(), marker = plain.versionId;
    const planner = await assembleOperatingContext(auth,{...opts,conversationContext:{
      version:1,ownerEmployeeId:userId,thread:{id:randomUUID(),title:marker,summary:marker,revision:1,
        activeWorkId:workId,activeObjectiveLoopId:question.mandate.loopId,lastActivityAt:now,createdAt:now},
      exactRecentMessages:[],summary:{text:marker,throughSequence:1},olderRelevantMessages:[],personalMemories:[],
      zepFacts:[{fact:marker,source:"transfer"}],resolution:{status:"none",originalInstruction:opts.instruction,
        resolvedReferences:[],candidates:[],unresolvedExpressions:[],clarificationQuestion:null,consequential:false,
        senderIdentityRef:null,provenance:[]},
    }});
    expect(planner.context.conversationContext).toBeNull();
    expect(planner.memory).toEqual({shortTerm:null,longTerm:null,semantic:[],episodic:[],patterns:null});
    expect(JSON.stringify(planner)).not.toContain(plain.versionId);
    await expect(assembleOperatingContext({...auth,userId:other,employeeId:other},opts))
      .rejects.toThrow("Work control unavailable");
    // The inspection itself has created no actions. Use the existing
    // delegation plugin and native employee transitions as the roster.
    expect((await admin.query("SELECT id FROM finnor_os.domain_actions WHERE tenant_id=$1 AND work_id=$2",[tenantId,workId])).rows).toEqual([]);
    const payload = {workRef:{workId},targetRef:{partyType:"employee",partyId:other},
      objective:"Cover the approvals shift",objectiveLoopRef:{objectiveLoopId:question.mandate.loopId},
      evidenceRefs:[{entityType:"external_organization",entityId:companyId}]};
    const actionType = "delegate_objective";
    const [action] = await withTenant(tenantId,db=>db.insert(domainActions).values({
      tenantId,workId,initiatedBy:userId,actionType,payload,status:"executing",
    }).returning(),userId);
    const draft = await universalActions.draft(actionType,payload,{id:randomUUID(),tenantId,
      actionType,policy:{},requiresConfirmation:true,confirmationTemplate:null,version:1});
    const execution = await universalActions.execute(draft,new ScopedToolRegistry(new ToolRegistry(),
      {tenantId,domainActionId:action!.id,actorId:userId,purpose:actionType}));
    expect(execution.status).toBe("success");
    const {rows:[task]} = await admin.query(`SELECT d.id,a.id AS ack FROM finnor_os.delegations d
      JOIN finnor_os.acknowledgement_requests a ON a.tenant_id=d.tenant_id AND a.delegation_id=d.id
      WHERE d.tenant_id=$1 AND d.domain_action_id=$2`,[tenantId,action!.id]);
    const shift = {process:randomUUID(),delegationId:task.id,availableFrom:new Date(Date.now()-60000).toISOString(),
      availableUntil:new Date(Date.now()+3600000).toISOString(),actionType:"send_message",amountUsd:"20"};
    const rota = await store(JSON.stringify([shift]),{metadata:{workId,workInputId}});
    const coverage = async ()=>(await read()).research.find(s=>s.sourceId===rota.sourceId)?.topics[0];
    expect(await coverage()).toBe("Approval coverage unconfirmed");
    await acknowledgeDelegation({tenantId,delegationId:task.id,actorId:other,acknowledgementRequestId:task.ack});
    await acceptDelegation({tenantId,delegationId:task.id,actorId:other});
    const delegate = randomUUID(), second = randomUUID();
    await admin.query(`INSERT INTO finnor_os.external_organizations(id,tenant_id,organization_key,name,kind)
      VALUES($1,$2,$3,'Separate business','other')`,[second,tenantId,randomUUID()]);
    // The tenant fixture automatically provisions the owner wildcard.
    // Establish a real unassigned employee before testing coverage.
    await admin.query("UPDATE finnor_os.employee_role_assignments SET active=false WHERE tenant_id=$1 AND employee_id=$2",
      [tenantId,other]);
    const rights = () => withTenant(tenantId, db => canExerciseAuthorityBatchTx({...auth,userId:other,employeeId:other},
      [companyId,second].map(id => ({operation:"approval", capability:"approve:send_message",
        resource:{type:"external_organization",id}, risk:"high", workId})), transactionClient(db)),other);
    expect(await rights()).toEqual([false,false]);
    expect(await coverage()).toBe("Approval coverage unconfirmed");
    await admin.query("INSERT INTO finnor_os.employee_roles(id,tenant_id,key,name) VALUES($1,$2,$3,'Coverage')",
      [delegate,tenantId,randomUUID()]);
    await admin.query("INSERT INTO finnor_os.employee_role_assignments(tenant_id,employee_id,role_id,resource_scope) VALUES($1,$2,$3,$4)",
      [tenantId,other,delegate,{kind:"resources",resourceType:"external_organization",resourceIds:[companyId]}]);
    await admin.query(`INSERT INTO finnor_os.role_authority_grants(tenant_id,role_id,capability,resource_type,effect,max_risk,approval_required)
        VALUES($1,$2,'approve:send_message','external_organization','allow','high',false)`,[tenantId,delegate]);
    expect(await rights()).toEqual([true,false]);
    await admin.query("UPDATE finnor_os.role_authority_grants SET max_amount_usd=20 WHERE tenant_id=$1 AND role_id=$2",
      [tenantId,delegate]);
    const accepted = "Accepted shift with current company, action and amount coverage";
    expect(await coverage()).toBe(accepted);
    for (const change of [{amountUsd:"20.000000000001"},{actionType:"allocate_resource"},
      {availableFrom:new Date(Date.now()+600000).toISOString()}, {delegationId:randomUUID()}]) {
      await store(JSON.stringify([{...shift,...change}]),{sourceId:rota.sourceId});
      expect(await coverage()).toBe("Approval coverage unconfirmed");
    }
    const duplicate = await store(JSON.stringify([shift]),{sourceId:rota.sourceId});
    expect(duplicate.versionId).toBe(rota.versionId);
    expect(await coverage()).toBe("Approval coverage unconfirmed");
    await store(JSON.stringify([{...shift,amountUsd:"19.99"}]),{sourceId:rota.sourceId});
    expect(await coverage()).toBe(accepted);
    await admin.query("UPDATE finnor_os.employee_role_assignments SET active=false WHERE tenant_id=$1 AND role_id=$2",[tenantId,delegate]);
    expect(await rights()).toEqual([false,false]);
    expect(await coverage()).toBe("Approval coverage unconfirmed");
    await completeDelegation({tenantId,delegationId:task.id,actorId:other,evidence:{outcome:"Shift ended"}});
    expect((await admin.query("SELECT id FROM finnor_os.domain_actions WHERE tenant_id=$1 AND work_id=$2",
      [tenantId,workId])).rows).toEqual([{id:action!.id}]);
    // Exercise physical, technical and financial reviews through the
    // signed inspector, on separate raw books without suggested choices.
    const dated = (d:number)=>new Date(Date.UTC(2025,3,d)).toISOString();
    const horizon = {process:randomUUID(),currency:"USD",through:question.mandate.period!.endAt};
    const count = {...horizon,unit:"load"};
    await store(JSON.stringify([{...count,measuredAt:dated(1),availableUnits:"44",perUnit:"100",fixedCost:"50"}]));
    const lot = {...count,referenceAt:dated(2),lotId:randomUUID(),grossUnits:"60",blockedUnits:"4",reservedUnits:"12"};
    const stock = await store(JSON.stringify([lot]));
    await store(JSON.stringify([{...count,referenceAt:dated(2),proceeds:"116",variableCost:"11",unitTax:"5",fixedCost:"50"}]));
    const technology = {...horizon,process:randomUUID(),capability:randomUUID()};
    const quotes = ["5","9"].map(price=>({...technology,method:randomUUID(),measuredAt:dated(1),integrationMs:"3600",
      rightsUntil:horizon.through,integrationCost:"2",runningCost:"3",price,failureCost:"8",requiredTrials:"2"}));
    const offers = await store(JSON.stringify(quotes));
    const workloads = [randomUUID(),randomUUID()];
    const benchmark = await store(JSON.stringify(quotes.flatMap((q,i)=>workloads.map((trialId,n)=>({...technology,trialId,method:q.method,
      benchmarkAt:dated(2),verdict:!i&&!n?"fail":"pass"})))));
    const order = {process:randomUUID(),caseId:randomUUID()}, line = {...order,invoiceLineId:randomUUID(),currency:"USD"};
    const tape = [{...order,route:"normal",currency:"USD",requestedAt:dated(1),maxContribution:"100"},
      {...order,route:"normal",startedAt:dated(2),finishedAt:dated(3)},
      {...order,occurredAt:dated(4),status:"delivered",contribution:"50",currency:"USD"},
      {...line,billedAt:dated(5),amount:"100",unit:"pallet",quantity:"2",tax:"10",cost:"20",ownershipBps:"5000",
        exposure:"15",eliminated:"10"},
      {...line,returnedAt:dated(6),returnId:randomUUID(),amount:"10"},
      {...line,paidAt:dated(7),paymentId:randomUUID(),amount:"100",restricted:"10",refund:"10"},
      {...line,closedAt:dated(8),net:"25",cash:"80",returns:"10"}];
    for (const entry of tape) await store(JSON.stringify([entry]));
    const summary = async ()=>(await read()).research.flatMap(r=>r.topics).join(" ");
    const full = await summary();
    expect(full).toContain("51 units required");
    expect(full).toContain("USD ceiling 4350, residual 650");
    expect(full).toContain("Cost row 2 had 0 failed trials");
    expect(full).toContain("USD owner share 25, unrestricted receipts 80, contractual exposure 15");
    await store(JSON.stringify([{...line,returnedAt:dated(9),returnId:randomUUID(),amount:"4"}]));
    await store(JSON.stringify([{...lot,reservedUnits:"16"}]),{sourceId:stock.sourceId});
    const drift = await summary();
    expect(drift).toContain("Independent close disagrees");
    expect(drift).not.toContain("owner share");
    expect(drift).toContain("Inventory or economics drift");
    expect(drift).toContain("Cost row 2 had 0 failed trials");
    // Two nominally separate books from the same connected producer
    // cannot be each other's independent benchmark.
    const connectionId = randomUUID();
    await admin.query("INSERT INTO finnor_os.tenant_integrations(id,tenant_id,capability,binding) VALUES($1,$2,'inventory','emulator')",
      [connectionId,tenantId]);
    for (const r of [offers,benchmark]) await admin.query(`INSERT INTO finnor_os.external_ref_observations
        (tenant_id,integration_id,provider,external_object_type,external_id,observed_at,observed_hash,observed_state,
         materialization_status,evidence_source_id,evidence_version_id,conflict_state)
        VALUES ($1,$2,'inventory','report',$3,now(),$4,'{}','observed',$5,$6,'none')`,
      [tenantId,connectionId,randomUUID(),r.contentHash,r.sourceId,r.versionId]);
    expect(await summary()).toContain("Technical comparison unsupported");
    const large = await store(JSON.stringify(Array.from({length:4097},()=>({}))));
    const partial = await read();
    expect(partial.fieldEvidence).toMatchObject({limited:true,journeys:[],origins:[]});
    expect(partial.research).toEqual([]);
    expect(partial.selected).toEqual([]);
    const retry = Date.parse(partial.fieldEvidence!.recheckAt!);
    expect(retry).toBeGreaterThan(Date.now());
    expect(retry).toBeLessThanOrEqual(Date.parse(partial.mandate.grant.controllerDeadline));
    expect((await read()).fieldEvidence).toEqual(partial.fieldEvidence);

    await store("No active records",{sourceId:large.sourceId});
    // Exercise both candidate limits, not just the size of a denied body.
    // The only difference between the reads is a new inaccessible population.
    const privateCompany = randomUUID(), restriction = randomUUID();
    await admin.query(`INSERT INTO finnor_os.external_organizations(id,tenant_id,organization_key,name,kind)
      VALUES($1,$2,$3,'Restricted business','other')`,[privateCompany,tenantId,randomUUID()]);
    await admin.query("INSERT INTO finnor_os.employee_roles(id,tenant_id,key,name) VALUES($1,$2,$3,'Restricted area')",
      [restriction,tenantId,randomUUID()]);
    await admin.query("INSERT INTO finnor_os.employee_role_assignments(tenant_id,employee_id,role_id,resource_scope) VALUES($1,$2,$3,$4)",
      [tenantId,userId,restriction,{kind:"resources",resourceType:"external_organization",resourceIds:[privateCompany]}]);
    await admin.query(`INSERT INTO finnor_os.role_authority_grants(tenant_id,role_id,capability,resource_type,effect,max_risk,approval_required)
      VALUES($1,$2,'query:company_context','external_organization','deny','high',false)`,[tenantId,restriction]);
    const beforeHidden = await http.read("works/"+workId);
    expect(beforeHidden.status).toBe(200);
    expect(beforeHidden.body.work.mandateProgress.fieldEvidence.limited).toBe(false);
    const hidden = await admin.query(`WITH reports AS (
        INSERT INTO finnor_os.evidence_sources(tenant_id,source_key,source_type,title)
        SELECT $1,gen_random_uuid()::text,'tenant_observation','Anonymous report' FROM generate_series(1,4097)
        RETURNING id
      ), versions AS (
        INSERT INTO finnor_os.evidence_source_versions(tenant_id,scope,source_id,version_number,content_hash,content,as_of,retrieved_at)
        SELECT $1,'tenant',id,1,encode(sha256(convert_to('Invoice','UTF8')),'hex'),'Invoice',now(),now()
        FROM reports RETURNING id,source_id
      )
      INSERT INTO finnor_os.evidence_chunks(tenant_id,scope,source_id,version_id,ordinal,content,token_count,entity_refs)
      SELECT $1,'tenant',source_id,id,1,'Invoice',1,$2::jsonb FROM versions`,
      [tenantId,JSON.stringify([{type:root.entityType,id:root.entityId},{type:"external_organization",id:privateCompany}])]);
    expect(hidden.rowCount).toBe(4097);
    const afterHidden = await http.read("works/"+workId);
    expect(afterHidden.body.work.mandateProgress).toEqual(beforeHidden.body.work.mandateProgress);
    expect(afterHidden).toEqual(beforeHidden);
  } finally {
    stop.abort();
    await http?.close();
    await heartbeat?.markDraining();
    await closePool();
    await admin.end();
    vi.unstubAllEnvs();
  }
},210000);

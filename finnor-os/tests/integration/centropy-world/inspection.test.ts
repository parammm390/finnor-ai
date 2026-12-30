import { randomUUID } from "node:crypto";
import pg from "pg";
import { it, expect, vi } from "vitest";
import { canExerciseAuthorityBatchTx } from "../../../packages/authority/src/index";
import { closePool, configureTenantVertical, transactionClient, withTenant } from "@finnor/db";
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
    const question = await advanceUntil(r => Boolean(r.fieldEvidence?.journeys[0]?.probe));
    const observed = question.fieldEvidence!.journeys[0]!;
    expect(observed.routes.reduce((n,r) => n+r.arrivals!,0)).toBe(roster.size);
    expect(observed).toMatchObject({lower:"-20",upper:"80",probe:{versionId:register.versionId,row:1}});
    const initial = (await history()).find(x => x.revision===observed.forecast.revision)!;
    expect(initial.fieldEvidence!.journeys[0]!.outcomes).toEqual([]);
    for (const source of [copy,future,otherWork,external]) expect(JSON.stringify(question)).not.toContain(source.versionId);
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
    const correction = await store(JSON.stringify([{...outcomes[0],status:"refused",contribution:"0"}]),
      {sourceId:answer.sourceId,snapshot:pin});
    for (let i=0;i<19;i++) await store("Routine note "+i);
    const changed = await read();
    expect(changed.fieldEvidence!.journeys[0]).toMatchObject({choice:"protect_access",lower:"-20",upper:"-20",
      forecast:observed.forecast,outcomes:expect.arrayContaining([correction.versionId])});
    expect(JSON.stringify(changed)).not.toContain(answer.versionId);
    expect((await history()).find(r => r.revision===affirmative.revision)).toEqual(affirmative);
    const plain = await store("Supplier invoice, refunds and capacity observations");
    const beforeDeny = await read();
    expect(beforeDeny.research.map(s=>s.versionId)).toContain(plain.versionId);
    await grant(randomUUID(),"deny",[answer.sourceId,plain.sourceId]);
    const withheld = await read();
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
    await store(JSON.stringify(Array.from({length:4097},()=>({}))));
    const partial = await read();
    expect(partial.fieldEvidence).toMatchObject({limited:true,journeys:[],origins:[]});
    expect(partial.research).toEqual([]);
    expect(partial.selected).toEqual([]);
    const retry = Date.parse(partial.fieldEvidence!.recheckAt!);
    expect(retry).toBeGreaterThan(Date.now());
    expect(retry).toBeLessThanOrEqual(Date.parse(partial.mandate.grant.controllerDeadline));
    expect((await read()).fieldEvidence).toEqual(partial.fieldEvidence);

    // Use the product's read-only authority port for this separate substitution check.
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
    await admin.query("INSERT INTO finnor_os.employee_roles(id,tenant_id,key,name) VALUES($1,$2,$3,'Coverage')",
      [delegate,tenantId,randomUUID()]);
    await admin.query("INSERT INTO finnor_os.employee_role_assignments(tenant_id,employee_id,role_id,resource_scope) VALUES($1,$2,$3,$4)",
      [tenantId,other,delegate,{kind:"resources",resourceType:"external_organization",resourceIds:[companyId]}]);
    await admin.query(`INSERT INTO finnor_os.role_authority_grants(tenant_id,role_id,capability,resource_type,effect,max_risk,approval_required)
        VALUES($1,$2,'approve:send_message','external_organization','allow','high',false)`,[tenantId,delegate]);
    expect(await rights()).toEqual([true,false]);
    await admin.query("UPDATE finnor_os.employee_role_assignments SET active=false WHERE tenant_id=$1 AND role_id=$2",[tenantId,delegate]);
    expect(await rights()).toEqual([false,false]);
    expect((await admin.query("SELECT id FROM finnor_os.domain_actions WHERE tenant_id=$1 AND work_id=$2",[tenantId,workId])).rows).toEqual([]);
  } finally {
    stop.abort();
    await http?.close();
    await heartbeat?.markDraining();
    await closePool();
    await admin.end();
    vi.unstubAllEnvs();
  }
},150000);

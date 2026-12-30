import { mkdtemp, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import { executeApprovedMeasurement } from "../../../packages/orchestration/src/centropy-cloud/attempt";
import { createHash, generateKeyPairSync, randomBytes, randomUUID, sign } from "node:crypto";
import { expect, it, vi } from "vitest";
import pg from "pg";
import { closePool, configureTenantVertical, getPool } from "@finnor/db";
import { MissionProfile } from "../../../packages/shared-types/src/mandate-v1";
import { MissionRevision } from "../../../packages/shared-types/src/mission-ports";
import { canonicalJson, sha256 } from "../../../packages/planning/src/canonical";
import { activateRecoveryOwner, initializeRecoveryAuthority, provisionRecoveryWorkerRole,
  getRecoveryEffects, reserveRecoveryEffect, type RecoveryEffectInput } from "../../../packages/db/recovery-authority";
import { assertDisposableDatabaseTarget } from "../../../packages/db/production-target-guard";
import { browserHttpFixture } from "../../../scripts/v2/browser-http-fixture.mjs";
import { startHeartbeat } from "../../../apps/worker/src/heartbeat";
import { readWorkerFleetReadiness, requireInteractiveWorkerReady } from "../../../apps/api/lib/worker-readiness";
import { requireContext } from "../../../apps/api/lib/auth";
import { recheckMissionCompute, productionMissionReader } from "../../../apps/api/lib/mission-production";
import { currentMissionCompute } from "../../../packages/orchestration/src/mission-compute";

const source = process.env.DATABASE_URL;
const selected = process.env.FINNOR_SCOPE3_DISPOSABLE_DB === "1";
it.skipIf(!selected)("signed Work survives absent evidence, then quotes only fresh authorized observations under the ordinary application role", async () => {
  if (!source || !/^\/finnor_scope3_cert_[a-f0-9_]+$/.test(new URL(source).pathname) ||
    new URL(source).hostname !== "127.0.0.1") throw Error("Dedicated loopback test database required");
  assertDisposableDatabaseTarget(source,"CLOUD signed admission");
  const tenant = randomUUID(), actor = randomUUID(), peer = randomUUID(), company = randomUUID(), role = randomUUID();
  const admin = new pg.Client({ connectionString: source });
  await admin.connect();
  let http: Awaited<ReturnType<typeof browserHttpFixture>> | undefined;
  const directory = await mkdtemp(join(tmpdir(),"cloud-config-"));
  const stop = new AbortController();
  let heartbeat: ReturnType<typeof startHeartbeat> | undefined;
  const witness = new URL(source);
  const dbName="finnor_cloud_recovery_"+randomUUID().replaceAll("-","");
  witness.pathname="/"+dbName;
  const workerRole="cloud_"+randomUUID().replaceAll("-","");
  const originalFetch = globalThis.fetch;
  let credential = "";
  try {
    vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(input instanceof Request ? input.url : String(input));
      if (url.hostname !== "127.0.0.1") throw Error("NON_LOCAL_TEST_REQUEST");
      if (url.pathname === "/api/objectives") credential = new Headers(init?.headers).get("authorization") ?? "";
      return originalFetch(input,init);
    });
    // Require the shipped migration. This fixture must never install its own read path.
    expect((await admin.query("SELECT to_regclass('finnor_os.mission_compute_observations') AS target")).rows[0].target).toBeTruthy();
    const password = randomBytes(24).toString("hex");
    await admin.query("ALTER ROLE finnor_app LOGIN PASSWORD '"+password+"'");
    await admin.query("SET app.test_vertical_mode='explicit'");
    await admin.query("INSERT INTO finnor_os.tenants(id,client_key,name) VALUES ($1,$2,'Compute test')",[tenant,randomUUID()]);
    await admin.query(`INSERT INTO finnor_os.users(id,tenant_id,email,role,status,display_name)
      VALUES ($1,$3,$4,'owner','active','Owner'),($2,$3,$5,'owner','active','Peer')`,
    [actor,peer,tenant,actor+"@test.invalid",peer+"@test.invalid"]);
    await admin.query(`INSERT INTO finnor_os.external_organizations(id,tenant_id,organization_key,name,kind)
      VALUES ($1,$2,$3,'Test organization','other')`,[company,tenant,randomUUID()]);
    await admin.query("INSERT INTO finnor_os.employee_roles(id,tenant_id,key,name) VALUES ($1,$2,$3,'Compute owner')",[role,tenant,"cloud-"+role]);
    await admin.query(`INSERT INTO finnor_os.employee_role_assignments(tenant_id,employee_id,role_id,resource_scope)
      VALUES ($1,$2,$3,'{"kind":"tenant"}')`,[tenant,actor,role]);
    await admin.query(`INSERT INTO finnor_os.role_authority_grants(tenant_id,role_id,capability,resource_type,effect,max_risk,approval_required)
      VALUES ($1,$2,'*','*','allow','high',false)`,[tenant,role]);
    await admin.query("INSERT INTO finnor_os.tenant_llm_budgets(tenant_id,daily_token_budget) VALUES($1,50)",[tenant]);
    const profile = MissionProfile.parse({version:1,root:null,basis:{
      currency:"USD",reportingEntityId:"entity",companyId:company,perimeter:"operating unit",accountingBasis:"cash"}});
    await admin.query("INSERT INTO finnor_os.tenant_operating_profiles(tenant_id,business_facts) VALUES($1,$2)",
      [tenant,{mandateV1: profile}]);
    const app = new URL(source);
    app.username = "finnor_app";
    app.password = password;
    await closePool();
    vi.stubEnv("DATABASE_URL",app.toString());
    await writeFile(join(directory,"db"),app.toString(),{mode:0o600});
    vi.stubEnv("SECRETS_PROVIDER","mounted-files");
    vi.stubEnv("FINNOR_RUNTIME_SECRETS_DIR",directory);
    vi.stubEnv("FINNOR_SECRET_IDS",JSON.stringify({DATABASE_URL:"db"}));
    vi.stubEnv("HEALTHCHECK_PING_URL",undefined);
    vi.stubEnv("FINNOR_MISSION_DEVELOPMENT_FACTS",undefined);
    vi.stubEnv("FINNOR_AUTH_PROVIDER","supabase");
    vi.stubEnv("NODE_ENV","production");
    const who = await getPool().query("SELECT current_user,rolsuper,rolbypassrls FROM pg_roles WHERE rolname=current_user");
    expect(who.rows[0]).toEqual({current_user:"finnor_app",rolsuper:false,rolbypassrls:false});
    await configureTenantVertical({ tenantId:tenant,verticalKey:"private_equity",expectedVersion:0,
      createdBy:actor,sourceSystem:"integration:cloud" });
    const permissions = await getPool().query(`SELECT
      has_table_privilege(current_user,'finnor_os.mission_compute_observations','INSERT,UPDATE,DELETE') AS writable`);
    expect(permissions.rows[0]?.writable).toBe(false);
    heartbeat = startHeartbeat(1000,stop.signal);
    await vi.waitFor(async () => expect((await readWorkerFleetReadiness()).legacyCompatibleWorkers).toBeGreaterThan(0),
      {timeout:5000,interval:100});
    http = await browserHttpFixture(admin,tenant,actor,peer);
    delete process.env.AUTH_DEV_BYPASS;
    const body = { objective:"Increase incremental net profit by USD 4750 over the next twelve months.",
      idempotencyKey:"cloud:"+randomUUID(),channel:"text",budgets:{maxSteps:16,maxQueries:6,maxEstimatedCostMicros:375} };
    expect((await http.request("objectives",body,"invalid")).status).toBe(401);
    const response = await http.request("objectives",body);
    expect(response.status,JSON.stringify(response.body).slice(0,400)).toBe(202);
    expect(response.body.objective.compute).toBeUndefined();
    const { workId, workInputId, objectiveLoopId } = response.body.objective;
    const work = { workId, workInputId, objectiveLoopId };
    const ctx = await requireContext(new Request(http.origin+"/api/objectives",{headers:{ authorization: credential }}));
    expect(ctx.userId).toBe(actor);
    expect(await recheckMissionCompute(ctx,work)).toBeNull();
    const head = await admin.query("SELECT body FROM finnor_os.work_mandate_revisions WHERE tenant_id=$1 AND work_id=$2 ORDER BY revision DESC LIMIT 1",[tenant,workId]);
    const revision = MissionRevision.parse(head.rows[0]?.body);
    const epoch = (await admin.query("SELECT revision FROM finnor_os.authority_states WHERE tenant_id=$1",[tenant])).rows[0].revision;
    const scope = { ...work,tenantId:tenant,principalId:actor,companyId:company,reportingEntityId:"entity",
      policyEpoch:epoch,revision:revision.revision,generation:revision.generation,sourceDigest:sha256({revision,profile,sequence:0}) };
    const observer = generateKeyPairSync("ed25519");
    vi.stubEnv("FINNOR_MISSION_OBSERVER_PUBLIC_KEY",observer.publicKey.export({format:"pem",type:"spki"}).toString());
    const now = Date.now(), future = now + 180000;
    const service = { provider:"mantle-qwen",model:"qwen.qwen3-32b",capabilities:["classify"],
      maxInput:50,maxOutput:15,inputRate:1000000,outputRate:2000000,fixedMicros:25,readyUntil:future };
    const prices = { schema:"centropy.compute.prices.v1",validFrom:now-1,expiresAt:future,revision:"1",models:[service] };
    vi.stubEnv("FINNOR_MISSION_PRICEBOOK",JSON.stringify(prices));
    const assessment = { schema:"centropy.compute.assessment.v1",scope,issuedAt:now,expiresAt:future,
      purpose:"mission_investigation",unit:"USD",knownFacts:[],observedKeys:[],
      capacity:[{period:"open",available:1}],
      opportunities:[{id:"a",choices:[{id:"ordinary",period:"open",slots:1,contribution:"6"},
        {id:"conditional",period:"open",slots:1,contribution:"19",requires:["confirmed"]}]}],
      measurements:[{id:"verify",kind:"stronger_model",evidenceKey:"observation",
        elapsedMs:{queue:0,coldStart:0,reconstruction:0,switching:0,run:2500,retry:0,verification:5,review:0},
        costs:{fee:"0",delay:"0",displacement:"0",verification:"0"},
        demand:{capability:"classify",inputTokens:30,outputTokens:10},
        outcomes:[{id:"yes",probability:"0.5",facts:["confirmed"]},{id:"no",probability:"0.5",facts:[]}]}] };
    const put = async (body: unknown, signatureFor = body) => {
      const signature = sign(null, Buffer.from(canonicalJson(signatureFor)), observer.privateKey).toString("base64url");
      await admin.query(`INSERT INTO finnor_os.mission_compute_observations(tenant_id,work_id,work_input_id,document)
        VALUES ($1,$2,$3,$4) ON CONFLICT(tenant_id,work_input_id) DO UPDATE SET document=excluded.document`,
        [tenant,workId,workInputId,{body,signature}]);
    };
    const quote = () => currentMissionCompute(ctx,work,productionMissionReader());
    // A dedicated issuer cannot change Work or update an already published cut.
    const issuer="observer_"+randomUUID().replaceAll("-","");
    const issuerUrl=new URL(source);
    issuerUrl.username=issuer;
    issuerUrl.password=randomBytes(24).toString("hex");
    await admin.query("CREATE ROLE "+issuer+" LOGIN PASSWORD '"+issuerUrl.password+"'");
    const publisher = new pg.Client({connectionString:issuerUrl.toString()});
    const publish = (body: unknown) => publisher.query("SELECT finnor_os.publish_mission_compute_observation($1) AS accepted",
      [{body,signature:sign(null,Buffer.from(canonicalJson(body)),observer.privateKey).toString("base64url")}]);
    try {
      await admin.query("GRANT USAGE ON SCHEMA finnor_os TO "+issuer);
      await admin.query("GRANT EXECUTE ON FUNCTION finnor_os.publish_mission_compute_observation(jsonb) TO "+issuer);
      await publisher.connect();
      await expect(publish(assessment)).rejects.toThrow("COMPUTE_PUBLISHER_DENIED");
      await admin.query("INSERT INTO finnor_os.mission_compute_publishers SELECT $1,oid,rolname FROM pg_roles WHERE rolname=$2",[tenant,issuer]);
      await expect(publish({...assessment,scope:{...scope,tenantId:randomUUID()}})).rejects.toThrow("COMPUTE_PUBLISHER_DENIED");
      expect((await publish(assessment)).rows[0].accepted).toBe(true);
      expect((await publish(assessment)).rows[0].accepted).toBe(false);
      await expect(publish({...assessment,measurements:[]})).rejects.toThrow("COMPUTE_CONFLICT");
      await expect(publish({...assessment,issuedAt:now-1})).rejects.toThrow("COMPUTE_CONFLICT");
      await expect(publish({...assessment,scope:{...scope,revision:scope.revision+1}})).rejects.toThrow("COMPUTE_STALE_REVISION");
      await expect(publisher.query("DELETE FROM finnor_os.mission_compute_history")).rejects.toMatchObject({code:"42501"});
      expect((await admin.query("SELECT 1 FROM finnor_os.mission_compute_history WHERE tenant_id=$1",[tenant])).rowCount).toBe(1);
    } finally {
      await publisher.end();
      await admin.query("DELETE FROM finnor_os.mission_compute_publishers WHERE tenant_id=$1",[tenant]);
      await admin.query("DROP OWNED BY "+issuer);
      await admin.query("DROP ROLE "+issuer);
    }
    const good = await quote();
    expect(good).toMatchObject({ selected:"verify",executionAuthorityGranted:false,reservation:null,
      envelope:{available:50,held:0},parent:{companyId:company,workId,workInputId,budgetParent:objectiveLoopId} });
    expect(good?.estimates[0]?.totalCost?.display).toBe("0.000075");
    const reopened = await http.read("works/"+workId);
    expect(reopened.status).toBe(200);
    expect(reopened.body.work.computeAdvice).toMatchObject({
      revision:revision.revision,selected:"verify",executionAuthorityGranted:false,reservation:null,
    });
    expect(reopened.body.work.computeAdvice).not.toHaveProperty("parent");
    expect((await http.read("works/"+workId,"other")).status).toBe(404);
    const canvas = (identity: "actor" | "other" = "actor") =>
      http!.request("company-brain/canvas-cut",{root:null, workId, icCaseId:null},identity);
    const current = await canvas();
    expect(current.status).toBe(200);
    expect(current.body.sources.work.computeAdvice).toEqual(reopened.body.work.computeAdvice);
    expect((await canvas("other")).body.sources?.work?.computeAdvice).toBeUndefined();
    expect(await recheckMissionCompute(ctx,work)).toMatchObject({selected:"verify"});
    expect(await recheckMissionCompute({...ctx,userId:peer,employeeId:peer},work)).toBeNull();
    expect(await recheckMissionCompute({...ctx,tenantId:randomUUID()},work)).toBeNull();
    expect(await recheckMissionCompute(ctx,{...work,workInputId:randomUUID()})).toBeNull();
    await put({...assessment,issuedAt:now+1},assessment);
    expect((await http.read("works/"+workId)).body.work.computeAdvice).toBeUndefined();
    expect((await canvas()).body.sources.work.computeAdvice).toBeUndefined();
    expect(await quote()).toBeNull();
    await put({...assessment,currentRights:["send"]});
    expect(await quote()).toBeNull();
    await put({...assessment,scope:{...scope,companyId:randomUUID()}});
    expect(await quote()).toBeNull();
    await put({...assessment,expiresAt:now-1});
    expect(await quote()).toBeNull();
    await put(assessment);
    vi.stubEnv("FINNOR_MISSION_PRICEBOOK",JSON.stringify({...prices,expiresAt:now-1}));
    expect(await quote()).toBeNull();
    vi.stubEnv("FINNOR_MISSION_PRICEBOOK",undefined);
    expect(await quote()).toBeNull();
    vi.stubEnv("FINNOR_MISSION_PRICEBOOK",JSON.stringify(prices));
    await admin.query("UPDATE finnor_os.tenant_llm_budgets SET daily_token_budget=39 WHERE tenant_id=$1",[tenant]);
    expect(await quote()).toBeNull();
    await admin.query("UPDATE finnor_os.tenant_llm_budgets SET daily_token_budget=50 WHERE tenant_id=$1",[tenant]);
    expect((await admin.query("SELECT id FROM finnor_os.llm_calls WHERE tenant_id=$1",[tenant])).rowCount).toBe(0);
    // Exercise the real DB governor and meter with an isolated provider.
    // Neither bearer authentication nor the observer's signature can buy a call.
    await admin.query("CREATE DATABASE "+dbName);
    await initializeRecoveryAuthority(witness.toString());
    const owner=await activateRecoveryOwner(witness.toString(),randomUUID(),"initial",null);
    const recovery=await provisionRecoveryWorkerRole(witness.toString(),owner,workerRole,randomBytes(32).toString("hex"));
    vi.stubEnv("FINNOR_RECOVERY_AUTHORITY_DATABASE_URL",recovery.databaseUrl);
    vi.stubEnv("FINNOR_RECOVERY_DOMAIN_ID",recovery.domainId);
    vi.stubEnv("FINNOR_RECOVERY_STACK_ID",recovery.stackId);
    vi.stubEnv("FINNOR_RECOVERY_EPOCH",recovery.epoch);
    const policy = generateKeyPairSync("ed25519");
    vi.stubEnv("FINNOR_MISSION_DISPATCH_PUBLIC_KEY",policy.publicKey.export({format:"pem",type:"spki"}).toString());
    const makeGrant = () => {
      const payload = Buffer.from("Classify scoped record "+randomUUID());
      const grant = { schema:"centropy.compute.attempt.v1",scope,operationId:randomUUID(),routeId:"verify",
        provider:service.provider,model:service.model,inputDigest:"sha256:"+createHash("sha256").update(payload).digest("hex"),
        pricebook:sha256(prices),assessment:sha256(assessment),maxMicros:75,maxTokens:40,
        expiresAt:future,purpose:"mission_investigation" };
      return { payload, authorization:{ body:grant,signature:sign(null,Buffer.from(canonicalJson(grant)),policy.privateKey).toString("base64url") } };
    };
    let calls=0;
    const execute = (approval:ReturnType<typeof makeGrant>,scenario="ok",token=new AbortController().signal) =>
      executeApprovedMeasurement(ctx,work,approval.authorization,approval.payload,token,async call => {
        ++calls;
        const rows = await admin.query(`SELECT detail->>'spendState' state FROM finnor_os.llm_calls
          WHERE tenant_id=$1 AND trace_id=$2`,[tenant,call.operationId]);
        expect(rows.rows[0]?.state).toBe("HELD");
        if (scenario === "corrected") await put({...assessment,observedKeys:["observation"]});
        return {status:scenario==="throttled"?"failed":"completed",model:call.model,
          output:scenario==="unsafe"?{send:true}:{category:"A"},usage:scenario==="unknown"?null:{inputTokens:5,outputTokens:2}};
      },z.strictObject({category:z.enum(["A","B"])}));
    const approval = makeGrant();
    await expect(execute({...approval,authorization:{...approval.authorization,body:{...approval.authorization.body,maxTokens:5000}}})).rejects.toThrow("MISSION_ATTEMPT_DENIED");
    await expect(execute(approval,"ok",AbortSignal.abort())).rejects.toThrow();
    expect(calls).toBe(0);
    const result = await execute(approval);
    expect(result).toMatchObject({observation:{category:"A"},executionAuthorityGranted:false});
    await expect(execute(approval)).rejects.toThrow("MISSION_REPLAY_OR_OUTSTANDING");
    await closePool();
    await expect(execute(approval)).rejects.toThrow("MISSION_REPLAY_OR_OUTSTANDING");
    await admin.query("UPDATE finnor_os.tenant_llm_budgets SET daily_token_budget=1000 WHERE tenant_id=$1",[tenant]);
    await expect(execute(makeGrant(),"throttled")).rejects.toThrow("MISSION_MODEL_FAILED");
    await expect(execute(makeGrant(),"unsafe")).rejects.toThrow("MISSION_MODEL_OUTPUT_REJECTED");
    await admin.query("UPDATE finnor_os.tenant_llm_budgets SET daily_token_budget=1000 WHERE tenant_id=$1",[tenant]);
    await expect(execute(makeGrant(),"corrected")).rejects.toThrow("MISSION_RESULT_STALE");
    await put({...assessment,issuedAt:Date.now()});
    await expect(execute(makeGrant())).rejects.toThrow("MISSION_STALE_ATTEMPT");
    await put(assessment);
    // Remove the local provider as the bottleneck, retaining a single parent's
    // final 75 micro-USD. Two independent children contend for that same amount.
    await admin.query(`UPDATE finnor_os.compute_resource_policies SET capacity=4,per_tenant_capacity=4,interactive_reserve=1
      WHERE resource_key=ANY($1::text[])`,[["model:global","model-provider:"+service.provider,"model:"+service.provider+":"+service.model]]);
    const lastPair = await Promise.allSettled([execute(makeGrant(),"unknown"),execute(makeGrant(),"unknown")]);
    expect(lastPair.filter(x=>x.status==="rejected" && x.reason.message==="MISSION_USAGE_UNRESOLVED")).toHaveLength(1);
    expect(calls).toBe(5);
    const ledger = (await admin.query(`SELECT detail->>'spendState' state,detail->>'actualMicros' actual,
      detail->>'usageUnknown' unresolved FROM finnor_os.llm_calls WHERE tenant_id=$1`,[tenant])).rows;
    expect(ledger.filter(row=>row.state==="SETTLED" && row.actual==="34")).toHaveLength(4);
    expect(ledger.filter(row=>row.state==="HELD" && row.unresolved==="true")).toHaveLength(1);
    expect((await admin.query("SELECT reserved_estimated_cost_micros FROM finnor_os.work_objective_loops WHERE id=$1",
      [objectiveLoopId])).rows[0].reserved_estimated_cost_micros).toBe("375");
    expect((await admin.query("SELECT id FROM finnor_os.compute_resource_leases WHERE tenant_key=$1 AND released_at IS NULL",[tenant])).rowCount).toBe(0);
    expect(await quote()).toBeNull();
    // Replace the application epoch. A new job ID cannot re-admit a prior
    // effect, even if its application receipt disappears during restoration.
    const next=await activateRecoveryOwner(witness.toString(),owner.domainId,"replacement",owner.epoch);
    const effects=await getRecoveryEffects({...next,databaseUrl:witness.toString()});
    expect(effects).toHaveLength(5);
    const original=effects[0]!.metadata as RecoveryEffectInput;
    await expect(reserveRecoveryEffect({...next,databaseUrl:witness.toString()},
      {...original,operationId:randomUUID(),invocationId:randomUUID(),attemptId:randomUUID()}))
      .rejects.toMatchObject({code:"RECOVERY_WORK_RECONCILIATION_REQUIRED"});
    await expect(execute(makeGrant())).rejects.toThrow();
    expect(calls).toBe(5);
    const {demand:_, ...read} = assessment.measurements[0]!;
    await put({...assessment,measurements:[...assessment.measurements,{...read,id:"lookup",kind:"exact_read"}]});
    expect(await recheckMissionCompute(ctx,work)).toMatchObject({selected:"lookup",modelRequired:false});
    await admin.query("UPDATE finnor_os.employee_role_assignments SET active=false WHERE tenant_id=$1",[tenant]);
    expect(await recheckMissionCompute(ctx,work)).toBeNull();
    await requireInteractiveWorkerReady();
    stop.abort();
    await heartbeat.markDraining();
    await expect(requireInteractiveWorkerReady()).rejects.toMatchObject({status:503,code:"worker_fleet_unavailable"});
  } finally {
    stop.abort();
    await heartbeat?.markDraining();
    await http?.close();
    await closePool();
    await admin.query("DROP DATABASE IF EXISTS "+dbName+" WITH (FORCE)");
    await admin.query("DROP ROLE IF EXISTS "+workerRole);
    await admin.end();
    await rm(directory,{recursive:true});
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
  }
},120000);

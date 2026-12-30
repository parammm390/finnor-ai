import { replayCuts } from "./replay";
import { randomUUID } from "node:crypto";
import pg from "pg";
import { expect, it, vi } from "vitest";
import { closePool, configureTenantVertical, withTenant } from "@finnor/db";
import { createFund } from "@finnor/private-equity";
import { createDefaultPluginRegistry } from "@finnor/orchestration";
import { createEvidenceSourceTx, appendEvidenceVersionTx } from "@finnor/memory";
import { MissionRevision } from "../../../packages/shared-types/src/mission-ports";
import { assertDisposableDatabaseTarget } from "../../../packages/db/production-target-guard";
import { COMPUTE_CUTOVER_EPOCH } from "../../../packages/db/compute-contract";
import { configureAgentProfile } from "../../../packages/orchestration/src/workforce-runtime";
import { recoverRunnableObjectives } from "../../../packages/orchestration/src/objective-loop";
import * as strategy from "../../../packages/orchestration/src/mandate-strategy";
import { browserHttpFixture } from "../../../scripts/v2/browser-http-fixture.mjs";
import { readWorkerFleetReadiness } from "../../../apps/api/lib/worker-readiness";
import { startHeartbeat } from "../../../apps/worker/src/heartbeat";
import { PRODUCTION_JOB_CONTRACTS } from "../../../apps/worker/src/job-contracts";
import { JobQueue } from "../../../apps/worker/src/queue";
import { runObjectiveIteration } from "../../../apps/worker/src/handlers/run-objective-iteration";
import { runWorkforceAssignment } from "../../../apps/worker/src/handlers/run-workforce-assignment";

// This fixture configures worker cutover and logins. Use a private migrated
// cluster for this suite. Role login changes are cluster-wide.
const target = process.env.FINNOR_DECIDE_DISPOSABLE_DATABASE;
it.skipIf(!target)("releases each original only in response to a persisted question on signed Work", async () => {
  assertDisposableDatabaseTarget(target,"DECIDE prospective evidence");
  const admin = new pg.Client({connectionString:target});
  const tenantId=randomUUID(), actor=randomUUID(), other=randomUUID(), company=randomUUID(), role=randomUUID();
  const auth={tenantId,userId:actor,employeeId:actor,role:"owner" as const};
  const roles={finnor_app:randomUUID(),finnor_worker:randomUUID()};
  const login = (user:keyof typeof roles) => {
    const url=new URL(target);
    url.username=user;
    url.password=roles[user];
    return url.toString();
  };
  const stop=new AbortController();
  let heartbeat:ReturnType<typeof startHeartbeat> | undefined;
  let http:Awaited<ReturnType<typeof browserHttpFixture>> | undefined;
  await admin.connect();
  try {
    await admin.query("SET app.test_vertical_mode='explicit'");
    for (const [user,password] of Object.entries(roles)) {
      const {rows:[role]}=await admin.query("SELECT rolsuper,rolbypassrls FROM pg_roles WHERE rolname=$1",[user]);
      expect(role).toEqual({rolsuper:false,rolbypassrls:false});
      await admin.query(`ALTER ROLE ${user} LOGIN PASSWORD '${password}'`);
    }
    await admin.query("INSERT INTO finnor_os.tenants(id,client_key,name) VALUES($1,$2,'Prospective evidence')",[tenantId,randomUUID()]);
    for (const user of [actor,other]) await admin.query(`INSERT INTO finnor_os.users(id,tenant_id,email,role,status,display_name)
      VALUES($1,$2,$3,'owner','active','Review')`,[user,tenantId,user+"@decide.test.invalid"]);
    await admin.query(`INSERT INTO finnor_os.external_organizations(id,tenant_id,organization_key,name,kind)
      VALUES($1,$2,$3,'Kiln','other')`,[company,tenantId,randomUUID()]);
    await admin.query("INSERT INTO finnor_os.employee_roles(id,tenant_id,key,name) VALUES($1,$2,$3,'Reviewer')",[role,tenantId,randomUUID()]);
    await admin.query(`INSERT INTO finnor_os.employee_role_assignments(tenant_id,employee_id,role_id,resource_scope)
      VALUES($1,$2,$3,'{"kind":"tenant"}')`,[tenantId,actor,role]);
    await admin.query(`INSERT INTO finnor_os.role_authority_grants(tenant_id,role_id,capability,resource_type,effect,max_risk,approval_required)
      VALUES($1,$2,'*','*','allow','high',false)`,[tenantId,role]);
    await closePool();
    vi.stubEnv("DATABASE_URL",login("finnor_app"));
    vi.stubEnv("SECRETS_PROVIDER","env");
    await configureTenantVertical({tenantId,verticalKey:"private_equity",expectedVersion:0,createdBy:actor,sourceSystem:"integration:decide"});
    await configureAgentProfile(tenantId,createDefaultPluginRegistry(),{
      key:"review-"+tenantId,name:"Review originals",actor:auth,capabilityGrants:[
        {kind:"query",capability:"query:pe_world_state"},{kind:"query",capability:"query:party_context"},
        {kind:"check",capability:"check:objective_success"}],
      autonomyLimits:{maxActions:1,maxQueries:11,maxReplans:8,maxPlannerCalls:8,maxWallClockMs:120000},
    });
    heartbeat=startHeartbeat(1000,stop.signal);
    await vi.waitFor(async()=>{
      const fleet=await readWorkerFleetReadiness();
      expect((fleet.legacyCompatibleWorkers??0)>0 || fleet.computeReady).toBe(true);
    },{timeout:10000});
    http=await browserHttpFixture(admin,tenantId,actor,other);
    const {rows:[cut]}=await admin.query("SELECT * FROM finnor_os.compute_plane_cutover WHERE singleton");
    async function drain(workId:string) {
      const env=process.env.FINNOR_ENVIRONMENT;
      await closePool();
      process.env.DATABASE_URL=login("finnor_worker");
      process.env.FINNOR_ENVIRONMENT="staging";
      try {
        await admin.query(`UPDATE finnor_os.compute_plane_cutover SET state='authoritative',accepted_job_epoch=$1,
          minimum_claim_epoch=$1,enforce_known_job_types=true,activated_release_sha=repeat('a',40),activated_at=now() WHERE singleton`,
          [COMPUTE_CUTOVER_EPOCH]);
        for(let n=0;n<30;n++){
          const {rows:[job]}=await admin.query(`SELECT j.id,j.workload_class FROM finnor_os.jobs j
            JOIN finnor_os.work_objective_loops l ON j.tenant_id=l.tenant_id AND j.payload->>'objectiveLoopId'=l.id::text
            WHERE j.tenant_id=$1 AND l.work_id=$2 AND j.status='queued' AND j.run_at<=now()
            AND (j.type='run_workforce_assignment' OR j.type='run_objective_iteration' AND j.payload->>'expectedRevision'=l.revision::text)
            ORDER BY j.run_at LIMIT 1`,[tenantId,workId]);
          if(!job) return;
          const queue=new JobQueue("decide-"+randomUUID(),60,job.workload_class,{tenantId,jobId:job.id});
          queue.register("run_objective_iteration",runObjectiveIteration,PRODUCTION_JOB_CONTRACTS.run_objective_iteration);
          queue.register("run_workforce_assignment",runWorkforceAssignment,PRODUCTION_JOB_CONTRACTS.run_workforce_assignment);
          expect(await queue.tick()).toBe(true);
          const done=(await admin.query("SELECT status,last_error FROM finnor_os.jobs WHERE id=$1",[job.id])).rows[0];
          expect(done).toEqual({status:"completed",last_error:null});
        }
        throw Error("Worker did not reach its next scheduled review");
      } finally {
        await admin.query(`UPDATE finnor_os.compute_plane_cutover SET state=$1,accepted_job_epoch=$2,minimum_claim_epoch=$3,
          enforce_known_job_types=$4,activated_release_sha=$5,activated_at=$6 WHERE singleton`,
        [cut.state,cut.accepted_job_epoch,cut.minimum_claim_epoch,cut.enforce_known_job_types,cut.activated_release_sha,cut.activated_at]);
        await closePool();
        process.env.DATABASE_URL=login("finnor_app");
        if(env===undefined) delete process.env.FINNOR_ENVIRONMENT;
        else process.env.FINNOR_ENVIRONMENT=env;
      }
    }
    for(const mode of ["active","disabled","design","quoted"] as const){
      // Ablate only publication of the new duty. Neither run supplies a
      // proposal, an answer, a read ID or a decision to the controller.
      const off=mode==="disabled" ? vi.spyOn(strategy,"chooseEvidenceRequest").mockReturnValue(null) : null;
      const root={entityType:"pe_fund" as const,entityId:String((await createFund({auth},{name:randomUUID(),baseCurrency:"USD"})).row.id)};
      const input=await http.request("actions",{channel:"text",idempotencyKey:randomUUID(),
        instruction:"Generate USD 100000 in additional net profit across my portfolio over the next twelve months. Preserve liquidity and respect existing obligations.",
        activeContext:{version:1,capturedAt:new Date().toISOString(),source:"text",businessRoot:root,selectedEntities:[],excludedEntities:[],
          surface:{id:"world",route:"/centropy",spatialState:"detail"},filters:[]}});
      expect(input.status).toBe(202);
      const {workId,workInputId}=input.body;
      const revisions=async()=> (await admin.query(`SELECT body FROM finnor_os.work_mandate_revisions
        WHERE tenant_id=$1 AND work_id=$2 ORDER BY revision`,[tenantId,workId])).rows.map(v=>MissionRevision.parse(v.body));
      const period=(await revisions())[0]!.mandate.period!;
      const profile={version:1,root,workInputId,basis:{companyId:company,reportingEntityId:company,perimeter:"Kiln",accountingBasis:"accrual",
        currency:"USD",reservedDecisions:[],liquidityFloor:"100",availableCash:"1500",fundingCap:"1000",approvalLimit:"800",
        commitments:[{obligation:"Firing",amount:"150",dueAt:period.endAt}],incrementalCosts:"All incremental and displaced costs",
        baseline:{period,annualRevenue:"3000000",withoutProgramme:"150000",matchedMetric:"incremental_net_profit",
          comparatorProtocolRef:{owner:"development",version:"1",id:randomUUID(),contentDigest:"3".repeat(64)}}},
        opportunities:[{key:"renew",lever:"Renew supply",exposure:"oven",contribution:"97",cost:"3",cashRequired:"25",
          activity:"procurement",evidence:"Current quote"}]};
      await admin.query(`INSERT INTO finnor_os.tenant_operating_profiles AS p(tenant_id,business_facts) VALUES($1,$2)
        ON CONFLICT (tenant_id) DO UPDATE SET business_facts=excluded.business_facts`,[tenantId,{mandatesByInput:{[workInputId]:profile}}]);
      async function deposit(value:unknown) {
        await withTenant(tenantId,async db=>{
          const {id}=await createEvidenceSourceTx(db,tenantId,{sourceType:"tenant_observation",sourceKey:randomUUID(),title:"Receipts"});
          await appendEvidenceVersionTx(db,tenantId,id,{content:JSON.stringify(value),
            snapshot:{validTo:new Date(Date.now()+3600000).toISOString()},
            entityRefs:[{type:root.entityType,id:root.entityId},{type:"external_organization",id:company}]});
        });
      }
      async function supply(batch:number) {
        const rows=Array.from({length:64},(_,i)=>{
          const pressure=3+i%8, dwell=pressure+(i%5<2 ? 1:-1);
          return ["dry","wet"].map(glaze=>({process:"firing",jobId:"kiln."+batch+"."+i,
            inputs:{glaze,pressure,dwell},currency:"USD",inUse:glaze==="dry",accepted:true,
            cost:String(160+3*i+(i*batch%11)+(glaze==="dry"?0:pressure<dwell?-23-batch:29+batch)),
            uncertainty:"1",device:"oven"+batch,operator:"line"+batch,setupCost:"8",leadTimeMs:45000}));
        }).flat();
        await deposit(rows);
      }
      const scope={version:1,companyId:company,currency:"USD"};
      if (mode==="design") {
        await deposit({...scope,process:"coating",calibration:{layers:1,batches:1},
          observations:[2,5,9].map(n=>({jobId:"old"+n,inputs:{layers:n,batches:n},charge:String(40+11*n)})),
          order:{inputs:{layers:14,batches:3},avoidable:"200"},
          sample:{maximumMs:1000,baseFee:"0",bounds:{layers:{min:1,max:4,unitFee:"1"},
            batches:{min:1,max:4,atMost:"layers",unitFee:"0"}}}});
      } else {
        await supply(1);
        if (mode==="quoted") await deposit({...scope,process:"firing",calibration:{rejected:7,overturned:2,confirmed:8},
          validation:{fee:"9",maximumMs:2000},replication:{fee:"11",maximumMs:3000}});
      }
      const seen=new Set<string>();
      for(let stage=0;stage<3;stage++){
        await drain(workId);
        const record=await revisions();
        const review=record.filter(r=>r.event==="challenged").at(-1)!;
        const next=review.next.kind==="investigate" && review.next.proposalKey?.includes("/ask-") ? review.next : undefined;
        expect(review.pending.some(d=>d.proposalKey?.includes("/ask-"))).toBe(false);
        const view=(await http.read("works/"+workId)).body.work.mandateProgress;
        expect(view.measures).toMatchObject({netProfit:null,collectedCash:null});
        if(stage===2){
          expect(view.selected).toHaveLength(1);
          expect(view.selected[0]).toMatch(/^contrast\//);
          expect(view.decisionRead.proposalKey).toEqual(view.selected[0]);
          expect(next).toBeUndefined();
          break;
        }
        expect(view.selected).toEqual(["record/renew"]);
        if(mode==="disabled"){
          expect(off).toHaveBeenCalled();
          expect(review.method?.content).toContain("Validate");
          expect(next).toBeUndefined();
          break;
        }
        expect(next?.reason).toContain(mode==="design" ? "Verify the quoted charge" :
          stage ? "Replicate independently" : "Validate");
        expect(review.proposals.find(p=>p.key===next!.proposalKey)?.projectedNet).toBeNull();
        expect(next!.ownerId).toBe(actor);
        expect(seen.has(next!.proposalKey!)).toBe(false);
        // A persisted proposal alone is insufficient. The real queue must
        // spend one attempt on its key and link the exact successful read.
        const attempts=await admin.query(`SELECT m.step_id,s.query_execution_id,m.reserved_micros
          FROM finnor_os.work_mandate_attempts m
          JOIN finnor_os.work_objective_steps s ON s.tenant_id=m.tenant_id AND s.id=m.step_id
          JOIN finnor_os.work_query_executions q ON q.tenant_id=m.tenant_id AND q.id=s.query_execution_id
            AND q.work_id=m.work_id AND q.status='succeeded'
          WHERE m.tenant_id=$1 AND m.work_id=$2 AND m.revision=$3 AND m.proposal_key=$4`,
          [tenantId,workId,review.revision,next!.proposalKey]);
        expect(attempts.rows).toHaveLength(1);
        expect(Number(attempts.rows[0].reserved_micros)).toBeGreaterThan(0);
        expect(view.decisionRead).toMatchObject({proposalKey:next!.proposalKey,
          stepId:attempts.rows[0].step_id, executionId:attempts.rows[0].query_execution_id});
        seen.add(next!.proposalKey!);
        expect(Date.parse(next!.expiresAt!)).toBeGreaterThan(Date.now());
        // Independently verify the frozen LEAD port against the real,
        // persisted challenge. These checks never drive the next step.
        const at=new Date();
        const snapshot=structuredClone(review);
        expect(strategy.chooseEvidenceRequest(review,at)).toEqual({...next,dueAt:at.toISOString()});
        expect(review).toEqual(snapshot);
        expect(strategy.chooseEvidenceRequest(review,new Date(next!.expiresAt!))).toBeNull();
        if (process.env.DECIDE_BLOOD_TRACES) replayCuts(process.env.DECIDE_BLOOD_TRACES,review,next!,at);
        const altered=structuredClone(review);
        altered.method!.content+="!";
        const changed=structuredClone(review);
        changed.fieldEvidence!.origins[0]!.contentHash="0".repeat(64);
        const absent={...review,pending:[],next:{...review.next,proposalKey:undefined}};
        for (const invalid of [altered,changed,absent,{...review,ownerId:other},{...review,generation:review.generation+1},
          {...review,authorityRevision:0},{...review,selected:[next!.proposalKey!]},
          {...review,fieldEvidence:{...review.fieldEvidence!,limited:true}},
          {...review,measures:{...review.measures,gap:"0"}},
          {...review,mandate:{...review.mandate,grant:{...review.mandate.grant,maxQueries:0}}},
          {...review,evidenceDigest:"0".repeat(64)}])
          expect(strategy.chooseEvidenceRequest(invalid,at)).toBeNull();
        // A future, shortened, extended or duplicated commitment cannot
        // be silently reissued with the current clock and a fresh deadline.
        for (const patch of [{dueAt:null},{dueAt:new Date(+at+1).toISOString()},
          {expiresAt:new Date(Date.parse(next!.expiresAt!)-1).toISOString()},
          {expiresAt:new Date(Date.parse(next!.expiresAt!)+1).toISOString()}]) {
          const revision=structuredClone(review);
          const bound=[revision.next,...revision.pending].find(d=>d.proposalKey===next!.proposalKey)!;
          Object.assign(bound,patch);
          expect(strategy.chooseEvidenceRequest(revision,at),JSON.stringify(patch)).toBeNull();
        }
        expect(strategy.chooseEvidenceRequest({...review,pending:[...review.pending,next!]},at)).toBeNull();
        if(mode==="design") {
          expect(JSON.parse(next!.reason.split(" for ")[1]!.split(" at fee")[0]!)).toEqual({batches:1,layers:2});
          expect(review.method?.content).toContain("10 permitted inputs");
          break;
        }
        if(mode==="quoted"){
          expect(review.method?.content).toContain("Maximum fees 20.");
          expect(next!.reason).toContain("Separate permission");
          break;
        }
        // Cross-owner acceptance gate. In this mode the source must see
        // its own authorized worker receipt before it can release anything.
        {
          const {rows: receipts} = await admin.query(`SELECT
            a.state AS assignment, q.status AS query, m.reserved_micros > 0 AS funded,
            a.started_at < LEAST(m.deadline_at,$9::timestamptz)
              AND a.completed_at < LEAST(m.deadline_at,$9::timestamptz) AS timely,
            q.id = $11::uuid AS reported
            FROM finnor_os.work_mandate_attempts m
            JOIN finnor_os.workforce_assignments a ON a.tenant_id=m.tenant_id AND a.id=m.assignment_id
              AND a.work_id=m.work_id AND a.agent_revision_id=m.agent_revision_id
            JOIN finnor_os.work_objective_steps s ON s.tenant_id=m.tenant_id AND s.work_id=m.work_id
              AND s.id=m.step_id AND s.objective_revision=m.generation
              AND s.plan_revision_id=m.plan_id AND s.plan_node_id=m.node_id
            JOIN finnor_os.work_query_executions q ON q.tenant_id=m.tenant_id
              AND q.work_id=m.work_id AND q.id=s.query_execution_id AND q.work_input_id=$10
            WHERE m.tenant_id=$1 AND m.work_id=$2 AND m.revision=$3 AND m.proposal_key=$4
              AND m.evidence_digest=$5 AND m.generation=$6 AND m.policy_epoch=$7 AND m.activity=$8`,
            [tenantId,workId,review.revision,next!.proposalKey,review.evidenceDigest,review.generation,
              review.policy?.epoch??1,next!.activity,next!.expiresAt,workInputId,view.decisionRead?.executionId]);
          expect(receipts, "Expected one current worker receipt for this evidence duty").toEqual([{
            assignment:"completed", query:"succeeded", funded:true, timely:true, reported:true,
          }]);
          expect(view.decisionRead?.proposalKey).toBe(next!.proposalKey);
        }
        // Emulate a responsive evidence source only after commit. The
        // ordinary world read itself never constitutes a job observation.
        await supply(stage+2);
        await recoverRunnableObjectives(tenantId);
      }
      expect(seen.size).toBe(mode==="disabled"?0:mode==="active"?2:1);
      expect((await http.read("works/"+workId,"other")).status).toBe(404);
      expect((await admin.query("SELECT id FROM finnor_os.domain_actions WHERE tenant_id=$1 AND work_id=$2",[tenantId,workId])).rows).toEqual([]);
      const latest=(await revisions()).at(-1)!;
      const {rows:[usage]}=await admin.query(`SELECT query_count,step_count,reserved_estimated_cost_micros
        FROM finnor_os.work_objective_loops WHERE tenant_id=$1 AND work_id=$2`,[tenantId,workId]);
      // Durations from durable rows include retries and wait time. Keep
      // proposal keys, evidence payloads and actor identities out of traces.
      const {rows:attempts}=await admin.query(`SELECT
        round(extract(epoch FROM a.started_at-a.created_at)*1000) AS queue_ms,
        round(extract(epoch FROM a.completed_at-a.started_at)*1000) AS worker_ms,
        q.duration_ms AS query_ms, a.state AS assignment, q.status AS query,
        m.proposal_key IS NOT NULL AND m.proposal_key IN
          (SELECT p->>'proposalKey' FROM jsonb_array_elements(
            (r.body->'pending') || jsonb_build_array(r.body->'next')) p
            WHERE p->>'proposalKey' ~ '/ask-[a-f0-9]{64}$') AS evidence_request
        FROM finnor_os.work_mandate_attempts m
        JOIN finnor_os.workforce_assignments a ON a.id=m.assignment_id AND a.tenant_id=m.tenant_id AND a.work_id=m.work_id
        JOIN finnor_os.work_mandate_revisions r ON r.tenant_id=m.tenant_id AND r.work_id=m.work_id AND r.revision=m.revision
        JOIN finnor_os.work_objective_steps s ON s.tenant_id=m.tenant_id AND s.work_id=m.work_id AND s.id=m.step_id
        LEFT JOIN finnor_os.work_query_executions q ON q.tenant_id=m.tenant_id AND q.work_id=m.work_id AND q.id=s.query_execution_id
        WHERE m.tenant_id=$1 AND m.work_id=$2 ORDER BY m.revision,a.created_at`,[tenantId,workId]);
      process.stdout.write("DECIDE signed result "+JSON.stringify({mode,requests:seen.size,usage,attempts,
        selected:latest.selected.map(k=>k.split("/")[0]),net:latest.proposals.find(p=>latest.selected.includes(p.key))?.projectedNet})+"\n");
      off?.mockRestore();
    }
  } finally {
    vi.restoreAllMocks();
    stop.abort();
    await http?.close();
    await heartbeat?.markDraining();
    await closePool();
    await admin.end();
    vi.unstubAllEnvs();
  }
},300000);

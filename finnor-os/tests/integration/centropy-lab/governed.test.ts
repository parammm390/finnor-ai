import {generateKeyPairSync,randomUUID,sign,randomBytes} from "node:crypto";
import {expect,it,vi} from "vitest";
import pg from "pg";
import {withTenant,transactionClient,closePool,configureTenantVertical} from "@finnor/db";
import {createFund} from "@finnor/private-equity";
import {createEvidenceSourceTx,appendEvidenceVersionTx} from "@finnor/memory";
import {assertDisposableDatabaseTarget} from "../../../packages/db/production-target-guard";
import {mandateHeadTx,appendMandateRevisionTx} from "../../../packages/db/mandate-revisions";
import {canonicalJson,sha256} from "../../../packages/planning/src/canonical";
import {inspectMissionTx} from "../../../packages/orchestration/src/mandate-progress";
import {investigateOperatingCostsTx} from "../../../packages/orchestration/src/mandate-operating-research";
import {proposeStrategies,challengeStrategies} from "../../../packages/orchestration/src/mandate-strategy";
import {researchScope,roster,decisionIdentity} from "../../../packages/orchestration/src/centropy-lab/protocol";
import {learningDigest} from "../../../apps/worker/src/handlers/learning-digest";
import {startHeartbeat} from "../../../apps/worker/src/heartbeat";
import {requireInteractiveWorkerReady} from "../../../apps/api/lib/worker-readiness";
import {browserHttpFixture} from "../../../scripts/v2/browser-http-fixture.mjs";

it.skipIf(process.env.FINNOR_LAB_DISPOSABLE!=="1")("keeps a signed Work on its fallback until precommitted independent cuts and an approval, then rolls back on a new source version",async()=>{
  const url=new URL(process.env.DATABASE_URL!);
  if(url.hostname!=="127.0.0.1" || !/^\/finnor_scope3_cert_[a-f0-9_]+$/.test(url.pathname)) throw Error("Local disposable fixture required");
  assertDisposableDatabaseTarget(url.toString(),"LAB signed journey");
  const admin=new pg.Client({connectionString:url.toString()});
  await admin.connect();
  const tenantId=randomUUID(),actor=randomUUID(),other=randomUUID(),role=randomUUID(),companyId=randomUUID();
  const ctx={tenantId,userId:actor,employeeId:actor,role:"owner" as const};
  const stop=new AbortController();
  let heartbeat:ReturnType<typeof startHeartbeat>|undefined;
  let http:Awaited<ReturnType<typeof browserHttpFixture>>|undefined;
  const local=globalThis.fetch;
  try{
    vi.stubGlobal("fetch",async (request:RequestInfo|URL,init?:RequestInit)=>{
      if(new URL(request instanceof Request ? request.url : String(request)).hostname!=="127.0.0.1") throw Error("Outbound test request");
      return local(request,init);
    });
    await admin.query("SET app.test_vertical_mode='explicit'");
    await admin.query("INSERT INTO finnor_os.tenants(id,client_key,name) VALUES ($1,$2,'Study')",[tenantId,randomUUID()]);
    for(const id of [actor,other]) await admin.query(`INSERT INTO finnor_os.users(id,tenant_id,email,role,status,display_name)
       VALUES($1,$2,$3,'owner','active','Fixture owner')`,[id,tenantId,id+"@test.invalid"]);
    await admin.query("INSERT INTO finnor_os.external_organizations(id,tenant_id,organization_key,name,kind) VALUES ($1,$2,$3,'Company','other')",[companyId,tenantId,randomUUID()]);
    await admin.query("INSERT INTO finnor_os.employee_roles(id,tenant_id,key,name) VALUES($1,$2,$3,'Fixture role')",[role,tenantId,randomUUID()]);
    await admin.query("INSERT INTO finnor_os.employee_role_assignments(tenant_id,employee_id,role_id,resource_scope) VALUES($1,$2,$3,$4)",[tenantId,actor,role,{kind:"tenant"}]);
    await admin.query(`INSERT INTO finnor_os.role_authority_grants(tenant_id,role_id,capability,resource_type,effect,max_risk,approval_required)
      VALUES($1,$2,'*','*','allow','high',false)`,[tenantId,role]);
    const password=randomBytes(24).toString("hex");
    await admin.query("ALTER ROLE finnor_app LOGIN PASSWORD '"+password+"'");
    url.username="finnor_app";url.password=password;
    await closePool();
    vi.stubEnv("DATABASE_URL",url.toString());
    vi.stubEnv("HEALTHCHECK_PING_URL",undefined);
    vi.stubEnv("AUTH_DEV_BYPASS",undefined);
    vi.stubEnv("SECRETS_PROVIDER","env");
    await configureTenantVertical({tenantId,verticalKey:"private_equity",expectedVersion:0,createdBy:actor,sourceSystem:"integration:lab"});
    const fund=await createFund({auth:ctx},{name:"Test fund",baseCurrency:"USD",vintageYear:2026});
    const root={entityType:"pe_fund",entityId:String(fund.row.id)};
    heartbeat=startHeartbeat(1000,stop.signal);
    await vi.waitFor(requireInteractiveWorkerReady,{timeout:5000});
    http=await browserHttpFixture(admin,tenantId,actor,other);
    const accepted=await http.request("actions",{instruction:"Generate $100 million in additional net profit across my portfolio over the next twelve months. Preserve liquidity, respect existing obligations and operate within your approved authority.",
      activeContext:{version:1,capturedAt:new Date().toISOString(),source:"text",selectedEntities:[],excludedEntities:[],
        businessRoot:root,surface:{id:"world",route:"/centropy",spatialState:"detail"},filters:[]},channel:"text",idempotencyKey:randomUUID()});
    expect(accepted.status).toBe(202);
    const {workId,workInputId}=accepted.body;
    const load=()=>withTenant(tenantId,async db=>{
      const c=transactionClient(db);
      const head=await mandateHeadTx(c,tenantId,workId);
      return inspectMissionTx(c,ctx,head!.current);
    },actor);
    const initial=await load(),period=initial.current.mandate.period!;
    const sources:string[]=[];
    for(let i=0;i<3;i++)sources.push((await withTenant(tenantId,db=>createEvidenceSourceTx(db,tenantId,
      {sourceType:"tenant_observation",sourceKey:randomUUID(),title:"Validation record"}))).id);
    const record={version:1,workInputId,root,basis:{companyId,reportingEntityId:companyId,perimeter:"Fund I",accountingBasis:"accrual",currency:"USD",
      liquidityFloor:"15000",availableCash:"55000",fundingCap:"25000",approvalLimit:"15000",commitments:[],reservedDecisions:[],
      incrementalCosts:"Direct and opportunity costs",baseline:{period,annualRevenue:"1000000",withoutProgramme:"100000",matchedMetric:"incremental_net_profit",
        comparatorProtocolRef:{owner:"development",version:"1",id:randomUUID(),contentDigest:"5".repeat(64)}}},
      opportunities:[{key:"retain",lever:"Renew",activity:"procurement",exposure:"plant",cost:"50",cashRequired:"50",contribution:"350",evidence:"Standing quote"},
        {key:"process",lever:"Change routing",activity:"capacity",exposure:"plant",cost:"50",cashRequired:"50",contribution:"0",evidence:"paired-costs-v2:"+sources.join(":")}]};
    const post=await http.request("works/"+workId+"/objective",{command:"record_evidence",expectedSequence:0,expectedRevision:1,profile:record});
    expect(post.status,JSON.stringify(post.body).slice(0,200)).toBe(201);
    const setup=await load();
    const scope=researchScope(setup.current,sources);
    const keys=Array.from({length:4},()=>generateKeyPairSync("ed25519"));
    const purposes=["history","validation","replication","approval"] as const;
    const pins=Object.fromEntries(purposes.map((name,i)=>[name,keys[i]!.publicKey.export({type:"spki",format:"pem"}).toString()]));
    vi.stubEnv("FINNOR_LAB_VERIFIERS",JSON.stringify(pins));
    const attest=(idx:number,content:unknown)=>sign(null,Buffer.from(canonicalJson({purpose:purposes[idx],scope,content})),keys[idx]!.privateKey).toString("base64url");
    const publish=(index:number,doc:unknown,historyVersion?:string,adoptionMs=10)=>withTenant(tenantId,db=>
      appendEvidenceVersionTx(db,tenantId,sources[index]!,{content:JSON.stringify(doc),
        snapshot:{usableUntil:period.endAt,adoptionMs,historyVersion},entityRefs:[{type:root.entityType,id:root.entityId}]}));
    const panel=(s:number)=>{
      const rows=Array.from({length:32},(_,i)=>{
        const control=1000+100*s+i;
        return {id:"c"+s+"-"+i,x:[i%2],control,alternative:control+(i%2?160:-100),placebo:0,intact:true};
      });
      return {schema:"finnor.paired-costs.v2" as const,workInputId:String(workInputId),opportunity:"process",
        terms:{id:"method",unit:"USD",volume:32,ticksPerUnit:1,features:["mode"],fixedCost:50,materiality:1},
        measurements:{rows,operator:"office"+s,instrument:"meter"+s,error:0},
        sample:{site:"site"+s,acquiredAt:Date.now(),cohort:rows.map(row=>({id:row.id,original:"orig"+row.id,cluster:"cluster"+row.id})),
          reference:"reference"+s,calibration:sha256(["controls",s]),controls:[0,1000,2000].map(truth=>({truth,reading:truth}))}};
    };
    const deadline=Date.now()+300000;
    const terms=["without","build","buy","partner","hire","terms","substitute","stop"] as const;
    const charter={question:sha256("question"),priorArt:[sha256(1)],rivals:[sha256(2),sha256(3)],
      prediction:sha256(4),falsifier:sha256(5),fallback:sha256(6),selection:sha256(7),
      validationRoster:roster(panel(1).sample),replicationRoster:roster(panel(2).sample),
      eligibility:{mechanism:sha256("mechanism"),incentive:sha256("terms"),purpose:"routing",features:[{name:"mode",quantity:"mode",unit:"class"}]},
      need:{threshold:10,cashLimit:50,deadline,alternatives:terms.map(route=>({route,evidence:sha256(route),leadMs:0,adoptionMs:10,
        rights:"verified",usableUntil:deadline,successBps:10000,gross:route==="build"?1600:route==="stop"?0:300,failureLoss:0,
        cost:{development:route==="build"?50:0,access:0,adoption:0,rights:0,replication:0,maintenance:0,compute:0,verification:0,delay:0,displacement:0}}))}};
    const history={...panel(0),stage:"history",charter:{...charter,registeredAt:Date.now()}};
    const training=await publish(0,{...history,signature:attest(0,history)});
    // These are the normal inspection, proposal, comparison and append
    // boundaries. This test explicitly advances them without a queue clock.
    async function advance(phase:"propose"|"challenge") {
      return withTenant(tenantId,async db=>{
        const c=transactionClient(db),head=await mandateHeadTx(c,tenantId,workId,true);
        const {current:r,profile,studies}=await inspectMissionTx(c,ctx,head!.current);
        expect(studies.length).toBe(1);
        if(phase==="propose"){
          r.event="proposed";
          r.proposals=proposeStrategies(profile,r.readId,r.research);
          delete r.method;
        }
        await investigateOperatingCostsTx(c,r,studies,profile,phase,false);
        if(phase==="challenge"){
          r.event="challenged";
          Object.assign(r,challengeStrategies(r.mandate,r.proposals,r.measures.gap,r.unknowns,r.policy));
        }
        r.observedAt=new Date().toISOString();
        r.revision++;
        await appendMandateRevisionTx(c,r,true);
        return r;
      },actor);
    }
    const predicted=await advance("propose");
    expect(predicted.method?.comparison, predicted.method?.content).toMatchObject({validation:null,replication:null});
    const registration=predicted.method!.digest;
    await new Promise(resolve=>setTimeout(resolve,15));
    const va={...panel(1),stage:"validation" as const,registration};
    const a={...va,signature:attest(1,va)};
    await publish(1,a,training.versionId);
    await new Promise(resolve=>setTimeout(resolve,10));
    const vb={...panel(2),stage:"replication" as const,registration};
    const b={...vb,signature:attest(2,vb)};
    let saved:unknown,sourceVersion=0;
    const decide=async (decision:"shadow"|"canary"|"rollback"|"released",key=3,observed=b,maxVolume=32)=>{
      const gate={decision,sourceVersion:++sourceVersion,issuedAt:Date.now(),expiresAt:deadline,maxVolume,users:[actor],
        decisionDigest:decisionIdentity(registration,a,observed)};
      const doc={...observed,gate:{...gate,signature:attest(key,gate)}};
      if(decision==="canary"&&key===3 && observed===b && maxVolume===32) saved=doc;
      await publish(2,doc,training.versionId);
      await advance("propose");
      const r=await advance("challenge");
      expect(r.measures.netProfit).toBeNull();
      return r;
    };
    const held=await decide("shadow");
    expect(held.selected).toEqual(["record/retain"]);
    expect(held.method?.content).toContain("shadow");
    const self=await decide("canary",2);
    expect(self.selected).toEqual(["record/retain"]);
    expect((await decide("released")).selected).toEqual(["record/retain"]); // no field receipt
    expect((await decide("canary",3,b,31)).selected).toEqual(["record/retain"]);
    const copied=structuredClone(vb);
    copied.sample.cohort[0]!.cluster=va.sample.cohort[0]!.cluster;
    const copiedDecision=await decide("canary",3,{...copied,signature:attest(2,copied)});
    expect(copiedDecision.selected).toEqual(["record/retain"]);
    const uncertain=structuredClone(vb);
    uncertain.sample.controls[1]!.reading++;
    expect((await decide("canary",3,{...uncertain,signature:attest(2,uncertain)})).selected).toEqual(["record/retain"]);
    const released=await decide("canary");
    expect(released.selected,released.method?.content).toEqual(["record/process"]);
    expect(released.proposals.find(p=>p.key==="record/process")?.projectedNet).toBe("1450");
    const reverted=await decide("rollback");
    expect(reverted.selected).toEqual(["record/retain"]);
    expect(reverted.proposals.find(p=>p.key==="record/process")?.projectedNet).toBeNull();
    expect((await http.read("works/"+workId,"other")).status).toBe(404);
    expect((await load()).current.selected).toEqual(["record/retain"]);
    // Republishing the old approval under a changed availability snapshot
    // cannot undo a rollback.
    await publish(2,Object.fromEntries(Object.entries(saved as object).reverse()),training.versionId,11);
    await advance("propose");
    const replayed=await advance("challenge");
    expect(replayed.selected).toEqual(["record/retain"]);
    // Run the real daily handler twice. A review stages exactly one owner
    // finding. It can never create a draft external action by itself.
    const now=Date.now();
    const forecast={schema:"centropy.technology-watch.v1",tenantId,id:"bench",domain:"infrastructure",
      registeredAt:new Date(now-120*86400000).toISOString(),resolvesAt:new Date(now+300*86400000).toISOString(),
      source:{document:sha256(1),level:"claim",publishedAt:new Date(now-124*86400000).toISOString()},
      incumbent:sha256(2),candidate:sha256(3),bottleneck:"rate",probabilityBps:6000,baseRateBps:5000,
      event:sha256(4),customerEffect:sha256(5),interface:sha256(6),permission:sha256(7),thesis:sha256(8),fallback:sha256(9),
      evaluationBudgetMicros:3000,expectedEvaluationMicros:2500};
    vi.stubEnv("FINNOR_LAB_FORECAST_KEY",pins.history);
    vi.stubEnv("FINNOR_LAB_RESOLUTION_KEY",pins.validation);
    vi.stubEnv("FINNOR_LAB_WATCH",JSON.stringify([{forecast,signature:
      sign(null,Buffer.from(canonicalJson(forecast)),keys[0]!.privateKey).toString("base64url")}]));
    await Promise.all([learningDigest({tenantId}),learningDigest({tenantId})]);
    const watch=await admin.query("SELECT details,drafted_action_id FROM finnor_os.scan_findings WHERE tenant_id=$1 AND scan_type='technology_review'",[tenantId]);
    expect(watch.rows).toHaveLength(1);
    expect(watch.rows[0]).toMatchObject({drafted_action_id:null,details:{decision:"compare_bottleneck",executionAuthorityGranted:false}});
  }finally{
    stop.abort();
    await heartbeat?.markDraining();
    await http?.close();
    await closePool();
    await admin.end();
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
  }
},120000);

import assert from "node:assert/strict";
import { randomUUID, createHash } from "node:crypto";
import { once } from "node:events";
import { mkdtemp } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import EmbeddedPostgres from "embedded-postgres";
import pg from "pg";

// Distinct claims at the fixed-slot owner, not duplicate HTTP deliveries.
const listener=createServer().listen(0,"127.0.0.1");
await once(listener,"listening");
const {port}=listener.address();
await new Promise(resolve=>listener.close(resolve));
const db=new EmbeddedPostgres({databaseDir:await mkdtemp(join(tmpdir(),"s5-slot-")),
  user:"finnor",password:"finnor",port,persistent:false,onLog(){},
  postgresFlags:["-c","unix_socket_directories=","-c","listen_addresses=127.0.0.1"]});
const url=`postgres://finnor:finnor@127.0.0.1:${port}/finnor`;
Object.assign(process.env,{NODE_ENV:"test",FINNOR_TEST_MANAGED_EXTENSIONS:"omit",
  DATABASE_URL:`postgres://finnor_app:finnor_app@127.0.0.1:${port}/finnor`});
const admin=new pg.Client({connectionString:url});
const {closePool,configureTenantVertical}=await import("@finnor/db");
try {
  await db.initialise(); await db.start(); await db.createDatabase("finnor");
  const {migrate}=await import("../../packages/db/migrate.ts");
  await migrate(url);
  await admin.connect();
  await admin.query("ALTER ROLE finnor_app LOGIN PASSWORD 'finnor_app'");
  const {putAllocationResource,reserveEligibilityTestCapacity}=await import("../../packages/private-equity/src/allocation-store.ts");
  const tenantId=randomUUID(), userId=randomUUID(), entity=randomUUID();
  await admin.query("INSERT INTO finnor_os.tenants(id,client_key,name) VALUES($1,$2,'slot test')",[tenantId,randomUUID()]);
  await admin.query("INSERT INTO finnor_os.users(id,tenant_id,email,role,status) VALUES($1,$2,'slot@example.test','owner','active')",[userId,tenantId]);
  await configureTenantVertical({tenantId,verticalKey:"private_equity",expectedVersion:0,createdBy:userId,sourceSystem:"s5:e2e"});
  const ctx={auth:{tenantId,userId,employeeId:userId,role:"owner"}};
  const root={entityType:"pe_deal",entityId:randomUUID()};
  const ref=id=>({owner:"BUSINESS_OWNER",id,version:"fixture-1",contentDigest:createHash("sha256").update(id).digest("hex")});
  const startAt=new Date().toISOString(), validUntil=new Date(Date.now()+7200000).toISOString();
  const slot={schema:"finnor.allocation-resource.v1",resourceId:"one-slot",tenantId,ownerRef:ref(userId),
    legalEntityRef:ref(entity),scopeRef:ref(entity),permittedRoots:[root],rightsRef:"slot",sourceRef:ref("slot"),
    unit:"test-award-slot",currency:null,kind:"CUMULATIVE_EXPENDITURE",resourceClass:"OPERATIONAL_CAPACITY",
    horizon:{startAt,periodMs:3600000,periods:1},asOf:startAt,knowledgeAt:startAt,validUntil,beliefPins:[],
    availability:["1","1"].map(amount=>({amount,basis:"REPORTED_AVAILABLE"})),existingUse:["0","0"],
    safetyMargin:"0",covenants:[],revoked:false,qualification:"AUTHENTICATED_OWNER_ASSERTION_UNADMITTED"};
  const issued=await putAllocationResource(ctx,slot,null);
  const {version,...identity}=issued.ref;
  const requests=[randomUUID(),randomUUID()].map(workId=>({workId,root,resourceRefs:[{...identity,revision:version}],
    idempotencyKey:"claim:"+workId,validUntil:new Date(Date.parse(startAt)+60000).toISOString()}));
  const reserve=input=>reserveEligibilityTestCapacity(ctx,input);
  const results=await Promise.allSettled(requests.map(reserve));
  const winner=results.findIndex(r=>r.status==="fulfilled");
  assert.notEqual(winner,-1,String(results[0].reason));
  assert.equal(results[1-winner].reason?.code,"ORIGINAL_PORTFOLIO_PRIMARY_CAPACITY_EXHAUSTED");
  const read=async()=> (await admin.query("SELECT reservation_id,status,envelopes,revision,revocation_reason FROM finnor_os.s5_reservations WHERE tenant_id=$1",[tenantId])).rows;
  const before=await read();
  assert.equal(before.length,1);
  assert.equal(before[0].reservation_id,results[winner].value.reservationRef.id);
  assert.deepEqual(before[0].envelopes[0].quantities,["1","0"]);
  assert.deepEqual(await reserve(requests[winner]),results[winner].value);
  assert.deepEqual(await read(),before);
  await putAllocationResource(ctx,{...slot,revoked:true},issued.ref);
  const after=await read();
  assert.equal(after.length,1);
  assert.equal(after[0].status,"RESERVED");
  assert.equal(after[0].revocation_reason,"RESOURCE_REVISION_CHANGED");
  assert.equal(after[0].revision,before[0].revision+1);
  await assert.rejects(reserve(requests[1-winner]), error=>error.code==="PRIMARY_ORIGINAL_RESOURCES_UNAVAILABLE");
  assert.deepEqual(after[0].envelopes,before[0].envelopes);
  console.log("2 distinct slot claims, 1 durable hold, stable replay, exposure retained after revocation");
} finally {
  await closePool(); await admin.end(); await db.stop();
}

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { once } from "node:events";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import EmbeddedPostgres from "embedded-postgres";
import pg from "pg";
import { browserHttpFixture } from "../v2/browser-http-fixture.mts";

const out = resolve(process.argv[2] ?? "");
const grantTransitions = Number(process.argv[3] ?? 100);
assert(process.argv[2] && Number.isInteger(grantTransitions) && grantTransitions >= 2 && grantTransitions <= 1000);
assert.equal(process.version, "v22.22.3");
const root = execFileSync("git", ["rev-parse","--show-toplevel"], {encoding:"utf8"}).trim();
assert(!out.startsWith(root + "/") && out !== root);
assert.equal(execFileSync("git", ["status","--porcelain"], {encoding:"utf8"}), "");
const revision = execFileSync("git", ["rev-parse","HEAD"], {encoding:"utf8"}).trim();
await mkdir(out, {mode:0o700});
const socket = createServer().listen(0, "127.0.0.1");
await once(socket, "listening");
const address = socket.address();
assert(address && typeof address !== "string");
const { port } = address;
await new Promise<void>((done, reject) => socket.close(error => error ? reject(error) : done()));
const directory = await mkdtemp(join(tmpdir(), "finnor-v5-authority-pg-"));
const db = new EmbeddedPostgres({databaseDir:directory,user:"finnor",password:"finnor",port,persistent:false,
  postgresFlags:["-c","unix_socket_directories=","-c","listen_addresses=127.0.0.1","-c","track_commit_timestamp=on","-c","max_connections=28"],onLog(){}});
const adminUrl = `postgres://finnor:finnor@127.0.0.1:${port}/finnor`;
const appUrl = `postgres://finnor_app:finnor_app@127.0.0.1:${port}/finnor`;
Object.assign(process.env, { NODE_ENV:"test", SECRETS_PROVIDER:"env", FINNOR_TEST_MANAGED_EXTENSIONS:"omit",
  FINNOR_DB_POOL_MAX:"8", AUTH_DEV_BYPASS:"0", LOG_LEVEL:"silent", DATABASE_URL:appUrl });
type Timing = {kind:string; committedAt:string; effectiveAt:string; observedAt:string; observationElapsedMs:number; correct:boolean; expected:unknown; observed:unknown};
const observations: Timing[] = [];
const controls: unknown[] = [];
let incorrectlyObserved = false;
let admin: pg.Client | undefined;
let signed: Awaited<ReturnType<typeof browserHttpFixture>> | undefined;
const nowMicros = () => Math.floor((performance.timeOrigin + performance.now()) * 1000);
const dateMicros = (s: string) => Date.parse(s.slice(0,19) + "Z") * 1000 + Number(s.slice(20,-1).padEnd(6,"0"));
function observed(kind: string, committedAt: string, effectiveAt: string, when: number, expected: unknown, answer: unknown) {
  assert(committedAt && effectiveAt);
  const elapsed = when - Math.max(dateMicros(committedAt), dateMicros(effectiveAt));
  observations.push({kind, committedAt, effectiveAt, observedAt:new Date(when / 1000).toISOString(),
    observationElapsedMs:elapsed / 1000, correct:JSON.stringify(expected)===JSON.stringify(answer) && elapsed>=0, expected, observed:answer});
}

const startedAt = new Date().toISOString();
try {
  await db.initialise();
  await db.start();
  await db.createDatabase("finnor");
  const {migrate} = await import("../../packages/db/migrate.ts");
  await migrate(adminUrl);
  admin = new pg.Client({connectionString:adminUrl});
  await admin.connect();
  const query = (sql: string, args?: unknown[]) => admin!.query(sql,args);
  await query("ALTER ROLE finnor_app LOGIN PASSWORD 'finnor_app'");
  assert.equal((await query("SHOW server_version")).rows[0].server_version,"18.4");
  assert.equal((await query("SHOW max_connections")).rows[0].max_connections,"28");
  const [tenant, approver, steward, work, relatedWork, action, allowRole, denyRole, assignment, chain, decision, request] =
    Array.from({length:12}, () => randomUUID()) as [string,string,string,string,string,string,string,string,string,string,string,string];
  await query("INSERT INTO finnor_os.tenants(id,client_key,name) VALUES($1,$2,'V5 disposable authority owner')",[tenant,randomUUID()]);
  await query("INSERT INTO finnor_os.users(id,tenant_id,email,role,status) VALUES($1,$2,$3,'owner','active'),($4,$2,$5,'owner','active')",
    [approver,tenant,`${approver}@authority.test.invalid`,steward,`${steward}@authority.test.invalid`]);
  const {configureTenantVertical, closePool, getPool} = await import("../../packages/db/index.ts");
  process.env.DATABASE_URL = adminUrl;
  await configureTenantVertical({tenantId:tenant,verticalKey:"private_equity",expectedVersion:0,createdBy:steward,sourceSystem:"v5-authority-fixture"});
  await closePool();
  process.env.DATABASE_URL = appUrl;
  const role = (await getPool().query("SELECT current_user")).rows[0].current_user;
  assert.equal(role,"finnor_app");
  await query("UPDATE finnor_os.employee_role_assignments SET active=false WHERE tenant_id=$1 AND employee_id=$2",[tenant,approver]);
  await query(`INSERT INTO finnor_os.works(id,tenant_id,initial_channel,initial_instruction,created_by,current_owner_id,assigned_to)
    VALUES($1,$3,'text','Review the original terms',$4,$5,$5),($2,$3,'text','Check the related terms',$4,$5,$5)`,
    [work,relatedWork,tenant,steward,approver]);
  await query("INSERT INTO finnor_os.employee_roles(id,tenant_id,key,name) VALUES($1,$3,'v5-allow','Review'),($2,$3,'v5-deny','Limited review')",
    [allowRole,denyRole,tenant]);
  const capability = "approve:clarification_request";
  const scope = (ids: string[]) => JSON.stringify({kind:"resources",resourceType:"work",resourceIds:ids});
  await query(`INSERT INTO finnor_os.employee_role_assignments(id,tenant_id,employee_id,role_id,resource_scope)
    VALUES($1,$2,$3,$4,$5::jsonb), (gen_random_uuid(),$2,$3,$6,$7::jsonb)`,
    [assignment,tenant,approver,denyRole,scope([relatedWork]),allowRole,scope([work,relatedWork])]);
  await query(`UPDATE finnor_os.employee_role_assignments SET active=false WHERE id=$1`,[assignment]);
  await query(`INSERT INTO finnor_os.role_authority_grants(tenant_id,role_id,capability,resource_type,effect,max_risk)
    VALUES($1,$2,$4,'work','allow','high'),($1,$3,$4,'work','deny','high'),($1,$2,'query:work_list','work','allow','low')`,
    [tenant,allowRole,denyRole,capability]);
  const resources = [{type:"work",id:work},{type:"work",id:relatedWork}];
  await query(`INSERT INTO finnor_os.domain_actions(id,tenant_id,work_id,initiated_by,action_type,payload,status,authority_context)
    VALUES($1,$2,$3,$4,'clarification_request','{}','pending',$5::jsonb)`,[action,tenant,work,approver,JSON.stringify({risk:"medium",resources})]);
  await query("INSERT INTO finnor_os.approval_chains(id,tenant_id,key,name) VALUES($1,$2,'v5-reviewed-work','Reviewed Work')",[chain,tenant]);
  await query("INSERT INTO finnor_os.approval_chain_steps(tenant_id,approval_chain_id,sequence,approver_capability) VALUES($1,$2,1,$3)",[tenant,chain,capability]);
  await query(`INSERT INTO finnor_os.authority_decisions(id,tenant_id,employee_id,authority_revision,operation,capability,risk,outcome,reason_code,approval_chain_id,work_id,domain_action_id)
    VALUES($1,$2,$3,(SELECT revision FROM finnor_os.authority_states WHERE tenant_id=$2),'action','action:clarification_request','medium','approval_required','registered_fixture_approval',$4,$5,$6)`,
    [decision,tenant,approver,chain,work,action]);
  await query(`INSERT INTO finnor_os.authority_approval_requests(id,tenant_id,domain_action_id,requester_id,authority_decision_id,approval_chain_id)
    VALUES($1,$2,$3,$4,$5,$6)`,[request,tenant,action,approver,decision,chain]);
  await query(`INSERT INTO finnor_os.authority_approval_request_steps(tenant_id,approval_request_id,sequence,approver_capability)
    VALUES($1,$2,1,$3)`,[tenant,request,capability]);
  signed = await browserHttpFixture(admin,tenant,approver,steward);
  const approval = async () => {
    const r = await signed!.read("actions/pending");
    return {status:r.status,eligible:r.body.actions?.find((row:{id:string}) => row.id===action)?.canCurrentEmployeeApprove ?? null};
  };
  const commit = async (xid: string) => (await query(`SELECT to_char(pg_xact_commit_timestamp($1::xid) AT TIME ZONE 'UTC',
    'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS t`,[xid])).rows[0].t as string;
  assert.deepEqual(await approval(),{status:200,eligible:true});
  assert.equal((await signed.read(`works/${work}`)).status,200);
  const preparationFinishedAt = new Date().toISOString();
  for (let i=0; i<grantTransitions; i++) {
    const deny = i%2===0;
    const changed = await query("UPDATE finnor_os.employee_role_assignments SET active=$2 WHERE id=$1 AND active<>$2 RETURNING xmin",
      [assignment,deny]);
    assert.equal(changed.rowCount,1);
    const answer = await approval(), seen = nowMicros(), time = await commit(changed.rows[0].xmin);
    observed("grant",time,time,seen,{status:200,eligible:!deny},answer);
  }
  const policyPath = `policies/${tenant}/clarification_request`;
  const warm = await signed.read(policyPath,"other");
  assert.equal(warm.status,404);
  for (let i=0; i<grantTransitions; i++) {
    const requiresConfirmation = i%2===0;
    const put: {status:number;body:{policy:{id:string;version:number}}} = await signed.request(policyPath, {policy:{threshold:i+1},requiresConfirmation},"other",signed.origin,"PUT");
    assert.equal(put.status,200,JSON.stringify(put.body));
    const read = await signed.read(policyPath,"other"), seen = nowMicros();
    const [row] = (await query(`
      SELECT xmin,to_char(effective_from AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS effective
      FROM finnor_os.domain_policy_revisions WHERE tenant_id=$1 AND policy_id=$2 AND version=$3
    `,[tenant,put.body.policy.id,put.body.policy.version])).rows;
    observed("policy",await commit(row.xmin),row.effective,seen,
      {status:200,version:i+1,requiresConfirmation,threshold:i+1},
      {status:read.status,version:read.body.policy?.version,requiresConfirmation:read.body.policy?.requiresConfirmation,threshold:read.body.policy?.policy?.threshold});
  }

  const effectId = randomUUID();
  const effectHash = "a".repeat(64);
  await query(`INSERT INTO finnor_os.business_effects(id,tenant_id,domain_action_id,semantic_hash,scope_hash,operation_class,effect,status)
    VALUES($1,$2,$3,$4,$4,'external_side_effect',$5::jsonb,'compiled')`,
    [effectId,tenant,action,effectHash,JSON.stringify({schemaVersion:1,semanticHash:effectHash,source:{domainActionId:action}})]);
  await query("UPDATE finnor_os.domain_actions SET business_effect_id=$2 WHERE id=$1",[action,effectId]);
  const unbound = await approval();
  await query("UPDATE finnor_os.authority_approval_requests SET business_effect_id=$2,business_effect_hash=$3 WHERE id=$1",[request,effectId,effectHash]);
  const bound = await approval();
  controls.push({control:"exact_review_binding",expected:[false,true],observed:[unbound.eligible,bound.eligible]});
  assert.deepEqual([unbound,bound],[{status:200,eligible:false},{status:200,eligible:true}]);

  const timedGrant = (await query(`UPDATE finnor_os.employee_role_assignments SET active=true,
    effective_from=clock_timestamp()+interval '1 second',expires_at=clock_timestamp()+interval '2.3 seconds'
    WHERE id=$1 RETURNING effective_from,expires_at,xmin`,[assignment])).rows[0];
  const temporalStart = await commit(timedGrant.xmin);
  const before = await approval();
  const waitUntil = async (time: Date) => new Promise<void>(done => setTimeout(done, Math.max(0,time.getTime()-Date.now()+20)));
  await waitUntil(timedGrant.effective_from);
  const effective = await approval();
  await waitUntil(timedGrant.expires_at);
  const expired = await approval();
  controls.push({control:"timed_grant_without_second_commit",committedAt:temporalStart,effectiveAt:timedGrant.effective_from,
    expiresAt:timedGrant.expires_at,expected:[true,false,true],observed:[before.eligible,effective.eligible,expired.eligible]});
  assert.deepEqual([before,effective,expired], [{status:200,eligible:true},{status:200,eligible:false},{status:200,eligible:true}]);

  const switched = await signed.request(`works/${work}/handoff`,{targetEmployeeId:steward,note:"Authority fixture handoff"});
  assert.equal(switched.status,202,JSON.stringify(switched.body));
  const former = await signed.read(`works/${work}`), successor = await signed.read(`works/${work}`,"other");
  controls.push({control:"signed_handoff",expected:[404,200],observed:[former.status,successor.status]});
  assert.equal(former.status,404);assert.equal(successor.status,200);
  incorrectlyObserved = observations.some(row => !row.correct);
  const result = {schema:"finnor.v5.authority-transitions.v1",revision,status:incorrectlyObserved?"FAIL":"PASS",profile:{postgres:"18.4",connections:28,pool:8,offeredPerKind:grantTransitions,
    simultaneousTransitions:1,authAndDatabase:"disposable loopback"},startedAt,preparationFinishedAt,finishedAt:new Date().toISOString(),observations,controls};
  await writeFile(join(out,"authority-transitions.json"),JSON.stringify(result,null,2)+"\n",{flag:"wx"});
} catch (error) {
  await writeFile(join(out,"failed.json"),JSON.stringify({revision,observations,controls,error:String(error)},null,2)+"\n",{flag:"wx"});
  throw error;
} finally {
  await signed?.close();
  const {closePool} = await import("../../packages/db/index.ts");
  await closePool();
  await admin?.end();
  await db.stop();
}
process.exitCode = incorrectlyObserved ? 2 : 0;

import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import pg from "pg";
import { expect, it } from "vitest";
import { withTenantClientTransaction, closePool, configureTenantVertical, getPool, withTenant } from "@finnor/db";
import { assertDisposableDatabaseTarget } from "../../packages/db/production-target-guard";
import { createDocument, appendDocumentVersion } from "@finnor/data-platform";
import {
  addDealParty, createClosingItem, createDeal, createDeliverable, createDependency, createMilestone, createRequest,
  createWorkstream, executePrivateEquityOperationalQuery, fulfillRequest, markClosingItemReady, receiveDeliverable,
  acceptDeliverable, removeDependency, verifyClosingItem, type PeMutationContext, type PrivateEquityOperationalQueryResult,
} from "@finnor/private-equity";
import { configureAgentProfile } from "../../packages/orchestration/src/workforce-runtime";
import { createDefaultPluginRegistry } from "../../packages/orchestration/src/plugin-registry";
import { registerProvider } from "../../packages/orchestration/src/llm";
import { createWorker } from "../../apps/worker/src/index";
import { browserHttpFixture } from "../../scripts/v2/browser-http-fixture.mjs";
import { startWeekClosing } from "../fixtures/outcome-week-closing";

const baseline = "da69265f0c2bf42c431e5b8d53fbee33b9fcbb5a";
const logicalMonday = "2026-12-07T09:00:00Z";
const hourMs = 6_000;
const workerSlots = 4;
const workerPollMs = 2_000;
const cut = { stopHour: 9.15, resumeHour: 9.95 };
const budgets = { maxSteps: 24, maxActions: 1, maxQueries: 12, maxPlannerFailures: 3, maxConsecutiveNoProgress: 5 };
const definitions = [
  { packId: "deal_request_resolution", intent: "open_requests", type: "pe_request", event: "pe_request_fulfilled" },
  { packId: "critical_deal_dependency_resolution", intent: "critical_dependencies", type: "pe_dependency", event: "pe_dependency_removed" },
  { packId: "deal_to_verified_closing_readiness", intent: "closing_readiness", type: "pe_deal", event: "pe_deal_closing_ready" },
] as const;
const id = (n: number) => `f129c430-a8d3-42bd-9000-${n.toString(16).padStart(12, "0")}`;
const tenant = id(1), employee = id(2), reviewer = id(3), company = id(4), role = id(5);
const owner = { partyType: "employee", partyId: employee } as const;
const pe = (person: string): PeMutationContext => ({
  auth: { tenantId: tenant, userId: person, employeeId: person, role: "owner" },
  provenance: { sourceSystem: "fixture:outcome-pack-week", createdBy: person },
});

function fixture(index: number) {
  const pack = definitions[index % 3]!;
  const slot = Math.floor(index / 3);
  const day = Math.floor(slot / 8);
  const block = 8 * day;
  const lastThree = slot % 8 >= 5;
  const permanent = slot % 8 === 7;
  const late = slot % 8 === 6;
  const admission = block + (slot % 8) * 0.10 + (index % 3) * 0.025;
  const deadline = late ? block + 5 : permanent ? 42 : block + 7.85;
  const source = permanent ? null : late ? block + 5.5 : block + 1.25 + (slot % 8) * 0.25 + (lastThree ? 2 : 0);
  const clearance = source === null ? null : source + (pack.intent === "closing_readiness" ? 0.50 : 0.25);
  return {
    ...pack, workId: id(1000 + index), dealId: id(2000 + index), resourceId: id(3000 + index),
    lane: slot % 8, admission, deadline, source, clearance, late, permanent,
    expected: !permanent && !late,
  };
}

type Entry = ReturnType<typeof fixture>;
type NativeClosing = Awaited<ReturnType<Awaited<ReturnType<typeof startWeekClosing>>["prepare"]>>;
type LiveEntry = Entry & {
  loopId?: string; inputId?: string; acceptedAt?: number; documentId?: string; documentVersionId?: string;
  deliveredAt?: number; authorityAt?: number; eligibleAt?: number; clearanceAt?: number; deliverableId?: string;
  native?: NativeClosing;
};
const providerName = "outcome-pack-week-frozen";
const proposals: Array<{ at: number; workId: string; phase: string }> = [];

it.skipIf(!process.env.FINNOR_JOURNEY_EVIDENCE)("measures a signed employee journey across a populated deal book", async () => {
  const directory = process.env.FINNOR_JOURNEY_EVIDENCE!;
  const connectionString = process.env.ADMIN_DATABASE_URL ?? process.env.DATABASE_URL;
  assertDisposableDatabaseTarget(connectionString, "Outcome Pack operating week");
  const admin = new pg.Client({ connectionString });
  let workerStop = new AbortController();
  const probe = false;
  const entries: LiveEntry[] = Array.from({ length: probe ? 3 : 120 }, (_, index) => fixture(index));
  const revision = execFileSync("git", ["rev-parse", "HEAD"], { encoding: "utf8" }).trim();
  const freeze = {
    baseline, logicalMonday, hourMs, workerSlots, workerPollMs, cut, budgets, tenant, employee, reviewer, providerName,
    deliveryProtocol: "Scheduled inputs retain their clock and commit after earlier source/approval inputs. Transient deliveries replay their original identity.",
    entries,
  };
  const freezeText = JSON.stringify(freeze, null, 2) + "\n";
  await mkdir(directory, { recursive: true });
  await writeFile(join(directory, "freeze.json"), freezeText);
  await writeFile(join(directory, "freeze.sha256"), createHash("sha256").update(freezeText).digest("hex") + "\n");
  await admin.connect();
  const sqlRole = "finnor_worker";
  const initialDatabaseUrl = process.env.DATABASE_URL;
  let http: Awaited<ReturnType<typeof browserHttpFixture>> | undefined;
  let checker: Awaited<ReturnType<typeof startWeekClosing>> | undefined;
  let worker: Promise<void> | undefined;
  const faults: Array<{ stage: string; workId?: string; message: string }> = [];
  const employeeReads: Array<{ scheduledAt: number; startedAt: number; finishedAt: number; status: number }> = [];
  const businessSourceWrites: Array<{ workId: string; operation: string; beganAt: number; returnedAt: number; changed: boolean }> = [];
  const retries: Array<{ operation: string; workId: string; attempt: number; at: number; reason: string }> = [];
  const outage: Record<string, number> = {};
  const dbWork: Record<string, number> = {};
  let uninstrument: (() => void) | undefined;
  try {
    if (!connectionString) throw new Error("A migrated disposable PostgreSQL database is required");
    await admin.query("ALTER ROLE finnor_worker LOGIN PASSWORD 'finnor_worker'");
    await admin.query("SET app.test_vertical_mode='explicit'");
    await admin.query("INSERT INTO finnor_os.tenants(id,client_key,name) VALUES($1,'outcome-week','Outcome Pack operating week')", [tenant]);
    await admin.query(`INSERT INTO finnor_os.users(id,tenant_id,email,role,status,display_name) VALUES
      ($1,$3,'employee@outcome.test.invalid','owner','active','Operating employee'),
      ($2,$3,'reviewer@outcome.test.invalid','owner','active','Closing reviewer')`, [employee, reviewer, tenant]);
    await admin.query(`INSERT INTO finnor_os.external_organizations(id,tenant_id,organization_key,name,kind)
      VALUES($1,$2,'week-company','Week diligence fixtures','other')`, [company, tenant]);
    await admin.query("INSERT INTO finnor_os.employee_roles(id,tenant_id,key,name) VALUES($1,$2,'outcome-week-owner','Fixture owner')", [role, tenant]);
    await admin.query(`INSERT INTO finnor_os.employee_role_assignments(tenant_id,employee_id,role_id,resource_scope)
      VALUES($1,$2,$4,'{"kind":"tenant"}'),($1,$3,$4,'{"kind":"tenant"}')`, [tenant, employee, reviewer, role]);
    await admin.query(`INSERT INTO finnor_os.role_authority_grants(tenant_id,role_id,capability,resource_type,effect,max_risk,approval_required)
      VALUES($1,$2,'*','*','allow','high',false)`, [tenant, role]);
    await configureTenantVertical({ tenantId: tenant, verticalKey: "private_equity", expectedVersion: 0, createdBy: employee, sourceSystem: "fixture:outcome-pack-week" });
    await configureAgentProfile(tenant, createDefaultPluginRegistry(), {
      key: "outcome-week", maxConcurrentAssignments: 4, name: "Outcome Pack week worker", actor: pe(employee).auth,
      capabilityGrants: [{ kind: "wait", capability: "wait:event" }, { kind: "check", capability: "check:objective_success" },
        ...definitions.map(pack => ({ kind: "query" as const, capability: `query:${pack.intent}` }))],
      autonomyLimits: { maxActions: 1, maxQueries: 11, maxReplans: 4, maxPlannerCalls: 4, maxWallClockMs: 900_000 },
    });
    for (const entry of entries) {
      const ctx = pe(employee);
      await createDeal(ctx, { id: entry.dealId, targetOrganizationId: company, dealLeadEmployeeId: employee, name: `Fixture ${entry.dealId}`,
        signedLoiAt: new Date("2026-12-01T12:00:00Z"), targetClosingAt: new Date("2026-12-18T17:00:00Z") });
      const workstreamId = String((await createWorkstream(ctx, { dealId: entry.dealId, kind: "legal", name: "Deal execution", owner })).row.id);
      if (entry.intent === "open_requests") {
        const partyId = String((await addDealParty(ctx, { dealId: entry.dealId, party: { partyType: "external_organization", partyId: company }, role: "seller" })).row.id);
        await createRequest(ctx, { id: entry.resourceId, dealId: entry.dealId, workstreamId, requestedFromDealPartyId: partyId,
          owner, requestText: "Provide the executed schedule.", requiresAcceptedDeliverable: true });
        entry.deliverableId = String((await createDeliverable(ctx, {
          dealId: entry.dealId, workstreamId, requestId: entry.resourceId, responsibleDealPartyId: partyId,
          description: "Executed schedule", kind: "closing_schedule",
        })).row.id);
      } else if (entry.intent === "critical_dependencies") {
        const milestoneId = String((await createMilestone(ctx, {
          dealId: entry.dealId, name: "Counsel releases filing dependency", kind: "filing", owner, targetAt: new Date("2026-12-11T17:00:00Z"),
        })).row.id);
        const itemId = String((await createClosingItem(ctx, { dealId: entry.dealId, workstreamId, itemText: "Filing packet", category: "filing", owner })).row.id);
        await createDependency(ctx, { id: entry.resourceId, dealId: entry.dealId, blocker: { entityType: "pe_milestone", entityId: milestoneId },
          blocked: { entityType: "pe_closing_item", entityId: itemId } });
      } else {
        await createClosingItem(ctx, { id: entry.resourceId, dealId: entry.dealId, workstreamId, itemText: "Verify signed closing packet", category: "signature", owner });
        await markClosingItemReady(ctx, { closingItemId: entry.resourceId, expectedVersion: 1 });
      }
    }

    const ordinaryUrl = new URL(connectionString);
    ordinaryUrl.username = sqlRole;
    ordinaryUrl.password = sqlRole;
    await closePool();
    process.env.DATABASE_URL = ordinaryUrl.toString();
    process.env.SECRETS_PROVIDER = "env";
    process.env.LLM_PROVIDER_PLANNING_TEXT = providerName;
    process.env.RATE_LIMIT_INTAKE_PER_MINUTE = "1000";
    http = await browserHttpFixture(admin, tenant, employee, reviewer);
    const signed = http;
    const sqlIdentity = (await getPool().query("SELECT current_user,rolsuper,rolbypassrls FROM pg_roles WHERE rolname=current_user")).rows[0];
    expect(sqlIdentity).toEqual({ current_user: sqlRole, rolsuper: false, rolbypassrls: false });
    expect((await signed.read("me","invalid")).status).toBe(401);
    // Simulate losing the server response at three points on a real session.
    const original=pg.Client.prototype.query;
    const predicates=[/pg_catalog\.pg_advisory_lock\(/,/^COMMIT$/, /pg_catalog\.pg_advisory_unlock\(/];
    let discarded=0;
    for(const predicate of predicates){
      let used=false, callback=false;
      pg.Client.prototype.query=function(this: pg.Client,...args:unknown[]){
        const r=Reflect.apply(original,this,args);
        if(this!==admin&&!used&&typeof args[0]==="string"&&predicate.test(args[0])){
          used=true;
          return r.then(()=>{throw Error("synthetic lost response")});
        }
        return r;
      } as typeof original;
      try{
        await expect(withTenantClientTransaction(tenant,{materialCutBeforeSnapshot:true,isolation:"serializable"},async()=>{callback=true})).rejects.toThrow("synthetic lost response");
      }finally{pg.Client.prototype.query=original}
      expect(used).toBe(true);
      expect(callback).toBe(false);
      let clear=false;
      for(let i=0;i<100;i++){
        const claim=await admin.query("SELECT pg_try_advisory_xact_lock(hashtextextended('v3-material-cut:' || $1::uuid::text,0)) AS ok",[tenant]);
        if(claim.rows[0].ok){clear=true;break}
        await delay(10);
      }
      expect(clear).toBe(true);
      const context=await withTenantClientTransaction(tenant,{materialCutBeforeSnapshot:true,isolation:"serializable"},async client=>
        (await client.query("SELECT current_setting('app.tenant_id') AS tenant, current_setting('transaction_isolation') AS isolation")).rows[0]);
      expect(context).toEqual({tenant,isolation:"serializable"});
      discarded++;
    }
    console.log("SESSION "+JSON.stringify({discarded,recovered:discarded}));
    let calls=0;
    const origins=new Map<string,number>();
    Error.stackTraceLimit=32;
    let trace=false;
    let tracking = false, current = "";
    const counts = new Map<string,{calls:number,ms:number,verb:string,sites:Set<string>}>();
    const totals:Record<string,{ms:number,calls:number,serial:number,running:number,at:number}>={};
    function label(t:string) {
      const verb = t.trimStart().match(/^\w+/)?.[0].toUpperCase() ?? "OTHER";
      if (/set_config\(/i.test(t)) return "set_config";
      if (/pg_advisory/i.test(t)) return "advisory";
      const table = t.match(/\b(?:FROM|INTO|UPDATE|JOIN)\s+(?:finnor_os\.)?"?([a-zA-Z_]\w*)/i)?.[1] ?? "";
      return verb+" "+table;
    }
    const query=pg.Client.prototype.query;
    pg.Client.prototype.query = function(this: pg.Client, ...args: unknown[]) {
      if (this!==admin) calls++;
      if (this===admin || !tracking) return Reflect.apply(query,this,args);
      const first=args[0] as string|{text:string};
      const sql=typeof first==="string"?first:first?.text??"";
      const key=sql.trim().replace(/\s+/g," ");
      if(trace && /^COMMIT$/i.test(key)){
        const frames=(new Error().stack??"").split("\n").map(line=>line.match(/\/(packages|apps)\/([a-zA-Z0-9-./_]+\.ts):(\d+)/)).filter(Boolean).filter(m=>!m![2]!.includes("node_modules")).map(m=>m![2]+":"+m![3]).slice(0,5);
        const name=frames.join(" > ");
        origins.set(name,(origins.get(name)??0)+1);
      }
      let point=counts.get(key);
      if(!point){ point={calls:0,ms:0,verb:label(sql),sites:new Set()};counts.set(key,point); }
      point.calls++; point.sites.add(current);
      const rt=totals[current]??={ms:0,calls:0,serial:0,running:0,at:0};
      const start=performance.now(); rt.calls++;
      if(rt.running++===0)rt.at=start;
      function end(){
        const t=performance.now();
        point!.ms+=t-start;
        if(--rt.running===0)rt.serial+=t-rt.at;
      }
      const result=Reflect.apply(query,this,args);
      if(result && typeof result.then==="function") result.then(end,end);
      else end();
      return result;
    } as typeof query;
    uninstrument=()=>{pg.Client.prototype.query=query};
    const measurements: Record<string,number[]>={};
    function keep(key:string, value:number){(measurements[key]??=[]).push(value)}
    for (let n=0;n<27;n++) {
      trace=n===3;
      const at=performance.now(), start=calls;
      let totalBytes=0;
      async function sample(name:string,path:string,body?:unknown) {
        current=name; tracking=n>=3;
        const began=performance.now(), count=calls;
        const resp=body ? await signed.request(path,body) : await signed.read(path);
        const duration=performance.now()-began;
        if(tracking){totals[name]!.ms+=duration;tracking=false}
        expect(resp.status, name+" failed with "+resp.status).toBe(body?201:200);
        const bytes=Buffer.byteLength(JSON.stringify(resp.body));
        totalBytes+=bytes;
        if(n>=3){keep(name,duration);keep(name+"Calls",calls-count)}
        return resp.body;
      }
      await sample("me","me");
      await sample("desk","me/desk");
      const {dealId}=entries[n*3]!;
      const ctx=await sample("deal","queries",{intent:"deal_context",dealId});
      expect(ctx.result.deal.id).toBe(dealId);
      for(let j=0;j<3;j++){
        const e=entries[n*3+j]!;
        const current=await sample(e.intent,"queries",{intent:e.intent,dealId:e.dealId});
        expect(current.result.intent).toBe(e.intent);
        if(e.intent==="closing_readiness") expect(current.result.eligible).toBe(false);
        else expect(current.result.rows).toHaveLength(1);
      }
      expect(ctx.workId).toBeTruthy();
      await sample("work","works/"+ctx.workId);
      expect((await sample("replay","works/"+ctx.workId+"/replay")).replay).toBeTruthy();
      if(n>=3){keep("total",performance.now()-at);keep("pg",calls-start);keep("bytes",totalBytes)}
    }
    const values=Object.fromEntries(Object.entries(measurements).map(([key,vs])=>{
      const ordered=vs.sort((a,b)=>a-b);
      return [key,[vs.length,...[.50,.95,1].map(p=>+ordered[Math.ceil(p*vs.length)-1]!.toFixed(2))]]
    }));
    const sorted=Array.from(counts.values()).sort((a,b)=>b.ms-a.ms);
    const mapRow=(row:typeof sorted[number])=>[row.verb,row.calls,Math.round(row.ms),[...row.sites].join(",")];
    const report={revision,unique:sorted.length,top:sorted.slice(0,22).map(mapRow),frequency:sorted.toSorted((a,b)=>b.calls-a.calls).slice(0,12).map(mapRow),
      byEndpoint:Object.fromEntries(Object.entries(totals).map(([name,v])=>[name,[v.calls,Math.round(v.ms),Math.round(v.serial),v.running]]))};
    if (Object.values(totals).some(v=>v.running!==0)) throw new Error("Outstanding query not counted");
    for(const row of Array.from(origins.entries()).sort((a,b)=>b[1]-a[1])) console.log("ORIGIN "+JSON.stringify(row));
    console.log("PROFILE "+JSON.stringify(report));
    console.log("DISTRIBUTION "+JSON.stringify({revision,totalMs:measurements.total.map(x=>+x.toFixed(3))}));
    console.log("JOURNEY "+JSON.stringify({revision,values}));
  } finally {
    uninstrument?.();
    await http?.close();
    await closePool();
    if (initialDatabaseUrl===undefined) delete process.env.DATABASE_URL;
    else process.env.DATABASE_URL=initialDatabaseUrl;
    await admin.end();
  }
},360000);

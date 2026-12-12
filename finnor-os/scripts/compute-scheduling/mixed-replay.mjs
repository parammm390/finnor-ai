// Local diagnostic only. Each run owns its database, provider allowances and auth service.
// The short and interactive callbacks are compute probes, never business closures.
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { tournament } from "./exposure.mjs";
import { createHash, randomUUID } from "node:crypto";
import { execFileSync } from "node:child_process";
import { readFileSync, readdirSync, writeFileSync, mkdtempSync } from "node:fs";
import { resolve, join } from "node:path";
import { tmpdir } from "node:os";
import { createServer } from "node:net";
import { once } from "node:events";
import { setTimeout as sleep } from "node:timers/promises";
import EmbeddedPostgres from "embedded-postgres";
import pg from "pg";
import { authenticatedApiFixture } from "../frontier5/x1/authenticated-api-fixture.mts";

const output = process.argv[2], root = resolve("..");
assert(output && !resolve(output).startsWith(root + "/"), "Supply a new results file outside the checkout");
const monotonic = () => performance.now();
const cold = monotonic();
const digest = bytes => createHash("sha256").update(bytes).digest("hex");
const report = { revision: execFileSync("git", ["rev-parse", "HEAD"], { encoding: "utf8" }).trim(),
  replay: digest(readFileSync(new URL(import.meta.url))), node: process.version, points: [] };
const socket = createServer();
socket.listen(0, "127.0.0.1");
await once(socket, "listening");
const { port } = socket.address();
await new Promise(resolve => socket.close(resolve));
const dir = mkdtempSync(join(tmpdir(), "compute-queue-"));
const cluster = new EmbeddedPostgres({ databaseDir: dir, user: "finnor", password: "finnor",
  port, persistent: false, onLog() {}, postgresFlags: ["-c","listen_addresses=127.0.0.1",
    "-c","unix_socket_directories=","-c","max_connections=28","-c","track_commit_timestamp=on"] });
const url = user => `postgres://${user}:${user}@127.0.0.1:${port}/finnor`;
const admin = new pg.Client({ connectionString: url("finnor") });
Object.assign(process.env, { NODE_ENV: "test", AUTH_DEV_BYPASS: "0", FINNOR_TEST_MANAGED_EXTENSIONS: "omit",
  LOG_LEVEL: "silent", SECRETS_PROVIDER: "env", DATABASE_URL: url("finnor_worker"),
  RATE_LIMIT_IP_PER_MINUTE: "2000", RATE_LIMIT_PER_MINUTE: "2000", FINNOR_DB_POOL_MAX: "8" });
const contracts = { interactive: "process_instruction", short: "learning_digest",
  recovery: "scan_approval_expiry", heavy: "purge_retention" };
const mix = ["read","interactive","short","recovery","interactive","heavy","short","read","interactive","recovery"];
const quantile = (values, p) => values.sort((a,b) => a-b)[Math.ceil(p*values.length)-1] ?? null;
const distribution = xs => ({ n: xs.length, p95: quantile(xs, .95), p99: quantile(xs, .99) });
const clockTicks = Number(execFileSync("getconf", ["CLK_TCK"]));
const serverCpu = () => {
  const parent = Number(readFileSync(join(dir, "postmaster.pid"), "utf8").split("\n")[0]);
  let ticks = 0, children = 0;
  for (const pid of readdirSync("/proc").filter(n => /^\d+$/.test(n))) {
    try {
      const fields = readFileSync("/proc/"+pid+"/stat","utf8").split(") ")[1].split(" ");
      if (+pid === parent) ticks += +fields[13]+ +fields[14];
      else if (+fields[1] === parent) children++;
      else continue;
      ticks += +fields[11]+ +fields[12];
    } catch { /* A backend may have exited since listing. */ }
  }
  return { children, ms: 1000*ticks/clockTicks };
};
let db, auth, common;
try {
  await cluster.initialise();
  await cluster.start();
  await cluster.createDatabase("finnor");
  const { migrate } = await import("../../packages/db/migrate.ts");
  await migrate(url("finnor"));
  await admin.connect();
  await admin.query("ALTER ROLE finnor_worker LOGIN PASSWORD 'finnor_worker' CONNECTION LIMIT 8");
  await admin.query("SET search_path=finnor_os,public");
  const tenants = [randomUUID(), randomUUID()], users = [randomUUID(), randomUUID()];
  db = await import("../../packages/db/index.ts");
  const pool = db.getPool();
  // Localhost overrides the environment default. Enforce the same cap in the fixture pool and database.
  common = createRequire(import.meta.url)("@finnor/db");
  const pools = new Set([pool,common.getPool()]);
  for (const p of pools) p.options.max = 8 / pools.size;
  const { JobQueue } = await import("../../apps/worker/src/queue.ts");
  const { scanApprovalExpiry } = await import("../../apps/worker/src/handlers/scan-approval-expiry.ts");
  const { purgeRetention } = await import("../../apps/worker/src/handlers/purge-retention.ts");
  const { reserveBudget } = await import("../../packages/tools/src/provider-budget.ts");
  const work = [];
  for (const [i,t] of tenants.entries()) {
    await admin.query("INSERT INTO tenants(id,name) VALUES($1,'Synthetic compute')", [t]);
    await admin.query(`INSERT INTO tenant_vertical_assignments(tenant_id,vertical_key,source_system,created_by)
      VALUES($1,'private_equity','fixture:compute','fixture')`, [t]);
    await admin.query("SELECT ensure_legacy_authority($1)",[t]);
    await admin.query("INSERT INTO users(id,tenant_id,email,role,status) VALUES($1,$2,$3,'owner','active')", [users[i],t,users[i]+"@test.invalid"]);
    await admin.query(`INSERT INTO employee_role_assignments(tenant_id,employee_id,role_id,resource_scope)
      SELECT $1,$2,id,'{"kind":"tenant"}'::jsonb FROM employee_roles WHERE tenant_id=$1 AND key='owner' ON CONFLICT DO NOTHING`, [t,users[i]]);
    const original = await db.receiveWork({ tenantId:t, userId:users[i], channel:"text", instruction:"Review the held exposure" });
    work.push(original.workId);
  }
  await admin.query(`UPDATE compute_plane_cutover SET state='authoritative',accepted_job_epoch=3,minimum_claim_epoch=3,
    enforce_known_job_types=true,legacy_tenant_writes_allowed=false,activated_release_sha=repeat('b',40),activated_at=clock_timestamp() WHERE singleton`);
  const keys = ["fixture:a","fixture:b","fixture:c"];
  await admin.query(`INSERT INTO compute_resource_policies(resource_key,capacity,per_tenant_capacity,interactive_reserve,source)
    SELECT key,3,2,1,'fixture' FROM unnest($1::text[]) key`, [keys]);
  auth = await authenticatedApiFixture(root, users[0], () => {});
  report.coldMs = monotonic()-cold;
  report.postgres = (await admin.query("SHOW server_version")).rows[0].server_version;
  let probes = 0;
  for (const p of pools) p.on("acquire", () => probes++);
  for (const stress of [false,true]) for (const rate of [10,60,180,480]) {
    const prefix = (stress ? "burst" : "ordinary")+"-"+rate;
    const cases = Array.from({length:3*rate}, (_,i) => {
      const kind = mix[i%10], peer = i%10 === 8 || (!stress && i%2 === 1 && kind !== "read");
      const at = (stress ? i-i%10 : i)*1000/rate;
      return { id:prefix+"-"+i, kind, peer, at, deadline:at+1000, fault:stress && at>=1000 && at<1600 && kind==="interactive" };
    });
    const q = ["INTERACTIVE","BACKGROUND","HEAVY"].map(c => new JobQueue("fixture-"+c, 30, c));
    const stats = async () => (await admin.query(`SELECT temp_bytes::float8 AS spill,xact_commit::float8+xact_rollback::float8 AS tx,
      (SELECT count(*)::int FROM pg_stat_activity WHERE datname=current_database() AND wait_event_type='Lock') AS waits
      FROM pg_stat_database WHERE datname=current_database()`)).rows[0];
    const initial = await stats(), pgStart = serverCpu(), cpuStart = process.cpuUsage();
    const prior = probes;
    const buildStart = monotonic();
    const size = 65535;
    const tree = tournament(Int32Array.from({length:size},(_,i)=>size-i));
    const buildMs = monotonic()-buildStart;
    let edits = 0, repairMs = 0;
    let waits = 0, empty = 0, sampleCount = 0;
    const abort = new AbortController();
    const current = new Map();
    for (const [kind,type] of Object.entries(contracts)) {
      const queue = q.find(x => x.workloadClass === db.PRODUCTION_JOB_CONTRACTS[type].defaultClass);
      queue.register(type, async (payload, ctx) => {
        const c = cases[payload.index];
        assert.equal(c.id, payload.original);
        assert.equal(ctx.tenantId, tenants[+c.peer]);
        current.set(queue,c);
        c.queueMs = monotonic()-start-c.at;
        const tenant = ctx.tenantId;
        if (kind==="recovery") await scanApprovalExpiry(payload,ctx);
        if (kind==="heavy") {
          await purgeRetention(payload,ctx);
          const begun = monotonic();
          for (let k=0;k<64;k++) {
            const target = stress ? tree.result()[1] : size-1-edits;
            tree.update(target,0);
            edits++;
            const [worst,first,slack] = tree.result();
            const expected = stress ? edits : 0;
            assert(worst===size-expected && first===expected && slack===100-worst);
          }
          c.repairMs = monotonic()-begun;
          repairMs += c.repairMs;
        }
        if (kind==="short" || kind==="interactive") {
          const leaseStart = monotonic();
          const leases = await db.acquireComputeResourceLeases({ resourceKeys:keys,requiredResourceKeys:keys,
            ownerId:c.id,tenantId:tenant,workloadClass:queue.workloadClass });
          c.permitMs = monotonic()-leaseStart;
          try {
            const grant = await reserveBudget(tenant,"probe","local",10000,1,"2026-01-31",c.id);
            assert.equal(grant.allowed,true);
            c.granted = grant.granted;
            if (c.fault) c.refused = "fixture_provider_unavailable";
          } finally { await db.releaseComputeResourceLeases(leases,"fixture"); }
        }
      },db.PRODUCTION_JOB_CONTRACTS[type]);
    }
    async function drain(queue) {
      while (!abort.signal.aborted) {
        current.delete(queue);
        if (!await queue.tick(abort.signal)) { empty++; await sleep(120); continue; }
        const c = current.get(queue);
        if (!c) continue;
        const t = tenants[+c.peer];
        const { rows } = await pool.query(`SELECT j.status,a.outcome,
          extract(epoch FROM (a.started_at-j.accepted_at))*1000 AS age,
          (SELECT count(*)::int FROM compute_resource_leases WHERE owner_id=$1 AND tenant_key=$2 AND released_at IS NOT NULL) AS released
          FROM jobs j JOIN job_delivery_attempts a ON a.job_id=j.id AND a.claim_fence=j.claim_fence
          WHERE j.idempotency_key=$1 AND j.tenant_id=$2::text::uuid`, [c.id,t]);
        const r = rows[0];
        c.ageMs = Number(r?.age);
        let valid = rows.length===1 && r.status==="completed" && r.outcome==="completed";
        if (c.kind==="recovery") valid &&= (await admin.query(
          "SELECT status FROM domain_actions WHERE id=$1 AND tenant_id=$2", [c.action,t])).rows[0]?.status==="needs_human_review";
        else if (c.kind==="heavy") valid &&= (await admin.query(
          "SELECT id FROM jobs WHERE idempotency_key=$1", ["old-"+c.id])).rowCount===0;
        else valid &&= r.released===3 && (await admin.query(
          "SELECT count FROM api_rate_limits WHERE bucket_key=$1", ["budget-reservation:"+t+":probe:local:2026-01-31:"+c.id])).rows[0]?.count===1;
        c.valid = valid;
        c.finished = monotonic()-start;
      }
    }
    async function offer(c,i) {
      c.issued = monotonic()-start;
      const t = tenants[+c.peer];
      try {
        if (c.kind==="read") {
          const r = await fetch(auth.origin+"/api/works", {headers:{authorization:"Bearer "+auth.token},signal:AbortSignal.timeout(5000)});
          if (!r.ok) c.refused = "http_"+r.status;
          else {
            const view = await r.json();
            c.valid = view.works.length===1 && view.works[0].id===work[0] && view.works[0].tenantId===t;
          }
          c.finished = monotonic()-start;
          return;
        }
        if (c.kind==="recovery") {
          c.action = randomUUID();
          await admin.query(`INSERT INTO domain_actions(id,tenant_id,action_type,status,created_at)
            VALUES($1,$2,'search_web','pending',now()-interval '25 hours')`, [c.action,t]);
        }
        if (c.kind==="heavy") await pool.query(`INSERT INTO jobs(tenant_id,type,payload,idempotency_key,status,completed_at)
          VALUES($1,'learning_digest',jsonb_build_object('tenantId',$1::uuid),$2,'completed',now()-interval '100 days')`, [t,"old-"+c.id]);
        await pool.query(`INSERT INTO jobs(tenant_id,type,payload,idempotency_key,lane,priority) VALUES($1,$2,$3,$4,$5,$6)`,
          [t,contracts[c.kind],{tenantId:t,index:i,original:c.id},c.id,c.kind==="interactive"?"interactive":"batch",c.peer?0:100]);
        c.admitted = true;
      } catch (e) { c.refused = e.code ?? e.name; }
    }
    const start = monotonic()+240;
    const loops = q.map(drain);
    const pending = [];
    let nextSample = 0;
    for (const [i,c] of cases.entries()) {
      const delay = start+c.at-monotonic();
      if (delay>0) await sleep(Math.ceil(delay));
      pending.push(offer(c,i));
      if (c.at>=nextSample) {
        nextSample+=100;
        pending.push(stats().then(s => { waits+=s.waits; sampleCount++; }));
      }
    }
    await sleep(Math.max(0,start+4000-monotonic()));
    abort.abort();
    await Promise.all([...loops,...pending]);
    const residual = await admin.query(`SELECT j.idempotency_key,j.status,j.attempts,j.capacity_defer_count
      FROM jobs j WHERE j.idempotency_key LIKE $1`, [prefix+"-%"]);
    const byId = new Map(residual.rows.map(r=>[r.idempotency_key,r]));
    for (const c of cases) {
      delete c.action;
      const r = byId.get(c.id);
      c.status = r?.status;
      c.attempts = r?.attempts;
      c.defers = r?.capacity_defer_count;
      c.disposition = c.refused?"refused":c.finished===undefined?(c.admitted?"unfinished":"dropped"):
        !c.valid?"incorrect":c.finished>c.deadline?"late":"onTime";
    }
    const summary = rows => {
      const valid = rows.filter(c=>c.valid&&!c.refused);
      const tails = distribution(valid.map(c=>c.finished-c.at));
      const unconditional = distribution(rows.map(c=>c.valid&&!c.refused ? c.finished-c.at : Infinity));
      return { offered:rows.length, counts:Object.fromEntries(["onTime","late","incorrect","refused","unfinished","dropped"].map(
        k=>[k,rows.filter(c=>c.disposition===k).length])), tails, unconditional,
        age:distribution(rows.filter(c=>Number.isFinite(c.ageMs)).map(c=>c.ageMs)),
        permits:distribution(rows.filter(c=>c.permitMs!==undefined).map(c=>c.permitMs)) };
    };
    const pgEnd = serverCpu(), final = await stats(), cpu = process.cpuUsage(cpuStart);
    const point = { prefix, rate, ...summary(cases), peer:summary(cases.filter(c=>c.peer)),
      classes:Object.fromEntries([...new Set(mix)].map(k=>[k,summary(cases.filter(c=>c.kind===k))])),
      cpuMs:(cpu.user+cpu.system)/1000,pgCpuMs:pgEnd.ms-pgStart.ms,pgChildren:pgEnd.children,
      wallMs:monotonic()-start+240,peakKiB:process.resourceUsage().maxRSS,spill:final.spill-initial.spill,
      buildMs,edits,repairMs,lockSamples:waits,sampleCount,tx:final.tx-initial.tx,checkouts:probes-prior,empty,cases };
    report.points.push(point);
    console.log(prefix,point.counts,point.tails);
    // Close this population only after recording residual jobs. They cannot spill into the next offered curve.
    await admin.query("UPDATE jobs SET status='quarantined' WHERE status='queued' AND idempotency_key LIKE $1",[prefix+"-%"]);
  }
  writeFileSync(output,JSON.stringify(report)+"\n",{flag:"wx",mode:0o600});
} finally {
  await auth?.close();
  if (common && common.getPool !== db.getPool) await common.closePool();
  await db?.closePool();
  await admin.end();
  await cluster.stop();
}

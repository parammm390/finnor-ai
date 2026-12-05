import { execFileSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { mkdir, readFile, readdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { performance } from "node:perf_hooks";
import { setTimeout as delay } from "node:timers/promises";
import pg from "pg";
import { expect, it } from "vitest";
import { closePool, COMPUTE_CUTOVER_EPOCH, configureTenantVertical, getPool } from "@finnor/db";
import {
  acknowledgeRequest, achieveMilestone, addDealParty, createClosingItem, createDeal, createDependency, createMilestone,
  createRequest, createWorkstream, fulfillRequest, removeDependency, type PeMutationContext,
} from "@finnor/private-equity";
import { configureAgentProfile } from "../../packages/orchestration/src/workforce-runtime";
import { createDefaultPluginRegistry } from "../../packages/orchestration/src/plugin-registry";
import { registerProvider } from "../../packages/orchestration/src/llm";
import { assertDisposableDatabaseTarget } from "../../packages/db/production-target-guard";
import { JobQueue } from "../../apps/worker/src/queue";
import { PRODUCTION_JOB_CONTRACTS } from "../../apps/worker/src/job-contracts";
import { runWorkforceAssignment } from "../../apps/worker/src/handlers/run-workforce-assignment";
import { runObjectiveIteration } from "../../apps/worker/src/handlers/run-objective-iteration";
import { browserHttpFixture } from "../../scripts/v2/browser-http-fixture.mjs";

const id = (n: number) => `8db857f4-3038-4579-b000-${n.toString(16).padStart(12, "0")}`;
const [tenant, actor, reviewer, company, role] = [1, 2, 3, 4, 5].map(id) as [string, string, string, string, string];
const workerSlots = 4;
const provider = "native-check-replay";
const families = [
  { pack: "deal_request_resolution", intent: "open_requests", entityType: "pe_request", event: "pe_request_fulfilled" },
  { pack: "critical_deal_dependency_resolution", intent: "critical_dependencies", entityType: "pe_dependency", event: "pe_dependency_removed" },
] as const;
const actorContext = (userId: string): PeMutationContext => ({
  auth: { tenantId: tenant, userId, employeeId: userId, role: "owner" },
  provenance: { sourceSystem: "fixture:native-objective-check", createdBy: userId },
});

function cases(count: number) {
  return Array.from({ length: count }, (_, i) => ({
    ...families[i % families.length]!, workId: id(1000 + i), dealId: id(2000 + i), resourceId: id(3000 + i),
    extraId: id(4000 + i), expected: i !== count - 2, versionVariant: i % 4,
    cohort: i >= Math.floor(count * 0.75) ? "holdout" : "main", arrivalMs: Math.floor(i / 8) * 25,
  }));
}

async function waitFor(check: () => Promise<boolean>, label: string, timeout = 120_000) {
  const end = Date.now() + timeout;
  while (!await check()) {
    if (Date.now() >= end) throw new Error(`Timed out waiting for ${label}`);
    await delay(75);
  }
}

async function databaseCpu(ticksPerSecond: number) {
  const pids = (await readdir("/proc")).filter(pid => /^\d+$/.test(pid));
  const stats = await Promise.all(pids.map(async pid => {
    const stat = await readFile(`/proc/${pid}/stat`, "utf8").catch(() => "");
    if (!stat.includes("(postgres)")) return [pid, 0] as const;
    const fields = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
    return [pid, (Number(fields[11]) + Number(fields[12])) * 1_000 / ticksPerSecond] as const;
  }));
  return new Map(stats.filter(([, cpu]) => cpu > 0));
}

function percentile(values: number[], p: number) {
  return [...values].sort((a, b) => a - b)[Math.max(0, Math.ceil(p * values.length) - 1)] ?? 0;
}

it.skipIf(!process.env.FINNOR_NATIVE_CHECK_EVIDENCE)("replays the same ready native checks under bounded live queue ownership", async () => {
  const directory = process.env.FINNOR_NATIVE_CHECK_EVIDENCE!;
  const variant = process.env.FINNOR_NATIVE_CHECK_VARIANT ?? "batch";
  const challenge = process.env.FINNOR_NATIVE_CHECK_CHALLENGE === "1";
  const offered = cases(Number(process.env.FINNOR_NATIVE_CHECK_CASES ?? 32));
  const sourceChanged = challenge ? offered[0]?.workId : undefined;
  const roleRevoked = challenge ? offered.at(-1)?.workId : undefined;
  if (challenge) {
    const firstWave = new Set([sourceChanged, roleRevoked, offered[1]?.workId, offered[3]?.workId]);
    for (const entry of offered) entry.arrivalMs = firstWave.has(entry.workId) ? 0 : 150;
  }
  const connectionString = process.env.ADMIN_DATABASE_URL ?? process.env.DATABASE_URL;
  assertDisposableDatabaseTarget(connectionString, "native Objective check replay");
  const workerUrl = new URL(connectionString!);
  if (!["127.0.0.1", "localhost", "[::1]"].includes(workerUrl.hostname)) throw new Error("Replay requires disposable loopback PostgreSQL");
  const workerPassword = randomBytes(32).toString("hex");
  const admin = new pg.Client({ connectionString });
  const pgQuery = pg.Client.prototype.query;
  const originalEnvironment = { ...process.env };
  let http: Awaited<ReturnType<typeof browserHttpFixture>> | undefined;
  let stop = new AbortController();
  let running: Promise<void> | undefined;
  const workload = process.env.FINNOR_WORKLOAD_CLASS ?? "INTERACTIVE";
  const deadlineMs = 180_000;
  const foregroundArrivals = Array.from({ length: 120 }, (_, i) => i * 15);
  const freeze = { workerSlots, workload, poolLimit: 8, tenantInflightLimit: 4, pollMs: 20, deadlineMs, offered, foregroundArrivals,
    ...(challenge ? { sourceChanged, roleRevoked } : {}) };
  const workloadHash = createHash("sha256").update(JSON.stringify(freeze)).digest("hex");
  const revision = execFileSync("git", ["rev-parse", "HEAD"], { encoding: "utf8" }).trim();
  await mkdir(directory, { recursive: true });
  await writeFile(join(directory, "offered.json"), JSON.stringify({ workloadHash, ...freeze }, null, 2) + "\n");
  const stage = (name: string) => writeFile(join(directory, "stage.txt"), name + "\n");
  await admin.connect();
  try {
    await admin.query("SET app.test_vertical_mode='explicit'");
    const { rows: [login] } = await admin.query<{ statement: string }>(
      "SELECT format('ALTER ROLE finnor_worker LOGIN PASSWORD %L',$1::text) AS statement", [workerPassword]);
    await admin.query(login!.statement);
    await admin.query("CREATE EXTENSION IF NOT EXISTS pg_stat_statements");
    await admin.query(`UPDATE finnor_os.compute_plane_cutover SET state='authoritative',accepted_job_epoch=$1,
      minimum_claim_epoch=$1,enforce_known_job_types=true,legacy_tenant_writes_allowed=false,
      activated_release_sha=$2,activated_at=clock_timestamp(),updated_at=clock_timestamp() WHERE singleton=true`,
    [COMPUTE_CUTOVER_EPOCH, revision]);
    await admin.query("INSERT INTO finnor_os.tenants(id,client_key,name) VALUES($1,'native-check','Native check replay')", [tenant]);
    await admin.query(`INSERT INTO finnor_os.users(id,tenant_id,email,role,status,display_name) VALUES
      ($1,$3,'owner@native.test.invalid','owner','active','Outcome owner'),
      ($2,$3,'reviewer@native.test.invalid','owner','active','Second employee')`, [actor, reviewer, tenant]);
    await admin.query(`INSERT INTO finnor_os.external_organizations(id,tenant_id,organization_key,name,kind)
      VALUES($1,$2,'example','Fixture counterpart','other')`, [company, tenant]);
    await admin.query("INSERT INTO finnor_os.employee_roles(id,tenant_id,key,name) VALUES($1,$2,'native-check','Replay owner')", [role, tenant]);
    await admin.query(`INSERT INTO finnor_os.employee_role_assignments(tenant_id,employee_id,role_id,resource_scope)
      VALUES($1,$2,$4,'{"kind":"tenant"}'),($1,$3,$4,'{"kind":"tenant"}')`, [tenant, actor, reviewer, role]);
    await admin.query(`INSERT INTO finnor_os.role_authority_grants(tenant_id,role_id,capability,resource_type,effect,max_risk,approval_required)
      VALUES($1,$2,'*','*','allow','high',false)`, [tenant, role]);
    process.env.DATABASE_URL = connectionString;
    process.env.FINNOR_DB_POOL_MAX = "8";
    process.env.FINNOR_DB_IDLE_TIMEOUT_MS = "60000";
    process.env.FINNOR_WORKLOAD_CLASS = workload;
    process.env.FINNOR_TENANT_INFLIGHT_LIMIT = String(freeze.tenantInflightLimit);
    process.env.SECRETS_PROVIDER = "env";
    process.env.LLM_PROVIDER_PLANNING_TEXT = provider;
    await configureTenantVertical({ tenantId: tenant, verticalKey: "private_equity", expectedVersion: 0, createdBy: actor, sourceSystem: "fixture:native-check" });
    const ctx = actorContext(actor);
    const resourceOwner = { partyType: "employee", partyId: actor } as const;
    let addBlockingRequest: (() => Promise<unknown>) | undefined;
    await configureAgentProfile(tenant, createDefaultPluginRegistry(), {
      key: "native-check-profile", name: "Native check profile", actor: ctx.auth, maxConcurrentAssignments: workerSlots,
      capabilityGrants: [{ kind: "wait", capability: "wait:event" }, { kind: "check", capability: "check:objective_success" },
        ...families.map(family => ({ kind: "query" as const, capability: `query:${family.intent}` }))],
      autonomyLimits: { maxActions: 1, maxQueries: 11, maxReplans: 4, maxPlannerCalls: 4, maxWallClockMs: deadlineMs },
    });
    for (const entry of offered) {
      await createDeal(ctx, { id: entry.dealId, targetOrganizationId: company, dealLeadEmployeeId: actor,
        name: `Native check ${entry.dealId}`, signedLoiAt: new Date("2026-10-01"), targetClosingAt: new Date("2027-01-15") });
      const workstreamId = String((await createWorkstream(ctx, {
        dealId: entry.dealId, kind: "legal", name: "Deal execution", owner: resourceOwner,
      })).row.id);
      if (entry.intent === "open_requests") {
        const partyId = String((await addDealParty(ctx, { dealId: entry.dealId, party: { partyType: "external_organization", partyId: company }, role: "seller" })).row.id);
        const add = (requestId: string) => createRequest(ctx, { id: requestId, dealId: entry.dealId, workstreamId,
          requestedFromDealPartyId: partyId, owner: resourceOwner, requestText: "Provide the executed schedule." });
        await add(entry.resourceId);
        if (!entry.expected) await add(entry.extraId);
        if (entry.workId === sourceChanged) addBlockingRequest = () => add(entry.extraId);
        if (entry.versionVariant === 2) await acknowledgeRequest(ctx, { requestId: entry.resourceId, expectedVersion: 1 });
      } else {
        const item = String((await createClosingItem(ctx, { dealId: entry.dealId, workstreamId, itemText: "Filing packet", category: "filing", owner: resourceOwner })).row.id);
        const milestone = async () => String((await createMilestone(ctx, { dealId: entry.dealId, name: "Counsel releases filing dependency",
          kind: "filing", owner: resourceOwner, targetAt: new Date("2027-01-12") })).row.id);
        const add = (dependencyId: string, blocker: string) => createDependency(ctx, { id: dependencyId, dealId: entry.dealId,
          blocker: { entityType: "pe_milestone", entityId: blocker }, blocked: { entityType: "pe_closing_item", entityId: item } });
        await add(entry.resourceId, await milestone());
        if (entry.versionVariant === 3) {
          const achieved = await milestone();
          await add(entry.extraId, achieved);
          await achieveMilestone(ctx, { milestoneId: achieved, expectedVersion: 1 });
        }
      }
    }
    // Control only the arrival clock. The real controller still reserves the
    // frontier and the actual worker independently claims every ready job.
    await admin.query(`CREATE FUNCTION public.hold_native_check_arrivals() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        IF NEW.type='run_workforce_assignment' AND EXISTS (
          SELECT 1 FROM finnor_os.workforce_assignments a WHERE a.tenant_id=NEW.tenant_id
            AND a.id=(NEW.payload->>'workforceAssignmentId')::uuid AND a.node_kind='check'
        ) THEN NEW.run_at='infinity'; END IF;
        RETURN NEW;
      END $$;
      CREATE TRIGGER hold_native_check_arrivals BEFORE INSERT ON finnor_os.jobs
        FOR EACH ROW EXECUTE FUNCTION public.hold_native_check_arrivals();`);
    const byWork = new Map(offered.map(entry => [entry.workId, entry]));
    registerProvider(provider, () => ({ name: provider, contextWindowTokens: 131072, async complete(options) {
      const { goal } = JSON.parse(options.user) as { goal: { workId: string; criteria: Array<{ id: string }> } };
      const entry = byWork.get(goal.workId);
      if (!entry) throw new Error("Unexpected planner Work");
      const supports = goal.criteria.map(item => item.id);
      return JSON.stringify({ candidates: [{ version: 1, candidateKey: "await-and-check-owner", nodes: [
        { key: "wait", kind: "wait", waitFor: { eventType: entry.event, resource: { type: entry.entityType, id: entry.resourceId } }, supports },
        { key: "read", kind: "query", request: { intent: entry.intent, dealId: entry.dealId }, supports, dependsOn: ["wait"] },
        ...supports.map((criterionId, index) => ({ key: `check_${index}`, kind: "check", criterionId, dependsOn: ["read"] })),
      ] }] });
    } }));
    await closePool();
    workerUrl.username = "finnor_worker";
    workerUrl.password = workerPassword;
    process.env.DATABASE_URL = workerUrl.toString();
    http = await browserHttpFixture(admin, tenant, actor, reviewer);
    await stage("checking signed access");
    const signed = http;
    expect((await signed.read("me")).status).toBe(200);
    expect((await signed.read("me", "invalid")).status).toBe(401);
    expect((await getPool().query("SELECT current_user name,rolsuper,rolbypassrls FROM pg_roles WHERE rolname=current_user")).rows[0])
      .toEqual({ name: "finnor_worker", rolsuper: false, rolbypassrls: false });
    const acceptedDeadline = Date.now() + deadlineMs;
    const bindings = new Map<string, { inputId: string; loopId: string }>();
    for (const entry of offered) {
      const started = await signed.request("outcome-packs", {
        packId: entry.pack, channel: "text", input: { dealId: entry.dealId, mode: "approval" },
        instructionId: entry.workId, idempotencyKey: `native-check:${entry.workId}`,
        activeContext: { version: 1, capturedAt: new Date(acceptedDeadline - deadlineMs).toISOString(), source: "text",
          selectedEntities: [{ entityType: "pe_deal", entityId: entry.dealId }], excludedEntities: [],
          surface: { id: "world", route: "/centropy", spatialState: "detail" }, filters: [] },
        budgets: { maxSteps: 24, maxActions: 1, maxQueries: 12, maxPlannerFailures: 3,
          maxConsecutiveNoProgress: 5, deadlineAt: new Date(acceptedDeadline).toISOString() },
      }, entry.workId === roleRevoked ? "other" : "actor");
      expect(started.status, JSON.stringify(started.body)).toBe(202);
      expect(started.body.outcomePack.workId).toBe(entry.workId);
      bindings.set(entry.workId, { inputId: started.body.outcomePack.workInputId, loopId: started.body.outcomePack.objectiveLoopId });
    }
    const prepare = new JobQueue();
    prepare.register("run_objective_iteration", runObjectiveIteration, PRODUCTION_JOB_CONTRACTS.run_objective_iteration);
    prepare.register("run_workforce_assignment", runWorkforceAssignment, PRODUCTION_JOB_CONTRACTS.run_workforce_assignment);
    running = prepare.runLoop(freeze.pollMs, stop.signal, workerSlots);
    await stage("waiting for the exact owner prerequisites");
    await waitFor(async () => Number((await admin.query(
      "SELECT count(DISTINCT work_id) AS n FROM finnor_os.work_event_waits WHERE tenant_id=$1 AND status='waiting'", [tenant],
    )).rows[0].n) === offered.length, "all exact waits");
    for (const entry of offered) {
      const ctx = actorContext(reviewer);
      const changed = entry.intent === "open_requests"
        ? await fulfillRequest(ctx, { requestId: entry.resourceId, expectedVersion: entry.versionVariant === 2 ? 2 : 1 })
        : await removeDependency(ctx, { dependencyId: entry.resourceId, expectedVersion: 1, reason: "Counsel cleared the original filing." });
      expect(changed.changed).toBe(true);
    }
    const readyChecks = () => admin.query<{ work_id: string; assignment_id: string; step_id: string; job_id: string }>(
      `SELECT DISTINCT ON (a.work_id) a.work_id,a.id AS assignment_id,a.objective_step_id AS step_id,j.id AS job_id
       FROM finnor_os.workforce_assignments a
       JOIN finnor_os.jobs j ON j.tenant_id=a.tenant_id AND (j.payload->>'workforceAssignmentId')=a.id::text
       JOIN finnor_os.work_objective_steps s ON s.tenant_id=a.tenant_id AND s.id=a.objective_step_id
       WHERE a.tenant_id=$1 AND a.node_kind='check' AND a.state='queued' AND j.status='queued'
       ORDER BY a.work_id,s.step_number`, [tenant]);
    await stage("waiting for durable ready assignments");
    await waitFor(async () => (await readyChecks()).rowCount === offered.length, "all ready exact check assignments");
    stop.abort();
    await running;
    const ready = (await readyChecks()).rows;
    const ids = ready.map(row => row.job_id);
    expect(ids).toHaveLength(offered.length);
    const dbSettings = (await admin.query(`SELECT current_setting('server_version') AS version,
      current_setting('max_connections') AS connections, current_setting('shared_buffers') AS shared_buffers`)).rows[0];
    const ticksPerSecond = Number(execFileSync("getconf", ["CLK_TCK"], { encoding: "utf8" }).trim());
    await Promise.all(Array.from({ length: 12 }, () => signed.read("me")));
    await admin.query("SELECT pg_stat_statements_reset()");
    const sqlCounts = { all: 0, workInputReads: 0, ownerBatch: 0, world: 0, sourceGraph: 0 };
    const injections: Array<{ workId: string; kind: "source" | "role"; rootsAtRead: number; committedAt?: string }> = [];
    const afterCut = new WeakMap<pg.Client, Array<() => Promise<void>>>();
    let releasePreparation!: () => void;
    const prepBarrier = new Promise<void>(resolve => { releasePreparation = resolve; });
    let preparations = 0;
    pg.Client.prototype.query = function (this: pg.Client, ...args: unknown[]) {
      const first = args[0] as string | { text?: string };
      const query = typeof first === "string" ? first : first?.text ?? "";
      if (this !== admin) {
        sqlCounts.all++;
        if (query.includes("WITH roots AS MATERIALIZED")) {
          sqlCounts.ownerBatch++;
          if (challenge) {
            const roots = new Set((JSON.parse((args[1] as string[])[1]!) as Array<{ dealId: string }>).map(root => root.dealId));
            const after: Array<() => Promise<void>> = [];
            for (const [workId, kind] of [[sourceChanged!, "source"], [roleRevoked!, "role"]] as const) {
              if (!roots.has(byWork.get(workId)!.dealId) || injections.some(event => event.workId === workId)) continue;
              const event: typeof injections[number] = { workId, kind, rootsAtRead: roots.size };
              injections.push(event);
              after.push(async () => {
                if (kind === "source") await addBlockingRequest!();
                else await admin.query("UPDATE finnor_os.employee_role_assignments SET active=false WHERE tenant_id=$1 AND employee_id=$2", [tenant, reviewer]);
                event.committedAt = new Date().toISOString();
              });
            }
            if (after.length) afterCut.set(this, after);
          }
        }
        if (query.includes("finnor_os.pe_entity_deal(e.entity_type,e.entity_id)")) sqlCounts.sourceGraph++;
        if (query.includes("canonical_entity_versions")) sqlCounts.world++;
        if (query.includes('from "finnor_os"."work_inputs"') || query.includes('from "work_inputs"')) sqlCounts.workInputReads++;
        if (challenge && preparations < workerSlots && query.includes("pack.certification_fingerprint AS pack_fingerprint")
          && !query.includes("FOR NO KEY UPDATE")) {
          // Surface the first four prepared Work records together. Race the
          // owner writes only after their shared read transaction commits.
          if (++preparations === workerSlots) releasePreparation();
          return (Reflect.apply(pgQuery, this, args) as Promise<unknown>).then(async result => {
            await Promise.race([prepBarrier, delay(5_000, undefined, { ref: false })]);
            return result;
          });
        }
        const mutations = query === "COMMIT" ? afterCut.get(this) : undefined;
        if (mutations) {
          afterCut.delete(this);
          return (Reflect.apply(pgQuery, this, args) as Promise<unknown>).then(async result => {
            for (const mutate of mutations) await mutate();
            return result;
          });
        }
      }
      return Reflect.apply(pgQuery, this, args);
    } as typeof pgQuery;
    const queue = new JobQueue();
    queue.register("run_workforce_assignment", runWorkforceAssignment, PRODUCTION_JOB_CONTRACTS.run_workforce_assignment);
    const startCpu = process.cpuUsage();
    const startDb = await databaseCpu(ticksPerSecond);
    const started = performance.now();
    const epoch = Date.now() + 100;
    await admin.query(`UPDATE finnor_os.jobs j SET run_at=$2::timestamptz + x.delay_ms * interval '1 millisecond'
      FROM jsonb_to_recordset($1::jsonb) x(id uuid,delay_ms int) WHERE j.id=x.id`,
    [JSON.stringify(ready.map((row, i) => ({ id: row.job_id, delay_ms: offered[i]!.arrivalMs }))), new Date(epoch)]);
    stop = new AbortController();
    running = queue.runLoop(freeze.pollMs, stop.signal, workerSlots);
    const foreground = Promise.all(foregroundArrivals.map(async offset => {
      await delay(Math.max(0, epoch + offset - Date.now()));
      const startedAt = Date.now();
      const response = await signed.read("me");
      return { offset, startedAt, status: response.status, finishedAt: Date.now() };
    }));
    await waitFor(async () => Number((await admin.query(
      "SELECT count(*) AS n FROM finnor_os.jobs WHERE id=ANY($1::uuid[]) AND status NOT IN ('queued','running')", [ids],
    )).rows[0].n) === ids.length, "the released assignments");
    const foregroundReads = await foreground;
    stop.abort();
    await running;
    const cpu = process.cpuUsage(startCpu);
    const endDb = await databaseCpu(ticksPerSecond);
    const databaseCpuMs = [...endDb].reduce((sum, [pid, ms]) => sum + Math.max(0, ms - (startDb.get(pid) ?? 0)), 0);
    const applicationCpuMs = (cpu.user + cpu.system) / 1_000;
    const timing = { elapsedMs: performance.now() - started, applicationCpuMs, databaseCpuMs, sqlCounts,
      foregroundP95Ms: percentile(foregroundReads.map(row => row.finishedAt - (epoch + row.offset)), 0.95) };
    pg.Client.prototype.query = pgQuery;
    const topSql = (await admin.query(`SELECT calls::int,round(total_plan_time::numeric,3) AS plan_ms,
      round(total_exec_time::numeric,3) AS exec_ms,left(query,220) AS statement FROM pg_stat_statements
      WHERE dbid=(SELECT oid FROM pg_database WHERE datname=current_database()) ORDER BY total_exec_time DESC LIMIT 24`)).rows;
    const ledger = (await admin.query(`SELECT j.id AS job_id,a.work_id,a.id AS assignment_id,a.state AS assignment_state,
      l.state AS objective_state,l.completed_at,l.deadline_at,s.id AS step_id,s.plan_revision_id,s.plan_node_id,s.success_verification,s.observation,
      s.iteration_outcome,s.execution_state,
      (SELECT jsonb_agg(jsonb_build_object('id',q.id,'workId',q.work_id,'inputId',q.work_input_id,
        'request',q.request,'status',q.status,'rowCount',q.row_count,'summary',q.result_summary) ORDER BY q.started_at)
        FROM finnor_os.work_query_executions q WHERE q.tenant_id=a.tenant_id AND q.work_id=a.work_id
          AND q.id::text IN (SELECT jsonb_array_elements_text(s.success_verification->'queryExecutionIds'))) AS receipts,
      (SELECT jsonb_agg(jsonb_build_object('outcome',d.outcome,'startedAt',d.started_at,'finishedAt',d.finished_at,'failure',d.failure_detail)
        ORDER BY d.started_at) FROM finnor_os.job_delivery_attempts d WHERE d.job_id=j.id) AS attempts,
      (SELECT count(*) FROM finnor_os.domain_actions x WHERE x.tenant_id=a.tenant_id AND x.work_id=a.work_id)::int AS actions
      FROM finnor_os.jobs j JOIN finnor_os.workforce_assignments a ON a.tenant_id=j.tenant_id AND a.id=(j.payload->>'workforceAssignmentId')::uuid
      JOIN finnor_os.work_objective_steps s ON s.tenant_id=a.tenant_id AND s.id=a.objective_step_id
      JOIN finnor_os.work_objective_loops l ON l.tenant_id=a.tenant_id AND l.id=a.objective_loop_id
      WHERE j.id=ANY($1::uuid[]) ORDER BY a.work_id`, [ids])).rows;
    const results = [];
    for (const row of ledger) {
      const entry = byWork.get(row.work_id)!;
      const signedWork = await signed.read(`works/${entry.workId}`, entry.workId === roleRevoked ? "other" : "actor");
      const pack = signedWork.body.work?.outcomePack;
      const verified = row.success_verification?.state === "verified" &&
        row.objective_state === "completed" && pack?.status === "completed" &&
        pack?.finalVerification?.state === "verified" && row.completed_at?.getTime() <= row.deadline_at.getTime();
      results.push({ ...entry, expected: entry.expected && entry.workId !== sourceChanged && entry.workId !== roleRevoked,
        ...bindings.get(entry.workId), ...row, verified: Boolean(verified),
        signedReadAt: new Date().toISOString(), signedStatus: signedWork.status, signedPackStatus: pack?.status });
    }
    const verified = results.filter(result => result.verified).length;
    const evidence = { revision, variant, workloadHash, freeze, dbSettings, timing, foregroundReads, offeredAt: epoch, topSql, injections,
      verified, verifiedPerCpuMinute: verified * 60_000 / (applicationCpuMs + databaseCpuMs), results };
    await writeFile(join(directory, "evidence.json"), JSON.stringify(evidence, null, 2) + "\n");
    await stage("checking signed results and ownership");
    expect(foregroundReads.every(row => row.status === 200)).toBe(true);
    expect(results).toHaveLength(offered.length);
    expect(results.filter(row => row.verified !== row.expected)).toEqual([]);
    const withReceipts = results.filter(row => row.workId !== roleRevoked);
    expect(results.every(row => row.actions === 0 && row.signedStatus === 200)).toBe(true);
    expect(withReceipts.every(row => row.receipts?.length === 1)).toBe(true);
    expect(new Set(withReceipts.flatMap(row => row.receipts.map((receipt: { id: string }) => receipt.id))).size).toBe(withReceipts.length);
    if (variant === "batch") {
      expect(withReceipts.every(row => row.receipts[0].inputId === row.inputId && row.receipts[0].summary.objectiveStepId === row.step_id &&
        row.receipts[0].summary.workforceAssignmentId === row.assignment_id && row.receipts[0].summary.source.dealId === row.dealId)).toBe(true);
      if (!challenge) expect(withReceipts.some(row => row.receipts[0].summary.distinctRoots > 1)).toBe(true);
      expect(new Set(withReceipts.map(row => row.receipts[0].summary.source.graphVersion)).size).toBeGreaterThan(1);
    }
    if (challenge) {
      expect(injections).toHaveLength(2);
      expect(injections.every(event => event.committedAt && event.rootsAtRead > 1)).toBe(true);
      const source = withReceipts.find(row => row.workId === sourceChanged)!;
      expect(source.receipts[0].rowCount).toBe(1);
      expect(source.receipts[0].summary.cutAttempts).toBeGreaterThan(1);
      const revoked = results.find(row => row.workId === roleRevoked)!;
      expect(revoked.receipts).toBeNull();
      expect(revoked.iteration_outcome).toBe("blocked");
    }
  } finally {
    pg.Client.prototype.query = pgQuery;
    stop.abort();
    await running?.catch(() => undefined);
    await http?.close();
    await closePool();
    await admin.end();
    for (const name of ["DATABASE_URL", "FINNOR_DB_POOL_MAX", "FINNOR_DB_IDLE_TIMEOUT_MS", "FINNOR_WORKLOAD_CLASS", "FINNOR_TENANT_INFLIGHT_LIMIT",
      "SECRETS_PROVIDER", "LLM_PROVIDER_PLANNING_TEXT"])
      if (originalEnvironment[name] === undefined) delete process.env[name]; else process.env[name] = originalEnvironment[name];
  }
}, 240_000);

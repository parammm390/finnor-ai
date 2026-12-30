// Opt-in. The same file runs against an unmodified baseline. Only the clock
// for delivery of fixture inputs is compressed. SQL leases and jobs are real.
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import pg from "pg";
import { expect, it } from "vitest";
import { closePool, configureTenantVertical, getPool } from "@finnor/db";
import { assertDisposableDatabaseTarget } from "../../packages/db/production-target-guard";
import {
  addDealParty,
  createClosingItem,
  createDeal,
  createDependency,
  createMilestone,
  createRequest,
  createWorkstream,
  executePrivateEquityOperationalQuery,
  fulfillRequest,
  removeDependency,
  type PeMutationContext,
  type PrivateEquityOperationalQueryResult,
} from "@finnor/private-equity";
import { configureAgentProfile } from "../../packages/orchestration/src/workforce-runtime";
import { createDefaultPluginRegistry } from "../../packages/orchestration/src/plugin-registry";
import { registerProvider } from "../../packages/orchestration/src/llm";
import { startOutcomePack } from "../../packages/orchestration/src/outcome-packs";
import { ACTIVE_SCHEDULED_SCANS, createWorker } from "../../apps/worker/src/index";
import { scheduleDueWake } from "../../apps/worker/src/scheduler";

const directory = process.env.FINNOR_MONTH_EVIDENCE;
const probe = process.env.FINNOR_MONTH_PROBE === "1";
const dayMs = Number(process.env.FINNOR_MONTH_DAY_MS ?? 8_000);
if (directory && (!Number.isInteger(dayMs) || dayMs < 6000 || dayMs > 12_000)) throw Error("Invalid accelerated day");
const size = 17;
const slots = 3;
const days = probe ? 3 : 30;
const id = (n: number) => `e74002eb-7ff2-4684-a160-${n.toString(16).padStart(12, "0")}`;
const scopes = [0, 1, 2].map((i) => ({
  tenant: id(i * 10 + 1),
  actor: id(i * 10 + 2),
  reviewer: id(i * 10 + 3),
  role: id(i * 10 + 4),
  company: id(i * 10 + 5),
}));
function entry(i: number) {
  const scope = scopes[i % scopes.length]!;
  const request = i % 2 === 0;
  const day = i / 2;
  const condition =
    i % 10 === 2
      ? "late"
      : i % 10 === 3
        ? "withheld"
        : i % 10 === 5
          ? "revoked"
          : i % 10 === 7
            ? "partial"
            : i % 10 === 8
              ? "duplicate"
              : "ordinary";
  return {
    ...scope,
    actor: condition === "revoked" ? id(500 + i) : scope.actor,
    day,
    condition,
    work: id(100 + i),
    deal: id(200 + i),
    resources: Array.from({ length: size }, (_, j) => id(1000 + i * size + j)),
    pack: request ? ("deal_request_resolution" as const) : ("critical_deal_dependency_resolution" as const),
    intent: request ? ("open_requests" as const) : ("critical_dependencies" as const),
    deadline: day + (condition === "late" ? 2 : 4 + (i % 3) * 0.5),
    delivery: day + (condition === "late" ? 3 : 1.6 + (i % 4) * 0.15),
  };
}
type Case = ReturnType<typeof entry>;
const ctx = (c: { tenant: string; actor: string }, userId = c.actor): PeMutationContext => ({
  auth: { tenantId: c.tenant, userId, employeeId: userId, role: "owner" },
  provenance: { sourceSystem: "fixture:outcome-month", createdBy: userId },
});

async function install(admin: pg.Client, cases: Case[]) {
  await admin.query("SET app.test_vertical_mode='explicit'");
  await admin.query("ALTER ROLE finnor_worker LOGIN PASSWORD 'finnor_worker'");
  for (const scope of scopes) {
    const { tenant, actor, reviewer, role, company } = scope;
    await admin.query("INSERT INTO finnor_os.tenants(id,name) VALUES($1,$2)", [tenant, "Month " + tenant]);
    await admin.query(
      "INSERT INTO finnor_os.employee_roles(id,tenant_id,key,name) VALUES($1,$2,'month','Portfolio team')",
      [role, tenant],
    );
    for (const person of new Set([actor, reviewer, ...cases.filter((c) => c.tenant === tenant).map((c) => c.actor)])) {
      await admin.query(
        "INSERT INTO finnor_os.users(id,tenant_id,email,role,status) VALUES($1,$2,$3,'owner','active')",
        [person, tenant, person + "@example.invalid"],
      );
      await admin.query(
        `INSERT INTO finnor_os.employee_role_assignments(tenant_id,employee_id,role_id,resource_scope)
        VALUES($1,$2,$3,'{"kind":"tenant"}')`,
        [tenant, person, role],
      );
    }
    await admin.query(
      `INSERT INTO finnor_os.role_authority_grants(tenant_id,role_id,capability,resource_type,effect,max_risk,approval_required)
      VALUES($1,$2,'*','*','allow','high',false)`,
      [tenant, role],
    );
    await admin.query(
      `INSERT INTO finnor_os.external_organizations(id,tenant_id,organization_key,name,kind)
      VALUES($1,$2,'target','Diligence counterparty','other')`,
      [company, tenant],
    );
    await configureTenantVertical({
      tenantId: tenant,
      verticalKey: "private_equity",
      expectedVersion: 0,
      createdBy: actor,
      sourceSystem: "fixture:outcome-month",
    });
    await configureAgentProfile(tenant, createDefaultPluginRegistry(), {
      key: "monitor",
      name: "Deal monitoring",
      actor: ctx(scope).auth,
      maxConcurrentAssignments: 4,
      capabilityGrants: [
        { kind: "wait", capability: "wait:event" },
        { kind: "check", capability: "check:objective_success" },
        { kind: "query", capability: "query:open_requests" },
        { kind: "query", capability: "query:critical_dependencies" },
      ],
      autonomyLimits: { maxActions: 1, maxQueries: 10, maxReplans: 4, maxPlannerCalls: 4, maxWallClockMs: 900_000 },
    });
  }
}

async function prepare(c: Case) {
  const writer = ctx(c, c.reviewer);
  const owner = { partyType: "employee", partyId: c.reviewer } as const;
  const dealId = c.deal;
  await createDeal(writer, {
    id: dealId,
    targetOrganizationId: c.company,
    dealLeadEmployeeId: c.reviewer,
    name: "Review " + dealId,
    signedLoiAt: new Date("2026-11-01"),
    targetClosingAt: new Date("2027-02-01"),
  });
  const workstreamId = String(
    (await createWorkstream(writer, { dealId, kind: "legal", name: "Counsel review", owner })).row.id,
  );
  if (c.intent === "open_requests") {
    const party = await addDealParty(writer, {
      dealId,
      party: { partyType: "external_organization", partyId: c.company },
      role: "seller",
    });
    for (const [index, resource] of c.resources.entries()) {
      await createRequest(writer, {
        id: resource,
        dealId,
        workstreamId,
        requestedFromDealPartyId: String(party.row.id),
        owner,
        requestText: "Confirm seller disclosure for schedule " + (index + 1),
      });
    }
  } else {
    const item = await createClosingItem(writer, {
      dealId,
      workstreamId,
      itemText: "Complete consent register",
      category: "filing",
      owner,
    });
    for (const [index, resource] of c.resources.entries()) {
      const milestone = await createMilestone(writer, {
        dealId,
        name: "Clear consent " + (index + 1),
        kind: "filing",
        owner,
        targetAt: new Date("2027-01-15"),
      });
      await createDependency(writer, {
        id: resource,
        dealId,
        blocker: { entityType: "pe_milestone", entityId: String(milestone.row.id) },
        blocked: { entityType: "pe_closing_item", entityId: String(item.row.id) },
      });
    }
  }
}

// The proposal provider sees only the signed goal, original scope and one
// source reference. It never sees the future calendar or supplies assertions,
// evidence or results. The production compiler and verifier own both.
function planningProvider(cases: Case[]) {
  const inputs = new Map(
    cases.map((c) => [c.work, { intent: c.intent, dealId: c.deal, resource: c.resources[size - 1]! }]),
  );
  const calls: string[] = [];
  const name = "outcome-month-proposal";
  process.env.LLM_PROVIDER_PLANNING_TEXT = name;
  registerProvider(name, () => ({
    name,
    contextWindowTokens: 131072,
    async complete(options) {
      const { goal } = JSON.parse(options.user) as {
        goal: { workId: string; criteria: Array<{ id: string; criterion: { kind: string } }> };
      };
      const input = inputs.get(goal.workId);
      if (!input) throw Error("Unregistered goal");
      calls.push(goal.workId);
      const { intent, dealId, resource } = input;
      const request = intent === "open_requests";
      const supports = goal.criteria
        .filter((c) => ["canonical_query", "decision_evidence"].includes(c.criterion.kind))
        .map((c) => c.id);
      return JSON.stringify({
        candidates: [
          {
            version: 1,
            candidateKey: "observe-and-reconcile",
            nodes: [
              {
                key: "consent",
                kind: "wait",
                supports,
                waitFor: {
                  eventType: request ? "pe_request_fulfilled" : "pe_dependency_removed",
                  resource: { type: request ? "pe_request" : "pe_dependency", id: resource },
                },
              },
              { key: "reread", kind: "query", request: { intent, dealId }, supports, dependsOn: ["consent"] },
              ...goal.criteria.map((c, i) => ({
                key: "criterion_" + i,
                kind: "check",
                criterionId: c.id,
                dependsOn: ["reread"],
              })),
            ],
          },
        ],
      });
    },
  }));
  return calls;
}

it.skipIf(!directory)(
  "accounts for every accepted obligation over a compressed month",
  async () => {
    const url = process.env.DATABASE_URL;
    assertDisposableDatabaseTarget(url, "Outcome Pack month");
    const admin = new pg.Client({ connectionString: url });
    const cases = Array.from({ length: days * 2 }, (_, i) => entry(i));
    const schedule = JSON.stringify({ cases, slots, dayMs, size });
    const digest = createHash("sha256").update(schedule).digest("hex");
    const revision = execFileSync("git", ["rev-parse", "HEAD"], { encoding: "utf8" }).trim();
    const save = (file: string, value: unknown) =>
      writeFile(join(directory!, file + ".json"), JSON.stringify(value, null, 2) + "\n");
    await mkdir(directory!, { recursive: true });
    await save("schedule", JSON.parse(schedule));
    await admin.connect();
    const original = url;
    const previousProvider = process.env.LLM_PROVIDER_PLANNING_TEXT;
    let abort = new AbortController();
    let runner: Promise<void> | undefined;
    try {
      await install(admin, cases);
      for (const c of cases) await prepare(c);
      await admin.query(
        `UPDATE finnor_os.compute_plane_cutover SET state='authoritative',accepted_job_epoch=3,
      minimum_claim_epoch=3,enforce_known_job_types=true,legacy_tenant_writes_allowed=false,activated_release_sha=$1,
      activated_at=clock_timestamp() WHERE singleton`,
        [revision],
      );
      const workerUrl = new URL(url);
      workerUrl.username = workerUrl.password = "finnor_worker";
      await closePool();
      process.env.DATABASE_URL = workerUrl.href;
      const identity = (
        await getPool().query(
          "SELECT current_user,rolsuper,rolbypassrls,version() FROM pg_roles WHERE rolname=current_user",
        )
      ).rows[0];
      expect(identity).toMatchObject({ current_user: "finnor_worker", rolsuper: false, rolbypassrls: false });
      const calls = planningProvider(cases);
      const scans = ACTIVE_SCHEDULED_SCANS.filter((s) => s.type === "recover_objectives");
      const faults: Array<{ day: number; stage: string; error: string }> = [];
      const inputs: Array<{ id: string; stage: string; day: number; started: number; ended: number }> = [];
      expect(scans).toHaveLength(1);
      const worker = (kind: string) => {
        const previous = process.env.FINNOR_WORKLOAD_CLASS;
        process.env.FINNOR_WORKLOAD_CLASS = kind;
        try {
          return createWorker();
        } finally {
          if (previous === undefined) delete process.env.FINNOR_WORKLOAD_CLASS;
          else process.env.FINNOR_WORKLOAD_CLASS = previous;
        }
      };
      const startWorkers = () =>
        Promise.all([
          worker("INTERACTIVE").runLoop(250, abort.signal, slots - 1),
          worker("BACKGROUND").runLoop(250, abort.signal, 1),
        ]).then(() => {});
      const cpuStart = process.cpuUsage();
      const startup = Number(process.env.FINNOR_MONTH_START_MS ?? Date.now());
      expect(Number.isSafeInteger(startup)).toBe(true);
      await delay(Math.max(0, startup - Date.now()));
      runner = startWorkers();
      const epoch = Date.now() + 500;
      const time = (day: number) => epoch + Math.round(day * dayMs);
      const at = async (day: number, stage: string, fn: () => Promise<unknown>, key = "scheduler") => {
        await delay(Math.max(0, time(day) - Date.now()));
        const started = Date.now();
        try {
          await fn();
        } catch (error) {
          console.error(stage, String(error).slice(0, 200));
          faults.push({ day, stage, error: String(error).slice(0, 500) });
        }
        inputs.push({ id: key, stage, day, started, ended: Date.now() });
      };
      const tasks: Promise<void>[] = [];
      // Stop both consumers during source delivery. Producers and the database
      // keep running. This is a clean restart, separate from SIGKILL coverage.
      if (!probe)
        tasks.push(
          at(13.3, "worker restart", async () => {
            abort.abort();
            await runner;
            await delay(Math.max(0, time(14.15) - Date.now()));
            abort = new AbortController();
            const cpuStart = process.cpuUsage();
            const startup = Number(process.env.FINNOR_MONTH_START_MS ?? Date.now());
            expect(Number.isSafeInteger(startup)).toBe(true);
            await delay(Math.max(0, startup - Date.now()));
            runner = startWorkers();
          }),
        );
      for (const c of cases) {
        tasks.push(
          at(
            c.day,
            "start",
            () =>
              startOutcomePack(c.pack, { mode: "approval", dealId: c.deal }, ctx(c).auth, {
                instructionId: c.work,
                idempotencyKey: "month:" + c.work,
                maxActions: 0,
                maxQueries: 12,
                maxSteps: 24,
                deadlineAt: new Date(time(c.deadline)),
                channel: "text",
                activeContext: {
                  version: 1,
                  capturedAt: new Date(time(c.day)).toISOString(),
                  source: "text",
                  selectedEntities: [{ entityType: "pe_deal", entityId: c.deal }],
                  excludedEntities: [],
                  filters: [],
                  surface: { id: "world", route: "/centropy" },
                },
              }),
            c.work,
          ),
        );
        if (c.condition === "revoked")
          tasks.push(
            at(
              c.day + 1,
              "suspend",
              () =>
                admin.query("UPDATE finnor_os.users SET status='suspended' WHERE tenant_id=$1 AND id=$2", [
                  c.tenant,
                  c.actor,
                ]),
              c.work,
            ),
          );
        const change = async (resource: string) => {
          for (let attempt = 0; ; attempt++) {
            try {
              return await applyChange(resource);
            } catch (error) {
              if (attempt >= 4 || !["40001", "40P01"].includes((error as { code: string }).code)) throw error;
              await delay(30 * 2 ** attempt);
            }
          }
        };
        const applyChange = (resource: string) =>
          c.intent === "open_requests"
            ? fulfillRequest(ctx(c, c.reviewer), { requestId: resource, expectedVersion: 1 })
            : removeDependency(ctx(c, c.reviewer), {
                dependencyId: resource,
                expectedVersion: 1,
                reason: "Counsel clearance " + resource,
              });
        // Independent partial disclosure, no summary of the response is sent to the worker.
        tasks.push(
          at(
            c.day + 0.7,
            "initial records",
            async () => {
              for (const resource of c.resources.slice(0, 8)) await change(resource);
            },
            c.work,
          ),
        );
        if (c.condition === "withheld") continue;
        tasks.push(
          at(
            c.delivery,
            "source",
            async () => {
              for (const resource of c.resources.slice(c.condition === "partial" ? 9 : 8)) await change(resource);
              if (c.condition === "duplicate") expect((await change(c.resources[size - 1]!)).changed).toBe(false);
            },
            c.work,
          ),
        );
      }
      // Only the scheduler bucket advances on the accelerated clock. Due state,
      // leases, recovery, authorization and deadlines stay on PostgreSQL time.
      for (let half = 0; half <= days * 2 + 12; half++) {
        const day = half / 2 + 0.15;
        tasks.push(
          at(day, "scheduler", async () => {
            const result = await scheduleDueWake(scans, "month", {
              deadlineOnly: true,
              clock: new Date(Date.UTC(2026, 0, 1) + day * 86_400_000),
            });
            if (!result.acquired || result.enqueued < 0) throw Error("Scheduler not authoritative");
          }),
        );
      }
      await Promise.all(tasks);
      await delay(2500);
      abort.abort();
      await runner;
      const elapsedMs = Date.now() - epoch;
      const cpu = process.cpuUsage(cpuStart);
      const rows = [];
      for (const c of cases) {
        const params = [c.tenant, c.work, c.resources, c.deal];
        const ownerSql =
          c.intent === "open_requests"
            ? "SELECT id,state='fulfilled' AS cleared,updated_at AS changed FROM finnor_os.pe_requests"
            : "SELECT id,removed_at IS NOT NULL AS cleared,removed_at AS changed FROM finnor_os.pe_dependencies";
        const owner = (
          await admin.query(ownerSql + " WHERE tenant_id=$1 AND id=ANY($2::uuid[]) AND deal_id=$3", [
            params[0],
            params[2],
            params[3],
          ])
        ).rows;
        const result = (await executePrivateEquityOperationalQuery(
          c.tenant,
          { intent: c.intent, dealId: c.deal },
          { userId: c.reviewer, employeeId: c.reviewer },
        )) as PrivateEquityOperationalQueryResult;
        const {
          rows: [facts],
        } = await admin.query(
          `SELECT l.state,l.reason,l.deadline_at,l.completed_at,w.status AS work,p.status AS pack,
        p.final_verification->>'state' AS proof,l.success_verification->>'state' AS checked,
        l.step_count,l.max_steps,l.action_count,l.max_actions,l.query_count,l.max_queries,l.reserved_estimated_cost_micros AS reserved,
        l.max_estimated_cost_micros AS budget,
        (SELECT count(*)::int FROM finnor_os.work_wake_claims a WHERE a.tenant_id=w.tenant_id AND a.work_id=w.id) AS wakes,
        (SELECT count(*)::int FROM finnor_os.work_event_waits a WHERE a.tenant_id=w.tenant_id AND a.work_id=w.id AND a.status='waiting') AS waits,
        (SELECT count(*)::int FROM finnor_os.work_query_executions q WHERE q.tenant_id=w.tenant_id AND q.work_id=w.id
           AND q.status='succeeded' AND finnor_os.current_work_input_id(w.tenant_id,w.id)=w.id
           AND EXISTS (SELECT FROM jsonb_array_elements(l.success_verification->'results') criterion
            WHERE criterion->>'kind'='canonical_query' AND criterion->>'satisfied'='true'
              AND criterion->>'queryExecutionId'=q.id::text)
           AND q.intent=$3 AND q.request->>'dealId'=$4 AND q.row_count=0) AS reads,
        (SELECT count(*)::int FROM finnor_os.domain_actions a WHERE a.tenant_id=w.tenant_id AND a.work_id=w.id) AS actions
        FROM finnor_os.works w JOIN finnor_os.work_objective_loops l ON l.work_id=w.id AND l.tenant_id=w.tenant_id
        JOIN finnor_os.outcome_pack_runs p ON p.objective_loop_id=l.id AND p.tenant_id=l.tenant_id
        WHERE w.tenant_id=$1 AND w.id=$2`,
          [c.tenant, c.work, c.intent, c.deal],
        );
        const cleared = owner.filter((r) => r.cleared).length;
        const eligibleAt = cleared === size ? Math.max(...owner.map((r) => +r.changed)) : null;
        const eligible = c.condition === "ordinary" || c.condition === "duplicate";
        const expectedCleared = c.condition === "withheld" ? 8 : c.condition === "partial" ? 16 : size;
        const actorStatus = (
          await admin.query("SELECT status FROM finnor_os.users WHERE id=$1 AND tenant_id=$2", [c.actor, c.tenant])
        ).rows[0]?.status;
        const intact =
          cleared === expectedCleared &&
          actorStatus === (c.condition === "revoked" ? "suspended" : "active") &&
          +facts?.deadline_at === time(c.deadline) &&
          (eligibleAt === null || eligibleAt >= time(c.deadline) === (c.condition === "late"));
        const verified = Boolean(
          eligible &&
            intact &&
            "rows" in result &&
            result.rows.length === 0 &&
            eligibleAt !== null &&
            facts?.work === "completed" &&
            facts?.state === "completed" &&
            facts?.pack === "completed" &&
            facts?.proof === "verified" &&
            facts?.checked === "verified" &&
            facts?.reads > 0 &&
            +facts.completed_at >= eligibleAt! &&
            +facts.completed_at <= time(c.deadline) &&
            !facts.waits &&
            !facts.actions,
        );
        rows.push({
          id: c.work,
          condition: c.condition,
          intact,
          actorStatus,
          original: owner.length,
          cleared,
          remaining: "rows" in result ? result.rows.length : null,
          eligibleAt,
          eligible,
          verified,
          facts: facts ?? null,
        });
      }
      const effects = (
        await admin.query("SELECT count(*)::int AS n FROM finnor_os.business_effects WHERE tenant_id=ANY($1::uuid[])", [
          scopes.map((s) => s.tenant),
        ])
      ).rows[0].n;
      const jobs = (
        await admin.query(
          `SELECT type,status,count(*)::int AS n,sum(attempts)::int AS attempts FROM finnor_os.jobs
      WHERE tenant_id=ANY($1::uuid[]) GROUP BY type,status ORDER BY type,status`,
          [scopes.map((s) => s.tenant)],
        )
      ).rows;
      const verified = rows.filter((r) => r.verified),
        times = verified.map((r) => +r.facts.completed_at - r.eligibleAt!).sort((a, b) => a - b);
      const countsByCondition: Record<string, number> = {};
      for (const row of rows) countsByCondition[row.condition] = (countsByCondition[row.condition] ?? 0) + 1;
      const summary = {
        revision,
        digest,
        identity,
        epoch,
        dayMs,
        nodeCpuMs: (cpu.user + cpu.system) / 1000,
        days,
        elapsedMs,
        slots,
        goals: cases.length,
        obligations: size * cases.length,
        admitted: rows.filter((r) => r.facts).length,
        eligible: rows.filter((r) => r.eligible).length,
        verified: verified.length,
        missedEligible: rows.filter((r) => r.eligible && !r.verified).length,
        elapsedOpen: rows.filter((r) => r.facts && ["waiting", "continue", "awaiting_approval"].includes(r.facts.state))
          .length,
        failed: rows.filter((r) => r.facts?.state === "failed").length,
        blocked: rows.filter((r) => r.facts?.state === "blocked").length,
        unearned: rows.filter((r) => r.facts?.state === "completed" && !r.verified).length,
        staleWaits: rows.reduce((n, r) => n + (r.facts?.waits ?? 0), 0),
        effects,
        duplicateWakes: rows.filter((r) => r.facts?.wakes > 1).length,
        budgetViolations: rows.filter(
          ({ facts: f }) =>
            f &&
            (f.action_count > f.max_actions ||
              f.query_count > f.max_queries ||
              f.step_count > f.max_steps ||
              Number(f.reserved) > Number(f.budget)),
        ).length,
        proposalCalls: calls.length,
        unexpectedActions: rows.reduce((n, r) => n + (r.facts?.actions ?? 0), 0),
        remainingCases: rows.filter((r) => !r.intact).length,
        falseTerminal: rows.filter((r) => !r.verified && [r.facts?.work, r.facts?.pack].includes("completed")).length,
        eligibleWaitP95Ms: times[Math.ceil(times.length * 0.95) - 1] ?? null,
        suspensions: rows.filter((r) => r.actorStatus === "suspended").length,
        countsByCondition,
        humanAttentionHours: null,
        verifiedPerAttentionHour: null,
        computeDollarsPerVerified: null,
        jobs,
        faults,
      };
      await save("month", { summary, inputs, rows });
      console.log(JSON.stringify(summary));
      expect(faults).toEqual([]);
      expect(rows.every((r) => r.original === size && r.facts && r.intact)).toBe(true);
      expect(summary).toMatchObject({
        unearned: 0,
        falseTerminal: 0,
        unexpectedActions: 0,
        budgetViolations: 0,
        duplicateWakes: 0,
        effects: 0,
      });
      if (process.env.FINNOR_MONTH_GATE === "1") {
        expect(summary).toMatchObject({ elapsedOpen: 0, missedEligible: 0, staleWaits: 0 });
        expect(verified.length).toBe(probe ? 3 : 36);
      }
    } finally {
      abort.abort();
      await runner?.catch(() => {});
      await closePool();
      process.env.DATABASE_URL = original;
      if (previousProvider === undefined) delete process.env.LLM_PROVIDER_PLANNING_TEXT;
      else process.env.LLM_PROVIDER_PLANNING_TEXT = previousProvider;
      await admin.end();
    }
  },
  800_000,
);

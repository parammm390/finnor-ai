import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { randomBytes, randomUUID } from "node:crypto";
import { browserHttpFixture } from "../../scripts/v2/browser-http-fixture.mjs";
import { mkdir, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import pg from "pg";
import { migrate } from "../../packages/db/migrate";
import type { ExecutionProjection } from "@finnor/shared-types";
import {
  actionLog, approvalChains, authorityApprovalRequests, authorityApprovalRequestSteps, authorityDecisions, getPool,
  beginWorkPlannerAttempt, closePool, domainActions, lockTenantMaterialCutTx, receiveWork, tenants, transitionWork, transitionWorkTx, users, works,
  workAggregate, WorkControlAuthorizationError, withTenant, withTenantTransaction,
} from "@finnor/db";
import { GET as listWorks } from "../../apps/api/app/api/works/route";
import { GET as getWork } from "../../apps/api/app/api/works/[id]/route";
import { GET as getWorkObjective } from "../../apps/api/app/api/works/[id]/objective/route";
import { GET as getWorkExecution } from "../../apps/api/app/api/works/[id]/execution/route";
import { GET as getWorkReplay } from "../../apps/api/app/api/works/[id]/replay/route";
import { eq } from "drizzle-orm";
import { POST as retryWork } from "../../apps/api/app/api/works/[id]/retry/route";
import { POST as controlObjective } from "../../apps/api/app/api/works/[id]/objective/route";

const DB_URL = process.env.DATABASE_URL ?? "postgres://finnor:finnor@localhost:5432/finnor";
const TENANT_ID = "00000000-0000-4000-8000-0000000093f2";
const OTHER_TENANT_ID = "00000000-0000-4000-8000-0000000093f3";
const RECOVERY_OWNER_ID = randomUUID();
const RECOVERY_PEER_ID = randomUUID();

async function dbUp(): Promise<boolean> {
  const client = new pg.Client({ connectionString: DB_URL, connectionTimeoutMillis: 2_000 });
  try {
    await client.connect();
    await client.end();
    return true;
  } catch {
    return false;
  }
}

const available = await dbUp();

function request(path: string, tenantId = TENANT_ID, init?: RequestInit): Request {
  return new Request(`http://localhost${path}`, {
    ...init,
    headers: { "content-type": "application/json", "x-tenant-id": tenantId, "x-user-role": "owner", "x-user-id": RECOVERY_OWNER_ID, ...init?.headers },
  });
}

async function waitForBlockedReads(observer: pg.Client, blocker: number, queryFragment: string, count: number) {
  const deadline = Date.now() + 3_000;
  do {
    const { rows } = await observer.query<{ blocked: number }>(`SELECT count(*)::int AS blocked
      FROM pg_stat_activity WHERE $1 = ANY(pg_blocking_pids(pid)) AND position($2 IN query) > 0`,
    [blocker, queryFragment]);
    if (rows[0]?.blocked === count) return;
    await delay(20);
  } while (Date.now() < deadline);
  throw new Error(`Expected ${count} Work reads waiting at ${queryFragment}`);
}

describe.skipIf(!available)("durable Work APIs", () => {
  beforeAll(async () => {
    process.env.DATABASE_URL = DB_URL;
    process.env.AUTH_DEV_BYPASS = "1";
    await migrate(DB_URL);
    await withTenant(TENANT_ID, (db) => db.insert(tenants).values({ id: TENANT_ID, name: "Work Route Dealer" }).onConflictDoNothing());
    await withTenant(OTHER_TENANT_ID, (db) => db.insert(tenants).values({ id: OTHER_TENANT_ID, name: "Other Work Route Dealer" }).onConflictDoNothing());
    await withTenant(TENANT_ID, db => db.insert(users).values([
      { id: RECOVERY_OWNER_ID, tenantId: TENANT_ID, role: "owner", email: `work-route-owner-${RECOVERY_OWNER_ID}@example.test` },
      { id: RECOVERY_PEER_ID, tenantId: TENANT_ID, role: "participant", email: `work-route-peer-${RECOVERY_PEER_ID}@example.test` },
    ]));
  });

  afterAll(async () => {
    await closePool();
  });

  it("lists session-scoped active Work and returns its complete aggregate", async () => {
    const received = await receiveWork({
      tenantId: TENANT_ID,
      instruction: "Expose this Work",
      instructionId: randomUUID(),
      sessionId: "work-route-session",
      channel: "text",
      userId: RECOVERY_OWNER_ID,
    });
    const list = await listWorks(request("/api/works?sessionId=work-route-session&active=true"));
    expect(list.status).toBe(200);
    expect((await list.json()).works).toEqual(expect.arrayContaining([expect.objectContaining({ id: received.workId, status: "received" })]));

    const detail = await getWork(request(`/api/works/${received.workId}`), { params: Promise.resolve({ id: received.workId }) });
    expect(detail.status).toBe(200);
    expect((await detail.json()).work).toMatchObject({
      work: { id: received.workId },
      inputs: [expect.objectContaining({ instructionId: received.instructionId })],
      events: [expect.objectContaining({ eventType: "received" })],
    });
  });

  it("reads Work, current input and lifecycle events at one database snapshot", async () => {
    const intake = { tenantId: TENANT_ID, userId: RECOVERY_OWNER_ID, channel: "text" as const };
    const initial = await receiveWork({ ...intake, instruction: "Review the original material" });
    await transitionWork(TENANT_ID, initial.workId, "completed", "test_original_completed");
    const detail = () => getWork(request(`/api/works/${initial.workId}`), { params: Promise.resolve({ id: initial.workId }) });
    const summarize = (work: NonNullable<Awaited<ReturnType<typeof workAggregate>>>) => {
      const lastEvent = work.events.at(-1);
      return { status: work.work.status, inputId: (work.inputs as { id: string }[]).at(-1)?.id,
        lastEvent: lastEvent && { eventType: lastEvent.eventType, toStatus: lastEvent.toStatus } };
    };
    const read = async () => {
      const response = await detail();
      expect(response.status).toBe(200);
      return summarize((await response.json()).work);
    };
    const before = await read();
    expect(before).toMatchObject({ status: "completed", inputId: initial.workInputId, lastEvent: { eventType: "test_original_completed" } });
    const gate = new pg.Client({ connectionString: DB_URL, statement_timeout: 3_000 });
    const observer = new pg.Client({ connectionString: DB_URL, statement_timeout: 3_000 });
    let reading: ReturnType<typeof workAggregate> | undefined;
    let responding: Promise<Response> | undefined;
    try {
      await gate.connect();
      await observer.connect();
      const { rows: [identity] } = await gate.query<{ pid: number }>("SELECT pg_backend_pid() AS pid");
      if (!identity) throw new Error("Disposable lock connection PID unavailable");
      await gate.query("BEGIN");
      await gate.query("LOCK TABLE finnor_os.work_plan_revisions IN ACCESS EXCLUSIVE MODE");
      // The aggregate must retain one snapshot, while the HTTP boundary
      // must refuse to publish that snapshot after the current input changes.
      reading = workAggregate(TENANT_ID, initial.workId);
      responding = detail();
      await waitForBlockedReads(observer, identity.pid, "work_plan_revisions", 2);

      const next = await receiveWork({ ...intake, workId: initial.workId, instruction: "Review the replacement material" });
      await transitionWork(TENANT_ID, initial.workId, "understanding", "test_replacement_started", {}, {
        expectedWorkInputId: next.workInputId,
      });
      await gate.query("COMMIT");
      const spanning = summarize((await reading)!);
      const stale = await responding;
      expect(stale.status).toBe(409);
      expect(stale.headers.get("cache-control")).toBe("private, no-store");
      expect(await stale.json()).toEqual({ error: "Work changed. Refresh before continuing." });
      const after = await read();
      const evidence = process.env.FINNOR_TEST_EVIDENCE_DIR;
      if (evidence) {
        await mkdir(evidence, { recursive: true });
        await writeFile(resolve(evidence, "work-aggregate-snapshot.json"), JSON.stringify({
          workId: initial.workId, oldInputId: initial.workInputId, newInputId: next.workInputId,
          steps: ["Read completed Work", "Block the aggregate after its parent and input reads",
            "Accept and start a new input through the Work owner", "Release the read and compare with a fresh request"],
          observed: { blockedReaders: 2, before, spanning, responseStatus: stale.status, after },
        }, null, 2) + "\n");
      }
      expect(after).toMatchObject({ status: "understanding", inputId: next.workInputId, lastEvent: { eventType: "test_replacement_started" } });
      expect(spanning).toEqual(before);
    } finally {
      await gate.query("ROLLBACK").catch(() => undefined);
      await reading?.catch(() => undefined);
      await responding?.catch(() => undefined);
      await gate.end();
      await observer.end();
    }
  }, 20_000);

  it.each([
    { scenario: "commits a single reconciliation when two detail reads observe the same Work", advanceLifecycle: false },
    { scenario: "discards reconciliations from before a same-status Work event", advanceLifecycle: true },
  ])("$scenario", async ({ advanceLifecycle }) => {
    const intake = await receiveWork({
      tenantId: TENANT_ID, userId: RECOVERY_OWNER_ID, channel: "text", instruction: "Review the completed task",
    });
    await withTenant(TENANT_ID, db => db.insert(domainActions).values({
      tenantId: TENANT_ID, workId: intake.workId, instructionId: intake.instructionId,
      actionType: "fixture_completed_observation", status: "completed",
    }));
    const read = () => getWork(request(`/api/works/${intake.workId}`), { params: Promise.resolve({ id: intake.workId }) });
    const observer = new pg.Client({ connectionString: DB_URL, statement_timeout: 3_000 });
    const reads: Promise<Response>[] = [];
    await observer.connect();
    try {
      await withTenantTransaction(TENANT_ID, {}, async (db, client) => {
        await lockTenantMaterialCutTx(db, TENANT_ID);
        const { rows: [identity] } = await client.query<{ pid: number }>("SELECT pg_backend_pid() AS pid");
        if (!identity) throw new Error("Disposable Work owner PID unavailable");
        reads.push(read(), read());
        await waitForBlockedReads(observer, identity.pid, "pg_advisory_xact_lock", 2);
        if (advanceLifecycle) {
          await transitionWorkTx(db, TENANT_ID, intake.workId, "received", "test_same_status_observation");
        }
      });
      const responses = await Promise.all(reads);
      expect(responses.map(response => response.status)).toEqual([200, 200]);
      const statuses = await Promise.all(responses.map(async response => {
        const { work }: { work: { work: { status: string } } } = await response.json();
        return work.work.status;
      }));
      const cut = await read();
      expect(cut.status).toBe(200);
      const { work }: { work: { work: { status: string }; events: { eventType: string; fromStatus: string; toStatus: string }[] } } = await cut.json();
      const transitions = work.events.filter(event => event.eventType === "children_reconciled");
      const evidence = process.env.FINNOR_TEST_EVIDENCE_DIR;
      if (evidence) {
        await mkdir(evidence, { recursive: true });
        const filename = advanceLifecycle ? "work-reconciliation-superseded.json" : "work-reconciliation-once.json";
        await writeFile(resolve(evidence, filename), JSON.stringify({
          workId: intake.workId, inputId: intake.workInputId,
          steps: ["Record a completed action for active Work", "Hold the native tenant writer lock",
            "Wait for two Work detail reads to attempt reconciliation",
            ...(advanceLifecycle ? ["Record a canonical Work event that keeps the prior status"] : []),
            "Release the lock and read the lifecycle events"],
          observed: { blockedReaders: 2, responseStatuses: responses.map(response => response.status),
            workStatuses: statuses, status: work.work.status, transitions },
        }, null, 2) + "\n");
      }
      expect(statuses).toEqual(advanceLifecycle ? ["received", "received"] : ["completed", "completed"]);
      expect(work.work.status).toBe("completed");
      expect(transitions).toEqual([expect.objectContaining({ fromStatus: "received", toStatus: "completed" })]);
    } finally {
      await Promise.allSettled(reads);
      await observer.end();
    }
  }, 20_000);

  it.each([
    { actionStatus: "completed", workStatus: "completed" },
    { actionStatus: "rejected", workStatus: "cancelled" },
    { actionStatus: "failed", workStatus: "failed" },
    { actionStatus: "blocked_integration_unavailable", workStatus: "failed" },
  ] as const)("keeps prior $actionStatus actions out of continuation reconciliation", async ({ actionStatus, workStatus }) => {
    const scope = { tenantId: TENANT_ID, userId: RECOVERY_OWNER_ID, channel: "text" as const };
    const first = await receiveWork({ ...scope, instruction: "Review the original record" });
    const [previous] = await withTenant(TENANT_ID, db => db.insert(domainActions).values({
      tenantId: TENANT_ID, workId: first.workId, instructionId: first.instructionId,
      actionType: "fixture_original_observation", status: actionStatus,
    }).returning({ id: domainActions.id }));
    expect(previous).toBeDefined();
    await transitionWork(TENANT_ID, first.workId, workStatus, "test_original_settled");
    const next = await receiveWork({ ...scope, workId: first.workId, instruction: "Review the replacement record" });
    await transitionWork(TENANT_ID, first.workId, "understanding", "test_replacement_started", {}, {
      expectedWorkInputId: next.workInputId,
    });
    const read = async () => {
      const response = await getWork(request(`/api/works/${first.workId}`), { params: Promise.resolve({ id: first.workId }) });
      expect(response.status).toBe(200);
      const { work }: { work: { work: { status: string }; inputs: { id: string }[]; actions: { id: string }[] } } = await response.json();
      return { status: work.work.status, inputId: work.inputs.at(-1)?.id, actionIds: work.actions.map(action => action.id) };
    };
    const pending = await read();
    expect(pending).toEqual({ status: "understanding", inputId: next.workInputId, actionIds: [previous?.id] });

    const attempt = await beginWorkPlannerAttempt({
      tenantId: TENANT_ID, workId: first.workId, workInputId: next.workInputId, attemptKey: `continue:${next.workInputId}`,
    });
    const [current] = await withTenant(TENANT_ID, db => db.insert(domainActions).values({
      tenantId: TENANT_ID, workId: first.workId, instructionId: first.instructionId, plannerAttemptId: attempt.id,
      actionType: "fixture_repair_observation", status: "completed",
    }).returning({ id: domainActions.id }));
    expect(current).toBeDefined();
    const completed = await read();
    expect(completed).toEqual({
      status: "completed", inputId: next.workInputId, actionIds: expect.arrayContaining([previous?.id, current?.id]),
    });
    const evidence = process.env.FINNOR_TEST_EVIDENCE_DIR;
    if (evidence) {
      await mkdir(evidence, { recursive: true });
      await writeFile(resolve(evidence, `work-continuation-prior-${actionStatus}.json`), JSON.stringify({
        workId: first.workId, oldInputId: first.workInputId, newInputId: next.workInputId,
        steps: ["Settle the original Work with an input-bound action", "Accept and start the next input",
          "Read through the Work API", "Record a completed action with a current planner attempt and the original instruction reference",
          "Read the current Work and check retention of both actions"],
        observed: { pending, completed },
      }, null, 2) + "\n");
    }
  });

  it("filters every terminal Work before applying the active result limit", async () => {
    const sessionId = `active-work-${randomUUID()}`;
    const active = await receiveWork({
      tenantId: TENANT_ID,
      instruction: "Keep this active Work discoverable",
      sessionId,
      channel: "text",
      userId: RECOVERY_OWNER_ID,
    });
    const terminalWorkIds: string[] = [];
    for (const status of ["completed", "failed", "cancelled"] as const) {
      const terminal = await receiveWork({
        tenantId: TENANT_ID,
        instruction: `Exclude ${status} Work from active discovery`,
        sessionId,
        channel: "text",
        userId: RECOVERY_OWNER_ID,
      });
      await transitionWork(
        TENANT_ID,
        terminal.workId,
        status,
        `test_${status}`,
        {},
        status === "failed" ? { failure: { kind: "test" } } : { finalOutcome: { kind: "test" } },
      );
      terminalWorkIds.push(terminal.workId);
    }

    const summary = await listWorks(request(`/api/works?sessionId=${sessionId}&active=true&view=summary`));
    expect(summary.status).toBe(200);
    expect(summary.headers.get("cache-control")).toBe("private, no-store");
    expect((await summary.json()).works).toEqual([{
      id: active.workId, status: "received", initialInstruction: "Keep this active Work discoverable",
      executionModel: null, updatedAt: expect.any(String),
    }]);

    const response = await listWorks(request(`/api/works?sessionId=${sessionId}&active=true`));
    expect(response.status).toBe(200);
    const body = await response.json() as { works: Array<{ id: string; status: string }> };
    expect(body.works).toEqual(expect.arrayContaining([expect.objectContaining({ id: active.workId, status: "received" })]));
    expect(body.works.some((work) => terminalWorkIds.includes(work.id))).toBe(false);
  });

  it("keeps generic Work detail opaque and scopes assigned access to the list and Desk", async () => {
    const sessionId = `private-work-${randomUUID()}`;
    const secret = `private-intake-${randomUUID()}`;
    const ownerWork = await receiveWork({
      tenantId: TENANT_ID, instruction: secret, channel: "text",
      userId: RECOVERY_OWNER_ID, sessionId,
      activeContext: { internalSecret: "private-frozen-work-context" },
    });
    const sharedSessionForeignWork = await receiveWork({
      tenantId: TENANT_ID, instruction: "Peer's own Work", channel: "text",
      userId: RECOVERY_PEER_ID, sessionId,
    });
    const actorHeaders = { "x-user-id": RECOVERY_PEER_ID, "x-user-role": "participant" };
    const peerList = await listWorks(request(`/api/works?sessionId=${sessionId}`, TENANT_ID, { headers: actorHeaders }));
    expect(peerList.status).toBe(200);
    expect(peerList.headers.get("cache-control")).toBe("private, no-store");
    const peerBody = await peerList.json() as { works: Array<{ id: string; initialInstruction: string }> };
    expect(peerBody.works.map(work => work.id)).toContain(sharedSessionForeignWork.workId);
    expect(peerBody.works.map(work => work.id)).not.toContain(ownerWork.workId);
    expect(JSON.stringify(peerBody)).not.toContain(secret);

    const peerSummary = await listWorks(request(`/api/works?sessionId=${sessionId}&active=true&view=summary`, TENANT_ID, { headers: actorHeaders }));
    expect((await peerSummary.json()).works).toEqual(peerBody.works);
    const ownerSummary = await listWorks(request(`/api/works?sessionId=${sessionId}&active=true&view=summary`));
    expect((await ownerSummary.json()).works).toEqual([{
      id: ownerWork.workId, initialInstruction: secret, status: "received", executionModel: null, updatedAt: expect.any(String),
    }]);
    const ownerList = await listWorks(request(`/api/works?sessionId=${sessionId}&active=true`));
    expect((await ownerList.json()).works[0].activeContext).toEqual({ internalSecret: "private-frozen-work-context" });

    const routes = [
      (await getWork(request(`/api/works/${ownerWork.workId}`, TENANT_ID, { headers: actorHeaders }), { params: Promise.resolve({ id: ownerWork.workId }) })),
      (await getWorkObjective(request(`/api/works/${ownerWork.workId}/objective`, TENANT_ID, { headers: actorHeaders }), { params: Promise.resolve({ id: ownerWork.workId }) })),
      (await getWorkExecution(request(`/api/works/${ownerWork.workId}/execution`, TENANT_ID, { headers: actorHeaders }), { params: Promise.resolve({ id: ownerWork.workId }) })),
      (await getWorkReplay(request(`/api/works/${ownerWork.workId}/replay`, TENANT_ID, { headers: actorHeaders }), { params: Promise.resolve({ id: ownerWork.workId }) })),
    ];
    for (const [index, response] of routes.entries()) {
      expect(response.status).toBe(404);
      expect(await response.json()).toEqual({ error: index === 0 ? "Work not found" : "Not found" });
    }
    const beforeAssignmentDesk = await getWork(request(`/api/works/${ownerWork.workId}?view=desk`, TENANT_ID, { headers: actorHeaders }), { params: Promise.resolve({ id: ownerWork.workId }) });
    expect(beforeAssignmentDesk.status).toBe(404);
    const ownerDetail = await getWork(request(`/api/works/${ownerWork.workId}`), { params: Promise.resolve({ id: ownerWork.workId }) });
    expect(ownerDetail.status).toBe(200);
    expect(ownerDetail.headers.get("cache-control")).toBe("private, no-store");
    const ownerBody = await ownerDetail.json();
    expect(JSON.stringify(ownerBody)).toContain(secret);

    // Assignment is an existing canonical Work relationship, not an invented share grant.
    await withTenant(TENANT_ID, db => db.update(works).set({ assignedTo: RECOVERY_PEER_ID })
      .where(eq(works.id, ownerWork.workId)));
    const assignedList = await listWorks(request(`/api/works?sessionId=${sessionId}`, TENANT_ID, { headers: actorHeaders }));
    expect((await assignedList.json() as { works: Array<{ id: string }> }).works.map(work => work.id)).toContain(ownerWork.workId);
    const assignedDetail = await getWork(request(`/api/works/${ownerWork.workId}`, TENANT_ID, { headers: actorHeaders }), { params: Promise.resolve({ id: ownerWork.workId }) });
    expect(assignedDetail.status).toBe(404);
    expect(await assignedDetail.json()).toEqual({ error: "Work not found" });
    expect(assignedDetail.headers.get("cache-control")).toBe("private, no-store");
    const assignedDesk = await getWork(request(`/api/works/${ownerWork.workId}?view=desk`, TENANT_ID, { headers: actorHeaders }), { params: Promise.resolve({ id: ownerWork.workId }) });
    expect(assignedDesk.status).toBe(200);
    expect(await assignedDesk.json()).toMatchObject({ work: { id: ownerWork.workId } });

    // Suspension immediately revokes the assigned person's read access.
    await withTenant(TENANT_ID, db => db.update(users).set({ status: "suspended" })
      .where(eq(users.id, RECOVERY_PEER_ID)));
    const suspendedDetail = await getWork(request(`/api/works/${ownerWork.workId}?view=desk`, TENANT_ID, { headers: actorHeaders }), { params: Promise.resolve({ id: ownerWork.workId }) });
    expect(suspendedDetail.status).toBe(404);
    const suspendedList = await listWorks(request(`/api/works?sessionId=${sessionId}`, TENANT_ID, { headers: actorHeaders }));
    expect(suspendedList.status).toBe(403);
    expect(suspendedList.headers.get("cache-control")).toBe("private, no-store");
    expect(await suspendedList.json()).not.toHaveProperty("works");
    await withTenant(TENANT_ID, db => db.update(users).set({ status: "active" })
      .where(eq(users.id, RECOVERY_PEER_ID)));
  });

  it("withholds a signed execution response if its delivery session is revoked during projection", async () => {
    const { workId } = await receiveWork({
      tenantId: TENANT_ID, userId: RECOVERY_OWNER_ID, instruction: "Review private execution evidence", channel: "text",
    });
    const sessionId = randomUUID();
    const http = await browserHttpFixture(undefined, TENANT_ID, RECOVERY_OWNER_ID, RECOVERY_PEER_ID, {
      apiPort: 0, authPort: 0, secret: randomBytes(32), issuedAt: Date.now(),
      sessions: { [RECOVERY_OWNER_ID]: sessionId, [RECOVERY_PEER_ID]: randomUUID() },
      users: [
        { id: RECOVERY_OWNER_ID, email: `work-route-owner-${RECOVERY_OWNER_ID}@example.test` },
        { id: RECOVERY_PEER_ID, email: `work-route-peer-${RECOVERY_PEER_ID}@example.test` },
      ],
      admit() {},
    });
    const read = () => http.readResponse(`works/${workId}/execution`, {});
    const gate = new pg.Client({ connectionString: DB_URL, statement_timeout: 3_000 });
    const observer = new pg.Client({ connectionString: DB_URL, statement_timeout: 3_000 });
    let responding: Promise<Response> | undefined;
    try {
      await gate.connect();
      await observer.connect();
      const before = await read();
      expect(before.status).toBe(200);
      expect(await before.json()).toHaveProperty("execution");
      const { rows: [identity] } = await gate.query<{ pid: number }>("SELECT pg_backend_pid() AS pid");
      if (!identity) throw new Error("Disposable lock connection PID unavailable");
      await gate.query("BEGIN");
      // This relation is read only after the entry access check and approval lookups.
      await gate.query("LOCK TABLE finnor_os.communication_deliveries IN ACCESS EXCLUSIVE MODE");
      responding = read();
      await waitForBlockedReads(observer, identity.pid, "communication_deliveries", 1);
      await observer.query(`INSERT INTO finnor_os.auth_delivery_sessions
        (tenant_id,session_id,principal_id,subject,expires_at,revoked_at)
        VALUES($1,$2,$3,$4,now()+interval '30 minutes',now())`,
      [TENANT_ID, sessionId, RECOVERY_OWNER_ID, RECOVERY_OWNER_ID]);
      await gate.query("COMMIT");
      const denied = await responding;
      expect(denied.status).toBe(403);
      expect(denied.headers.get("cache-control")).toBe("private, no-store");
      expect(await denied.json()).toEqual({ error: "Employee access is unavailable" });
    } finally {
      await gate.query("ROLLBACK").catch(() => undefined);
      await responding?.catch(() => undefined);
      await gate.end();
      await observer.end();
      await http.close();
    }
  }, 20_000);

  it("checks pending execution controls together and keeps each approval bound to its action", async () => {
    const tenantId = TENANT_ID;
    const { workId } = await receiveWork({
      tenantId, userId: RECOVERY_OWNER_ID, instruction: "Review the diligence decisions", channel: "text",
    });
    const chainId = randomUUID();
    const pending = randomUUID(), review = randomUUID();
    await withTenant(tenantId, async db => {
      await db.insert(approvalChains).values({ id: chainId, tenantId, name: "Diligence", key: chainId });
      await db.insert(domainActions).values([
        { id: pending, tenantId, workId, actionType: "pe_diligence_review", status: "pending" },
        { id: review, tenantId, workId, actionType: "pe_diligence_review", status: "needs_human_review" },
      ]);
      for (const domainActionId of [pending, review]) {
        const authorityDecisionId = randomUUID(), approvalRequestId = randomUUID();
        await db.insert(authorityDecisions).values({
          id: authorityDecisionId, tenantId, employeeId: RECOVERY_OWNER_ID, workId, domainActionId,
          authorityRevision: 1, operation: "action", capability: "action:pe_diligence_review",
          risk: "medium", outcome: "approval_required", reasonCode: "REVIEW", approvalChainId: chainId,
        });
        await db.insert(authorityApprovalRequests).values({
          id: approvalRequestId, tenantId, requesterId: RECOVERY_OWNER_ID, domainActionId,
          authorityDecisionId, approvalChainId: chainId,
        });
        await db.insert(authorityApprovalRequestSteps).values({
          tenantId, approvalRequestId, sequence: 1, approverCapability: "approve:$action",
        });
      }
    });

    const read = async () => {
      const pool = getPool();
      let connections = 0;
      const acquired = () => { connections++; };
      pool.on("acquire", acquired);
      try {
        const res = await getWorkExecution(request(`/api/works/${workId}/execution`), { params: Promise.resolve({ id: workId }) });
        expect(res.status).toBe(200);
        const { execution } = await res.json() as { execution: ExecutionProjection };
        const controls = new Map(execution.nodes.map(node => [node.id, node.controls.map(control => control.kind)]));
        return { connections, controls };
      } finally {
        pool.off("acquire", acquired);
      }
    };
    const small = await read();
    const unapproved = Array.from({ length: 25 }, () => randomUUID());
    await withTenant(tenantId, db => db.insert(domainActions).values(unapproved.map(id => ({
      id, tenantId, workId, actionType: "pe_diligence_review", status: "pending" as const,
    }))));
    const large = await read();
    expect(large.controls.get(pending)).toEqual(["approve", "reject", "escalate"]);
    expect(large.controls.get(review)).toEqual(["approve", "reject"]);
    for (const id of unapproved) expect(large.controls.get(id)).toEqual([]);
    expect(large.connections).toBeLessThanOrEqual(small.connections);
  });

  it("preserves execution dependencies, targets and the latest failure per action", async () => {
    const tenantId = TENANT_ID;
    const { workId } = await receiveWork({
      tenantId, userId: RECOVERY_OWNER_ID, instruction: "Review the missed evidence", channel: "text",
    });
    const dealId = randomUUID(), documentId = randomUUID();
    const first = randomUUID(), second = randomUUID(), lastFailure = randomUUID();
    await withTenant(tenantId, async db => {
      await db.insert(domainActions).values([
        { id: first, tenantId, workId, actionType: "pe_diligence_review", status: "failed", payload: { dealId } },
        { id: second, tenantId, workId, actionType: "pe_diligence_review", status: "pending", dependsOn: [first], payload: { documentId } },
      ]);
      await db.insert(actionLog).values([
        { tenantId, domainActionId: first, step: "request", timestamp: new Date(1), output: { status: "failed", reason: "earlier failure" } },
        { id: lastFailure, tenantId, domainActionId: first, step: "request", timestamp: new Date(2),
          input: { unrelated: "private execution inputs" }, output: { status: "failed", reason: "latest failure" } },
      ]);
    });
    const response = await getWorkExecution(request(`/api/works/${workId}/execution`), { params: Promise.resolve({ id: workId }) });
    expect(response.status).toBe(200);
    const { execution } = await response.json() as { execution: ExecutionProjection };
    expect(JSON.stringify(execution)).not.toContain("private execution inputs");
    expect(execution.nodes.find(node => node.id === first)).toMatchObject({
      dependentIds: [second], targets: [{ entityType: "pe_deal", entityId: dealId }],
      failure: { message: "latest failure", sourceRef: `action_log:${lastFailure}` },
    });
    expect(execution.nodes.find(node => node.id === second)).toMatchObject({
      dependencyIds: [first], targets: [{ entityType: "document", entityId: documentId }], failure: null,
    });
  });

  it("does not silently grant a human access to ownerless system Work", async () => {
    const secret = `ownerless-system-work-${randomUUID()}`;
    const sessionId = `system-session-${randomUUID()}`;
    const received = await receiveWork({
      tenantId: TENANT_ID,
      instruction: secret,
      channel: "console",
      sessionId,
    });
    const detail = await getWork(request(`/api/works/${received.workId}`), {
      params: Promise.resolve({ id: received.workId }),
    });
    expect(detail.status).toBe(404);
    expect(JSON.stringify(await detail.json())).not.toContain(secret);
    const list = await listWorks(request(`/api/works?sessionId=${encodeURIComponent(sessionId)}`));
    expect((await list.json() as { works: Array<{ id: string }> }).works.some(row => row.id === received.workId)).toBe(false);
  });

  it("does not expose Work across tenants", async () => {
    const received = await receiveWork({ tenantId: TENANT_ID, instruction: "Private Work", channel: "console" });
    const response = await getWork(request(`/api/works/${received.workId}`, OTHER_TENANT_ID), { params: Promise.resolve({ id: received.workId }) });
    expect(response.status).toBe(404);
  });

  it("never exposes or mutates a different employee's Work on HTTP retry", async () => {
    const received = await receiveWork({
      tenantId: TENANT_ID, instruction: "Recover private employee Work",
      channel: "text", userId: RECOVERY_OWNER_ID,
    });
    await transitionWork(TENANT_ID, received.workId, "failed", "test_failed", { source: "test" },
      { failure: { kind: "test" } });
    const response = await retryWork(request(`/api/works/${received.workId}/retry`, TENANT_ID, {
      method: "POST",
      headers: { "x-user-id": RECOVERY_PEER_ID },
      body: JSON.stringify({ idempotencyKey: "foreign-user-should-not-retry" }),
    }), { params: Promise.resolve({ id: received.workId }) });
    expect(response.status).toBe(404);
    expect(await response.json()).toEqual({ error: "Work not found" });
    expect((await workAggregate(TENANT_ID, received.workId))!.work).toMatchObject({ status: "failed" });
  });

  it("refuses same-tenant objective cancellation and redirect from a different employee", async () => {
    const original = await receiveWork({
      tenantId: TENANT_ID, userId: RECOVERY_OWNER_ID,
      instruction: "Complete the original company's diligence", channel: "text",
    });
    const unauthorized = { "x-user-id": RECOVERY_PEER_ID };
    for (const body of [
      { command: "cancel" },
      { command: "interrupt" },
      { command: "continue" },
      { command: "redirect", objective: "Replace original objective without permission" },
    ]) {
      const response = await controlObjective(request(`/api/works/${original.workId}/objective`, TENANT_ID, {
        method: "POST", headers: unauthorized, body: JSON.stringify(body),
      }), { params: Promise.resolve({ id: original.workId }) });
      expect(response.status).toBe(404);
      expect(await response.json()).toEqual({ error: "Work not found" });
    }
    const after = await workAggregate(TENANT_ID, original.workId);
    expect(after?.work).toMatchObject({ status: "received" });
    expect(after?.inputs).toHaveLength(1);
  });

  it("checks current ownership before any redirected intake or idempotent replay", async () => {
    const original = await receiveWork({
      tenantId: TENANT_ID, userId: RECOVERY_OWNER_ID,
      instruction: "Deliver the baseline Work outcome", channel: "text",
    });
    const redirected = {
      tenantId: TENANT_ID, workId: original.workId, channel: "text" as const,
      instruction: "Change the Work objective", idempotencyKey: `redirect:${randomUUID()}`,
      requireCurrentEmployeeOwner: true,
    };
    await expect(receiveWork({ ...redirected, userId: RECOVERY_PEER_ID }))
      .rejects.toBeInstanceOf(WorkControlAuthorizationError);
    expect((await workAggregate(TENANT_ID, original.workId))?.inputs).toHaveLength(1);
    const allowed = await receiveWork({ ...redirected, userId: RECOVERY_OWNER_ID });
    expect(allowed).toMatchObject({ workId: original.workId, duplicate: false });
    await expect(receiveWork({ ...redirected, userId: RECOVERY_PEER_ID }))
      .rejects.toBeInstanceOf(WorkControlAuthorizationError);
    expect((await workAggregate(TENANT_ID, original.workId))?.inputs).toHaveLength(2);
  });

  it("rejects retry for a completed Work before invoking the planner", async () => {
    const received = await receiveWork({ tenantId: TENANT_ID, instruction: "Already done", channel: "console", userId: RECOVERY_OWNER_ID });
    await transitionWork(TENANT_ID, received.workId, "completed", "test_completed", {}, { finalOutcome: { kind: "test" } });
    const response = await retryWork(request(`/api/works/${received.workId}/retry`, TENANT_ID, {
      method: "POST",
      body: JSON.stringify({ idempotencyKey: "completed-work-retry" }),
    }), { params: Promise.resolve({ id: received.workId }) });
    expect(response.status).toBe(409);
    expect((await response.json()).error).toMatch(/only failed Work/i);
  });
});

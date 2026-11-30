import { mkdir, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { randomUUID } from "node:crypto";
import pg from "pg";
import { migrate } from "../../packages/db/migrate";
import {
  beginWorkPlannerAttempt,
  claimWorkRecovery,
  WorkRecoveryAuthorizationError,
  closePool,
  domainActions,
  finishWorkPlannerAttempt,
  latestWorkInput,
  receiveWork,
  reconcileWorkStatus,
  tenants,
  users,
  works,
  transitionWork,
  WorkTransitionConflictError,
  withTenant,
  workAggregate,
  workInputs,
} from "@finnor/db";
import { FinnorOrchestrator } from "@finnor/orchestration";
import { openReceipt, submitCommand } from "@finnor/workflow-runtime";
import { eq } from "drizzle-orm";

const DB_URL = process.env.DATABASE_URL ?? "postgres://finnor:finnor@localhost:5432/finnor";
const TENANT_ID = "00000000-0000-4000-8000-0000000092f2";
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

describe.skipIf(!available)("Upgrade 2 durable Work kernel", () => {
  beforeAll(async () => {
    process.env.DATABASE_URL = DB_URL;
    process.env.SECRETS_PROVIDER = "env";
    await migrate(DB_URL);
    await withTenant(TENANT_ID, (db) => db.insert(tenants).values({ id: TENANT_ID, name: "Work Kernel Test Dealer" }).onConflictDoNothing());
    await withTenant(TENANT_ID, (db) => db.insert(users).values([
      { id: RECOVERY_OWNER_ID, tenantId: TENANT_ID, email: `recovery-owner-${RECOVERY_OWNER_ID}@example.test`, role: "owner" },
      { id: RECOVERY_PEER_ID, tenantId: TENANT_ID, email: `recovery-peer-${RECOVERY_PEER_ID}@example.test`, role: "dispatcher" },
    ]));
  });

  afterAll(async () => {
    await closePool();
  });

  it("uses durable intake sequence when Work input timestamps are reversed", async () => {
    const intake = (instruction: string, workId?: string, instructionId?: string) => receiveWork({
      tenantId: TENANT_ID, userId: RECOVERY_OWNER_ID, instruction, workId, instructionId, channel: "text",
    });
    const first = await intake("Start the review");
    const earlier = await intake("Review the original report", first.workId);
    const later = await intake("Review the revised report", first.workId, "A" + randomUUID().toUpperCase().slice(1));
    await withTenant(TENANT_ID, async db => {
      await db.update(workInputs).set({ createdAt: new Date("2000-01-02T00:00:00Z") }).where(eq(workInputs.id, earlier.workInputId));
      await db.update(workInputs).set({ createdAt: new Date("2000-01-01T00:00:00Z") }).where(eq(workInputs.id, later.workInputId));
      await db.update(workInputs).set({ createdAt: new Date("1999-12-31T00:00:00Z") }).where(eq(workInputs.id, first.workInputId));
    });
    const latest = await latestWorkInput(TENANT_ID, first.workId);
    const recentInputs = (await workAggregate(TENANT_ID, first.workId))?.inputs as Array<{ id: string }>;
    const aggregateInput = recentInputs.at(-1)?.id;
    const attempt = (workInputId: string) => transitionWork(TENANT_ID, first.workId, "understanding",
      "test_work_input_understanding", {}, { expectedWorkInputId: workInputId }).then(() => "accepted", (error: Error) => error.message);
    const latestTransition = await attempt(later.workInputId);
    const earlierTransition = await attempt(earlier.workInputId);
    await transitionWork(TENANT_ID, first.workId, "failed", "test_work_input_failure");
    const recovery = await claimWorkRecovery({
      tenantId: TENANT_ID, workId: first.workId, requestedBy: RECOVERY_OWNER_ID, attemptKey: "retry:work-input-order",
    });
    const output = process.env.FINNOR_TEST_EVIDENCE_DIR;
    if (output) {
      await mkdir(output, { recursive: true });
      await writeFile(resolve(output, "work-input-order.json"), JSON.stringify({
        inputs: { first, earlier, later },
        steps: ["Accept three inputs with the native Work intake", "Assign historical timestamps in reverse intake order",
          "Read the current input", "Exercise both transition claims", "Record a failure and claim recovery"],
        observed: { latest: latest?.id, aggregateInput, latestTransition, earlierTransition, recovery: recovery.input?.id },
      }, null, 2) + "\n");
    }
    expect(latest?.id).toBe(later.workInputId);
    expect(aggregateInput).toBe(later.workInputId);
    expect(latestTransition).toBe("accepted");
    expect(earlierTransition).toMatch(/is no longer active/);
    expect(recovery.input?.id).toBe(later.workInputId);
  });

  it("keeps the timestamp and identity ordering for legacy Work input rows", async () => {
    const first = await receiveWork({
      tenantId: TENANT_ID, userId: RECOVERY_OWNER_ID, instruction: "Original legacy intake", channel: "text",
    });
    const low = "10000000-0000-4000-8000-000000000001";
    const high = "10000000-0000-4000-8000-000000000002";
    const createdAt = new Date("2090-01-01T00:00:00Z");
    await withTenant(TENANT_ID, db => db.insert(workInputs).values([low, high].map(id => ({
      id, tenantId: TENANT_ID, workId: first.workId, instructionId: id, createdAt,
      channel: "text" as const, instructionText: "Persisted legacy input", createdBy: RECOVERY_OWNER_ID,
    }))));
    const output = process.env.FINNOR_TEST_EVIDENCE_DIR;
    const latest = await latestWorkInput(TENANT_ID, first.workId);
    if (output) {
      await mkdir(output, { recursive: true });
      await writeFile(resolve(output, "work-input-order-legacy.json"), JSON.stringify({
        inputs: { workId: first.workId, tiedIds: [low, high], createdAt },
        steps: ["Record Work and historical input rows without continuation receipts", "Read the latest legacy input"],
        observed: { id: latest?.id, createdAt: latest?.createdAt },
      }, null, 2) + "\n");
    }
    expect(latest?.id).toBe(high);
    expect(latest?.createdAt).toEqual(createdAt);
  });

  it("claims intake exactly once and lets typed and voice inputs continue the same Work/context", async () => {
    const instructionId = randomUUID();
    const idempotencyKey = `work-kernel:${randomUUID()}`;
    const first = await receiveWork({
      tenantId: TENANT_ID,
      instruction: "Prepare the Peterson service visit",
      instructionId,
      idempotencyKey,
      sessionId: "shared-session",
      channel: "text",
      activeContext: { dealId: "deal-a" },
    });
    const duplicate = await receiveWork({
      tenantId: TENANT_ID,
      instruction: "Prepare the Peterson service visit",
      instructionId,
      idempotencyKey,
      sessionId: "shared-session",
      channel: "text",
    });
    await transitionWork(TENANT_ID, first.workId, "failed", "planning_failed", { message: "test failure" });
    const continuation = await receiveWork({
      tenantId: TENANT_ID,
      workId: first.workId,
      instructionId: randomUUID(),
      idempotencyKey: `work-kernel:${randomUUID()}`,
      instruction: "Make that tomorrow morning",
      sessionId: "shared-session",
      channel: "voice",
      activeContext: { appointmentWindow: "morning" },
    });

    expect(first.created).toBe(true);
    expect(duplicate).toMatchObject({ workId: first.workId, workInputId: first.workInputId, duplicate: true });
    expect(continuation.workId).toBe(first.workId);
    const aggregate = await workAggregate(TENANT_ID, first.workId);
    expect(aggregate).not.toBeNull();
    expect((aggregate!.inputs as unknown[])).toHaveLength(2);
    expect((aggregate!.work as { status: string; sessionId: string; activeContext: Record<string, unknown> })).toMatchObject({
      status: "recovery",
      sessionId: "shared-session",
      activeContext: { dealId: "deal-a" },
    });
    expect((aggregate!.events as Array<{ seq: number; eventType: string }>).map((event) => event.seq)).toEqual([1, 2, 3]);
    expect((aggregate!.events as Array<{ eventType: string }>).at(-1)?.eventType).toBe("recovery_input_received");
  });

  it("keeps cancellation terminal against late planner and child reconciliation writes", async () => {
    const received = await receiveWork({
      tenantId: TENANT_ID,
      instruction: "Plan something slowly",
      instructionId: randomUUID(),
      channel: "text",
    });
    await transitionWork(TENANT_ID, received.workId, "planning", "planning_started", {}, { expectedWorkInputId: received.workInputId });
    await transitionWork(TENANT_ID, received.workId, "cancelled", "cancelled", { requestedBy: "test" });
    await withTenant(TENANT_ID, (db) => db.insert(domainActions).values({
      tenantId: TENANT_ID,
      workId: received.workId,
      instructionId: received.instructionId,
      actionType: "late_planner_draft",
      payload: {},
      status: "draft",
    }));

    await expect(transitionWork(
      TENANT_ID,
      received.workId,
      "ready",
      "planner_succeeded",
      {},
      { expectedWorkInputId: received.workInputId },
    )).rejects.toBeInstanceOf(WorkTransitionConflictError);
    expect(await reconcileWorkStatus(TENANT_ID, received.workId)).toBe("cancelled");
    expect((await workAggregate(TENANT_ID, received.workId))!.work).toMatchObject({ status: "cancelled" });
  });

  it("requires an explicit recovery transition before failed Work can become ready again", async () => {
    const received = await receiveWork({
      tenantId: TENANT_ID,
      instruction: "Exercise the failed Work fence",
      instructionId: randomUUID(),
      channel: "text",
    });
    await transitionWork(TENANT_ID, received.workId, "failed", "planning_failed", { message: "test failure" });

    await expect(transitionWork(
      TENANT_ID,
      received.workId,
      "ready",
      "stale_planner_succeeded",
      {},
      { expectedWorkInputId: received.workInputId },
    )).rejects.toBeInstanceOf(WorkTransitionConflictError);

    await transitionWork(TENANT_ID, received.workId, "recovery", "retry_requested", { requestedBy: "test" });
    await transitionWork(TENANT_ID, received.workId, "ready", "recovery_ready");
    expect((await workAggregate(TENANT_ID, received.workId))!.work).toMatchObject({ status: "ready" });
  });

  it("allows only one concurrent recovery lease across distinct request keys", async () => {
    const received = await receiveWork({
      tenantId: TENANT_ID,
      instruction: "Exercise concurrent recovery claims",
      instructionId: randomUUID(),
      channel: "text",
      userId: RECOVERY_OWNER_ID,
    });
    await transitionWork(TENANT_ID, received.workId, "failed", "planning_failed", { message: "test failure" });

    // A valid tenant peer cannot read/replay or mutate the owner's recovery claim.
    await expect(claimWorkRecovery({
      tenantId: TENANT_ID, workId: received.workId, attemptKey: "retry:foreign",
      requestedBy: RECOVERY_PEER_ID,
    })).rejects.toBeInstanceOf(WorkRecoveryAuthorizationError);
    expect((await workAggregate(TENANT_ID, received.workId))!.work).toMatchObject({ status: "failed" });

    const claims = await Promise.all([
      claimWorkRecovery({ tenantId: TENANT_ID, workId: received.workId, attemptKey: "retry:one", requestedBy: RECOVERY_OWNER_ID }),
      claimWorkRecovery({ tenantId: TENANT_ID, workId: received.workId, attemptKey: "retry:two", requestedBy: RECOVERY_OWNER_ID }),
    ]);
    expect(claims.filter((claim) => claim.claimed)).toHaveLength(1);
    expect(claims.filter((claim) => !claim.claimed)).toHaveLength(1);
    expect(new Set(claims.map((claim) => claim.activeAttemptKey)).size).toBe(1);
    expect((await workAggregate(TENANT_ID, received.workId))!.work).toMatchObject({ status: "recovery" });
    await expect(claimWorkRecovery({
      tenantId: TENANT_ID, workId: received.workId, attemptKey: claims[0]!.activeAttemptKey,
      requestedBy: RECOVERY_PEER_ID,
    })).rejects.toBeInstanceOf(WorkRecoveryAuthorizationError);
  });

  it("lets only the request that still holds the recovery lease start a planner", async () => {
    const received = await receiveWork({
      tenantId: TENANT_ID,
      instruction: "Take over a stalled recovery claim",
      instructionId: randomUUID(),
      channel: "text",
      userId: RECOVERY_OWNER_ID,
    });
    await transitionWork(TENANT_ID, received.workId, "failed", "planning_failed", { message: "test failure" });
    const stalled = await claimWorkRecovery({ tenantId: TENANT_ID, workId: received.workId, attemptKey: "retry:stalled", requestedBy: RECOVERY_OWNER_ID });
    expect(stalled.claimed).toBe(true);
    const [claimed] = await withTenant(TENANT_ID, db => db.select({ recovery: works.recovery }).from(works).where(eq(works.id, received.workId)));
    await withTenant(TENANT_ID, db => db.update(works).set({
      recovery: { ...(claimed!.recovery as Record<string, unknown>), claimedAt: new Date(Date.now() - 16 * 60_000).toISOString() },
    }).where(eq(works.id, received.workId)));
    const takeover = await claimWorkRecovery({ tenantId: TENANT_ID, workId: received.workId, attemptKey: "retry:takeover", requestedBy: RECOVERY_OWNER_ID });
    expect(takeover.claimed).toBe(true);

    await expect(beginWorkPlannerAttempt({ tenantId: TENANT_ID, workId: received.workId, workInputId: takeover.input!.id, attemptKey: "retry:takeover" }))
      .resolves.toMatchObject({ claimed: true });
    await expect(beginWorkPlannerAttempt({ tenantId: TENANT_ID, workId: received.workId, workInputId: stalled.input!.id, attemptKey: "retry:stalled" }))
      .rejects.toBeInstanceOf(WorkTransitionConflictError);
    const attempts = (await workAggregate(TENANT_ID, received.workId))!.plannerAttempts as Array<{ attemptKey: string }>;
    expect(attempts.map(attempt => attempt.attemptKey)).toEqual(["retry:takeover"]);
  });

  it("rejects superseded recovery understanding and context failure before another planner can start", async () => {
    const received = await receiveWork({
      tenantId: TENANT_ID, instruction: "Fence stale context retrieval",
      instructionId: randomUUID(), channel: "text", userId: RECOVERY_OWNER_ID,
    });
    await transitionWork(TENANT_ID, received.workId, "failed", "planning_failed");
    const staleKey = `retry:stale-context:${randomUUID()}`;
    const currentKey = `retry:current-context:${randomUUID()}`;
    await claimWorkRecovery({ tenantId: TENANT_ID, workId: received.workId, attemptKey: staleKey, requestedBy: RECOVERY_OWNER_ID });
    const [claimed] = await withTenant(TENANT_ID, db => db.select({ recovery: works.recovery }).from(works).where(eq(works.id, received.workId)));
    await withTenant(TENANT_ID, db => db.update(works).set({
      recovery: { ...(claimed!.recovery as Record<string, unknown>), claimedAt: new Date(Date.now() - 16 * 60_000).toISOString() },
    }).where(eq(works.id, received.workId)));
    const current = await claimWorkRecovery({ tenantId: TENANT_ID, workId: received.workId, attemptKey: currentKey, requestedBy: RECOVERY_OWNER_ID });
    await transitionWork(TENANT_ID, received.workId, "understanding", "understanding_started", {}, {
      expectedWorkInputId: received.workInputId, expectedRecoveryAttemptKey: currentKey,
    });
    const planner = await beginWorkPlannerAttempt({ tenantId: TENANT_ID, workId: received.workId, workInputId: current.input!.id, attemptKey: currentKey });
    await transitionWork(TENANT_ID, received.workId, "planning", "planning_started", { plannerAttemptId: planner.id }, {
      expectedWorkInputId: received.workInputId, expectedRecoveryAttemptKey: currentKey,
    });
    const before = await workAggregate(TENANT_ID, received.workId);
    for (const status of ["understanding", "failed"] as const) {
      await expect(transitionWork(TENANT_ID, received.workId, status, "stale_context_result", {}, {
        expectedWorkInputId: received.workInputId, expectedRecoveryAttemptKey: staleKey,
      })).rejects.toBeInstanceOf(WorkTransitionConflictError);
    }
    await expect(claimWorkRecovery({ tenantId: TENANT_ID, workId: received.workId, attemptKey: `retry:third:${randomUUID()}`, requestedBy: RECOVERY_OWNER_ID }))
      .rejects.toBeInstanceOf(WorkTransitionConflictError);
    const after = await workAggregate(TENANT_ID, received.workId);
    expect(after!.work).toMatchObject({ status: "planning" });
    expect(after!.events).toEqual(before!.events);
    expect(after!.plannerAttempts).toMatchObject([{ id: planner.id, attemptKey: currentKey, status: "planning" }]);
    const evidenceDir = resolve(process.env.FINNOR_TEST_EVIDENCE_DIR ?? "artifacts/runtime-invariants");
    await mkdir(evidenceDir, { recursive: true });
    await writeFile(resolve(evidenceDir, "recovery-write-fence.json"), JSON.stringify({
      test: "recovery-write-fence", rerun: "npx vitest run tests/integration/work-kernel.test.ts -t 'superseded recovery'",
      inputs: { tenantId: TENANT_ID, workId: received.workId, workInputId: received.workInputId, staleKey, currentKey },
      steps: ["claim old retry", "expire old claim", "claim takeover", "start takeover planner", "reject stale understanding and failure", "reject third claim"],
      observed: { before: before!.work, after: after!.work, events: after!.events, attempts: after!.plannerAttempts },
    }, null, 2) + "\n");
  });

  it("revokes the old owner's recovery rights when current ownership changes", async () => {
    const received = await receiveWork({
      tenantId: TENANT_ID,
      instruction: "Continue Work after explicit ownership transfer",
      instructionId: randomUUID(),
      channel: "text",
      userId: RECOVERY_OWNER_ID,
    });
    await transitionWork(TENANT_ID, received.workId, "failed", "planning_failed", { message: "test failure" });
    // Simulates the committed current_owner_id change made by governed handoff.
    await withTenant(TENANT_ID, db => db.update(works).set({ currentOwnerId: RECOVERY_PEER_ID })
      .where(eq(works.id, received.workId)));
    await expect(claimWorkRecovery({
      tenantId: TENANT_ID, workId: received.workId, attemptKey: "retry:old-owner",
      requestedBy: RECOVERY_OWNER_ID,
    })).rejects.toBeInstanceOf(WorkRecoveryAuthorizationError);
    const claim = await claimWorkRecovery({
      tenantId: TENANT_ID, workId: received.workId, attemptKey: "retry:new-owner",
      requestedBy: RECOVERY_PEER_ID,
    });
    expect(claim).toMatchObject({ claimed: true, status: "claimed" });
  });

  it("allows only a newer explicit input to continue cancelled Work", async () => {
    const first = await receiveWork({
      tenantId: TENANT_ID,
      instruction: "First turn",
      instructionId: randomUUID(),
      channel: "text",
    });
    await transitionWork(TENANT_ID, first.workId, "cancelled", "cancelled", { requestedBy: "test" });
    const continuation = await receiveWork({
      tenantId: TENANT_ID,
      workId: first.workId,
      instruction: "Continue with a new turn",
      instructionId: randomUUID(),
      channel: "text",
    });

    await expect(transitionWork(
      TENANT_ID,
      first.workId,
      "planning",
      "stale_planner_write",
      {},
      { expectedWorkInputId: first.workInputId },
    )).rejects.toBeInstanceOf(WorkTransitionConflictError);
    await transitionWork(
      TENANT_ID,
      first.workId,
      "understanding",
      "understanding_started",
      { workInputId: continuation.workInputId },
      { expectedWorkInputId: continuation.workInputId },
    );
    expect((await workAggregate(TENANT_ID, first.workId))!.work).toMatchObject({ status: "understanding" });
  });

  it("reconciles an all-rejected plan as cancelled, never completed", async () => {
    const received = await receiveWork({
      tenantId: TENANT_ID,
      instruction: "Propose an action that the owner rejects",
      instructionId: randomUUID(),
      channel: "text",
    });
    await withTenant(TENANT_ID, (db) => db.insert(domainActions).values({
      tenantId: TENANT_ID,
      workId: received.workId,
      instructionId: received.instructionId,
      actionType: "rejected_plan_action",
      payload: {},
      status: "rejected",
    }));
    expect(await reconcileWorkStatus(TENANT_ID, received.workId)).toBe("cancelled");
    expect((await workAggregate(TENANT_ID, received.workId))!.work).toMatchObject({ status: "cancelled" });
  });

  it("accepts meaningful persistent work before a legacy one-shot planner can time out and deduplicates the Objective", async () => {
    let plannerCalls = 0;
    const planner = {
      async plan() {
        plannerCalls += 1;
        throw new Error("The one-shot planner must not own meaningful persistent work");
      },
    };
    const orchestrator = new FinnorOrchestrator({
      planner,
      fastReadOnlyRouter: { classify: () => ({ route: "planner", reason: "unsupported" }), route: async () => null },
    });
    const instructionId = randomUUID();
    const opts = { instructionId, idempotencyKey: `planner-failure:${randomUUID()}`, channel: "text" as const };

    const first = await orchestrator.handleInstructionResult("Schedule a service visit for the Petersons and keep responsibility until it is confirmed", {
      tenantId: TENANT_ID,
      userId: "system:test",
      role: "owner",
    }, opts);
    const retry = await orchestrator.handleInstructionResult("Schedule a service visit for the Petersons and keep responsibility until it is confirmed", {
      tenantId: TENANT_ID,
      userId: "system:test",
      role: "owner",
    }, opts);

    expect(first).toMatchObject({ workId: instructionId, instructionId, actions: [], objective: { route: "OBJECTIVE", state: "continue" } });
    expect(retry).toMatchObject({ workId: instructionId, instructionId, objective: { objectiveLoopId: first.objective!.objectiveLoopId } });
    expect(plannerCalls).toBe(0);
    const aggregate = await workAggregate(TENANT_ID, instructionId);
    expect((aggregate!.work as { status: string; executionModel: string }).status).toBe("executing");
    expect((aggregate!.work as { executionModel: string }).executionModel).toBe("objective");
    expect(aggregate!.plannerAttempts).toHaveLength(0);
    expect(aggregate!.objectiveLoop).toMatchObject({ id: first.objective!.objectiveLoopId, state: "continue" });
  });

  it("aggregates planner, action, workflow, and receipt evidence through durable foreign keys", async () => {
    const received = await receiveWork({ tenantId: TENANT_ID, instruction: "Run linked work", instructionId: randomUUID(), channel: "console" });
    const attempt = await beginWorkPlannerAttempt({ tenantId: TENANT_ID, workId: received.workId, workInputId: received.workInputId, attemptKey: "input" });
    const duplicateAttempt = await beginWorkPlannerAttempt({ tenantId: TENANT_ID, workId: received.workId, workInputId: received.workInputId, attemptKey: "input" });
    expect(duplicateAttempt).toMatchObject({ id: attempt.id, claimed: false, attempt: 1 });
    const [action] = await withTenant(TENANT_ID, (db) => db.insert(domainActions).values({
      tenantId: TENANT_ID,
      workId: received.workId,
      plannerAttemptId: attempt.id,
      instructionId: received.instructionId,
      actionType: "test_work_action",
      payload: {},
      status: "approved",
    }).returning());
    await finishWorkPlannerAttempt({ tenantId: TENANT_ID, attemptId: attempt.id, status: "succeeded", plannerResult: { actionIds: [action!.id] } });
    const command = await withTenant(TENANT_ID, (db) => submitCommand(db, {
      tenantId: TENANT_ID,
      workId: received.workId,
      domainActionId: action!.id,
      commandType: "test_work_command",
      workflowType: "test_workflow",
      payload: {},
      steps: [{ stepType: "test_step", payload: {} }],
    }));
    await openReceipt({
      tenantId: TENANT_ID,
      workId: received.workId,
      workflowRunId: command.workflowRunId,
      workflowStepId: command.stepIds[0],
      domainActionId: action!.id,
      objective: "Prove linked evidence",
      evidence: [{ source: "test", ref: action!.id, timestamp: new Date().toISOString() }],
      policyApplied: null,
      riskTier: "low",
      proposedAction: {},
      approval: { required: false },
    });

    const aggregate = await workAggregate(TENANT_ID, received.workId);
    expect(aggregate!.plannerAttempts).toHaveLength(1);
    expect(aggregate!.actions).toEqual([expect.objectContaining({ id: action!.id, workId: received.workId })]);
    expect(aggregate!.workflowRuns).toEqual([expect.objectContaining({ id: command.workflowRunId, workId: received.workId })]);
    expect(aggregate!.receipts).toEqual([expect.objectContaining({ workId: received.workId, domainActionId: action!.id })]);
  });
});

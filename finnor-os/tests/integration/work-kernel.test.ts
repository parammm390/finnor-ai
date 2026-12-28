import { JobQueue } from "../../apps/worker/src/queue";
import { PRODUCTION_JOB_CONTRACTS } from "../../apps/worker/src/job-contracts";
import { mkdir, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { randomUUID } from "node:crypto";
import pg from "pg";
import { migrate } from "../../packages/db/migrate";
import { installVerticalFixtureSeam } from "../vertical-fixture-seam";
import {
  beginWorkPlannerAttempt,
  claimWorkRecovery,
  ExactWorkIntakeConflict,
  MAX_WORK_AGGREGATE_ROWS,
  WorkRecoveryAuthorizationError,
  closePool,
  getPool,
  withTenantClientTransaction,
  domainActions,
  finishWorkPlannerAttempt,
  latestWorkInput,
  readWorkObjectiveInspection,
  readWorkGraph,
  receiveWork,
  reconcileWorkStatus,
  tenants,
  users,
  works,
  transitionWork,
  transactionClient,
  WorkTransitionConflictError,
  withTenant,
  workAggregate,
  workInputs,
  workObjectiveLoops,
  workObjectiveSteps,
} from "@finnor/db";
import { FinnorOrchestrator } from "@finnor/orchestration";
import { openReceipt, submitCommand } from "@finnor/workflow-runtime";
import { eq, sql } from "drizzle-orm";

const DB_URL = process.env.DATABASE_URL ?? "postgres://finnor:finnor@localhost:5432/finnor";
const TENANT_ID = randomUUID();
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
    await installVerticalFixtureSeam(DB_URL);
    await withTenant(TENANT_ID, (db) => db.insert(tenants).values({ id: TENANT_ID, name: "Work Kernel Test Dealer" }));
    await withTenant(TENANT_ID, (db) => db.insert(users).values([
      { id: RECOVERY_OWNER_ID, tenantId: TENANT_ID, email: `recovery-owner-${RECOVERY_OWNER_ID}@example.test`, role: "owner" },
      { id: RECOVERY_PEER_ID, tenantId: TENANT_ID, email: `recovery-peer-${RECOVERY_PEER_ID}@example.test`, role: "dispatcher" },
    ]));
  });

  afterAll(async () => {
    await closePool();
  });

  it("replays the exact Work intake with uppercase UUIDs", async () => {
    const upperUuid = () => "A" + randomUUID().toUpperCase().slice(1);
    const request = {
      tenantId: TENANT_ID,
      userId: RECOVERY_OWNER_ID,
      workId: upperUuid(),
      instructionId: upperUuid(),
      instruction: "Review the accepted material",
      channel: "text" as const,
      idempotencyKey: `exact-intake:${randomUUID()}`,
      requireExactIntake: true,
    };
    const first = await receiveWork(request);
    const replay = await receiveWork(request).then(receipt => ({ receipt }), (error: Error) => ({ error: error.name }));
    const aggregate = await workAggregate(TENANT_ID, first.workId);
    const source = process.env.FINNOR_TEST_EVIDENCE_DIR;
    if (source) {
      await mkdir(source, { recursive: true });
      await writeFile(resolve(source, "exact-intake-uuid.json"), JSON.stringify({
        input: request,
        steps: ["Submit the exact intake twice with the same uppercase UUIDs", "Read the persisted Work and its input rows"],
        observed: { first, replay, inputCount: Array.isArray(aggregate?.inputs) ? aggregate.inputs.length : null },
      }, null, 2) + "\n");
    }
    expect(first).toMatchObject({
      workId: request.workId.toLowerCase(), workInputId: request.instructionId.toLowerCase(),
      instructionId: request.instructionId.toLowerCase(), created: true, duplicate: false,
    });
    expect(replay).toEqual({ receipt: { ...first, created: false, duplicate: true } });
    expect(aggregate?.inputs).toHaveLength(1);
    await expect(receiveWork({ ...request, workId: request.workId.toLowerCase(),
      instructionId: request.instructionId.toLowerCase(), userId: request.userId.toUpperCase() }))
      .resolves.toEqual({ ...first, created: false, duplicate: true });
    await expect(receiveWork({ ...request, instruction: "Different original material" })).rejects.toBeInstanceOf(ExactWorkIntakeConflict);
    await expect(receiveWork({ ...request, workId: upperUuid() })).rejects.toBeInstanceOf(ExactWorkIntakeConflict);
    await expect(receiveWork({ ...request, userId: RECOVERY_PEER_ID })).rejects.toBeInstanceOf(ExactWorkIntakeConflict);
  });

  it("uses durable intake sequence when Work input timestamps are reversed", async () => {
    const intake = (instruction: string, workId?: string, instructionId?: string, modelSelection?: "sonnet") => receiveWork({
      tenantId: TENANT_ID, userId: RECOVERY_OWNER_ID, instruction, workId, instructionId, channel: "text", modelSelection,
    });
    const first = await intake("Start the review");
    const earlier = await intake("Review the original report", first.workId);
    const later = await intake("Review the revised report", first.workId, "A" + randomUUID().toUpperCase().slice(1), "sonnet");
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
    expect(recovery.input?.modelSelection).toBe("sonnet");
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

  it("keeps a Work retry bound to the input it inspected", async () => {
    const create = (instruction: string, workId?: string) => receiveWork({
      tenantId: TENANT_ID, userId: RECOVERY_OWNER_ID, instruction, workId, channel: "text",
    });
    const original = await create("Read the first operating report");
    await transitionWork(TENANT_ID, original.workId, "failed", "test_work_failure");
    const observed = await latestWorkInput(TENANT_ID, original.workId);
    const newer = await create("Read the new operating report", original.workId);
    const staleRequest = {
      tenantId: TENANT_ID, workId: original.workId, requestedBy: RECOVERY_OWNER_ID,
      attemptKey: `retry:inspected:${original.workInputId}`, expectedWorkInputId: observed?.id ?? null,
    };
    const stale = await claimWorkRecovery(staleRequest)
      .then(value => ({ inputId: value.input?.id }), (error: Error) => ({ error: error.name }));
    const afterStale = await workAggregate(TENANT_ID, original.workId);
    const fresh = await claimWorkRecovery({
      ...staleRequest, attemptKey: `retry:inspected:${newer.workInputId}`, expectedWorkInputId: newer.workInputId,
    });
    const target = process.env.FINNOR_TEST_EVIDENCE_DIR;
    if (target) {
      await mkdir(target, { recursive: true });
      await writeFile(resolve(target, "work-retry-input-fence.json"), JSON.stringify({
        inputs: { original, newer },
        steps: ["Mark the original Work failed", "Read its current input", "Accept another input", "Try both retry claims"],
        observed: { stale, afterStale: afterStale?.work, fresh: fresh.input?.id },
      }, null, 2) + "\n");
    }
    expect(observed?.id).toBe(original.workInputId);
    expect(stale).toEqual({ error: "WorkTransitionConflictError" });
    expect(afterStale?.work).toMatchObject({ status: "recovery", recovery: { status: "input_received", workInputId: newer.workInputId } });
    expect(fresh).toMatchObject({ claimed: true, input: { id: newer.workInputId } });
  });

  it("keeps an Objective retry bound to the Work input and recovery claim", async () => {
    const orchestrator = new FinnorOrchestrator();
    const ctx = { tenantId: TENANT_ID, userId: RECOVERY_OWNER_ID, role: "owner" as const };
    const objective = await orchestrator.startObjective("Reconcile the original operating report and record the outcome", ctx);
    await transitionWork(TENANT_ID, objective.workId, "failed", "test_objective_failure");
    const attemptKey = `retry:objective:${objective.workId}`;
    const claim = await claimWorkRecovery({
      tenantId: TENANT_ID, workId: objective.workId, requestedBy: RECOVERY_OWNER_ID, attemptKey,
    });
    expect(claim).toMatchObject({ claimed: true, input: { id: objective.workInputId } });
    const newer = await receiveWork({
      tenantId: TENANT_ID, workId: objective.workId, userId: RECOVERY_OWNER_ID, channel: "text",
      instruction: "Reconcile the replacement operating report",
    });
    const before = await workAggregate(TENANT_ID, objective.workId);
    const command = {
      tenantId: TENANT_ID, workId: objective.workId, actorId: RECOVERY_OWNER_ID, command: "continue" as const,
      requireCurrentEmployeeOwner: true, recoveryClaim: { workInputId: objective.workInputId, attemptKey },
    };
    const staleInput = await orchestrator.controlObjective(command)
      .then(value => ({ revision: value.revision }), (error: Error) => ({ error: error.name }));
    const staleKeyCommand = { ...command, recoveryClaim: { workInputId: newer.workInputId, attemptKey: attemptKey + ":different" } };
    const staleKey = await orchestrator.controlObjective(staleKeyCommand)
      .then(value => ({ revision: value.revision }), (error: Error) => ({ error: error.name }));
    const after = await workAggregate(TENANT_ID, objective.workId);
    const target = process.env.FINNOR_TEST_EVIDENCE_DIR;
    if (target) {
      await mkdir(target, { recursive: true });
      await writeFile(resolve(target, "work-objective-retry-fence.json"), JSON.stringify({
        inputs: { workId: objective.workId, originalInput: objective.workInputId, newerInput: newer.workInputId },
        steps: ["Start an Objective", "Claim its failed original input", "Accept a continuation", "Try stale input and stale lease controls"],
        observed: { staleInput, staleKey, before: before?.objectiveLoop?.revision, after: after?.objectiveLoop?.revision },
      }, null, 2) + "\n");
    }
    expect(staleInput).toEqual({ error: "WorkTransitionConflictError" });
    expect(staleKey).toEqual({ error: "WorkTransitionConflictError" });
    expect(after?.objectiveLoop).toEqual(before?.objectiveLoop);
    expect(after?.work).toEqual(before?.work);

    await transitionWork(TENANT_ID, objective.workId, "failed", "test_replacement_objective_failure");
    const currentKey = attemptKey + ":current";
    const current = await claimWorkRecovery({
      tenantId: TENANT_ID, workId: objective.workId, requestedBy: RECOVERY_OWNER_ID, attemptKey: currentKey,
      expectedWorkInputId: newer.workInputId,
    });
    expect(current).toMatchObject({ claimed: true, input: { id: newer.workInputId } });
    const resume = { ...command, recoveryClaim: { workInputId: newer.workInputId, attemptKey: currentKey } };
    await expect(orchestrator.controlObjective(resume)).resolves.toMatchObject({ revision: before!.objectiveLoop!.revision + 1 });
    await expect(orchestrator.controlObjective(resume)).rejects.toBeInstanceOf(WorkTransitionConflictError);
  });

  it("preserves an accepted economic instruction and its restriction across a single recovery lease", async () => {
    const { mandateHeadTx } = await import("../../packages/db/mandate-revisions");
    const orchestrator = new FinnorOrchestrator();
    const actorId = RECOVERY_OWNER_ID;
    const objective = await orchestrator.startObjective("Generate $20B in additional net profit next financial year.",
      { tenantId: TENANT_ID, userId: actorId, employeeId: actorId, role: "owner" });
    const { workId,workInputId } = objective;
    const head = () => withTenant(TENANT_ID, async db => (await mandateHeadTx(transactionClient(db), TENANT_ID, workId))!.current);
    const first = await head();
    const instruction = "Freeze acquisitions. Continue permitted pricing work.";
    const redirect = await receiveWork({ tenantId: TENANT_ID,workId,userId: actorId,channel:"text",instruction,
      expectedObjectiveRevision: 1,objectiveRedirect:true,requireCurrentEmployeeOwner:true });
    await orchestrator.controlObjective({ tenantId:TENANT_ID,workId,actorId,command:"redirect",objective:instruction,
      redirectInputId:redirect.workInputId,expectedRevision:1,requireCurrentEmployeeOwner:true });
    await transitionWork(TENANT_ID, workId, "failed", "test_economic_failure");
    const attemptKey = "retry:economic:" + workId;
    const claim = await claimWorkRecovery({ tenantId: TENANT_ID, workId, requestedBy: actorId, attemptKey });
    expect(claim).toMatchObject({ claimed: true, input: { id: redirect.workInputId } });
    const resume = { tenantId: TENANT_ID, workId, actorId, command: "continue" as const, requireCurrentEmployeeOwner: true,
      recoveryClaim: { workInputId: redirect.workInputId, attemptKey } };
    await expect(orchestrator.controlObjective({ ...resume, recoveryClaim: { workInputId,attemptKey } })).rejects.toBeInstanceOf(WorkTransitionConflictError);
    await expect(orchestrator.controlObjective(resume)).resolves.toMatchObject({ revision: 3 });
    const current = await head();
    expect(current.mandate).toEqual(first.mandate);
    expect(current.policy).toMatchObject({ instruction,inputId:redirect.workInputId,epoch:2,frozen:["acquisitions"] });
    expect(current.next).toMatchObject({ kind:"observe",ownerId:actorId,expiresAt:first.mandate.grant.controllerDeadline });
    expect(current.measures).toMatchObject({ gap:"20000000000",netProfit:null });
    await expect(orchestrator.controlObjective(resume)).rejects.toBeInstanceOf(WorkTransitionConflictError);
    expect(await head()).toEqual(current);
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

  it("keeps an older executing action visible until the work it owns settles", async () => {
    const first = await receiveWork({ tenantId: TENANT_ID, instruction: "Start the original action", channel: "text" });
    const next = await receiveWork({ tenantId: TENANT_ID, workId: first.workId, instruction: "Review the replacement action", channel: "text" });
    const originalActionId = randomUUID();
    await withTenant(TENANT_ID, db => db.insert(domainActions).values([
      { id: originalActionId, tenantId: TENANT_ID, workId: first.workId, instructionId: first.instructionId,
        actionType: "original_action", status: "executing" },
      { tenantId: TENANT_ID, workId: first.workId, instructionId: next.instructionId,
        actionType: "replacement_action", status: "rejected" },
    ]));
    expect(await reconcileWorkStatus(TENANT_ID, first.workId)).toBe("executing");
    await withTenant(TENANT_ID, db => db.update(domainActions).set({ status: "completed" }).where(eq(domainActions.id, originalActionId)));
    expect(await reconcileWorkStatus(TENANT_ID, first.workId)).toBe("cancelled");
  });

  it("takes a serializable snapshot after waiting for the material writer and releases the cut on rollback", async () => {
    const other = new pg.Client({ connectionString: DB_URL });
    const key = "hashtextextended('v3-material-cut:' || $1::uuid::text,0)";
    const name = "Writer " + randomUUID();
    await other.connect();
    let pending: Promise<void> | undefined;
    try {
      await other.query("BEGIN");
      await other.query("SELECT set_config('app.tenant_id',$1,true)", [TENANT_ID]);
      await other.query(`SELECT pg_advisory_xact_lock(${key})`, [TENANT_ID]);
      await other.query("UPDATE finnor_os.tenants SET name=$2 WHERE id=$1", [TENANT_ID, name]);
      pending = withTenantClientTransaction(TENANT_ID, {
        isolation: "serializable", materialCutBeforeSnapshot: true,
      }, async client => {
        const result = await client.query(
          "SELECT name,current_setting('transaction_isolation') AS isolation FROM finnor_os.tenants WHERE id=$1",
          [TENANT_ID],
        );
        expect(result.rows).toEqual([{ name, isolation: "serializable" }]);
        const contest = await other.query(`SELECT pg_try_advisory_xact_lock(${key}) AS acquired`, [TENANT_ID]);
        expect(contest.rows[0].acquired).toBe(false);
        throw new Error("intentional writer rollback");
      });
      // Observe a real wait before releasing the first writer. Without the
      // pre-snapshot fence the callback can read the previous committed name.
      const rejected = expect(pending).rejects.toThrow("intentional writer rollback");
      let waiting = false;
      for (let i = 0; i < 200 && !waiting; i++) {
        const result = await other.query(`SELECT EXISTS (
          SELECT FROM pg_locks w JOIN pg_locks h USING (locktype, database, classid, objid, objsubid)
          WHERE h.pid=pg_backend_pid() AND h.locktype='advisory' AND h.granted AND NOT w.granted
        ) AS waiting`);
        waiting = result.rows[0].waiting;
        if (!waiting) await new Promise(resolve => setTimeout(resolve, 10));
      }
      await other.query("COMMIT");
      await rejected;
      expect(waiting).toBe(true);
      const released = await other.query(`SELECT pg_try_advisory_xact_lock(${key}) AS acquired`, [TENANT_ID]);
      expect(released.rows[0].acquired).toBe(true);
    } finally {
      await other.query("ROLLBACK").catch(() => {});
      await pending?.catch(() => {});
      await other.end();
    }
  });

  it("prefers a ready assignment within one polling interval while preserving higher priority and older work", async () => {
    const worker = new JobQueue();
    const order: unknown[] = [];
    const labels = ["recent", "old", "assignment", "urgent"];
    const prefix = "execution-order:" + randomUUID() + ":";
    for (const type of ["run_objective_iteration", "run_workforce_assignment"] as const) {
      worker.register(type, async payload => { order.push(payload.label); }, PRODUCTION_JOB_CONTRACTS[type]);
    }
    for (const label of labels) {
      await worker.enqueue(label === "assignment" ? "run_workforce_assignment" : "run_objective_iteration",
        { tenantId: TENANT_ID, label }, prefix + label, "interactive", label === "urgent" ? 10001 : 10000);
    }
    await getPool().query(`UPDATE jobs SET run_at=now()-CASE payload->>'label'
        WHEN 'old' THEN interval '4 seconds' WHEN 'recent' THEN interval '1 second' ELSE interval '0' END
      WHERE idempotency_key=ANY($1::text[])`, [labels.map(label => prefix + label)]);
    for (const _ of labels) expect(await worker.tick()).toBe(true);
    expect(order).toEqual(["urgent", "old", "assignment", "recent"]);
  });

  it("drains live objective work behind an expired job without a new notification", async () => {
    const queue = new JobQueue();
    const stop = new AbortController();
    const ran: unknown[] = [];
    queue.register("run_objective_iteration", async payload => {
      ran.push(payload.workId);
      stop.abort();
    }, PRODUCTION_JOB_CONTRACTS.run_objective_iteration);
    const entries: string[] = [];
    for (const expired of [true, false]) {
      const { workId } = await receiveWork({ tenantId: TENANT_ID, instruction: "Inspect the latest evidence", channel: "text" });
      entries.push(workId);
      const objectiveLoopId = randomUUID();
      await withTenant(TENANT_ID, db => db.insert(workObjectiveLoops).values({
        id: objectiveLoopId, tenantId: TENANT_ID, workId, objective: "Inspect evidence", initialChannel: "text",
        successCondition: {}, deadlineAt: new Date(Date.now() + (expired ? -60_000 : 60_000)),
      }));
      await queue.enqueue("run_objective_iteration", { tenantId: TENANT_ID, workId, objectiveLoopId },
        "deadline-drain:" + workId, "interactive", expired ? 10002 : 10001);
    }
    const watchdog = setTimeout(() => stop.abort(), 5_000);
    try {
      // Both commits precede LISTEN. No later producer will send a hint.
      await queue.runLoop(60_000, stop.signal, 1);
      expect(ran).toEqual([entries[1]]);
      const rows = await getPool().query(
        "SELECT status, attempts FROM jobs WHERE idempotency_key=ANY($1::text[]) ORDER BY priority DESC",
        [entries.map(id => "deadline-drain:" + id)],
      );
      expect(rows.rows).toEqual([{ status: "failed", attempts: 0 }, { status: "completed", attempts: 1 }]);
    } finally {
      clearTimeout(watchdog);
      stop.abort();
    }
  });

  it("keeps the original Work prefix and economic redaction in a bounded Objective inspection", async () => {
    const { workId } = await receiveWork({ tenantId: TENANT_ID, instruction: "Review the original Work history", channel: "text" });
    const loopId = randomUUID(), activeStepId = randomUUID();
    await withTenant(TENANT_ID, async db => {
      await db.insert(workObjectiveLoops).values({ id: loopId, tenantId: TENANT_ID, workId,
        objective: "Review the Work history", initialChannel: "text", successCondition: {} });
      await db.insert(workObjectiveSteps).values([
        { tenantId: TENANT_ID, workId, objectiveLoopId: loopId, stepNumber: 1, idempotencyKey: "older",
          decisionKind: "query", decision: { request: { intent: "company_revenue" } },
          decisionReason: "Private evidence body", observation: { privateBody: "Private evidence body" } },
        { id: activeStepId, tenantId: TENANT_ID, workId, objectiveLoopId: loopId, stepNumber: 2, idempotencyKey: "current" },
      ]);
      // Tie the timestamps so the exact ID tie-breaker determines the boundary.
      await db.execute(sql`INSERT INTO ${domainActions} (id,tenant_id,work_id,action_type,payload,created_at)
        SELECT ('10000000-0000-4000-8000-' || lpad(n::text,12,'0'))::uuid,
          ${TENANT_ID}::uuid, ${workId}::uuid, 'bounded_evidence', jsonb_build_object('number',n), '2000-01-01T00:00:00Z'
        FROM generate_series(1,${MAX_WORK_AGGREGATE_ROWS + 2}) AS n`);
    });
    const aggregate = (await workAggregate(TENANT_ID, workId))!;
    const inspection = (await readWorkObjectiveInspection(TENANT_ID, workId, activeStepId))!;
    expect(inspection.actionIds).toEqual(aggregate.actions.map(action => action.id));
    expect(inspection.actions.map(action => action.payload)).toEqual(aggregate.actions.slice(-20).map(action => action.payload));
    expect(inspection.priorIterations).toMatchObject([{ stepNumber: 1,
      decisionReason: "Private economic query observation.", observation: { kind: "private_economic_query", queryExecutionId: null } }]);
    expect(await readWorkObjectiveInspection(randomUUID(), workId, activeStepId)).toBeNull();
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
    expect(await readWorkGraph(TENANT_ID, received.workId)).toEqual({
      work: aggregate!.work, planRevisions: aggregate!.planRevisions, actions: aggregate!.actions,
      businessEffects: aggregate!.businessEffects, receipts: aggregate!.receipts,
    });
  });
});

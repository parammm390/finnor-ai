import { createHash, randomUUID } from "node:crypto";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { and, eq } from "drizzle-orm";
import {
  businessEffects,
  closePool,
  commands,
  configureTenantVertical,
  domainActions,
  integrationOperations,
  integrationEvents,
  reconciliationCases,
  tenantIntegrations,
  workflowRuns,
  workflowSteps,
  withTenant,
} from "@finnor/db";
import { settleExternalEffectObservation } from "@finnor/orchestration";
import { openReceipt } from "@finnor/workflow-runtime";
import { observeExternalEffectHandler } from "../../apps/worker/src/handlers/observe-external-effect";
import type { ExternalObservationClassification } from "@finnor/shared-types";
import { migrate } from "../../packages/db/migrate";

const DB_URL = process.env.DATABASE_URL ?? "postgres://finnor:finnor@localhost:5432/finnor";
const available = await (async () => {
  const client = new pg.Client({ connectionString: DB_URL, connectionTimeoutMillis: 2_000 });
  try { await client.connect(); await client.end(); return true; } catch { return false; }
})();

const tenantId = randomUUID();
const integrationId = randomUUID();

async function waitingScenario(label: string) {
  const actionId = randomUUID();
  const effectId = randomUUID();
  const commandId = randomUUID();
  const runId = randomUUID();
  const stepId = randomUUID();
  const operationId = randomUUID();
  const semanticHash = createHash("sha256").update(`semantic:${label}`).digest("hex");
  await withTenant(tenantId, async (db) => {
    await db.insert(domainActions).values({ id: actionId, tenantId, actionType: "external_test", payload: {}, status: "executing" });
    await db.insert(businessEffects).values({
      id: effectId, tenantId, domainActionId: actionId, semanticHash, scopeHash: createHash("sha256").update(`scope:${label}`).digest("hex"),
      operationClass: "external_side_effect", status: "partially_verified",
      effect: {
        id: effectId,
        source: { domainActionId: actionId, actionType: "external_test", workId: null, objectiveStepId: null },
        operation: { external: true }, targets: [], bindings: [],
        delta: { values: { amountUsd: 125 } }, expected: { state: { amountUsd: 125 } },
      },
    });
    await db.update(domainActions).set({ businessEffectId: effectId }).where(and(eq(domainActions.tenantId, tenantId), eq(domainActions.id, actionId)));
    await db.insert(commands).values({ id: commandId, tenantId, commandType: "external_test", status: "running", businessEffectId: effectId });
    await db.insert(workflowRuns).values({ id: runId, tenantId, commandId, workflowType: "single_action", status: "running" });
    await db.insert(workflowSteps).values({
      id: stepId, tenantId, workflowRunId: runId, stepType: "execute_authorized_effect", sequence: 1,
      status: "waiting_observation", executionState: "awaiting_observation", idempotencyKey: `observe:${label}`, domainActionId: actionId, businessEffectId: effectId,
    });
    await db.insert(integrationOperations).values({
      id: operationId, tenantId, workflowStepId: stepId, operationKey: `provider:${label}`, capability: "accounting",
      provider: "quickbooks", integrationId, businessEffectId: effectId, requestHash: semanticHash, status: "succeeded",
      response: { externalInvoiceId: `qbo-${label}` }, providerAcknowledgedAt: new Date(), verificationStatus: "awaiting_observation",
    });
  });
  await openReceipt({
    tenantId,
    workflowRunId: runId,
    workflowStepId: stepId,
    domainActionId: actionId,
    businessEffectId: effectId,
    intendedEffectHash: semanticHash,
    authorizedEffectHash: semanticHash,
    objective: `Observe external effect ${label}`,
    evidence: [{ source: "workflow_step", ref: stepId, timestamp: new Date().toISOString() }],
    policyApplied: null,
    riskTier: "medium",
    proposedAction: { actionType: "external_test", businessEffectId: effectId },
    approval: { required: false },
    expectedResult: { amountUsd: 125 },
  });
  return { actionId, effectId, commandId, runId, stepId, operationId, semanticHash };
}

async function settle(scenario: Awaited<ReturnType<typeof waitingScenario>>, classification: ExternalObservationClassification, observed?: Record<string, unknown>) {
  return settleExternalEffectObservation({
    tenantId,
    businessEffectId: scenario.effectId,
    integrationId,
    provider: "quickbooks",
    externalObjectType: "invoice",
    externalId: `qbo-${scenario.actionId}`,
    observedAt: new Date().toISOString(),
    classification,
    expected: { amountUsd: 125 },
    ...(observed ? { observed } : {}),
    evidence: { mechanism: "read_after_write" },
  }, { integrationOperationId: scenario.operationId, domainActionId: scenario.actionId });
}

describe.skipIf(!available)("external EffectSet observation settlement", () => {
  beforeAll(async () => {
    process.env.DATABASE_URL = DB_URL;
    await migrate(DB_URL);
    const admin = new pg.Client({ connectionString: DB_URL });
    await admin.connect();
    await admin.query("SET app.test_vertical_mode = 'explicit'");
    await admin.query("INSERT INTO finnor_os.tenants(id,name) VALUES ($1,'Effect Observation Tenant')", [tenantId]);
    await admin.end();
    await configureTenantVertical({
      tenantId,
      verticalKey: "private_equity",
      expectedVersion: 0,
      createdBy: "certification:external-effect-observation",
      sourceSystem: "test:external-effect-observation",
    });
    await withTenant(tenantId, (db) => db.insert(tenantIntegrations).values({
      id: integrationId, tenantId, capability: "accounting", binding: "quickbooks", mode: "sandbox",
    }));
  });

  afterAll(async () => { await closePool(); });

  it.each(["workflow_steps", "integration_events"] as const)("recovers a process lost after the immutable receipt before %s", async table => {
    const scenario = await waitingScenario("cut_" + table);
    const stepCut = table === "workflow_steps";
    const change = stepCut ? "UPDATE" : "INSERT";
    const predicate = stepCut ? `OLD.id='${scenario.stepId}'::uuid` : `NEW.domain_action_id='${scenario.actionId}'::uuid`;
    const admin = new pg.Client({ connectionString: DB_URL });
    const name = "test_cut_" + scenario.stepId.replaceAll("-", "");
    await admin.connect();
    try {
      await admin.query(`CREATE FUNCTION finnor_os.${name}() RETURNS trigger LANGUAGE plpgsql AS
        $$ BEGIN RAISE EXCEPTION 'injected workflow disconnect'; END $$;
        CREATE TRIGGER ${name} BEFORE ${change} ON finnor_os.${table} FOR EACH ROW
        WHEN (${predicate}) EXECUTE FUNCTION finnor_os.${name}()`);
      await expect(settle(scenario, "present", { amountUsd: 125 })).rejects.toThrow();
    } finally {
      await admin.query(`DROP TRIGGER IF EXISTS ${name} ON finnor_os.${table};
        DROP FUNCTION IF EXISTS finnor_os.${name}()`);
      await admin.end();
    }
    const read = () => withTenant(tenantId, async db => {
      const [effect] = await db.select().from(businessEffects).where(eq(businessEffects.id, scenario.effectId));
      const [step] = await db.select().from(workflowSteps).where(eq(workflowSteps.id, scenario.stepId));
      const [run] = await db.select().from(workflowRuns).where(eq(workflowRuns.id, scenario.runId));
      const [command] = await db.select().from(commands).where(eq(commands.id, scenario.commandId));
      const events = await db.select().from(integrationEvents).where(and(eq(integrationEvents.tenantId, tenantId),
        eq(integrationEvents.domainActionId, scenario.actionId), eq(integrationEvents.eventType, "effect.present")));
      return { effect, step: step?.status, run: run?.status, command: command?.status, events: events.length };
    });
    const committed = await read();
    expect(committed).toMatchObject({ effect: { status: "verified" }, step: stepCut ? "waiting_observation" : "completed", events: 0 });
    for (let delivery = 0; delivery < 2; delivery++) {
      await observeExternalEffectHandler({ tenantId, integrationOperationId: scenario.operationId });
      expect(await read()).toEqual({ effect: committed.effect, step: "completed", run: "completed", command: "completed", events: 1 });
    }
  });

  it("keeps provider acknowledgement waiting, then verifies and advances only after matching read-back", async () => {
    const scenario = await waitingScenario("present");
    const [before] = await withTenant(tenantId, (db) => db.select().from(workflowSteps).where(eq(workflowSteps.id, scenario.stepId)));
    expect(before).toMatchObject({ status: "waiting_observation", executionState: "awaiting_observation" });
    await settle(scenario, "present", { amountUsd: 125 });
    const [effect, action, step, run, command, operation] = await withTenant(tenantId, async (db) => {
      // withTenant owns one pg client; serialize its reads rather than relying on
      // pg's deprecated concurrent-query queueing behavior.
      const [effect] = await db.select().from(businessEffects).where(eq(businessEffects.id, scenario.effectId));
      const [action] = await db.select().from(domainActions).where(eq(domainActions.id, scenario.actionId));
      const [step] = await db.select().from(workflowSteps).where(eq(workflowSteps.id, scenario.stepId));
      const [run] = await db.select().from(workflowRuns).where(eq(workflowRuns.id, scenario.runId));
      const [command] = await db.select().from(commands).where(eq(commands.id, scenario.commandId));
      const [operation] = await db.select().from(integrationOperations).where(eq(integrationOperations.id, scenario.operationId));
      return [effect, action, step, run, command, operation] as const;
    });
    expect(effect).toMatchObject({ status: "verified", verification: expect.objectContaining({ state: "verified" }) });
    expect(action?.status).toBe("completed");
    expect(step).toMatchObject({ status: "completed", executionState: "verified" });
    expect(run?.status).toBe("completed");
    expect(command?.status).toBe("completed");
    expect(operation).toMatchObject({ verificationStatus: "verified", observation: expect.objectContaining({ classification: "present" }) });
    const events = await withTenant(tenantId, (db) => db.select().from(integrationEvents).where(and(
      eq(integrationEvents.tenantId, tenantId),
      eq(integrationEvents.domainActionId, scenario.actionId),
      eq(integrationEvents.eventType, "effect.present"),
    )));
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ status: "unmatched", trustClass: "trusted_runtime" });

    // A delayed out-of-order provider event cannot regress already verified truth.
    await settle(scenario, "divergent", { amountUsd: 99 });
    const [monotonic] = await withTenant(tenantId, (db) => db.select().from(businessEffects).where(eq(businessEffects.id, scenario.effectId)));
    expect(monotonic?.status).toBe("verified");
  });

  it("marks a provider-success/business-state mismatch divergent and routes recovery", async () => {
    const scenario = await waitingScenario("divergent");
    await settle(scenario, "divergent", { amountUsd: 99 });
    const [effect, action, step, operation, cases] = await withTenant(tenantId, async (db) => {
      const [effect] = await db.select().from(businessEffects).where(eq(businessEffects.id, scenario.effectId));
      const [action] = await db.select().from(domainActions).where(eq(domainActions.id, scenario.actionId));
      const [step] = await db.select().from(workflowSteps).where(eq(workflowSteps.id, scenario.stepId));
      const [operation] = await db.select().from(integrationOperations).where(eq(integrationOperations.id, scenario.operationId));
      const cases = await db.select().from(reconciliationCases).where(eq(reconciliationCases.businessEffectId, scenario.effectId));
      return [effect, action, step, operation, cases] as const;
    });
    expect(effect?.status).toBe("divergent");
    expect(action?.status).toBe("needs_human_review");
    expect(step).toMatchObject({ status: "failed", executionState: "reconciling" });
    expect(operation?.verificationStatus).toBe("divergent");
    expect(cases).toEqual([expect.objectContaining({ caseType: "external_drift", status: "open" })]);
  });

  it("keeps an inconclusive outcome unretryable and reconciliation-required", async () => {
    const scenario = await waitingScenario("unknown");
    await settle(scenario, "unknown");
    const [effect, action, step, operation, cases] = await withTenant(tenantId, async (db) => {
      const [effect] = await db.select().from(businessEffects).where(eq(businessEffects.id, scenario.effectId));
      const [action] = await db.select().from(domainActions).where(eq(domainActions.id, scenario.actionId));
      const [step] = await db.select().from(workflowSteps).where(eq(workflowSteps.id, scenario.stepId));
      const [operation] = await db.select().from(integrationOperations).where(eq(integrationOperations.id, scenario.operationId));
      const cases = await db.select().from(reconciliationCases).where(eq(reconciliationCases.businessEffectId, scenario.effectId));
      return [effect, action, step, operation, cases] as const;
    });
    expect(effect?.status).toBe("reconciliation_required");
    expect(action?.status).toBe("needs_human_review");
    expect(step).toMatchObject({ status: "failed", executionState: "reconciling" });
    expect(operation?.verificationStatus).toBe("unknown");
    expect(cases).toEqual([expect.objectContaining({ caseType: "unknown_delivery", status: "open" })]);
  });
  it("completes a reconciling step and its run once a later read-back verifies the effect", async () => {
    const scenario = await waitingScenario("late-present");
    const blocked = await waitingScenario("late-present-sibling-failed");
    const siblingId = randomUUID();
    await withTenant(tenantId, (db) => db.insert(workflowSteps).values({
      id: siblingId, tenantId, workflowRunId: blocked.runId, stepType: "execute_authorized_effect", sequence: 2,
      status: "failed", executionState: "failed_before_effect", idempotencyKey: `observe:late-present-sibling:${siblingId}`,
    }));
    const read = (s: typeof scenario) => withTenant(tenantId, async (db) => {
      const [effect] = await db.select().from(businessEffects).where(eq(businessEffects.id, s.effectId));
      const [action] = await db.select().from(domainActions).where(eq(domainActions.id, s.actionId));
      const [step] = await db.select().from(workflowSteps).where(eq(workflowSteps.id, s.stepId));
      const [run] = await db.select().from(workflowRuns).where(eq(workflowRuns.id, s.runId));
      const [command] = await db.select().from(commands).where(eq(commands.id, s.commandId));
      const cases = await db.select().from(reconciliationCases).where(eq(reconciliationCases.businessEffectId, s.effectId));
      return {
        effect: effect?.status, action: action?.status, step: { status: step?.status, executionState: step?.executionState, terminalReason: step?.terminalReason },
        run: run?.status, command: command?.status, cases: cases.map((c) => ({ status: c.status, resolutionOutcome: c.resolutionOutcome })),
      };
    });
    for (const s of [scenario, blocked]) {
      await settle(s, "unknown");
      expect(await read(s)).toMatchObject({ effect: "reconciliation_required", step: { status: "failed", executionState: "reconciling" }, run: "failed",
        cases: [{ status: "open", resolutionOutcome: null }] });
      await settle(s, "present", { amountUsd: 125 });
    }
    const settled = await read(scenario);
    expect(settled).toEqual({
      effect: "verified", action: "completed", step: { status: "completed", executionState: "verified", terminalReason: null },
      run: "completed", command: "completed", cases: [{ status: "resolved", resolutionOutcome: "happened_as_intended" }],
    });
    await settle(scenario, "present", { amountUsd: 125 });
    expect(await read(scenario)).toEqual(settled);

    // A worker that dies after the step completes but before the run advances leaves the
    // run reopened; the retried observation job settles it without another read-back.
    await withTenant(tenantId, async (db) => {
      await db.update(workflowRuns).set({ status: "running" }).where(eq(workflowRuns.id, scenario.runId));
      await db.update(commands).set({ status: "failed" }).where(eq(commands.id, scenario.commandId));
    });
    await observeExternalEffectHandler({ tenantId, integrationOperationId: scenario.operationId });
    expect(await read(scenario)).toEqual(settled);

    // Another failed step in the same run keeps that run failed; only the verified step completes.
    expect(await read(blocked)).toMatchObject({ effect: "verified", step: { status: "completed", executionState: "verified" }, run: "failed",
      cases: [{ status: "resolved", resolutionOutcome: "happened_as_intended" }] });
  });
});

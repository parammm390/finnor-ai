import { randomUUID } from "node:crypto";
import { execFileSync } from "node:child_process";
import { resolve, join } from "node:path";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { createNativeOwnerDatabase } from "../../scripts/s7/native-owner-database.mjs";
import { setTimeout as delay } from "node:timers/promises";
import type pg from "pg";
import { epistemicHash } from "../../packages/epistemic-runtime/src/source-precedence";
import { dispatchReviewedStep } from "../../packages/orchestration/src/mandate-dispatch";
import { expect, it, vi } from "vitest";
import { closePool, receiveWork } from "@finnor/db";
import { createUpstreamFixtureSupport } from "../../scripts/s5/owner-fixture.mts";
import { proveGovernedDispatch } from "../../scripts/s6/governed-dispatch-proof.mts";
import { ownedHttp } from "../../scripts/v5/owned-http.mts";
import {
  prepareEnterpriseDurableObligation, readEnterpriseDurableObligationExecutionHandoff, scheduleEnterpriseDurableObligationRequest,
} from "../../packages/private-equity/src/enterprise-obligations";

const python = process.env.FINNOR_S6_TEST_PYTHON ?? process.env.FINNOR_S3_PYTHON ?? "python3";
const day = 86_400_000;
const mapping = { recordPrefix: "R-17", field: "readiness", operation: "SERVICE_TRANSITION_V1", unit: "service_transition", dose: 0.15 };

// Each cut owns its queue. Unknown attempts deliberately leave live retries.
// Never run a queue worker against the database shared by a test shard.
type Scenario = "crash" | "overwritten" | "cancel" | "delivery" | "before" | "after" | "killed" | "stale" | "amended";
async function run(mode: Scenario) {
  const root = await mkdtemp(join(tmpdir(), "s6-owner-test-"));
  const env = ["NODE_ENV", "AUTH_DEV_BYPASS", "SECRETS_PROVIDER", "FINNOR_TEST_MANAGED_EXTENSIONS",
    "LOG_LEVEL", "FINNOR_CAPABILITY_WORKER_DATABASE_URL", "DATABASE_URL", "FINNOR_CAPABILITY_NATIVE_WORKER_ROLE",
    "FINNOR_S3_MODEL_STORE", "FINNOR_S4_POLICY_STORE", "FINNOR_S3_PYTHON", "FINNOR_S5_PYTHON",
    "FINNOR_AUTH_PROVIDER", "SUPABASE_URL", "SUPABASE_SERVICE_ROLE_KEY", "RATE_LIMIT_PER_MINUTE",
    "RATE_LIMIT_IP_PER_MINUTE", "OPENBLAS_NUM_THREADS", "OMP_NUM_THREADS"];
  for (const key of env) vi.stubEnv(key, process.env[key]);
  try {
    await closePool();
    delete process.env.FINNOR_CAPABILITY_NATIVE_WORKER_ROLE;
    const database = await createNativeOwnerDatabase();
    try {
      Object.assign(process.env, {
        AUTH_DEV_BYPASS: "0", FINNOR_AUTH_PROVIDER: "supabase",
        FINNOR_S3_MODEL_STORE: join(root, "models"), FINNOR_S4_POLICY_STORE: join(root, "policies"),
        FINNOR_S3_PYTHON: python, FINNOR_S5_PYTHON: process.env.FINNOR_S5_PYTHON ?? python,
        OPENBLAS_NUM_THREADS: "1", OMP_NUM_THREADS: "1",
      });
      expect(process.env.DATABASE_URL).toBe(database.appUrl);
      await exercise(mode, database);
    } finally {
      await database.stop();
    }
  } finally {
    vi.unstubAllEnvs();
    await rm(root, { recursive: true, force: true });
  }
}

async function exercise(mode: Scenario, database: Awaited<ReturnType<typeof createNativeOwnerDatabase>>) {
  const { admin, workerUrl: worker } = database;
  const gateway = mode === "before" || mode === "after" ? mode : undefined;
  const destination = gateway ? { ...mapping, recordPrefix: "standby", field: "preparedCapacity" } : mapping;
  for (const address of [new URL(database.appUrl), new URL(worker)]) {
    expect(address.protocol).toBe("postgres:");
    expect(address.search).toBe("");
    expect(address.hostname).toBe("127.0.0.1");
    expect(address.port).toBe(String(database.port));
    expect(address.pathname).toBe("/finnor");
  }
  expect(process.env.NODE_ENV).toBe("test");
  expect(new URL(database.appUrl).username).toBe("finnor_app");
  expect(new URL(worker).username).toBe("finnor_worker");
  const http = await ownedHttp(resolve(".."), admin);
  try {
    await admin.query("SET app.test_vertical_mode='explicit'");
    expect((await admin.query("SELECT 1 FROM finnor_os.jobs WHERE status IN ('queued','running') LIMIT 1")).rows).toEqual([]);
    expect((await admin.query(`SELECT rolname FROM pg_roles WHERE rolname IN ('finnor_app','finnor_worker')
      AND NOT rolsuper AND NOT rolbypassrls`)).rows).toHaveLength(2);
    const inputs = JSON.parse(execFileSync(python, ["scripts/s3/reference.py"], {
      input: JSON.stringify({ operation: "equivalent" }), encoding: "utf8",
    }));
    const api = (f: { principal: string }, operation: string, body: unknown) => {
      const family = operation === "fit" ? "interventions" : ["synthesize", "handoff"].includes(operation)
        ? "policies" : ["clear", "resource"].includes(operation) ? "allocations" : "obligations";
      return http.call(f.principal, family + "/" + operation, body);
    };
    const support = createUpstreamFixtureSupport({
      admin: () => admin, generatedRows: inputs.rows, begin: new Date(Math.floor(Date.now() / day) * day - 128 * day).toISOString(),
      day, fixtures: {}, api, artifact: async () => undefined,
    });
    const f = await support.fixture("m17-" + randomUUID().slice(0, 8), 2, [
      { id: "cash", unit: "USD", capacity: 100, totalLimit: 100 },
      { id: "execution", unit: "request", capacity: 200, totalLimit: 200, resourceClass: "COMPUTE" },
      { id: "human", unit: "seconds", capacity: 4, totalLimit: 4, resourceClass: "HUMAN_ATTENTION" },
    ], { operation: mapping.operation, exposureUnit: mapping.unit, context: "controlled-readiness", additionalExposure: mode === "crash" });
    const policy = await support.policy(f, "readiness", { cash: 25, execution: 130, human: 4 });
    await support.resource(f, "cash", "USD", "STOCK", ["100", "100", "100"]);
    await support.resource(f, "execution", "request", "CUMULATIVE_EXPENDITURE", ["200", "200", "200"]);
    await support.resource(f, "human", "seconds", "CUMULATIVE_EXPENDITURE", ["4", "4", "4"]);
    const allocation = await api(f, "clear", support.clearing(f, { readiness: ["100"] }));
    expect(allocation).toMatchObject({ status: 200, body: { status: "FEASIBLE" } });
    const allocationRef = allocation.body.certificate.ref;
    const selected = await api(f, "handoff", {
      policyRef: policy.ref, allocationRef, decision: support.decision(f, allocationRef),
    });
    expect(selected.status).toBe(200);
    const { workId } = await receiveWork({ tenantId: f.tenant, userId: f.principal, channel: "text", instruction: "Review R-17 readiness" });
    const obligation = await prepareEnterpriseDurableObligation(f.ctx, {
      preparationRef: selected.body.preparationRef, allocationRef, consumptionRef: selected.body.consumptionRef,
    }, { workId });
    let approvalRef = "";
    const read = () => dispatchReviewedStep(f.ctx, workId, obligation.effectRef, approvalRef, new AbortController().signal);
    const signed = () => readEnterpriseDurableObligationExecutionHandoff(f.ctx, { obligationRef: obligation.ref });
    const retained = {
      status: "UNRESOLVED", nextRole: "S6", deadlineAt: obligation.deadline.businessPeriodEndAt,
      effectRef: obligation.effectRef, reservationRef: obligation.reservationRef, consumptionRef: obligation.consumptionRef,
      responsibilityRetained: true, settlementEstablished: false, automaticMutationRetry: false,
      executionAuthorityGranted: false, resourceReleaseGranted: false, attributionGranted: false,
      providerActor: null, requestResultVersion: null,
    };
    const exposure = async () => (await admin.query(`SELECT st.status, r.status AS reservation
      FROM finnor_os.s5_consumption_states st JOIN finnor_os.s5_consumptions co USING (tenant_id,consumption_id)
      JOIN finnor_os.s5_reservations r USING (tenant_id,reservation_id)
      WHERE st.tenant_id=$1 AND st.consumption_id=$2 AND r.reservation_id=$3`,
    [f.tenant, obligation.consumptionRef.id, obligation.reservationRef.id])).rows;
    const pending = [{ status: "UNKNOWN_OUTCOME", reservation: "UNKNOWN_OUTCOME" }];
    const schedule = async (actor: typeof f, operation: string, body: any) => {
      const result = await api(actor, operation, body);
      if (operation === "schedule-request" && result.status === 200 && !approvalRef) {
        approvalRef = epistemicHash(body.authorization);
        if (mode === "delivery") {
          // Rehash the proposal so these reach the immutable command boundary.
          for (const change of ["account", "beforeVersion", "reservation", "terms"]) {
            const changed = structuredClone(body);
            const { ir, ref } = changed.request;
            const target = ir.members[0].request;
            if (change === "account") target.applicationAccountId = randomUUID();
            if (change === "beforeVersion") target.expectedVersion = '"stale"';
            if (change === "reservation") ir.reservationRef.id = "another-reservation";
            if (change === "terms") target.changes.readiness += 0.1;
            ref.contentDigest = epistemicHash(ir);
            ref.id = "request-ir:" + ref.contentDigest;
            await expect(scheduleEnterpriseDurableObligationRequest(f.ctx, changed)).rejects.toThrow("Command idempotency conflict");
          }
        }
      }
      return result;
    };
    let interrupted: Promise<PromiseSettledResult<void>[]> | undefined;
    let recovering = false;
    let amendedInputAssessment: string | undefined;
    const ownerCall = async (operation: string, body: any) => {
      const response = await api(f, operation, body);
      if ((mode === "stale" || mode === "amended") && operation === "check-dispatch" && !amendedInputAssessment) {
        expect(response.body.workFence?.lineageDigest).toBe(epistemicHash(obligation.workLineage));
        expect(response.body.status).toBe("CURRENT");
        await receiveWork({ tenantId: f.tenant, userId: f.principal, channel: "text", workId,
          instruction: "The customer changed the window. Withdraw the reviewed action." });
        expect(await read()).toMatchObject({ ...retained, currentInput: false });
        // Challenge the unmodified owner again, before cancellation, if any.
        const changed = await api(f, operation, { ...body, nonce: randomUUID() });
        expect(changed.status).toBe(200);
        expect(changed.body.status).toBe("STALE_INPUT");
        expect(changed.body.reasons).toContain("WORK_INPUT_PLAN_OR_ASSIGNMENT_NOT_CURRENT");
        expect(changed.body.workFence).toBeUndefined();
        amendedInputAssessment = changed.body.status;
      }
      if (recovering && mode === "delivery" && operation === "check-budget" && body.phase === "RECOVERY" && body.ordinal === 1 && response.status === 200) {
        // Hold only this step. Cancel just its own worker's evidence UPDATE,
        // after a real signed observation, before the local transaction commits.
        await admin.query("BEGIN");
        await admin.query("SELECT id FROM finnor_os.workflow_steps WHERE tenant_id=$1 AND business_effect_id=$2 FOR UPDATE",
          [f.tenant, obligation.effectRef.id]);
        interrupted = Promise.allSettled([interruptObservation(admin, async () => {
          const { handoff } = await signed();
          expect(handoff.observations).toHaveLength(1);
          expect(handoff.observations[0].event.detail.status).toBe("UNRESOLVED");
          expect(await read()).toMatchObject({ ...retained, reason: "EXACT_RECORD_UNPROVED" });
        })]);
      }
      return response;
    };

    const onTransportConfigured = async () => {
      if (!approvalRef || mode === "crash") return; // Initial boot precedes the scheduled command.
      recovering = true;
      if (mode === "killed" || mode === "overwritten") {
        expect((await signed()).handoff.attempts).toHaveLength(1);
        expect(await read()).toMatchObject({ ...retained, reason: "EXACT_RECORD_UNPROVED" });
        return;
      }
      expect(await exposure()).toEqual(pending);
      const path = process.env.FINNOR_S6_OWNER_TRANSPORT_CONFIG;
      delete process.env.FINNOR_S6_OWNER_TRANSPORT_CONFIG;
      try {
        for (const result of await Promise.all([read(), read()]))
          expect(result).toMatchObject({ ...retained, reason: "SIGNED_HISTORY_UNAVAILABLE" });
      } finally {
        process.env.FINNOR_S6_OWNER_TRANSPORT_CONFIG = path;
      }
      const attempt = await read();
      expect(attempt).toMatchObject({ ...retained, reason: "EXACT_RECORD_UNPROVED", attemptRef: expect.any(String) });
      expect(await exposure()).toEqual(pending);
      console.info("R17_RESTART", JSON.stringify({ exposure: await exposure(), status: attempt.status, reason: attempt.reason }));
    };

    // Exercise real signed calls on the original scheduled request. A disabled
    // owner must be denied even when the provider has a perfect receipt.
    const challengeReadback = async (observe: (fault: "UNAVAILABLE" | "NO_RECEIPT" | "BAD_SIGNATURE" | "NONE") => Promise<any>) => {
      expect(await exposure()).toEqual(pending);
      if (mode === "killed" || mode === "overwritten") {
        expect(await read()).toMatchObject({ ...retained, nativeReservation: "UNKNOWN_OUTCOME", nativeConsumption: "UNKNOWN_OUTCOME" });
        return;
      }
      const checkpoint = (await signed()).handoff.checkpoint;
      const changeStatus = async (from: string, to: string) => {
        const changed = await admin.query("UPDATE finnor_os.users SET status=$3 WHERE tenant_id=$1 AND id=$2 AND status=$4",
          [f.tenant, f.principal, to, from]);
        expect(changed.rowCount).toBe(1);
      };
      await changeStatus("active", "suspended");
      try {
        expect((await read()).status).toBe("REFUSED");
        const denied = await observe("NONE");
        expect([401, 403, 404]).toContain(denied.status);
      } finally {
        await changeStatus("suspended", "active");
      }
      expect((await signed()).handoff.checkpoint).toEqual(checkpoint);
      for (const fault of ["UNAVAILABLE", "UNAVAILABLE", "NO_RECEIPT", "BAD_SIGNATURE"] as const) {
        const response = await observe(fault);
        expect(response).toMatchObject({ status: 200, body: { status: "UNRESOLVED", automaticMutationRetry: false } });
        const review = await read();
        expect(review).toMatchObject(retained);
        if (fault === "NO_RECEIPT") expect(review).toMatchObject({
          reason: "ORIGINAL_REQUEST_ACTOR_AND_RESULT_VERSION_UNPROVED", observedVersion: '"v2"',
        });
        expect(await exposure()).toEqual(pending);
      }
      console.info("R17_HELD", "owner suspended and restored, two unavailable reads, missing receipt and invalid signature");
    };

    const proof = await proveGovernedDispatch(f, obligation, schedule, admin, async (name: string, result: any) => {
      if (name === "workflow-partial-before-continuation.json") {
        expect(result.partialRead.body.status).toBe("UNRESOLVED");
        expect(result.requests.filter((r: any) => r.method === "PATCH")).toHaveLength(1);
        expect((await signed()).handoff.settlements).toHaveLength(0);
        expect(await exposure()).toEqual(pending);
      }
      if (name === "workflow-crash.json") {
        expect(result.writes).toHaveLength(2);
        expect(new Set(result.writes.map((w: any) => w.recordKey)).size).toBe(2);
        expect(new Set(result.writes.map((w: any) => w.operationId)).size).toBe(2);
        const { handoff } = await signed();
        expect(handoff.settlements).toHaveLength(1);
        expect(handoff.settlements[0].event.detail.memberCount).toBe(2);
        expect(await exposure()).toMatchObject([{ status: "RECONCILED" }]);
        expect((await exposure())[0].reservation).not.toBe("RELEASED");
        // No one-member service read may certify this two-member request.
        expect(await read()).toMatchObject({ status: "REFUSED" });
      }
      if (name === "workflow-overwritten.json") {
        const original = result.writes[0];
        expect(original.actorId).toBe(result.actorId);
        expect(result.current.version).not.toBe(original.resultVersion);
        expect(result.current.lastOperationId).toBe(original.operationId);
        expect(await read()).toMatchObject({ ...retained, servicePrerequisite: null,
          reason: "ORIGINAL_WRITE_SUPERSEDED", observedVersion: result.current.version,
          historicalApplication: { actorId: result.actorId, resultVersion: original.resultVersion,
            appliedAt: original.appliedAt, proofDigest: expect.stringMatching(/^[a-f0-9]{64}$/) } });
        expect(await exposure()).toEqual(pending);
      }
      if (gateway && name === "gateway-" + gateway + ".json") {
        expect(await exposure()).toEqual(pending);
        const actual = result.writes.filter((w: any) => w.actorId === result.actorId);
        expect(actual).toHaveLength(gateway === "before" ? 0 : 1);
        expect(result.current.fields).toEqual({ [destination.field]: destination.dose });
        expect(result.current.version).toBe(gateway === "before" ? '"v2"' : '"v3"');
        expect(result.requests.map((r: any) => [r.method, r.status])).toEqual([
          ["PATCH", 504], ["GET", 504], ["PATCH", 200], ["GET", 200], ["GET", 200],
        ]);
        const { handoff } = await signed();
        expect(handoff.settlements).toEqual([]);
        expect(handoff.attempts).toHaveLength(1);
        expect(handoff.observations.map((r: any) => r.event.detail.status)).toEqual(["UNRESOLVED", "UNRESOLVED", "UNRESOLVED"]);
        // The second operator copied our public marker. The witnessed version
        // belongs to that operator in both runs. Only the lost-acknowledgement
        // case has a signed, independently checkable earlier application.
        const review = await api(f, "read-execution-handoff", { obligationRef: obligation.ref });
        expect(review.status).toBe(200);
        const evidence = review.body.handoff.observations.at(-1).event.detail;
        expect(evidence.observed).toEqual(result.current);
        // Direct attempts have no scheduled command or authority to use
        // the worker-only recovery path, even when their history is signed.
        expect(await read()).toMatchObject({ status: "REFUSED", executionAuthorityGranted: false });
        if (gateway === "after") {
          expect(evidence.originalWrite?.receipt).toEqual(actual[0]);
          expect(evidence.proofDigest).toBe(epistemicHash(evidence.originalWrite));
          expect(evidence.originalWrite.receipt.resultVersion).not.toBe(evidence.observed.version);
        } else {
          expect(evidence.originalWrite).toBeUndefined();
        }
        expect(result.rollback).toBe("OBSERVATION_ONLY_NO_PRIOR_ATTEMPT");
        expect(result.unfenced).toBe("CURRENT_WORK_FENCE_UNPROVED");
        console.info("GATEWAY", JSON.stringify({ gateway, unfenced: result.unfenced, reason: result.reason, rollback: result.rollback,
          own: actual.length, other: result.writes.length - actual.length,
          requests: result.requests.map((r: any) => [r.method, r.status, r.writesBefore, r.writesAfter]),
          current: result.current.version, exposure: await exposure() }));
      }
      if (name === "workflow-stale.json" || name === "workflow-amended.json") {
        expect(amendedInputAssessment).toBeDefined();
        expect(result.requests).toEqual([]);
        const current = await read();
        expect(current).toMatchObject({ ...retained, currentInput: false, servicePrerequisite: null });
        expect(await exposure()).toEqual(pending);
        const history = (await signed()).handoff.history;
        expect(history.some((row: any) => row.event.detail.kind === "CURRENT_AUTHORITY")).toBe(false);
        expect(history.some((row: any) => row.event.type === "VERIFICATION")).toBe(false);
        const reason = history.find((row: any) => row.event.type === "ACKNOWLEDGMENT").event.detail.reason;
        if (mode === "amended") expect(reason).toBe("CURRENT_OWNER_ASSESSMENT_INVALID");
        console.info("R17_LAST_CUT", JSON.stringify({ mode, amendedInputAssessment, requests: result.requests, reason,
          lastOwnerStatus: result.authorityCalls.filter((r: any) => r.operation === "check-dispatch").at(-1).assessment.status,
          exposure: await exposure(), status: current.status }));
      }
      if (name === "workflow-cancel.json") {
        expect(result.requests).toEqual([]);
        expect(await read()).toMatchObject({ status: "REFUSED", reason: "CANCELLED_BEFORE_EFFECT" });
        console.info("R17_REVOKED", JSON.stringify({ requests: result.requests, state: result.after[0].execution_state }));
      }
      if (name !== "workflow-delivery.json" && name !== "workflow-killed.json") return;
      if (mode === "delivery") {
        expect(interrupted).toBeDefined();
        for (const outcome of await interrupted!) if (outcome.status === "rejected") throw outcome.reason;
      } else {
        expect(result.workers[0]).toMatchObject({ signal: "SIGKILL", reaped: { exists: false } });
        expect(result.workers[1].role).toBe("LEASE_SWEEPER");
      }
      const { handoff } = await signed();
      const observed = handoff.observations.at(-1).event.detail.observed;
      expect(handoff.attempts).toHaveLength(1);
      expect(handoff.history.find((r: any) => r.event.type === "ACKNOWLEDGMENT").event.detail.status).toBe("UNKNOWN");
      expect(result.current).toEqual(observed);
      expect(observed).toMatchObject({ fields: { readiness: mapping.dose }, version: '"v2"' });
      expect(Object.keys(observed).sort()).toEqual(["applicationAccountId", "fields", "lastOperationId", "recordKey", "version"]);
      const writes = result.requests.filter((r: any) => r.method === "PATCH");
      expect(writes).toHaveLength(1);
      expect(writes[0]).toMatchObject({ ifMatch: '"v1"', authorizationMatched: true,
        body: { changes: { readiness: mapping.dose }, operationId: observed.lastOperationId } });
      expect(result.authorityCalls.every((call: { authentication: string }) => call.authentication === "SIGNED_BEARER_REAL_HTTP")).toBe(true);
      const original = await read();
      // The owner reopens the same effect through authenticated HTTP. None
      // of these reads may make another attempt or stand in for settlement.
      const lookup = { workId, intendedEffectRef:obligation.effectRef, approvalRef };
      const resumed = await api(f,"read-reviewed-step",lookup);
      expect(resumed.status).toBe(200);
      expect(resumed.body).toEqual(JSON.parse(JSON.stringify(original)));
      expect((await api(f,"read-reviewed-step",{ ...lookup, workId:randomUUID() })).status).toBe(404);
      expect((await api(f,"read-reviewed-step",{ ...lookup, approvalRef:"0".repeat(64) })).status).toBe(404);
      expect((await api(f,"read-reviewed-step",{ ...lookup, retry:true })).status).toBe(400);
      expect((await signed()).handoff.attempts).toHaveLength(1);
      expect(handoff.attempts[0].event.detail).toMatchObject({
        reconciliationOwner: "S6", reconciliationDueAt: obligation.deadline.businessPeriodEndAt,
        firstReadCharge: { owner: "S5" }, automaticMutationRetry: false,
      });
      const finalFence = handoff.history.find((r: any) => r.event.detail.kind === "CURRENT_AUTHORITY").event.detail.assessment.workFence;
      expect(finalFence).toEqual({ lineageDigest: epistemicHash(obligation.workLineage),
        ownerId: f.principal, assignmentDigest: expect.stringMatching(/^[a-f0-9]{64}$/) });
      expect(handoff.attempts[0].event.detail.workFence).toEqual(finalFence);
      const firstRead = handoff.history.find((r: any) => r.event.detail.kind === "OBSERVATION_ATTEMPT");
      expect(firstRead.event.detail.funding.charge.ref).toEqual(handoff.attempts[0].event.detail.firstReadCharge);
      expect(firstRead.event.detail.funding.semanticReplay).toBe(true);
      expect(original).toMatchObject({ ...retained, status: "OBSERVED", reason: "ORIGINAL_WRITE_AND_CURRENT_RECORD_PROVED",
        operationId: observed.lastOperationId, observedVersion: observed.version, requestResultVersion: observed.version,
        providerActor: result.actorId, servicePrerequisite: { changes: { readiness: mapping.dose },
          serviceAcceptanceEstablished: false, financialCreditGranted: false } });
      expect(result.writes).toHaveLength(1);
      expect(result.writes[0]).toMatchObject({ operationId: observed.lastOperationId, actorId: result.actorId,
        resultVersion: observed.version, beforeVersion: '"v1"', changesDigest: epistemicHash(observed.fields) });
      expect(result.requests[0]).toMatchObject({ writesBefore: 0, writesAfter: 1, status: "SOCKET_LOST" });
      expect(result.requests.filter((r: any) => r.method === "GET").every(
        (r: any) => r.writesBefore === 1 && r.writesAfter === 1)).toBe(true);
      expect(result.requests.map((r: any) => r.readFault)).toEqual(mode === "delivery"
        ? ["NONE", "WRONG_RECORD", "NULL", "UNAVAILABLE", "UNAVAILABLE", "NO_RECEIPT", "BAD_SIGNATURE", "NONE"]
        : ["NONE", "WRONG_RECORD", "NULL", "NONE"]);
      const execution = result.queued[0].command_payload.execution;
      const replays = await Promise.all([api(f, "reconcile-request", execution), api(f, "reconcile-request", execution)]);
      for (const replay of replays) {
        expect(replay).toMatchObject({ status: 200, body: { semanticReplay: true, receipt: handoff.settlements[0].receipt } });
      }
      expect(await Promise.all([read(), read()])).toEqual([original, original]);
      const reject = (id: string, principal: string, grant: string) => dispatchReviewedStep(
        { auth: { ...f.ctx.auth, userId: principal, employeeId: principal } }, id, obligation.effectRef, grant, new AbortController().signal);
      const missing = await reject(randomUUID(), f.principal, approvalRef);
      expect(missing.status).toBe("REFUSED");
      expect(await reject(workId, randomUUID(), approvalRef)).toEqual(missing);
      expect(await reject(workId, f.principal, "0".repeat(64))).toEqual(missing);
      expect((await signed()).handoff.checkpoint).toEqual(handoff.checkpoint);
      await receiveWork({ tenantId: f.tenant, userId: f.principal, channel: "text", workId,
        instruction: "Amended window requires a new review" });
      expect(await read()).toEqual({ ...original, currentInput: false, servicePrerequisite: null });
      console.info("R17_DELIVERY", JSON.stringify({ mode, killed: result.workers[0].signal,
        writes: result.writes.length, native: result.after[0].evidence.status, mandate: original.status,
        reason: original.reason, replayReceipts: replays.map(r => r.body.semanticReplay), readbackKeys: Object.keys(observed).sort(), after: observed.version,
        requests: result.requests.map((r: any) => [r.method, r.readFault]), attempts: handoff.attempts.length,
        observationHistory: handoff.observations.map((r: any) => r.event.detail.status),
        acknowledgement: handoff.history.find((r: any) => r.event.type === "ACKNOWLEDGMENT").event.detail.status,
        exposure: await exposure(), workers: result.workers.map((w: any) => w.pid) }));
    }, false, mode === "before" || mode === "after" ? undefined : mode === "overwritten" ? "killed" : mode, false,
    { ownerCall, workerDatabaseUrl: worker, mapping: destination, onTransportConfigured, gateway, overwriteAfterRestart: mode === "overwritten",
      ...(mode === "delivery" || mode === "killed" ? { challengeReadback } : {}) });
    expect(proof.requests.filter(r => r.method === "PATCH" && r.authorizationMatched)).toHaveLength(mode === "cancel" || mode === "stale" || mode === "amended" ? 0 : mode === "crash" ? 2 : 1);
  } finally {
    await http.close();
  }
}

async function interruptObservation(admin: pg.Client, beforeCommit: () => Promise<void>) {
  try {
    const end = Date.now() + 12_000;
    while (Date.now() < end) {
      const { rows } = await admin.query(`SELECT pid FROM pg_stat_activity
        WHERE datname=current_database() AND usename='finnor_worker' AND state='active'
          AND pg_backend_pid()=ANY(pg_blocking_pids(pid))
          AND query LIKE 'UPDATE finnor_os.workflow_steps SET evidence=evidence||%'`);
      if (rows.length) {
        expect(rows).toHaveLength(1);
        await beforeCommit();
        expect((await admin.query("SELECT pg_cancel_backend($1) AS cancelled", [rows[0].pid])).rows[0].cancelled).toBe(true);
        console.info("R17_OBSERVATION_INTERRUPTED", "signed read preserved, blocked workflow update cancelled");
        return;
      }
      await admin.query("SELECT pg_stat_clear_snapshot()");
      await delay(25);
    }
    throw Error("The worker never reached the observation commit");
  } finally {
    await admin.query("ROLLBACK");
  }
}

// Regression property
it("retains the original readiness exposure across a lost reply and independent redelivery", async () => {
  await run("cancel");
  await run("delivery");
}, 360_000);

it.each(["before","after"] as const)(
  "withholds verification across a 504 %s acceptance and another actor's identical edit",
  async mode => run(mode), 300_000,
);

it("retains the original signed application after a worker crash and a subsequent operator write", async () => {
  await run("overwritten");
}, 360_000);

it("keeps a partially delivered pair open across a crash and verifies each destination before reconciliation", async () => {
  await run("crash");
}, 360_000);

it("recovers one accepted member after killing the worker and restarting the broker", async () => {
  await run("killed");
}, 360_000);

it("withholds the wire after a Work amendment and signed cancellation between owner checks", async () => {
  await run("stale");
}, 300_000);

it("blocks a superseded Work input between owner checks without cancellation", async () => {
  await run("amended");
}, 300_000);

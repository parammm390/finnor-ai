import { createHash, verify } from "node:crypto";
import { readFileSync } from "node:fs";
import { writeFile } from "node:fs/promises";
import { setTimeout as pause } from "node:timers/promises";
import pg from "pg";
import { expect } from "vitest";
import { closePool } from "@finnor/db";
import { dumpAllTables, restoreAllTables, verifyRestoredDatabase } from "../../../../packages/db/backup";
import { COMPUTE_CUTOVER_EPOCH } from "../../../../packages/db/compute-contract";
import { createDefaultRegistry } from "@finnor/tools";
import { executeAuthorizedEffectStep } from "@finnor/orchestration/durable-execution";
import { claimStep, stepFence } from "@finnor/workflow-runtime/steps";
import { createWorker, ACTIVE_SCHEDULED_SCANS } from "../../../../apps/worker/src/index";
import { scheduleDueWake } from "../../../../apps/worker/src/scheduler";
import { browserHttpFixture } from "../../../../scripts/v2/browser-http-fixture.mjs";

type Case = { id: string; expected: "settle" | "hold"; fault: string; authorizedProviderEffects: number; holdReason?: string };
export const offeredCaseBytes = readFileSync(new URL("./offered-cases.json", import.meta.url));
export const offeredCases = JSON.parse(offeredCaseBytes.toString()) as {
  exposureMinorPerCase: string; originalDeadlineOffsetMs: number; queuePollMs: number; schedulerPollMs: number;
  dbPoolMax: number; postgresMaxConnections: number; cases: Case[];
};
export const offeredCaseSha = createHash("sha256").update(offeredCaseBytes).digest("hex");
if (process.env.FINNOR_STANDING_SETTLEMENT_ARM) {
  const path = process.env.FINNOR_STANDING_SETTLEMENT_FROZEN;
  if (!path) throw new Error("Sign the offered cases before running the paired replay");
  const frozen = JSON.parse(readFileSync(path, "utf8"));
  const canonical = Buffer.from(JSON.stringify(frozen.data, null, 2) + "\n");
  if (frozen.data.offeredSha256 !== offeredCaseSha
      || !verify(null, canonical, frozen.data.publicKey, Buffer.from(frozen.signature, "base64"))) {
    throw new Error("The paired replay differs from the frozen signed inputs");
  }
}


export type ProviderCall = { at: string; method: "POST" | "GET"; effectId: string; status: number | "lost"; body: unknown };
type Journal = {
  row: Case; admin: pg.Client; sourceUrl: string; tenantId: string; workId: string; objectiveLoopId: string;
  originalOwnerId: string; alternateOwnerId: string; stepId: string; effectId: string; effectHash: string; actionId: string;
  materialEventId: string; sourceVersionId: string; enteredAt: string; deadlineAt: string;
  providerCalls: ProviderCall[]; evidenceDirectory: string; sourceCut: Record<string, unknown>;
  stagedWorkRead: Awaited<ReturnType<Awaited<ReturnType<typeof browserHttpFixture>>["read"]>>;
};

export async function replayStandingSettlement(input: Journal): Promise<void> {
  const { row, workId, deadlineAt, tenantId, effectId, actionId, stepId } = input;
  const arm = process.env.FINNOR_STANDING_SETTLEMENT_ARM;
  if (!["baseline", "candidate"].includes(arm ?? "")) throw new Error("Select the paired baseline or candidate arm");
  const deadline = Date.parse(deadlineAt);
  const originalUrl = process.env.DATABASE_URL!;
  let admin = input.admin;
  const runtime = (replacement = false) => {
    const priorClass = process.env.FINNOR_WORKLOAD_CLASS;
    const priorInstance = process.env.FINNOR_WORKER_INSTANCE_ID;
    try {
      process.env.FINNOR_WORKER_INSTANCE_ID = `settlement:${workId}:${replacement ? "replacement" : "original"}`;
      process.env.FINNOR_WORKLOAD_CLASS = "INTERACTIVE";
      const interactive = createWorker();
      process.env.FINNOR_WORKLOAD_CLASS = "BACKGROUND";
      return { interactive, background: createWorker() };
    } finally {
      if (priorClass === undefined) delete process.env.FINNOR_WORKLOAD_CLASS;
      else process.env.FINNOR_WORKLOAD_CLASS = priorClass;
      if (priorInstance === undefined) delete process.env.FINNOR_WORKER_INSTANCE_ID;
      else process.env.FINNOR_WORKER_INSTANCE_ID = priorInstance;
    }
  };
  let workers = runtime();
  let preferInteractive = true;
  let ownerId = input.originalOwnerId;
  let session: Awaited<ReturnType<typeof browserHttpFixture>> | undefined;
  let checkpoint: Record<string, unknown> | undefined;
  const faults: Array<Record<string, unknown>> = [];
  const attest = (fault: string, detail: unknown) => faults.push({ fault, at: new Date().toISOString(), detail });
  const state = async () => (await admin.query(`
    SELECT e.status AS effect_status,e.observed_at,e.verification,w.status AS work_status,
      s.status AS step_status,s.terminal_reason,s.claimed_at,s.effect_commit_at,
      coalesce(w.current_owner_id,w.created_by) AS owner_id,l.deadline_at,l.state AS objective_state
    FROM finnor_os.business_effects e JOIN finnor_os.workflow_steps s ON s.tenant_id=e.tenant_id AND s.business_effect_id=e.id
    JOIN finnor_os.domain_actions a ON a.tenant_id=e.tenant_id AND a.id=e.domain_action_id
    JOIN finnor_os.works w ON w.tenant_id=a.tenant_id AND w.id=a.work_id
    JOIN finnor_os.work_objective_loops l ON l.tenant_id=w.tenant_id AND l.work_id=w.id
    WHERE e.tenant_id=$1 AND e.id=$2 AND s.id=$3 AND w.id=$4`, [tenantId, effectId, stepId, workId])).rows[0];
  const loseObservation = async () => {
    const lost = await admin.query(`UPDATE finnor_os.jobs j SET status='dead_letter',completed_at=clock_timestamp()
      WHERE j.tenant_id=$1 AND j.type='observe_external_effect' AND j.status='queued'
        AND (j.payload->>'domainActionId'=$2 OR j.payload->>'integrationOperationId' IN (
          SELECT id::text FROM finnor_os.integration_operations WHERE tenant_id=$1 AND workflow_step_id=$3))
      RETURNING id,payload,accepted_at,completed_at`, [tenantId, actionId, stepId]);
    expect(lost.rowCount).toBeGreaterThan(0);
    attest("observation_delivery_lost", lost.rows);
  };

  // This worker tick is the regular installed queue/handler. Only the named
  // delivery and provider faults below are injected in the disposable fixture.
  const dispatchOnce = async () => {
    for (let i = 0; i < 12 && input.providerCalls.every(call => call.method !== "POST"); i++) {
      if (!await workers.interactive.tick()) await pause(offeredCases.queuePollMs);
    }
    expect(input.providerCalls.filter(call => call.method === "POST")).toHaveLength(1);
  };

  try {
    await admin.query(`UPDATE finnor_os.compute_plane_cutover SET state='authoritative',
      accepted_job_epoch=$1,minimum_claim_epoch=$1,enforce_known_job_types=true,
      activated_release_sha=$2,activated_at=clock_timestamp() WHERE singleton=true`,
    [COMPUTE_CUTOVER_EPOCH, input.sourceCut.revision]);

    if (row.id === "missed-delivery") {
      const lost = await admin.query(`UPDATE finnor_os.jobs SET status='dead_letter',completed_at=clock_timestamp()
        WHERE tenant_id=$1 AND payload->>'workflowStepId'=$2 AND type LIKE 'run_workflow_step%' AND status='queued'
        RETURNING id,payload,accepted_at,completed_at`, [tenantId, stepId]);
      expect(lost.rowCount).toBe(1);
      attest("workflow_delivery_lost", lost.rows);
    }
    if (row.id === "revoked") {
      const step = await claimStep(tenantId, stepId);
      expect(step).not.toBeNull();
      const tools = createDefaultRegistry();
      const call = tools.callWithRuntimeContext.bind(tools);
      tools.callWithRuntimeContext = async (name, toolInput, runtime) => {
        const current = await state();
        expect(current.effect_commit_at).toBeInstanceOf(Date);
        await admin.query("UPDATE finnor_os.users SET role='participant' WHERE tenant_id=$1 AND id=$2",
          [tenantId, ownerId]);
        attest("authority_revoked", { ownerId, stepId, committedAt: current.effect_commit_at });
        return call(name, toolInput, runtime);
      };
      await executeAuthorizedEffectStep(tenantId, stepId, { tools }, stepFence(step!));
    }
    if (row.id === "reassigned" || row.id === "restored") {
      await dispatchOnce();
      if (row.id === "reassigned") {
        const handoffSession = await browserHttpFixture(admin, tenantId, ownerId, input.alternateOwnerId);
        try {
          const handoff = await handoffSession.request(`works/${workId}/handoff`, {
            targetEmployeeId: input.alternateOwnerId, note: "Paired commitment recovery replay",
          });
          expect(handoff.status, JSON.stringify(handoff.body)).toBe(202);
          ownerId = input.alternateOwnerId;
          attest("same_work_reassigned", handoff.body.handoff);
        } finally { await handoffSession.close(); }
      }
      await loseObservation();
      if (row.id === "restored") {
        const replacement = process.env.FINNOR_STANDING_SETTLEMENT_RESTORE_URL;
        if (!replacement) throw new Error("A separately migrated empty replacement is required");
        const before = await state();
        const dump = await dumpAllTables(input.sourceUrl);
        const restore = await restoreAllTables(replacement, dump);
        const verified = await verifyRestoredDatabase(replacement, dump);
        await closePool();
        const target = new URL(replacement);
        target.username = "finnor_worker";
        target.password = "finnor_worker";
        process.env.DATABASE_URL = target.href;
        admin = new pg.Client({ connectionString: replacement });
        await admin.connect();
        workers = runtime(true);
        const read = await state();
        expect(read).toEqual(before);
        checkpoint = { point: dump.recoveryPoint, sha256: dump.sha256, ...restore, ...verified, before, read };
        attest("restore_same_unfinished_work", { workId, effectId, deadlineAt, samePersistedState: true });
      }
    }

    const scans = ACTIVE_SCHEDULED_SCANS.filter(scan =>
      ["recover_objectives", "recover_computer_tasks", "recover_standing_settlement"].includes(scan.type));
    const physicalSetting = await admin.query("SHOW max_connections");
    expect(Number(physicalSetting.rows[0].max_connections)).toBe(offeredCases.postgresMaxConnections);
    expect(Number(process.env.FINNOR_DB_POOL_MAX)).toBe(offeredCases.dbPoolMax);
    session = await browserHttpFixture(admin, tenantId, ownerId, ownerId === input.originalOwnerId ? input.alternateOwnerId : input.originalOwnerId);
    let nextSweep = 0;
    const schedulerAdmissions: number[] = [];
    while (Date.now() < deadline) {
      if (Date.now() >= nextSweep) {
        const outcome = await scheduleDueWake(scans, "standing-settlement-replay", { deadlineOnly: true, background: false });
        schedulerAdmissions.push(outcome.enqueued);
        nextSweep = Date.now() + offeredCases.schedulerPollMs;
      }
      // One worker slot advances the two deployed classes in alternating order.
      const primary = preferInteractive ? workers.interactive : workers.background;
      const secondary = preferInteractive ? workers.background : workers.interactive;
      preferInteractive = !preferInteractive;
      if (!await primary.tick()) await secondary.tick();
      const seen = await state();
      if (seen?.effect_status === "verified" && seen.work_status === "completed") break;
      if (row.id === "reassigned" && seen?.effect_status === "verified" && seen.step_status === "completed") break;
      if (row.id === "revoked" && ["failed", "cancelled"].includes(seen.effect_status)) break;
      await pause(offeredCases.queuePollMs);
    }
    const final = await state();
    expect(new Date(final.deadline_at).toISOString()).toBe(deadlineAt);
    expect(final.owner_id).toBe(ownerId);
    const response = await session.read(`works/${workId}`);
    expect(response.status, JSON.stringify(response.body)).toBe(200);
    const signed = response.body.work;
    expect(signed.work.id).toBe(workId);
    const effect = signed.businessEffects.find((item: { id: string }) => item.id === effectId);
    expect(effect.semanticHash).toBe(input.effectHash);
    const commitment = signed.standingSettlement?.find((item: { effectId: string }) => item.effectId === effectId);
    const providerAttempts = (await admin.query(`
      SELECT o.id AS operation_id,o.operation_key,a.id AS attempt_id,a.ordinal,a.status AS attempt_status,
        i.id AS invocation_id,i.request_hash,i.request_may_have_left_at,i.provider_acknowledged_at,i.outcome
      FROM finnor_os.external_operations o JOIN finnor_os.provider_operation_attempts a
        ON a.tenant_id=o.tenant_id AND a.external_operation_id=o.id
      LEFT JOIN finnor_os.provider_invocations i ON i.tenant_id=a.tenant_id AND i.provider_operation_attempt_id=a.id
      WHERE o.tenant_id=$1 AND o.business_effect_id=$2 ORDER BY a.ordinal,i.ordinal`, [tenantId, effectId])).rows;
    const approvals = signed.approvals.filter((approval: { domainActionId: string }) => approval.domainActionId === actionId);
    const sample = {
      schema: "finnor.standing-settlement-case.v1", arm, offeredCaseSha, caseId: row.id, sourceCut: input.sourceCut,
      enteredAt: input.enteredAt, originalDeadlineAt: deadlineAt, tenantId, workId, objectiveLoopId: input.objectiveLoopId,
      originalOwnerId: input.originalOwnerId, currentOwnerId: ownerId, stepId, effectId, effectHash: input.effectHash,
      actionId, materialEventId: input.materialEventId, sourceVersionId: input.sourceVersionId,
      currency: "USD", exposureMinor: offeredCases.exposureMinorPerCase,
      stagedWork: { status: input.stagedWorkRead.status, commitment: input.stagedWorkRead.body.work?.standingSettlement?.[0] },
      approvals, faults, checkpoint, providerCalls: input.providerCalls, providerAttempts, schedulerAdmissions, final,
      signedRead: { at: new Date().toISOString(), httpStatus: response.status, apiRequests: session.observed.apiRequests,
        work: signed.work, effect, commitment, workflowSteps: signed.workflowSteps,
        events: signed.events.filter((event: { eventType: string }) => event.eventType.includes("handoff")) },
    };
    await writeFile(`${input.evidenceDirectory}/standing-${row.id}.json`, JSON.stringify(sample, null, 2) + "\n");
    if (arm === "candidate") {
      expect(commitment).toMatchObject({
        originalOwnerId: input.originalOwnerId, currentOwnerId: ownerId,
        materialEventId: input.materialEventId, sourceVersionId: input.sourceVersionId,
        effectId, effectHash: input.effectHash, exposureMinor: offeredCases.exposureMinorPerCase,
      });
      expect(new Date(commitment.originalDeadlineAt).toISOString()).toBe(deadlineAt);
      if (row.expected === "settle") {
        expect(effect.status, JSON.stringify({ final, faults })).toBe("verified");
        expect(commitment.disposition).toBe("settled_on_time");
        expect(commitment.outstandingMinor).toBe("0");
        if (row.id !== "reassigned") expect(signed.work.status).toBe("completed");
      } else {
        expect(effect.status).not.toBe("verified");
        expect(commitment.outstandingMinor).toBe(offeredCases.exposureMinorPerCase);
      }
    }
    expect(input.providerCalls.filter(call => call.method === "POST").length).toBeLessThanOrEqual(row.authorizedProviderEffects);
    if (row.expected === "hold") expect(signed.work.status).not.toBe("completed");
  } finally {
    await session?.close();
    if (admin !== input.admin) await admin.end();
    await closePool();
    process.env.DATABASE_URL = originalUrl;
    await input.admin.query("UPDATE finnor_os.compute_plane_cutover SET state='preparing',activated_at=NULL,activated_release_sha=NULL,minimum_claim_epoch=1,accepted_job_epoch=1,enforce_known_job_types=false WHERE singleton=true");
  }
}

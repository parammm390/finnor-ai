import { createHash, verify } from "node:crypto";
import { readFileSync } from "node:fs";
import { writeFile } from "node:fs/promises";
import { setTimeout as pause } from "node:timers/promises";
import pg from "pg";
import { expect } from "vitest";
import { sha256 } from "../../../../packages/planning/src/canonical";
import { closePool } from "@finnor/db";
import { dumpAllTables, restoreAllTables, verifyRestoredDatabase } from "../../../../packages/db/backup";
import { COMPUTE_CUTOVER_EPOCH } from "../../../../packages/db/compute-contract";
import { createDefaultRegistry } from "@finnor/tools";
import { executeAuthorizedEffectStep } from "@finnor/orchestration/durable-execution";
import { claimStep, stepFence } from "@finnor/workflow-runtime/steps";
import { createWorker, ACTIVE_SCHEDULED_SCANS } from "../../../../apps/worker/src/index";
import { scheduleDueWake } from "../../../../apps/worker/src/scheduler";
import { browserHttpFixture } from "../../../../scripts/v2/browser-http-fixture.mjs";
import { physicalWorkers } from "./physical-worker";

type Case = { id: string; expected: "settle" | "hold"; fault: string; authorizedProviderEffects: number; holdReason?: string };
export const offeredCaseBytes = readFileSync(new URL("./offered-cases.json", import.meta.url));
export const offeredCases = JSON.parse(offeredCaseBytes.toString()) as {
  exposureMinorPerCase: string; originalDeadlineOffsetMs: number; queuePollMs: number; schedulerPollMs: number;
  dbPoolMax: number; postgresMaxConnections: number; cases: Case[];
};
export const offeredCaseSha = createHash("sha256").update(offeredCaseBytes).digest("hex");
export const correlatedCases: Record<string, Case> = {
  ...JSON.parse(readFileSync(new URL("./correlated-cases.json", import.meta.url), "utf8")),
  ...JSON.parse(readFileSync(new URL("./r2-cases.json", import.meta.url), "utf8")),
};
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
  joined?: { mode: "ordinary" | "adverse" | "adverse-100" | "successor" | "successor-100"; authorityRoleId: string; custodyDemotion?: boolean };
  row: Case; admin: pg.Client; sourceUrl: string; tenantId: string; workId: string; objectiveLoopId: string;
  originalOwnerId: string; alternateOwnerId: string; stepId: string; effectId: string; effectHash: string; actionId: string;
  materialEventId: string; sourceVersionId: string; enteredAt: string; deadlineAt: string;
  providerCalls: ProviderCall[]; evidenceDirectory: string; sourceCut: Record<string, unknown>;
  stagedWorkRead: Awaited<ReturnType<Awaited<ReturnType<typeof browserHttpFixture>>["read"]>>;
  correlated?: {
    interrupt: () => Promise<unknown>;
    advanceWorkbook: () => Promise<unknown>;
    acknowledgements: Array<{ at: string; delivered: boolean }>;
  };
};

export async function replayStandingSettlement(input: Journal) {
  const { row, workId, deadlineAt, tenantId, effectId, actionId, stepId } = input;
  const afterAcceptance = row.id === "post-acceptance-kill" || row.id === "post-acceptance-kill-100";
  const arm = input.joined ? "joined" : process.env.FINNOR_STANDING_SETTLEMENT_ARM;
  if (!["baseline", "candidate", "joined"].includes(arm ?? "")) throw new Error("Select the paired baseline or candidate arm");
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
  const physical = process.env.FINNOR_SUPPLIER_PHYSICAL_WORKER === "1"
    ? physicalWorkers(admin,tenantId,workId,stepId,effectId,deadline) : undefined;
  let workers = runtime();
  let preferInteractive = true;
  let ownerId = input.originalOwnerId;
  let session: Awaited<ReturnType<typeof browserHttpFixture>> | undefined;
  let checkpoint: Record<string, unknown> | undefined;
  let custodyAtDispatch: Record<string, unknown> | undefined;
  const readCustody = async () => (await admin.query(`
    SELECT u.principal_id,u.consumption_id,s.status AS consumption_status,s.effect_ref,
      r.reservation_id,r.envelopes,r.status AS reservation_status,r.revision AS reservation_revision,
      s.revision AS consumption_revision,
      (SELECT count(*)::int FROM finnor_os.s5_history h WHERE h.tenant_id=u.tenant_id AND h.subject_id=u.consumption_id
        AND h.operation='DISPOSABLE_ELIGIBILITY_OBSERVATION') AS settlements
    FROM finnor_os.s5_consumption_states s JOIN finnor_os.s5_consumptions u USING(tenant_id,consumption_id)
    JOIN finnor_os.s5_reservations r USING(tenant_id,reservation_id)
    WHERE s.tenant_id=$1 AND s.effect_ref->>'id'=$2 AND u.node_id=$3`, [tenantId,effectId,workId])).rows;
  const faults: Array<Record<string, unknown>> = [];
  const attest = (fault: string, detail: unknown) => faults.push({ fault, at: new Date().toISOString(), detail });
  const state = async () => (await admin.query(`
    SELECT e.status AS effect_status,e.observed_at,e.verification,w.status AS work_status,
      s.status AS step_status,s.terminal_reason,s.claimed_at,s.effect_commit_at,
      s.lease_expires_at,s.dispatch_generation,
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
    if (row.id === "conditional") {
      const edges = await admin.query(`SELECT j.id AS job_id, i.id AS integration_operation_id,
        s.id AS workflow_step_id, s.business_effect_id AS effect_id
        FROM finnor_os.jobs j JOIN finnor_os.integration_operations i
          ON i.tenant_id=j.tenant_id AND i.id::text=j.payload->>'integrationOperationId'
        JOIN finnor_os.workflow_steps s ON s.tenant_id=i.tenant_id AND s.id=i.workflow_step_id
        WHERE j.tenant_id=$1 AND j.id=ANY($2::uuid[])`, [tenantId, lost.rows.map(job => job.id)]);
      expect(edges.rows).toEqual([expect.objectContaining({workflow_step_id: stepId, effect_id: effectId})]);
      attest("observation_job_workflow_step", edges.rows[0]);
    }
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

    if (input.correlated && (row.id === "pre-dispatch-kill" || afterAcceptance)) {
      const process = await input.correlated.interrupt();
      const killed = await state();
      expect(killed.step_status).toBe("leased");
      expect(input.providerCalls.filter(call => call.method === "POST")).toHaveLength(row.id === "pre-dispatch-kill" ? 0 : 1);
      attest("worker_killed", { process, killed });
    }
    if (input.correlated && row.id === "new-workbook") {
      attest("workbook_advanced_before_dispatch", await input.correlated.advanceWorkbook());
      const step = await claimStep(tenantId, stepId);
      expect(step).not.toBeNull();
      await executeAuthorizedEffectStep(tenantId, stepId, {}, stepFence(step!));
    }
    if (input.correlated && row.id === "revoked-at-write") {
      const step = await claimStep(tenantId, stepId);
      expect(step).not.toBeNull();
      const tools = createDefaultRegistry();
      const call = tools.callWithRuntimeContext.bind(tools);
      tools.callWithRuntimeContext = (name, value, ctx) => call(name, value, {
        ...ctx,
        beforeConsequentialDispatch: async request => {
          await ctx.beforeConsequentialDispatch!(request);
          const changed = await admin.query(`
            INSERT INTO finnor_os.role_authority_grants(tenant_id,role_id,capability,resource_type,effect,max_risk)
            VALUES($1,$2,'action:exercise_eligibility_distribution','*','deny','high')
            RETURNING id,clock_timestamp() AS observed_at
          `, [tenantId, input.joined!.authorityRoleId]);
          attest("write_grant_withdrawn_before_invocation_commit", changed.rows[0]);
        },
      });
      await executeAuthorizedEffectStep(tenantId, stepId, { tools }, stepFence(step!));
    }

    if (physical && row.id === "withdrawn") {
      attest("physical_worker_killed", await physical.interrupt());
    }
    const ordinary = physical && row.id === "healthy";
    if (input.joined && (input.joined.mode !== "ordinary" || row.id === "conditional" || ordinary)) {
      if (physical) attest("physical_worker_killed", await physical.interrupt(ordinary));
      else if (!afterAcceptance) await dispatchOnce();
      // The destination committed, the original acknowledgement was lost, and
      // there is not yet a valid independent observation. Never issue another POST.
      const before = await state();
      expect(input.providerCalls).toContainEqual(expect.objectContaining({method:"POST",status:"lost",effectId}));
      expect(before.effect_status).not.toBe("verified");
      if (afterAcceptance) {
        attest("workbook_advanced_after_acceptance", await input.correlated!.advanceWorkbook());
      } else await loseObservation();
      workers = runtime(true);
      attest("queue_consumer_replaced", {workId,stepId,effectId,prior:before.step_status});
      const revoked = await admin.query(`UPDATE finnor_os.employee_role_assignments SET active=false
        WHERE tenant_id=$1 AND employee_id=$2 AND role_id=$3 AND active RETURNING id,employee_id,role_id,active`,
        [tenantId, input.originalOwnerId, input.joined.authorityRoleId]);
      expect(revoked.rowCount).toBe(1);
      attest("post_acceptance_role_assignment_withdrawn", revoked.rows[0]);
      if (physical && !ordinary) attest("specialist_occupied",await physical.saturate());
      if (input.joined.custodyDemotion) {
        const held = await readCustody();
        expect(held).toHaveLength(1);
        custodyAtDispatch = held[0];
        expect(custodyAtDispatch).toMatchObject({principal_id:input.originalOwnerId,
          reservation_status:"UNKNOWN_OUTCOME",consumption_status:"UNKNOWN_OUTCOME",settlements:0,
          effect_ref:{id:effectId,contentDigest:input.effectHash}});
        const {rehearseDowngrade} = await import("../../../../scripts/s8/rehearse-downgrade.mjs");
        attest("reader_downgraded_while_exposed", await rehearseDowngrade(admin,tenantId,workId,effectId,
          input.sourceVersionId,deadlineAt,input.evidenceDirectory,input.joined.mode));
        session = await browserHttpFixture(admin,tenantId,input.originalOwnerId,input.alternateOwnerId);
        // Use the still valid owner's signed handoff. Do not invent visibility
        // for either principal once the original account loses its authority.
        const handoff = await session.request(`works/${workId}/handoff`,{
          targetEmployeeId:input.alternateOwnerId,note:"Continue the original supplier credit readback"});
        expect(handoff.status,JSON.stringify(handoff.body)).toBe(202);
        ownerId = input.alternateOwnerId;
        const changed = await admin.query(`UPDATE finnor_os.users SET role='participant',status='suspended'
          WHERE tenant_id=$1 AND id=$2 AND role='owner' AND status='active'
          RETURNING id,role,status,clock_timestamp() AS observed_at`,[tenantId,input.originalOwnerId]);
        expect(changed.rowCount).toBe(1);
        const denied = await session.read(`works/${workId}`);
        expect([401,403,404]).toContain(denied.status);
        expect(denied.body.work).toBeUndefined();
        const deniedConfirm = await session.request(`actions/${actionId}/confirm`,{typedConfirmation:true,expectedEffectHash:input.effectHash});
        expect([401,403,404]).toContain(deniedConfirm.status);
        attest("original_approver_demoted_after_provider_acceptance", {
          priorRole:"owner",priorStatus:"active",current:changed.rows[0],handoff:handoff.status,
          refusedRead:denied.status,refusedConfirmation:deniedConfirm.status,custodyAtDispatch});
      }
    }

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
    session ??= await browserHttpFixture(admin, tenantId, ownerId, ownerId === input.originalOwnerId ? input.alternateOwnerId : input.originalOwnerId);
    let nextSweep = 0;
    const schedulerAdmissions: number[] = [];
    physical?.resume();
    while (Date.now() < deadline) {
      if (!physical && Date.now() >= nextSweep) {
        const outcome = await scheduleDueWake(scans, "standing-settlement-replay", { deadlineOnly: true, background: false });
        schedulerAdmissions.push(outcome.enqueued);
        nextSweep = Date.now() + offeredCases.schedulerPollMs;
      }
      // One worker slot advances the two deployed classes in alternating order.
      const primary = preferInteractive ? workers.interactive : workers.background;
      const secondary = preferInteractive ? workers.background : workers.interactive;
      preferInteractive = !preferInteractive;
      if (physical) {
        physical.assertRunning();
        await physical.releaseAfterDeferral();
      }
      else if (!await primary.tick()) await secondary.tick();
      const seen = await state();
      if (seen?.effect_status === "verified" && seen.work_status === "completed") break;
      if ((row.id === "reassigned" || (input.joined?.custodyDemotion && !input.joined.mode.startsWith("successor"))) && seen?.effect_status === "verified" && seen.step_status === "completed") break;
      if (row.id === "revoked" && ["failed", "cancelled"].includes(seen.effect_status)) break;
      await pause(offeredCases.queuePollMs);
    }
    const final = await state();
    if (physical) attest("physical_deliveries",await physical.evidence());
    expect(new Date(final.deadline_at).toISOString()).toBe(deadlineAt);
    expect(final.owner_id).toBe(ownerId);
    // A presentation read may legitimately reconcile canonical projections. Capture
    // the already committed status transition independently *before* that read.
    const completedBeforeRead = input.joined ? (await admin.query(`SELECT id,seq,from_status,to_status,event_type,
      to_char(pg_xact_commit_timestamp(xmin) AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS committed_at
      FROM finnor_os.work_events WHERE tenant_id=$1 AND work_id=$2 AND to_status='completed'
        AND from_status IS DISTINCT FROM 'completed' ORDER BY seq DESC LIMIT 1`,[tenantId,workId])).rows[0] ?? null : undefined;
    const response = await session.read(`works/${workId}`,input.joined?.custodyDemotion ? "other" : "actor");
    const signedObservedAt = new Date().toISOString();
    expect(response.status, JSON.stringify(response.body)).toBe(200);
    const signed = response.body.work;
    expect(signed.work.id).toBe(workId);
    const effect = signed.businessEffects.find((item: { id: string }) => item.id === effectId);
    expect(effect.semanticHash).toBe(input.effectHash);
    const commitment = signed.standingSettlement?.find((item: { effectId: string }) => item.effectId === effectId);
    const providerAttempts = (await admin.query(`
      SELECT o.id AS operation_id,o.operation_key,a.id AS attempt_id,a.ordinal,a.status AS attempt_status,
        i.id AS invocation_id,i.request_hash,
        to_char(i.request_may_have_left_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS request_may_have_left_at,i.provider_acknowledged_at,i.outcome
      FROM finnor_os.external_operations o JOIN finnor_os.provider_operation_attempts a
        ON a.tenant_id=o.tenant_id AND a.external_operation_id=o.id
      LEFT JOIN finnor_os.provider_invocations i ON i.tenant_id=a.tenant_id AND i.provider_operation_attempt_id=a.id
      WHERE o.tenant_id=$1 AND o.business_effect_id=$2 ORDER BY a.ordinal,i.ordinal`, [tenantId, effectId])).rows;
    let custodyFailure: { error: unknown } | undefined;
    if (input.joined?.custodyDemotion) {
      try {
        expect(providerAttempts).toHaveLength(1);
        expect(custodyAtDispatch).toBeDefined();
        expect(commitment?.verifiedReceipt).toMatchObject({workId,effectId,effectHash:input.effectHash,actionId,
          operationId:providerAttempts[0].operation_id,allocation:{id:custodyAtDispatch!.reservation_id}});
        if (!afterAcceptance) {
          expect(input.providerCalls.map(c=>[c.method,c.status])).toEqual([["POST","lost"],["GET",503],["GET",200]]);
        }
        const committed = await readCustody();
        expect(committed).toHaveLength(1);
        expect(committed[0]).toMatchObject({reservation_status:"SETTLED_RETAINED",consumption_status:"RECONCILED",settlements:1,
          principal_id:input.originalOwnerId,reservation_id:custodyAtDispatch!.reservation_id,
          effect_ref:custodyAtDispatch!.effect_ref,envelopes:custodyAtDispatch!.envelopes,consumption_id:custodyAtDispatch!.consumption_id});
        const { observeExternalEffectHandler } = await import("../../../../apps/worker/src/handlers/observe-external-effect");
        await observeExternalEffectHandler({tenantId,domainActionId:actionId,externalOperationKey:providerAttempts[0].operation_key,
          standingCommitmentEffectId:effectId});
        expect(await readCustody()).toEqual(committed);
        if (!afterAcceptance) expect(input.providerCalls).toHaveLength(3);
        const old = await session.read(`works/${workId}`);
        expect([401,403,404]).toContain(old.status);expect(old.body.work).toBeUndefined();
        attest("same_custody_retained_after_redelivery",{committed:committed[0],oldReadAfter:old.status,authorizedReader:ownerId});
      } catch (error) {
        custodyFailure = { error };
      }
    }
    const approvals = signed.approvals.filter((approval: { domainActionId: string }) => approval.domainActionId === actionId);
    const ownerTrace = input.joined ? {
      completedBeforeRead,
      approvalCommit: (await admin.query(`
        SELECT id,to_char(pg_xact_commit_timestamp(xmin) AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS committed_at
        FROM finnor_os.action_log WHERE tenant_id=$1 AND domain_action_id=$2 AND step='confirmed'
          AND output->>'authorizedEffectHash'=$3
      `, [tenantId,actionId,input.effectHash])).rows[0],
      destinationCommits: (await admin.query(`
        SELECT classification,operation_id,
          to_char(checked_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS checked_at,
          to_char(pg_xact_commit_timestamp(xmin) AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS committed_at
        FROM finnor_os.standing_settlement_readbacks WHERE tenant_id=$1 AND effect_id=$2 ORDER BY checked_at,classification
      `, [tenantId,effectId])).rows,
      objectiveLoop: (await admin.query(`SELECT id,state,completed_at,
        to_char(pg_xact_commit_timestamp(xmin) AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS row_committed_at
        FROM finnor_os.work_objective_loops WHERE tenant_id=$1 AND id=$2`,[tenantId,input.objectiveLoopId])).rows[0],
      objectiveSteps: (await admin.query(`SELECT id,step_number,plan_revision_id,plan_node_id,phase,iteration_outcome,decision_kind,
        started_at,completed_at,scheduled_for,failure FROM finnor_os.work_objective_steps
        WHERE tenant_id=$1 AND objective_loop_id=$2 ORDER BY step_number,started_at,id`, [tenantId,input.objectiveLoopId])).rows,
      jobs: (await admin.query(`SELECT id,type,status,attempts,accepted_at,run_at,started_at,completed_at,last_error,
        payload->>'workforceAssignmentId' AS assignment_id,payload->>'expectedStepNumber' AS step_number
        FROM finnor_os.jobs WHERE tenant_id=$1 AND
        (payload->>'workId'=$2 OR payload->>'objectiveLoopId'=$3 OR payload->>'workflowStepId'=$4)
        ORDER BY accepted_at,id`,[tenantId,workId,input.objectiveLoopId,stepId])).rows,
      canonicalWork: (await admin.query("SELECT id,status,updated_at,failure FROM finnor_os.works WHERE tenant_id=$1 AND id=$2",[tenantId,workId])).rows[0],
    } : undefined;
    const sample = {
      schema: "finnor.standing-settlement-case.v1", arm, offeredCaseSha, caseId: row.id, sourceCut: input.sourceCut,
      enteredAt: input.enteredAt, originalDeadlineAt: deadlineAt, tenantId, workId, objectiveLoopId: input.objectiveLoopId,
      originalOwnerId: input.originalOwnerId, currentOwnerId: ownerId, stepId, effectId, effectHash: input.effectHash,
      actionId, materialEventId: input.materialEventId, sourceVersionId: input.sourceVersionId,
      currency: "USD", exposureMinor: offeredCases.exposureMinorPerCase,
      stagedWork: { status: input.stagedWorkRead.status, commitment: input.stagedWorkRead.body.work?.standingSettlement?.[0] },
      approvals, faults, checkpoint, ownerTrace, providerCalls: input.providerCalls, providerAttempts, schedulerAdmissions, final,
      ...(custodyFailure ? { custodyFailure: String(custodyFailure.error) } : {}),
      ...(input.correlated ? {
        correlated: {
          acknowledgements: input.correlated.acknowledgements,
          custody: await readCustody(),
          writeAuthority: (await admin.query(`
            SELECT l.input,l.output,d.employee_id,d.authority_revision,d.operation,d.capability,d.outcome,d.reason_code,d.evidence,
              to_char(pg_xact_commit_timestamp(l.xmin) AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS committed_at
            FROM finnor_os.action_log l JOIN finnor_os.authority_decisions d
              ON d.tenant_id=l.tenant_id AND d.id::text=l.output->>'authorityDecisionId'
            WHERE l.tenant_id=$1 AND l.domain_action_id=$2 AND l.step='provider_dispatch_authorized'
          `, [tenantId, actionId])).rows,
        },
      } : {}),
      signedRead: { at: signedObservedAt, httpStatus: response.status, apiRequests: session.observed.apiRequests,
        authorityRevision: Number((await admin.query("SELECT coalesce((SELECT revision FROM finnor_os.authority_states WHERE tenant_id=$1),1) AS revision",
          [tenantId])).rows[0].revision),
        work: signed.work, effect, commitment, workflowSteps: signed.workflowSteps,
        events: signed.events.filter((event: { eventType: string }) => event.eventType.includes("handoff")) },
    };
    const path = input.correlated ? `v5-${row.id}-settlement`
      : input.joined ? `v5-${input.joined.custodyDemotion && !input.joined.mode.startsWith("successor") ? "custody" : input.joined.mode}-settlement` : `standing-${row.id}`;
    await writeFile(`${input.evidenceDirectory}/${path}.json`, JSON.stringify(sample, null, 2) + "\n");
    if (custodyFailure) throw custodyFailure.error;
    if (arm === "candidate" || input.joined) {
      const staged = input.stagedWorkRead.body.work.standingSettlement.find((item: { effectId: string }) => item.effectId === effectId);
      expect(staged?.preparedAction).toMatchObject({
        schema: "finnor.supplier-credit-preparation.v1", tenantId, workId, actionId, effectId,
        materialEventId: input.materialEventId, sourceVersionId: input.sourceVersionId, decisionDigest: commitment.decisionDigest,
        originalDeadlineAt: commitment.originalDeadlineAt, effectHash: input.effectHash, grossMinor: offeredCases.exposureMinorPerCase,
      });
      expect(staged.verifiedReceipt).toBeNull();
      expect(commitment.preparedAction).toEqual(staged.preparedAction);
      expect(commitment).toMatchObject({
        originalOwnerId: input.originalOwnerId, currentOwnerId: ownerId,
        materialEventId: input.materialEventId, sourceVersionId: input.sourceVersionId,
        effectId, effectHash: input.effectHash, exposureMinor: offeredCases.exposureMinorPerCase,
      });
      expect(new Date(commitment.originalDeadlineAt).toISOString()).toBe(deadlineAt);
      if (row.expected === "settle") {
        expect(effect.status, JSON.stringify({ final, faults })).toBe("verified");
        expect(commitment.disposition).toBe("settled_on_time");
        const credit = input.providerCalls.find(call => call.method === "GET" && call.status === 200
          && (call.body as { postedCreditMinor?: string })?.postedCreditMinor === offeredCases.exposureMinorPerCase);
        expect(credit).toBeDefined();
        const writes = input.providerCalls.filter(call => call.method === "POST");
        expect(writes).toHaveLength(1);
        expect(staged.preparedAction.requestDigest).toBe(sha256(writes[0]!.body));
        const marked = providerAttempts.filter(a => a.request_may_have_left_at);
        expect(marked).toHaveLength(1);
        expect(commitment.verifiedReceipt).toMatchObject({
          schema: "finnor.supplier-credit-readback.v1", tenantId, workId, actionId, effectId, effectHash: input.effectHash,
          operationId: marked[0]!.operation_id, operationKey: marked[0]!.operation_key, commandId: commitment.commandId,
          materialEventId: input.materialEventId, sourceVersionId: input.sourceVersionId, decisionDigest: commitment.decisionDigest,
          originalDeadlineAt: commitment.originalDeadlineAt, settledAt: commitment.settledAt, classification: "present",
          postedCreditMinor: offeredCases.exposureMinorPerCase, currency: "USD",
          creditPostedOn: (credit!.body as { creditPostedOn: string }).creditPostedOn,
          receiptDigest: expect.stringMatching(/^sha256:[a-f0-9]{64}$/), readbackDigest: expect.stringMatching(/^sha256:[a-f0-9]{64}$/),
        });
        expect(commitment.outstandingMinor).toBe("0");
        if (row.id !== "reassigned" && (!input.joined?.custodyDemotion || input.joined.mode.startsWith("successor"))) expect(signed.work.status).toBe("completed");
      } else {
        expect(effect.status).not.toBe("verified");
        expect(commitment.verifiedReceipt).toBeNull();
        expect(commitment.outstandingMinor).toBe(offeredCases.exposureMinorPerCase);
        if (row.id === "withdrawn") {
          expect(commitment.closedHeldMinor).toBe(offeredCases.exposureMinorPerCase);
          expect(input.providerCalls).toContainEqual(expect.objectContaining({ method: "GET", status: 200,
            body: expect.objectContaining({ status: "closed_unaccepted", reason: "withdrawn",
              keyPermanentlyClosed: true, supplierProof: expect.objectContaining({ signature: expect.any(String) }) }),
          }));
        }
      }
    }
    expect(input.providerCalls.filter(call => call.method === "POST").length).toBeLessThanOrEqual(row.authorizedProviderEffects);
    if (row.expected === "hold") expect(signed.work.status).not.toBe("completed");
    return sample;
  } finally {
    await physical?.stop();
    await session?.close();
    if (admin !== input.admin) await admin.end();
    await closePool();
    process.env.DATABASE_URL = originalUrl;
    await input.admin.query("UPDATE finnor_os.compute_plane_cutover SET state='preparing',activated_at=NULL,activated_release_sha=NULL,minimum_claim_epoch=1,accepted_job_epoch=1,enforce_known_job_types=false WHERE singleton=true");
  }
}

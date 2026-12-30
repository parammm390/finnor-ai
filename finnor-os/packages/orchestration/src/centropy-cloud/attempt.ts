import { createHash, createPublicKey, randomUUID } from "node:crypto";
import { z } from "zod";
import { canExerciseAuthorityTx } from "@finnor/authority";
import { withTenantTransaction, withTenantClientTransaction, reserveModelBudgetTx, markModelUsageUnknownTx,
  settleModelBudgetTx, withGovernedModelInvocation, outsideRequestRead } from "@finnor/db";
import type { TenantContext } from "@finnor/shared-types";
import { sha256 } from "../../../planning/src/canonical";
import { assertRecoveryOwner, recoveryOwnerFromEnvironment, reserveRecoveryEffect } from "../../../db/recovery-authority";
import { missionCutTx } from "../mission-compute";
import { admitMissionCompute } from "../compute-admission";
import { readComputeSource, readProductionCompute } from "./reader";
import { Scope, priceActual, pricesAt, verified, type ModelOption } from "./inputs";

const digest = z.string().regex(/^sha256:[a-f0-9]{64}$/);
const id = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._@/-]{0,119}$/);
export const AttemptGrant = z.strictObject({
  schema: z.literal("centropy.compute.attempt.v1"), scope: Scope, operationId: z.uuid(),
  routeId: id, provider: id, model: id, inputDigest: digest, pricebook: digest, assessment: digest,
  maxMicros: z.number().int().nonnegative(), maxTokens: z.number().int().positive(),
  expiresAt: z.number().int().positive(), purpose: z.literal("mission_investigation"),
});
const usage = z.strictObject({ inputTokens: z.number().int().min(0).max(2147483647),
  outputTokens: z.number().int().min(0).max(2147483647) });
type Work = Parameters<typeof missionCutTx>[2];
type Adapter = (call: Readonly<ModelOption & { signal: AbortSignal; operationId: string; payload: Uint8Array }>) =>
  Promise<{ status: "completed" | "failed"; model: string; usage: unknown; output: unknown }>;

/** One trusted server adapter = one physical attempt, without nested LLM
 * metering or transparent retries. A different key from the observer must
 * authorize these exact bytes. Never take an endpoint or adapter from a job.
 * Authority ends at inference. Provider output is data, never an action. */
export async function executeApprovedMeasurement<T>(ctx: TenantContext, work: Work, authorization: unknown,
  bytes: Uint8Array, signal: AbortSignal, invoke: Adapter, outputSchema: z.ZodType<T>) {
  const policyKey = process.env.FINNOR_MISSION_DISPATCH_PUBLIC_KEY;
  const observerKey = process.env.FINNOR_MISSION_OBSERVER_PUBLIC_KEY;
  const grant = verified(authorization,AttemptGrant,policyKey);
  if (!grant || !observerKey?.startsWith("-----BEGIN PUBLIC KEY-----") || !policyKey ||
      createPublicKey(policyKey).equals(createPublicKey(observerKey)) ||
      grant.scope.tenantId !== ctx.tenantId || grant.scope.principalId !== ctx.userId ||
      ctx.employeeId !== ctx.userId || ctx.role !== "owner" || grant.scope.workId !== work.workId ||
      grant.scope.objectiveLoopId !== work.objectiveLoopId || grant.scope.workInputId !== work.workInputId ||
      bytes.byteLength > 4 * 1024 * 1024) throw Error("MISSION_ATTEMPT_DENIED");
  const payload = Buffer.from(bytes);
  if (grant.inputDigest !== "sha256:"+createHash("sha256").update(payload).digest("hex"))
    throw Error("MISSION_PAYLOAD_CHANGED");
  signal.throwIfAborted();
  const recovery = recoveryOwnerFromEnvironment();
  if (!recovery) throw Error("MISSION_RECOVERY_AUTHORITY_UNAVAILABLE");
  await assertRecoveryOwner(recovery);
  const deadlineAt = Math.min(grant.expiresAt, Date.now()+60000);
  const ownerId = "mission:"+randomUUID(), tenantId = ctx.tenantId;
  return withGovernedModelInvocation({ tenantId, provider: grant.provider, model: grant.model, ownerId,
    requireGovernance:true, channel:"background", deadlineAt }, async capacity => {
    const admission = await withTenantTransaction(tenantId,{userId:ctx.userId},async (db,c) => {
      // Serialize all siblings on the controller's own resource counter,
      // even if they were quoted on different machines at the same time.
      const locked = await c.query(`SELECT id FROM finnor_os.work_objective_loops
        WHERE tenant_id=$1 AND work_id=$2 AND id=$3 AND state='continue' FOR UPDATE`,
        [tenantId,work.workId,work.objectiveLoopId]);
      if (locked.rowCount !== 1) throw Error("MISSION_CONTROLLER_UNAVAILABLE");
      await c.query("SELECT id FROM finnor_os.works WHERE tenant_id=$1 AND id=$2 FOR SHARE",[tenantId,work.workId]);
      const cut = await missionCutTx(db,ctx,work);
      const view = cut && await readProductionCompute(db,cut,true,ownerId);
      if (!view || !view.prices || sha256(view.scope) !== sha256(grant.scope) ||
        view.parent.evidenceVersions.assessment !== grant.assessment ||
        view.parent.evidenceVersions.pricebook !== grant.pricebook) throw Error("MISSION_STALE_ATTEMPT");
      const quote = admitMissionCompute(view.parent,view.frontier,view.budget);
      const option = view.models.get(grant.routeId);
      const rate = view.prices.models.find(p => p.provider===grant.provider && p.model===grant.model);
      if (!option || !rate || quote.selected !== grant.routeId || option.provider !== grant.provider ||
        option.model !== grant.model || option.upperMicros > grant.maxMicros ||
        option.inputTokens+option.outputTokens > grant.maxTokens || quote.latestSafeStart === null ||
        !await canExerciseAuthorityTx(ctx,{ operation:"query",capability:"query:mission_investigation",
          resource:{type:"external_organization",id:grant.scope.companyId},workId:work.workId,risk:"low" },c,true))
        throw Error("MISSION_ROUTE_DENIED");
      const last = await c.query(`SELECT id FROM finnor_os.llm_calls WHERE tenant_id=$1 AND detail->>'parent'=$2
        AND (trace_id=$3 OR detail->>'spendState'='HELD' OR detail->>'exceeded'='true') LIMIT 1`,
        [tenantId,work.objectiveLoopId,grant.operationId]);
      if (last.rowCount) throw Error("MISSION_REPLAY_OR_OUTSTANDING");
      const windowEnd = Math.min(view.parent.deadlineAt,view.prices.expiresAt,option.readyUntil);
      const end = Math.min(deadlineAt,windowEnd);
      const requiredMs = windowEnd-quote.latestSafeStart;
      const reservation = await reserveModelBudgetTx(c,{tenantId,provider:option.provider,model:option.model,
        traceId:grant.operationId,upperTokens:option.inputTokens+option.outputTokens,urgent:false,
        purpose:grant.purpose,parent:work.objectiveLoopId,deadlineAt:end});
      if (reservation.state !== "held" || reservation.envelope.cap === null ||
        reservation.envelope.nowMs + requiredMs >= end) throw Error("MISSION_BUDGET_UNAVAILABLE");
      const update = await c.query(`UPDATE finnor_os.work_objective_loops SET
          reserved_estimated_cost_micros=reserved_estimated_cost_micros+$4, query_count=query_count+1
        WHERE tenant_id=$1 AND work_id=$2 AND id=$3
          AND max_estimated_cost_micros-reserved_estimated_cost_micros >= $4 AND query_count<max_queries
          AND deadline_at>clock_timestamp() AND revision=$5 RETURNING id`,
        [tenantId,work.workId,work.objectiveLoopId,option.upperMicros,grant.scope.generation]);
      if (update.rowCount !== 1) throw Error("MISSION_BUDGET_EXHAUSTED");
      await c.query(`UPDATE finnor_os.llm_calls SET detail=detail || $3::jsonb WHERE tenant_id=$1 AND id=$2`,
        [tenantId,reservation.hold.id,{mission:{workId:work.workId,input:work.workInputId,authorized:sha256(grant),
          assessment:grant.assessment,pricebook:grant.pricebook,upperMicros:option.upperMicros,route:option.routeId}}]);
      signal.throwIfAborted();
      capacity.throwIfAborted();
      return { hold:reservation.hold, option, rate, end, requiredMs };
    });
    // The commit above is the linearization point. Never hold database locks
    // across network I/O. Unknown outcomes retain their charge across restarts.
    const { hold, option, rate, end, requiredMs } = admission;
    const combined = AbortSignal.any([signal,capacity,AbortSignal.timeout(Math.max(0,end-Date.now()))]);
    let entered = false;
    let throwAfter: string | undefined;
    let response: Awaited<ReturnType<Adapter>> | undefined;
    try {
      combined.throwIfAborted();
      // Fence independently of the application backup. A restored loop with
      // no local debit cannot buy the same observation under another row ID.
      await reserveRecoveryEffect(recovery,{
        tenantId,workId:work.workId,ownerType:"mission_compute",ownerKey:work.workInputId,
        operationKey:sha256([grant.scope.sourceDigest,grant.routeId,grant.inputDigest]),
        operationId:grant.operationId,invocationId:grant.operationId,attemptId:hold.id,requestHash:grant.inputDigest,
        provider:grant.provider,integrationId:null,targetKey:grant.model,
        providerIdempotencyKey:null,providerIdempotencyScope:null,providerIdempotencyExpiresAt:null,
      });
      // The independent write can take time. Reopen the authoritative cut
      // after it, including revocation, controller state and model withdrawal.
      const admitted = await withTenantTransaction(tenantId,{userId:ctx.userId,isolation:"repeatable read",readOnly:true},
        async (db,c) => {
          const cut = await missionCutTx(db,ctx,work);
          const view = cut && await readComputeSource(db,cut);
          if (!view || sha256(view.source) !== grant.assessment || sha256(view.scope) !== sha256(grant.scope) ||
            view.policy.frozen.length || view.budget.nowMs+requiredMs >= end ||
            sha256(pricesAt(view.budget.nowMs)) !== grant.pricebook ||
            process.env.FINNOR_MISSION_DISPATCH_PUBLIC_KEY !== policyKey) return false;
          const result = await c.query(`SELECT l.id FROM finnor_os.work_objective_loops l
            JOIN finnor_os.llm_calls h ON h.tenant_id=l.tenant_id AND h.id=$4 AND h.detail->>'parent'=l.id::text
            WHERE l.tenant_id=$1 AND l.work_id=$2 AND l.id=$3 AND l.state='continue' AND h.detail->>'spendState'='HELD'`,
            [tenantId,work.workId,work.objectiveLoopId,hold.id]);
          return result.rowCount === 1 && await canExerciseAuthorityTx(ctx,{operation:"query",
            capability:"query:mission_investigation",resource:{type:"external_organization",id:grant.scope.companyId},
            workId:work.workId,risk:"low"},c,false);
        });
      if (!admitted) throw Error("MISSION_AUTHORIZATION_CHANGED");
      combined.throwIfAborted();
      if (Date.now()+requiredMs >= end) throw Error("MISSION_DEADLINE");
      entered = true;
      response = await invoke(Object.freeze({ ...option,signal:combined,operationId:grant.operationId,payload }));
    } finally {
      await outsideRequestRead(() => withTenantClientTransaction(tenantId,{}, async c => {
        const counters = entered ? usage.safeParse(response?.usage).data : {inputTokens:0,outputTokens:0};
        if (!counters || entered && response?.model !== option.model) {
          await markModelUsageUnknownTx(c,hold,response?.status==="completed");
          if (response) throwAfter = "MISSION_USAGE_UNRESOLVED";
          return;
        }
        const micros = entered ? priceActual(rate,counters.inputTokens,counters.outputTokens) : 0;
        if (!Number.isSafeInteger(micros)) {
          await markModelUsageUnknownTx(c,hold,false);
          throwAfter = "MISSION_USAGE_UNRESOLVED";
          return;
        }
        const exceeded = counters.inputTokens > option.inputTokens || counters.outputTokens > option.outputTokens ||
          micros > option.upperMicros;
        await settleModelBudgetTx(c,hold,{...counters,costUsd:micros/1e6,
          status:response?.status === "completed" ? "completed" : "failed", returnedModel:response?.model});
        await c.query(`UPDATE finnor_os.llm_calls SET detail=detail || $3::jsonb WHERE tenant_id=$1 AND id=$2`,
          [tenantId,hold.id,{actualMicros:micros,exceeded}]);
        if (exceeded) throwAfter = "MISSION_USAGE_OVERRUN";
      }));
    }
    if (throwAfter) throw Error(throwAfter);
    combined.throwIfAborted();
    if (response.status !== "completed") throw Error("MISSION_MODEL_FAILED");
    // A correct receipt records a cost, not an entitlement to read a result.
    // Recheck after the potentially long call, before surfacing any content.
    const stillCurrent = await withTenantTransaction(tenantId,{userId:ctx.userId,isolation:"repeatable read",readOnly:true},async db => {
      const cut = await missionCutTx(db,ctx,work);
      const readback = cut && await readComputeSource(db,cut);
      return readback && sha256(readback.source) === grant.assessment && sha256(readback.scope) === sha256(grant.scope) &&
        readback.budget.nowMs < end && process.env.FINNOR_MISSION_DISPATCH_PUBLIC_KEY === policyKey;
    });
    if (!stillCurrent) throw Error("MISSION_RESULT_STALE");
    combined.throwIfAborted();
    const parsed = outputSchema.safeParse(response.output);
    if (!parsed.success) throw Error("MISSION_MODEL_OUTPUT_REJECTED");
    return { observation:parsed.data, receiptId:hold.id, executionAuthorityGranted:false as const };
  });
}

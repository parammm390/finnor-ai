import { z } from "zod";
import { canReadEmployeeWork, withTenantTransaction } from "@finnor/db";
import type { BusinessEffectRef, DurableObligation } from "@finnor/shared-types";
import { epistemicHash } from "../../epistemic-runtime/src/source-precedence";
import { requireProtectedAdapter } from "../../governed-execution/src/adapter-contract";
import { LedgerFault } from "../../governed-execution/src/protocol";
import { authorizeBeliefResources } from "../../private-equity/src/enterprise-beliefs";
import {
  governedScheduledDelegation, readEnterpriseDurableObligation, readEnterpriseDurableObligationExecutionHandoff,
} from "../../private-equity/src/enterprise-obligations";
import { ObligationOperationSchemas } from "../../private-equity/src/obligation-contracts";
import { NativeServiceIRSchema } from "../../private-equity/src/real-world-service/boundaries";
import { PeDomainError, type PeMutationContext } from "../../private-equity/src/types";

export * from "./execution";

const same = (a: unknown, b: unknown) => epistemicHash(a) === epistemicHash(b);
const withheld = { executionAuthorityGranted: false, automaticMutationRetry: false,
  settlementEstablished: false, resourceReleaseGranted: false, attributionGranted: false } as const;
const refused = Object.freeze({ ...withheld, status: "REFUSED", reason: "REVIEWED_STEP_UNAVAILABLE" } as const);
const digest = z.string().regex(/^[a-f0-9]{64}$/);
const version = z.string().regex(/^"[^"\r\n]{1,500}"$/);
const event = z.object({
  eventId: z.string().regex(/^s6-event:[a-f0-9]{64}$/), knowledgeAt: z.iso.datetime(), contentDigest: digest,
  type: z.string(), detail: z.record(z.string(), z.unknown()),
});
const originalWrite = z.object({
  issuer: z.object({
    tenantId: z.uuid(), principalId: z.uuid(), actorId: z.string().min(1).max(128),
    providerOrigin: z.string(), applicationAccountId: z.uuid(), validUntil: z.iso.datetime(),
  }),
  receipt: z.object({
    actorId: z.string(), applicationAccountId: z.uuid(), recordKey: z.string(),
    operationId: z.string(), beforeVersion: version, resultVersion: version,
    changesDigest: digest, appliedAt: z.iso.datetime(),
  }),
});
const history = z.array(z.object({ event })).max(512);
const record = z.object({
  applicationAccountId: z.uuid(), recordKey: z.string(), lastOperationId: z.string(), version,
  fields: z.record(z.string(), z.number().finite()),
}).strict();

// A scheduled command identifies an existing review. Possession of its references
// grants neither read access nor permission to schedule, resume or resend it.
async function resolveReview(ctx: PeMutationContext, workId: string, effect: BusinessEffectRef, approvalRef: string) {
  const { tenantId, userId } = ctx.auth;
  return withTenantTransaction(tenantId, { userId, readOnly: true }, async (db, client) => {
    if (!await canReadEmployeeWork(tenantId, workId, userId, db)) return;
    const { rows } = await client.query<{
      ref: DurableObligation["ref"]; execution: unknown; delegation: unknown; step_id: string;
      work_version: string; assigned: boolean; committed: boolean; cancelled: boolean; current_input: boolean; consumption: string; reservation: string;
    }>(`SELECT o.body->'ref' AS ref, s.payload->'execution' AS execution, s.payload->'delegation' AS delegation,
        w.updated_at::text AS work_version,
        (w.current_owner_id=u.id AND (w.assigned_to IS NULL OR w.assigned_to=u.id)
          AND w.status NOT IN ('cancelled','failed')) AS assigned,
        s.id AS step_id, s.effect_commit_at IS NOT NULL AS committed, st.status AS consumption, res.status AS reservation,
        s.execution_state='cancelled_before_effect' AS cancelled,
        i.id IS NOT DISTINCT FROM finnor_os.current_work_input_id(i.tenant_id,i.work_id) AS current_input
      FROM finnor_os.s6_obligation_origins o
      JOIN finnor_os.users u ON u.tenant_id=o.tenant_id AND u.id=o.principal_id AND u.status='active' AND u.role='owner'
      JOIN finnor_os.s5_consumptions co ON co.tenant_id=o.tenant_id AND co.consumption_id=o.consumption_id
        AND co.principal_id=u.id AND co.reservation_id=o.body#>>'{reservationRef,id}'
      JOIN finnor_os.s5_consumption_states st ON st.tenant_id=o.tenant_id AND st.consumption_id=o.consumption_id
        AND st.effect_ref->>'id'=o.effect_id::text AND st.effect_ref->>'contentDigest'=$5
      JOIN finnor_os.s5_reservations res ON res.tenant_id=o.tenant_id AND res.reservation_id=co.reservation_id
      JOIN finnor_os.work_inputs i ON i.tenant_id=o.tenant_id AND i.work_id=$3
        AND i.id::text=o.body#>>'{workLineage,workInputId}'
      JOIN finnor_os.works w ON w.tenant_id=i.tenant_id AND w.id=i.work_id
      JOIN finnor_os.domain_actions a ON a.tenant_id=o.tenant_id AND a.id=o.domain_action_id
        AND a.work_id=i.work_id AND a.initiated_by=u.id
      JOIN finnor_os.workflow_steps s ON s.tenant_id=o.tenant_id AND s.business_effect_id=o.effect_id
        AND s.domain_action_id=a.id AND s.step_type='execute_governed_obligation' AND s.protocol_version=3
      JOIN finnor_os.workflow_runs r ON r.tenant_id=s.tenant_id AND r.id=s.workflow_run_id AND r.work_id=i.work_id
      JOIN finnor_os.commands c ON c.tenant_id=r.tenant_id AND c.id=r.command_id AND c.business_effect_id=o.effect_id
        AND c.requested_by=u.id::text AND c.authorized_effect_hash=$5 AND c.payload=s.payload
      WHERE o.tenant_id=$1 AND o.principal_id=$2 AND o.effect_id=$4
        AND o.body#>>'{workLineage,workId}'=i.work_id::text AND s.payload->'obligationRef'=o.body->'ref'
        AND s.payload->>'schema'='finnor.s6.scheduled-delivery.v1' LIMIT 2`,
    [tenantId, userId, workId, effect.id, effect.semanticHash]);
    const row = rows[0];
    if (!row || rows.length !== 1) return;
    const execution = ObligationOperationSchemas["schedule-request"].safeParse(row.execution);
    if (!execution.success || epistemicHash(execution.data.authorization) !== approvalRef) return;
    const { request, authorization } = execution.data;
    const parsed = NativeServiceIRSchema.safeParse(request.ir);
    if (!parsed.success || request.ref.contentDigest !== epistemicHash(request.ir)
      || request.ref.id !== "request-ir:" + request.ref.contentDigest) return;
    const ir = parsed.data;
    const member = ir.members[0];
    if (ir.tenantId !== tenantId || ir.principalId !== userId || !same(ir.effectRef, effect)
      || !same(ir.obligationRef, row.ref) || !same(authorization.body.requestRef, request.ref)
      || !member || ir.members.length !== 1 || member.semantic.operation !== "SERVICE_TRANSITION_V1"
      || member.semantic.target.entityType !== "external_organization"
      || !version.safeParse(member.request.expectedVersion).success || typeof member.memberId !== "string"
      || Object.keys(member.request.changes).length !== 1) return;
    const rights = await authorizeBeliefResources(ctx, [
      { type: "work", id: workId }, { type: member.semantic.target.entityType, id: member.semantic.target.entityId },
    ], client);
    return { row, request, authorization, member, revision: rights.revision };
  });
}

/** Recover a previously scheduled single-member service change by reference.
 * approvalRef is the SHA-256 of the canonical stored signed grant. Only the
 * protocol-3 worker can dispatch. This boundary never creates a new command.
 * Only a verified, request-bound observation can establish an operational
 * prerequisite. Accounting, service acceptance and release stay separate. */
export async function dispatchReviewedStep(
  ctx: PeMutationContext, workId: string, intendedEffectRef: BusinessEffectRef, approvalRef: string, signal: AbortSignal,
) {
  signal.throwIfAborted();
  if (ctx.auth.role !== "owner" || (ctx.auth.employeeId ?? ctx.auth.userId) !== ctx.auth.userId || !z.uuid().safeParse(workId).success
    || !z.uuid().safeParse(intendedEffectRef?.id).success || intendedEffectRef.schemaVersion !== 1
    || !digest.safeParse(intendedEffectRef.semanticHash).success || !digest.safeParse(approvalRef).success) return refused;

  try {
    const load = () => resolveReview(ctx, workId, intendedEffectRef, approvalRef);
    const first = await load();
    if (!first) return refused;
    const { row, request, member, authorization } = first;
    const origin = await readEnterpriseDurableObligation(ctx, row.ref);
    const channel = origin.intervention.channels[0];
    if (!channel || origin.intervention.channels.length !== 1 || !same(channel.target, member.semantic.target)
      || !same(origin.effectRef, intendedEffectRef) || origin.workLineage?.workId !== workId
      || !same(row.delegation, governedScheduledDelegation(origin, request.ref))
      || !same(authorization.body.obligationRef, origin.ref)
      || (["mandateRef", "allocationRef", "consumptionRef", "resourceEnvelope", "effectRef", "tenantId",
        "principalId", "rightsRef"] as const).some(key => !same(authorization.body[key], origin[key]))
      || (["reservationRef", "consumptionRef", "allocationRef", "intervention", "preconditions", "resourceEnvelope",
        "deadline", "mandateRef", "rightsRef", "policyRef", "decisionRef", "interventionRef"] as const)
        .some(key => !same(request.ir[key], origin[key]))) return refused;
    signal.throwIfAborted();
    let handoff: Record<string, unknown> | undefined;
    try {
      ({ handoff } = await readEnterpriseDurableObligationExecutionHandoff(ctx, { obligationRef: origin.ref }));
    } catch (error) {
      // A lost transport mount is also an unavailable observer. Surface
      // unexpected programming and database errors to the caller.
      if (!(error instanceof LedgerFault || error instanceof SyntaxError
        || (error instanceof Error && "code" in error && ["ENOENT", "EACCES"].includes(String(error.code))))) throw error;
    }
    // Network I/O can outlast a transfer or revocation. Recheck the same
    // principal, company, Work and command before disclosing even a receipt ID.
    const current = await load();
    signal.throwIfAborted();
    if (!current || current.revision !== first.revision || current.row.step_id !== row.step_id
      || current.row.work_version !== row.work_version || current.row.assigned !== row.assigned
      || !same(current.row.delegation, row.delegation) || !same(current.row.execution, row.execution)) return refused;
    const retained = {
      ...withheld, status: "UNRESOLVED", responsibilityRetained: true, nextRole: "S6",
      deadlineAt: origin.deadline.businessPeriodEndAt, authorityExpiresAt: origin.deadline.authorityExpiresAt,
      effectRef: origin.effectRef, requestRef: request.ref, workInputId: origin.workLineage.workInputId,
      currentInput: current.row.current_input, reservationRef: origin.reservationRef, consumptionRef: origin.consumptionRef,
      nativeConsumption: current.row.consumption, nativeReservation: current.row.reservation,
      providerActor: null, requestResultVersion: null, servicePrerequisite: null,
      liability: { reservationRef: origin.reservationRef, consumptionRef: origin.consumptionRef,
        envelope: origin.resourceEnvelope, reservationState: current.row.reservation,
        owner: "S6", dueAt: origin.deadline.businessPeriodEndAt, releaseGranted: false },
    } as const;
    if (!handoff) return { ...retained, reason: "SIGNED_HISTORY_UNAVAILABLE" } as const;
    const parsed = history.safeParse(handoff.history);
    if (!parsed.success || !same(handoff.obligation, origin)
      || !same(handoff.executorContract, requireProtectedAdapter("CONDITIONAL_JSON_RECORD_V1")))
      return { ...retained, reason: "ORIGINAL_BINDING_UNPROVED" } as const;
    const events = parsed.data.map(row => row.event);
    const attempts = events.filter(e => e.type === "ATTEMPT");
    const attempt = attempts[0];
    if (!attempt) {
      if (row.cancelled && !row.committed && current.row.cancelled && !current.row.committed) return { ...withheld, status: "REFUSED", reason: "CANCELLED_BEFORE_EFFECT" } as const;
      return { ...retained, reason: "NO_CONFIRMED_ATTEMPT" } as const;
    }
    const intent = events.find(e => e.type === "INTENT")?.detail;
    const operationId = "effect-member:" + epistemicHash([origin.ref, request.ref, member.memberId]);
    if (!same(intent?.request, request) || !same(intent?.authorization, authorization.body)
      || attempts.length !== 1 || attempt.detail.operationId !== operationId || attempt.detail.memberId !== member.memberId
      || !same(attempt.detail.providerRequest, member.request) || !same(attempt.detail.requestRef, request.ref))
      return { ...retained, reason: "ORIGINAL_BINDING_UNPROVED" } as const;
    const attempted = { ...retained, attemptRef: attempt.eventId, attemptedAt: attempt.knowledgeAt, operationId };
    const observation = events.filter(e => e.type === "OBSERVATION").at(-1);
    const observed = record.safeParse(observation?.detail.observed);
    if (!observation || !observed.success
      || observation.detail.operationId !== operationId || observation.detail.memberId !== member.memberId
      || !same(observation.detail.requestRef, request.ref) || observed.data.lastOperationId !== operationId
      || observed.data.applicationAccountId !== member.request.applicationAccountId
      || observed.data.recordKey !== member.request.recordKey || observed.data.version === member.request.expectedVersion
      || !same(observed.data.fields, member.request.changes))
      return { ...attempted, reason: "EXACT_RECORD_UNPROVED" } as const;

    const snapshot = { ...attempted, observationRef: observation.eventId, evidenceDigest: observation.contentDigest,
      observedAt: observation.knowledgeAt, observedVersion: observed.data.version } as const;
    const proof = originalWrite.safeParse(observation.detail.originalWrite);
    const contract = "SIGNED_ORIGINAL_WRITE_AND_CURRENT_RECORD_V1";
    // Trust only the protected, ordered handoff verified by owner-transport.
    // A pre-upgrade VERIFIED label and an observation without its final event
    // are both insufficient. Never infer an actor from the caller's context.
    const verification = events.find(e => e.type === "VERIFICATION" && e.detail.status === "VERIFIED"
      && e.detail.observationContract === contract && same(e.detail.requestRef, request.ref)
      && same(e.detail.observationEventIds, [observation.eventId]));
    if (!proof.success || intent?.grantDigest !== approvalRef || events.indexOf(attempt) >= events.indexOf(observation)
      || observation.detail.observationContract !== contract
      || observation.detail.proofDigest !== epistemicHash(observation.detail.originalWrite))
      return { ...snapshot, reason: "ORIGINAL_REQUEST_ACTOR_AND_RESULT_VERSION_UNPROVED" } as const;
    const { issuer, receipt } = proof.data;
    if (issuer.tenantId !== ctx.auth.tenantId || issuer.principalId !== ctx.auth.userId
      || issuer.providerOrigin !== member.request.providerOrigin || issuer.actorId !== receipt.actorId
      || issuer.applicationAccountId !== observed.data.applicationAccountId
      || receipt.applicationAccountId !== issuer.applicationAccountId || receipt.recordKey !== observed.data.recordKey
      || receipt.operationId !== operationId || receipt.beforeVersion !== member.request.expectedVersion
      || receipt.resultVersion === receipt.beforeVersion || receipt.changesDigest !== epistemicHash(member.request.changes))
      return { ...snapshot, reason: "ORIGINAL_BINDING_UNPROVED" } as const;
    if (Date.now() >= Date.parse(issuer.validUntil)) return { ...snapshot, reason: "OBSERVATION_EXPIRED" } as const;
    if (receipt.resultVersion !== observed.data.version && observation.detail.status === "UNRESOLVED"
      && observation.detail.reason === "REQUEST_RESULT_VERSION_MISMATCH") {
      // Evidence of historical application survives a later overwrite. It
      // gives no present service, dispatch, release or accounting authority.
      return { ...snapshot, reason: "ORIGINAL_WRITE_SUPERSEDED", historicalApplication: {
        actorId: receipt.actorId, resultVersion: receipt.resultVersion, appliedAt: receipt.appliedAt,
        evidenceRef: observation.eventId, proofDigest: observation.detail.proofDigest,
      } } as const;
    }
    if (!verification || events.indexOf(verification) <= events.indexOf(observation)
      || observation.detail.status !== "MATCHED" || receipt.resultVersion !== observed.data.version)
      return { ...snapshot, reason: "ORIGINAL_REQUEST_ACTOR_AND_RESULT_VERSION_UNPROVED" } as const;
    const servicePrerequisite = current.row.current_input && current.row.assigned ? {
      target: member.semantic.target, operation: member.semantic.operation, changes: member.request.changes,
      providerOrigin: issuer.providerOrigin, applicationAccountId: issuer.applicationAccountId,
      recordKey: receipt.recordKey, beforeVersion: receipt.beforeVersion, resultVersion: receipt.resultVersion,
      observedAt: observation.knowledgeAt, expiresAt: issuer.validUntil, evidenceRef: observation.eventId,
      evidenceDigest: observation.contentDigest, serviceAcceptanceEstablished: false, financialCreditGranted: false,
    } : null;
    return { ...snapshot, status: "OBSERVED", reason: "ORIGINAL_WRITE_AND_CURRENT_RECORD_PROVED",
      verificationRef: verification.eventId, providerActor: receipt.actorId, requestResultVersion: receipt.resultVersion,
      appliedAt: receipt.appliedAt, expiresAt: issuer.validUntil, servicePrerequisite } as const;
  } catch (error) {
    if (error instanceof PeDomainError) return refused;
    throw error;
  }
}

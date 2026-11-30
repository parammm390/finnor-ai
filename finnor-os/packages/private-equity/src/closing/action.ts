import type { PoolClient } from "pg";
import type { BusinessEffectSet, ClosingSpec, ClosingStep, DomainAction, DraftAction } from "@finnor/shared-types";
import type { ConsequentialDispatchRequest } from "@finnor/tools";
import type { PeMutationContext } from "../types";
import { closingTx as tx } from "../owner-context";
import { capitalTx, resolveCapitalDrawBindingTx } from "../capital-formation/store";
import { capitalDigest, requireDisposableCapitalRuntime } from "../capital-formation/contracts";
import { ClosingError } from "./contracts";
import { closingCanonical } from "./compiler";
import { assertClosingCurrent, closingProfile, closingProgramme } from "./store";
import { originalClosingRequirement } from "../../../governed-execution/src/closing-provider";
import { bindClosingAllocationAttempt } from "../allocation-store";
import { refreshIndependentClosingCheck } from "./check-client";
import { validateEnterpriseAllocation } from "../enterprise-allocation";
import { closingOperationAction } from "./plan";

function resolveFinancingBinding(ctx: PeMutationContext, q: Awaited<ReturnType<typeof closingProgramme>>, step: ClosingStep,
  actionId: string, beforeEgressEffectId?: string) {
  const funding = q.spec.funding.find(f => f.key === step.requirementKey);
  if (q.spec.environment !== "DEVELOPMENT" || step.kind !== "DRAW_FUNDS"
      || funding?.sourceClass !== "DEBT_FACILITY" || !funding.capitalReference) {
    throw new ClosingError("CLOSING_FINANCING_ORIGINAL_FUNDING_REQUIRED");
  }
  const capitalReference = funding.capitalReference;
  requireDisposableCapitalRuntime();
  return capitalTx(ctx, c => resolveCapitalDrawBindingTx(ctx, {
    workId: q.work_id, workInputId: q.work_input_id, transactionId: q.transaction_id, beforeEgressEffectId,
    closingDraw: { programmeId: q.id, nodeKey: step.key, actionId },
  }, capitalReference, {
    legalEntityId: funding.money.entityId, currency: funding.money.currency,
    amount: funding.money.amount, providerEntityId: funding.providerEntityId, facilityDigest: funding.facilityDigest,
  }, c));
}

export async function persistClosingFinancingOrigin(c: PoolClient, action: DomainAction, effect: BusinessEffectSet) {
  const values = effect.delta.values;
  const link = (await c.query(
    `SELECT l.consumption_ref,p.spec,p.work_id,p.work_input_id,p.principal_id,co.body consumption
       FROM finnor_os.pe_closing_node_links l
       JOIN finnor_os.pe_closing_programmes p ON p.tenant_id=l.tenant_id AND p.id=l.programme_id
       JOIN finnor_os.s5_consumptions co ON co.tenant_id=l.tenant_id AND co.consumption_id=l.consumption_ref->>'id'
       WHERE l.tenant_id=$1 AND l.domain_action_id=$2 AND l.business_effect_id=$3 AND l.programme_id=$4
         AND l.node_key=$5 AND co.principal_id=p.principal_id`,
    [action.tenantId, action.id, effect.id, values.programmeId, values.nodeKey],
  )).rows[0];
  const spec = link?.spec as ClosingSpec | undefined;
  const step = spec?.steps.find(s => s.key === values.nodeKey);
  if (!link || !spec || !step?.allocationRef || !step.policyRef || !values.financingBinding
      || link.work_id !== action.workId || link.principal_id !== action.initiatedBy
      || closingOperationAction(spec, step) !== "financing_draw"
      || effect.operation.name !== "financing_draw" || effect.operation.class !== "external_side_effect"
      || !effect.operation.external || link.consumption.ref?.contentDigest !== link.consumption_ref.contentDigest
      || link.consumption.idempotencyKey !== `v3:${values.programmeId}:${values.nodeKey}`
      || link.consumption.certificateRef?.contentDigest !== step.allocationRef.contentDigest
      || link.consumption.policyRef?.contentDigest !== step.policyRef.contentDigest) {
    throw new ClosingError("CLOSING_FINANCING_ORIGINAL_EFFECT_AND_S5_REQUIRED");
  }
  const body = {
    schema: "finnor.s6.financing-obligation.v1", tenantId: action.tenantId, principalId: link.principal_id,
    workId: link.work_id, workInputId: link.work_input_id, domainActionId: action.id,
    effectRef: { id: effect.id, semanticHash: effect.semanticHash, schemaVersion: effect.schemaVersion },
    allocationRef: link.consumption.certificateRef, consumptionRef: link.consumption.ref,
    reservationRef: link.consumption.reservationRef, financingBinding: values.financingBinding,
    deadlineAt: spec.originalGrant.deadlineAt, closingSpecDigest: values.specDigest, executionAuthorityGranted: false,
  };
  const contentDigest = capitalDigest(body);
  const ref = { owner: "S6", id: `financing-obligation:${contentDigest}`, version: "1", contentDigest };
  await c.query(
    "INSERT INTO finnor_os.s6_obligation_origins(tenant_id,principal_id,obligation_id,consumption_id,effect_id,domain_action_id,input_digest,body) VALUES($1,$2,$3,$4,$5,$6,$7,$8::jsonb)",
    [action.tenantId, link.principal_id, ref.id, body.consumptionRef.id, effect.id, action.id, effect.semanticHash, JSON.stringify({ ...body, ref })],
  );
}

/** The receipt and execution authority exist now. Refresh the exact publication
 * cut here, not before the native executor has compiled its own close action. */
export async function prepareClosingPublication(ctx: PeMutationContext, domainActionId: string) {
  const link = await tx(ctx, async c => (await c.query(
    "SELECT programme_id FROM finnor_os.pe_closing_node_links WHERE tenant_id=$1 AND domain_action_id=$2 AND node_key='publish-close'",
    [ctx.auth.tenantId, domainActionId],
  )).rows[0], true);
  if (!link) throw new ClosingError("CLOSING_ORIGINAL_PUBLICATION_CHILD_REQUIRED");
  const q = await closingProgramme(ctx, link.programme_id);
  await assertClosingCurrent(ctx, q);
  if (q.publication_action_id !== domainActionId) throw new ClosingError("CLOSING_EXACT_PUBLICATION_ACTION_REQUIRED");
  const result = await refreshIndependentClosingCheck(ctx, q);
  if (!result.accepted) throw new ClosingError("CLOSING_CURRENT_INDEPENDENT_CONJUNCTION_REQUIRED");
}

export async function groundClosingOperation(ctx: PeMutationContext, action: DomainAction, draft: DraftAction) {
  const q = await closingProgramme(ctx, String(draft.payload.programmeId));
  await assertClosingCurrent(ctx, q);
  const step = q.spec.steps.find(s => s.key === draft.payload.nodeKey);
  if (!step || action.actionType !== closingOperationAction(q.spec, step) || q.work_id !== action.workId || q.transaction_id !== draft.payload.dealId
      || q.spec_digest !== draft.payload.specDigest || step.actor.principalId !== action.initiatedBy) {
    throw new ClosingError("CLOSING_ACTION_ORIGINAL_SPEC_WORK_AND_ACTOR_REQUIRED");
  }
  const profile = await closingProfile(ctx, q), provider = profile.providers.find(p => p.id === step.providerProfileId);
  if (!provider || !provider.allowedKinds.includes(step.kind as never)) throw new ClosingError("CLOSING_OPERATION_INTERFACE_UNAVAILABLE");
  const { credentialRef: _privateCredentialReference, ...publicProvider } = provider;
  return {
    ...draft.payload, workId: q.work_id, closingStep: step,
    closingRequirement: originalClosingRequirement(q.spec, step),
    closingProvider: publicProvider,
    originalGrant: q.spec.originalGrant,
    ...(action.actionType === "financing_draw" ? { financingBinding: await resolveFinancingBinding(ctx, q, step, action.id) } : {}),
  };
}

/** This is the ordinary worker's last adapter guard. The separate broker repeats
 * the original-spec, independent-readiness and physical-egress checks. */
export async function verifyClosingToolDispatch(ctx: PeMutationContext, effect: {
  id: string; semanticHash: string; delta: { values: Record<string, unknown> };
}, request: ConsequentialDispatchRequest) {
  const values = effect.delta.values;
  const q = await closingProgramme(ctx, String(values.programmeId));
  await assertClosingCurrent(ctx, q);
  const step = q.spec.steps.find(s => s.key === values.nodeKey);
  if (!step || request.toolName !== "execute_closing_provider_operation" || request.provider !== "finnor_closing_provider"
      || request.runtime.actorId !== step.actor.principalId || values.specDigest !== q.spec_digest
      || closingCanonical(values.closingStep) !== closingCanonical(step)
      || closingCanonical(values.closingRequirement) !== closingCanonical(originalClosingRequirement(q.spec, step))) {
    throw new ClosingError("CLOSING_CONCRETE_DISPATCH_DIFFERS_FROM_ORIGINAL_APPROVED_EFFECT");
  }
  const expected = {
    tenantId: q.tenant_id, programmeId: q.id, nodeKey: step.key,
    domainActionId: request.runtime.domainActionId, businessEffectId: effect.id, businessEffectHash: effect.semanticHash,
  };
  if (closingCanonical(request.input) !== closingCanonical(expected)) throw new ClosingError("CLOSING_CONCRETE_NATIVE_REFS_CHANGED");
  if (closingOperationAction(q.spec, step) === "financing_draw") {
    const actionId = request.runtime.domainActionId;
    if (!actionId || closingCanonical(values.financingBinding)
        !== closingCanonical(await resolveFinancingBinding(ctx, q, step, actionId, effect.id))) {
      throw new ClosingError("CLOSING_FINANCING_APPROVED_BINDING_CHANGED");
    }
  }
  const readReadiness = () => tx(ctx, async c => {
    const l = (await c.query("SELECT * FROM finnor_os.pe_closing_node_links WHERE tenant_id=$1 AND programme_id=$2 AND node_key=$3", [q.tenant_id, q.id, step.key])).rows[0];
    if (!l || l.business_effect_id !== effect.id || l.domain_action_id !== request.runtime.domainActionId
        || !l.consumption_ref) {
      throw new ClosingError("CLOSING_CURRENT_INDEPENDENT_READINESS_AND_NATIVE_S5_BINDING_REQUIRED");
    }
    const check = (await c.query("SELECT c.body,c.valid_until,c.observation_basis_digest,finnor_os.pe_closing_execution_basis_digest($1,$2,$3) current_basis FROM finnor_os.pe_closing_programmes p JOIN finnor_os.pe_closing_checks c ON c.tenant_id=p.tenant_id AND c.programme_id=p.id AND c.id=p.last_check_id AND c.spec_digest=p.spec_digest WHERE p.tenant_id=$1 AND p.id=$2 AND p.spec_digest=$4", [q.tenant_id, q.id, effect.id, q.spec_digest])).rows[0];
    return { link: l, ready: Boolean(check && new Date(check.valid_until).getTime() > Date.now()
      && check.observation_basis_digest === check.current_basis && check.body.readyOperationKeys.includes(step.key)) };
  }, true);
  let readiness = await readReadiness();
  if (!readiness.ready) {
    // Preparation and approval can outlive the controller's receipt. Spend only
    // an original finite read, with no lock held across the independent service.
    // The fresh observation must still satisfy every final dispatch predicate.
    await refreshIndependentClosingCheck(ctx, q);
    await assertClosingCurrent(ctx, q);
    readiness = await readReadiness();
  }
  if (!readiness.ready) throw new ClosingError("CLOSING_CURRENT_INDEPENDENT_READINESS_AND_NATIVE_S5_BINDING_REQUIRED");
  const link = readiness.link;
  const strip = (r: { owner: string; id: string; version: string; contentDigest: string }) =>
    ({ owner: r.owner, id: r.id, version: r.version, contentDigest: r.contentDigest });
  if (!step.allocationRef) throw new ClosingError("CLOSING_ORIGINAL_S5_ALLOCATION_REQUIRED");
  if ((await validateEnterpriseAllocation(ctx, strip(step.allocationRef))).status !== "CURRENT") {
    throw new ClosingError("CLOSING_S5_CURRENT_EGRESS_CLEARANCE_REQUIRED");
  }
  await bindClosingAllocationAttempt(ctx, {
    allocationRef: strip(step.allocationRef), consumptionRef: strip(link.consumption_ref),
    programmeId: q.id, nodeKey: step.key, effectId: effect.id,
  });
}

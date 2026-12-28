import { assertCurrentEmployeeWorkOwnerTx, transactionDb, WorkControlAuthorizationError } from '@finnor/db';
import { validateExactControlApprovalsTx } from '@finnor/authority';
import type { AllocationCertificate, AllocationClearingInput, AllocationReservation, CanonicalAllocationProblem,
  ExperimentRef } from '@finnor/shared-types';
import type { PoolClient } from 'pg';
import type { SelectionBasis, SelectionV1 } from '../../shared-types/src/selection-v1';
import type { PeMutationContext } from '../../private-equity/src/types';
import { allocationAuthorityRequest, mandateReservationPrefix, persistAllocationExperience, readAllocationSnapshot,
  readStoredFiniteAllocationWithConsumptions, withMandateConsumptionFence, withS5PortfolioTransaction } from '../../private-equity/src/allocation-store';
import { validateBeliefViewPin } from '../../private-equity/src/enterprise-beliefs';
import { clearEnterprisePortfolio, constrainEnterpriseAllocationSelection, validateEnterpriseAllocation } from '../../private-equity/src/enterprise-allocation';
import { prepareEnterpriseContingentHandoff, readEnterpriseCurrentContingentPolicies } from '../../private-equity/src/enterprise-control';
import { readEnterpriseDurableObligationPreparation } from '../../private-equity/src/enterprise-obligations';
import { resolveEnterpriseInterventionModelForControl } from '../../private-equity/src/enterprise-interventions';
import { immutableControl, parseEconomicMandate } from '../../epistemic-runtime/src/control-contracts';
import { AllocationContractError, allocationQuantity, prepareS5Experience, sameAllocationRef } from '../../epistemic-runtime/src/allocation-contracts';
import { certifyMandateSelection, compareMandatePermissions, produceMandateAllocation, verifyMandateSelection } from '../../epistemic-runtime/src/mandate-allocation';
import { epistemicHash } from '../../epistemic-runtime/src/source-precedence';

type Instruction = Pick<SelectionBasis, 'workId' | 'inputId' | 'loopId' | 'revision' | 'mandateDigest'>;
type Cut = Pick<SelectionBasis, 'cutDigest'>;
type Opportunities = Cut & Pick<SelectionBasis, 'setDigest'>;

// Server dependency only. The owner must lock and rebuild the reviewed common
// disclosure scope, dated company grants, commitments and admitted budget on
// this transaction. Never accept a basis, digest assertion or reader from HTTP.
export type SelectionContext = PeMutationContext & {
  readSelectionBasisTx?: (client: PoolClient, refs: Instruction & Opportunities, signal: AbortSignal) =>
    Promise<SelectionBasis | null>;
  /** Resolve the exact review from native custody, under lock. No HTTP injection. */
  readMandateReviewTx?: (client: PoolClient, planDigest: string, signal: AbortSignal) => Promise<MandateReview | null>;
};

const denied = () => new AllocationContractError('PERMITTED_CONTEXT_UNAVAILABLE', 'Selection unavailable');
const stale = () => new AllocationContractError('STALE_INPUT', 'Selection inputs are no longer current');

async function currentInputs(ctx: SelectionContext, client: PoolClient, mandate: Instruction, cut: Cut,
  set: Opportunities, signal: AbortSignal, own?: AllocationReservation) {
  signal.throwIfAborted();
  if (!ctx.readSelectionBasisTx || cut.cutDigest !== set.cutDigest) throw denied();
  const { tenantId, userId } = ctx.auth;
  if (ctx.auth.employeeId && ctx.auth.employeeId !== userId) throw denied();
  const { workId, inputId, loopId, revision, mandateDigest } = mandate;
  const { cutDigest, setDigest } = set;
  try {
    await assertCurrentEmployeeWorkOwnerTx(transactionDb(client), tenantId, workId, userId);
  } catch (error) {
    if (error instanceof WorkControlAuthorizationError) throw denied();
    throw error;
  }
  // The Work owner's NO KEY UPDATE lock permits a concurrent FK insert.
  // Upgrade before (in a separate statement from) reading the active input
  // so an intake already in flight is visible on this READ COMMITTED cut.
  await client.query('SELECT id FROM finnor_os.works WHERE tenant_id=$1 AND id=$2 FOR UPDATE', [tenantId, workId]);
  const work = await client.query(`SELECT l.deadline_at FROM finnor_os.works w
    JOIN finnor_os.work_objective_loops l ON l.tenant_id=w.tenant_id AND l.work_id=w.id
    WHERE w.tenant_id=$1 AND w.id=$2
    AND w.execution_model='objective' AND w.status='executing' AND l.id=$3 AND l.revision=$4
    AND l.state IN ('continue','waiting') AND l.deadline_at>clock_timestamp() AND l.cancelled_at IS NULL
    AND $5::uuid=finnor_os.current_work_input_id(w.tenant_id,w.id) FOR SHARE OF l`,
  [tenantId, workId, loopId, revision, inputId]);
  if (work.rowCount !== 1) throw denied();
  const refs = { workId, inputId, loopId, revision, mandateDigest, cutDigest, setDigest };
  const authorized = await ctx.readSelectionBasisTx(client, Object.freeze(refs), signal);
  if (!authorized || authorized.tenantId !== tenantId || authorized.principalId !== userId ||
      !Object.entries(refs).every(([key, value]) => authorized[key as keyof typeof refs] === value)) throw denied();
  const basis = structuredClone(authorized);
  if (Date.parse(basis.expiresAt) > new Date(work.rows[0].deadline_at).getTime()) throw stale();
  let snapshot = await readAllocationSnapshot(ctx, client);
  if (own) {
    // Compare the original cut with exactly our new envelope removed. A
    // concurrent reservation or source update must still invalidate the plan.
    const held = snapshot.outstanding.filter(o => sameAllocationRef(o.reservationRef, own.ref));
    if (held.length !== 1 || !sameAllocationRef(held[0]!.envelopes, own.envelopes) ||
      !sameAllocationRef(held[0]!.certificateRef, own.certificateRef) || held[0]!.status !== own.status) throw stale();
    const before = { resources: snapshot.resources, outstanding: snapshot.outstanding.filter(o => o !== held[0]) };
    snapshot = { ...before, snapshotDigest: epistemicHash(before) };
  }
  if (snapshot.snapshotDigest !== basis.snapshotDigest) throw stale();
  for (const resource of snapshot.resources) {
    if (!resource.beliefPins.length) throw denied();
    for (const pin of resource.beliefPins) {
      if ((await validateBeliefViewPin(ctx, { ...pin, principalId: userId }, client,
        { recordExperience: false })).status !== 'CURRENT') throw stale();
    }
  }
  signal.throwIfAborted();
  if (Date.now() >= Date.parse(basis.expiresAt)) throw stale();
  return { basis, snapshot };
}

/** Compute outside the reservation lock. Nothing here issues a reservation,
 * an approval, a progress event or authority to dispatch. */
export async function selectMandatePlan(ctx: SelectionContext, mandate: Instruction, cut: Cut, set: Opportunities,
  signal: AbortSignal): Promise<SelectionV1> {
  signal.throwIfAborted();
  if (!ctx.readSelectionBasisTx) throw denied();
  const load = (client: PoolClient) => currentInputs(ctx, client, mandate, cut, set, signal);
  const { basis, snapshot } = await withS5PortfolioTransaction(ctx, load);
  const now = Date.now(), start = performance.now();
  const budget = Math.min(basis.budget.milliseconds, Date.parse(basis.expiresAt) - now);
  // Reserve part of the admitted interval for independent verification.
  const claim = produceMandateAllocation(basis, snapshot, now, signal, start + budget / 2);
  const stopped = () => signal.aborted || performance.now() >= start + budget;
  let result: SelectionV1;
  try {
    result = certifyMandateSelection(basis, snapshot, claim, now, stopped);
  } catch (error) {
    if (!(error instanceof AllocationContractError) || error.code !== 'LIMIT_EXCEEDED' || !stopped()) throw error;
    signal.throwIfAborted();
    result = certifyMandateSelection(basis, snapshot, { basisDigest: claim.basisDigest, termination: 'TIME_LIMIT',
      evaluatedSubsets: 0, incumbent: null, runnerUp: null }, now);
  }
  signal.throwIfAborted();
  const fresh = await withS5PortfolioTransaction(ctx, load);
  if (Date.now() >= Date.parse(result.expiresAt) || epistemicHash(fresh.basis) !== result.basisDigest) throw stale();
  return result;
}

/** Separate admitted comparison. Return no simulated plan, authority or unreviewed company row. */
export async function assessMandatePermissions(ctx: SelectionContext, mandate: Instruction, cut: Cut, set: Opportunities,
  signal: AbortSignal) {
  const load = (client: PoolClient) => currentInputs(ctx, client, mandate, cut, set, signal);
  const { basis, snapshot } = await withS5PortfolioTransaction(ctx, load);
  const report = compareMandatePermissions(basis, snapshot, Date.now(), signal);
  const latest = await withS5PortfolioTransaction(ctx, load);
  if (Date.now() >= Date.parse(report.expiresAt) || epistemicHash(latest.basis) !== report.basisDigest) throw stale();
  return report;
}

/** Use only inside the owner's tenant transaction. Locks must remain held
 * through the owner's conditional write. Never treat a prior read as a permit. */
export async function revalidateMandatePlanTx(ctx: SelectionContext, client: PoolClient, mandate: Instruction,
  cut: Cut, set: Opportunities, plan: SelectionV1, signal: AbortSignal): Promise<SelectionV1> {
  return withS5PortfolioTransaction(ctx, async locked => {
    const { basis, snapshot } = await currentInputs(ctx, locked, mandate, cut, set, signal);
    if (epistemicHash(basis) !== plan.basisDigest) throw stale();
    const deadline = performance.now() + basis.budget.milliseconds;
    const verified = verifyMandateSelection(basis, snapshot, plan, Date.now(), () => signal.aborted || performance.now() >= deadline);
    signal.throwIfAborted();
    if (Date.now() >= Date.parse(verified.expiresAt)) throw stale();
    return verified;
  }, client);
}

// S6 assigns its own native effect UUID later. Bind the reviewed intent to
// the exact S4 origin, root action (including doses), model and destination.
export interface SelectionEffect {
  policyRef: ExperimentRef;
  modelRef: ExperimentRef;
  nodeId: string;
  actionDigest: string;
  entityId: string;
}
export interface MandateReview {
  reviewId: string;
  planDigest: string;
  expiresAt: string;
  effect: SelectionEffect;
  request: AllocationClearingInput;
  approvalDecisionIds: string[];
}
export interface SelectionHandoff {
  planDigest: string;
  bindingDigest: string;
  allocationRef: ExperimentRef;
  reservationRef: ExperimentRef;
  effect: SelectionEffect;
  expiresAt: string;
  executionAuthorityGranted: false;
}
type Scope = Instruction & Opportunities;

async function reviewedTx(ctx: SelectionContext, client: PoolClient, refs: Scope, plan: SelectionV1,
  signal: AbortSignal, own?: AllocationReservation) {
  const { basis, snapshot } = await currentInputs(ctx, client, refs, refs, refs, signal, own);
  if (epistemicHash(basis) !== plan.basisDigest) throw stale();
  const end = performance.now() + basis.budget.milliseconds;
  const verified = verifyMandateSelection(basis, snapshot, plan, Date.now(), () => signal.aborted || performance.now() >= end);
  const row = await ctx.readMandateReviewTx?.(client, verified.planDigest, signal);
  signal.throwIfAborted();
  if (!row || row.planDigest !== verified.planDigest || !row.reviewId || row.reviewId.length > 128 ||
      !(Date.now() < Date.parse(row.expiresAt) && Date.parse(row.expiresAt) <= Date.parse(verified.expiresAt))) throw denied();
  const { effect, request, approvalDecisionIds, reviewId, expiresAt } = structuredClone(row);
  if (!Array.isArray(approvalDecisionIds) || approvalDecisionIds.length > 128 ||
      new Set(approvalDecisionIds).size !== approvalDecisionIds.length) throw denied();
  const winner = verified.incumbent, slot = winner?.slots[0];
  const job = basis.jobs.find(j => j.origin === slot?.origin);
  // No authority to convert a union of slots into separate non-atomic
  // reservations, reserve cash via a crew grant, or dispatch a later branch.
  if (basis.blockedMinor === undefined || !job?.additionalCostMinor || !job.ownerCalendar || !job.requiredSigners) throw denied();
  if (!winner || winner.slots.length !== 1 || !slot || slot.start !== 0 || !job || job.reservationId ||
    job.entityId !== effect.entityId || job.ownerId !== ctx.auth.userId || slot.origin !== effect.policyRef.id ||
    winner.capitalMinor !== '0' || winner.commonMinor !== '0' || winner.variableMinor !== '0' ||
    winner.additionalCostMinor.some(v => v !== '0') || request.policyRefs.length !== 1 ||
    !sameAllocationRef(request.policyRefs[0], effect.policyRef) || verified.status !== 'EXACT') throw denied();
  const m = parseEconomicMandate(request.mandate, { operatingProfit: true });
  if (m.ref.contentDigest !== refs.mandateDigest || m.utility.unit !== basis.currency || m.rightsRef !== basis.rightsRef ||
      !sameAllocationRef(m.horizon, basis.horizon) || m.tenantId !== basis.tenantId || m.principalId !== basis.principalId ||
      Date.parse(m.knowledgeAt) > Date.parse(basis.knowledgeAt)) throw denied();
  const exact = constrainEnterpriseAllocationSelection(ctx, request, [slot.origin]);
  const binding = { schema: 'finnor.selection-review.v1', tenantId: basis.tenantId, principalId: basis.principalId,
    workId: refs.workId, inputId: refs.inputId, loopId: refs.loopId, revision: refs.revision, mandateDigest: refs.mandateDigest,
    cutDigest: refs.cutDigest, setDigest: refs.setDigest, snapshotDigest: basis.snapshotDigest, rightsRef: basis.rightsRef,
    basisDigest: verified.basisDigest, planDigest: verified.planDigest, originRevision: job.revision, slot, effect,
    reviewId, expiresAt, requestDigest: epistemicHash(exact), approvalDecisionIds,
    requiredSigners: job.requiredSigners.map(s => s.principalId).sort() };
  const bindingDigest = epistemicHash(binding);
  const input = { ...exact, idempotencyKey: mandateReservationPrefix + bindingDigest };
  const controlBinding = { proposalId: reviewId, proposalDigest: verified.planDigest, dependencyDigest: verified.basisDigest,
    requestDigest: epistemicHash({ effect, requestDigest: binding.requestDigest }), expiresAt };
  return { binding, bindingDigest, input, controlBinding, m, winner, worlds: verified.worlds, resourceId: basis.resourceId };
}

type Reviewed = Awaited<ReturnType<typeof reviewedTx>>;

function exactAuthority(review: Reviewed, problem: CanonicalAllocationProblem, certificate: AllocationCertificate) {
  const { binding, winner, worlds, resourceId } = review;
  const { effect, slot } = binding;
  const policy = problem.policies[0], check = certificate.check;
  const node = policy?.nodes.find(n => n.id === effect.nodeId);
  const action = policy?.problem.actions.find(a => a.id === node?.actionId);
  const matchesMinor = (v: string, cents: string) => {
    const q = allocationQuantity(v);
    return q.n * 100n === BigInt(cents) * q.d;
  };
  const envelope = check.envelopes[0];
  if (!policy || policy.exactProfile || problem.policies.length !== 1 || !sameAllocationRef(policy.ref, effect.policyRef) ||
    !sameAllocationRef(effect.modelRef, policy.bindings.modelRef) || policy.rootNodeId !== node?.id ||
    node.period !== slot.start || action?.kind !== 'INTERVENE' || epistemicHash(action) !== effect.actionDigest ||
    problem.snapshotDigest !== binding.snapshotDigest || problem.mandate.ref.contentDigest !== binding.mandateDigest ||
    certificate.rightsRef !== binding.rightsRef || !sameAllocationRef(check.selectedPolicyIds, [slot.origin]) ||
    !check.feasible || check.objective === null || !matchesMinor(check.objective, winner.worstMinor) ||
    check.scenarioValues.length !== worlds.length || !worlds.every((id, i) => check.scenarioValues.some(v =>
      v.scenarioId === id && matchesMinor(v.value, winner.byWorldMinor[i]!))) ||
    check.envelopes.length !== 1 || !envelope || envelope.resourceId !== resourceId || envelope.unit !== 'crew' ||
    envelope.kind !== 'OCCUPANCY' || !sameAllocationRef(envelope.horizon, review.m.horizon) ||
    envelope.quantities.length !== review.m.horizon.periods + 1 ||
    !envelope.quantities.every((v, i) => v === (i >= slot.start && i < slot.endExclusive ? '1' : '0') &&
      v === envelope.minimumQuantities[i])) throw denied();
  return { authorityRequest: { ...allocationAuthorityRequest(problem.resources, check), controlBinding: review.controlBinding },
    approvalDecisionIds: binding.approvalDecisionIds };
}

async function checkApprovals(ctx: SelectionContext, client: PoolClient, review: Reviewed,
  exact: ReturnType<typeof exactAuthority>) {
  const accepted = await validateExactControlApprovalsTx(ctx.auth, exact.authorityRequest, exact.approvalDecisionIds, client);
  const signers = review.binding.requiredSigners;
  if (signers.length) {
    const rows = await client.query(`SELECT DISTINCT employee_id FROM finnor_os.authority_decisions
      WHERE tenant_id=$1 AND id=ANY($2::uuid[])`, [ctx.auth.tenantId, accepted.approvalDecisionIds]);
    const confirmed = new Set(rows.rows.map(r => r.employee_id));
    if (signers.some(s => !confirmed.has(s))) throw denied();
  }
}

function checkClock(review: Reviewed, signal: AbortSignal) {
  signal.throwIfAborted();
  if (!(Date.now() < Date.parse(review.binding.expiresAt))) throw stale();
}

async function readHandoffTx(ctx: SelectionContext, client: PoolClient, refs: Scope, plan: SelectionV1,
  allocationRef: ExperimentRef, signal: AbortSignal) {
  const { problem, certificate, reservation, consumptions } =
    await readStoredFiniteAllocationWithConsumptions(ctx, allocationRef, client);
  if (!reservation || reservation.revocationReason || !['RESERVED','CONSUMPTION_PENDING'].includes(reservation.status)) throw stale();
  const review = await reviewedTx(ctx, client, refs, plan, signal, reservation);
  if (consumptions.some(u => u.status !== 'INTENDED_PENDING_S6' || u.effectRef)) throw stale();
  if (reservation.idempotencyKey !== review.input.idempotencyKey ||
      reservation.requestDigest !== epistemicHash(review.input)) throw stale();
  await checkApprovals(ctx, client, review, exactAuthority(review, problem, certificate));
  if ((await validateEnterpriseAllocation(ctx, allocationRef, client)).status !== 'CURRENT') throw stale();
  checkClock(review, signal);
  const handoff: SelectionHandoff = { planDigest: plan.planDigest, bindingDigest: review.bindingDigest,
    allocationRef: certificate.ref, reservationRef: reservation.ref, effect: review.binding.effect,
    expiresAt: review.binding.expiresAt, executionAuthorityGranted: false };
  return { handoff, reservation, review, consumptions };
}

async function checkedDestination(ctx: SelectionContext, effect: SelectionEffect) {
  const model = await resolveEnterpriseInterventionModelForControl(ctx, effect.modelRef);
  const target = { entityType: 'external_organization', entityId: effect.entityId };
  if (!sameAllocationRef(model.request.roots, [target]) ||
      model.request.exposures.some(e => !sameAllocationRef(e.root, target))) throw denied();
  return target;
}

/** Persist an owner-verified reference independently of S5 clearing. On a
 * lost reply, resolve the exact retained reservation and recheck live rights. */
export async function reserveMandatePlan(ctx: SelectionContext, scope: Scope, selection: SelectionV1,
  signal: AbortSignal): Promise<SelectionHandoff> {
  const { refs, plan } = structuredClone({ refs: scope, plan: selection });
  if (!ctx.readMandateReviewTx) throw denied();
  const prepared = await withS5PortfolioTransaction(ctx, async c => {
    const old = (await c.query(`SELECT body->'detail'->'certificateRef' AS ref FROM finnor_os.s5_experience
      WHERE tenant_id=$1 AND principal_id=$2 AND body->>'revisionRef'=$3 AND body->>'type'='REVISION' LIMIT 2`,
    [ctx.auth.tenantId, ctx.auth.userId, 'mandate-selection:' + plan.planDigest])).rows;
    if (old.length > 1) throw stale();
    if (old.length) return { prior: (await readHandoffTx(ctx, c, refs, plan, old[0].ref, signal)).handoff };
    const review = await reviewedTx(ctx, c, refs, plan, signal);
    await persistAllocationExperience(ctx, [prepareS5Experience(review.m, 'CANDIDATE', 'selection:' + plan.planDigest,
      { binding: review.binding, reservesCapital: false, executionAuthorityGranted: false })], c);
    checkClock(review, signal);
    return { review };
  });
  if (prepared.prior) return immutableControl(prepared.prior);
  const initial = prepared.review;
  await checkedDestination(ctx, initial.binding.effect);
  checkClock(initial, signal);
  const result = await clearEnterprisePortfolio(ctx, initial.input, async (c, problem, certificate) => {
    const current = await reviewedTx(ctx, c, refs, plan, signal);
    if (initial.bindingDigest !== current.bindingDigest) throw stale();
    const exact = exactAuthority(current, problem, certificate);
    const policies = await readEnterpriseCurrentContingentPolicies(ctx, [current.binding.effect.policyRef], c,
      { recordExperience: false });
    if (!sameAllocationRef(policies[0]?.ref, problem.policies[0]?.ref)) throw stale();
    if (current.binding.requiredSigners.length) await checkApprovals(ctx, c, current, exact);
    await persistAllocationExperience(ctx, [prepareS5Experience(current.m, 'REVISION', 'mandate-selection:' + plan.planDigest,
      { binding: current.binding, certificateRef: certificate.ref, executionAuthorityGranted: false },
      [certificate.ref.id], 'H0')], c);
    checkClock(current, signal);
    return exact;
  });
  if (!result.reservation || !result.certificate || result.status !== 'FEASIBLE')
    throw new AllocationContractError(result.status === 'INFEASIBLE' ? 'STALE_INPUT' :
      result.status === 'SEARCH_EXHAUSTED' ? 'LIMIT_EXCEEDED' : result.status === 'STALE_INPUT' ? 'STALE_INPUT' :
      'INVALID_CANDIDATE', 'Selection did not clear under the S5 owner: ' + result.status);
  const ref = result.certificate.ref;
  return withS5PortfolioTransaction(ctx, async c => immutableControl((await readHandoffTx(ctx, c, refs, plan, ref, signal)).handoff));
}

/** The existing S4 owner prepares an intervention, S5 records at most one
 * intent and S6 independently reads its original preimages. No dispatch. */
export async function prepareMandateIntent(ctx: SelectionContext, scope: Scope, selection: SelectionV1,
  receipt: SelectionHandoff, requested: SelectionEffect, signal: AbortSignal) {
  const { refs, plan, held, effect } = structuredClone({ refs: scope, plan: selection, held: receipt, effect: requested });
  if (!sameAllocationRef(held.effect, effect)) throw denied();
  const current = async (c: PoolClient) => {
    const state = await readHandoffTx(ctx, c, refs, plan, held.allocationRef, signal);
    if (!sameAllocationRef(state.handoff, held)) throw denied();
    return state;
  };
  const { reservation, review } = await withS5PortfolioTransaction(ctx, current);
  const { allocationRef } = held;
  const target = await checkedDestination(ctx, effect);
  const input = { allocationRef, policyRef: effect.policyRef, decision: { knowledgeAt: reservation.createdAt,
    period: 0, actionHistory: [], observations: [], rightsRef: review.binding.rightsRef, obligations: [], allocationRefs: [allocationRef] } };
  const prepared = await withMandateConsumptionFence(ctx, async (c, r, use) => {
    if (!sameAllocationRef(r.ref, held.reservationRef) || !sameAllocationRef(use.policyRef, effect.policyRef) ||
      use.nodeId !== effect.nodeId || !use.idempotencyKey.startsWith('s4-handoff:') ||
      use.requestDigest !== epistemicHash({ ...input, idempotencyKey: use.idempotencyKey })) throw denied();
    const checked = await current(c);
    return checked.handoff.expiresAt;
  }, scoped => prepareEnterpriseContingentHandoff(scoped, input));
  if (!prepared.preparationRef || !prepared.consumptionRef) throw stale();
  const native = { preparationRef: prepared.preparationRef, consumptionRef: prepared.consumptionRef, allocationRef };
  const checked = await readEnterpriseDurableObligationPreparation(ctx, native);
  if (checked.node.id !== effect.nodeId || !sameAllocationRef(checked.handoff.intervention.targets, [target]) ||
    !sameAllocationRef(checked.reservation.ref, held.reservationRef)) throw denied();
  const intent = { ...native, reservationRef: held.reservationRef, bindingDigest: held.bindingDigest,
    interventionRef: checked.handoff.interventionRef, status: 'INTENDED_PENDING_S6' as const,
    executionAuthorityGranted: false as const };
  return withS5PortfolioTransaction(ctx, async c => {
    const state = await current(c);
    const prior = await recordedIntent(ctx, c, intent);
    if (!prior) await persistAllocationExperience(ctx, [prepareS5Experience(state.review.m, 'REVISION',
      'mandate-intent:' + intent.consumptionRef.id, { intent }, [intent.consumptionRef.id], 'H0')], c);
    checkClock(state.review, signal);
    return immutableControl(intent);
  });
}

type MandateIntent = Awaited<ReturnType<typeof prepareMandateIntent>>;

async function recordedIntent(ctx: SelectionContext, c: PoolClient, intent: MandateIntent) {
  const { rows } = await c.query(`SELECT body->'detail' AS detail FROM finnor_os.s5_experience
    WHERE tenant_id=$1 AND principal_id=$2 AND body->>'revisionRef'=$3 AND body->>'type'='REVISION' LIMIT 2`,
  [ctx.auth.tenantId, ctx.auth.userId, 'mandate-intent:' + intent.consumptionRef.id]);
  if (rows.length > 1 || (rows.length && !sameAllocationRef(rows[0].detail, { intent }))) throw denied();
  return rows.length === 1;
}

/** S6 calls on its own transaction immediately before the native effect join.
 * The review is a precondition only. S6 still owns approval and dispatch. */
export async function revalidateMandateIntentTx(ctx: SelectionContext, client: PoolClient, scope: Scope,
  selection: SelectionV1, receipt: SelectionHandoff, intent: MandateIntent, signal: AbortSignal) {
  const snapshot = structuredClone({ scope, selection, receipt, intent });
  return withS5PortfolioTransaction(ctx, async c => {
    const { scope, selection, receipt, intent } = snapshot;
    if (intent.bindingDigest !== receipt.bindingDigest || !sameAllocationRef(intent.allocationRef, receipt.allocationRef) ||
        !sameAllocationRef(intent.reservationRef, receipt.reservationRef) || !await recordedIntent(ctx, c, intent)) throw denied();
    const state = await readHandoffTx(ctx, c, scope, selection, receipt.allocationRef, signal);
    const use = state.consumptions[0];
    if (!sameAllocationRef(state.handoff, receipt) || state.consumptions.length !== 1 || !use ||
      !sameAllocationRef(use.ref, intent.consumptionRef) || !sameAllocationRef(use.reservationRef, receipt.reservationRef) ||
      !sameAllocationRef(use.policyRef, receipt.effect.policyRef) || use.nodeId !== receipt.effect.nodeId ||
      state.reservation.status !== 'CONSUMPTION_PENDING') throw stale();
    checkClock(state.review, signal);
    return immutableControl({ workId: scope.workId, workInputId: scope.inputId, revision: scope.revision,
      interventionRef: intent.interventionRef, executionAuthorityGranted: false as const });
  }, client);
}

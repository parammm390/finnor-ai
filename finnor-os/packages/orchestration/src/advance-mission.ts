import { isDeepStrictEqual as same } from "node:util";
import { and, eq, sql } from "drizzle-orm";
import { lockCurrentAuthorityTx } from "../../authority/src/index";
import { lockTenantMaterialCutTx, transactionClient, transitionWorkTx, withTenant, type Db } from "../../db/index";
import { workObjectiveLoops, workObjectiveSteps } from "../../db/schema";
import { appendMandateRevisionTx, mandateHeadTx } from "../../db/mandate-revisions";
import type { TenantContext } from "../../shared-types/src/index";
import type { MandateRevision, MissionDecision, MissionInspection } from "../../shared-types/src/mission-ports";
import type { ObjectiveSuccessVerification } from "../../shared-types/src/objectives";
import { duty, emptyMeasures, inspectMissionTx, type MissionLoop } from "./mandate-progress";
import { draftInvestigationMethod, stressBundle } from "./mandate-research";
import type { PeWorldStateResult } from "../../shared-types/src/operational-queries";
import { capacityProposal } from "./mission-capacity";
import { revisePolicy, restriction } from "./mission-policy";
import { challengeCount, productionProposal } from "./strategy-production";
import { availableHeadroom, chooseInvestigation, investigatePricing, challengeStrategies, proposeStrategies, proposeFromRead } from "./mandate-strategy";
import { objectiveConditionHash, parseObjectiveSuccessCondition } from "./objective-success";

type Wake = (db: Db, loop: MissionLoop, runAt: Date, correlationId?: string) => Promise<boolean>;
type Step = typeof workObjectiveSteps.$inferSelect;

function reviewDuty(r: MandateRevision, loop: MissionLoop, now: Date) {
  // Budget the remaining calendar, leaving room for event-driven replanning.
  const close = r.mandate.period ? Date.parse(r.mandate.period.endAt) : Infinity;
  const horizon = close > +now ? Math.min(close, +loop.deadlineAt) : +loop.deadlineAt;
  const remaining = Math.max(1, loop.maxSteps - loop.stepCount - 6);
  const interval = Math.max(86_400_000, Math.ceil((horizon - +now) / remaining));
  const obligations = (r.mandate.basis?.commitments ?? []).map(c => Date.parse(c.dueAt)).filter(date => date > +now);
  const expiry = r.proposals.flatMap(p => p.production ? [Date.parse(p.production.expires)] : p.expiresAt ? [Date.parse(p.expiresAt)] : []);
  const dueAt = new Date(Math.min(horizon, +now + interval, ...obligations, ...expiry));
  if (r.capacity?.choice === "permission")
    return duty("review", r.capacity.rationale, r.mandate.root, dueAt);
  const reason = r.unknowns[0] ?? (r.measures.gap !== "0" ? "additional independently attributable profit or a revised feasible plan"
    : "current independent evidence at the accepted close");
  return duty("review", "Obtain " + reason + ". Recheck earlier if evidence changes.", r.mandate.root, dueAt);
}

async function verifiedTx(db: Db, loop: MissionLoop, inspection: MissionInspection): Promise<ObjectiveSuccessVerification | null> {
  const { current, finance } = inspection;
  const m = current.mandate, result = finance?.reconciliation;
  const condition = parseObjectiveSuccessCondition(loop.successCondition);
  if (!result || !current.source || current.unknowns.length || current.measures.gap !== "0" ||
      !m.period || Date.parse(result.asOf) !== Date.parse(m.period.endAt) || Date.now() < Date.parse(m.period.endAt) ||
      result.fieldGate.status !== "CLOSED" || !result.fieldGate.targetMetAtLowerBound ||
      condition.criteria.length !== 3 || condition.economic?.workInputId !== m.workInputId ||
      condition.mode !== "all" || condition.statement !== m.wording || !same(condition.economic.intent, m.intent) ||
      condition.economic.ledgerVersion !== result.version ||
      condition.criteria[0]?.kind !== "no_open_execution" || condition.criteria[1]?.kind !== "all_objective_effects_verified" ||
      condition.criteria[1].minimumCount !== 0 || condition.criteria[2]?.kind !== "manual_verification") return null;
  // This lane issues only scoped reads. Never clear another executor's outstanding
  // approval, reconciliation, or attempted effect with a finance assessment.
  const open = await transactionClient(db).query(`
    SELECT 1 FROM finnor_os.domain_actions WHERE tenant_id=$1 AND work_id=$2
    UNION ALL SELECT 1 FROM finnor_os.workforce_assignments WHERE tenant_id=$1 AND work_id=$2
      AND state IN ('queued','claimed','running','waiting') LIMIT 1`, [loop.tenantId, loop.workId]);
  if (open.rowCount) return null;
  return { version: 1, checkedAt: new Date().toISOString(), conditionHash: objectiveConditionHash(condition), state: "verified",
    evidence: [], queryExecutionIds: [], results: condition.criteria.map((c, index) => ({
      index, kind: c.kind, satisfied: true, basis: index === 2
        ? "Current independent field assessment reached the original target after incremental costs."
        : "No open action or assignment in this read-only objective.",
      evidenceRefs: index === 2 ? [{ type: "s7_field_assessment", id: current.source!.assessment.id }] : [],
      ...(index === 2 ? { observed: { source: current.source, netProfit: current.measures.netProfit } } : {}),
    })) };
}

async function lockedLoop(db: Db, tenantId: string, workId: string) {
  await lockTenantMaterialCutTx(db, tenantId);
  const [loop] = await db.select().from(workObjectiveLoops).where(and(eq(workObjectiveLoops.tenantId, tenantId),
    eq(workObjectiveLoops.workId, workId))).for("no key update");
  const { rows: [work] } = await transactionClient(db).query(`SELECT coalesce(current_owner_id,created_by) AS owner, status
    FROM finnor_os.works WHERE tenant_id=$1 AND id=$2 FOR NO KEY UPDATE`, [tenantId, workId]);
  return { loop, work };
}

/** Called after native claimStep, before model selection. The only fall-through
 * is an eligible native query or a scoped assignment review. All other turns consume the claimed
 * step and commit the next duty with its delivery. */
export async function advanceMission(ctx: TenantContext, claimed: MissionLoop, step: Step, wake: Wake,
  signal?: AbortSignal): Promise<MissionDecision> {
  return withTenant(ctx.tenantId, async db => {
    const { loop, work } = await lockedLoop(db, ctx.tenantId, claimed.workId);
    if (!loop || loop.id !== claimed.id || loop.revision !== claimed.revision || loop.state !== "continue" ||
        work?.owner !== ctx.userId || loop.leaseOwner !== claimed.leaseOwner || !loop.leaseUntil || loop.leaseUntil <= new Date())
      return { outcome: loop?.state === "cancelled" ? "cancelled" : "blocked" };
    const client = transactionClient(db);
    await lockCurrentAuthorityTx(ctx, client);
    const head = await mandateHeadTx(client, ctx.tenantId, loop.workId, true);
    if (!head || head.current.generation !== loop.revision || head.current.mandate.loopId !== loop.id)
      throw new Error("Missing accepted mandate revision");
    const prior = head.current;
    const inspect = await inspectMissionTx(client, ctx, prior);
    const { current: r, profile, readable } = inspect;
    const now = new Date(), root = r.mandate.root;
    const changed = prior.evidenceDigest !== r.evidenceDigest;
    const verification = await verifiedTx(db, loop, inspect);
    const disproved = prior.event === "read" && prior.readId && prior.next.kind === "review"
      ? prior.proposals.find(p => p.production?.contradictedBy === prior.readId)?.production : undefined;
    let outcome: "completed" | "continue" | "waiting" | "blocked" = "continue";
    const stage = changed ? "observe" : prior.next.kind;
    if (changed && prior.next.kind !== "observe") {
      // Discard any plan prepared under an obsolete material snapshot. An
      // in-flight node is fenced separately at its own claim and finish.
      await client.query(`UPDATE finnor_os.work_plan_revisions p SET status='superseded'
        WHERE tenant_id=$1 AND work_id=$2 AND objective_loop_id=$3 AND status='active'
          AND NOT EXISTS (SELECT 1 FROM finnor_os.work_objective_steps s
            WHERE s.tenant_id=p.tenant_id AND s.plan_revision_id=p.id AND s.execution_role='node' AND s.completed_at IS NULL)`,
      [loop.tenantId, loop.workId, loop.id]);
    }
    signal?.throwIfAborted();
    if (verification) {
      outcome = "completed";
      r.event = "verified";
      r.uncovered = "0";
      r.selected = [];
      r.proposals = [];
      r.bindingConstraint = null;
      delete r.stress;
      delete r.method;
      r.next = duty("complete", verification.results[2]!.basis, root, null);
      r.pending = [];
    } else if (stage === "observe") {
      r.event = prior.source && !r.source ? "withdrawn" : "observed";
      const disputed = prior.event === "withdrawn" || Boolean(prior.source && !same(prior.source, r.source));
      const reversal = prior.capacity && prior.capacity.choice !== r.capacity?.choice;
      if (disputed || reversal) {
        r.incident = { version: 1, reason: disputed ? "disputed" : "evidence_changed",
          stepId: step.id, generation: loop.revision, evidenceDigest: prior.evidenceDigest };
        r.pending = [duty("recover", "Recheck outstanding commitments under the changed evidence.", root, now),
          duty("learn", "Identify which assumption invalidated the decision.", root, now),
          duty("invent", "Find an independent alternative that preserves the fallback.", root, now),
          ...prior.pending.filter(d => !["recover","learn","invent"].includes(d.kind))];
      }
      r.selected = [];
      r.proposals = [];
      delete r.stress;
      delete r.method;
      r.uncovered = r.measures.gap;
      r.bindingConstraint = r.unknowns[0] ?? null;
      if (changed || prior.ownerId !== ctx.userId) {
        r.readId = null;
        delete r.decisionRead;
      }
      r.next = duty("propose", "Compare independently testable improvements against the remaining gap.", root, now);
    } else if (stage === "review" && inspect.operations && disproved?.threshold &&
        disproved.observedLimit !== undefined && !disproved.reconsideredAfter) {
      // Retain the failed hypothesis and its paid attempt. Re-solve once
      // under the measured cap, then send the survivor through the ordinary
      // challenge, policy, worker eligibility and budget checks.
      const { threshold, observedLimit } = disproved;
      const limits = new Map(disproved.shortfalls?.map(s => [s.sku,s.observed]) ?? [[threshold.sku, observedLimit]]);
      const stock = inspect.operations.stock.map(s => ({ ...s, free: Math.min(limits.get(s.sku) ?? s.free,s.free) }));
      const revised = productionProposal({ ...inspect.operations, stock }, r.mandate, +now,
        availableHeadroom(r.mandate), 32768, disproved.contradictedBy);
      if (revised && revised.projectedNet !== "0") r.proposals.push(revised);
      r.event = "proposed";
      r.next = duty("challenge", "Compare the remaining orders and the prior fallback after the count.", root, now);
    } else if (stage === "propose") {
      r.event = "proposed";
      r.proposals = proposeStrategies(profile, r.readId, r.research,
        inspect.operations && { data: inspect.operations, mandate: r.mandate, now: +now });
      if (r.capacity) r.proposals.push(capacityProposal(r.capacity));
      r.next = duty("challenge", "Challenge displacement, overlap, liquidity and the comparison basis.", root, now);
    } else if (stage === "challenge") {
      r.event = "challenged";
      Object.assign(r, challengeStrategies(r.mandate, r.proposals, r.measures.gap, r.unknowns, r.policy));
      r.stress = stressBundle(r.proposals, r.selected, r.measures.gap);
      if (r.uncovered !== "0" && r.bindingConstraint && r.evidenceDigest)
        r.method = draftInvestigationMethod(r.mandate.workInputId, r.bindingConstraint, r.evidenceDigest,
          r.proposals.find(p => p.production?.missingInput)?.production?.missingInput);
      const choice = chooseInvestigation(r.measures.gap, r.proposals, r.selected);
      if (readable && root && loop.queryCount < loop.maxQueries && loop.stepCount + 2 < loop.maxSteps &&
          loop.reservedEstimatedCostMicros < loop.maxEstimatedCostMicros && choice.kind === "investigate") {
        const first = choice.proposal;
        r.next = { ...duty("investigate", first
          ? first.production ? "Check the required opening stock against current company counts."
            : "Reconcile the " + first.activity + " cohort with the accepted fund and its dated obligations."
          : "Read the accepted business record for a costed eligible population.", root, now),
          ...(first && { activity: first.activity, proposalKey: first.key }) };
      } else {
        outcome = "waiting";
        r.next = reviewDuty(r, loop, now);
      }
      const deferred = r.pending[0];
      if (deferred && ["recover", "learn", "invent"].includes(deferred.kind) && root && readable) {
        // The investigation remains owned while each independent check runs.
        if (!r.pending.some(d => d.kind === r.next.kind)) r.pending.push(r.next);
        r.next = r.pending.shift()!;
        outcome = "continue";
      }
    } else if (stage === "investigate" && root && readable && loop.queryCount < loop.maxQueries) {
      return { outcome: "dispatch", review: null, activity: prior.next.activity, request: { intent: "pe_world_state", root }, evidenceDigest: r.evidenceDigest! };
    } else if (stage === "recover" || stage === "learn" || stage === "invent") {
      if (readable && root && loop.stepCount < loop.maxSteps && loop.reservedEstimatedCostMicros < loop.maxEstimatedCostMicros)
        return { outcome: "dispatch", review: stage, request: { intent: "pe_world_state", root }, evidenceDigest: r.evidenceDigest! };
      r.pending = [r.next, ...r.pending];
      r.next = reviewDuty(r, loop, now);
      outcome = "waiting";
    } else {
      r.event = "review";
      const deferred = r.pending[0];
      if (deferred && ["recover", "learn", "invent"].includes(deferred.kind) && root && readable &&
          loop.stepCount < loop.maxSteps && loop.reservedEstimatedCostMicros < loop.maxEstimatedCostMicros) {
        r.next = { ...r.pending.shift()!, dueAt: now.toISOString() };
      } else {
        outcome = "waiting";
        r.next = reviewDuty(r, loop, now);
      }
    }
    if (loop.stepCount >= loop.maxSteps && !verification) {
      outcome = "blocked";
      r.next = duty("review", "Controller step budget exhausted. Preserve the original duty for review.", root, null);
    }
    r.revision++;
    r.observedAt = now.toISOString();
    const nextRunAt = r.next.dueAt ? new Date(r.next.dueAt) : null;
    await appendMandateRevisionTx(client, r, true);
    const [done] = await db.update(workObjectiveSteps).set({
      phase: "finished", executionState: "completed", completedAt: now, iterationOutcome: outcome,
      inspection: { version: 1, mandateRevision: r.revision, source: r.source, unknowns: r.unknowns },
      inspectionHash: r.evidenceDigest, decisionReason: r.next.reason, observation: { event: r.event, mandateRevision: r.revision },
      progressMade: changed || outcome !== "waiting", scheduledFor: nextRunAt, successVerification: verification,
    }).where(and(eq(workObjectiveSteps.tenantId, loop.tenantId), eq(workObjectiveSteps.id, step.id),
      eq(workObjectiveSteps.objectiveLoopId, loop.id), eq(workObjectiveSteps.objectiveRevision, loop.revision),
      sql`${workObjectiveSteps.completedAt} IS NULL`)).returning({ id: workObjectiveSteps.id });
    if (!done) throw new Error("Mandate step superseded");
    const [saved] = await db.update(workObjectiveLoops).set({
      state: outcome, reason: r.next.reason, nextStep: r.next.kind, nextRunAt,
      leaseOwner: null, leaseUntil: null, updatedAt: now, completedAt: verification ? now : null,
      successVerifiedAt: verification ? now : null, successVerification: verification,
      lastObservation: { version: 1, mandateRevision: r.revision, event: r.event },
    }).where(and(eq(workObjectiveLoops.tenantId, loop.tenantId), eq(workObjectiveLoops.id, loop.id),
      sql`${workObjectiveLoops.leaseUntil}>clock_timestamp() AND ${workObjectiveLoops.deadlineAt}>clock_timestamp()`)).returning();
    if (!saved) throw new Error("Mandate lease or controller deadline elapsed");
    await transitionWorkTx(db, loop.tenantId, loop.workId, outcome === "continue" ? "executing" : outcome,
      "objective_iteration_finished", { objectiveLoopId: loop.id, objectiveStepId: step.id, outcome, mandateRevision: r.revision },
      verification ? { finalOutcome: { kind: "objective", objectiveLoopId: loop.id, successVerification: verification } } : {});
    if (nextRunAt) await wake(db, saved, nextRunAt, loop.workId);
    signal?.throwIfAborted();
    return { outcome };
  }, ctx.userId);
}

export async function recordMissionChildTx(db: Db, loop: MissionLoop, step: Step, readId: string | null, result?: PeWorldStateResult) {
  const client = transactionClient(db);
  const { rows: [work] } = await client.query(`SELECT coalesce(current_owner_id,created_by) AS owner FROM finnor_os.works
    WHERE tenant_id=$1 AND id=$2 FOR NO KEY UPDATE`, [loop.tenantId,loop.workId]);
  const head = await mandateHeadTx(client, loop.tenantId, loop.workId, true);
  if (!head || head.current.generation !== loop.revision || head.current.next.kind !== "investigate")
    throw new Error("Stale investigation");
  const r = head.current, now = new Date(), root = r.mandate.root;
  if (head.dirty || work.owner !== r.ownerId || r.proposals.some(p => (p.production && Date.parse(p.production.expires) <= +now) || (p.expiresAt && Date.parse(p.expiresAt) <= +now))) {
    if (step.planRevisionId) await client.query(`UPDATE finnor_os.work_plan_revisions SET status='superseded'
      WHERE tenant_id=$1 AND work_id=$2 AND id=$3 AND status='active'`, [loop.tenantId, loop.workId, step.planRevisionId]);
    await appendMandateRevisionTx(client, { ...r, event: "observed", ownerId: work.owner, source: null,
      measures: emptyMeasures(r.mandate.intent.target), proposals: [], selected: [], readId: null, decisionRead: undefined, capacity: undefined, research: [],
      evidenceDigest: null, observedAt: now.toISOString(), revision: r.revision+1,
      next: duty("observe", "Recheck changed evidence before using the previous result.", root, now) });
    return;
  }
  const { rows: [read] } = readId ? await client.query(`SELECT q.id FROM finnor_os.work_query_executions q
    JOIN finnor_os.works w ON w.tenant_id=q.tenant_id AND w.id=q.work_id
    WHERE q.tenant_id=$1 AND q.work_id=$2 AND q.id=$3 AND q.status='succeeded'
      AND q.intent='pe_world_state' AND q.request->'root'=$4::jsonb AND q.work_input_id=$10 AND q.row_count=1
      AND q.execution_key=$5 AND coalesce(w.current_owner_id,w.created_by)=$6
      AND q.result_summary->'root'=$4::jsonb AND q.result_summary->>'truncated'='false'
      AND q.result_summary->>'returned'='1'
      AND EXISTS (SELECT 1 FROM finnor_os.work_objective_steps s
        JOIN finnor_os.work_mandate_attempts m ON m.tenant_id=s.tenant_id AND m.step_id=s.id AND m.work_id=s.work_id
          AND m.generation=s.objective_revision AND m.revision=$11 AND m.evidence_digest=$12 AND m.plan_id=s.plan_revision_id
          AND m.node_id=s.plan_node_id AND m.policy_epoch=$13
        WHERE s.tenant_id=q.tenant_id AND s.work_id=q.work_id AND s.id=$7 AND s.query_execution_id=q.id
          AND s.objective_loop_id=$8 AND s.objective_revision=$9 AND s.completed_at IS NOT NULL)`,
    [loop.tenantId, loop.workId, readId, JSON.stringify(root),
      `objective:${loop.id}:revision:${loop.revision}:step:${step.stepNumber}:decision-query`, r.ownerId, step.id, loop.id, loop.revision, r.mandate.workInputId,
      r.revision, r.evidenceDigest, r.policy?.epoch ?? 1]) : { rows: [] };
  const success = Boolean(read && !head.dirty && result?.execution?.id === readId &&
    result?.execution?.workId === loop.workId && result.execution.workInputId === r.mandate.workInputId &&
    result.execution.status === "succeeded" && same(result.root, root));
  if (success && result && readId) {
    // Turn actual readback into a testable alternative. Rechallenge the
    // entire bundle without giving the new hypothesis any forecast credit.
    const observed = proposeFromRead(result, readId);
    if (r.next.activity && r.next.proposalKey) {
      const proposal = r.proposals.find(p => p.key === r.next.proposalKey && r.selected.includes(p.key));
      if (!proposal || proposal.activity !== r.next.activity || restriction(r.next.activity, r.mandate.basis?.reservedDecisions, r.policy))
        throw new Error("Unbound proposal read");
      let observation = observed.experiment;
      if (proposal.production && r.mandate.basis) {
        const comparison = proposal.production;
        // The same paid read may disprove several inputs, including
        // one needed only on refusal. Carry every measured cap forward.
        const needs = comparison.requiredStock ?? (comparison.threshold ? [comparison.threshold] : []);
        const shortfalls = [];
        let supported = 0;
        for (const {sku,units} of needs) {
          const count = challengeCount(comparison, r.mandate.basis.companyId, result, r.mandate.acceptedAt, r.research, { sku,units });
          if (count?.status === "short") shortfalls.push({ sku,units,observed:count.limit });
          if (count?.status === "supported") supported++;
        }
        if (shortfalls.length) {
          comparison.contradictedBy = readId;
          comparison.shortfalls = shortfalls;
          comparison.observedLimit = shortfalls[0]!.observed;
        }
        observation = shortfalls.length ? "A separate count contradicts a required balance. Withdraw the schedule and reconsider the fallback."
          : supported && supported === needs.length ? "Separate counts support the required opening balances. Delivery and margin remain unverified."
          : "Opening balances are not fully confirmed. " + proposal.experiment;
      }
      r.decisionRead = { activity: r.next.activity, proposalKey: r.next.proposalKey, stepId: step.id, executionId: readId,
        policyEpoch: r.policy?.epoch ?? 1, observed: observation, pricing: investigatePricing(proposal, result) };
    }
    const proposals = [...r.proposals.filter(p => !p.key.startsWith("read/")), observed];
    Object.assign(r, challengeStrategies(r.mandate, proposals, r.measures.gap, r.unknowns, r.policy));
    r.stress = stressBundle(r.proposals, r.selected, r.measures.gap);
  }
  if (step.planRevisionId) await client.query(`UPDATE finnor_os.work_plan_revisions SET status=$4 WHERE
    tenant_id=$1 AND work_id=$2 AND id=$3 AND status='active'`,
    [loop.tenantId, loop.workId, step.planRevisionId, success ? "superseded" : "failed"]);
  if (!success) {
    delete r.decisionRead;
    r.incident = { version: 1, reason: "read_failed", stepId: step.id, generation: loop.revision, evidenceDigest: r.evidenceDigest };
  }
  const review = duty("review", "Check the investigation against the original mandate.", root, now);
  await appendMandateRevisionTx(client, { ...r, event: success ? "read" : "failure", revision: r.revision + 1,
    observedAt: now.toISOString(), readId: success ? read.id : null,
    next: success ? review : duty("recover", "Inspect the failed assignment before any retry.", root, now),
    pending: success ? [] : [duty("learn", "Review the failed approach and retain its cost.", root, now),
      duty("invent", "Find an alternative source or comparison method.", root, now), review, r.next] });
}

export async function recordMissionControlTx(db: Db, loop: MissionLoop, actorId: string,
  command: "interrupt" | "cancel" | "continue" | "redirect", redirectInputId?: string) {
  const client = transactionClient(db);
  const head = await mandateHeadTx(client, loop.tenantId, loop.workId, true);
  if (!head) throw new Error("Missing mandate origin");
  const r = head.current;
  const stopped = loop.state === "blocked" || command === "cancel";
  if (command === "redirect") {
    const { rows: [input] } = await client.query(`SELECT instruction_text FROM finnor_os.work_inputs
      WHERE tenant_id=$1 AND work_id=$2 AND id=$3 AND created_by=$4`, [loop.tenantId,loop.workId,redirectInputId,actorId]);
    if (!input) throw new Error("Missing authenticated mandate instruction");
    // Pre-policy revisions already have an authenticated acceptance. Its
    // restrictions also apply to the first redirect after migration.
    const priorPolicy = r.policy ?? revisePolicy(undefined, r.mandate.workInputId, r.mandate.wording, true);
    r.policy = revisePolicy(priorPolicy, redirectInputId!, input.instruction_text);
    // Do not reactivate an old selection through a deferred investigation.
    r.pending = r.pending.filter(d => !d.activity || !restriction(d.activity,r.mandate.basis?.reservedDecisions,r.policy));
  }
  await client.query(`UPDATE finnor_os.workforce_assignments SET state='cancelled',completed_at=now(),
    lease_owner=NULL,lease_until=NULL,updated_at=now()
    WHERE tenant_id=$1 AND work_id=$2 AND objective_loop_id=$3 AND objective_revision<$4
      AND node_kind IN ('query','check') AND state IN ('queued','claimed','running','waiting')`,
    [loop.tenantId,loop.workId,loop.id,loop.revision]);
  if (head.dirty || r.ownerId !== actorId || command === "redirect") {
    r.uncovered = r.mandate.intent.target;
    delete r.decisionRead;
    delete r.capacity;
    r.source = null;
    r.measures = emptyMeasures(r.mandate.intent.target);
    r.proposals = []; r.selected = []; r.research = []; r.readId = null;
    delete r.stress;
    delete r.method;
  }
  // An instruction changes the scheduling generation. The original
  // observations remain in history and cannot authorize this generation.
  r.readId = null;
  delete r.decisionRead;
  await appendMandateRevisionTx(client, { ...r, event: command, ownerId: actorId, observedAt: new Date().toISOString(),
    generation: loop.revision, revision: r.revision + 1, evidenceDigest: null,
    next: duty(stopped ? command === "cancel" ? "cancelled" : "paused" : "observe",
      loop.reason!, r.mandate.root, stopped ? null : new Date()) });
}

/** A changed source outranks an unrelated timer, including after close. */
export async function recoverMissionSignals(tenantId: string, wake: Wake) {
  const ids = await withTenant(tenantId, async db => (await transactionClient(db).query(`
    SELECT l.work_id FROM finnor_os.work_mandate_watches w JOIN finnor_os.work_objective_loops l USING(tenant_id,work_id)
    WHERE w.tenant_id=$1 AND w.dirty AND l.state IN ('waiting','completed') ORDER BY l.updated_at,l.id LIMIT 100`, [tenantId])).rows);
  let count = 0;
  for (const { work_id: workId } of ids) {
    const changed = await withTenant(tenantId, async db => {
      const { loop, work } = await lockedLoop(db, tenantId, workId);
      if (!loop || !["waiting", "completed"].includes(loop.state) || !work?.owner) return false;
      const client = transactionClient(db);
      const { rows: [principal] } = await client.query(`SELECT id FROM finnor_os.users
        WHERE tenant_id=$1 AND id=$2 AND status='active' AND role='owner' FOR SHARE`, [tenantId, work.owner]);
      const ctx: TenantContext = { tenantId, role: "owner", userId: work.owner, employeeId: work.owner };
      if (principal) await lockCurrentAuthorityTx(ctx, client);
      const head = await mandateHeadTx(client, tenantId, workId, true);
      if (!head?.dirty) return false;
      const r = head.current;
      // Tenant-wide authority and profile revisions may be immaterial to
      // this mandate. Do not spend a step or withdraw a valid claim for a hint.
      if (principal && r.ownerId === work.owner) {
        const fresh = await inspectMissionTx(client, ctx, r);
        const unchanged = loop.state === "completed"
          ? same(fresh.current.source, r.source) && Boolean(await verifiedTx(db, loop, fresh))
          : fresh.evidenceDigest === r.evidenceDigest;
        if (unchanged) {
          await client.query("UPDATE finnor_os.work_mandate_watches SET dirty=false WHERE tenant_id=$1 AND work_id=$2", [tenantId,workId]);
          return false;
        }
      }
      if (loop.state === "completed") {
        await appendMandateRevisionTx(client, { ...r, revision: r.revision + 1, event: "withdrawn", source: null,
          proposals: [], selected: [], readId: null, decisionRead: undefined, capacity: undefined, research: [], unknowns: ["current independent finance assessment"],
          evidenceDigest: null, uncovered: r.mandate.intent.target,
          measures: emptyMeasures(r.mandate.intent.target), observedAt: new Date().toISOString(), ownerId: work.owner,
          next: duty("observe", "Recheck the current independent assessment.", r.mandate.root, new Date()) });
      }
      const [updated] = await db.update(workObjectiveLoops).set({ state: "continue", updatedAt: new Date(),
        successVerification: null, successVerifiedAt: null, completedAt: null, nextRunAt: new Date(),
        reason: "Evidence changed. Reassess the original mandate." }).where(and(eq(workObjectiveLoops.tenantId, tenantId),
        eq(workObjectiveLoops.id, loop.id))).returning();
      await transitionWorkTx(db, tenantId, workId, "executing", loop.state === "completed" ? "mandate_credit_withdrawn" : "mandate_evidence_changed",
        { objectiveLoopId: loop.id }, { finalOutcome: null });
      await client.query(`UPDATE finnor_os.jobs SET run_at=now() WHERE tenant_id=$1 AND type='run_objective_iteration'
        AND status='queued' AND payload->>'objectiveLoopId'=$2 AND payload->>'expectedRevision'=$3
        AND payload->>'expectedStepNumber'=$4 AND run_at>now()`, [tenantId, loop.id, String(loop.revision), String(loop.stepCount + 1)]);
      await wake(db, updated!, new Date(), workId);
      return true;
    });
    if (changed) count++;
  }
  return count;
}

/** A reserved query may lose its process before P7 creates the physical
 * owner. Retire an unassignable reservation exactly once, retaining its
 * charge and the original investigation behind three separate review jobs. */
export async function failMissionReservation(loop: MissionLoop, stepId: string, reason: string, wake: Wake) {
  return withTenant(loop.tenantId, async db => {
    const { loop: current, work } = await lockedLoop(db, loop.tenantId, loop.workId);
    if (!current || current.id !== loop.id || current.revision !== loop.revision || current.state !== "continue") return;
    const client = transactionClient(db);
    const [step] = await db.update(workObjectiveSteps).set({
      phase: "finished", executionState: "failed", iterationOutcome: "blocked", completedAt: new Date(),
      decisionReason: reason, failure: { code: "WORKFORCE_ASSIGNMENT_UNAVAILABLE" },
    }).where(and(eq(workObjectiveSteps.id, stepId), eq(workObjectiveSteps.tenantId, loop.tenantId),
      eq(workObjectiveSteps.objectiveLoopId, loop.id), eq(workObjectiveSteps.objectiveRevision, loop.revision),
      sql`execution_state='scheduled' AND completed_at IS NULL AND NOT EXISTS (
        SELECT 1 FROM finnor_os.workforce_assignments WHERE tenant_id=${loop.tenantId}
          AND objective_step_id=${stepId} AND state IN ('queued','running','claimed','waiting'))`)).returning();
    if (!step) return;
    if (step.budgetReservationKind === "query") {
      await recordMissionChildTx(db, current, step, null);
      await wake(db, current, new Date(), loop.workId);
      return;
    }
    const head = await mandateHeadTx(client, loop.tenantId, loop.workId, true);
    if (!head || head.current.ownerId !== work.owner) throw new Error("Review owner changed");
    const r = head.current;
    const now = new Date();
    const next = reviewDuty(r, current, now);
    next.reason = "Restore an authorized verifier to review the failed assignment.";
    await client.query(`UPDATE finnor_os.work_plan_revisions SET status='failed' WHERE tenant_id=$1 AND id=$2 AND status='active'`,
      [loop.tenantId, step.planRevisionId]);
    await appendMandateRevisionTx(client, { ...r, event: "failure", observedAt: now.toISOString(), revision: r.revision + 1,
      next, pending: [r.next, ...r.pending] });
    const [saved] = await db.update(workObjectiveLoops).set({ state: "waiting", nextRunAt: new Date(next.dueAt!),
      reason: next.reason, nextStep: "review", updatedAt: now }).where(and(eq(workObjectiveLoops.tenantId, loop.tenantId),
        eq(workObjectiveLoops.id, loop.id))).returning();
    await transitionWorkTx(db, loop.tenantId, loop.workId, "waiting", "objective_workforce_assignment_unavailable",
      { objectiveLoopId: loop.id, objectiveStepId: stepId });
    await wake(db, saved!, new Date(next.dueAt!), loop.workId);
  });
}

// An assigned check can record a bounded result only for its own criterion.
// The controlling Work stays open with the original read and its cost visible.
export async function recordMissionReviewTx(db: Db, loop: MissionLoop, step: Step, criterionId: string) {
  const client = transactionClient(db);
  const head = await mandateHeadTx(client, loop.tenantId, loop.workId, true);
  if (!head || head.current.generation !== loop.revision) throw new Error("Superseded review");
  const r = head.current;
  const { rows: [check] } = await client.query(`SELECT criterion->'criterion'->>'kind' AS kind,
        coalesce(w.current_owner_id,w.created_by) AS owner
      FROM finnor_os.work_plan_revisions p JOIN finnor_os.works w ON w.tenant_id=p.tenant_id AND w.id=p.work_id,
        jsonb_array_elements(p.goal_spec->'criteria') criterion, jsonb_array_elements(p.plan_graph->'nodes') n
      WHERE p.tenant_id=$1 AND p.work_id=$2 AND p.objective_loop_id=$3 AND p.id=$4 AND p.status='active'
        AND criterion->>'id'=$5 AND n->>'id'=$6 AND n->>'kind'='check' AND n->>'criterionId'=$5`,
    [loop.tenantId,loop.workId,loop.id,step.planRevisionId,criterionId,step.planNodeId]);
  if (!check) throw new Error("Unbound mission review");
  const kind = check.kind === "no_open_execution" ? "recover" : check.kind === "all_objective_effects_verified" ? "learn" :
    check.kind === "manual_verification" ? "invent" : null;
  const duties = [r.next, ...r.pending];
  const index = duties.findIndex(d => d.kind === kind);
  if (!kind || index < 0) throw new Error("Unrequested review");
  const now = new Date();
  if (head.dirty || check.owner !== r.ownerId) {
    await client.query("UPDATE finnor_os.work_plan_revisions SET status='superseded' WHERE tenant_id=$1 AND id=$2 AND status='active'",
      [loop.tenantId,step.planRevisionId]);
    await appendMandateRevisionTx(client, { ...r, revision: r.revision+1, observedAt: now.toISOString(), event: "observed",
      ownerId: check.owner, source: null, measures: emptyMeasures(r.mandate.intent.target), proposals: [], research: [],
      selected: [], readId: null, decisionRead: undefined, capacity: undefined, evidenceDigest: null, pending: duties, next: duty("observe", "Review changed authority or evidence.", r.mandate.root, now) });
    return;
  }
  const { rows: [failed] } = await client.query(`SELECT s.id, l.id AS observation, l.outcome_class,
        s.estimated_cost_reservation_micros AS cost, s.budget_reservation_kind, a.id AS assignment,
        EXISTS (SELECT 1 FROM finnor_os.domain_actions d WHERE d.tenant_id=s.tenant_id AND d.work_id=s.work_id) AS attempted
      FROM finnor_os.work_objective_steps s
      LEFT JOIN finnor_os.workforce_assignments a ON a.tenant_id=s.tenant_id AND a.objective_step_id=s.id
      LEFT JOIN finnor_os.learning_observations l ON l.tenant_id=s.tenant_id AND l.workforce_assignment_id=a.id
      WHERE s.tenant_id=$1 AND s.work_id=$2 AND s.objective_loop_id=$3 AND s.budget_reservation_kind='query'
        AND s.completed_at IS NOT NULL AND s.query_execution_id IS NULL
      ORDER BY s.step_number DESC,a.created_at DESC LIMIT 1`, [loop.tenantId, loop.workId,loop.id]);
  r.event = kind === "recover" ? "recovery" : kind === "learn" ? "learning" : "invention";
  const reconsider = r.incident && r.incident.reason !== "read_failed";
  if (reconsider && kind === "recover") {
    r.bindingConstraint = r.capacity?.rationale ?? "Verify the revised independent finance history before restoring credit.";
  } else if (reconsider && kind === "learn") {
    r.lesson = { stepId: r.incident!.stepId, observationId: null, reservedMicros: 0,
      recommendation: r.incident!.reason === "disputed" ? "Resolve the latest assessment before crediting the original plan."
        : "Recheck the fallback and current contact authority before relying on an alternate delivery day." };
  } else if (kind === "recover") {
    r.bindingConstraint = failed?.attempted ? "Independent effect reconciliation required" : "Evidence read failed. Preserve the existing charge.";
  } else if (kind === "invent") {
    r.proposals = [...r.proposals.filter(p => p.key !== "hypothesis/alternative"),
      { key: "hypothesis/alternative", lever: "Cross-check the eligible population using a separate control cohort",
        experiment: "Compare the register to a matched holdout. Require reconciliation before repeating the original read.",
        exposure: "unverified", projectedNet: null, cashRequired: null, source: "objective_step:" + (r.incident?.stepId ?? failed?.id ?? step.id),
        objections: ["Independent control and permission required"] }];
    r.method = draftInvestigationMethod(r.mandate.workInputId, "Independent control missing", r.evidenceDigest!);
  } else {
    r.lesson = { stepId: failed?.id ?? step.id, observationId: failed?.observation ?? null,
      reservedMicros: Number(failed?.cost ?? 0), recommendation: "Require a current eligible worker and a second comparison source before retry." };
  }
  duties.splice(index,1);
  r.pending = duties;
  r.next = r.pending.shift() ?? reviewDuty(r, loop, now);
  // Each review is a bounded independent question. Retire this graph before
  // selecting the next one. No review node may assert a completion proof.
  await client.query(
    "UPDATE finnor_os.work_plan_revisions SET status='superseded' WHERE tenant_id=$1 AND id=$2 AND status='active'",
    [loop.tenantId, step.planRevisionId]);
  await appendMandateRevisionTx(client, { ...r, revision: r.revision + 1, observedAt: now.toISOString() });
}

/** Fence a queued decision at the worker boundary if the owner changed or
 * evidence arrived during dispatch. Earlier reads remain in their own rows. */
export async function fenceMissionNode(ctx: TenantContext, claimed: MissionLoop, step: Step, wake: Wake, assignmentId?: string): Promise<boolean> {
  return withTenant(ctx.tenantId, async db => {
    const { loop, work } = await lockedLoop(db, ctx.tenantId, claimed.workId);
    if (!loop || loop.id !== claimed.id || loop.state !== "continue" || loop.revision !== claimed.revision) return true;
    const client = transactionClient(db);
    const head = await mandateHeadTx(client, loop.tenantId, loop.workId, true);
    if (!head || head.current.generation !== loop.revision) throw new Error("Undeliverable mandate generation");
    const r = head.current;
    const operating = r.proposals.some(p => p.production);
    if ((head.dirty || operating) && work.owner === ctx.userId && r.ownerId === ctx.userId) {
      const inspected = await inspectMissionTx(client, ctx, r);
      if (inspected.evidenceDigest !== r.evidenceDigest) head.dirty = true;
      else if (head.dirty) {
        // A broad invalidation is a hint. Only material changes retire a paid reservation.
        await client.query("UPDATE finnor_os.work_mandate_watches SET dirty=false WHERE tenant_id=$1 AND work_id=$2",
          [ctx.tenantId,loop.workId]);
        head.dirty = false;
      }
    }
    const { rows: [bound] } = await client.query(`SELECT 1 FROM finnor_os.work_mandate_attempts m
        JOIN finnor_os.workforce_assignments a ON a.tenant_id=m.tenant_id AND a.id=m.assignment_id
        WHERE m.tenant_id=$1 AND m.work_id=$2 AND m.step_id=$3 AND m.revision=$4 AND m.generation=$5
          AND m.policy_epoch=$6 AND m.evidence_digest=$7 AND m.plan_id=$8 AND m.node_id=$9
          AND a.agent_revision_id=m.agent_revision_id AND a.state IN ('queued','claimed','running')
          AND m.deadline_at>clock_timestamp() AND ($10::uuid IS NULL OR a.id=$10)
          AND m.activity=$11 AND m.proposal_key IS NOT DISTINCT FROM $12`,
      [ctx.tenantId,loop.workId,step.id,r.revision,r.generation,r.policy?.epoch ?? 1,r.evidenceDigest,
        step.planRevisionId,step.planNodeId,assignmentId,r.next.activity ?? r.next.kind,r.next.proposalKey ?? null]);
    const allowed = !r.next.activity || !restriction(r.next.activity, r.mandate.basis?.reservedDecisions, r.policy);
    if (bound && allowed && work.owner === ctx.userId && r.ownerId === ctx.userId && !head.dirty) return false;
    const now = new Date();
    const retired = await client.query(`UPDATE finnor_os.work_objective_steps SET execution_state='superseded', phase='finished',
        iteration_outcome='continue', completed_at=now(), claim_owner=NULL,claim_until=NULL,
        decision_reason='New evidence or changed owner requires reinspection.'
      WHERE tenant_id=$1 AND work_id=$2 AND id=$3 AND objective_loop_id=$4 AND objective_revision=$5
        AND completed_at IS NULL AND claim_owner=$6 AND claim_until>clock_timestamp()`,
    [ctx.tenantId, loop.workId, step.id, loop.id, loop.revision, claimed.leaseOwner]);
    if (!retired.rowCount) return true;
    await client.query(`UPDATE finnor_os.workforce_assignments SET state='cancelled', completed_at=now(),
        lease_owner=NULL,lease_until=NULL WHERE tenant_id=$1 AND work_id=$2 AND objective_step_id=$3 AND state IN ('queued','claimed')`,
    [ctx.tenantId, loop.workId, step.id]);
    await client.query("UPDATE finnor_os.work_plan_revisions SET status='superseded' WHERE tenant_id=$1 AND id=$2 AND status='active'",
      [ctx.tenantId, step.planRevisionId]);
    await appendMandateRevisionTx(client, { ...r, revision: r.revision+1, observedAt: now.toISOString(), event: "observed",
      ownerId: work.owner, source: null, measures: emptyMeasures(r.mandate.intent.target), proposals: [], research: [],
      selected: [], readId: null, decisionRead: undefined, capacity: undefined, evidenceDigest: null, next: duty("observe", "Review changed evidence or authority.", r.mandate.root, now) });
    await wake(db, loop, now, loop.workId);
    return true;
  }, ctx.userId);
}

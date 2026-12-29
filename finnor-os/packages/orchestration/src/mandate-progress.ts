import { isDeepStrictEqual as same } from "node:util";
import type { PoolClient } from "pg";
import { canExerciseAuthorityTx, lockCurrentAuthorityTx } from "../../authority/src/index";
import { assertCurrentEmployeeWorkOwnerTx, lockTenantMaterialCutTx, WorkControlAuthorizationError,
  WorkTransitionConflictError, transactionClient, withTenant, type Db } from "../../db/index";
import type { workInputs, workObjectiveLoops } from "../../db/schema";
import { appendMandateRevisionTx, evidenceDutiesFor, mandateHeadTx } from "../../db/mandate-revisions";
import { sha256 } from "../../planning/src/canonical";
import type { TenantContext } from "../../shared-types/src/index";
import { MissionProfile, RecordMissionEvidence, type EvidenceSubmission, MandateV1, type AcceptedMandate, type Intent, type MissionRecords } from "../../shared-types/src/mandate-v1";
import type { EvidenceDuty, FinanceRead, MandateRevision, MissionInspection } from "../../shared-types/src/mission-ports";
import type { PeWorldRootRef } from "../../shared-types/src/private-equity";
import { decimal, fixed, resolvePeriod } from "./mandate-intake";
import { resolveMissionFinance, sameInstant } from "./mandate-finance";
import { validateInteractionBusinessScope } from "./interaction-context";
import { recallMissionEvidenceTx } from "./mandate-research";
import { restriction, revisePolicy } from "./mission-policy";
import { compareCapacity } from "./mission-capacity";
import { availableHeadroom, fulfillmentInWindow, fulfillmentBudget } from "./mandate-strategy";
import { queryAuthorityRequest } from "./authority-runtime";

/** A route can crash after the native transaction but before the optional
 * conversation response is stored. Replay only the original acceptance. */
export async function replayMandateAcceptance(ctx: TenantContext, workId: string, workInputId: string) {
  return withTenant(ctx.tenantId, async db => {
    const head = await mandateHeadTx(transactionClient(db), ctx.tenantId, workId);
    if (!head || head.current.mandate.workInputId !== workInputId) return null;
    const m = head.current.mandate;
    await assertCurrentEmployeeWorkOwnerTx(db, ctx.tenantId, workId, ctx.employeeId ?? ctx.userId);
    const { rows: [loop] } = await transactionClient(db).query<{ state: MissionLoop["state"] }>(
      `SELECT state FROM finnor_os.work_objective_loops WHERE tenant_id=$1 AND work_id=$2 AND id=$3
        AND success_condition#>>'{economic,workInputId}'=$4`, [ctx.tenantId, workId, m.loopId, workInputId]);
    if (!loop) return null;
    return { workId, workInputId, objectiveLoopId: m.loopId, instructionId: m.instructionId,
      state: loop.state, duplicate: true };
  }, ctx.userId);
}
export type MissionLoop = typeof workObjectiveLoops.$inferSelect;
export const emptyMeasures = (target: string | null) => ({
  verifiedOperatingProfit: null, netProfit: null, collectedCash: null, ownerDistributions: null,
  incrementalCosts: null, recognizedGrossBenefit: null, postings: null, projected: null, gap: target,
});
export function duty(kind: EvidenceDuty["kind"], reason: string, root: PeWorldRootRef | null, dueAt: Date | null): EvidenceDuty {
  return { kind, reason, root, dueAt: dueAt?.toISOString() ?? null };
}

async function recordsTx(client: PoolClient, ctx: TenantContext, root: PeWorldRootRef | null, inputId: string, workId: string, generation: number) {
  const authority = await lockCurrentAuthorityTx(ctx, client);
  const readable = !root || await canExerciseAuthorityTx(ctx, queryAuthorityRequest({ intent: "pe_world_state", root }, workId), client);
  const fund = readable && root?.entityType === "pe_fund" ? (await client.query<NonNullable<MandateRevision["fund"]>>(`
    SELECT id,version,base_currency AS "baseCurrency" FROM finnor_os.pe_funds
    WHERE tenant_id=$1 AND id=$2 AND (valid_from IS NULL OR valid_from<=statement_timestamp()) AND (valid_to IS NULL OR valid_to>statement_timestamp())
      AND base_currency ~ '^[A-Z]{3}$'`, [ctx.tenantId, root.entityId])).rows[0] ?? null : null;
  const empty = { sequence: 0, authority, readable, profile: null, fingerprint: null, fund };
  if (!readable) return empty;
  const { rows: [row] } = await client.query(`SELECT profile,sequence,submitted_by,generation FROM (
      SELECT body AS profile,sequence,submitted_by,generation FROM finnor_os.work_mandate_evidence
        WHERE tenant_id=$1 AND work_input_id=$2::uuid AND work_id=$3
      UNION ALL
      SELECT coalesce(business_facts->'mandatesByInput'->$2::text, business_facts->'mandateV1'),0,NULL::uuid,0
        FROM finnor_os.tenant_operating_profiles WHERE tenant_id=$1) AS scoped
      WHERE octet_length(profile::text)<=131072 ORDER BY sequence DESC LIMIT 1`, [ctx.tenantId,inputId,workId]);
  const parsed = MissionProfile.safeParse(row?.profile);
  if (!parsed.success || (parsed.data.workInputId && parsed.data.workInputId !== inputId)) return empty;
  if (!same(parsed.data.root, root)) {
    // Resolve a missing subject once, only from the explicit input's signed-in
    // organizational record. Never guess from a sole open deal or change scope.
    const resolved = parsed.data.root;
    if (root || !resolved || parsed.data.workInputId !== inputId ||
        !await canExerciseAuthorityTx(ctx, queryAuthorityRequest({ intent: "pe_world_state", root: resolved }, workId), client)) return empty;
    const valid = await validateInteractionBusinessScope(ctx, { version: 1, source: "text", businessRoot: resolved,
      selectedEntities: [], excludedEntities: [], filters: [], capturedAt: new Date().toISOString(),
      surface: { id: "home", route: "/centropy", spatialState: "canvas" } }).catch(() => null);
    if (!valid) return empty;
  }
  const profile = parsed.data;
  // An organization-wide profile may supply shared constraints. An
  // assessment is assigned only to its explicitly identified WorkInput.
  if (profile.workInputId !== inputId) {
    delete profile.basis.ledger;
    delete profile.capacity;
    delete profile.programme;
    delete profile.operatingStatement;
    delete profile.distributionStatement;
    delete profile.opportunities;
  }
  // Research extracts, inventory and order IDs belong only to this owner's signed input.
  // Even an input-keyed organization profile cannot supply these facts.
  if (!row.sequence || row.generation !== generation || row.submitted_by !== ctx.userId || profile.workInputId !== inputId ||
      ctx.role !== "owner" || ctx.employeeId !== ctx.userId) {
    delete profile.fulfillment;
    delete profile.venture;
  }
  if (profile.capacity) {
    const ids = profile.capacity.requests.map(r => r.buyer);
    const known = await client.query(`SELECT id FROM finnor_os.external_organizations WHERE tenant_id=$1 AND id=ANY($2::uuid[])`, [ctx.tenantId,ids]);
    if (known.rowCount !== ids.length) delete profile.capacity;
    else for (const id of ids) {
      if (!await canExerciseAuthorityTx(ctx, { operation: "query", capability: "query:company_context", workId,
        resource: { type: "external_organization", id }, risk: "low" }, client)) {
        delete profile.capacity;
        break;
      }
    }
  }
  const company = profile.basis.companyId;
  if (!await canExerciseAuthorityTx(ctx, { operation: "query", capability: "query:company_context", workId,
    resource: { type: "external_organization", id: company }, risk: "low" }, client)) return empty;
  if (!(await client.query("SELECT id FROM finnor_os.external_organizations WHERE tenant_id=$1 AND id=$2",
    [ctx.tenantId, company])).rowCount) return empty;
  return { sequence: Number(row?.sequence ?? 0), authority, readable, profile, fingerprint: sha256(profile), fund };
}

/** The same lock order as a controller iteration. A retry can recover its
 * receipt after a tick, but cannot replace a later submission or cross owners. */
export async function recordMissionEvidence(ctx: TenantContext, workId: string, request: EvidenceSubmission) {
  const { profile, expectedRevision, expectedSequence } = RecordMissionEvidence.parse(request);
  if (ctx.role !== "owner" || ctx.employeeId !== ctx.userId) throw new WorkControlAuthorizationError();
  return withTenant(ctx.tenantId, async db => {
    await lockTenantMaterialCutTx(db, ctx.tenantId);
    const client = transactionClient(db);
    const { rows: [loop] } = await client.query(`SELECT id,state,revision FROM finnor_os.work_objective_loops
      WHERE tenant_id=$1 AND work_id=$2 AND success_condition ? 'economic' FOR NO KEY UPDATE`, [ctx.tenantId,workId]);
    await assertCurrentEmployeeWorkOwnerTx(db, ctx.tenantId, workId, ctx.userId);
    await lockCurrentAuthorityTx(ctx, client);
    const head = await mandateHeadTx(client, ctx.tenantId, workId, true);
    const m = head?.current.mandate;
    if (!loop || !m || !head || head.current.ownerId !== ctx.userId || loop.id !== m.loopId ||
        m.workInputId !== profile.workInputId || (m.root && !same(m.root, profile.root)))
      throw new WorkControlAuthorizationError();
    if (loop.state === "cancelled" || loop.revision !== expectedRevision || head.current.generation !== expectedRevision)
      throw new WorkTransitionConflictError("Review the current mandate before recording evidence.");
    const { rows: [prior] } = await client.query(`SELECT sequence,submitted_by,body,generation
      FROM finnor_os.work_mandate_evidence WHERE tenant_id=$1 AND work_id=$2 ORDER BY sequence DESC LIMIT 1`,
      [ctx.tenantId,workId]);
    const sequence = expectedSequence + 1;
    const replay = prior?.sequence === sequence && prior.submitted_by === ctx.userId &&
      prior.generation === expectedRevision && same(prior.body, profile);
    if (!replay) {
      // Resume advances the generation. Never acknowledge scoped records
      // that the worker cannot inspect before that change.
      if ((profile.fulfillment || profile.venture) && loop.state === "blocked")
        throw new WorkTransitionConflictError("Resume the mandate, then resubmit the evidence snapshot for the new revision.");
      if (profile.venture) {
        if (profile.venture.cutoff > new Date().toISOString().slice(0,10))
          throw new WorkTransitionConflictError("The research cutoff cannot be in the future.");
        const size = await client.query("SELECT octet_length($1::jsonb::text) AS bytes", [profile]);
        if (size.rows[0].bytes > 131072)
          throw new WorkTransitionConflictError("Narrow the research submission to the records needed for this decision.");
      }
      if ((prior?.sequence ?? 0) !== expectedSequence)
        throw new WorkTransitionConflictError("Review the latest evidence before replacing it.");
      // A second submission may arrive before inspection of the first. It
      // cannot silently release a protected term from that earlier record.
      if (prior && (!same(prior.body.root, profile.root) ||
          resolveMandate({ ...m, basis: prior.body.basis }, profile, null).conflict))
        throw new WorkTransitionConflictError("Evidence conflicts with a prior commitment.");
      await client.query(`INSERT INTO finnor_os.work_mandate_evidence
        (tenant_id,work_id,work_input_id,revision,generation,sequence,submitted_by,body)
        VALUES($1,$2,$3,$4,$5,$6,$7,$8)`,
        [ctx.tenantId,workId,m.workInputId,head.current.revision,expectedRevision,sequence,ctx.userId,profile]);
    }
    // Re-read under live root, company and buyer grants. Failure rolls back
    // both the record and its wake. A profile never confers action authority.
    const records = await recordsTx(client, ctx, m.root, m.workInputId, workId, expectedRevision);
    if (!same(records.profile, profile)) throw new WorkControlAuthorizationError();
    const { mandate, conflict } = resolveMandate(m, profile, records.fund);
    if (conflict) throw new WorkTransitionConflictError("Evidence conflicts with the accepted mandate.");
    if (!replay && profile.fulfillment) {
      if (!fulfillmentInWindow(mandate, profile.fulfillment, Date.now()))
        throw new WorkTransitionConflictError("Provide a snapshot from the past 24 hours with all deliveries inside the mandate window.");
      if (profile.fulfillment.currency !== profile.basis.currency || mandate.reportingCurrency !== profile.fulfillment.currency)
        throw new WorkTransitionConflictError("Match the fulfillment snapshot to the reporting currency.");
    }
    return { workId, workInputId: m.workInputId, sequence, duplicate: replay };
  }, ctx.userId);
}

function resolveMandate(original: AcceptedMandate, records: MissionRecords | null, fund: MandateRevision["fund"]) {
  const basis = records?.basis;
  // Missing fields can be supplied later. A changed value is a conflict,
  // never an implicit extension of a cap, perimeter or period.
  const conflict = original.basis && (!basis || Object.entries(original.basis).some(([key, v]) =>
    key !== "fiscalYears" && key !== "availableCash" &&
    // Later records may reserve more decisions, never silently release an
    // accepted restriction. The immutable revision still shows the old set.
    !(key === "reservedDecisions" && Array.isArray(v) && basis.reservedDecisions &&
      v.every(item => typeof item === "string" && basis.reservedDecisions!.includes(item))) &&
    !same(v, basis[key as keyof typeof basis])));
  const period = resolvePeriod(original.intent, new Date(original.acceptedAt), basis?.fiscalYears);
  const calendarConflict = original.period && period && !same(original.period, period);
  const denomination = basis?.currency ?? fund?.baseCurrency;
  const dollars = /\$|\bdollars?\b/i.test(original.wording);
  const reportingCurrency = original.reportingCurrency ?? original.intent.currency ??
    (denomination && (!dollars || ["USD","AUD","CAD","NZD","HKD","SGD"].includes(denomination)) ? denomination : null);
  const m = { ...original, reportingCurrency, root: original.root ?? records?.root ?? null, period: original.period ?? period, basis: conflict ? original.basis : basis ?? null };
  const unknowns: string[] = [];
  if (conflict || calendarConflict) unknowns.push("changed reporting or authority basis");
  if (!m.period) unknowns.push(m.intent.horizon === "next_fiscal_year" ? "authorized fiscal calendar at acceptance" : "reporting period");
  if (m.intent.metric === "unspecified") unknowns.push("declared metric");
  if (!m.intent.target) unknowns.push("absolute target");
  if (m.intent.multiple) unknowns.push("matched baseline for the requested multiple");
  if (!basis) unknowns.push("company and reporting perimeter");
  else if (!basis.reportingEntityRef || !basis.eligiblePopulationRef) unknowns.push("registered reporting entity and eligible population");
  if (!reportingCurrency || (basis && basis.currency !== reportingCurrency) || (!basis && fund && fund.baseCurrency !== reportingCurrency)) unknowns.push("reporting currency");
  if (!basis?.baseline || !m.period || basis.baseline.matchedMetric !== m.intent.metric ||
      !sameInstant(basis.baseline.period.startAt, m.period.startAt) || !sameInstant(basis.baseline.period.endAt, m.period.endAt))
    unknowns.push("matched baseline and comparator");
  if (!basis?.incrementalCosts) unknowns.push("incremental cost policy");
  if (!basis?.liquidityFloor || !basis.availableCash) unknowns.push("liquidity floor and available cash");
  if (!basis?.commitments) unknowns.push("dated commitments");
  else if (basis.availableCash && basis.liquidityFloor &&
      fixed(basis.availableCash) - fixed(basis.liquidityFloor) < basis.commitments.reduce((sum, x) => sum + fixed(x.amount), 0n))
    unknowns.push("evidence of sufficient liquidity to cover dated commitments");
  if (!basis?.approvalLimit || !basis.fundingCap) unknowns.push("approval limit and funding cap");
  if (!basis?.reservedDecisions) unknowns.push("reserved decisions");
  if (!basis?.ledger) unknowns.push("prospective field ledger registration");
  return { mandate: m, unknowns, conflict: Boolean(conflict || calendarConflict) };
}

export async function acceptMandateTx(db: Db, ctx: TenantContext, loop: MissionLoop,
  input: typeof workInputs.$inferSelect, root: PeWorldRootRef | null, intent: Intent) {
  const client = transactionClient(db);
  await assertCurrentEmployeeWorkOwnerTx(db, ctx.tenantId, loop.workId, ctx.userId);
  const { profile, fund } = await recordsTx(client, ctx, root, input.id, loop.workId, loop.revision);
  const initial = MandateV1.parse({
    version: 1, tenantId: ctx.tenantId, workId: loop.workId, loopId: loop.id, workInputId: input.id,
    instructionId: input.instructionId, acceptedBy: ctx.userId, acceptedAt: input.createdAt.toISOString(),
    wording: input.instructionText, root, intent, reportingCurrency: null, period: null, basis: null,
    grant: { maxSteps: loop.maxSteps, maxQueries: loop.maxQueries, maxActions: loop.maxActions,
      maxEstimatedCostMicros: loop.maxEstimatedCostMicros, controllerDeadline: loop.deadlineAt.toISOString() },
  });
  const { mandate, unknowns } = resolveMandate(initial, profile, fund);
  const now = new Date();
  return appendMandateRevisionTx(client, {
    version: 1, mandate, revision: 1, generation: loop.revision, ownerId: ctx.userId, event: "accepted",
    policy: revisePolicy(undefined, input.id, input.instructionText, true),
    observedAt: now.toISOString(), evidenceDigest: null, source: null, unknowns: [...unknowns, "independent finance assessment"],
    fund, research: [], measures: emptyMeasures(intent.target), proposals: [], selected: [], uncovered: intent.target,
    bindingConstraint: unknowns[0] ?? null, readId: null, pending: [],
    next: duty("observe", "Inspect authorized records and the independent finance ledger.", mandate.root, now),
  });
}

export function canResearchVentures(r: MandateRevision, now: number) {
  const m = r.mandate;
  return Boolean(r.evidenceSequence && r.policy && m.period && m.basis && m.intent.target &&
    m.intent.metric !== "unspecified" && Date.parse(m.period.startAt) <= now &&
    now < Math.min(Date.parse(m.period.endAt), Date.parse(m.grant.controllerDeadline)) &&
    !restriction("other", m.basis.reservedDecisions, r.policy));
}

export async function inspectMissionTx(client: PoolClient, ctx: TenantContext, head: MandateRevision,
  reader?: FinanceRead): Promise<MissionInspection & { profile: MissionRecords | null; readable: boolean }> {
  const original = head.mandate;
  const { sequence, profile, authority, readable, fingerprint, fund } = await recordsTx(client, ctx, original.root, original.workInputId, original.workId, head.generation);
  const { mandate, unknowns, conflict } = resolveMandate(original, profile, fund);
  if (!readable) unknowns.unshift("current permission to inspect the accepted subject");
  const financeAllowed = readable && !conflict && profile && await canExerciseAuthorityTx(ctx, { operation: "query",
    capability: "query:field_test_attribution", workId: original.workId, resource: { type: "external_organization", id: profile.basis.companyId }, risk: "low" }, client);
  if (profile?.basis.ledger && !conflict && !financeAllowed) unknowns.push("current permission to inspect finance evidence");
  let finance: MissionInspection["finance"] = null;
  if (financeAllowed) {
    try {
      finance = await resolveMissionFinance(ctx, mandate, reader, profile);
    } catch {
      // Do not let a malformed or inaccessible readback retain a cached amount.
      unknowns.push("readable, valid finance source history");
    }
  }
  if (!finance) unknowns.push("independent finance assessment");
  const source = finance?.source ?? null;
  const research = readable ? await recallMissionEvidenceTx(client, ctx, mandate) : [];
  const facts = !conflict && profile?.capacity;
  let capacity: MandateRevision["capacity"];
  if (facts) {
    // A planning feasibility check only. Dispatch still requires the native
    // effect, recipient, approval and standing-contact controls.
    const contact = facts.currency === "USD" &&
      await canExerciseAuthorityTx(ctx, { operation: "action", capability: "action:send_message",
        resource: { type: "external_organization", id: facts.test.buyer }, workId: original.workId,
        exactAmountUsd: decimal(fixed(facts.test.cost)), risk: "high" }, client);
    capacity = compareCapacity(facts, mandate, availableHeadroom(mandate), contact, head.policy);
  }
  const evidenceDigest = sha256({ ...(profile?.venture ? { ventureSequence: sequence } : {}),
    ...(profile?.fulfillment ? { fulfillmentSequence: sequence } : {}),
    supplementary: finance?.supplementary ?? null, capacity: capacity ?? null, principal: ctx.userId, policy: head.policy ?? null, authority, fingerprint, readable, source, unknowns, research, fund }).slice(7);
  const current: MandateRevision = { ...head, evidenceSequence: sequence, mandate, research, fund, capacity, authorityRevision: authority, ownerId: ctx.userId, evidenceDigest, source, unknowns,
    measures: emptyMeasures(mandate.intent.target) };
  // Invalidate old results on every inspection, including GETs between
  // an amendment and its worker wake. Only a new proposal step can price it.
  if (current.venture && (conflict || !profile?.venture || head.evidenceDigest !== evidenceDigest ||
      !canResearchVentures(current, Date.now()))) delete current.venture;
  if (current.fulfillment && (conflict || !profile?.fulfillment || head.evidenceDigest !== evidenceDigest ||
      current.fulfillment.spendLimitCents !== fulfillmentBudget(current, profile.fulfillment, Date.now())))
    delete current.fulfillment;
  if (finance) {
    const { fieldAttributionLedger: ledger, programmeOpportunityLedger: estimates } = finance.reconciliation;
    const difference = fixed(mandate.intent.target!) - fixed(ledger.attributableNetProfitAfterCosts!.lower);
    current.measures = { ...current.measures, ...finance.supplementary, gap: decimal(difference > 0n ? difference : 0n),
      incrementalCosts: ledger.incrementalCosts, netProfit: ledger.attributableNetProfitAfterCosts,
      recognizedGrossBenefit: ledger.recognizedGrossBenefit, projected: estimates.pending };
  }
  return { evidenceDigest, current, finance, profile: conflict ? null : profile, readable };
}

/** Read-only projection. The GET never acknowledges a signal or schedules work. */
export async function readMandateProgress(ctx: TenantContext, workId: string, financeRead?: FinanceRead): Promise<MandateRevision | null> {
  if (ctx.role !== "owner" || ctx.employeeId !== ctx.userId) return null;
  return withTenant(ctx.tenantId, async db => {
    const client = transactionClient(db);
    const head = await mandateHeadTx(client, ctx.tenantId, workId);
    if (!head) return null;
    const { rows: [owner] } = await client.query(`SELECT coalesce(current_owner_id,created_by) AS id FROM finnor_os.works
      WHERE tenant_id=$1 AND id=$2`, [ctx.tenantId, workId]);
    if (owner?.id !== ctx.userId) return null;
    const { current, readable, profile } = await inspectMissionTx(client, ctx, head.current, financeRead);
    if (!readable || !profile && current.mandate.basis) return null;
    if (head.dirty || head.current.evidenceDigest !== current.evidenceDigest) {
      current.proposals = [];
      delete current.stress;
      delete current.method;
      current.readId = null;
      delete current.decisionRead;
      delete current.fulfillment;
      delete current.venture;
      current.selected = [];
      current.uncovered = current.measures.gap;
      if (current.event === "verified" && !same(current.source, head.current.source)) {
        current.event = "withdrawn";
        current.next = duty("review", "Reassess the corrected finance record.", current.mandate.root, new Date());
      }
    }
    await assertCurrentEmployeeWorkOwnerTx(db, ctx.tenantId, workId, ctx.userId);
    current.evidenceDuties = evidenceDutiesFor(current);
    return current;
  }, ctx.userId);
}

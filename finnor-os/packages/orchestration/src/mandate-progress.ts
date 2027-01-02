import { isDeepStrictEqual as same } from "node:util";
import type { PoolClient } from "pg";
import { canExerciseAuthorityTx, employeeAuthoritySnapshotTx, lockCurrentAuthorityTx } from "../../authority/src/index";
import { assertCurrentEmployeeWorkOwnerTx, lockTenantMaterialCutTx, WorkControlAuthorizationError,
  WorkTransitionConflictError, transactionClient, withTenant, type Db } from "../../db/index";
import type { workInputs, workObjectiveLoops } from "../../db/schema";
import { appendMandateRevisionTx, evidenceDutiesFor, mandateHeadTx } from "../../db/mandate-revisions";
import { sha256 } from "../../planning/src/canonical";
import type { TenantContext } from "../../shared-types/src/index";
import { OperatingBasis, MissionProfile, RecordMissionEvidence, type EvidenceSubmission, MandateV1, type AcceptedMandate, type Intent, type MissionRecords } from "../../shared-types/src/mandate-v1";
import { ReportingPerimeter, type EvidenceDuty, type FinanceRead, type MandateRevision, type MissionInspection } from "../../shared-types/src/mission-ports";
import type { PeWorldRootRef } from "../../shared-types/src/private-equity";
import { decimal, fixed, resolvePeriod } from "./mandate-intake";
import { additionalDuties, inspectSettlementTx, settlementDuties } from "./mandate-settlement";
import { resolveMissionFinance, sameInstant } from "./mandate-finance";
import { validateInteractionBusinessScope } from "./interaction-context";
import type { StatementBook } from "./strategy-meter";
import { nextOperatingCut, readOperations, type OperatingSource, type Operations } from "./strategy-operations";
import { currentRecords, recallMissionEvidenceTx, worldScanAllowed } from "./mandate-research";
import { canReadOperatingWorldTx, operatingSources, operatingCutTx } from "./mandate-operating-research";
import { revisePolicy } from "./mission-policy";
import { compareCapacity } from "./mission-capacity";
import { latestOpportunityStart } from "./mission-allocation";
import { availableHeadroom, challengeStrategies, isFrozenProposal } from "./mandate-strategy";
import type { InspectionCost } from "./mandate-perimeter";
import { queryAuthorityRequest } from "./authority-runtime";

function includesCompany(scope: MandateRevision["reporting_perimeter"], companyId: string) {
  return !scope || scope.includedEntityIds.includes(companyId.toLowerCase());
}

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

async function recordsTx(client: PoolClient, ctx: TenantContext, root: PeWorldRootRef | null, inputId: string, workId: string) {
  const { revision: authority, validUntil } = await employeeAuthoritySnapshotTx(ctx, client);
  const readable = !root || await canExerciseAuthorityTx(ctx, queryAuthorityRequest({ intent: "pe_world_state", root }, workId), client);
  const fund = readable && root?.entityType === "pe_fund" ? (await client.query<NonNullable<MandateRevision["fund"]>>(`
    SELECT id,version,base_currency AS "baseCurrency" FROM finnor_os.pe_funds
    WHERE tenant_id=$1 AND id=$2 AND (valid_from IS NULL OR valid_from<=statement_timestamp()) AND (valid_to IS NULL OR valid_to>statement_timestamp())
      AND base_currency ~ '^[A-Z]{3}$'`, [ctx.tenantId, root.entityId])).rows[0] ?? null : null;
  const empty = { sequence: 0, authority, validUntil, readable, profile: null, fingerprint: null, fund };
  if (!readable) return empty;
  const { rows: [row] } = await client.query(`SELECT profile,sequence FROM (
      SELECT body AS profile,sequence FROM finnor_os.work_mandate_evidence
        WHERE tenant_id=$1 AND work_input_id=$2::uuid AND work_id=$3
      UNION ALL
      SELECT coalesce(business_facts->'mandatesByInput'->$2::text, business_facts->'mandateV1'),0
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
    delete profile.obligationStatement;
    delete profile.distributionStatement;
    delete profile.opportunities;
    delete profile.deliveryReview;
    delete profile.roster;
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
  return { sequence: Number(row?.sequence ?? 0), authority, validUntil, readable, profile, fingerprint: sha256(profile), fund };
}

// Classify beside the writer. A dynamically loaded writer and its HTTP
// caller can have different copies of the same database constructors.
export function missionEvidenceRejection(error: unknown) {
  if (error instanceof WorkControlAuthorizationError) return { kind: "denied" } as const;
  if (error instanceof WorkTransitionConflictError) return { kind: "conflict", message: error.message } as const;
  return null;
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
    const scope = head.current.reporting_perimeter;
    if (!includesCompany(scope, profile.basis.companyId) ||
        (scope && !await mayReadScope(client, ctx, workId, scope))) throw new WorkControlAuthorizationError();
    if (loop.state === "cancelled" || loop.revision !== expectedRevision || head.current.generation !== expectedRevision)
      throw new WorkTransitionConflictError("Review the current mandate before recording evidence.");
    const { rows: [prior] } = await client.query(`SELECT sequence,submitted_by,body,generation
      FROM finnor_os.work_mandate_evidence WHERE tenant_id=$1 AND work_id=$2 ORDER BY sequence DESC LIMIT 1`,
      [ctx.tenantId,workId]);
    const sequence = expectedSequence + 1;
    const replay = prior?.sequence === sequence && prior.submitted_by === ctx.userId &&
      prior.generation === expectedRevision && same(prior.body, profile);
    if (!replay) {
      if ((prior?.sequence ?? 0) !== expectedSequence)
        throw new WorkTransitionConflictError("Review the latest evidence before replacing it.");
      // A second submission may arrive before inspection of the first. It
      // cannot silently release a protected term from that earlier record.
      if (prior && (!same(prior.body.root, profile.root) ||
          (includesCompany(scope, prior.body.basis.companyId) &&
            resolveMandate({ ...m, basis: prior.body.basis }, profile, null).conflict)))
        throw new WorkTransitionConflictError("Evidence conflicts with a prior commitment.");
      await client.query(`INSERT INTO finnor_os.work_mandate_evidence
        (tenant_id,work_id,work_input_id,revision,generation,sequence,submitted_by,body)
        VALUES($1,$2,$3,$4,$5,$6,$7,$8)`,
        [ctx.tenantId,workId,m.workInputId,head.current.revision,expectedRevision,sequence,ctx.userId,profile]);
    }
    // Re-read under live root, company and buyer grants. Failure rolls back
    // both the record and its wake. A profile never confers action authority.
    const records = await recordsTx(client, ctx, m.root, m.workInputId, workId);
    if (!same(records.profile, profile)) throw new WorkControlAuthorizationError();
    if (resolveMandate(m, profile, records.fund).conflict)
      throw new WorkTransitionConflictError("Evidence conflicts with the accepted mandate.");
    if (profile.deliveryReview && !replay) {
      const { mandate } = resolveMandate(m, profile, records.fund);
      if (!await canReadOperatingWorldTx(client, ctx)) throw new WorkControlAuthorizationError();
      const bound = await operatingCutTx(client, ctx, mandate, operatingSources(profile), {
        admitting: true,
        review: profile.deliveryReview, sequence, generation: expectedRevision, authority: records.authority, policy: head.current.policy,
      });
      if (!bound.some(study => study.parent)) throw new WorkControlAuthorizationError();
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
    // A newly reported liability may consume headroom immediately. Require
    // the entire previous list as an unchanged prefix, including duplicates.
    // Evidence alone can never discharge, reprice or postpone an earlier duty.
    !(key === "commitments" && Array.isArray(v) && basis.commitments &&
      same(v, basis.commitments.slice(0, v.length))) &&
    !(typeof v === "string" && (key === "fundingCap" || key === "approvalLimit" || key === "liquidityFloor") &&
      basis[key] !== undefined && (key === "liquidityFloor" ? fixed(basis[key]) >= fixed(v) : fixed(basis[key]) <= fixed(v))) &&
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
  const { profile, fund } = await recordsTx(client, ctx, root, input.id, loop.workId);
  const initial = MandateV1.parse({
    version: 1, tenantId: ctx.tenantId, workId: loop.workId, loopId: loop.id, workInputId: input.id,
    instructionId: input.instructionId, acceptedBy: ctx.userId, acceptedAt: input.createdAt.toISOString(),
    wording: input.instructionText, root, intent, reportingCurrency: null, period: null, basis: null,
    grant: { maxSteps: loop.maxSteps, maxQueries: loop.maxQueries, maxActions: loop.maxActions,
      maxEstimatedCostMicros: loop.maxEstimatedCostMicros, controllerDeadline: loop.deadlineAt.toISOString() },
  });
  const { mandate, unknowns } = resolveMandate(initial, profile, fund);
  const { parseObjectiveSuccessCondition } = await import("./objective-success");
  const extra = additionalDuties(parseObjectiveSuccessCondition(loop.successCondition).criteria);
  const now = new Date();
  return appendMandateRevisionTx(client, {
    version: 1, mandate, revision: 1, generation: loop.revision, ownerId: ctx.userId, event: "accepted",
    policy: revisePolicy(undefined, input.id, input.instructionText, true),
    observedAt: now.toISOString(), evidenceDigest: null, source: null, unknowns: [...unknowns, "independent finance assessment", ...settlementDuties(mandate), ...extra],
    fund, research: [], measures: emptyMeasures(intent.target), proposals: [], selected: [], uncovered: intent.target,
    bindingConstraint: unknowns[0] ?? null, readId: null, pending: [],
    next: duty("observe", "Inspect authorized records and the independent finance ledger.", mandate.root, now),
  });
}

export async function inspectMissionTx(client: PoolClient, ctx: TenantContext, head: MandateRevision,
  reader?: FinanceRead, recordSplit = false, reservation?: InspectionCost): Promise<MissionInspection & { books?: import("./job-investigation").JobSource[]; studies: Awaited<ReturnType<typeof operatingCutTx>>; operations?: Operations; statements?: StatementBook; canQueryWorld: boolean; settlement: Awaited<ReturnType<typeof inspectSettlementTx>> | null; profile: MissionRecords | null; readable: boolean; scopeReadable: boolean; perEntityFinance: MandateRevision["perEntityFinance"] }> {
  const original = head.mandate;
  const records = await recordsTx(client, ctx, original.root, original.workInputId, original.workId);
  const { sequence, authority, validUntil, readable, fund } = records;
  const scope = head.reporting_perimeter;
  const scopeReadable = !scope || await mayReadScope(client, ctx, original.workId, scope);
  const profile = scopeReadable && records.profile && includesCompany(scope, records.profile.basis.companyId)
    ? records.profile : null;
  const consolidation = scope?.consolidationBasis?.toLowerCase();
  const perEntity = Boolean(scope && (scope.includedEntityIds.length > 1 ||
    consolidation && consolidation !== "standalone"));
  let { fingerprint } = records;
  // An input-specific comparison must not freeze the company's cash.
  // Read only the live ceiling after the same owner, root and company
  // authorization. Keep the signed evidence unchanged. Neither source
  // can raise the other's limit or supply a missing balance.
  if (profile?.workInputId && profile.basis.availableCash !== undefined) {
    const b = profile.basis;
    const { rows: [balance] } = await client.query<{ cash: unknown }>(`
      SELECT m#>'{basis,availableCash}' AS cash FROM (
        SELECT business_facts->'mandateV1' AS m FROM finnor_os.tenant_operating_profiles WHERE tenant_id=$1
      ) AS company WHERE NOT (m ? 'workInputId') AND m->>'version'='1'
        AND m->'root'=$2::jsonb AND m#>>'{basis,companyId}'=$3
        AND m#>>'{basis,reportingEntityId}'=$4 AND m#>>'{basis,perimeter}'=$5
        AND m#>>'{basis,currency}'=$6 AND m#>'{basis}' ? 'availableCash'`,
      [ctx.tenantId, JSON.stringify(profile.root), b.companyId, b.reportingEntityId, b.perimeter, b.currency]);
    if (balance) {
      const cash = OperatingBasis.shape.availableCash.safeParse(balance.cash);
      if (!cash.success || cash.data === undefined) delete b.availableCash;
      else if (fixed(cash.data) < fixed(profile.basis.availableCash)) b.availableCash = cash.data;
      fingerprint = sha256(profile);
    }
  }
  const { mandate, unknowns, conflict } = resolveMandate(original, profile, fund);
  if (scope && scopeReadable && !profile) {
    const missing = unknowns.indexOf("company and reporting perimeter");
    if (missing !== -1) unknowns[missing] = "finance records matching the selected companies and consolidation basis";
  }
  if (!readable) unknowns.unshift("current permission to inspect the accepted subject");
  if (perEntity) unknowns.push("independent consolidation of eligible company results");
  const financeAllowed = readable && !conflict && profile && await canExerciseAuthorityTx(ctx, { operation: "query",
    capability: "query:field_test_attribution", workId: original.workId, resource: { type: "external_organization", id: profile.basis.companyId }, risk: "low" }, client);
  if (profile?.basis.ledger && !conflict && !financeAllowed) unknowns.push("current permission to inspect finance evidence");
  let finance: MissionInspection["finance"] = null;
  if (financeAllowed) {
    try {
      finance = await resolveMissionFinance(client, ctx, mandate, reader, profile);
    } catch {
      // Do not let a malformed or inaccessible readback retain a cached amount.
      unknowns.push("readable, valid finance source history");
    }
  }
  const entityFinance = perEntity ? finance : null;
  if (perEntity) finance = null;
  if (!finance) unknowns.push("independent finance assessment");
  const { rows: [accepted] } = await client.query(`SELECT success_condition FROM finnor_os.work_objective_loops
    WHERE tenant_id=$1 AND work_id=$2 AND id=$3`, [mandate.tenantId, mandate.workId, mandate.loopId]);
  const { parseObjectiveSuccessCondition } = await import("./objective-success");
  unknowns.push(...settlementDuties(mandate, head.policy, finance?.supplementary),
    ...additionalDuties(parseObjectiveSuccessCondition(accepted?.success_condition).criteria));
  if (finance && profile?.programme && !finance.supplementary?.programme)
    unknowns.push("current matched programme, ledger and bank evidence");
  if (finance && profile?.obligationStatement && !finance.supplementary?.obligationStatement)
    unknowns.push("current independent finance and obligation statements");
  const gate = finance?.reconciliation.fieldGate;
  const settlement = gate?.status === "CLOSED" && gate.targetMetAtLowerBound
    ? await inspectSettlementTx(client, mandate) : null;
  if (settlement?.open) unknowns.push("verified execution and release of all outstanding responsibilities");
  // The measured shortfall belongs in gap. Treating it as missing evidence
  // would veto every scoped investigation that could close the gap.
  if (gate?.targetMetAtLowerBound && !settlement) unknowns.push("closed independent finance assessment at the accepted target");
  const source = finance?.source ?? null;
  const logs = operatingSources(profile);
  const scopeMatched = !scope || Boolean(profile);
  const worldAllowed = readable && scopeMatched && (!logs.length || await canReadOperatingWorldTx(client, ctx));
  const review = sequence > 0 ? profile?.deliveryReview : undefined;
  const studies = worldAllowed && !conflict ? await operatingCutTx(client, ctx, mandate, logs,
    review && { review, sequence, generation: head.generation, authority, policy: head.policy }) : [];
  const sources: OperatingSource[] = [];
  const { research, books, fieldEvidence: evidence, statements } = readable && scopeMatched
    ? await recallMissionEvidenceTx(client, ctx, mandate, head, conflict ? null : profile, recordSplit, sources, [...logs.flatMap(s => s.ids), ...(review ? [review.sourceId] : [])], journey => {
      if (!reservation || head.event !== "proposed" || !profile || conflict || !head.fieldEvidence || !worldAllowed) return;
      const ref = head.fieldEvidence.journeys.find(j=>j.forecast.basis===journey.forecast.basis);
      if (!ref || ref.perimeter?.status !== "seek") return;
      // Spend at most one already-reserved local check. Challenge the
      // entire book under both answers before opening the extra outcomes.
      const choices = (pass: boolean) => challengeStrategies(mandate,structuredClone(head.proposals),
        head.measures.gap,unknowns,head.policy,new Date(),{ ...head.fieldEvidence!,
          journeys: head.fieldEvidence!.journeys.map(j=>j===ref && pass ? journey : j) }).selected;
      if (same(choices(true),choices(false))) return;
      const spent = reservation;
      reservation = undefined;
      return spent;
    })
    : { research: [], fieldEvidence: undefined };
  // Clock-only changes in a role assignment have no grant-revision event.
  // Carry the earlier boundary into the same durable review timer.
  const fieldEvidence = validUntil && (!evidence?.recheckAt || Date.parse(validUntil) < Date.parse(evidence.recheckAt))
    ? { origins: [], journeys: [], limited: false, ...evidence, recheckAt: validUntil } : evidence;
  const canQueryWorld = worldAllowed && await worldScanAllowed(client, ctx, mandate);
  const liveProfile = conflict ? null : currentRecords(profile, fieldEvidence);
  const facts = liveProfile?.capacity;
  let capacity: MandateRevision["capacity"];
  if (facts) {
    // A planning feasibility check only. Dispatch still requires the native
    // effect, recipient, approval and standing-contact controls.
    const contact = !!facts.test && facts.currency === "USD" &&
      await canExerciseAuthorityTx(ctx, { operation: "action", capability: "action:send_message",
        resource: { type: "external_organization", id: facts.test.buyer }, workId: original.workId,
        exactAmountUsd: decimal(fixed(facts.test.cost)), risk: "high" }, client);
    capacity = compareCapacity(facts, mandate, availableHeadroom(mandate), contact, head.policy);
  }
  // A clock boundary is material even if no source writes a new row. Include
  // displaced options too, since they can change the cost of losing a winner.
  const now = Date.now();
  const operations = !conflict && sources.length ? readOperations(mandate, sources, now) : undefined;
  const operatingCut = operations && nextOperatingCut(operations, now);
  const expired = profile?.opportunities?.flatMap((p,i) =>
    (latestOpportunityStart(p, mandate) ?? Infinity) <= now ? [i] : []) ?? [];
  const evidenceDigest = sha256({
    ...(scope && { scope, scopeReadable, entityAssessment: entityFinance?.source ?? null }),
    ...(books?.length && { jobAvailability:books.map(b=>[b.version,b.original,Number.isFinite(b.committed)]) }),
    ...(logs.length && {worldAllowed, studies}), operatingCut: operatingCut ?? null, settlement, ...(expired.length && { expired }), supplementary: finance?.supplementary ?? null, capacity: capacity ?? null, principal: ctx.userId, policy: head.policy ?? null, authority, fingerprint, readable, source, unknowns, research, fieldEvidence, fund, ...(readable && mandate.root && !canQueryWorld && {worldScan:"restricted"}) }).slice(7);
  const current: MandateRevision = { ...head, evidenceSequence: sequence, mandate, research, fieldEvidence, fund, capacity, authorityRevision: authority, ownerId: ctx.userId, evidenceDigest, source, unknowns,
    measures: emptyMeasures(mandate.intent.target) };
  const perEntityFinance = perEntity && profile && !conflict ? {
    companyId: profile.basis.companyId,
    netProfit: entityFinance?.reconciliation.fieldAttributionLedger.attributableNetProfitAfterCosts ?? null,
  } : undefined;
  if (finance) {
    const { fieldAttributionLedger: ledger, programmeOpportunityLedger: estimates } = finance.reconciliation;
    const fieldLower = fixed(ledger.attributableNetProfitAfterCosts!.lower);
    const programmeLower = fixed(finance.supplementary?.programmeProfitLower ?? ledger.attributableNetProfitAfterCosts!.lower);
    const difference = fixed(mandate.intent.target!) - (fieldLower < programmeLower ? fieldLower : programmeLower);
    current.measures = { ...current.measures, ...finance.supplementary, gap: decimal(difference > 0n ? difference : 0n),
      incrementalCosts: ledger.incrementalCosts, netProfit: ledger.attributableNetProfitAfterCosts,
      recognizedGrossBenefit: ledger.recognizedGrossBenefit, projected: estimates.pending };
  }
  // A long inspection may straddle a role or source boundary. Never
  // publish or commit a projection known to have expired during this read.
  if (fieldEvidence?.recheckAt && !(await client.query(
    "SELECT 1 WHERE clock_timestamp() < $1::timestamptz", [fieldEvidence.recheckAt])).rowCount) {
    throw new WorkTransitionConflictError("Evidence changed during inspection. Read the current decision again.");
  }
  return { evidenceDigest, current, finance, perEntityFinance, books: conflict ? undefined : books, studies, operations, statements: conflict ? undefined : statements, settlement, profile: liveProfile, readable, scopeReadable, canQueryWorld };
}

/** Read-only projection. The GET never acknowledges a signal or schedules work.
 * Thread, canvas and Work reads all use the same current-owner and source checks. */
export async function readMandateProgress(ctx: TenantContext, workId: string, financeRead?: FinanceRead): Promise<MandateRevision | null> {
  if (ctx.role !== "owner" || ctx.employeeId !== ctx.userId) return null;
  return withTenant(ctx.tenantId, db => readMandateProgressTx(db, ctx, workId, financeRead), ctx.userId);
}

export async function readMandateProgressTx(db: Db, ctx: TenantContext, workId: string, financeRead?: FinanceRead) {
  if (ctx.role !== "owner" || ctx.employeeId !== ctx.userId) return null;
  const client = transactionClient(db);
  const head = await mandateHeadTx(client, ctx.tenantId, workId);
  if (!head || head.current.ownerId !== ctx.userId) return null;
  const { rows: [owner] } = await client.query(`SELECT coalesce(w.current_owner_id,w.created_by) AS id
    FROM finnor_os.works w JOIN finnor_os.work_objective_loops l ON l.tenant_id=w.tenant_id AND l.work_id=w.id
    WHERE w.tenant_id=$1 AND w.id=$2 AND l.id=$3 AND l.revision=$4
      AND l.success_condition#>>'{economic,workInputId}'=$5`,
    [ctx.tenantId, workId, head.current.mandate.loopId, head.current.generation, head.current.mandate.workInputId]);
  if (owner?.id !== ctx.userId) return null;
  const { current, readable, scopeReadable, perEntityFinance, profile } = await inspectMissionTx(client, ctx, head.current, financeRead);
  if (!readable || !profile && current.mandate.basis && !head.current.reporting_perimeter) return null;
  if (!profile && current.mandate.basis) current.mandate = { ...current.mandate, basis: null };
  // A conditional inquiry can expire independently of the funded plan.
  // Suppress the inquiry on read without withdrawing the funded work.
  for (const p of current.proposals) {
    const review = p.production;
    if (review?.exchange && (!review.incumbent || Date.parse(review.exchange.until) <= Date.now()))
      delete review.exchange;
  }
  const expired = current.proposals.some(p => current.selected.includes(p.key) &&
    p.allocation?.latestStartAt && Date.parse(p.allocation.latestStartAt) <= Date.now());
  if (head.dirty || head.current.evidenceDigest !== current.evidenceDigest || expired ||
      current.proposals.some(p => isFrozenProposal(p, current.policy))) {
    current.proposals = [];
    delete current.organization;
    delete current.stress;
    delete current.method;
    delete current.lesson;
    delete current.incident;
    current.readId = null;
    delete current.decisionRead;
    current.selected = [];
    current.uncovered = current.measures.gap;
    current.bindingConstraint = current.unknowns[0] ?? null;
    // A changed source may revoke access to the names, rationale and
    // estimates behind the old plan. Keep the duty, never its stale prose.
    const redact = (d: EvidenceDuty): EvidenceDuty => ({
      kind: d.kind, ownerId: current.ownerId, root: current.mandate.root, dueAt: d.dueAt, expiresAt: d.expiresAt,
      reason: expired ? "A start window closed. Review remaining options." : "Recheck the plan against current evidence.",
    });
    current.pending = current.pending.map(redact);
    if (current.event === "verified" && (current.unknowns.length || !same(current.source, head.current.source) || !same(current.measures, head.current.measures))) {
      current.event = "withdrawn";
      current.next = duty("review", "Reassess the corrected finance record.", current.mandate.root, null);
    } else if (!["paused", "complete", "cancelled"].includes(current.next.kind)) {
      // A read cannot acknowledge a changed cut. Withdraw the actionable
      // instruction as well as its old evidence and proposal identifiers.
      current.next = duty("observe", "Recheck current evidence before using an earlier decision.", current.mandate.root, null);
    }
  }
  await assertCurrentEmployeeWorkOwnerTx(db, ctx.tenantId, workId, ctx.userId);
  if (!scopeReadable) delete current.reporting_perimeter;
  current.perEntityFinance = perEntityFinance;
  const baseline = profile?.basis.baseline;
  const period = current.mandate.period;
  const comparable = !current.perEntityFinance && baseline && period && profile?.basis.currency === current.mandate.reportingCurrency &&
    baseline.matchedMetric === current.mandate.intent.metric &&
    sameInstant(baseline.period.startAt, period.startAt) && sameInstant(baseline.period.endAt, period.endAt);
  const selected = current.proposals.filter(p => current.selected.includes(p.key));
  current.holdBaseline = {
    incrementalProfit: "0",
    baselineProfit: comparable ? baseline.withoutProgramme : null,
    opportunityCost: selected.length && selected.every(p => p.projectedNet !== null) ?
      decimal(selected.reduce((sum, p) => sum + fixed(p.projectedNet!), 0n)) : null,
  };
  current.evidenceDuties = evidenceDutiesFor(current);
  return current;
}

function mayReadScopeCompany(client: PoolClient, ctx: TenantContext, workId: string, id: string) {
  return canExerciseAuthorityTx(ctx, { operation: "query", capability: "query:company_context", workId,
    resource: { type: "external_organization", id }, risk: "low" }, client);
}

type ScopeInput = typeof ReportingPerimeter._input;

async function mayReadScope(client: PoolClient, ctx: TenantContext, workId: string, scope: ScopeInput) {
  for (const id of [...scope.includedEntityIds, ...scope.excludedEntityIds]) {
    if (!await mayReadScopeCompany(client, ctx, workId, id)) return false;
  }
  return true;
}

export async function mandateScope(ctx: TenantContext, workId: string,
  change?: { scope: ScopeInput; expectedRevision?: number }) {
  if (ctx.role !== "owner" || ctx.employeeId !== ctx.userId) throw new WorkControlAuthorizationError();
  return withTenant(ctx.tenantId, async db => {
    if (change) await lockTenantMaterialCutTx(db, ctx.tenantId);
    const client = transactionClient(db);
    const { rows: [loop] } = await client.query(`SELECT id,state,revision,
      success_condition#>>'{economic,workInputId}' AS input
      FROM finnor_os.work_objective_loops WHERE tenant_id=$1 AND work_id=$2
      ${change ? "FOR NO KEY UPDATE" : ""}`, [ctx.tenantId, workId]);
    await assertCurrentEmployeeWorkOwnerTx(db, ctx.tenantId, workId, ctx.userId);
    await lockCurrentAuthorityTx(ctx, client);
    const head = (await mandateHeadTx(client, ctx.tenantId, workId, Boolean(change)))?.current;
    if (!head || !loop || head.ownerId !== ctx.userId || loop.id !== head.mandate.loopId ||
        loop.input !== head.mandate.workInputId || loop.revision !== head.generation ||
        (head.mandate.root && !await canExerciseAuthorityTx(ctx,
          queryAuthorityRequest({ intent: "pe_world_state", root: head.mandate.root }, workId), client)))
      throw new WorkControlAuthorizationError();
    const editable = ["continue", "waiting", "blocked"].includes(loop.state);
    const authorized = async (ids?: string[]) => {
      const { rows } = await client.query<{ id: string; name: string }>(`
        SELECT id,name FROM finnor_os.external_organizations
        WHERE tenant_id=$1 AND active AND ($2::uuid[] IS NULL OR id=ANY($2::uuid[]))
        ORDER BY name,id ${change ? "FOR SHARE" : ""}`, [ctx.tenantId, ids ?? null]);
      const companies = [];
      for (const row of rows) if (await mayReadScopeCompany(client, ctx, workId, row.id)) companies.push(row);
      return companies;
    };
    if (!change) {
      const companies = await authorized();
      const ids = new Set(companies.map(company => company.id));
      const scope = head.reporting_perimeter;
      const visible = scope && [...scope.includedEntityIds, ...scope.excludedEntityIds].every(id => ids.has(id));
      return {
        revision: head.revision, editable, companies, scope: visible ? scope : null,
        ownershipNote: "Only included companies can contribute to this target. Selecting a company does not establish an ownership share or control.",
        consolidationNote: "Consolidated profit removes transactions between included companies. Finance must verify ownership, eliminations and a matching baseline before any profit is counted.",
      };
    }
    const scope = ReportingPerimeter.parse(change.scope);
    scope.includedEntityIds = scope.includedEntityIds.map(id => id.toLowerCase()).sort();
    scope.excludedEntityIds = scope.excludedEntityIds.map(id => id.toLowerCase()).sort();
    if (!editable || (change.expectedRevision !== undefined && change.expectedRevision !== head.revision))
      throw new WorkTransitionConflictError("The mandate changed. Refresh before saving the scope.");
    const ids = [...scope.includedEntityIds, ...scope.excludedEntityIds];
    if ((await authorized(ids)).length !== ids.length) throw new WorkControlAuthorizationError();
    const mandate = head.mandate.basis && !includesCompany(scope, head.mandate.basis.companyId)
      ? { ...head.mandate, basis: null } : head.mandate;
    if (mandate === head.mandate && same(scope, head.reporting_perimeter)) return { revision: head.revision, scope };
    const now = new Date();
    const unknowns = [...new Set([
      ...head.unknowns.filter(x => x !== "company and reporting perimeter"),
      "finance records matching the selected companies and consolidation basis", "independent finance assessment",
    ])];
    const next = head.next.kind === "paused" ? head.next :
      duty("observe", "Verify financial records for the selected companies.", head.mandate.root, now);
    const revised = await appendMandateRevisionTx(client, {
      ...head, mandate, reporting_perimeter: scope, revision: head.revision + 1, event: "observed",
      observedAt: now.toISOString(), evidenceDigest: null, source: null, readId: null, unknowns,
      proposals: [], selected: [], pending: [], next, uncovered: head.mandate.intent.target,
      bindingConstraint: unknowns[0] ?? null, measures: emptyMeasures(head.mandate.intent.target),
      holdBaseline: undefined, perEntityFinance: undefined, capacity: undefined, decisionRead: undefined, organization: undefined, research: [],
      fieldEvidence: undefined, lesson: undefined, method: undefined, stress: undefined, incident: undefined, missingRead: undefined,
    }, false, mandate !== head.mandate);
    await client.query("UPDATE finnor_os.work_mandate_watches SET dirty=true WHERE tenant_id=$1 AND work_id=$2",
      [ctx.tenantId, workId]);
    return { revision: revised.revision, scope };
  }, ctx.userId);
}

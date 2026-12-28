import { createHash } from "node:crypto";
import { sql } from "drizzle-orm";
import type { CandidatePlan, GoalSpec, ConstraintSet, PlanningWorldSnapshot } from "@finnor/planning";
import type { TenantContext } from "@finnor/shared-types";
import { canExerciseAuthority } from "@finnor/authority";
import { DOCUMENT_SOURCE_REVISION_EVENT, latestWorkInput, withTenant } from "@finnor/db";
import { OperatingInteractionContextSchema } from "@finnor/policy-schema";
import { readStoredEconomicRecord } from "../../private-equity/src/economic-store";
import { parseFieldTestMandate } from "../../epistemic-runtime/src/field-test-attribution";
import { canRegisterDocumentWake, wakeDocumentReadable } from "../../private-equity/src/economic-orchestration/document-wake";
import { effectiveInteractionTargets } from "./interaction-context";
import { ProfitBasis, compareProgrammes, rollingEnd, type ProfitTarget } from "./profit-objective";

const materialFields = ["reporting perimeter", "currency", "net profit baseline", "matched comparator",
  "incremental costs", "liquidity floor and cash", "dated obligations", "approval limits", "reserved decisions"];

/** Never treat a selected file as finance sign-off. A missing preregistration only
 * permits planning. Independent recognition requires a prospective S7 mandate. */
export async function profitRecords(ctx: TenantContext, workId: string, inputId: string, target: ProfitTarget) {
  if (ctx.role !== "owner" || ctx.employeeId && ctx.employeeId !== ctx.userId) return null;
  const row = await latestWorkInput(ctx.tenantId, workId);
  if (!row || row.id !== inputId || row.createdBy !== ctx.userId || row.instructionText.trim() !== target.statement) return null;
  const interaction = OperatingInteractionContextSchema.safeParse(row.contextSnapshot);
  if (!interaction.success) return null;
  const docs = effectiveInteractionTargets(interaction.data).filter(r => r.entityType === "document");
  if (docs.length !== 1) return null;
  const documentId = docs[0]!.entityId;
  if (!await canExerciseAuthority(ctx, { operation: "query", capability: "query:pe_world_state", risk: "low", workId,
    resources: [{ type: "work", id: workId }, { type: "document", id: documentId }] })) return null;
  const record = await withTenant(ctx.tenantId, async db => {
    const head = { source_ref: sql`v.source_ref`, source_system: sql`v.source_system` };
    return (await db.execute(sql`SELECT v.id, v.byte_sha256, c.bytes FROM finnor_os.documents d
      JOIN finnor_os.document_version_heads h ON h.tenant_id=d.tenant_id AND h.document_id=d.id
      JOIN finnor_os.document_versions v ON v.tenant_id=h.tenant_id AND v.document_id=d.id AND v.id=h.version_id
      JOIN finnor_os.document_version_contents c ON c.tenant_id=d.tenant_id AND c.version_id=v.id
      WHERE ${wakeDocumentReadable(ctx.tenantId, documentId, ctx.userId, head, head)}
        AND EXISTS (SELECT 1 FROM finnor_os.works w WHERE w.tenant_id=d.tenant_id AND w.id=${workId}::uuid
          AND coalesce(w.current_owner_id,w.created_by)=${ctx.userId}::uuid
          AND finnor_os.current_work_input_id(w.tenant_id,w.id)=${inputId}::uuid)
        AND h.kind='current' AND h.head_key='default' AND c.media_type='application/json' AND octet_length(c.bytes)<=32768`)).rows[0];
  }, ctx.userId);
  if (!record || createHash("sha256").update(record.bytes as Buffer).digest("hex") !== record.byte_sha256) return null;
  const basis = ProfitBasis.parse(JSON.parse((record.bytes as Buffer).toString("utf8")));
  if (basis.ownerId !== ctx.userId || Date.parse(basis.asOf) > Date.now() || Date.parse(basis.expiresAt) <= Date.now() ||
      target.portfolio && basis.scope !== "portfolio" || target.currency && target.currency !== basis.currency ||
      !target.currency && !["USD", "CAD", "AUD", "NZD", "SGD", "HKD"].includes(basis.currency)) return null;
  if (basis.opportunity && basis.opportunity.currency !== basis.currency) return null;
  const fiscal = target.period.kind === "next_fiscal" && basis.nextFiscalYear;
  const start = fiscal ? Date.parse(fiscal.start) : row.createdAt.getTime();
  const end = fiscal ? Date.parse(fiscal.end) : rollingEnd(target, row.createdAt)?.getTime();
  if (!end || start < row.createdAt.getTime() || end <= start) return null;
  const profile = { basis, start, end, documentId, version: String(record.id) };
  if (basis.mandateId === null) return { ...profile, mandateRef: null };
  const registration = await readStoredEconomicRecord({ auth: ctx }, basis.mandateId);
  if (registration.kind !== "PREREGISTRATION" || registration.payload.mode !== "PROSPECTIVE") return null;
  const mandate = parseFieldTestMandate(registration.payload.mandate);
  if (mandate.reportingEntityId !== basis.reportingEntityId || mandate.currency !== basis.currency ||
      mandate.episodeId !== workId || !/^\d+(?:\.\d{1,2})?$/.test(mandate.targetAdditionalNetProfit)) return null;
  const [whole, fractional = ""] = mandate.targetAdditionalNetProfit.split(".");
  if (BigInt(whole + fractional.padEnd(2, "0")).toString() !== target.targetMinor) return null;
  if (start !== Date.parse(mandate.periodStartAt) || end !== Date.parse(mandate.periodEndAt)) return null;
  return { ...profile, mandateRef: registration.ref };
}

export async function proposeProfitStep(ctx: TenantContext, target: ProfitTarget, goal: GoalSpec, constraints: ConstraintSet,
  snapshot: PlanningWorldSnapshot, persistent: boolean) {
  const records = persistent ? await profitRecords(ctx, goal.workId, goal.workInputId, target).catch(() => null) : null;
  const supports = goal.criteria.map(c => c.id);
  const check = (key: string) => goal.criteria.map((c, i) => ({ kind: "check" as const, key: "verify_" + i, criterionId: c.id, dependsOn: [key] }));
  const base = { metric: target.metric, targetMinor: target.targetMinor, period: target.period, recognizedProfitMinor: null,
    verifiedCashMinor: null, attributableProfitMinor: null, ambitionMultiple: 100, measuredMultiple: null };
  if (!records) {
    const missingFields = materialFields.filter(f => f !== "currency" || !target.currency);
    if (target.period.kind !== "rolling") missingFields.push(target.period.kind === "next_fiscal" ? "fiscal calendar" : "reporting period");
    const plan: CandidatePlan = { version: 1, candidateKey: "resolve-profit-basis", nodes: [
      { key: "basis", kind: "action", actionType: "clarification_request", supports, payload: { missingFields,
        question: "Which authorized finance and treasury records establish the " + missingFields.join(", ") + "?",
        context: "The accepted target remains open. No independent incremental net profit has been verified." } }, ...check("basis")] };
    return { plan, assessment: { ...base, proof: "BASIS_UNAVAILABLE", projectedGapMinor: null, missingFields } };
  }
  const { basis } = records;
  const assessment = { ...base, ...compareProgrammes(target, basis),
    reportingEntityId: basis.reportingEntityId, scope: basis.scope, comparator: basis.comparator,
    baselineNetProfitMinor: basis.baselineNetProfitMinor, incrementalCosts: basis.incrementalCosts, mandateRef: records.mandateRef, sourceVersionId: records.version,
    acceptedStart: new Date(records.start).toISOString(), acceptedEnd: new Date(records.end).toISOString(), currency: basis.currency };
  const root = snapshot.businessRoot;
  // A world-state read inspects the same root for all proposals. Repeat only
  // on a new evidence version. Plan retries are owned by the Work runtime.
  const inspected = await withTenant(ctx.tenantId, async db => (await db.execute(sql`
    SELECT 1 FROM finnor_os.work_plan_revisions
    WHERE tenant_id=${ctx.tenantId}::uuid AND work_id=${goal.workId}::uuid AND work_input_id=${goal.workInputId}::uuid
      AND validation->'profitAssessment'->>'sourceVersionId'=${records.version}
      AND validation->'profitAssessment' ? 'investigationId'
      AND (validation->'methodDecision'->>'answerDigest' IS NULL OR EXISTS (
        SELECT 1 FROM finnor_os.work_query_executions q
        WHERE q.tenant_id=work_plan_revisions.tenant_id AND q.work_id=work_plan_revisions.work_id
          AND q.work_input_id=work_plan_revisions.work_input_id AND q.status='succeeded'
          AND q.intent='reviewed_analysis_v1' AND q.result_summary->>'sourceVersionId'=${records.version}
          AND q.result_summary->>'answerDigest'=validation->'methodDecision'->>'answerDigest'))
      LIMIT 1`)).rows.length > 0, ctx.userId);
  const candidates = basis.investigations.filter(read => read.constraint === assessment.bindingConstraint &&
    read.root.entityType === root?.entityType && read.root.entityId === root.entityId &&
    read.costMicros <= constraints.budgets.maxEstimatedCostMicros).sort((a, b) => a.costMicros - b.costMicros || a.id.localeCompare(b.id));
  if (!inspected && assessment.projectedGapMinor !== "0" && constraints.budgets.maxQueries > 0 &&
      snapshot.capabilities.some(c => c.capability === "query:pe_world_state" && c.available && c.health === "available") &&
      constraints.allowedCapabilities.includes("query:pe_world_state") && !constraints.prohibitedCapabilities.includes("query:pe_world_state")) {
    for (const read of candidates) {
      if (!await canExerciseAuthority(ctx, { operation: "query", capability: "query:pe_world_state", risk: "low",
        resource: { type: read.root.entityType, id: read.root.entityId }, workId: goal.workId })) continue;
      const plan: CandidatePlan = { version: 1, candidateKey: "inspect-profit-constraint", nodes: [
        { kind: "query", key: "inspect", request: { intent: "pe_world_state", root: read.root }, supports }, ...check("inspect")] };
      return { plan, assessment: { ...assessment, investigationId: read.id, estimatedMicros: read.costMicros } };
    }
  }
  const pendingDecision = Boolean(basis.opportunity && !inspected && assessment.projectedGapMinor !== "0" &&
    assessment.bindingConstraint === "opportunity_set" && Date.now() < records.end);
  if (!records.mandateRef || !await canRegisterDocumentWake({ ...ctx, employeeId: ctx.userId }, goal.workId, records.documentId)) {
    const missing = !records.mandateRef ? "prospective independent attribution mandate" : "readable evidence update source";
    const plan: CandidatePlan = { version: 1, candidateKey: "resolve-profit-evidence", nodes: [
      { key: "evidence", kind: "action", actionType: "clarification_request", supports,
        payload: { missingFields: [missing], question: "Which approved record establishes the " + missing + "?" } }, ...check("evidence")] };
    return { plan, pendingDecision, assessment: { ...assessment, missingFields: [missing] } };
  }
  // Event-driven recovery spends no additional provider calls while waiting.
  const plan: CandidatePlan = { version: 1, candidateKey: "await-profit-evidence", nodes: [
    { kind: "wait", key: "refresh", supports, waitFor: { eventType: DOCUMENT_SOURCE_REVISION_EVENT, applicationRef: "current:default",
      resource: { type: "document", id: records.documentId } }, deadlineAt: new Date(records.end).toISOString() }, ...check("refresh")] };
  return { plan, pendingDecision, assessment };
}

// Only the economic owner can close its gate. A stale view or a component
// assessment cannot discharge the parent obligation.
export async function verifyProfitObjective(tenantId: string, workId: string, loopId: string, target: ProfitTarget) {
  const row = await withTenant(tenantId, async db => (await db.execute(sql`
    SELECT l.created_by, i.id, l.deadline_at FROM finnor_os.work_objective_loops l
    JOIN finnor_os.works w ON w.tenant_id=l.tenant_id AND w.id=l.work_id
    JOIN finnor_os.work_inputs i ON i.tenant_id=l.tenant_id AND i.work_id=w.id AND i.id=finnor_os.current_work_input_id(w.tenant_id,w.id)
    JOIN finnor_os.users u ON u.tenant_id=l.tenant_id AND u.id=l.created_by AND u.role='owner' AND u.status='active'
    WHERE l.tenant_id=${tenantId}::uuid AND l.id=${loopId}::uuid AND w.id=${workId}::uuid AND l.objective=${target.statement}
      AND coalesce(w.current_owner_id,w.created_by)=u.id AND i.created_by=u.id`)).rows[0]);
  if (!row) return null;
  const userId = String(row.created_by);
  const auth = { tenantId, userId, employeeId: userId, role: "owner" as const };
  const source = await profitRecords(auth, workId, String(row.id), target);
  if (!source?.mandateRef || new Date(row.deadline_at as Date).getTime() !== source.end || Date.now() < source.end) return null;
  const { readEnterpriseFieldTestLedgerHistory, readEnterpriseFieldTestValue } = await import("../../private-equity/src/enterprise-field-test-ledger");
  const history = await readEnterpriseFieldTestLedgerHistory({ auth }, { mandateRecordId: source.mandateRef.id });
  if (!history.complete) return null;
  const latest = history.records.at(-1);
  if (!latest || latest.kind !== "ASSESSMENT" || latest.estimandId !== source.mandateRef.id) return null;
  const assessment = latest.payload.reconciliation as import("../../shared-types/src/field-test-attribution").FieldTestReconciliationResult | undefined;
  if (!assessment || assessment.mandateRef.contentDigest !== source.mandateRef.contentDigest ||
      !assessment.fieldGate.independentFieldEvidenceEstablished || !assessment.fieldGate.targetMetAtLowerBound ||
      assessment.fieldGate.status !== "CLOSED" || !assessment.fieldAttributionLedger.completeCosts ||
      !assessment.fieldAttributionLedger.claimCurrent || !assessment.priceLeakage?.completeEligibleCohort) return null;
  const current = await readEnterpriseFieldTestValue({ auth }, latest.ref.id);
  if (current.status !== "AS_RECONCILED" || !current.recognized || !current.attributed ||
      current.currency !== source.basis.currency || current.reportingEntityId !== source.basis.reportingEntityId ||
      Date.parse(current.asOf) !== source.end || current.comparison !== "CLUSTER_CONTROL") return null;
  return latest.ref.id;
}

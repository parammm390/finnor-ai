import { createHash } from "node:crypto";
import { sql } from "drizzle-orm";
import { z } from "zod";
import { evaluateAuthorityTx } from "@finnor/authority";
import { loadDocumentVersion } from "@finnor/data-platform";
import { exactInstant, parseExactInstant, canReadEmployeeWork, withTenantTransaction, type Db } from "@finnor/db";
import { readStandingSettlement } from "../../db/standing-settlement";
import { OfficePackage } from "@finnor/ooxml";
import { sha256 } from "@finnor/planning";
import type { TenantContext } from "@finnor/shared-types";
import { parseWorkbook } from "@finnor/spreadsheet-ir";
import { authorizedDocumentWake, wakeDocumentReadable } from "@finnor/private-equity/src/economic-orchestration/document-wake";
import { compareSourcingIndications } from "@finnor/private-equity/src/economic-orchestration/sourcing-indication";
import { compareEligibilityDistributions } from "@finnor/private-equity/src/economic-orchestration/eligibility-distribution";
import { commercialTerms, proposeCommercialChoices } from "./commercial-choices";

const wake = z.object({
  workId: z.uuid(), objectiveLoopId: z.uuid(), workInputId: z.uuid(), tenantId: z.uuid(), principalId: z.uuid(),
  incumbentPlanRevisionId: z.uuid(), incumbentPlanRevision: z.int().positive(), objectiveRevision: z.int().positive(),
  eventId: z.uuid(), documentId: z.uuid(), previousVersionId: z.uuid(), versionId: z.uuid(),
  sourceByteSha256: z.string(), previousByteSha256: z.string(), decisionAt: z.string(), digest: z.string(),
});

async function activePlan(db: Db, tenant: string, employee: string, workId: string) {
  const { rows } = await db.execute(sql`
    SELECT p.id, p.parent_revision_id, p.work_input_id, p.objective_loop_id, p.planner_attempt_id,
           l.revision, l.success_condition->>'documentDecisionKind' AS kind,
           CASE WHEN l.success_condition->>'documentDecisionKind'='sourcing'
             THEN p.planning_snapshot->'sourcingDecision' ELSE p.planning_snapshot->'eligibilityDecision' END AS decision,
           ${exactInstant(sql`l.deadline_at`)} AS deadline_at, l.max_steps-l.step_count AS steps, l.max_queries-l.query_count AS queries,
           l.max_actions-l.action_count AS actions, (l.max_estimated_cost_micros-l.reserved_estimated_cost_micros)::text AS micros
      FROM finnor_os.work_plan_revisions p
      JOIN finnor_os.work_objective_loops l ON l.tenant_id=p.tenant_id AND l.id=p.objective_loop_id AND l.work_id=p.work_id
      JOIN finnor_os.works w ON w.tenant_id=p.tenant_id AND w.id=p.work_id
      JOIN finnor_os.users u ON u.tenant_id=w.tenant_id AND u.id=coalesce(w.current_owner_id,w.created_by) AND u.status='active'
     WHERE p.tenant_id=${tenant}::uuid AND p.work_id=${workId}::uuid AND u.id=${employee}::uuid
       AND p.status='active' AND p.work_input_id=finnor_os.current_work_input_id(p.tenant_id,p.work_id)
       AND l.state IN ('continue','waiting','awaiting_approval') AND l.deadline_at>clock_timestamp()
       AND w.status NOT IN ('failed','completed','cancelled')
       AND l.success_condition->>'documentDecisionKind' IN ('sourcing','portfolio_rebate','eligibility')
     LIMIT 2`);
  return rows.length === 1 ? rows[0] : undefined;
}

/** A synthetic sourcing workbook may propose terms in a single literal cell.
 * The document cannot grant an information release, option, vote or payment.
 * The existing comparison, including the exclusivity hold, remains intact. */
function conditionalAnnex(bytes: Buffer, unit: string, currency: string, ceiling: string) {
  const book = parseWorkbook(new OfficePackage(bytes));
  const name = "Commercial alternatives TEST v1";
  const sheets = book.sheets.filter(s => s.name === name);
  if (!sheets.length) return null;
  const cells = book.nodes.filter(n => n.kind === "cell" && n.data.sheet === name);
  const cell = cells[0];
  if (sheets.length !== 1 || cells.length !== 1 || !cell || cell.data.address !== "A1" || cell.data.formula !== null
      || !["inlineStr", "s", "str"].includes(String(cell.data.type)) || typeof cell.data.value !== "string"
      || cell.data.value.length > 32_000) return { error: "ambiguous-annex" } as const;
  let value: unknown;
  try { value = JSON.parse(cell.data.value); } catch { return { error: "invalid-annex" } as const; }
  const terms = commercialTerms.safeParse(value);
  // Only the literal, compact representation is supported. Duplicate keys,
  // coerced numbers or other ambiguous encodings require source correction.
  if (JSON.stringify(value) !== cell.data.value || !terms.success || terms.data.unit !== unit || terms.data.currency !== currency
      || BigInt(terms.data.spendingLimit) > BigInt(ceiling)) return { error: "incompatible-annex" } as const;
  return { terms: terms.data, anchor: { sheet: name, address: "A1", id: cell.id, hash: cell.hash } };
}

/** Private signed Work projection. Reconstruct the comparison from both
 * immutable versions. Never persist a new financial answer in a shared plan. */
export async function readCommercialReview(ctx: TenantContext, workId: string, signal?: AbortSignal) {
  const { tenantId, employeeId } = ctx;
  if (!employeeId || ctx.userId !== employeeId || !z.uuid().safeParse(workId).success) return null;
  const plan = await withTenantTransaction(tenantId, { userId: employeeId, readOnly: true }, async db =>
    await canReadEmployeeWork(tenantId, workId, employeeId, db) ? activePlan(db, tenantId, employeeId, workId) : null);
  const deadlineAt = parseExactInstant(plan?.deadline_at);
  if (!plan || !deadlineAt) return null;
  const parsed = wake.safeParse(plan.decision);
  if (!parsed.success) return null;
  const { digest, ...binding } = parsed.data;
  const { documentId, versionId, previousVersionId, decisionAt, objectiveLoopId, workInputId, sourceByteSha256 } = binding;
  if (binding.workId !== workId || binding.tenantId !== tenantId || binding.principalId !== employeeId
      || workInputId !== plan.work_input_id || objectiveLoopId !== plan.objective_loop_id
      || binding.incumbentPlanRevisionId !== plan.parent_revision_id || binding.objectiveRevision !== plan.revision
      || !(Date.parse(decisionAt) <= Date.now())) return null;
  const source = await authorizedDocumentWake(ctx, binding);
  if (!source || source.eventId !== binding.eventId || source.versionId !== versionId || source.documentId !== documentId
      || source.digest !== sourceByteSha256 || source.previousVersionId !== previousVersionId) return null;
  signal?.throwIfAborted();
  return withTenantTransaction(tenantId, { userId: employeeId }, async (db, client) => {
    const before = await loadDocumentVersion(db, tenantId, documentId, previousVersionId);
    const after = await loadDocumentVersion(db, tenantId, documentId, versionId);
    if (!before || !after || before.version.format !== "xlsx" || after.version.format !== "xlsx"
        || after.version.parent_version_id !== previousVersionId || before.version.byte_sha256 !== binding.previousByteSha256
        || after.version.byte_sha256 !== sourceByteSha256 || [before, after].some(v =>
          createHash("sha256").update(v.bytes).digest("hex") !== v.version.byte_sha256)) return null;
    const readable = async () => (await db.execute(sql`SELECT 1 FROM finnor_os.documents d
      JOIN finnor_os.document_version_heads h ON h.tenant_id=d.tenant_id AND h.document_id=d.id
      WHERE h.kind='current' AND h.head_key='default' AND h.version_id=${versionId}::uuid
        AND ${wakeDocumentReadable(tenantId, documentId, employeeId, before.version, after.version)}`)).rows.length === 1;
    if (!await readable()) return null;
    const previous = { documentId, versionId: previousVersionId, byteSha256: binding.previousByteSha256, bytes: before.bytes };
    const current = { documentId, versionId, byteSha256: sourceByteSha256, bytes: after.bytes };
    const decision = plan.kind === "sourcing" ? compareSourcingIndications(previous, current, decisionAt)
      : compareEligibilityDistributions(previous, current, decisionAt, plan.kind === "portfolio_rebate" ? "portfolio_rebate" : "eligibility");
    if (sha256({ ...binding, ...decision }) !== digest) return null;
    const latest = Math.min(Date.parse(deadlineAt), Date.parse(decision.latestSafeDate ?? ""));
    if (!(Date.now() < latest)) return null;

    const sourcing = "screen" in decision ? decision.screen?.revised.terms : null;
    const calculation = "calculation" in decision ? decision.calculation : null;
    const economics = (() => {
      if (sourcing) return { currency: sourcing.currency, indication: sourcing.indicated_enterprise_value_minor,
        screenOnlyCeiling: sourcing.test_screen_ceiling_minor, exclusivity: "unproven" };
      if (!calculation) return null;
      const { incumbent, revised } = calculation;
      const displaced = BigInt(incumbent.netMinor) > 0n ? BigInt(incumbent.netMinor) : 0n;
      // Must strictly improve over both the incumbent and declining.
      const ceiling = BigInt(revised.grossMinor) - displaced - 1n;
      return { currency: revised.terms.currency, maxTotalCostMinor: ceiling < 0n ? null : String(ceiling),
        incrementalRoomMinor: String(ceiling - BigInt(revised.terms.cost_minor_units)),
        defeatingTotalCostMinor: String(ceiling + 1n), incumbentNetMinor: incumbent.netMinor, revisedNetMinor: revised.netMinor };
    })();
    const annex = sourcing ? conditionalAnnex(after.bytes, sourcing.opportunity_id, sourcing.currency, sourcing.test_screen_ceiling_minor) : null;
    const prior = sourcing && annex && "terms" in annex
      ? conditionalAnnex(before.bytes, sourcing.opportunity_id, sourcing.currency, sourcing.test_screen_ceiling_minor) : null;
    const authority = await evaluateAuthorityTx(ctx, { operation: "query", capability: "query:pe_world_state", risk: "low",
      workId, resources: [{ type: "work", id: workId }, { type: "document", id: documentId }] }, client);
    if (authority.outcome !== "allowed" || authority.reasonCode !== "grant_allows" || authority.employeeId !== employeeId) return null;
    const remaining = { actions: Number(plan.actions), queries: Number(plan.queries), steps: Number(plan.steps),
      estimatedCostMicros: String(plan.micros) };
    const exploration = annex && "terms" in annex && annex.terms ? {
      anchor: annex.anchor, conditionalOnly: true,
      result: proposeCommercialChoices(annex.terms, {
        scope: { tenantId, principalId: employeeId, workId, decisionId: digest }, purpose: "sourcing",
        rightsRevision: String(authority.authorityRevision), basis: sha256({ digest, anchor: annex.anchor }),
        now: Date.now(),
        // This path has no delegated inquiry grant. Quote the gap without dispatching.
        budget: { deadline: new Date(latest).toISOString(), maxActions: 0, maxLatencyMs: 0, maxCostUnits: 0, maxUserInterruptions: 0 },
        usage: { actions: 0, userInterruptions: 0, latencyMs: 0, costUnits: 0, selectedActionFingerprints: [] },
      }),
    } : annex;
    // Reprice the same candidate against the immutable earlier terms. Do
    // not infer that the candidate had a vote or that its terms still hold.
    const historical = prior && "terms" in prior && prior.terms && exploration && "result" in exploration
      && exploration.result?.status === "proposal" ? (() => {
        const current = exploration.result;
        if (current.status !== "proposal") return null;
        const previous = proposeCommercialChoices(prior.terms, {
          ...current.assumptions, now: current.asOf, basis: sha256({ previousVersionId, anchor: prior.anchor }),
        });
        if (previous.status !== "proposal") return null;
        const old = previous.alternatives.find(a => a.key === previous.proposal);
        if (!old) return null;
        const successor = current.alternatives.find(a => a.offer === old.offer && a.method === old.method
          && a.trigger === old.trigger && a.dueNow === old.dueNow && a.deferred === old.deferred && a.fee === old.fee);
        return { versionId: previousVersionId, anchor: prior.anchor, originalDue: prior.terms.dueNow,
          currentDue: current.assumptions.terms.dueNow, historicalOnly: true, offer: old.offer,
          trigger: old.trigger, price: old.dueNow, before: old.worst, after: successor?.worst ?? null,
          rejectedBy: successor?.reasons ?? ["not-offered"], previousVoteApplies: false };
      })() : null;
    const settlements = plan.kind === "portfolio_rebate"
      ? await readStandingSettlement(tenantId, workId, employeeId, db) : [];
    const live = await activePlan(db, tenantId, employeeId, workId);
    signal?.throwIfAborted();
    if (!live || live.id !== plan.id || live.revision !== plan.revision || live.work_input_id !== workInputId
        || live.actions !== plan.actions || live.steps !== plan.steps || live.queries !== plan.queries || live.micros !== plan.micros
        || live.planner_attempt_id !== plan.planner_attempt_id || live.kind !== plan.kind
        || sha256(live.decision) !== sha256(plan.decision) || live.deadline_at !== deadlineAt
        || !await canReadEmployeeWork(tenantId, workId, employeeId, db) || !await readable() || Date.now() >= latest) return null;
    const [revision] = (await db.execute(sql`SELECT coalesce((SELECT revision FROM finnor_os.authority_states
        WHERE tenant_id=${tenantId}::uuid),1) AS current_revision`)).rows;
    signal?.throwIfAborted();
    if (revision?.current_revision !== authority.authorityRevision || Date.now() >= latest
      || (exploration && "result" in exploration && exploration.result?.status === "proposal"
        && Date.now() >= Date.parse(exploration.result.assumptions.terms.commitBy))) return null;
    return {
      workId, workInputId, objectiveLoopId, planRevisionId: plan.id, plannerAttemptId: plan.planner_attempt_id,
      tenantId, employeeId, authorityRevision: authority.authorityRevision, accessDecisionId: authority.id,
      documentId, versionId, previousVersionId, previousByteSha256: binding.previousByteSha256, sourceByteSha256,
      decisionDigest: digest, decisionAt, deadlineAt, latestExclusive: new Date(latest).toISOString(), remaining,
      economics, exploration, historical, originalDecision: decision, authorityGranted: false, priorVoteAppliesToProposal: false,
      settlements: settlements.filter(s => "decisionDigest" in s && s.decisionDigest === digest),
    };
  });
}

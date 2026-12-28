import { AnalysisCatalog } from "../../../capability-evolution/src/analysis";
import { transitionWorkTx, type Db } from "@finnor/db";
import { sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/node-postgres";
import type { PoolClient } from "pg";
import { z } from "zod";
import { canExerciseAuthorityBatchTx } from "@finnor/authority";
import { wakeDocumentReadable } from "../../../private-equity/src/economic-orchestration/document-wake";
import { CapabilityRequestSchema, FrozenDocumentSourceSchema, type CapabilityActor } from "./contracts";
import { capabilityDigest } from "./policy";

/**
 * The recipient's current document and the evidence that justified a method
 * are different dependencies. Recover the latter from the reviewed run, never
 * from the proposed plan. Never silently replace a withdrawn definition with
 * an older one, even on Work that already has a pin.
 *
 * The caller holds the authority cut. Keep the origin and document locks
 * through selection, so a concurrent correction either wins or follows it.
 */
export async function currentPlannerBasisTx(
  client: PoolClient, actor: CapabilityActor, runId: string, resultDigest: string, readOnly = false,
): Promise<boolean | "binding_only"> {
  const { tenantId, userId } = actor;
  const db = drizzle(client);
  const { rows: [row] } = await db.execute(sql`
    SELECT request, sources, request_digest, result FROM finnor_os.capability_runs
    WHERE tenant_id=${tenantId}::uuid AND id=${runId}::uuid AND principal_id=${userId}::uuid
      AND kind='gepa_optimize' AND status='SUCCEEDED' AND result_digest=${resultDigest}`);
  if (!row) return false;
  const request = CapabilityRequestSchema.parse(row.request);
  const sources = z.array(FrozenDocumentSourceSchema).max(1).parse(row.sources);
  if (request.kind !== "gepa_optimize" || capabilityDigest({ request, sources }) !== row.request_digest) return false;
  const gap = "plannerAttemptId" in request.dataset ? request.dataset : undefined;
  const source = sources[0];
  const expected = "plannerAttemptId" in request.dataset ? request.dataset.source : request.dataset;
  if (expected?.documentId !== source?.documentId || expected?.versionId !== source?.versionId) return false;

  const resources = source ? [{ type: "document", id: source.documentId }] : [];
  if (gap) {
    const origin = await db.execute(sql`SELECT 1 FROM finnor_os.works w
      JOIN finnor_os.work_inputs i ON i.tenant_id=w.tenant_id AND i.work_id=w.id
      JOIN finnor_os.work_planner_attempts a ON a.tenant_id=w.tenant_id AND a.work_id=w.id AND a.work_input_id=i.id
      WHERE w.tenant_id=${tenantId}::uuid AND w.id=${gap.workId}::uuid AND w.status<>'cancelled'
        AND coalesce(w.current_owner_id,w.created_by)=${userId}::uuid AND i.created_by=${userId}::uuid
        AND i.id=${gap.workInputId}::uuid AND i.id=finnor_os.current_work_input_id(w.tenant_id,w.id)
        AND a.id=${gap.plannerAttemptId}::uuid AND a.selected_plan_revision_id IS NULL
        AND a.compilation_result->'selected'='null'::jsonb ${readOnly ? sql.empty() : sql`FOR SHARE OF w`}`);
    if (origin.rows.length !== 1) return false;
    resources.push({ type: "work", id: gap.workId });
  }
  const checks = await canExerciseAuthorityBatchTx(actor, [
    { operation: "execution", capability: "capability:gepa_optimize", workId: gap?.workId, resources, risk: "low" },
    ...(gap?.analysis ? ["query:pe_world_state", "query:reviewed_analysis_v1"].map(capability => ({
      operation: "query" as const, capability, workId: gap.workId, resources, risk: "low" as const,
    })) : []),
  ], client);
  if (!checks.every(Boolean)) return false;
  if (!source) return !gap?.analysis;
  const version = { source_ref: sql`v.source_ref`, source_system: sql`v.source_system` };
  const head = await db.execute(sql`
    SELECT 1 FROM finnor_os.document_version_heads h
    JOIN finnor_os.documents d ON d.tenant_id=h.tenant_id AND d.id=h.document_id
    JOIN finnor_os.document_versions v ON v.tenant_id=h.tenant_id AND v.document_id=d.id AND v.id=h.version_id
    JOIN finnor_os.document_version_contents c ON c.tenant_id=h.tenant_id AND c.version_id=v.id
    WHERE ${wakeDocumentReadable(tenantId, source.documentId, userId, version, version)}
      AND h.kind='current' AND h.head_key='default' AND h.version_id=${source.versionId}::uuid
      AND v.byte_sha256=${source.sha256} AND c.sha256=v.byte_sha256 AND c.media_type=${source.mediaType}
      AND octet_length(c.bytes)=${source.sizeBytes}
    ${readOnly ? sql.empty() : sql`FOR SHARE OF h,d`}`);
  // A subject binding uses only the recipient's own company and title.
  // The schedule tool alone depended on the terms. Keep its sibling usable
  // when a superseded version is the only lost prerequisite.
  if (head.rows.length === 1) {
    const result = row.result as { candidate?: { study?: unknown } };
    if (!result?.candidate?.study) return true;
    if (capabilityDigest(row.result) !== resultDigest) return false;
    const { predictionFeedbackTx } = await import("./prediction-feedback");
    const feedback = await predictionFeedbackTx(client, actor, runId, AnalysisCatalog.parse(result.candidate), readOnly);
    return feedback.eligible;
  }
  return gap && !gap.analysis ? "binding_only" : false;
}

export const pendingReview = (runId: string) =>
  `The missing operation is under evaluation. Review capability run ${runId} before using it.`;

/** Only the exact blocked calculation may wake. An interrupt, redirect,
 * cancellation or expired budget wins. The regular worker still has to
 * select a new plan and prove every read under its own authority. */
export async function wakeReviewedCalculationTx(db: Db, actor: CapabilityActor, runId: string) {
  const { tenantId, userId } = actor;
  const { rows: [loop] } = await db.execute(sql`
    UPDATE finnor_os.work_objective_loops l SET state='continue',revision=l.revision+1,
      reason='The calculation passed review. Recheck current evidence and permissions.',
      next_step='Inspect current canonical business state.',next_run_at=now(),updated_at=now()
    FROM finnor_os.capability_runs r, finnor_os.works w
    WHERE l.tenant_id=${tenantId}::uuid AND l.created_by=${userId}::uuid
      AND r.tenant_id=l.tenant_id AND r.id=${runId}::uuid AND r.principal_id=l.created_by
      AND r.result #> '{candidate,study}' IS NOT NULL
      AND r.request #>> '{dataset,analysis}'='true' AND r.request #>> '{dataset,workId}'=l.work_id::text
      AND w.tenant_id=l.tenant_id AND w.id=l.work_id AND w.status='blocked'
      AND r.request #>> '{dataset,workInputId}'=finnor_os.current_work_input_id(w.tenant_id,w.id)::text
      AND l.state='blocked' AND l.reason=${pendingReview(runId)} AND l.lease_owner IS NULL
      AND l.deadline_at>clock_timestamp() AND NOT (l.success_condition ? 'economic')
      AND l.step_count<l.max_steps AND l.query_count+2<=l.max_queries
    RETURNING l.id,l.work_id,l.revision,r.request #>> '{dataset,workInputId}' AS input_id`);
  if (!loop) return;
  await transitionWorkTx(db, tenantId, String(loop.work_id), "executing", "objective_continue",
    { objectiveLoopId: loop.id, actorId: userId, revision: loop.revision, reviewedRunId: runId },
    { expectedStatus: "blocked", expectedWorkInputId: String(loop.input_id) });
  const { ensureObjectiveIterationDeliveryTx } = await import("../objective-loop");
  await ensureObjectiveIterationDeliveryTx(db, tenantId, String(loop.id), runId);
}

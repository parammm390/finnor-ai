import { sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/node-postgres";
import type { PoolClient } from "pg";
import { canExerciseAuthorityBatchTx } from "@finnor/authority";
import { withTenantTransaction } from "@finnor/db";
import type { TenantContext } from "@finnor/shared-types";
import { PeDomainError } from "@finnor/private-equity/src/types";
import { wakeDocumentReadable } from "../../../private-equity/src/economic-orchestration/document-wake";
import { digest } from "../../../governed-execution/src/canonical";
import { currentPlannerBasisTx } from "./planner-basis";
import { plannerCandidateEnvironmentDigest } from "./planner-environment";

/** A historical receipt is not itself a right to read the answer. In the
 * reader's snapshot require two matching executions, including the completion
 * verifier, the same principal, both document heads and a still-valid pin.
 * Never accept caller-supplied prose or call a provider while reopening. */
export async function reviewedSummaryTx(ctx: TenantContext, client: PoolClient, workId: string, inputId: string) {
  const { tenantId, userId } = ctx;
  if (ctx.role !== "owner" || ctx.employeeId && ctx.employeeId !== userId ||
      process.env.FINNOR_GEPA_PLANNER_CANDIDATES_ENABLED !== "1") return null;
  const actor = { ...ctx, role: "owner" as const };
  const db = drizzle(client);
  const version = { source_ref: sql`v.source_ref`, source_system: sql`v.source_system` };
  const { rows } = await db.execute(sql`
    WITH decision AS (
      SELECT p.tenant_id,p.work_id,p.work_input_id,p.validation->'methodDecision' AS pin,
        w.final_outcome->>'spokenSummary' AS summary,
        w.final_outcome #> '{successVerification,queryExecutionIds}' AS checks
      FROM finnor_os.work_plan_revisions p
      JOIN finnor_os.works w ON w.tenant_id=p.tenant_id AND w.id=p.work_id
      JOIN finnor_os.work_objective_loops l ON l.tenant_id=w.tenant_id AND l.work_id=w.id
      WHERE p.tenant_id=${tenantId}::uuid AND p.work_id=${workId}::uuid AND p.work_input_id=${inputId}::uuid
        AND p.status='completed' AND w.status='completed' AND l.state='completed'
        AND coalesce(w.current_owner_id,w.created_by)=${userId}::uuid AND l.created_by=${userId}::uuid
        AND l.id::text=w.final_outcome->>'objectiveLoopId' AND w.final_outcome->>'kind'='objective'
        AND p.work_input_id=finnor_os.current_work_input_id(w.tenant_id,w.id)
        AND p.validation->'methodDecision'->>'reason'='REVIEWED_ANALYSIS'
    )
    SELECT p.summary,p.pin->>'sourceDocumentId' AS document_id,p.pin->>'expiresAt' AS expires_at,
      a.run_id,a.result_digest,r.result->>'plannerEnvironmentDigest' AS environment,
      q.result_summary->>'presentationDigest' AS presentation,p.checks ? q.id::text AS verified
    FROM decision p JOIN finnor_os.work_query_executions q ON q.tenant_id=p.tenant_id AND q.work_id=p.work_id
      AND q.work_input_id=p.work_input_id AND q.intent='reviewed_analysis_v1' AND q.status='succeeded'
      AND q.result_summary->>'answerDigest'=p.pin->>'answerDigest'
      AND q.result_summary->>'sourceVersionId'=p.pin->>'sourceVersionId'
      AND q.result_summary->>'methodRunId'=p.pin->>'runId'
      AND q.result_summary->>'activationRevision'=p.pin->>'activationRevision'
    JOIN finnor_os.capability_planner_activations a ON a.tenant_id=p.tenant_id AND a.principal_id=${userId}::uuid
      AND a.operation='activate' AND a.revision::text=p.pin->>'activationRevision' AND a.run_id::text=p.pin->>'runId'
    JOIN finnor_os.authority_states s ON s.tenant_id=p.tenant_id AND s.revision=a.authority_revision
    JOIN finnor_os.capability_runs r ON r.tenant_id=p.tenant_id AND r.id=a.run_id
      AND r.result #>> '{candidate,expiresAt}'=p.pin->>'expiresAt'
    JOIN finnor_os.documents d ON d.tenant_id=p.tenant_id AND d.id::text=p.pin->>'sourceDocumentId'
    JOIN finnor_os.document_version_heads h ON h.tenant_id=d.tenant_id AND h.document_id=d.id
      AND h.kind='current' AND h.head_key='default' AND h.version_id::text=p.pin->>'sourceVersionId'
    JOIN finnor_os.document_versions v ON v.tenant_id=h.tenant_id AND v.document_id=d.id AND v.id=h.version_id
    WHERE NOT EXISTS (SELECT FROM finnor_os.capability_planner_activations stop
      WHERE stop.tenant_id=a.tenant_id AND stop.principal_id=a.principal_id
        AND stop.operation='disable' AND stop.revision>a.revision)
    LIMIT 33`);
  const row = rows[0];
  if (!row || typeof row.summary !== "string" || rows.length < 2 || rows.length > 32 ||
      !rows.some(r => r.verified === true) || !(Date.parse(String(row.expires_at)) > Date.now()) ||
      rows.some(r => r.run_id !== row.run_id || r.presentation !== digest(row.summary))) return null;
  const documentId = String(row.document_id);
  const readable = await db.execute(sql`SELECT 1 FROM finnor_os.documents d
    JOIN finnor_os.document_version_heads h ON h.tenant_id=d.tenant_id AND h.document_id=d.id
    JOIN finnor_os.document_versions v ON v.tenant_id=h.tenant_id AND v.document_id=d.id AND v.id=h.version_id
    WHERE ${wakeDocumentReadable(tenantId, documentId, userId, version, version)}
      AND h.kind='current' AND h.head_key='default'`);
  if (readable.rows.length !== 1) return null;
  const allowed = await canExerciseAuthorityBatchTx(actor, [
    { operation: "execution", capability: "capability:gepa_activate", resources: [{ type: "planner", id: "background" }], risk: "high" },
    ...["query:reviewed_analysis_v1", "query:pe_world_state"].map(capability => ({
      operation: "query" as const, capability, workId, risk: "low" as const,
      resources: [{ type: "work", id: workId }, { type: "document", id: documentId }],
    })),
  ], client);
  if (!allowed.every(Boolean) ||
      await currentPlannerBasisTx(client, actor, String(row.run_id), String(row.result_digest), true) !== true ||
      row.environment !== await plannerCandidateEnvironmentDigest()) return null;
  return row.summary;
}

export async function requireReviewedAccess(ctx: TenantContext, workId: string, inputId: string | null, snapshot?: PoolClient) {
  const read = (client: PoolClient) => inputId && reviewedSummaryTx(ctx, client, workId, inputId);
  const answer = snapshot ? await read(snapshot) : await withTenantTransaction(ctx.tenantId,
    { userId: ctx.userId, readOnly: true, isolation: "repeatable read" }, async (_db, client) => read(client));
  if (!answer) throw new PeDomainError("PE_ENTITY_NOT_FOUND", "This saved calculation is unavailable.", "analysis_read");
}

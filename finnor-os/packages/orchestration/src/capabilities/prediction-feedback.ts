import { sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/node-postgres";
import type { PoolClient } from "pg";
import { createHash } from "node:crypto";
import { z } from "zod";
import { canExerciseAuthorityBatchTx } from "@finnor/authority";
import type { Db } from "@finnor/db";
import { wakeDocumentReadable } from "../../../private-equity/src/economic-orchestration/document-wake";
import { digest } from "../../../governed-execution/src/canonical";
import { AnalysisCatalog, Table } from "../../../capability-evolution/src/analysis";
import { scoreProgram } from "../../../capability-evolution/src/outcome-history";
import { appendCapabilityEvent } from "./repository";
import { withTenantTransaction } from "@finnor/db";
import type { CapabilityRun, CapabilityActor } from "./contracts";
import type { AnalysisSource } from "./analysis-runtime";

const hash = z.string().regex(/^[a-f0-9]{64}$/);
const seal = z.object({
  workId: z.uuid(), workInputId: z.uuid(), documentId: z.uuid(), versionId: z.uuid(),
  answerDigest: hash, inputs: hash, methodVersion: hash, rows: z.number().int().min(1).max(4096),
  through: z.iso.datetime(), exactProbability: z.number().gt(0).lt(1),
}).strict();
const inputs = (records: Table["records"]) => digest(records.map(r => digest(r)).sort());

// A verification read or redelivery of one document is not independent
// evidence. Seal before answering, under the same activation and head locks.
// Only a subsequent successful native receipt makes the prediction count.
export async function sealPredictionTx(
  db: Db, actor: CapabilityActor, runId: string, binding: { workId: string; workInputId: string },
  input: AnalysisSource, catalog: AnalysisCatalog, answerDigest: string,
) {
  const { tenantId } = actor;
  const previous = await db.execute(sql`SELECT body #>> '{prediction,versionId}' AS version FROM finnor_os.capability_run_events
    WHERE tenant_id=${tenantId}::uuid AND run_id=${runId}::uuid
      AND body ? 'prediction' ORDER BY id LIMIT 25`);
  if (previous.rows.some(r => r.version === input.source.versionId)) return;
  if (previous.rows.length >= 24) throw Error("ANALYSIS_REVIEW_WINDOW_FULL");
  const n = catalog.study!.checks;
  const prediction = seal.parse({
    workId: binding.workId, workInputId: binding.workInputId, ...input.source, answerDigest,
    inputs: inputs(input.table.records), rows: input.table.records.length, methodVersion: catalog.version,
    // Laplace smoothing of the previous cut's exact matches. A forecast of
    // agreement with the next reported values, never a confidence guarantee.
    through: catalog.expiresAt, exactProbability: (n + 1) / (n + 2),
  });
  await appendCapabilityEvent(db, tenantId, runId, "PROVIDER_OBSERVED", { prediction });
}

/** Require precisely the same multiset of pending rows plus the missing
 * quantity. Reordering is harmless. A changed price is a different case. */
export function assessSettlement(catalog: AnalysisCatalog, prediction: z.infer<typeof seal>, raw: unknown) {
  const table = Table.safeParse(Array.isArray(raw) ? { records: raw } : raw);
  const learned = catalog.shape.learned;
  if (!learned || !table.success || table.data.examples || table.data.lookup || table.data.classification ||
      prediction.methodVersion !== catalog.version || table.data.records.length !== prediction.rows) return null;
  const { fields, metric } = learned;
  const records = table.data.records.map(({ [metric]: _label, ...record }) => record);
  if (inputs(records) !== prediction.inputs || table.data.records.some(r => typeof r[metric] !== "number")) return null;
  const request = { shape: catalog.shape, bindings: { group: "case_id", fields, filter: null, limit: 32 } };
  let misses = 0, firstMiss: number | null = null, loss = 0n, worst = 0n;
  for (let i = 0; i < records.length; i += 32) {
    const batch = table.data.records.slice(i, i + 32).map(r => ({
      input: fields.map(f => Number(r[f])), output: Number(r[metric]),
    }));
    const score = scoreProgram(catalog.shape.program, batch, request);
    if (score.firstMiss !== null && firstMiss === null) firstMiss = i + score.firstMiss;
    misses += score.misses;
    loss += BigInt(score.totalAbsoluteError);
    if (BigInt(score.worstError) > worst) worst = BigInt(score.worstError);
  }
  const p = prediction.exactProbability;
  return { misses, firstMiss, totalAbsoluteError: String(loss), worstError: String(worst),
    brier: ((prediction.rows - misses) * (1 - p) ** 2 + misses * p ** 2) / prediction.rows,
    uninformativeBrier: 0.25 };
}

// Only the current authorized version may supply outcomes. A correction or
// loss of access can withhold a method but can never promote a replacement.
// A changed, unresolved case requires review. Silence stays unscored.
export async function predictionFeedbackTx(
  client: PoolClient, actor: CapabilityActor, runId: string, catalog: AnalysisCatalog, readOnly: boolean,
) {
  const { tenantId, userId } = actor;
  const db = drizzle(client);
  const events = await db.execute(sql`
    SELECT e.body->'prediction' AS forecast,e.created_at FROM finnor_os.capability_run_events e
    WHERE e.tenant_id=${tenantId}::uuid AND e.run_id=${runId}::uuid AND e.body ? 'prediction'
    ORDER BY e.id LIMIT 25`);
  const forecasts = events.rows.map(row => seal.parse(row.forecast));
  const unavailable = { disposition: "REVIEW_REQUIRED", eligible: false } as const;
  if (forecasts.length > 24) return unavailable;
  const checks = await canExerciseAuthorityBatchTx(actor, forecasts.flatMap(f =>
    ["query:reviewed_analysis_v1", "query:pe_world_state"].map(capability => ({
      operation: "query" as const, capability, workId: f.workId, risk: "low" as const,
      resources: [{ type: "work", id: f.workId }, { type: "document", id: f.documentId }],
    }))), client);
  if (!checks.every(Boolean)) return unavailable;
  const results = [];
  let pending = 0, unconfirmed = 0;
  for (const f of forecasts) {
    const before = { source_ref: sql`o.source_ref`, source_system: sql`o.source_system` };
    const after = { source_ref: sql`v.source_ref`, source_system: sql`v.source_system` };
    const { rows: [row] } = await db.execute(sql`
      SELECT h.version_id, v.byte_sha256, v.created_at <= ${f.through}::timestamptz AS on_time,
        CASE WHEN h.version_id<>o.id AND c.media_type='application/json' AND octet_length(c.bytes)<=180224
          THEN c.bytes END AS bytes,
        EXISTS(SELECT FROM finnor_os.work_query_executions q WHERE q.tenant_id=w.tenant_id AND q.work_id=w.id
          AND q.work_input_id=${f.workInputId}::uuid AND q.intent='reviewed_analysis_v1' AND q.status='succeeded'
          AND q.result_summary->>'answerDigest'=${f.answerDigest} AND q.result_summary->>'methodRunId'=${runId}
          AND q.result_summary->>'sourceVersionId'=${f.versionId}) AS confirmed
      FROM finnor_os.works w JOIN finnor_os.documents d ON d.tenant_id=w.tenant_id
      JOIN finnor_os.document_version_heads h ON h.tenant_id=d.tenant_id AND h.document_id=d.id
      JOIN finnor_os.document_versions o ON o.tenant_id=d.tenant_id AND o.document_id=d.id AND o.id=${f.versionId}::uuid
      JOIN finnor_os.document_versions v ON v.tenant_id=d.tenant_id AND v.document_id=d.id AND v.id=h.version_id
      JOIN finnor_os.document_version_contents c ON c.tenant_id=v.tenant_id AND c.version_id=v.id
      WHERE ${wakeDocumentReadable(tenantId, f.documentId, userId, before, after)}
        AND h.kind='current' AND h.head_key='default' AND w.id=${f.workId}::uuid
        AND coalesce(w.current_owner_id,w.created_by)=${userId}::uuid
        AND w.status<>'cancelled' AND finnor_os.current_work_input_id(w.tenant_id,w.id)=${f.workInputId}::uuid
      ${readOnly ? sql.empty() : sql`FOR SHARE OF h,d,w`}`);
    if (!row) return unavailable;
    if (!row.confirmed) { unconfirmed++; continue; }
    if (row.version_id === f.versionId) { pending++; continue; }
    if (!Buffer.isBuffer(row.bytes) || createHash("sha256").update(row.bytes).digest("hex") !== row.byte_sha256)
      return unavailable;
    let score;
    try { score = assessSettlement(catalog, f, JSON.parse(new TextDecoder("utf8", { fatal: true }).decode(row.bytes))); }
    catch { return unavailable; }
    if (!score) return unavailable;
    results.push({ ...score, workId: f.workId, issuedVersion: f.versionId, observedVersion: row.version_id,
      rows: f.rows, through: f.through, exactProbability: f.exactProbability, onTime: row.on_time });
  }
  const eligible = !results.some(r => r.misses);
  return { disposition: eligible ? "NO_REPORTED_CONTRADICTION" : "CONTRADICTED", eligible,
    pending, unconfirmed, results, basis: "REPORTED_OUTCOMES_ONLY" };
}

// Keep the original signed evaluation immutable. The read surface can also
// report outcomes on a retired version, subject to current read authority.
export async function readPredictionFeedback(actor: CapabilityActor, run: CapabilityRun) {
  const catalog = AnalysisCatalog.safeParse(run.result?.candidate);
  if (!catalog.success || !catalog.data.study || catalog.data.tenantId !== actor.tenantId ||
      catalog.data.principalId !== actor.userId || run.principalId !== actor.userId) return undefined;
  return withTenantTransaction(actor.tenantId, { userId: actor.userId, readOnly: true, isolation: "repeatable read" },
    (_db, client) => predictionFeedbackTx(client, actor, run.id, catalog.data, true));
}

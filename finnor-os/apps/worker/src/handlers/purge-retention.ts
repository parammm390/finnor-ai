import { channel } from "node:diagnostics_channel";
import { getPool } from "../../../../packages/db/pool";
import { getLogger } from "@finnor/tools/logger";
import type { JobHandler } from "../queue";

export interface RetentionPurgeResult {
  callsScrubbed: number;
  messagesDeleted: number;
  jobsDeleted: number;
  computerArtifactContentsScrubbed: number;
  modelRecordsDeleted: number;
  operationalDeltasDeleted: number;
  retentionDays: number;
  dataClassDays: Record<string, number>;
}

const RETENTION_CLASSES = ["messages", "job_payloads", "computer_artifact_content", "model_records"];

/** B7.T2's conservative policy. Holds are active until released_at is set; immutable
 * audit/event/receipt tables are never touched. Source discovery found inbox_events
 * stores only provider ids/hashes (not raw payloads), so it is deliberately retained
 * for reconciliation. `jobs` has no tenant column, so its payload tenant_id is matched
 * exactly and only completed jobs are eligible. Wake-linked jobs are durable causal
 * evidence and remain alongside their immutable wake claim. */
export async function purgeTenantRetention(tenantId: string): Promise<RetentionPurgeResult> {
  channel("finnor.worker.startup").publish("retention-work-start");
  const pool = getPool();
  const client = await pool.connect();
  try {
    await client.query("BEGIN ISOLATION LEVEL READ COMMITTED");
    await client.query("SET LOCAL search_path = finnor_os, public");
    await client.query("SELECT set_config('app.tenant_id', $1, true)", [tenantId]);
    // Wait for any policy writer before taking the snapshots used to purge.
    await client.query("SELECT finnor_os.lock_tenant_retention_policy($1)", [tenantId]);
    const settings = await client.query<{ retention_days: number; classes: Array<{
      data_class: string; retention_days: number; legal_hold: boolean;
    }>; any_due: boolean }>(`
      WITH policy AS (
        SELECT coalesce((SELECT retention_days FROM tenant_data_retention_policies WHERE tenant_id=$1),90) AS retention_days,
          coalesce((SELECT jsonb_agg(jsonb_build_object('data_class',data_class,'retention_days',retention_days,'legal_hold',legal_hold))
            FROM tenant_retention_policies WHERE tenant_id=$1),'[]'::jsonb) AS classes
      ), deadlines AS (
        SELECT policy.*,clock_timestamp()-retention_days*interval '24 hours' AS cutoff FROM policy
      ) SELECT retention_days,classes,CASE WHEN classes<>'[]'::jsonb THEN true ELSE (
        EXISTS (SELECT 1 FROM calls WHERE tenant_id=$1 AND created_at<deadlines.cutoff)
        OR EXISTS (SELECT 1 FROM messages WHERE tenant_id=$1 AND sent_at<deadlines.cutoff)
        OR EXISTS (SELECT 1 FROM jobs WHERE payload->>'tenantId'=$2::text AND status='completed' AND completed_at<deadlines.cutoff)
        OR EXISTS (SELECT 1 FROM computer_artifacts WHERE tenant_id=$1 AND created_at<deadlines.cutoff)
        OR EXISTS (SELECT 1 FROM llm_calls WHERE tenant_id=$1 AND created_at<deadlines.cutoff
          AND detail->>'spendState' IS DISTINCT FROM 'HELD'
          AND NOT (status='completed' AND (input_tokens IS NULL OR output_tokens IS NULL)))
        OR EXISTS (SELECT 1 FROM operational_deltas WHERE tenant_id=$1 AND occurred_at<clock_timestamp()-interval '168 hours')
      ) END AS any_due FROM deadlines`, [tenantId,tenantId]);
    const { retention_days: retentionDays, classes, any_due: anyDue } = settings.rows[0]!;
    const configured = new Map(classes.map(row => [row.data_class, row]));
    const days = (dataClass: string) => configured.get(dataClass)?.retention_days ?? retentionDays;
    const dataClassDays = Object.fromEntries(RETENTION_CLASSES.map(key => [key, days(key)]));
    if (!anyDue) {
      await client.query("COMMIT");
      const result = { callsScrubbed: 0, messagesDeleted: 0, jobsDeleted: 0, computerArtifactContentsScrubbed: 0,
        modelRecordsDeleted: 0, operationalDeltasDeleted: 0, retentionDays, dataClassDays };
      getLogger().info({ tenantId, ...result }, "[retention] purge completed");
      return result;
    }
    const held = (dataClass: string) => configured.get(dataClass)?.legal_hold === true;
    const cutoff = (dataClass: string) => new Date(Date.now() - days(dataClass) * 86_400_000);
    const noHold = (type: string, idColumn: string) => `NOT EXISTS (SELECT 1 FROM data_retention_holds h WHERE h.tenant_id = $1 AND h.resource_type = '${type}' AND h.resource_id = ${idColumn} AND h.released_at IS NULL)`;

    const calls = held("messages") ? { rowCount: 0 } : await client.query(
    `UPDATE calls SET transcript = NULL, from_number = NULL, to_number = NULL, recording_url = NULL, raw = '{}'::jsonb
     WHERE tenant_id = $1 AND created_at < $2 AND ${noHold("call", "calls.id")}
       AND (transcript IS NOT NULL OR from_number IS NOT NULL OR to_number IS NOT NULL OR recording_url IS NOT NULL OR raw <> '{}'::jsonb)`, [tenantId, cutoff("messages")],
  );
    const messages = held("messages") ? { rowCount: 0 } : await client.query(
    `DELETE FROM messages WHERE tenant_id = $1 AND sent_at < $2 AND ${noHold("message", "messages.id")}`, [tenantId, cutoff("messages")],
  );
    const jobs = held("job_payloads") ? { rowCount: 0 } : await client.query(
    `DELETE FROM jobs WHERE status = 'completed' AND completed_at < $2 AND payload->>'tenantId' = $3::text
      AND ${noHold("job", "jobs.id")}
      AND NOT EXISTS (SELECT 1 FROM work_wake_claims wake WHERE wake.tenant_id = $1 AND wake.job_id = jobs.id)`, [tenantId, cutoff("job_payloads"), tenantId],
  );
    const artifacts = held("computer_artifact_content") ? { rowCount: 0 } : await client.query(
      `UPDATE computer_artifacts SET content=NULL,storage_ref=NULL
        WHERE tenant_id=$1 AND created_at<$2 AND (content IS NOT NULL OR storage_ref IS NOT NULL)`,
      [tenantId, cutoff("computer_artifact_content")],
    );
    const modelRecords = held("model_records") ? { rowCount: 0 } : await client.query(
      `DELETE FROM llm_calls WHERE tenant_id=$1 AND created_at<$2
          AND detail->>'spendState' IS DISTINCT FROM 'HELD'
          AND NOT (status='completed' AND (input_tokens IS NULL OR output_tokens IS NULL))`,
      [tenantId, cutoff("model_records")],
    );
    // Realtime invalidations contain refs/tags only and have a fixed, bounded replay
    // window independent of business-data retention policy. The per-tenant cursor is
    // retained, so a client older than this window gets an explicit resync_required.
    const deltaRetention = await client.query<{ deleted: string }>(
      "SELECT finnor_os.purge_operational_deltas($1,$2) AS deleted",
      [tenantId, new Date(Date.now() - 7 * 86_400_000)],
    );
    await client.query("COMMIT");
    const result = {
      callsScrubbed: calls.rowCount ?? 0,
      messagesDeleted: messages.rowCount ?? 0,
      jobsDeleted: jobs.rowCount ?? 0,
      computerArtifactContentsScrubbed: artifacts.rowCount ?? 0,
      modelRecordsDeleted: modelRecords.rowCount ?? 0,
      operationalDeltasDeleted: Number(deltaRetention.rows[0]?.deleted ?? 0),
      retentionDays,
      dataClassDays,
    };
    getLogger().info({ tenantId, ...result }, "[retention] purge completed");
    return result;
  } catch (error) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
}

export const purgeRetention: JobHandler = async (payload) => {
  const tenantId = String(payload.tenantId ?? "");
  if (!tenantId) throw new Error("purge_retention requires tenantId");
  await purgeTenantRetention(tenantId);
};

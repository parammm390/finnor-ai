// Expiry escalates pending approvals. The action's own row lock and current
// policy timeout decide whether it can advance to needs_human_review.
import { MAX_BACKGROUND_SCAN_BATCH, withTenantTransaction } from "@finnor/db";
import type { JobHandler } from "../queue";

export const DEFAULT_CONFIRMATION_TIMEOUT_HOURS = 24;

export const scanApprovalExpiry: JobHandler = async (payload) => {
  const tenantId = String(payload.tenantId ?? "");
  if (!tenantId) throw new Error("scan_approval_expiry requires tenantId");
  // Jobs queued before the deadline index and the bounded repair sweep both
  // support actions whose materialized deadline is missing or stale.
  const deadlineJoin = payload.deadlineIndex === true
    ? "JOIN finnor_os.scheduler_approval_due d ON (d.tenant_id,d.action_id)=(a.tenant_id,a.id) AND d.due_at<=clock_timestamp()"
    : "";
  for (;;) {
    const more = await withTenantTransaction(tenantId, {}, async (_db, client) => {
      const candidates = await client.query<{ id: string }>(`
        SELECT a.id FROM finnor_os.domain_actions a
        ${deadlineJoin}
        LEFT JOIN finnor_os.domain_policy_revisions r
          ON (r.tenant_id,r.policy_id,r.version)=(a.tenant_id,a.policy_id,a.policy_version)
        LEFT JOIN finnor_os.domain_policies p ON (p.tenant_id,p.id)=(a.tenant_id,a.policy_id)
        WHERE a.tenant_id=$1 AND a.status='pending'
          AND finnor_os.approval_expiry_at(a.created_at,r.confirmation_timeout_hours,p.confirmation_timeout_hours)
            <=clock_timestamp()
        ORDER BY ${deadlineJoin ? "d.due_at" : "a.created_at"},a.id
        LIMIT $2 FOR NO KEY UPDATE OF a SKIP LOCKED`, [tenantId, MAX_BACKGROUND_SCAN_BATCH]);
      if (!candidates.rows.length) return false;
      const ids = candidates.rows.map(row => row.id);
      // Immutable revisions need no lock. A mutable legacy rule must remain
      // stable through the final decision. Read the rule again after taking
      // the shared lock in case a policy update won the race.
      await client.query(`SELECT p.id FROM finnor_os.domain_policies p
        WHERE p.tenant_id=$1 AND EXISTS (
          SELECT 1 FROM finnor_os.domain_actions a
          LEFT JOIN finnor_os.domain_policy_revisions r
            ON (r.tenant_id,r.policy_id,r.version)=(a.tenant_id,a.policy_id,a.policy_version)
          WHERE a.tenant_id=p.tenant_id AND a.policy_id=p.id AND a.id=ANY($2::uuid[])
            AND r.confirmation_timeout_hours IS NULL)
        ORDER BY p.id FOR SHARE OF p`, [tenantId, ids]);
      const updated = await client.query(`
        UPDATE finnor_os.domain_actions a SET status='needs_human_review'
        FROM finnor_os.domain_actions selected
        LEFT JOIN finnor_os.domain_policy_revisions r
          ON (r.tenant_id,r.policy_id,r.version)=(selected.tenant_id,selected.policy_id,selected.policy_version)
        LEFT JOIN finnor_os.domain_policies p ON (p.tenant_id,p.id)=(selected.tenant_id,selected.policy_id)
        WHERE a.tenant_id=$1 AND a.id=ANY($2::uuid[]) AND a.status='pending'
          AND (a.tenant_id,a.id)=(selected.tenant_id,selected.id)
          AND finnor_os.approval_expiry_at(a.created_at,r.confirmation_timeout_hours,p.confirmation_timeout_hours)
            <=clock_timestamp()`, [tenantId, ids]);
      return ids.length === MAX_BACKGROUND_SCAN_BATCH && (updated.rowCount ?? 0) > 0;
    });
    if (!more) return;
  }
};

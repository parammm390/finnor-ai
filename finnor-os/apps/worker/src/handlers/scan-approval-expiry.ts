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
      const candidates = await client.query<{ id: string; policy_id: string | null }>({
        name: deadlineJoin ? "approval-expiry-due-v1" : "approval-expiry-repair-v1",
        text: `
        SELECT a.id,a.policy_id FROM finnor_os.domain_actions a
        ${deadlineJoin}
        LEFT JOIN finnor_os.domain_policy_revisions r
          ON (r.tenant_id,r.policy_id,r.version)=(a.tenant_id,a.policy_id,a.policy_version)
        LEFT JOIN finnor_os.domain_policies p ON (p.tenant_id,p.id)=(a.tenant_id,a.policy_id)
        WHERE a.tenant_id=$1 AND a.status='pending'
          AND finnor_os.approval_expiry_at(a.created_at,r.confirmation_timeout_hours,p.confirmation_timeout_hours)
            <=clock_timestamp()
        ORDER BY ${deadlineJoin ? "d.due_at" : "a.created_at"},a.id
        LIMIT $2 FOR NO KEY UPDATE OF a SKIP LOCKED`, values: [tenantId, MAX_BACKGROUND_SCAN_BATCH] });
      if (!candidates.rows.length) return false;
      const ids = candidates.rows.map(row => row.id);
      // Immutable revisions need no lock. A mutable legacy rule must remain
      // stable through the final decision. Read the rule again after taking
      // the shared lock in case a policy update won the race.
      // The action rows are already locked. A batch with no policy FK
      // cannot reference a mutable rule, even during a concurrent edit.
      if (candidates.rows.some(row => row.policy_id !== null)) await client.query({
        name: "approval-expiry-legacy-lock-v1", text: `SELECT p.id FROM finnor_os.domain_policies p
        WHERE p.tenant_id=$1 AND EXISTS (
          SELECT 1 FROM finnor_os.domain_actions a
          LEFT JOIN finnor_os.domain_policy_revisions r
            ON (r.tenant_id,r.policy_id,r.version)=(a.tenant_id,a.policy_id,a.policy_version)
          WHERE a.tenant_id=p.tenant_id AND a.policy_id=p.id AND a.id=ANY($2::uuid[])
            AND r.confirmation_timeout_hours IS NULL)
        ORDER BY p.id FOR SHARE OF p`, values: [tenantId, ids] });
      // The locked target already owns the policy keys. A second action
      // relation here can rescan the tenant's entire protected history for
      // every candidate. Both lookups are unique, and run on the fresh
      // snapshot after the legacy policy locks. RLS still applies throughout.
      const updated = await client.query({ name: "approval-expiry-apply-v1", text: `
        UPDATE finnor_os.domain_actions a SET status='needs_human_review'
        WHERE a.tenant_id=$1 AND a.id=ANY($2::uuid[]) AND a.status='pending'
          AND finnor_os.approval_expiry_at(a.created_at,
            (SELECT r.confirmation_timeout_hours FROM finnor_os.domain_policy_revisions r
              WHERE (r.tenant_id,r.policy_id,r.version)=(a.tenant_id,a.policy_id,a.policy_version)),
            (SELECT p.confirmation_timeout_hours FROM finnor_os.domain_policies p
              WHERE (p.tenant_id,p.id)=(a.tenant_id,a.policy_id)))
            <=clock_timestamp()`, values: [tenantId, ids] });
      return ids.length === MAX_BACKGROUND_SCAN_BATCH && (updated.rowCount ?? 0) > 0;
    });
    if (!more) return;
  }
};

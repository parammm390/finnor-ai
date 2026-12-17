import { withTenantClientTransaction } from "@finnor/db";
import type { EmployeeConversationMessage } from "@finnor/shared-types";

export function isPrivateWatch(message: EmployeeConversationMessage) {
  return message.role === "assistant" && !message.workId && message.instructionId
    && message.resolutionSnapshot?.kind === "private_watch";
}

export function privateWatchText(status: "queued" | "not_started" | "changed") {
  return {
    queued: "The separate watch is queued. Nothing was sent.",
    not_started: "The separate watch was not started. Nothing was sent.",
    changed: "The separate watch is no longer in its initial queue. Nothing was sent by this request.",
  }[status];
}

export async function readPrivateWatches(tenantId: string, ownerEmployeeId: string, instructionIds: string[]) {
  if (!instructionIds.length) return new Map();
  return withTenantClientTransaction(tenantId, { userId: ownerEmployeeId, readOnly: true }, async client => {
    const { rows } = await client.query<{ key: string; workId: string; objectiveLoopId: string; status: "queued" | "changed" }>(
      `SELECT w.idempotency_key key, w.id "workId", l.id "objectiveLoopId",
        CASE WHEN l.revision=1 AND l.step_count=0 AND l.state='continue'
           AND EXISTS (SELECT FROM finnor_os.jobs j WHERE j.tenant_id=w.tenant_id AND j.status='queued'
             AND j.payload->>'objectiveLoopId'=l.id::text)
          THEN 'queued' ELSE 'changed' END status
        FROM finnor_os.works w JOIN finnor_os.work_objective_loops l ON l.tenant_id=w.tenant_id AND l.work_id=w.id
        WHERE w.tenant_id=$1 AND w.created_by=$2 AND w.current_owner_id=$2 AND l.created_by=$2
          AND l.max_actions=0 AND w.idempotency_key=ANY($3::text[])`,
      [tenantId, ownerEmployeeId, instructionIds.map(id => `private-watch:${id}`)]);
    return new Map(rows.map(({ key, ...status }) => [key.slice("private-watch:".length), status] as const));
  });
}

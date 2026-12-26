import { canExerciseAuthorityBatch, canExerciseAuthorityBatchTx, canExerciseAuthorityTx, employeeAuthoritySnapshot, employeeAuthoritySnapshotTx } from "@finnor/authority";
import type { AuthorityRequest } from "@finnor/shared-types";
import { disposableReadPlan, withTenantTransaction } from "@finnor/db";
import type { PoolClient } from "pg";
import { PeDomainError, type PeMutationContext } from "./types";

export type WorldReadAuthorization = { revision: number; evaluatedAt: string; validUntil?: string };
export async function authorizeBeliefResources(ctx: PeMutationContext, resources: Array<{ type: string; id: string }>, client?: PoolClient): Promise<WorldReadAuthorization> {
  // The authenticated runtime supplies ctx. A service-name prefix or claimed
  // role is insufficient; the existing authority owner must resolve the actor.
  try {
    const lock = client ? (await client.query('SHOW transaction_read_only')).rows[0]?.transaction_read_only !== 'on' : false;
    const borrowed = client ? await employeeAuthoritySnapshotTx(ctx.auth, client, lock) : null;
    const snapshot = borrowed ?? await employeeAuthoritySnapshot(ctx.auth);
    // Reject query policies containing any active deny before grouping. The
    // verifier applies one grant to a whole list; homogeneous resource groups
    // then reduce repeated I/O without hiding a narrower deny. Requiring a grant
    // for each entire group is conservative for disjoint scoped allow grants.
    await authorizeBeliefCandidateCut(ctx, client);
    const unique = [...new Map(resources.map(resource => [`${resource.type}:${resource.id}`, resource])).values()];
    const groups = new Map<string, Array<{ type: string; id: string }>>();
    for (const resource of unique) {
      const group = groups.get(resource.type);
      if (group) group.push(resource);
      else groups.set(resource.type, [resource]);
    }
    const grouped = [...groups.values()];
    for (let offset = 0; offset < grouped.length; offset += 16) {
      const requests: AuthorityRequest[] = grouped.slice(offset, offset + 16).map(group =>
        ({ operation: "query", capability: "query:pe_world_state", resources: group, risk: "low" }));
      let allowed: boolean[];
      if (client && lock) {
        allowed = [];
        for (const request of requests) allowed.push(await canExerciseAuthorityTx(ctx.auth, request, client));
      } else if (client) {
        // Reuse the principal's grants within this bounded read. Each resource
        // group still uses the canonical evaluator and its original scope.
        allowed = await canExerciseAuthorityBatchTx(ctx.auth, requests, client);
      } else {
        allowed = await canExerciseAuthorityBatch(ctx.auth, requests);
      }
      if (allowed.length !== requests.length || allowed.some(value => !value)) throw new Error("Unavailable");
    }
    await authorizeBeliefCandidateCut(ctx, client);
    const after = client ? await employeeAuthoritySnapshotTx(ctx.auth, client, lock) : await employeeAuthoritySnapshot(ctx.auth);
    if (after.revision !== snapshot.revision) throw new Error("Rights changed");
    if (client && !lock && borrowed?.validUntil) {
      const validity = await client.query<{ current: boolean }>(
        "SELECT clock_timestamp() < $1::timestamptz AS current", [borrowed.validUntil]);
      if (!validity.rows[0]?.current) throw new Error("Role assignment changed during the read");
    }
    return { revision: after.revision, evaluatedAt: new Date().toISOString(),
      ...(borrowed?.validUntil ? { validUntil: borrowed.validUntil } : {}) };
  } catch {
    // Denied, foreign, absent and revoked resources have one policy-safe result.
    throw new PeDomainError("PE_ENTITY_NOT_FOUND", "PE world root was not found in the authenticated tenant");
  }
}

/** A tenant-wide scan cannot safely quantify omission outside a resource-denied
 * subset. Reject this query class based on policy alone, before reading facts.
 * This is conservative S1 query eligibility, not a replacement authorizer. */
export async function authorizeBeliefCandidateCut(ctx: PeMutationContext, client?: PoolClient): Promise<void> {
  const read = (c: PoolClient) => c.query<{ restricted: boolean }>(
    disposableReadPlan(c, `SELECT EXISTS (SELECT 1 FROM finnor_os.employee_role_assignments a
       JOIN finnor_os.employee_roles r ON r.tenant_id=a.tenant_id AND r.id=a.role_id AND r.active
       JOIN finnor_os.role_authority_grants g ON g.tenant_id=a.tenant_id AND g.role_id=a.role_id
       WHERE a.tenant_id=$1 AND a.employee_id=$2 AND a.active AND a.effective_from<=clock_timestamp()
         AND (a.expires_at IS NULL OR a.expires_at>clock_timestamp())
         AND g.effect='deny' AND (g.capability='*' OR g.capability LIKE 'query:%')) AS restricted`),
    [ctx.auth.tenantId, ctx.auth.employeeId ?? ctx.auth.userId]);
  const result = client ? await read(client) : await withTenantTransaction(ctx.auth.tenantId, { userId: ctx.auth.userId, readOnly: true }, (_db, c) => read(c));
  if (result.rows[0]?.restricted) throw new PeDomainError("PE_ENTITY_NOT_FOUND", "PE world root was not found in the authenticated tenant");
}

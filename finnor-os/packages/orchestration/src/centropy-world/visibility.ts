import type { PoolClient } from "pg";
import type { TenantContext } from "../../../shared-types/src/index";
import { canExerciseAuthorityBatchTx, lockCurrentAuthorityTx } from "../../../authority/src/index";

// For company and source resources, the canonical evaluator can vary by
// explicitly named resource ID. Ask it about the unscoped case and every
// possible exception. This fence only narrows enumeration before LIMIT.
// The reader still asks Core about every selected source, version and company.
export async function visibilityTx(client: PoolClient, ctx: TenantContext, workId: string) {
  const revision = await lockCurrentAuthorityTx(ctx,client);
  const {rows} = await client.query<{id:string}>(`
    SELECT DISTINCT label AS id
    FROM finnor_os.employee_role_assignments a
    CROSS JOIN LATERAL jsonb_array_elements_text(
      CASE WHEN jsonb_typeof(a.resource_scope->'resourceIds')='array'
        THEN a.resource_scope->'resourceIds' ELSE '[]'::jsonb END) names(label)
    WHERE a.tenant_id=$1 AND a.employee_id=$2 AND a.active AND a.resource_scope->>'kind'='resources'
      AND coalesce(a.resource_scope->>'resourceType','*') IN ('*','evidence_source','external_organization')
      AND a.effective_from<=statement_timestamp() AND (a.expires_at IS NULL OR a.expires_at>statement_timestamp())
      AND label ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
    ORDER BY label LIMIT 8193`,[ctx.tenantId,ctx.userId]);
  // This separate ceiling concerns the actor's own authority profile.
  // Its shape cannot depend on the existence of a restricted document.
  if (rows.length > 8192) return;
  const resources = [undefined,...rows.map(r=>r.id)];
  async function evaluate(type: string, capability: string) {
    const allowed = await canExerciseAuthorityBatchTx(ctx, resources.map(id => ({
      operation:"query", capability, workId, risk:"low", resource:{type,id},
    })),client);
    const base = allowed[0] === true;
    return { base, exceptions:rows.filter((_,i)=>allowed[i+1] !== base).map(r=>r.id) };
  }
  const sources = await evaluate("evidence_source","query:evidence_source");
  const companies = await evaluate("external_organization","query:company_context");
  return {revision,sources,companies};
}

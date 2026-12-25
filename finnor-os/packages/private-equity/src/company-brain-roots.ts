import type { CompanyBrainObjectRef, CompanyBrainSearchResult, CoreBrainObjectType } from "./company-brain-types";
import { PeDomainError, type PeEntityType, type PeMutationContext, type PeWorldRootRef } from "./types";
import type { PeClient, SqlRow } from "./repository";
import { readPeSnapshot, shapePeRow } from "./read-scope";
import { authorizeBeliefResources } from "./belief-authorization";

export const MAX_SEARCH_RESULTS = 100;

export function peRef(type: PeEntityType, id: string): CompanyBrainObjectRef {
  return { namespace: "private_equity", owner: "@finnor/private-equity", type, id };
}

export function coreRef(type: CoreBrainObjectType, id: string, revisionId?: string): CompanyBrainObjectRef {
  return { namespace: "core", owner: type === "attention" ? "@finnor/read-models" : "@finnor/db", type, id, ...(revisionId ? { revisionId } : {}) };
}

export function worldRootObjectRef(root: PeWorldRootRef): CompanyBrainObjectRef {
  return root.entityType === "external_organization"
    ? coreRef("external_organization", root.entityId)
    : peRef(root.entityType, root.entityId);
}

export async function readCompanyBrainRoots(
  ctx: PeMutationContext,
  input: { query?: string; limit?: number; entityType?: "pe_deal" },
  snapshot: (read: (client: PeClient) => Promise<SqlRow[]>) => Promise<SqlRow[]> = read => readPeSnapshot(ctx, read),
): Promise<CompanyBrainSearchResult[]> {
  const authorization = await authorizeBeliefResources(ctx, [{ type: "tenant", id: ctx.auth.tenantId }]);
  const limit = Math.min(MAX_SEARCH_RESULTS, Math.max(1, Math.floor(input.limit ?? 50)));
  const query = input.query?.trim() ?? "";
  const rows = await snapshot(async client => {
    const result = await client.query<SqlRow>(
      `SELECT * FROM (
         SELECT 'pe_strategy'::text entity_type,id::text,name label,state,updated_at FROM finnor_os.pe_strategies WHERE tenant_id=$1
         UNION ALL
         SELECT 'pe_opportunity'::text entity_type,id::text,name label,state,updated_at FROM finnor_os.pe_opportunities WHERE tenant_id=$1
         UNION ALL
         SELECT 'pe_deal'::text entity_type,id::text,name label,status state,updated_at FROM finnor_os.pe_deals WHERE tenant_id=$1
         UNION ALL
         SELECT 'pe_fund'::text entity_type,id::text,name label,status state,updated_at FROM finnor_os.pe_funds WHERE tenant_id=$1
         UNION ALL
         SELECT 'pe_vehicle'::text entity_type,id::text,name label,status state,updated_at FROM finnor_os.pe_vehicles WHERE tenant_id=$1
         UNION ALL
         SELECT 'external_organization'::text entity_type,id::text,name label,CASE WHEN active THEN 'active' ELSE 'inactive' END state,updated_at FROM finnor_os.external_organizations WHERE tenant_id=$1
         UNION ALL
         SELECT 'pe_portfolio_holding'::text entity_type,h.id::text,o.name||' holding' label,h.holding_status state,h.updated_at
           FROM finnor_os.pe_portfolio_holdings h JOIN finnor_os.external_organizations o ON o.tenant_id=h.tenant_id AND o.id=h.company_id WHERE h.tenant_id=$1
       ) roots
       WHERE ($4::text IS NULL OR roots.entity_type = $4)
         AND ($2='' OR CASE WHEN $4 IS NULL
           THEN roots.id ILIKE '%'||$2||'%' OR roots.label ILIKE '%'||$2||'%'
           ELSE strpos(lower(roots.id),lower($2)) > 0 OR strpos(lower(roots.label),lower($2)) > 0 END)
       ORDER BY CASE WHEN $4 IS NULL OR $2='' THEN 0
                     WHEN roots.id=lower($2) THEN 0 WHEN lower(roots.label)=lower($2) THEN 1 ELSE 2 END,
                roots.updated_at DESC,roots.entity_type,roots.id LIMIT $3`,
      [ctx.auth.tenantId, query, limit, input.entityType ?? null],
    );
    return result.rows;
  });
  // Release the data transaction before the authority owner uses the same pool.
  // Hosted callers have a one-connection budget; nested transactions cannot run.
  let permitted: SqlRow[];
  try {
    await authorizeBeliefResources(ctx, [
      { type: "tenant", id: ctx.auth.tenantId },
      ...rows.map(raw => ({ type: String(raw.entity_type), id: String(raw.id) })),
    ]);
    permitted = rows;
  } catch (error) {
    if (!(error instanceof PeDomainError) || error.code !== "PE_ENTITY_NOT_FOUND") throw error;
    permitted = [];
    for (const raw of rows) {
      try { await authorizeBeliefResources(ctx, [{ type: String(raw.entity_type), id: String(raw.id) }, { type: "tenant", id: ctx.auth.tenantId }]); permitted.push(raw); }
      catch (denied) { if (!(denied instanceof PeDomainError) || denied.code !== "PE_ENTITY_NOT_FOUND") throw denied; }
    }
  }
  const current = await authorizeBeliefResources(ctx, [
    { type: "tenant", id: ctx.auth.tenantId },
    ...permitted.map(raw => ({ type: String(raw.entity_type), id: String(raw.id) })),
  ]);
  if (current.revision !== authorization.revision) throw new PeDomainError("PE_ENTITY_NOT_FOUND", "PE world root was not found in the authenticated tenant");
  return permitted.map((raw) => {
    const row = shapePeRow(raw);
    const root = { entityType: String(row.entityType) as PeWorldRootRef["entityType"], entityId: String(row.id) };
    const ref = worldRootObjectRef(root);
    return { ref, label: String(row.label), state: typeof row.state === "string" && row.state.trim() ? row.state : null, rootRefs: [root], inspectionTarget: { kind: "pe_context" as const, root, objectRef: ref } };
  });
}

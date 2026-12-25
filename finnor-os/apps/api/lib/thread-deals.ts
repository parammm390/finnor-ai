import { readableEmployeeWorkIds, withTenantTransaction } from "@finnor/db"
import { authorizeBeliefResources } from "@finnor/private-equity/src/belief-authorization"
import { PeDomainError, type PeMutationContext } from "@finnor/private-equity/src/types"

// Resolve the current owner-visible links in one page read. Keep deal names
// out of saved thread titles so changes of scope and access take effect on reload.
export async function threadDeals(auth: PeMutationContext["auth"], employeeId: string, workIds: string[]) {
  const deals = new Map<string, { id: string; label: string }>()
  if (!workIds.length) return deals
  try {
    await withTenantTransaction(auth.tenantId, { userId: employeeId, readOnly: true }, async (db, client) => {
      const visible = await readableEmployeeWorkIds(auth.tenantId, workIds, employeeId, db)
      if (!visible.length) return
      const { rows } = await client.query<{ work_id: string; id: string; label: string }>(
        `WITH single_deal AS (
          SELECT work_id, min(entity_id::text)::uuid AS deal_id
          FROM finnor_os.work_entity_links
          WHERE tenant_id=$1 AND work_id=ANY($2::uuid[]) AND entity_type='pe_deal' AND relationship IN ('target','about')
          GROUP BY work_id HAVING count(DISTINCT entity_id)=1
        )
        SELECT l.work_id,d.id,d.name AS label FROM single_deal l
        JOIN finnor_os.pe_deals d ON d.tenant_id=$1 AND d.id=l.deal_id`, [auth.tenantId, visible])
      if (!rows.length) return
      await authorizeBeliefResources({ auth }, [
        { type: "tenant", id: auth.tenantId }, ...rows.map(row => ({ type: "pe_deal", id: row.id })),
      ], client)
      for (const row of rows) deals.set(row.work_id, { id: row.id, label: row.label })
    })
  } catch (error) {
    // The employee may continue to see private titles without world-read rights.
    if (!(error instanceof PeDomainError) || error.code !== "PE_ENTITY_NOT_FOUND") throw error
  }
  return deals
}

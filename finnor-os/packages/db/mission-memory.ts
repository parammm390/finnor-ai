import { sql } from "drizzle-orm";
import type { Db } from "./index";

/** Source-owner port. Invalidate the exact old binding inside the owner's
 * transaction. Restoring a head cannot undo a correction. Grant changes are
 * principal-specific, so they are evaluated at read time instead. */
export async function invalidateMissionSourceTx(db: Db, source: {
  tenantId: string; documentId: string; versionId: string;
}): Promise<void> {
  await db.execute(sql`
    INSERT INTO finnor_os.mission_source_invalidations(tenant_id,version_id)
    SELECT tenant_id,version_id FROM finnor_os.mission_sources
    WHERE tenant_id=${source.tenantId} AND document_id=${source.documentId} AND version_id=${source.versionId}
    UNION ALL
    SELECT tenant_id,quote_version_id FROM finnor_os.mission_decisions
    WHERE tenant_id=${source.tenantId} AND quote_document_id=${source.documentId} AND quote_version_id=${source.versionId}
    LIMIT 1 ON CONFLICT DO NOTHING`);
}

import { transactionClient, type Db } from "@finnor/db";
import type { PeClient } from "./repository";
import { PeDomainError, PRIVATE_EQUITY_VERTICAL_KEY, type PeMutationContext } from "./types";

export const CITED_ENTRY_CALCULATION_SOURCE = "private-equity:cited-entry-economics";

export async function readCitedEntryTransaction<T>(
  ctx: PeMutationContext, db: Db | undefined, read: (db: Db, client: PeClient) => Promise<T>,
): Promise<T> {
  if (!db) {
    const { peTransaction } = await import("./repository");
    return peTransaction(ctx, read, { readOnly: true });
  }
  // Reuse the same scoped client and active-vertical gate as the source owner.
  const client = transactionClient(db);
  const active = await client.query<{ vertical_key: string | null }>(
    "SELECT finnor_os.active_tenant_vertical($1::uuid) AS vertical_key", [ctx.auth.tenantId],
  );
  if (active.rows[0]?.vertical_key !== PRIVATE_EQUITY_VERTICAL_KEY) {
    throw new PeDomainError("PE_VERTICAL_INACTIVE", "Private Equity is not the authenticated tenant's active vertical",
      { activeVertical: active.rows[0]?.vertical_key ?? null });
  }
  return read(db, client);
}

export async function canReadCitedEntryCalculationDocument(ctx: PeMutationContext, documentId: string, db?: Db): Promise<boolean> {
  const versions = await readCitedEntryTransaction(ctx, db, async (_db, client) => (await client.query<{ runId: string }>(`
    SELECT source_ref "runId" FROM finnor_os.document_versions
    WHERE tenant_id=$1 AND document_id=$2 AND source_system=$3 AND origin='finnor_generated' LIMIT 2
  `, [ctx.auth.tenantId, documentId, CITED_ENTRY_CALCULATION_SOURCE])).rows);
  if (!versions.length) return true;
  if (versions.length !== 1) return false;
  try {
    const { readCitedEntryCalculation } = await import("./cited-entry-underwriting");
    return (await readCitedEntryCalculation(ctx, versions[0]!.runId, db))?.documentId === documentId;
  } catch (error) {
    if (error instanceof PeDomainError && ["PE_ENTITY_NOT_FOUND", "ENTRY_SOURCE_MISSING", "ENTRY_SOURCE_SUPERSEDED", "ENTRY_CALCULATION_CONFLICT"].includes(error.code)) return false;
    throw error;
  }
}

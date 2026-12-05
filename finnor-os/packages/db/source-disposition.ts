import type pg from "pg";
import { withTenantClientTransaction } from "./index";

/** A publication fence, not an authorization grant. Acquire before the owning
 * read in READ COMMITTED; a snapshot established before waiting is not current. */
export async function lockSourceDispositionTx(
  client: Pick<pg.PoolClient, "query">,
  tenantId: string,
  mode: "read" | "write" = "read",
): Promise<void> {
  await client.query("SELECT finnor_os.lock_source_disposition($1,$2)", [tenantId, mode === "write"]);
}

/** One commit identity and one server clock for all classes in this purge.
 * The actual scrubbed/deleted row identities are recorded by database triggers. */
export async function beginRetentionDispositionTx(
  client: Pick<pg.PoolClient, "query">,
  tenantId: string,
): Promise<{ revision: string; cutoff: Date }> {
  const { rows } = await client.query<{ revision: string; cutoff: Date }>(
    "SELECT revision::text,cutoff FROM finnor_os.begin_retention_disposition($1)", [tenantId],
  );
  if (!rows[0]) throw new Error("RETENTION_DISPOSITION_UNAVAILABLE");
  return rows[0];
}

export interface SourceVersionConsumer {
  document_id: string;
  version_id: string;
  consumer_kind: string;
  consumer_id: string;
  part_key: string;
  content_hash: string | null;
}

/** Exact immutable source version, indexed in that order. This metadata never
 * grants access to a consumer: its normal owner must authorize the actual read. */
export async function readSourceVersionConsumers(
  tenantId: string, documentId: string, versionId: string,
): Promise<SourceVersionConsumer[]> {
  return withTenantClientTransaction(tenantId, { readOnly: true }, async client => {
    await lockSourceDispositionTx(client, tenantId);
    return (await client.query<SourceVersionConsumer>(`
      SELECT document_id::text,version_id::text,consumer_kind,consumer_id::text,part_key,content_hash
      FROM finnor_os.source_version_consumers
      WHERE tenant_id=$1 AND document_id=$2 AND version_id=$3
      ORDER BY consumer_kind,consumer_id,part_key`, [tenantId, documentId, versionId])).rows;
  });
}

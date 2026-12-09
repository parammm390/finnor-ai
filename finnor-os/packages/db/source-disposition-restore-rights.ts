import type pg from "pg";
import type { DatabaseDump } from "./backup";

type RefusalReason = "snapshot_rights_metadata_missing" | "snapshot_rights_metadata_invalid"
  | "current_rights_authority_unavailable" | "current_rights_changed" | "current_snapshot_required";

/** A refusal to resurrect snapshot permissions, with no principal/grant details. */
export class RestoreCurrentRightsRequiredError extends Error {
  readonly code = "RESTORE_CURRENT_RIGHTS_REQUIRED";
  constructor(readonly reason: RefusalReason) {
    super("RESTORE_CURRENT_RIGHTS_REQUIRED");
    this.name = "RestoreCurrentRightsRequiredError";
  }
}

function revision(value: unknown): string | null {
  if (typeof value === "number") return Number.isSafeInteger(value) && value >= 0 ? String(value) : null;
  if (typeof value !== "string" || !/^(0|[1-9][0-9]*)$/.test(value)) return null;
  return value;
}

/** Caller holds each tenant's shared source-disposition transaction fence until
 * the restored target commits. Named authorization-owner triggers installed by
 * 0210 acquire its exclusive side for inserts/deletes and relevant updates, so
 * one indexed epoch comparison detects changed owners AND newly inserted grants.
 * No access graph is copied/refreshed, and immutable receipts are not authority.
 *
 * A pre-0210 snapshot cannot certify this invariant and is refused. Absolute
 * grant/consent expiry timestamps are restored unchanged; normal authorized
 * reads still evaluate their existing clock-based predicates after recovery.
 * rowsVisited counts current epoch rows returned, not physical EXPLAIN visits.
 */
export async function assertSnapshotRightsCurrent(
  authorityClient: pg.Client, dump: DatabaseDump, tenantIds: string[],
): Promise<{ rowsVisited: number }> {
  const snapshotRows = dump.tables.source_rights_epochs;
  if (!Array.isArray(snapshotRows)) {
    throw new RestoreCurrentRightsRequiredError("snapshot_rights_metadata_missing");
  }
  const before = new Map<string, string>();
  for (const row of snapshotRows) {
    const value = revision(row.revision);
    if (typeof row.tenant_id !== "string" || value === null || before.has(row.tenant_id)) {
      throw new RestoreCurrentRightsRequiredError("snapshot_rights_metadata_invalid");
    }
    before.set(row.tenant_id, value);
  }
  let rowsVisited = 0;
  try {
    // A repeatable-read snapshot established before waiting for a fence could
    // hide the writer that just committed. The restore authority uses READ
    // COMMITTED and starts these reads after acquiring all source fences.
    const isolation = (await authorityClient.query<{ isolation: string }>(
      "SELECT current_setting('transaction_isolation') AS isolation",
    )).rows[0]?.isolation;
    if (isolation !== "read committed") throw new RestoreCurrentRightsRequiredError("current_snapshot_required");
    for (const tenantId of [...new Set(tenantIds)].sort()) {
      await authorityClient.query("SELECT set_config('app.tenant_id',$1,true)", [tenantId]);
      const result = await authorityClient.query<{ revision: string }>(
        "SELECT revision::text FROM finnor_os.source_rights_epochs WHERE tenant_id=$1", [tenantId],
      );
      rowsVisited += result.rowCount ?? 0;
      const current = result.rows[0]?.revision ?? "0";
      if (current !== (before.get(tenantId) ?? "0")) {
        throw new RestoreCurrentRightsRequiredError("current_rights_changed");
      }
    }
    return { rowsVisited };
  } catch (error) {
    if (error instanceof RestoreCurrentRightsRequiredError) throw error;
    throw new RestoreCurrentRightsRequiredError("current_rights_authority_unavailable");
  }
}

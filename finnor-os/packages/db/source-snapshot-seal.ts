import { createHash, randomUUID } from "node:crypto";
import type pg from "pg";
import type { DatabaseDump } from "./backup";

export interface SourceSnapshotSeal { id: string; sha256: string }

/** Incremental hashing avoids a second whole-database JSON string. JSON's native
 * Date/Buffer encoding survives stringify/parse; the seal itself is excluded. */
export function sourceSnapshotDigest(dump: DatabaseDump): string {
  const hash = createHash("sha256");
  hash.update(JSON.stringify(["finnor.source-snapshot.v1", dump.schemaVersion, dump.generatedAt]));
  for (const table of Object.keys(dump.tables).sort()) {
    hash.update(JSON.stringify(table));
    hash.update("[");
    for (const row of dump.tables[table]!) {
      hash.update(JSON.stringify(row));
      hash.update("\n");
    }
    hash.update("]");
  }
  return hash.digest("hex");
}

export async function sealSourceSnapshot(client: pg.Client, dump: DatabaseDump): Promise<SourceSnapshotSeal | undefined> {
  if (!(await client.query("SELECT to_regclass('finnor_os.source_snapshot_seals') AS relation")).rows[0]?.relation) return undefined;
  const seal = { id: randomUUID(), sha256: sourceSnapshotDigest(dump) };
  const tenants = [...new Set((dump.tables.tenants ?? []).map(row => String(row.id)))].sort();
  await client.query("INSERT INTO finnor_os.source_snapshot_seals(snapshot_id,sha256,tenant_ids) VALUES($1,$2,$3::uuid[])", [seal.id, seal.sha256, tenants]);
  return seal;
}

/** A copied epoch is data, not proof. The current independent authority must
 * recognize the exact snapshot before any restored table can become visible. */
export async function verifySourceSnapshotSeal(client: pg.Client, dump: DatabaseDump): Promise<void> {
  const seal = dump.dispositionSeal;
  if (!seal || !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(seal.id)
    || !/^[0-9a-f]{64}$/.test(seal.sha256) || sourceSnapshotDigest(dump) !== seal.sha256) {
    throw new Error("RESTORE_SNAPSHOT_INTEGRITY_REQUIRED");
  }
  const tenants = [...new Set((dump.tables.tenants ?? []).map(row => String(row.id)))].sort();
  const row = await client.query("SELECT snapshot_id FROM finnor_os.source_snapshot_seals WHERE snapshot_id=$1 AND sha256=$2 AND tenant_ids=$3::uuid[]", [seal.id, seal.sha256, tenants]);
  if (row.rowCount !== 1) throw new Error("RESTORE_SNAPSHOT_INTEGRITY_REQUIRED");
}

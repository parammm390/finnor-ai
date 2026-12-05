import { createHash } from "node:crypto";
import pg from "pg";
import type { DatabaseDump } from "./backup";

type Row = Record<string, unknown>;
type RefusalReason = "snapshot_recovery_metadata_missing" | "snapshot_recovery_metadata_invalid"
  | "snapshot_recovery_schema_mismatch" | "current_recovery_authority_unavailable"
  | "current_recovery_changed" | "current_recovery_busy" | "current_snapshot_required";

export class RestoreCurrentRecoveryRequiredError extends Error {
  readonly code = "RESTORE_CURRENT_RECOVERY_REQUIRED";
  constructor(readonly reason: RefusalReason) {
    super("RESTORE_CURRENT_RECOVERY_REQUIRED");
    this.name = "RestoreCurrentRecoveryRequiredError";
  }
}

// Actual private evidence, control, publication and accounting owners. None has
// a document-version disposition replay contract. New rows count too: an empty
// old snapshot cannot silently discard a newly created checkpoint or liability.
export const SOURCE_RECOVERY_MATERIAL_TABLES = [
  "p3_artifacts", "p3_requests", "p3_checkpoint_payloads", "p3_checkpoint_revocations", "p3_resource_intents",
  "m4_searches", "m4_records", "m4_payloads", "m4_events", "m4_allocations",
  "p4_acquisition_attempts", "p4_runtime_manifests", "p4_queries", "p4_handles", "p4_plans",
  "p4_derivations", "p4_dependencies", "p4_nodes", "p4_witnesses", "p4_checks", "p4_attempt_events",
  "m3_queries", "m3_events", "m3_publications", "m3_dependencies", "m3_branch_reviews",
] as const;
const PRODUCER_TABLES = ["works", "work_inputs", "work_events", "work_plan_revisions", "p4_source_revisions",
  "jobs", "job_delivery_attempts", "compute_resource_leases"] as const;
const quote = (name: string) => '"' + name.replaceAll('"', '""') + '"';

// Match dumpAllTables' connection-local parser, including microseconds and
// native PostgreSQL temporal-array literals. No global parser mutation.
const exactTemporalOids = new Set<number>([1082, 1114, 1184, 1115, 1182, 1185]);
const exactTypes: pg.CustomTypesConfig = {
  getTypeParser(oid, format) {
    return (!format || format === "text") && exactTemporalOids.has(oid)
      ? (value: string) => value : pg.types.getTypeParser(oid, format);
  },
};

function rowsFromSnapshot(dump: DatabaseDump, name: string): Row[] {
  const rows = dump.tables[name];
  if (!Array.isArray(rows)) throw new RestoreCurrentRecoveryRequiredError("snapshot_recovery_metadata_missing");
  if (rows.some(row => !row || typeof row !== "object" || Array.isArray(row))) {
    throw new RestoreCurrentRecoveryRequiredError("snapshot_recovery_metadata_invalid");
  }
  return rows;
}

function canonical(value: unknown): string {
  if (Buffer.isBuffer(value)) return canonical(value.toJSON());
  if (value instanceof Date) throw new RestoreCurrentRecoveryRequiredError("snapshot_recovery_metadata_invalid");
  if (Array.isArray(value)) return "[" + value.map(canonical).join(",") + "]";
  if (value && typeof value === "object") return "{" + Object.entries(value).sort(([a], [b]) => a.localeCompare(b))
    .map(([key, item]) => JSON.stringify(key) + ":" + canonical(item)).join(",") + "}";
  const result = JSON.stringify(value);
  if (result === undefined) throw new RestoreCurrentRecoveryRequiredError("snapshot_recovery_metadata_invalid");
  return result;
}

function rowsDigest(rows: Row[]): string {
  const hashes = rows.map(row => createHash("sha256").update(canonical(row)).digest("hex")).sort();
  return createHash("sha256").update(hashes.join("\n")).digest("hex");
}

function translate(error: unknown): never {
  if (error instanceof RestoreCurrentRecoveryRequiredError) throw error;
  if (error && typeof error === "object" && "code" in error && error.code === "55P03") {
    throw new RestoreCurrentRecoveryRequiredError("current_recovery_busy");
  }
  throw new RestoreCurrentRecoveryRequiredError("current_recovery_authority_unavailable");
}

async function lockTables(client: pg.Client, names: readonly string[]): Promise<void> {
  await client.query("LOCK TABLE " + [...new Set(names)].sort().map(name => "finnor_os." + quote(name)).join(",") + " IN SHARE MODE NOWAIT");
}

/** Both connections already have a transaction. The existing migration owner's
 * advisory protocol prevents reviewed DDL from starting while this gate is held.
 * NOWAIT table locking also refuses an out-of-protocol active tracker writer.
 * This compares reviewed migration identity, not arbitrary out-of-band DDL.
 */
export async function assertSnapshotMigrationCoverage(client: pg.Client, dump: DatabaseDump): Promise<{ rowsVisited: number }> {
  try {
    const locked = (await client.query<{ locked: boolean }>(
      "SELECT pg_try_advisory_xact_lock_shared(hashtextextended('finnor_os._migrations',0)) AS locked",
    )).rows[0]?.locked;
    if (!locked) throw new RestoreCurrentRecoveryRequiredError("current_recovery_busy");
    await lockTables(client, ["_migrations"]);
    const project = (rows: Row[]) => {
      const seen = new Set<string>();
      return rows.map(row => {
        if (typeof row.name !== "string" || typeof row.source_sha256 !== "string"
          || !/^[0-9a-f]{64}$/.test(row.source_sha256) || seen.has(row.name)) {
          throw new RestoreCurrentRecoveryRequiredError("snapshot_recovery_schema_mismatch");
        }
        seen.add(row.name);
        return { name: row.name, source_sha256: row.source_sha256 };
      });
    };
    const before = project(rowsFromSnapshot(dump, "_migrations"));
    const current = await client.query<Row>("SELECT name,source_sha256 FROM finnor_os._migrations");
    if (!before.length || rowsDigest(before) !== rowsDigest(project(current.rows))) {
      throw new RestoreCurrentRecoveryRequiredError("snapshot_recovery_schema_mismatch");
    }
    return { rowsVisited: current.rowCount ?? 0 };
  } catch (error) { return translate(error); }
}

/** Restore-only maintenance boundary. Source disposition shared fences must be
 * acquired first by the caller. All subsequent table locks are NOWAIT: an active
 * owner causes refusal/release rather than a row-lock/advisory-lock wait cycle.
 * Ordinary writers receive no new triggers, locks, counters or nested sessions.
 * Locks stay with the live authority until target publication. Their scope is
 * whole tables; comparison work is proportional to the named retained owners.
 * rowsVisited counts returned rows, not physical executor/index row visits.
 */
export async function assertSnapshotRecoveryCurrent(
  authorityClient: pg.Client, dump: DatabaseDump, tenantIds: string[],
): Promise<{ rowsVisited: number }> {
  const tenants = new Set(tenantIds), protectedTenants = new Set<string>(), workIds = new Set<string>();
  const material = new Map<string, Row[]>();
  let rowsVisited = 0;
  try {
    const isolation = (await authorityClient.query<{ isolation: string }>(
      "SELECT current_setting('transaction_isolation') AS isolation",
    )).rows[0]?.isolation;
    if (isolation !== "read committed") throw new RestoreCurrentRecoveryRequiredError("current_snapshot_required");
    // A principal-scoped RLS result of [] is not proof of absence. This setting
    // makes an insufficient maintenance authority error instead of hiding rows.
    await authorityClient.query("SET LOCAL row_security=off");
    await authorityClient.query("SET LOCAL TIME ZONE 'UTC'");
    await authorityClient.query("SET LOCAL DateStyle='ISO, YMD'");
    await lockTables(authorityClient, SOURCE_RECOVERY_MATERIAL_TABLES);

    const compare = async (name: string, snapshot: Row[], where: string, values: unknown[]): Promise<Row[]> => {
      const current = await authorityClient.query<Row>({
        text: "SELECT * FROM finnor_os." + quote(name) + " WHERE " + where, values, types: exactTypes,
      });
      rowsVisited += current.rowCount ?? 0;
      const columns = current.fields.map(field => field.name).sort().join("\0");
      if (snapshot.some(row => Object.keys(row).sort().join("\0") !== columns)) {
        throw new RestoreCurrentRecoveryRequiredError("snapshot_recovery_schema_mismatch");
      }
      if (snapshot.length !== current.rows.length || rowsDigest(snapshot) !== rowsDigest(current.rows)) {
        throw new RestoreCurrentRecoveryRequiredError("current_recovery_changed");
      }
      return current.rows;
    };
    for (const name of SOURCE_RECOVERY_MATERIAL_TABLES) {
      const snapshot = rowsFromSnapshot(dump, name);
      for (const row of snapshot) {
        if (typeof row.tenant_id !== "string" || !tenants.has(row.tenant_id)) {
          throw new RestoreCurrentRecoveryRequiredError("snapshot_recovery_metadata_invalid");
        }
      }
      const current = await compare(name, snapshot, "tenant_id=ANY($1::uuid[])", [[...tenants]]);
      material.set(name, current);
      for (const row of current) {
        protectedTenants.add(String(row.tenant_id));
        if (typeof row.work_id === "string") workIds.add(row.work_id);
      }
    }
    // A plain artifact snapshot has no cached producer state to resurrect.
    // Its archive/head journal replay may legitimately change P4 source counters.
    if (!protectedTenants.size) return { rowsVisited };
    await lockTables(authorityClient, PRODUCER_TABLES);
    for (const name of PRODUCER_TABLES) rowsFromSnapshot(dump, name);
    const selectedWorks = [...workIds], selectedTenants = [...protectedTenants];
    const belongsToWork = (row: Row, idColumn: string) => typeof row[idColumn] === "string" && workIds.has(row[idColumn] as string);
    for (const name of ["works", "work_inputs", "work_plan_revisions"]) {
      const idColumn = name === "works" ? "id" : "work_id";
      await compare(name, rowsFromSnapshot(dump, name).filter(row => belongsToWork(row, idColumn)),
        quote(idColumn) + "=ANY($1::uuid[])", [selectedWorks]);
    }
    const isIntake = (row: Row) => row.event_type === "input_received" || row.event_type === "recovery_input_received";
    await compare("work_events", rowsFromSnapshot(dump, "work_events").filter(row => belongsToWork(row, "work_id") && isIntake(row)),
      "work_id=ANY($1::uuid[]) AND event_type IN('input_received','recovery_input_received')", [selectedWorks]);
    await compare("p4_source_revisions", rowsFromSnapshot(dump, "p4_source_revisions").filter(row => protectedTenants.has(String(row.tenant_id))),
      "tenant_id=ANY($1::uuid[])", [selectedTenants]);

    // Actual owner job contracts: P3/M4 heads carry job_id, and P4/M3 enqueue
    // queryId/principalId. Original IDs keep the DB lease/fence comparison off
    // unrelated job history; scanning the captured job list is still charged.
    const jobIds = new Set<string>();
    for (const name of ["p3_requests", "p3_resource_intents", "m4_searches"]) {
      for (const row of material.get(name) ?? []) if (typeof row.job_id === "string") jobIds.add(row.job_id);
    }
    const queryOwners = new Map<string, Row>();
    for (const name of ["p4_queries", "m3_queries"]) for (const row of material.get(name) ?? []) queryOwners.set(String(row.id), row);
    const queryJobTypes = new Set(["run_evidence_derivation_v1", "run_capital_program_v2", "run_capital_program_r2_v1", "run_coalition_programme_v1"]);
    const snapshotJobs = rowsFromSnapshot(dump, "jobs");
    for (const row of snapshotJobs) {
      const payload = row.payload && typeof row.payload === "object" && !Array.isArray(row.payload) ? row.payload as Row : {};
      const owner = queryOwners.get(String(payload.queryId));
      if (owner && queryJobTypes.has(String(row.type)) && row.tenant_id === owner.tenant_id
        && payload.tenantId === owner.tenant_id && payload.principalId === owner.principal_id) jobIds.add(String(row.id));
    }
    // Compare membership on both sides. A job newly queued for an existing
    // query is a changed liability even if its query head has not moved yet.
    const ownerBindings = [...queryOwners.values()].map(row => ({
      id: row.id, tenant_id: row.tenant_id, principal_id: row.principal_id,
    }));
    await compare("jobs", snapshotJobs.filter(row => jobIds.has(String(row.id))),
      `id=ANY($1::uuid[]) OR (type=ANY($2::text[]) AND EXISTS (
        SELECT 1 FROM jsonb_to_recordset($3::jsonb) AS owner(id text,tenant_id text,principal_id text)
        WHERE finnor_os.jobs.tenant_id::text=owner.tenant_id
          AND finnor_os.jobs.payload->>'tenantId'=owner.tenant_id
          AND finnor_os.jobs.payload->>'principalId'=owner.principal_id
          AND finnor_os.jobs.payload->>'queryId'=owner.id))`,
      [[...jobIds], [...queryJobTypes], JSON.stringify(ownerBindings)]);
    await compare("job_delivery_attempts", rowsFromSnapshot(dump, "job_delivery_attempts").filter(row => jobIds.has(String(row.job_id))),
      "job_id=ANY($1::uuid[])", [[...jobIds]]);
    // Native P3/P4/M3/M4 permits can identify the actual resource owner without
    // a job_id. Conservatively retain the tenant's whole lease history in this
    // admission comparison; do not invent a query-to-resource-owner mapping.
    await compare("compute_resource_leases", rowsFromSnapshot(dump, "compute_resource_leases")
      .filter(row => protectedTenants.has(String(row.tenant_key)) || jobIds.has(String(row.job_id))),
      "tenant_key=ANY($1::text[]) OR job_id=ANY($2::uuid[])", [selectedTenants, [...jobIds]]);
    return { rowsVisited };
  } catch (error) { return translate(error); }
}


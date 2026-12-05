// Logical snapshot/restore used by the restore drill and integration tests. The
// retired backup_db job is not an active production caller. Loading uses replica
// mode in one transaction; live independent source/rights authority must admit
// the snapshot before normal reads are published.

import pg from "pg";
import { openDispositionRestoreAuthority, type DispositionRestoreOptions, type DispositionRestoreMetrics } from "./source-disposition-restore";
import { sealSourceSnapshot, type SourceSnapshotSeal } from "./source-snapshot-seal";

const MAX_BIND_PARAMETERS = 60_000;

function quoteIdentifier(value: string): string {
  return `"${value.replaceAll('"', '""')}"`;
}

interface RestoreColumnType { array: boolean; bytea: boolean; byteaArray: boolean; json: boolean; generated: boolean }

function byteaValue(value: unknown): Buffer | null {
  if (value === null) return null;
  if (Buffer.isBuffer(value)) return value;
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("RESTORE_BYTEA_ENCODING_INVALID");
  const object = value as Record<string, unknown>;
  const data = object.data;
  // JSON.stringify(Buffer) is this exact shape. This conversion is selected by
  // the database column type; identical JSON/JSONB application values stay JSON.
  if (Object.keys(object).length !== 2 || object.type !== "Buffer" || !Array.isArray(data)
    || data.length > 1_073_741_823) throw new Error("RESTORE_BYTEA_ENCODING_INVALID");
  for (let i = 0; i < data.length; i++) {
    if (!Object.hasOwn(data, i) || !Number.isInteger(data[i]) || data[i] < 0 || data[i] > 255) {
      throw new Error("RESTORE_BYTEA_ENCODING_INVALID");
    }
  }
  return Buffer.from(data);
}

function byteaArrayValue(value: unknown): unknown {
  if (value === null) return null;
  if (!Array.isArray(value)) throw new Error("RESTORE_BYTEA_ENCODING_INVALID");
  return value.map(item => Array.isArray(item) ? byteaArrayValue(item) : byteaValue(item));
}

function encodeValue(value: unknown, type: RestoreColumnType | undefined): unknown {
  if (type?.bytea) return byteaValue(value);
  if (type?.byteaArray) return byteaArrayValue(value);
  if (type?.json && value !== null) return JSON.stringify(value);
  // A real Postgres array must remain a native array so node-postgres encodes it
  // as an array literal. JSON arrays/objects need an explicit JSON representation.
  if (Array.isArray(value) && type?.array) return value;
  if (value !== null && typeof value === "object" && !(value instanceof Date) && !Buffer.isBuffer(value)) {
    return JSON.stringify(value);
  }
  return value;
}

export interface DatabaseDump {
  schemaVersion: 1;
  generatedAt: string;
  tables: Record<string, Record<string, unknown>[]>;
  dispositionSeal?: SourceSnapshotSeal;
}

async function listFinnorTables(client: pg.Client): Promise<string[]> {
  const { rows } = await client.query<{ table_name: string }>(
    `SELECT table_name FROM information_schema.tables WHERE table_schema = 'finnor_os' AND table_type = 'BASE TABLE'
      AND table_name <> 'source_snapshot_seals' ORDER BY table_name`,
  );
  return rows.map((r) => r.table_name);
}

async function listFinnorColumnTypes(client: pg.Client): Promise<Map<string, Map<string, RestoreColumnType>>> {
  const { rows } = await client.query<{ table_name: string; column_name: string; data_type: string; udt_name: string; is_generated: string }>(
    `SELECT table_name, column_name, data_type, udt_name, is_generated
       FROM information_schema.columns
      WHERE table_schema = 'finnor_os'`,
  );
  const result = new Map<string, Map<string, RestoreColumnType>>();
  for (const row of rows) {
    const columns = result.get(row.table_name) ?? new Map<string, RestoreColumnType>();
    columns.set(row.column_name, { array: row.data_type === "ARRAY", bytea: row.udt_name === "bytea",
      byteaArray: row.udt_name === "_bytea", json: row.data_type === "json" || row.data_type === "jsonb", generated: row.is_generated === "ALWAYS" });
    result.set(row.table_name, columns);
  }
  return result;
}

/** Dumps every real table in the finnor_os schema. Development/reference-scale only,
 *  not a real multi-tenant production body of data) — a straight `SELECT *` per table
 *  is the honest scope here; a real production-scale dump would need streaming/paging,
 *  noted as a known limit rather than pretended away. */
export async function dumpAllTables(databaseUrl: string): Promise<DatabaseDump> {
  // Keep PostgreSQL's full timestamp precision. A Date would round microseconds
  // before the snapshot could ever be sealed or restored. Array text is likewise
  // preserved as a native PostgreSQL literal, avoiding Date conversion in pg's
  // timestamp-array parser. This parser is local to this snapshot connection.
  const exactTemporalOids = new Set<number>([1082, 1114, 1184, 1115, 1182, 1185]);
  const client = new pg.Client({ connectionString: databaseUrl, types: {
    getTypeParser(oid, format) {
      return (!format || format === "text") && exactTemporalOids.has(oid)
        ? (value: string) => value : pg.types.getTypeParser(oid, format);
    },
  } });
  await client.connect();
  try {
    await client.query("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY");
    await client.query("SET LOCAL TIME ZONE 'UTC'");
    await client.query("SET LOCAL DateStyle='ISO, YMD'");
    const tableNames = await listFinnorTables(client);
    const tables: Record<string, Record<string, unknown>[]> = {};
    for (const name of tableNames) {
      const { rows } = await client.query(`SELECT * FROM finnor_os.${quoteIdentifier(name)}`);
      tables[name] = rows;
    }
    await client.query("COMMIT");
    const dump: DatabaseDump = { schemaVersion: 1, generatedAt: new Date().toISOString(), tables };
    const seal = await sealSourceSnapshot(client, dump);
    if (seal) dump.dispositionSeal = seal;
    return dump;
  } finally {
    await client.end();
  }
}

/** Restores into a target whose schema has already been migrated. Replaces the
 * dumped table set atomically after the independent live authority admits it. */
export async function restoreAllTables(databaseUrl: string, dump: DatabaseDump, options?: DispositionRestoreOptions): Promise<{ restoredTables: number; restoredRows: number; disposition?: DispositionRestoreMetrics }> {
  if (Object.hasOwn(dump.tables, "source_snapshot_seals")) throw new Error("RESTORE_SNAPSHOT_AUTHORITY_MUST_BE_INDEPENDENT");
  const client = new pg.Client({ connectionString: databaseUrl });
  await client.connect();
  let restoredRows = 0;
  let authority: Awaited<ReturnType<typeof openDispositionRestoreAuthority>> = null;
  try {
    await client.query("BEGIN");
    // Admission also holds the target's migration-coverage lock. Keep it in
    // this transaction so a concurrent schema change cannot pass a preflight
    // check and then change the meaning of the restored rows before commit.
    authority = await openDispositionRestoreAuthority(client, dump, options);
    await client.query("SET session_replication_role = replica");
    const tableNames = Object.keys(dump.tables);
    // pg returns Postgres arrays as JavaScript arrays, just as it returns JSON arrays
    // as JavaScript arrays. The restore path must distinguish them: JSON needs an
    // explicit JSON string (see below), while a real `uuid[]`/`text[]` must remain a
    // native array for pg to encode as a Postgres array literal.
    const columnTypes = await listFinnorColumnTypes(client);
    // Truncate the complete restore set in one statement. Repeating a CASCADE
    // catalog-lock walk once per table made this round trip exceed Vitest's timeout
    // on a slower CI runner even though the database was healthy. One statement is
    // both faster and atomic; the transaction still gives us full-replace semantics.
    if (tableNames.length > 0) {
      await client.query(`TRUNCATE TABLE ${tableNames.map((name) => `finnor_os.${quoteIdentifier(name)}`).join(", ")} CASCADE`);
    }
    for (const name of tableNames) {
      const rows = dump.tables[name]!;
      let offset = 0;
      while (offset < rows.length) {
        const firstRow = rows[offset]!;
        // Stored generated columns (currently search_vector) must be recomputed by
        // PostgreSQL; an INSERT may not provide an explicit value for them.
        const columns = Object.keys(firstRow).filter((column) => !columnTypes.get(name)?.get(column)?.generated);
        if (columns.length === 0) {
          offset++;
          continue;
        }

        // Keep the legacy per-row column omission behavior for hand-authored dumps,
        // while batching the normal dumpAllTables shape. A single INSERT cannot bind
        // more than 65,535 parameters; stay below that server limit with headroom.
        const rowsPerBatch = Math.max(1, Math.floor(MAX_BIND_PARAMETERS / columns.length));
        const batch: Record<string, unknown>[] = [firstRow];
        offset++;
        while (offset < rows.length && batch.length < rowsPerBatch) {
          const candidate = rows[offset]!;
          const candidateColumns = Object.keys(candidate).filter((column) => !columnTypes.get(name)?.get(column)?.generated);
          if (candidateColumns.join("\0") !== columns.join("\0")) break;
          batch.push(candidate);
          offset++;
        }

        const placeholders = batch.map((_, rowIndex) =>
          `(${columns.map((_, columnIndex) => `$${rowIndex * columns.length + columnIndex + 1}`).join(", ")})`,
        ).join(", ");
        // node-postgres's implicit array-vs-JSON handling picks the WRONG one for a
        // jsonb column whose value is a JS array (e.g. decision_receipts.evidence) —
        // it formats it as a Postgres array literal ("{...}"), not JSON, which Postgres
        // then rejects as "invalid input syntax for type json". Explicitly
        // JSON.stringify-ing every plain object/array ourselves sidesteps pg's
        // ambiguous auto-detection entirely; Dates and primitives pass through as-is
        // (pg already binds those correctly for timestamp/text/numeric/uuid columns).
        const values = batch.flatMap((row) => columns.map((column) => encodeValue(row[column], columnTypes.get(name)?.get(column))));
        await client.query(
          `INSERT INTO finnor_os.${quoteIdentifier(name)} (${columns.map(quoteIdentifier).join(", ")}) VALUES ${placeholders}`,
          values,
        );
        restoredRows += batch.length;
      }
    }
    await authority?.apply();
    await client.query("SET session_replication_role = DEFAULT");
    await client.query("COMMIT");
    return { restoredTables: tableNames.length, restoredRows, ...(authority ? { disposition: authority.metrics } : {}) };
  } catch (err) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw err;
  } finally {
    try { await authority?.close(); } finally { await client.end(); }
  }
}

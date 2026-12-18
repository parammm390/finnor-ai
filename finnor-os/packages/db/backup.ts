// Logical data backup for the repository-controlled recovery path. The former
// backup_db provider job is retired by migration 0137; this module does not
// reactivate it. Schema, identity-provider state, external artifact bytes, runtime
// secrets, and the independent dispatch authority need their own recovery owners.
// This implementation still materializes a logical dump in memory; it does not
// claim production-scale streaming or physical/WAL recovery performance.

import { createHash } from "node:crypto";
import pg from "pg";
import { pgConnectionConfig } from "./postgres-connection.mjs";

const MAX_BIND_PARAMETERS = 60_000;
const rawTypes = { getTypeParser: () => (value: string) => value };
const quote = (value: string) => `"${value.replaceAll('"', '""')}"`;
const tableSql = (name: string) => `finnor_os.${quote(name)}`;
const sha256 = (value: string) => createHash("sha256").update(value).digest("hex");

function recoveryClient(databaseUrl: string, applicationName: string): pg.Client {
  const client = new pg.Client({ ...pgConnectionConfig(databaseUrl), application_name: applicationName });
  // A terminated backend rejects its active query and can additionally emit an
  // idle-connection error while ROLLBACK/end drain. Keep that event from killing
  // the process; query/COMMIT failure still rejects the recovery operation.
  client.on("error", () => undefined);
  return client;
}

export interface LegacyDatabaseDump {
  schemaVersion: 1;
  generatedAt: string;
  tables: Record<string, Record<string, unknown>[]>;
}

export interface RecoveryPoint {
  /** This MVCC snapshot, not the wall-clock timestamp or WAL observation, defines
   * which transactions the logical backup contains. */
  snapshot: string;
  capturedAt: string;
  walLsnObservation: string;
  database: string;
  serverVersion: string;
}

interface ColumnDefinition {
  table: string;
  name: string;
  position: number;
  type: string;
  generated: string;
  identity: string;
  notNull: boolean;
  collation: string | null;
  defaultExpression: string | null;
}

interface SequenceDefinition {
  name: string;
  increment: string;
  min: string;
  max: string;
  start: string;
  cache: string;
  cycle: boolean;
  ownerTable: string | null;
  ownerColumn: string | null;
  owner: string;
  acl: string | null;
}

export interface BackupCatalog {
  database: { encoding: string; collate: string; ctype: string; localeProvider: string | null; locale: string | null; collationVersion: string | null };
  tables: { name: string; owner: string; rowSecurity: boolean; forceRowSecurity: boolean; acl: string | null }[];
  columns: ColumnDefinition[];
  sequences: SequenceDefinition[];
  definitions: { kind: string; name: string; definition: string }[];
}

export interface ExactDatabaseDump {
  schemaVersion: 2;
  encoding: "postgres-text";
  generatedAt: string;
  recoveryPoint: RecoveryPoint;
  catalog: BackupCatalog;
  schemaSha256: string;
  /** Exact text from the PostgreSQL wire protocol. JSON, arrays, bytea, numeric,
   * timestamp and bigint values never pass through lossy JavaScript parsers. */
  tables: Record<string, Record<string, string | null>[]>;
  tableIntegrity: Record<string, { rows: number; sha256: string }>;
  /** Sequences are non-MVCC allocation watermarks sampled AFTER the data read.
   * They can run ahead of this recovery point; gaps are retained, never reused. */
  sequences: Record<string, { lastValue: string; isCalled: boolean }>;
  sha256: string;
}

export type DatabaseDump = LegacyDatabaseDump | ExactDatabaseDump;

export interface BackupOptions {
  /** Allows a recovery bundle to gather other database-owned references under
   * this exact snapshot. Throwing aborts the backup. The callback must not mutate
   * the database; PostgreSQL enforces READ ONLY. */
  onSnapshot?: (client: pg.Client, point: RecoveryPoint) => Promise<void>;
}

export interface RestoreResult {
  restoredTables: number;
  restoredRows: number;
  verification: "exact" | "legacy-unverified";
  verifiedForeignKeys: number;
}

async function configureText(client: pg.Client): Promise<void> {
  // row_security=off fails instead of silently dumping only the connected user's
  // permitted rows. It does not itself grant a role BYPASSRLS.
  await client.query("SET LOCAL row_security = off; SET LOCAL search_path = pg_catalog; SET LOCAL TimeZone = 'UTC'; SET LOCAL DateStyle = 'ISO, YMD'; SET LOCAL IntervalStyle = 'iso_8601'; SET LOCAL bytea_output = 'hex'; SET LOCAL extra_float_digits = 3");
}

async function readCatalog(client: pg.Client): Promise<BackupCatalog> {
  const database = await client.query<BackupCatalog["database"]>(`SELECT pg_encoding_to_char(encoding) AS encoding,
    datcollate AS collate,datctype AS ctype,to_jsonb(d)->>'datlocprovider' AS "localeProvider",
    coalesce(to_jsonb(d)->>'datlocale',to_jsonb(d)->>'daticulocale') AS locale,to_jsonb(d)->>'datcollversion' AS "collationVersion"
    FROM pg_database d WHERE datname=current_database()`);
  const unsupported = await client.query(`SELECT c.relname FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
    WHERE n.nspname='finnor_os' AND (c.relkind IN ('f','p','m') OR c.relispartition
      OR EXISTS(SELECT 1 FROM pg_inherits i WHERE i.inhrelid=c.oid OR i.inhparent=c.oid))`);
  if (unsupported.rows.length) throw new Error("Logical backup requires an explicit recovery owner for foreign, partitioned, inherited tables or materialized views");
  const tables = await client.query<BackupCatalog["tables"][number]>(`SELECT c.relname AS name,pg_get_userbyid(c.relowner) AS owner,
    c.relrowsecurity AS "rowSecurity",c.relforcerowsecurity AS "forceRowSecurity",c.relacl::text AS acl
    FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
    WHERE n.nspname='finnor_os' AND c.relkind='r' ORDER BY c.relname`);
  const columns = await client.query<ColumnDefinition>(`SELECT c.relname AS "table",a.attname AS name,
    a.attnum::int AS position,format_type(a.atttypid,a.atttypmod) AS type,
    a.attgenerated AS generated,a.attidentity AS identity,a.attnotnull AS "notNull",
    CASE WHEN a.attcollation=0 THEN NULL ELSE (SELECT cn.nspname||'.'||co.collname FROM pg_collation co JOIN pg_namespace cn ON cn.oid=co.collnamespace WHERE co.oid=a.attcollation) END AS collation,
    pg_get_expr(d.adbin,d.adrelid) AS "defaultExpression"
    FROM pg_attribute a JOIN pg_class c ON c.oid=a.attrelid JOIN pg_namespace n ON n.oid=c.relnamespace
    LEFT JOIN pg_attrdef d ON d.adrelid=c.oid AND d.adnum=a.attnum
    WHERE n.nspname='finnor_os' AND c.relkind='r' AND a.attnum>0 AND NOT a.attisdropped
    ORDER BY c.relname,a.attnum`);
  const sequences = await client.query<SequenceDefinition>(`SELECT c.relname AS name,
    s.seqincrement::text AS increment,s.seqmin::text AS min,s.seqmax::text AS max,s.seqstart::text AS start,
    s.seqcache::text AS cache,s.seqcycle AS cycle,t.relname AS "ownerTable",a.attname AS "ownerColumn",
    pg_get_userbyid(c.relowner) AS owner,c.relacl::text AS acl
    FROM pg_sequence s JOIN pg_class c ON c.oid=s.seqrelid JOIN pg_namespace n ON n.oid=c.relnamespace
    LEFT JOIN pg_depend d ON d.classid='pg_class'::regclass AND d.objid=c.oid AND d.deptype IN ('a','i')
    LEFT JOIN pg_class t ON t.oid=d.refobjid LEFT JOIN pg_attribute a ON a.attrelid=t.oid AND a.attnum=d.refobjsubid
    WHERE n.nspname='finnor_os' ORDER BY c.relname`);
  const definitions = await client.query<BackupCatalog["definitions"][number]>(`
    SELECT 'constraint' AS kind,c.relname||'.'||k.conname AS name,pg_get_constraintdef(k.oid,true) AS definition
      FROM pg_constraint k JOIN pg_class c ON c.oid=k.conrelid JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='finnor_os'
    UNION ALL SELECT 'index',tablename||'.'||indexname,indexdef FROM pg_indexes WHERE schemaname='finnor_os'
    UNION ALL SELECT 'trigger',c.relname||'.'||t.tgname,pg_get_triggerdef(t.oid,true)||' enabled='||t.tgenabled::text
      FROM pg_trigger t JOIN pg_class c ON c.oid=t.tgrelid JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='finnor_os' AND NOT t.tgisinternal
    UNION ALL SELECT 'policy',tablename||'.'||policyname,concat_ws('|',permissive,roles::text,cmd,qual,with_check)
      FROM pg_policies WHERE schemaname='finnor_os'
    UNION ALL SELECT 'function',p.proname||'('||pg_get_function_identity_arguments(p.oid)||')',
      pg_get_functiondef(p.oid)||' owner='||pg_get_userbyid(p.proowner)||' acl='||coalesce(p.proacl::text,'default')
      FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace WHERE n.nspname='finnor_os' AND p.prokind IN ('f','p','w')
    UNION ALL SELECT 'view',viewname,definition FROM pg_views WHERE schemaname='finnor_os'
    UNION ALL SELECT 'extension',e.extname,n.nspname||'|'||e.extversion FROM pg_extension e JOIN pg_namespace n ON n.oid=e.extnamespace
    ORDER BY kind,name,definition`);
  return { database: database.rows[0]!, tables: tables.rows, columns: columns.rows, sequences: sequences.rows, definitions: definitions.rows };
}

function tableDigest(columns: readonly string[], rows: Record<string, unknown>[]): string {
  const expectedColumns = [...columns].sort().join("\0");
  const encoded = rows.map((row) => {
    if (Object.keys(row).sort().join("\0") !== expectedColumns) throw new Error("Backup row has missing or unexpected columns");
    return JSON.stringify(columns.map((column) => {
      const value = row[column];
      if (value !== null && typeof value !== "string") throw new Error("Exact backup field is not PostgreSQL text");
      return value;
    }));
  }).sort();
  const hash = createHash("sha256").update(JSON.stringify(columns)).update("\n");
  for (const row of encoded) hash.update(row).update("\n");
  return hash.digest("hex");
}

function manifestDigest(dump: ExactDatabaseDump): string {
  return sha256(JSON.stringify({ schemaVersion: dump.schemaVersion, encoding: dump.encoding, generatedAt: dump.generatedAt,
    recoveryPoint: dump.recoveryPoint, schemaSha256: dump.schemaSha256, tableIntegrity: dump.tableIntegrity, sequences: dump.sequences }));
}

function assertCatalog(dump: ExactDatabaseDump, actual: BackupCatalog): void {
  if (sha256(JSON.stringify(actual)) === dump.schemaSha256) return;
  let difference = "catalogue";
  for (const key of Object.keys(actual) as (keyof BackupCatalog)[]) {
    if (JSON.stringify(actual[key]) === JSON.stringify(dump.catalog[key])) continue;
    difference = key;
    const expectedRows = dump.catalog[key], actualRows = actual[key];
    if (Array.isArray(expectedRows) && Array.isArray(actualRows)) {
      const index = expectedRows.findIndex((row, i) => JSON.stringify(row) !== JSON.stringify(actualRows[i]));
      const row = expectedRows[index] as { name?: string; table?: string; kind?: string } | undefined;
      if (row) difference += `:${[row.kind,row.table,row.name].filter(Boolean).join(".")}`;
    }
    break;
  }
  throw new Error(`Restore target schema differs from the recovery point (${difference})`);
}

/** Checks transport/storage integrity, NOT authenticity. Store this digest under
 * the protected recovery manifest/signature owner; an editable checksum cannot
 * authenticate its own editable backup. */
export function verifyDatabaseDump(dump: ExactDatabaseDump): void {
  if (dump.schemaVersion !== 2 || dump.encoding !== "postgres-text") throw new Error("Exact database backup format required");
  if (sha256(JSON.stringify(dump.catalog)) !== dump.schemaSha256) throw new Error("Backup schema checksum mismatch");
  const names = dump.catalog.tables.map((table) => table.name);
  for (const actual of [Object.keys(dump.tables), Object.keys(dump.tableIntegrity)]) {
    if ([...actual].sort().join("\0") !== [...names].sort().join("\0")) throw new Error("Backup table inventory mismatch");
  }
  for (const name of names) {
    const columns = dump.catalog.columns.filter((column) => column.table === name).map((column) => column.name);
    const expected = dump.tableIntegrity[name]!;
    if (expected.rows !== dump.tables[name]!.length || expected.sha256 !== tableDigest(columns, dump.tables[name]!)) {
      throw new Error(`Backup table checksum mismatch: ${name}`);
    }
  }
  if (Object.keys(dump.sequences).sort().join("\0") !== dump.catalog.sequences.map((sequence) => sequence.name).sort().join("\0")) {
    throw new Error("Backup sequence inventory mismatch");
  }
  for (const sequence of Object.values(dump.sequences)) {
    if (!/^-?\d+$/.test(sequence.lastValue) || typeof sequence.isCalled !== "boolean") throw new Error("Invalid sequence watermark");
  }
  if (manifestDigest(dump) !== dump.sha256) throw new Error("Backup manifest checksum mismatch");
}

/** A single READ ONLY REPEATABLE READ snapshot owns every ordinary table read.
 * Existing writes proceed; the shared migration lock blocks schema migration for
 * the finite capture, and table locks prevent concurrent DDL/TRUNCATE. */
export async function dumpAllTables(databaseUrl: string, options: BackupOptions = {}): Promise<ExactDatabaseDump> {
  const client = recoveryClient(databaseUrl, "finnor-recovery-backup");
  await client.connect();
  try {
    await client.query("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY");
    await configureText(client);
    const point = await client.query<RecoveryPoint>({ text: `SELECT txid_current_snapshot()::text AS snapshot,
      statement_timestamp()::text AS "capturedAt",pg_current_wal_lsn()::text AS "walLsnObservation",
      current_database() AS database,current_setting('server_version') AS "serverVersion"`, types: rawTypes });
    const recoveryPoint = point.rows[0]!;
    // Transaction-scoped even through transaction-mode connection poolers. The
    // cut precedes any wait for an in-progress migration: do not label it with a
    // later timestamp. If concurrent DDL made this earlier schema unreadable,
    // capture fails instead of mixing it with a later schema/data revision.
    await client.query("SELECT pg_advisory_xact_lock_shared(hashtextextended('finnor_os._migrations',0))");
    const catalog = await readCatalog(client);
    if (catalog.tables.length) await client.query(`LOCK TABLE ${catalog.tables.map((table) => tableSql(table.name)).join(",")} IN ACCESS SHARE MODE`);
    await options.onSnapshot?.(client, recoveryPoint);
    const tables: ExactDatabaseDump["tables"] = Object.create(null);
    const tableIntegrity: ExactDatabaseDump["tableIntegrity"] = Object.create(null);
    for (const { name } of catalog.tables) {
      const result = await client.query<Record<string, string | null>>({ text: `SELECT * FROM ${tableSql(name)}`, types: rawTypes });
      tables[name] = result.rows;
      tableIntegrity[name] = { rows: result.rows.length, sha256: tableDigest(catalog.columns.filter((c) => c.table === name).map((c) => c.name), result.rows) };
    }
    const sequences: ExactDatabaseDump["sequences"] = Object.create(null);
    for (const { name } of catalog.sequences) {
      const result = await client.query<{ lastValue: string; isCalled: boolean }>(`SELECT last_value::text AS "lastValue",is_called AS "isCalled" FROM ${tableSql(name)}`);
      sequences[name] = result.rows[0]!;
    }
    await client.query("COMMIT");
    const dump: ExactDatabaseDump = { schemaVersion: 2, encoding: "postgres-text", generatedAt: new Date().toISOString(),
      recoveryPoint, catalog, schemaSha256: sha256(JSON.stringify(catalog)), tables, tableIntegrity, sequences, sha256: "" };
    dump.sha256 = manifestDigest(dump);
    return dump;
  } catch (error) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw error;
  } finally {
    await client.end();
  }
}

function encodeLegacy(value: unknown, type: string): unknown {
  // Version 1 stored the parsed JSON value. Even a string that looks like a
  // number or a JSON document must round-trip as a string.
  if (typeof value === "string" && (type === "json" || type === "jsonb")) return JSON.stringify(value);
  if (value !== null && typeof value === "object" && type === "bytea" && !Buffer.isBuffer(value)) {
    const serialized = value as { type?: string; data?: unknown };
    if (serialized.type === "Buffer" && Array.isArray(serialized.data) && serialized.data.every((byte) => Number.isInteger(byte) && byte >= 0 && byte <= 255)) {
      return Buffer.from(serialized.data);
    }
  }
  if (Array.isArray(value) && type.endsWith("[]")) return value;
  if (value !== null && typeof value === "object" && !(value instanceof Date) && !Buffer.isBuffer(value)) return JSON.stringify(value);
  return value;
}

async function verifyForeignKeys(client: pg.Client): Promise<number> {
  const keys = await client.query<{ name: string; childSchema: string; childTable: string; parentSchema: string;
    parentTable: string; childColumns: string[]; parentColumns: string[]; match: string }>(`
    SELECT k.conname AS name,n.nspname AS "childSchema",c.relname AS "childTable",pn.nspname AS "parentSchema",p.relname AS "parentTable",
      ARRAY(SELECT a.attname::text FROM unnest(k.conkey) WITH ORDINALITY u(num,ord) JOIN pg_attribute a ON a.attrelid=k.conrelid AND a.attnum=u.num ORDER BY u.ord) AS "childColumns",
      ARRAY(SELECT a.attname::text FROM unnest(k.confkey) WITH ORDINALITY u(num,ord) JOIN pg_attribute a ON a.attrelid=k.confrelid AND a.attnum=u.num ORDER BY u.ord) AS "parentColumns",
      k.confmatchtype AS match
    FROM pg_constraint k JOIN pg_class c ON c.oid=k.conrelid JOIN pg_namespace n ON n.oid=c.relnamespace
    JOIN pg_class p ON p.oid=k.confrelid JOIN pg_namespace pn ON pn.oid=p.relnamespace
    WHERE k.contype='f' AND n.nspname='finnor_os' ORDER BY c.relname,k.conname`);
  for (const key of keys.rows) {
    const present = key.childColumns.map((column) => `c.${quote(column)} IS NOT NULL`);
    const match = key.childColumns.map((column, i) => `p.${quote(key.parentColumns[i]!)}=c.${quote(column)}`).join(" AND ");
    const missing = `NOT EXISTS(SELECT 1 FROM ${quote(key.parentSchema)}.${quote(key.parentTable)} p WHERE ${match})`;
    const predicate = key.match === "f"
      ? `(${present.join(" OR ")}) AND (NOT (${present.join(" AND ")}) OR ${missing})`
      : `(${present.join(" AND ")}) AND ${missing}`;
    const invalid = await client.query(`SELECT 1 FROM ${quote(key.childSchema)}.${quote(key.childTable)} c WHERE ${predicate} LIMIT 1`);
    if (invalid.rows.length) throw new Error(`Restored foreign key violation: ${key.childTable}.${key.name}`);
  }
  return keys.rows.length;
}

async function verifyRows(client: pg.Client, dump: ExactDatabaseDump): Promise<number> {
  let count = 0;
  for (const { name } of dump.catalog.tables) {
    const result = await client.query<Record<string, string | null>>({ text: `SELECT * FROM ${tableSql(name)}`, types: rawTypes });
    const digest = tableDigest(dump.catalog.columns.filter((column) => column.table === name).map((column) => column.name), result.rows);
    if (result.rows.length !== dump.tableIntegrity[name]!.rows || digest !== dump.tableIntegrity[name]!.sha256) throw new Error(`Restored data differs from the recovery point: ${name}`);
    count += result.rows.length;
  }
  return count;
}

async function verifySequences(client: pg.Client, dump: ExactDatabaseDump): Promise<number> {
  for (const { name } of dump.catalog.sequences) {
    const expected = dump.sequences[name]!;
    const result = await client.query(`SELECT last_value::text AS value,is_called FROM ${tableSql(name)}`);
    if (result.rows[0]?.value !== expected.lastValue || result.rows[0]?.is_called !== expected.isCalled) {
      throw new Error(`Restored sequence watermark mismatch: ${name}`);
    }
  }
  return dump.catalog.sequences.length;
}

/** An independent connection can close the pretraffic gate after provisioning or
 * restore. It checks every stored and generated value, not selected row counts. */
export async function verifyRestoredDatabase(databaseUrl: string, dump: ExactDatabaseDump): Promise<{ verifiedTables: number; verifiedRows: number; verifiedForeignKeys: number; verifiedSequences: number }> {
  verifyDatabaseDump(dump);
  const client = recoveryClient(databaseUrl, "finnor-recovery-verify");
  await client.connect();
  try {
    await client.query("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY");
    await configureText(client);
    const catalog = await readCatalog(client);
    assertCatalog(dump, catalog);
    const verifiedRows = await verifyRows(client, dump);
    const verifiedForeignKeys = await verifyForeignKeys(client);
    const verifiedSequences = await verifySequences(client, dump);
    await client.query("COMMIT");
    return { verifiedTables: catalog.tables.length, verifiedRows, verifiedForeignKeys, verifiedSequences };
  } catch (error) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw error;
  } finally {
    await client.end();
  }
}

/** Full replacement into an already provisioned, traffic-closed schema. v2 checks
 * its complete schema and data before COMMIT. v1 remains readable for emergency
 * compatibility, but cannot recover timestamp precision already lost by v1 or
 * establish a consistent recovery point and is explicitly unverified. */
export async function restoreAllTables(databaseUrl: string, dump: DatabaseDump): Promise<RestoreResult> {
  if (dump.schemaVersion !== 1 && dump.schemaVersion !== 2) throw new Error("Unsupported database backup format");
  if (!dump.tables || typeof dump.tables !== "object" || Array.isArray(dump.tables)
    || Object.values(dump.tables).some((rows) => !Array.isArray(rows)
      || rows.some((row) => !row || typeof row !== "object" || Array.isArray(row)))) {
    throw new Error("Invalid database backup table data");
  }
  if (dump.schemaVersion === 2) verifyDatabaseDump(dump);
  const client = recoveryClient(databaseUrl, "finnor-recovery-restore");
  await client.connect();
  let restoredRows = 0;
  try {
    await client.query("BEGIN");
    await configureText(client);
    await client.query("SELECT pg_advisory_xact_lock(hashtextextended('finnor_os._migrations',0))");
    const catalog = await readCatalog(client);
    if (dump.schemaVersion === 2) assertCatalog(dump, catalog);
    const tableNames = Object.keys(dump.tables);
    for (const name of tableNames) {
      if (!catalog.tables.some((table) => table.name === name)) throw new Error(`Unknown restore table: ${name}`);
    }
    // Triggers include immutable receipts and derived writers: re-running them
    // would invent history. Skip them only within this transaction, then validate
    // all foreign keys independently instead of assuming re-enable validates data.
    await client.query("SET LOCAL session_replication_role = replica");
    if (tableNames.length) await client.query(`TRUNCATE TABLE ${tableNames.map(tableSql).join(",")}`);
    for (const name of tableNames) {
      const rows = dump.tables[name]!;
      const definitions = catalog.columns.filter((column) => column.table === name);
      let offset = 0;
      while (offset < rows.length) {
        const columns = Object.keys(rows[offset]!).filter((name) => !definitions.find((column) => column.name === name)?.generated);
        for (const column of columns) if (!definitions.some((definition) => definition.name === column)) throw new Error(`Unknown restore column: ${name}.${column}`);
        if (!columns.length) {
          await client.query(`INSERT INTO ${tableSql(name)} DEFAULT VALUES`);
          offset++; restoredRows++; continue;
        }
        const batch = [rows[offset++]!];
        const batchLimit = Math.max(1, Math.floor(MAX_BIND_PARAMETERS / columns.length));
        while (offset < rows.length && batch.length < batchLimit) {
          const candidate = rows[offset]!;
          const shape = Object.keys(candidate).filter((name) => !definitions.find((column) => column.name === name)?.generated);
          if (shape.join("\0") !== columns.join("\0")) break;
          batch.push(candidate); offset++;
        }
        const placeholders = batch.map((_, row) => `(${columns.map((_, column) => `$${row * columns.length + column + 1}`).join(",")})`).join(",");
        const values = batch.flatMap((row) => columns.map((column) => dump.schemaVersion === 2
          ? row[column] : encodeLegacy(row[column], definitions.find((definition) => definition.name === column)!.type)));
        await client.query(`INSERT INTO ${tableSql(name)} (${columns.map(quote).join(",")}) OVERRIDING SYSTEM VALUE VALUES ${placeholders}`, values);
        restoredRows += batch.length;
      }
    }
    await client.query("SET LOCAL session_replication_role = origin");
    const verifiedForeignKeys = await verifyForeignKeys(client);
    if (dump.schemaVersion === 2) {
      await verifyRows(client, dump);
      for (const sequence of catalog.sequences) {
        const state = dump.sequences[sequence.name]!;
        // ALTER RESTART is transactional, unlike setval. CACHE 1 permits consuming
        // the original last value without reserving an extra cache-sized range.
        await client.query(`ALTER SEQUENCE ${tableSql(sequence.name)} RESTART WITH ${state.lastValue} CACHE 1`);
        if (state.isCalled) await client.query("SELECT nextval($1::regclass)", [tableSql(sequence.name)]);
        await client.query(`ALTER SEQUENCE ${tableSql(sequence.name)} CACHE ${sequence.cache}`);
      }
      await verifySequences(client, dump);
    } else {
      // v1 never recorded allocator state. Advance owned ascending sequences past
      // restored IDs without pretending deleted/reserved IDs have been recovered.
      for (const sequence of catalog.sequences) {
        if (!sequence.ownerTable || !sequence.ownerColumn || !tableNames.includes(sequence.ownerTable)) continue;
        const aggregate = BigInt(sequence.increment) > 0n ? "max" : "min";
        const result = await client.query(`SELECT ${aggregate}(${quote(sequence.ownerColumn)})::text AS value FROM ${tableSql(sequence.ownerTable)}`);
        const value = result.rows[0]?.value;
        const next = value === null ? BigInt(sequence.start) : BigInt(value) + BigInt(sequence.increment);
        await client.query(`ALTER SEQUENCE ${tableSql(sequence.name)} RESTART WITH ${next}`);
      }
    }
    await client.query("COMMIT");
    return { restoredTables: tableNames.length, restoredRows, verification: dump.schemaVersion === 2 ? "exact" : "legacy-unverified", verifiedForeignKeys };
  } catch (error) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw error;
  } finally {
    await client.end();
  }
}

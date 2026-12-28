// Full migrated-schema regression for packages/db/backup.ts, using real throwaway
// PostgreSQL databases and persisted JSON, without pg_dump or createdb binaries.
// The legacy backup_db worker type was retired by migration 0137. Run this suite
// against its own disposable source with scripts/recovery/verify-data-integrity.mts.

import fc from "fast-check";
import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import pg from "pg";
import { randomUUID } from "node:crypto";
import { migrate } from "../../packages/db/migrate";
import { seed, SEED_TENANT_ID } from "../../packages/db/seed";
import { withTenant, closePool, tenants } from "@finnor/db";
import { eq } from "drizzle-orm";
import { dumpAllTables, restoreAllTables, verifyRestoredDatabase } from "../../packages/db/backup";
import { installVerticalFixtureSeam } from "../vertical-fixture-seam";

const SOURCE_URL = process.env.DATABASE_URL ?? "postgres://finnor:finnor@localhost:5432/finnor";
// This is a real schema-wide round trip, not a unit fixture. Keep enough headroom
// for a constrained CI runner while still failing a genuinely stuck restore.
const BACKUP_RESTORE_TIMEOUT_MS = 180_000;

async function dbUp(): Promise<boolean> {
  const c = new pg.Client({ connectionString: SOURCE_URL, connectionTimeoutMillis: 2000 });
  try {
    await c.connect();
    await c.end();
    return true;
  } catch {
    return false;
  }
}
const available = await dbUp();

function targetUrl(dbName: string): string {
  const u = new URL(SOURCE_URL);
  u.pathname = `/${dbName}`;
  return u.toString();
}

describe.skipIf(!available)("backup/restore round-trip (A4.T4, no pg_dump dependency)", () => {
  const targetDb = `finnor_backup_drill_${randomUUID().replace(/-/g, "_")}`;

  beforeAll(async () => {
    process.env.DATABASE_URL = SOURCE_URL;
    await migrate(SOURCE_URL);
    await seed(SOURCE_URL);
    // Vitest setup runs before migration on a fresh standalone cluster.
    // Install the same test-only objects on both sides of the exact restore.
    await installVerticalFixtureSeam(SOURCE_URL);

    const admin = new pg.Client({ connectionString: SOURCE_URL });
    await admin.connect();
    const extensions = await admin.query<{ name: string; namespace: string; version: string }>(
      "SELECT e.extname AS name,n.nspname AS namespace,e.extversion AS version FROM pg_extension e JOIN pg_namespace n ON n.oid=e.extnamespace ORDER BY e.extname",
    );
    await admin.query(`CREATE DATABASE ${targetDb}`);
    await admin.end();

    // Extension placement is a recovery input. 0000 changes the local migration
    // role's future search_path; without this provisioning step, 0084 installs
    // unaccent in public for the first database and finnor_os for the second.
    // Matching migration filenames alone did not establish an identical schema.
    const provision = new pg.Client({ connectionString: targetUrl(targetDb) });
    await provision.connect();
    try {
      const identifier = (value: string) => `"${value.replaceAll('"','""')}"`;
      const literal = (value: string) => `'${value.replaceAll("'","''")}'`;
      for (const extension of extensions.rows) {
        const existing = await provision.query("SELECT 1 FROM pg_namespace WHERE nspname=$1",[extension.namespace]);
        if (!existing.rows.length) await provision.query(`CREATE SCHEMA ${identifier(extension.namespace)}`);
        await provision.query(`CREATE EXTENSION IF NOT EXISTS ${identifier(extension.name)} WITH SCHEMA ${identifier(extension.namespace)} VERSION ${literal(extension.version)}`);
      }
    } finally { await provision.end(); }
    await migrate(targetUrl(targetDb));
    await installVerticalFixtureSeam(targetUrl(targetDb));
  }, BACKUP_RESTORE_TIMEOUT_MS);

  afterAll(async () => {
    await closePool();
    const admin = new pg.Client({ connectionString: SOURCE_URL });
    await admin.connect();
    await admin.query(`DROP DATABASE IF EXISTS ${targetDb} WITH (FORCE)`);
    await admin.end();
  }, 30_000);

  it("persists every finnor_os table and exactly verifies its restored schema, values and constraints", async () => {
    const dump = await dumpAllTables(SOURCE_URL);
    expect(dump.schemaVersion).toBe(2);
    expect(Object.keys(dump.tables).length).toBeGreaterThan(30); // real table count, not a stub
    expect(dump.tables.tenants!.length).toBeGreaterThan(0); // real seeded data present

    // Exercise the persisted JSON wire format, including bytea and exact text
    // values; an in-memory round trip alone missed the old Buffer/Date defects.
    const persisted = JSON.parse(JSON.stringify(dump));
    const result = await restoreAllTables(targetUrl(targetDb), persisted);
    expect(result.restoredTables).toBe(Object.keys(dump.tables).length);
    expect(result.verification).toBe("exact");
    const verified = await verifyRestoredDatabase(targetUrl(targetDb), persisted);
    expect(verified.verifiedRows).toBe(result.restoredRows);

    const target = new pg.Client({ connectionString: targetUrl(targetDb) });
    await target.connect();
    try {
      for (const table of ["tenants", "domain_actions", "households", "action_log"]) {
        const sourceCount = dump.tables[table]!.length;
        const { rows } = await target.query(`SELECT count(*)::int AS n FROM finnor_os.${table}`);
        expect(rows[0].n).toBe(sourceCount);
      }
      // Content check, not just counts — the actual seeded tenant row round-tripped
      // with its real id and name intact, not just a same-sized placeholder.
      const [sourceTenant] = await withTenant(SEED_TENANT_ID, (db) => db.select().from(tenants).where(eq(tenants.id, SEED_TENANT_ID)));
      const { rows: targetTenantRows } = await target.query("SELECT id, name FROM finnor_os.tenants WHERE id = $1", [SEED_TENANT_ID]);
      expect(targetTenantRows[0].id).toBe(SEED_TENANT_ID);
      expect(targetTenantRows[0].name).toBe(sourceTenant?.name);
    } finally {
      await target.end();
    }
  }, BACKUP_RESTORE_TIMEOUT_MS);

  // Regression: dd3eb13a 6bddf111
  it("restores generated JSON, PostgreSQL arrays and generated columns after serializing a dump", async () => {
    const source = new pg.Client({ connectionString: SOURCE_URL });
    const target = new pg.Client({ connectionString: targetUrl(targetDb) });
    const fixture = "finnor_os.backup_roundtrip_property";
    await source.connect();
    await target.connect();
    try {
      for (const client of [source, target]) await client.query(
        `CREATE TABLE ${fixture} (id integer PRIMARY KEY, tags text[], payload jsonb,
          derived integer GENERATED ALWAYS AS (cardinality(tags)) STORED)`,
      );
      const item = fc.record({
        tags: fc.option(fc.array(fc.oneof(fc.constant(null), fc.string()), { maxLength: 6 }), { nil: null }),
        payload: fc.oneof(fc.array(fc.jsonValue(), { maxLength: 4 }), fc.dictionary(fc.string(), fc.jsonValue()), fc.string()),
      });
      const seed = 16_231;
      const cases = [
        { tags: ["space value", "comma,value", 'quote"', null], payload: '"quoted-looking string"' },
        { tags: null, payload: "123" },
        { tags: [], payload: "null" },
        { tags: [], payload: '{"key":true}' },
        ...fc.sample(item, { seed, numRuns: 60 }),
      ];
      for (const [id, { tags, payload }] of cases.entries()) {
        await source.query(`INSERT INTO ${fixture}(id,tags,payload) VALUES ($1,$2,$3::jsonb)`, [id, tags, JSON.stringify(payload)]);
      }
      await source.query(`INSERT INTO ${fixture}(id,payload) VALUES (1000,'null'::jsonb),(1001,NULL),(1002,'123456789012345678901234567890'::jsonb)`);
      const read = (client: pg.Client) => client.query(`SELECT id,tags,payload::text AS payload,derived FROM ${fixture} ORDER BY id`).then(r => r.rows);
      const expected = await read(source);
      const dump: Awaited<ReturnType<typeof dumpAllTables>> = JSON.parse(JSON.stringify(await dumpAllTables(SOURCE_URL)));
      const table = fixture.split(".")[1]!;
      dump.tables[table]!.reverse();
      const result = await restoreAllTables(targetUrl(targetDb), dump);
      const actual = await read(target);
      expect(actual).toEqual(expected);
      expect(result.restoredRows).toBe(Object.values(dump.tables).reduce((total, rows) => total + rows.length, 0));
      // A corrupt exact backup must fail before the transaction touches the target.
      dump.tables[table]!.push({ ...dump.tables[table]![0], id: "invalid integer" });
      await expect(restoreAllTables(targetUrl(targetDb), dump)).rejects.toThrow(/Backup table checksum mismatch/);
      expect(await read(target)).toEqual(expected);
      // Legacy records have no digest. Fail during INSERT to exercise rollback after TRUNCATE.
      const invalid = { schemaVersion: 1 as const, generatedAt: dump.generatedAt, tables: {
        [table]: [{ id: 1 }, { id: "invalid integer" }],
      } };
      await expect(restoreAllTables(targetUrl(targetDb), invalid)).rejects.toThrow(/invalid input syntax/);
      const afterFailedRestore = await read(target);
      expect(afterFailedRestore).toEqual(expected);
      const legacy = { schemaVersion: 1 as const, generatedAt: dump.generatedAt, tables: {
        [table]: cases.map(({ tags, payload }, id) => ({ id, tags, payload })),
      } };
      await restoreAllTables(targetUrl(targetDb), legacy);
      const afterLegacy = await read(target);
      expect(afterLegacy).toEqual(expected.filter(row => row.id < 1000));
      const root = process.env.FINNOR_HISTORICAL_PROPERTY_EVIDENCE_DIR ?? tmpdir();
      await mkdir(root, { recursive: true });
      const evidence = await mkdtemp(join(root, "finnor-backup-property-"));
      await writeFile(join(evidence, "results.json"), JSON.stringify({ seed, cases, expected, actual, afterFailedRestore, afterLegacy,
        rerun: "cd finnor-os && npx vitest run tests/integration/backup-restore.test.ts" }, null, 2) + "\n");
      console.log("Backup property evidence:", evidence);
    } finally {
      await Promise.all([source, target].map(async client => {
        try { await client.query(`DROP TABLE IF EXISTS ${fixture}`); }
        finally { await client.end(); }
      }));
    }
  }, BACKUP_RESTORE_TIMEOUT_MS);
});

// Full migrated-schema regression for packages/db/backup.ts, using real throwaway
// PostgreSQL databases and persisted JSON, without pg_dump or createdb binaries.
// The legacy backup_db worker type was retired by migration 0137. Run this suite
// against its own disposable source with scripts/recovery/verify-data-integrity.mts.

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
});

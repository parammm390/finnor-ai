// Applies SQL migrations in order, tracked in a _migrations table. Idempotent:
// re-running skips already-applied files. Run via CI before deploy (§24).

import { readdir, readFile } from "node:fs/promises";
import { createHash } from "node:crypto";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { setTimeout as delay } from "node:timers/promises";
import pg from "pg";
import { pgConnectionConfig } from "./index";
import { isProtectedProductionDatabaseTarget } from "./production-target-guard";
import { HISTORICAL_PRODUCTION_MIGRATIONS } from "./historical-migration-lineage";
import {
  assertProductionMutationCapability,
  authorizeProductionMutation,
  type ProductionMutationAuthorizationResult,
} from "../../../scripts/release/production-mutation-guard.mjs";

import { orderMigrationNames } from "./migration-order";

const MIGRATIONS_DIR = join(dirname(fileURLToPath(import.meta.url)), "migrations");
const ONLINE_DESK_CAPTURE = "0221_employee_desk_evidence_capture.sql";

export interface MigrationFile {
  name: string;
  sql: string;
}

async function withMigrationLock<T>(client: pg.Client, apply: () => Promise<{ result: T; finalSql?: string }>, retryBusy = false): Promise<T> {
  const retryUntil = Date.now() + 5_000;
  for (;;) {
    await client.query("BEGIN ISOLATION LEVEL READ COMMITTED");
    try {
      await client.query("SELECT pg_advisory_xact_lock(hashtextextended('finnor_os._migrations', 0))");
      const { result, finalSql } = await apply();
      await client.query(finalSql ? `${finalSql}\nCOMMIT` : "COMMIT");
      return result;
    } catch (error) {
      const rolledBack = await client.query("ROLLBACK").then(() => true, () => false);
      const code = (error as { code?: string }).code;
      if (rolledBack && code === "40P01" && Date.now() < retryUntil) {
        // Deadlock on the migration transaction: retry while the busy window lasts.
        await delay(100);
        continue;
      }
      if (!retryBusy || code !== "55P03" || Date.now() >= retryUntil) throw error;
      // Retry only a failed NOWAIT attachment, after releasing all transaction locks.
      await delay(25);
    }
  }
}

function assertMigrationChecksum(name: string, recorded: string | null | undefined, expected: string): void {
  if (recorded != null && recorded !== expected) {
    throw new Error(`Applied migration ${name} has a different source checksum`);
  }
}

/** A filename-only tracker cannot prove that an unfamiliar production migration
 * is compatible with this checkout. Reject divergent lineage before executing
 * any pending application SQL; reconciliation needs an explicitly reviewed
 * schema snapshot or forward-only bridge, never a filename guess. */
export function assertKnownProductionMigrationLineage(
  appliedNames: readonly string[],
  availableNames: readonly string[],
): void {
  const available = new Set([
    ...availableNames,
    ...HISTORICAL_PRODUCTION_MIGRATIONS.map(({ name }) => name),
  ]);
  const unexpected = [...new Set(appliedNames.filter((name) => !available.has(name)))].sort();
  if (unexpected.length) {
    throw new Error(`Production migration lineage diverges from this release: ${unexpected.join(", ")}. Reconcile the live schema with a reviewed forward-only bridge before applying pending migrations.`);
  }
}

export async function migrate(
  databaseUrl = process.env.DATABASE_URL,
  bundled?: MigrationFile[],
  productionMutationCapability?: ProductionMutationAuthorizationResult,
): Promise<string[]> {
  if (!databaseUrl) throw new Error("DATABASE_URL is not set");
  const omitManagedPlatformExtensions = process.env.FINNOR_TEST_MANAGED_EXTENSIONS === "omit";
  const production = isProtectedProductionDatabaseTarget(databaseUrl);
  if (omitManagedPlatformExtensions && production) {
    throw new Error("FINNOR_TEST_MANAGED_EXTENSIONS cannot be used against a protected production database");
  }
  if (production) {
    const capability = productionMutationCapability ?? await authorizeProductionMutation("database-migrate");
    assertProductionMutationCapability(capability, "database-migrate");
  }
  // Resolve the release's complete lineage before opening a transaction. The
  // production preflight below is deliberately read-only, including when this
  // database still uses the legacy public tracker.
  const ordered: MigrationFile[] = bundled
    ? orderMigrationNames(bundled.map(file => file.name)).map(name => bundled.find(file => file.name === name)!)
    : await Promise.all(
        orderMigrationNames((await readdir(MIGRATIONS_DIR))
          .filter((f) => f.endsWith(".sql")))
          .map(async (name) => ({ name, sql: await readFile(join(MIGRATIONS_DIR, name), "utf8") })),
      );
  const files = ordered.map((file) => ({
    ...file, sourceSha256: createHash("sha256").update(file.sql).digest("hex"),
  }));
  const client = new pg.Client(pgConnectionConfig(databaseUrl));
  await client.connect();
  const applied: string[] = [];
  try {
    const tracked = await withMigrationLock(client, async () => {
      if (production) {
        const trackers = await client.query<{ schema_tracker: string | null; public_tracker: string | null }>(
          "SELECT to_regclass('finnor_os._migrations')::text AS schema_tracker, to_regclass('public._migrations')::text AS public_tracker",
        );
        const knownApplied = new Set<string>();
        if (trackers.rows[0]?.schema_tracker) {
          const history = await client.query<{ name: string }>("SELECT name FROM finnor_os._migrations");
          for (const row of history.rows) knownApplied.add(row.name);
        }
        if (trackers.rows[0]?.public_tracker) {
          const history = await client.query<{ name: string }>("SELECT name FROM public._migrations");
          for (const row of history.rows) knownApplied.add(row.name);
        }
        assertKnownProductionMigrationLineage([...knownApplied], files.map((file) => file.name));
      }
      await client.query("CREATE SCHEMA IF NOT EXISTS finnor_os");
      await client.query(
        "CREATE TABLE IF NOT EXISTS finnor_os._migrations (name text PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now())",
      );
      // A historical filename alone cannot establish the SQL that ran.
      await client.query("ALTER TABLE finnor_os._migrations ADD COLUMN IF NOT EXISTS source_sha256 text");
      await client.query(
        `DO $mig$ BEGIN
           IF EXISTS (SELECT 1 FROM information_schema.tables WHERE table_schema='public' AND table_name='_migrations') THEN
             INSERT INTO finnor_os._migrations (name, applied_at)
               SELECT name, applied_at FROM public._migrations ON CONFLICT (name) DO NOTHING;
           END IF;
         END $mig$`,
      );
      const { rows } = await client.query<{ name: string; source_sha256: string | null }>(
        "SELECT name, source_sha256 FROM finnor_os._migrations",
      );
      const history = new Map(rows.map((row) => [row.name, row.source_sha256]));
      for (const file of files) assertMigrationChecksum(file.name, history.get(file.name), file.sourceSha256);
      return { result: history };
    });
    // Serverless bundles can't readdir untraced folders — callers there pass the
    // migrations in-memory (packages/db/migrations-bundle.ts, generated + checked in).
    for (const { name: file, sql, sourceSha256 } of files) {
      if (tracked.has(file)) continue;
      try {
        const onlineAttachment = file === ONLINE_DESK_CAPTURE;
        const didApply = await withMigrationLock(client, async () => {
          const { rows: [prior] } = await client.query<{ source_sha256: string | null }>(
            "SELECT source_sha256 FROM finnor_os._migrations WHERE name = $1", [file],
          );
          if (prior) {
            assertMigrationChecksum(file, prior.source_sha256, sourceSha256);
            return { result: false };
          }
          // Supabase owns these extensions in deployed projects. Vanilla embedded
          // PostgreSQL cannot install them, so an explicit non-production test seam
          // omits only their CREATE EXTENSION statements and still applies every
          // application object from the immutable historical migration.
          let executableSql = omitManagedPlatformExtensions && file === "0132_platform_objects_and_legacy_compatibility.sql"
            ? sql.replace(/^CREATE EXTENSION IF NOT EXISTS (?:pg_cron|pg_graphql|pg_net|pgmq).*;$/gm, "-- provider-managed extension omitted by non-production test seam")
            : sql;
          if (["0159_completion_p1_program_synthesis.sql", "0195_postx_y1_economic_action_theory.sql"].includes(file)) {
            // Preserve immutable query history without reactivating retired readers.
            // Historical SQL stays byte-identical; the validated storage constraint
            // retains its previous catalogue alongside the exact P1/Y1 addition.
            const previous = await client.query<{ definition: string }>(
              "SELECT pg_get_constraintdef(oid) AS definition FROM pg_constraint WHERE conrelid='finnor_os.work_query_executions'::regclass AND conname='work_query_executions_intent_check'",
            );
            const definition = previous.rows[0]?.definition;
            const addition = /ALTER TABLE finnor_os\.work_query_executions ADD CONSTRAINT work_query_executions_intent_check CHECK\s*(\([\s\S]*?\));/.exec(executableSql);
            if (previous.rows.length !== 1 || !definition?.startsWith("CHECK (") || !addition) {
              throw new Error(`${file}: query-history constraint prerequisite differs from the reviewed migration`);
            }
            executableSql = executableSql.replace(addition[0],
              `ALTER TABLE finnor_os.work_query_executions ADD CONSTRAINT work_query_executions_intent_check CHECK ((${definition.slice(6)}) OR ${addition[1]});`);
          }
          if (["0175_x1_work_compiler.sql", "0189_x1_physical_cost_allocation.sql",
            "0191_frontier5_x2_application_semantics.sql"].includes(file)) {
            // Independently shipped peers extend the same charge classification.
            // Retain the prior predicate, including X1's body-schema qualifier,
            // while preserving the original migration file and charge identities.
            const previous = await client.query<{ definition: string }>(
              "SELECT pg_get_constraintdef(oid) AS definition FROM pg_constraint WHERE conrelid='finnor_os.s5_governed_resource_charges'::regclass AND conname='s5_governed_resource_charges_phase_check'",
            );
            const definition = previous.rows[0]?.definition;
            const addition = /ALTER TABLE finnor_os\.s5_governed_resource_charges\s+ADD CONSTRAINT s5_governed_resource_charges_phase_check\s+CHECK\s*(\([\s\S]*?\));/.exec(executableSql);
            if (previous.rows.length !== 1 || !definition?.startsWith("CHECK (") || !addition) {
              throw new Error("S5 charge-history constraint prerequisite differs from the reviewed peer bridge");
            }
            executableSql = executableSql.replace(addition[0],
              `ALTER TABLE finnor_os.s5_governed_resource_charges ADD CONSTRAINT s5_governed_resource_charges_phase_check CHECK ((${definition.slice(6)}) OR ${addition[1]});`);
          }
          const recordChecksum = () => client.query("INSERT INTO finnor_os._migrations (name, source_sha256) VALUES ($1, $2)", [file, sourceSha256]);
          if (onlineAttachment) {
            // Keep the checksum transactional, then send the NOWAIT attachment and
            // COMMIT in one message so no client round trip holds the Work lock.
            await recordChecksum();
            return { result: true, finalSql: executableSql };
          }
          await client.query(executableSql);
          await recordChecksum();
          return { result: true };
        }, onlineAttachment);
        if (didApply) applied.push(file);
      } catch (err) {
        throw new Error(`Migration ${file} failed: ${(err as Error).message}`);
      }
    }
  } finally {
    await client.end();
  }
  return applied;
}

// Allow `tsx packages/db/migrate.ts` as a CLI.
if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  migrate()
    .then((applied) => {
      console.log(applied.length ? `Applied: ${applied.join(", ")}` : "Already up to date");
      process.exit(0);
    })
    .catch((err) => {
      console.error(err);
      process.exit(1);
    });
}

// Database-only compatibility drill: downloads the latest legacy backup.
// This is NOT proof that employees, protected receipts or workers recovered.
// Use --disposable for the complete controlled loss rehearsal and its measured
// employee/worker endpoint. backup_db is retired; do not reactivate it.
//
// Usage: node --import=tsx scripts/restore-drill-from-backup.ts --disposable --samples 20
// Full browser verification is the default. --routes-only is explicitly partial.
// Legacy database-only scope: npx tsx scripts/restore-drill-from-backup.ts --database-only
// Only the legacy mode requires BACKUP_GITHUB_TOKEN, BACKUP_GITHUB_REPO,
// and DATABASE_URL (target Postgres
// server to create the throwaway drill database on — same server as a real target,
// e.g. staging, or a local dev Postgres).

import { gunzipSync } from "node:zlib";
import pg from "pg";
import { migrate } from "../packages/db/migrate";
import { restoreAllTables, type DatabaseDump } from "../packages/db/backup";
import { backupStorageConfig, downloadLatestBackup } from "../packages/tools/src/backup-storage-github";
import { assertNotProductionDatabaseTarget } from "../packages/db/production-target-guard";

const SOURCE_URL = process.env.DATABASE_URL ?? "postgres://finnor:finnor@localhost:5432/finnor";
const DRILL_DB = `finnor_restore_drill_${Date.now()}`;

function targetUrl(dbName: string): string {
  const u = new URL(SOURCE_URL);
  u.pathname = `/${dbName}`;
  return u.toString();
}

async function smokeCheck(url: string): Promise<{ ok: boolean; detail: string }> {
  const client = new pg.Client({ connectionString: url });
  await client.connect();
  try {
    const { rows } = await client.query("SELECT count(*)::int AS n FROM finnor_os.tenants");
    const tenantCount = rows[0].n as number;
    if (tenantCount === 0) return { ok: false, detail: "restored database has zero tenants — dump was likely empty or restore silently no-op'd" };
    // A real query through a join, not just a row count — proves referential structure
    // survived the restore (RLS's own set_config gate, exercised via withTenant
    // elsewhere, isn't reachable from this bare script — a plain cross-table SELECT is
    // the honest smoke check available here).
    await client.query("SELECT a.id FROM finnor_os.domain_actions a LEFT JOIN finnor_os.tenants t ON a.tenant_id = t.id LIMIT 1");
    return { ok: true, detail: `${tenantCount} tenant(s) restored, cross-table query succeeded` };
  } finally {
    await client.end();
  }
}

async function main(): Promise<void> {
  assertNotProductionDatabaseTarget(SOURCE_URL, "backup restore drill database server");
  const cfg = backupStorageConfig();
  if (!cfg) {
    console.error("[restore-drill] BACKUP_GITHUB_TOKEN/BACKUP_GITHUB_REPO not set — nothing to download. Not a drill failure, just unconfigured.");
    process.exit(1);
  }

  console.log(`[restore-drill] downloading latest backup from ${cfg.repo}`);
  const gzipped = await downloadLatestBackup(cfg);
  if (!gzipped) {
    console.error("[restore-drill] no backup releases found. The former backup_db job is retired; supply a repository-controlled backup through its approved storage owner.");
    process.exit(1);
  }
  const dump = JSON.parse(gunzipSync(gzipped).toString("utf-8")) as DatabaseDump;
  console.log(`[restore-drill] downloaded backup generated at ${dump.generatedAt}, ${Object.keys(dump.tables).length} tables`);

  const admin = new pg.Client({ connectionString: SOURCE_URL });
  await admin.connect();
  await admin.query(`CREATE DATABASE ${DRILL_DB}`);
  await admin.end();

  try {
    console.log(`[restore-drill] migrating throwaway database ${DRILL_DB}`);
    await migrate(targetUrl(DRILL_DB));

    console.log(`[restore-drill] restoring ${Object.keys(dump.tables).length} tables into ${DRILL_DB}`);
    const { restoredTables, restoredRows } = await restoreAllTables(targetUrl(DRILL_DB), dump);
    console.log(`[restore-drill] restored ${restoredTables} tables, ${restoredRows} rows`);

    const verdict = await smokeCheck(targetUrl(DRILL_DB));
    console.log(`[restore-drill] DATABASE-ONLY smoke check: ${verdict.ok ? "PASS" : "FAIL"} — ${verdict.detail}; employee operation, protected receipts and worker recovery NOT VERIFIED`);
    if (!verdict.ok) process.exitCode = 1;
  } finally {
    console.log(`[restore-drill] dropping throwaway database ${DRILL_DB}`);
    const cleanup = new pg.Client({ connectionString: SOURCE_URL });
    await cleanup.connect();
    await cleanup.query(`DROP DATABASE IF EXISTS ${DRILL_DB} WITH (FORCE)`).catch((err) => {
      console.error(`[restore-drill] cleanup warning (drop ${DRILL_DB} manually if this failed):`, err);
    });
    await cleanup.end();
  }
}

if (process.argv.includes("--disposable")) {
  import("./recovery/run-disposable.mjs").catch((err) => { console.error("[restore-drill] FAILED:", err); process.exitCode = 1; });
} else if (process.argv.includes("--database-only")) {
  main().catch((err) => { console.error("[restore-drill] FAILED:", err); process.exitCode = 1; });
} else {
  console.error("Choose --disposable for the loss-to-employee recovery rehearsal, or --database-only for the explicitly limited legacy database check. A smoke query is not verified operation.");
  process.exitCode = 1;
}

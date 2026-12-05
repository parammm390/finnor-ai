/** From finnor-os: node --import=tsx scripts/recovery/verify-data-integrity.mts
 * --output <directory>. Includes an owned PostgreSQL source and rejects skips. */
import { verifyIntegrityRegressions } from "./run-integrity-regressions.mjs";

await verifyIntegrityRegressions({
  name: "data",
  qualification: "REAL_DISPOSABLE_POSTGRES_EXACT_SNAPSHOT_FULL_MIGRATED_SCHEMA_SIGNED_SOURCE_CLOSURE_AND_NATIVE_RECEIPT_LIFECYCLE",
  suites: [
    { path: "tests/integration/recovery-snapshot.test.ts", expected: 6 },
    { path: "tests/integration/backup-restore.test.ts", expected: 1 },
    { path: "tests/integration/recovery-manifest.test.ts", expected: 7 },
    { path: "tests/integration/recovery-receipts.test.ts", expected: 2 },
  ],
  sources: ["packages/db/backup.ts", "packages/db/recovery-manifest.ts", "scripts/recovery/protected-receipts.mts"],
});

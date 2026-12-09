import pg from "pg";
import { pgConnectionConfig } from "@finnor/db";
import { isProtectedProductionDatabaseTarget } from "../../packages/db/production-target-guard";
import { assertProductionMutationCapability, authorizeProductionMutation } from "../../../scripts/release/production-mutation-guard.mjs";

async function main(): Promise<void> {
  const [phase, rawBatchSize = "512", rawBatches = "64"] = process.argv.slice(2);
  const batchSize = Number(rawBatchSize);
  const batches = Number(rawBatches);
  if ((phase !== "backfill" && phase !== "certify" && phase !== "status") ||
      !Number.isSafeInteger(batchSize) || batchSize < 1 || batchSize > 4096 ||
      !Number.isSafeInteger(batches) || batches < 1) {
    throw new Error("Usage: backfill-employee-desk-evidence.ts <backfill|certify|status> [batch-size] [max-batches]");
  }
  const url = process.env.MIGRATIONS_DATABASE_URL ?? process.env.DATABASE_URL;
  if (!url) throw new Error("Set MIGRATIONS_DATABASE_URL to the migration owner connection");
  if (phase !== "status" && isProtectedProductionDatabaseTarget(url)) {
    assertProductionMutationCapability(await authorizeProductionMutation("database-migrate"), "database-migrate");
  }
  const client = new pg.Client(pgConnectionConfig(url));
  await client.connect();
  try {
    if (phase === "status") {
      const { rows } = await client.query("SELECT * FROM finnor_os.work_event_evidence_upgrade WHERE singleton");
      console.log(JSON.stringify(rows[0]));
    } else if (phase === "backfill") {
      for (let i = 0; i < batches; i++) {
        const { rows } = await client.query("SELECT * FROM finnor_os.backfill_work_event_evidence($1)", [batchSize]);
        console.log(JSON.stringify(rows[0]));
        if (rows[0].scan_finished) break;
      }
    } else {
      await client.query("BEGIN ISOLATION LEVEL REPEATABLE READ");
      try {
        const { rows } = await client.query("SELECT * FROM finnor_os.certify_work_event_evidence()");
        await client.query("COMMIT");
        console.log(JSON.stringify(rows[0]));
      } catch (error) {
        await client.query("ROLLBACK");
        throw error;
      }
    }
  } finally {
    await client.end();
  }
}

void main().catch(error => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
});

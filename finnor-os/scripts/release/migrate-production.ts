/** Apply checked-in migrations to the production owner connection before code
 * deployment. This script never prints the URL and refuses local database targets. */

import { parse } from "dotenv";
import { createHash } from "node:crypto";
import { readFile, readdir } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { pgConnectionConfig } from "@finnor/db";
import { migrate } from "@finnor/db/migrate";
import { PostgresSaver } from "@langchain/langgraph-checkpoint-postgres";
import pg from "pg";
import { repairWorkspaceV3Rows } from "./workspace-v3-repair";
import { authorizeProductionMutation } from "../../../scripts/release/production-mutation-guard.mjs";
import { assertMigrationLineage } from "../../../scripts/release/release-policy.mjs";
import { assertProductionDatabaseTarget } from "../../packages/db/production-database-admission.mjs";

let phase = "check the protected release inputs";

async function main(): Promise<void> {
  const envPath = process.argv[2];
  const ec2 = envPath === "--ec2";
  if (!envPath) throw new Error("Usage: npm run release:migrate:production -- <production-env-file|--ec2>");
  if (process.env.FINNOR_ENVIRONMENT !== "production") {
    throw new Error("Refusing production migration without FINNOR_ENVIRONMENT=production");
  }

  const evidencePath = process.env.FINNOR_PREFLIGHT_EVIDENCE;
  const commitSha = process.env.FINNOR_COMMIT_SHA;
  if (!evidencePath || !commitSha) {
    throw new Error("Production migration requires FINNOR_PREFLIGHT_EVIDENCE and FINNOR_COMMIT_SHA");
  }
  phase = "authorize the exact release";
  const productionMutationCapability = await authorizeProductionMutation("database-migrate");
  phase = "validate the release preflight evidence";
  const [evidenceRaw, contractRaw] = await Promise.all([
    readFile(evidencePath, "utf8"),
    readFile(fileURLToPath(new URL("../../../infra/deployment/production.contract.json", import.meta.url))),
  ]);
  const evidence = JSON.parse(evidenceRaw) as {
    ok?: boolean;
    target?: string;
    checkedAt?: string;
    commitSha?: string;
    remoteMain?: string;
    contractSha256?: string;
    aws?: {
      accountId?: string;
      region?: string;
      instance?: string;
      clusterName?: string;
      computePlaneStage?: string;
      serviceName?: string;
      taskFamily?: string;
      ecrRepository?: string;
    };
    database?: { host?: string; projectRef?: string; applicationRole?: { role?: string; superuser?: boolean; bypassRls?: boolean } };
  };
  const contract = JSON.parse(contractRaw.toString("utf8")) as {
    release: { requiredMigrationHead: string };
    topology: {
      worker: {
        accountId: string;
        region: string;
        clusterName: string;
        serviceName: string;
        taskFamily: string;
        ecrRepository: string;
      };
      computePlane: { classes: { REALTIME: { serviceName: string; taskFamily: string } } };
      database: { host: string; supabaseUrl: string; schema: string };
    };
  };
  const evidenceAge = Date.now() - Date.parse(evidence.checkedAt ?? "");
  const contractHash = createHash("sha256").update(contractRaw).digest("hex");
  const computeStage = evidence.aws?.computePlaneStage;
  const activeService = computeStage === "legacy"
    ? contract.topology.worker
    : contract.topology.computePlane.classes.REALTIME;
  const targetMatches = ec2
    ? evidence.target === "ec2" && /^i-[0-9a-f]{17}$/.test(process.env.FINNOR_EC2_STAGE_INSTANCE ?? "") &&
      evidence.aws?.instance === process.env.FINNOR_EC2_STAGE_INSTANCE
    : evidence.target === undefined &&
      evidence.aws?.clusterName === contract.topology.worker.clusterName &&
      ["legacy", "preparing", "routing", "finalized"].includes(computeStage ?? "") &&
      evidence.aws?.serviceName === activeService.serviceName &&
      evidence.aws?.taskFamily === activeService.taskFamily &&
      evidence.aws?.ecrRepository === contract.topology.worker.ecrRepository &&
      evidence.database?.host === contract.topology.database.host &&
      evidence.database?.projectRef === new URL(contract.topology.database.supabaseUrl).hostname.split(".")[0] &&
      evidence.database?.applicationRole?.role === "finnor_app" &&
      evidence.database?.applicationRole?.superuser === false &&
      evidence.database?.applicationRole?.bypassRls === false;
  if (
    evidence.ok !== true ||
    productionMutationCapability.commitSha !== commitSha ||
    evidence.commitSha !== commitSha ||
    evidence.remoteMain !== commitSha ||
    evidence.contractSha256 !== contractHash ||
    evidence.aws?.accountId !== contract.topology.worker.accountId ||
    evidence.aws?.region !== contract.topology.worker.region ||
    !targetMatches ||
    !Number.isFinite(evidenceAge) || evidenceAge < 0 || evidenceAge > 60 * 60 * 1000
  ) {
    throw new Error("Production migration refused: preflight evidence is stale or does not match this release/topology");
  }

  phase = "validate the canonical database owner URL";
  const databaseUrl = ec2 ? process.env.MIGRATIONS_DATABASE_URL : parse(await readFile(envPath)).MIGRATIONS_DATABASE_URL;
  if (!databaseUrl) throw new Error("MIGRATIONS_DATABASE_URL is missing from the protected production environment");

  assertProductionDatabaseTarget(databaseUrl, contract.topology.database, "owner");

  if (ec2) {
    phase = "connect to the production database";
    const database = new pg.Client({ ...pgConnectionConfig(databaseUrl), connectionTimeoutMillis: 15_000 });
    try {
      await database.connect();
      phase = "verify the effective database owner";
      await database.query("BEGIN READ ONLY");
      const owner = await database.query("SELECT current_user AS role");
      if (owner.rows[0]?.role !== "postgres") throw new Error("Production migration requires the postgres owner role");
      phase = "verify the current migration history";
      const migrations = await database.query("SELECT name FROM finnor_os._migrations ORDER BY name");
      const repository = (await readdir(new URL("../../packages/db/migrations/", import.meta.url)))
        .filter((name) => name.endsWith(".sql"));
      assertMigrationLineage(migrations.rows.map((row) => row.name), repository, contract.release.requiredMigrationHead);
      await database.query("ROLLBACK");
    } finally {
      await database.end();
    }
  }

  phase = "apply the checked-in migrations";
  const applied = await migrate(databaseUrl, undefined, productionMutationCapability);
  phase = "repair the saved workspace configuration";
  const workspaceV3 = await repairWorkspaceV3Rows(databaseUrl, productionMutationCapability);
  phase = "prepare the database checkpointer";
  const pool = new pg.Pool(pgConnectionConfig(databaseUrl));
  try {
    await new PostgresSaver(pool, undefined, { schema: "finnor_langgraph" }).setup();
  } finally {
    await pool.end();
  }

  console.log(JSON.stringify({ ok: true, applied, workspaceV3, langGraphSchemaReady: true }));
}

void main().catch((error) => {
  const message = error instanceof Error ? error.message : String(error);
  console.error(message);
  if (process.env.GITHUB_ACTIONS === "true") {
    const failure: unknown = error instanceof Error && error.cause !== undefined ? error.cause : error;
    const rawCode = failure && typeof failure === "object" && "code" in failure ? failure.code : undefined;
    const code = typeof rawCode === "string" && /^[A-Z0-9_]{4,32}$/.test(rawCode) ? rawCode : undefined;
    const file = /^Migration ([a-zA-Z0-9_-]+\.sql) failed:/.exec(message)?.[1];
    const details = [file, code].filter(Boolean).join(", ");
    console.error(`::error title=Production database migration::Could not ${phase}${details ? ` (${details})` : ""}.`);
  }
  process.exit(1);
});

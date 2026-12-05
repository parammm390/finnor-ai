import { randomUUID } from "node:crypto";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { migrate } from "../../packages/db/migrate";
import { COMPUTE_CUTOVER_EPOCH } from "../../packages/db/compute-contract";
import { assertDisposableDatabaseTarget } from "../../packages/db/production-target-guard";
import {
  CANONICAL_COMPUTE_TELEMETRY_SQL, computeTelemetryQueryParameters,
  withMaintainedComputeTelemetry,
} from "../../packages/db/compute-telemetry";

const databaseUrl = process.env.DATABASE_URL;
const enabled = process.env.FINNOR_SCOPE3_CERTIFICATION === "1";
if (enabled) {
  assertDisposableDatabaseTarget(databaseUrl, "compute telemetry runtime role certification");
  if (!databaseUrl || process.env.FINNOR_SCOPE3_DISPOSABLE_DB !== "1"
      || !/^\/finnor_scope3_cert_[a-f0-9_]+$/.test(new URL(databaseUrl).pathname)) {
    throw new Error("Compute telemetry runtime roles require the dedicated disposable Scope-3 database harness");
  }
}

/** The owner fixture cannot reproduce migration 0032's default function ACLs or
 * the real application/worker RLS boundary. Run this against the complete schema. */
describe.skipIf(!enabled)("compute telemetry under full-schema runtime roles", () => {
  let admin: pg.Client;
  let workerPool: pg.Pool;
  const jobKey = `telemetry-role:${randomUUID()}`;
  const request = { workloadClass: "REALTIME" as const, releaseSha: "a".repeat(40),
    migrationHead: "0207_compute_telemetry_aggregate.sql" };

  beforeAll(async () => {
    await migrate(databaseUrl);
    admin = new pg.Client({ connectionString: databaseUrl, connectionTimeoutMillis: 2_000 });
    await admin.connect();
    await admin.query("SET search_path=finnor_os,public");
    await admin.query(`UPDATE compute_plane_cutover SET state='authoritative',
      accepted_job_epoch=$1,minimum_claim_epoch=$1,enforce_known_job_types=true,
      legacy_tenant_writes_allowed=false,activated_release_sha=$2,
      activated_at=clock_timestamp(),updated_at=clock_timestamp() WHERE singleton=true`,
    [COMPUTE_CUTOVER_EPOCH, request.releaseSha]);
    workerPool = new pg.Pool({ connectionString: databaseUrl, max: 1,
      connectionTimeoutMillis: 2_000, options: "-c search_path=finnor_os,public" });
  });

  afterAll(async () => {
    await workerPool?.end();
    if (admin) {
      await admin.query("ROLLBACK");
      await admin.query("DELETE FROM jobs WHERE idempotency_key=$1", [jobKey]);
      await admin.end();
    }
  });

  async function asApplication(sql: string, values: unknown[] = []): Promise<pg.QueryResult> {
    await admin.query("BEGIN");
    try {
      await admin.query("SET LOCAL ROLE finnor_app");
      const result = await admin.query(sql, values);
      await admin.query("COMMIT");
      return result;
    } catch (error) {
      await admin.query("ROLLBACK");
      throw error;
    }
  }

  it("revokes inherited default function authority and direct projection writes", async () => {
    const privileges = await admin.query(`SELECT
      has_function_privilege('finnor_app','finnor_os.compute_telemetry_shard(uuid)','EXECUTE') app_shard,
      has_function_privilege('finnor_app','finnor_os.advance_compute_telemetry(text,timestamptz,integer)','EXECUTE') app_advance,
      has_function_privilege('finnor_app','finnor_os.reconcile_compute_telemetry(text,timestamptz)','EXECUTE') app_reconcile,
      has_function_privilege('finnor_worker','finnor_os.advance_compute_telemetry(text,timestamptz,integer)','EXECUTE') worker_advance,
      has_function_privilege('finnor_worker','finnor_os.reconcile_compute_telemetry(text,timestamptz)','EXECUTE') worker_reconcile,
      has_table_privilege('finnor_app','finnor_os.compute_telemetry_job_rollups','SELECT,INSERT,UPDATE,DELETE') app_projection,
      has_table_privilege('finnor_worker','finnor_os.compute_telemetry_job_rollups','SELECT') worker_read,
      has_table_privilege('finnor_worker','finnor_os.compute_telemetry_job_rollups','INSERT,UPDATE,DELETE') worker_write`);
    expect(privileges.rows).toEqual([{ app_shard: true, app_advance: false, app_reconcile: false,
      worker_advance: true, worker_reconcile: true, app_projection: false, worker_read: true, worker_write: false }]);
    await expect(asApplication("SELECT advance_compute_telemetry('REALTIME',clock_timestamp(),4096)"))
      .rejects.toMatchObject({ code: "42501" });
    await expect(asApplication("SELECT reconcile_compute_telemetry('REALTIME',clock_timestamp())"))
      .rejects.toMatchObject({ code: "42501" });
    await expect(asApplication("UPDATE compute_telemetry_job_rollups SET eligible_queued=0 WHERE false"))
      .rejects.toMatchObject({ code: "42501" });
  });

  it("captures an application enqueue and serves exact worker inputs through the real RLS boundary", async () => {
    // The global release-probe INSERT policy intentionally permits this source
    // write, while the app has no direct authority over the maintained tables.
    await asApplication(`INSERT INTO jobs(type,payload,idempotency_key,run_at)
      VALUES('release_probe','{}'::jsonb,$1,clock_timestamp()-interval '1 second')`, [jobKey]);
    const worker = {
      connect: async () => {
        const client = await workerPool.connect();
        await client.query("SET ROLE finnor_worker");
        return client;
      },
    };
    const snapshot = await withMaintainedComputeTelemetry(worker, request, async (client, current) => {
      expect((await client.query("SELECT current_user AS role")).rows[0]?.role).toBe("finnor_worker");
      const canonical = (await client.query(CANONICAL_COMPUTE_TELEMETRY_SQL,
        computeTelemetryQueryParameters(request, current.observedAt))).rows[0];
      expect(current.eligibleQueued).toBe(Number(canonical.queued));
      expect(current.runningJobs).toBe(Number(canonical.running));
      expect(current.oldestEligibleAgeSeconds).toBe(Number(canonical.oldest_age));
      expect(current.freshRunningTasks).toBe(Number(canonical.task_count));
      expect(current.activeSseConnections).toBe(Number(canonical.active_connections));
      return current;
    });
    expect(snapshot.eligibleQueued).toBeGreaterThanOrEqual(1);
    expect(snapshot.scalePressure).toBeGreaterThanOrEqual(2);
  });
});

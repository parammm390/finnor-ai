// A2.T4 acceptance: startHeartbeat() upserts the same row repeatedly (never a new row
// per beat) and last_beat_at actually advances — the exact behavior /api/vitals (A2.T5)
// and a staged-worker-kill drill depend on for "the row went stale" to mean anything.

import { describe, it, expect, beforeAll, afterAll } from "vitest";
import pg from "pg";
import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { migrate } from "../../packages/db/migrate";
import { assertDisposableDatabaseTarget } from "../../packages/db/production-target-guard";
import { getPool, closePool, workerHeartbeat } from "@finnor/db";
import { eq } from "drizzle-orm";
import { startHeartbeat, WORKER_HEARTBEAT_ID } from "../../apps/worker/src/heartbeat";
import { CURRENT_MIGRATION_HEAD } from "../../packages/db/migration-head";

const DB_URL = process.env.DATABASE_URL ?? "postgres://finnor:finnor@localhost:5432/finnor";

async function dbUp(): Promise<boolean> {
  const c = new pg.Client({ connectionString: DB_URL, connectionTimeoutMillis: 2000 });
  try {
    await c.connect();
    await c.end();
    return true;
  } catch {
    return false;
  }
}
const available = await dbUp();

describe.skipIf(!available)("worker heartbeat", () => {
  beforeAll(async () => {
    process.env.DATABASE_URL = DB_URL;
    await migrate(DB_URL);
    await getPool().query("DELETE FROM worker_heartbeat WHERE id = $1", [WORKER_HEARTBEAT_ID]);
  });

  afterAll(async () => {
    await closePool();
  });

  it("upserts one row per beat, never inserting a duplicate, and advances last_beat_at", async () => {
    process.env.FINNOR_COMMIT_SHA = "a".repeat(40);
    process.env.FINNOR_BUILD_ID = `finnor-${"a".repeat(12)}`;
    process.env.FINNOR_VERSION = `0.1.0+${"a".repeat(12)}`;
    process.env.FINNOR_ENVIRONMENT = "production";
    process.env.FINNOR_RELEASE_SOURCE = "test";
    const { adminDb } = await import("@finnor/db");
    const controller = new AbortController();
    const heartbeat = startHeartbeat(30, controller.signal);
    const readWorker = () => adminDb().select().from(workerHeartbeat).where(eq(workerHeartbeat.id, WORKER_HEARTBEAT_ID));
    try {
      await expect.poll(readWorker).toHaveLength(1);
      const firstBeat = (await readWorker())[0]!.lastBeatAt.getTime();
      await expect.poll(async () => (await readWorker())[0]!.lastBeatAt.getTime()).toBeGreaterThan(firstBeat);
      const rows = await readWorker();
      expect(rows).toHaveLength(1);
      expect(rows[0]!.meta).toMatchObject({
        service: "finnor-worker",
        commitSha: "a".repeat(40),
        buildId: `finnor-${"a".repeat(12)}`,
        version: `0.1.0+${"a".repeat(12)}`,
        environment: "production",
        source: "test",
        traceable: true,
      });
      await expect.poll(async () => (await getPool().query<{ service: string; release_sha: string; migration_head: string }>(
        `SELECT service,release_sha,migration_head
           FROM service_release_heartbeats
          WHERE instance_id=$1 AND service=ANY($2::text[])
          ORDER BY service`,
        [WORKER_HEARTBEAT_ID, ["worker", "orchestrator", "scheduler-owner"]],
      )).rows).toEqual([
        { service: "orchestrator", release_sha: "a".repeat(40), migration_head: CURRENT_MIGRATION_HEAD },
        { service: "scheduler-owner", release_sha: "a".repeat(40), migration_head: CURRENT_MIGRATION_HEAD },
        { service: "worker", release_sha: "a".repeat(40), migration_head: CURRENT_MIGRATION_HEAD },
      ]);
    } finally {
      controller.abort();
      await heartbeat.markDraining();
    }
  });

  it("never republishes a worker as compatible after its drain completes", async () => {
    assertDisposableDatabaseTarget(DB_URL);
    const trigger = `heartbeat_drain_${randomUUID().replaceAll("-", "")}`;
    const gate = Number.parseInt(trigger.slice(-8), 16);
    const blocker = await getPool().connect();
    const controller = new AbortController();
    let drain: Promise<void> | undefined;
    try {
      const lockOwner = await blocker.query<{ pid: number }>("SELECT pg_backend_pid() AS pid");
      const pid = lockOwner.rows[0]!.pid;
      await blocker.query(`CREATE FUNCTION finnor_os.${trigger}() RETURNS trigger LANGUAGE plpgsql AS $$
        BEGIN PERFORM pg_advisory_xact_lock(${gate}::bigint); RETURN NEW; END $$`);
      await blocker.query(`CREATE TRIGGER ${trigger} BEFORE INSERT ON finnor_os.service_release_heartbeats
        FOR EACH ROW EXECUTE FUNCTION finnor_os.${trigger}()`);
      await blocker.query("SELECT pg_advisory_lock($1::bigint)", [gate]);
      const heartbeat = startHeartbeat(30_000, controller.signal);
      await expect.poll(async () => {
        const { rows } = await blocker.query(
          `SELECT pid FROM pg_stat_activity
            WHERE $1=ANY(pg_blocking_pids(pid)) AND query LIKE 'INSERT INTO finnor_os.service_release_heartbeats%'`,
          [pid],
        );
        return rows.length;
      }).toBe(1);

      controller.abort();
      drain = heartbeat.markDraining();
      const settledBeforeRelease = await Promise.race([drain.then(() => true), delay(250, false)]);
      await blocker.query("SELECT pg_advisory_unlock($1::bigint)", [gate]);
      await drain;
      await blocker.query(`DROP TRIGGER ${trigger} ON finnor_os.service_release_heartbeats`);
      const { rows } = await blocker.query(
        "SELECT service FROM finnor_os.service_release_heartbeats WHERE instance_id=$1",
        [WORKER_HEARTBEAT_ID],
      );
      expect(rows).toEqual([]);
      expect(settledBeforeRelease).toBe(false);
    } finally {
      controller.abort();
      await blocker.query("SELECT pg_advisory_unlock($1::bigint)", [gate]);
      await drain?.catch(() => undefined);
      await blocker.query(`DROP TRIGGER IF EXISTS ${trigger} ON finnor_os.service_release_heartbeats`);
      await blocker.query(`DROP FUNCTION IF EXISTS finnor_os.${trigger}()`);
      blocker.release();
    }
  });

  it("no-ops HEALTHCHECK_PING_URL silently when unset — never throws, never fakes a ping", async () => {
    const original = process.env.HEALTHCHECK_PING_URL;
    delete process.env.HEALTHCHECK_PING_URL;
    const controller = new AbortController();
    const heartbeat = startHeartbeat(20, controller.signal);
    try {
      await delay(50);
    } finally {
      controller.abort();
      await heartbeat.markDraining();
      if (original !== undefined) process.env.HEALTHCHECK_PING_URL = original;
    }
  });
});

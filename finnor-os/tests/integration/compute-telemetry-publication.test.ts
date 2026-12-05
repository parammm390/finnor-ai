import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { setTimeout as delay } from "node:timers/promises";
import pg from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { assertDisposableDatabaseTarget } from "../../packages/db/production-target-guard";

const database = vi.hoisted(() => ({ pool: null as unknown as pg.Pool }));
vi.mock("../../packages/db/index", () => ({ getPool: () => database.pool }));

import {
  acquireComputeControlLease,
  writeComputeTelemetryPublication,
  type ComputeControlLease,
  type ComputeTelemetryPublication,
} from "../../packages/db/compute-control";

const databaseUrl = process.env.DATABASE_URL;
const schema = `telemetry_publication_${randomUUID().replaceAll("-", "")}`;
let admin: pg.Client;

/** A private schema containing the two unchanged production table definitions
 * isolates concurrency tests without the unrelated product migration fixture. */
describe.skipIf(!databaseUrl)("compute telemetry publication on real PostgreSQL", () => {
  beforeAll(async () => {
    assertDisposableDatabaseTarget(databaseUrl, "compute telemetry publication fixture");
    admin = new pg.Client({ connectionString: databaseUrl, connectionTimeoutMillis: 2_000 });
    await admin.connect();
    await admin.query(`CREATE SCHEMA ${schema}`);
    const migration = readFileSync(new URL("../../packages/db/migrations/0138_scope3_compute_plane.sql", import.meta.url), "utf8");
    for (const table of ["compute_control_leases", "compute_telemetry_publications"]) {
      const statement = migration.match(new RegExp(`CREATE TABLE finnor_os\\.${table} \\([\\s\\S]*?\\n\\);`))?.[0];
      if (!statement) throw new Error(`Production fixture definition missing: ${table}`);
      await admin.query(statement.replace(`finnor_os.${table}`, `${schema}.${table}`));
    }
    database.pool = new pg.Pool({
      connectionString: databaseUrl, max: 6, connectionTimeoutMillis: 2_000,
      options: `-c search_path=${schema},pg_catalog -c statement_timeout=5000`,
      application_name: schema,
    });
  });

  beforeEach(async () => {
    await database.pool.query("TRUNCATE compute_telemetry_publications,compute_control_leases");
  });

  afterAll(async () => {
    await database.pool?.end();
    if (admin) {
      await admin.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
      await admin.end();
    }
  });

  async function grant(owner = "worker-a"): Promise<ComputeControlLease> {
    const lease = await acquireComputeControlLease("telemetry:REALTIME", owner, 15);
    expect(lease).not.toBeNull();
    return lease!;
  }

  async function healthy(seconds = 5): Promise<ComputeTelemetryPublication> {
    const cut = await database.pool.query<{ valid_until: string; observed_at: string }>(
      "SELECT (clock_timestamp()+$1*interval '1 second')::text AS valid_until,clock_timestamp()::text AS observed_at", [seconds],
    );
    return {
      workloadClass: "REALTIME", releaseSha: "a".repeat(40), status: "healthy",
      snapshot: { observedAt: cut.rows[0]!.observed_at, activeSseConnections: 1, scalePressure: 1 },
      validUntil: cut.rows[0]!.valid_until,
    };
  }

  const degraded: ComputeTelemetryPublication = {
    workloadClass: "REALTIME", releaseSha: "a".repeat(40), status: "degraded",
    snapshot: {}, error: "Database continuity unavailable",
  };

  async function expire(lease: ComputeControlLease): Promise<void> {
    await database.pool.query(`UPDATE compute_control_leases
      SET acquired_at=clock_timestamp()-interval '2 seconds',expires_at=clock_timestamp()-interval '1 second'
      WHERE lease_name=$1`, [lease.leaseName]);
  }

  async function waitForBlocked(pid: number): Promise<void> {
    const deadline = performance.now() + 2_000;
    while (performance.now() < deadline) {
      const activity = await admin.query<{ blocked: boolean }>("SELECT cardinality(pg_blocking_pids($1))>0 AS blocked", [pid]);
      if (activity.rows[0]?.blocked) return;
      await delay(10);
    }
    throw new Error("Expected real PostgreSQL row lock wait was not observed");
  }

  async function waitUntil(instant: string): Promise<void> {
    const deadline = performance.now() + 2_000;
    while (performance.now() < deadline) {
      const result = await admin.query<{ expired: boolean }>("SELECT clock_timestamp()>=$1::timestamptz AS expired", [instant]);
      if (result.rows[0]?.expired) return;
      await delay(10);
    }
    throw new Error("Database deadline did not expire within fixture bound");
  }

  it("persists a current owner's exact snapshot and replaces it with explicit degraded evidence", async () => {
    const lease = await grant();
    const publication = await healthy();
    expect(await writeComputeTelemetryPublication(database.pool, lease, publication)).toBe(true);
    expect((await database.pool.query("SELECT publisher_id,status,snapshot,error FROM compute_telemetry_publications")).rows)
      .toEqual([{ publisher_id: "REALTIME:worker-a", status: "healthy", snapshot: publication.snapshot, error: null }]);
    expect(await writeComputeTelemetryPublication(database.pool, lease, degraded)).toBe(true);
    expect((await database.pool.query("SELECT status,snapshot,error FROM compute_telemetry_publications")).rows)
      .toEqual([{ status: "degraded", snapshot: {}, error: degraded.error }]);
  });

  it("rejects healthy publication without a current source proof, while allowing degraded evidence", async () => {
    const lease = await grant();
    const missing = await healthy();
    delete missing.validUntil;
    expect(await writeComputeTelemetryPublication(database.pool, lease, missing)).toBe(false);
    expect(await writeComputeTelemetryPublication(database.pool, lease, await healthy(-1))).toBe(false);
    expect((await database.pool.query("SELECT count(*)::int AS count FROM compute_telemetry_publications")).rows[0]?.count).toBe(0);
    expect(await writeComputeTelemetryPublication(database.pool, lease, degraded)).toBe(true);
  });

  it("rejects both healthy and degraded writes by an expired owner after publisher takeover", async () => {
    const original = await grant();
    expect(await acquireComputeControlLease(original.leaseName, "worker-b", 15)).toBeNull();
    await expire(original);
    const successor = await grant("worker-b");
    expect(successor.fence).toBeGreaterThan(original.fence);
    expect(await writeComputeTelemetryPublication(database.pool, original, await healthy())).toBe(false);
    expect(await writeComputeTelemetryPublication(database.pool, original, degraded)).toBe(false);
    expect(await writeComputeTelemetryPublication(database.pool, successor, await healthy())).toBe(true);
    expect((await database.pool.query("SELECT publisher_id,status FROM compute_telemetry_publications")).rows)
      .toEqual([{ publisher_id: "REALTIME:worker-b", status: "healthy" }]);
  });

  it("checks lease expiry after a genuine row lock wait even when the locked row is unchanged", async () => {
    const lease = await grant();
    const expiry = await database.pool.query<{ expires_at: string }>(`UPDATE compute_control_leases
      SET expires_at=clock_timestamp()+interval '500 milliseconds' WHERE lease_name=$1 RETURNING expires_at::text`, [lease.leaseName]);
    const holder = await database.pool.connect();
    const publisher = await database.pool.connect();
    let pending: Promise<boolean> | undefined;
    try {
      await holder.query("BEGIN");
      await holder.query("SELECT lease_name FROM compute_control_leases WHERE lease_name=$1 FOR UPDATE", [lease.leaseName]);
      const pid = (await publisher.query<{ pid: number }>("SELECT pg_backend_pid() AS pid")).rows[0]!.pid;
      pending = writeComputeTelemetryPublication(publisher, lease, await healthy());
      await waitForBlocked(pid);
      await waitUntil(expiry.rows[0]!.expires_at);
      await holder.query("COMMIT");
      expect(await pending).toBe(false);
      expect((await database.pool.query("SELECT count(*)::int AS count FROM compute_telemetry_publications")).rows[0]?.count).toBe(0);
    } finally {
      await holder.query("ROLLBACK").catch(() => undefined);
      await pending?.catch(() => undefined);
      publisher.release();
      holder.release();
    }
  });

  it("does not overwrite a current publication with a proof that expired while waiting on its row", async () => {
    const lease = await grant();
    const first = await healthy();
    expect(await writeComputeTelemetryPublication(database.pool, lease, first)).toBe(true);
    const holder = await database.pool.connect();
    const publisher = await database.pool.connect();
    let pending: Promise<boolean> | undefined;
    try {
      await holder.query("BEGIN");
      await holder.query("SELECT publisher_id FROM compute_telemetry_publications FOR UPDATE");
      const pid = (await publisher.query<{ pid: number }>("SELECT pg_backend_pid() AS pid")).rows[0]!.pid;
      const next = await healthy(0.5);
      next.snapshot = { scalePressure: 0 };
      pending = writeComputeTelemetryPublication(publisher, lease, next);
      await waitForBlocked(pid);
      await waitUntil(next.validUntil!);
      await holder.query("COMMIT");
      expect(await pending).toBe(false);
      expect((await database.pool.query("SELECT snapshot FROM compute_telemetry_publications")).rows[0]?.snapshot).toEqual(first.snapshot);
    } finally {
      await holder.query("ROLLBACK").catch(() => undefined);
      await pending?.catch(() => undefined);
      publisher.release();
      holder.release();
    }
  });

  it("keeps publisher takeover behind the transaction that owns a publication", async () => {
    const lease = await grant();
    const expiry = await database.pool.query<{ expires_at: string }>(`UPDATE compute_control_leases
      SET expires_at=clock_timestamp()+interval '500 milliseconds' WHERE lease_name=$1 RETURNING expires_at::text`, [lease.leaseName]);
    const publisher = await database.pool.connect();
    let pending: Promise<ComputeControlLease | null> | undefined;
    try {
      await publisher.query("BEGIN");
      expect(await writeComputeTelemetryPublication(publisher, lease, await healthy())).toBe(true);
      await waitUntil(expiry.rows[0]!.expires_at);
      pending = acquireComputeControlLease(lease.leaseName, "worker-b", 15);
      const deadline = performance.now() + 2_000;
      let blocked = false;
      while (performance.now() < deadline) {
        const activity = await admin.query<{ blocked: boolean }>(`SELECT EXISTS(SELECT 1 FROM pg_stat_activity
          WHERE application_name=$1 AND query LIKE '%INSERT INTO compute_control_leases%'
            AND wait_event_type='Lock') AS blocked`, [schema]);
        if (activity.rows[0]?.blocked) { blocked = true; break; }
        await delay(10);
      }
      expect(blocked).toBe(true);
      expect((await database.pool.query("SELECT count(*)::int AS count FROM compute_telemetry_publications")).rows[0]?.count).toBe(0);
      await publisher.query("COMMIT");
      const successor = await pending;
      expect(successor?.fence).toBeGreaterThan(lease.fence);
      expect((await database.pool.query("SELECT publisher_id,status FROM compute_telemetry_publications")).rows)
        .toEqual([{ publisher_id: "REALTIME:worker-a", status: "healthy" }]);
    } finally {
      await publisher.query("ROLLBACK").catch(() => undefined);
      await pending?.catch(() => undefined);
      publisher.release();
    }
  });
});

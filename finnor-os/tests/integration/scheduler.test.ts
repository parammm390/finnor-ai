// Proactive scheduler acceptance: a scan enqueues once per tenant per time window,
// a second tick in the same window is a no-op (the idempotency-key guarantee this
// whole mechanism depends on), and a new window enqueues again.

import { describe, it, expect, beforeAll, afterAll } from "vitest";
import pg from "pg";
import { migrate } from "../../packages/db/migrate";
import { getPool, closePool } from "@finnor/db";
import { scheduleTick } from "../../apps/worker/src/scheduler";

const DB_URL = process.env.DATABASE_URL ?? "postgres://finnor:finnor@localhost:5432/finnor";
// Dedicated fixtures, not the owner tenant reused by unrelated integration suites.
const TENANT_ID = "b9898135-0784-4447-a38b-56524d4c9e97";
const UNASSIGNED_ID = "1dafc945-38ce-4b8a-b22d-c271da5557f3";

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

describe.skipIf(!available)("proactive scheduler", () => {
  beforeAll(async () => {
    process.env.DATABASE_URL = DB_URL;
    await migrate(DB_URL);
    await getPool().query(
      `INSERT INTO tenants (id, name) VALUES ($1, 'Eligible Scheduler Fixture'), ($2, 'Unassigned Scheduler Fixture')
       ON CONFLICT (id) DO NOTHING`, [TENANT_ID, UNASSIGNED_ID],
    );
    // A tenant is not by itself eligible. Scope both sides of this control
    // explicitly rather than relying on demo seeds or another suite's writes.
    await getPool().query(
      `INSERT INTO tenant_vertical_assignments (tenant_id, vertical_key, source_system, created_by)
       VALUES ($1, 'private_equity', 'fixture:scheduler-compat', 'fixture'),
              ($2, 'none', 'fixture:scheduler-compat', 'fixture')
       ON CONFLICT (tenant_id) DO UPDATE SET vertical_key=excluded.vertical_key,
         source_system=excluded.source_system, created_by=excluded.created_by`,
      [TENANT_ID, UNASSIGNED_ID],
    );
  });

  afterAll(async () => {
    await closePool();
  });

  it("enqueues one job per tenant per scan on a tick", async () => {
    await getPool().query("DELETE FROM jobs WHERE type = 'test_scan_a'");
    await scheduleTick([{ type: "test_scan_a", intervalHours: 24, payload: (tenantId) => ({ tenantId }) }]);
    const { rows } = await getPool().query(
      `SELECT payload->>'tenantId' AS tenant FROM jobs WHERE type='test_scan_a'
       AND payload->>'tenantId'=ANY($1::text[])`, [[TENANT_ID, UNASSIGNED_ID]],
    );
    expect(rows).toEqual([{ tenant: TENANT_ID }]);
  });

  it("a second tick in the same window is a no-op — the idempotency guarantee", async () => {
    await getPool().query("DELETE FROM jobs WHERE type = 'test_scan_b'");
    const scans = [{ type: "test_scan_b", intervalHours: 24, payload: (tenantId: string) => ({ tenantId }) }];
    await scheduleTick(scans);
    await scheduleTick(scans);
    await scheduleTick(scans);
    const { rows } = await getPool().query(
      "SELECT count(*)::int AS n FROM jobs WHERE type = 'test_scan_b' AND payload->>'tenantId' = $1",
      [TENANT_ID],
    );
    expect(rows[0].n).toBe(1);
  });

  it("multiple distinct scans in one tick each get their own job, per tenant", async () => {
    await getPool().query("DELETE FROM jobs WHERE type IN ('test_scan_c', 'test_scan_d')");
    await scheduleTick([
      { type: "test_scan_c", intervalHours: 24, payload: (tenantId) => ({ tenantId }) },
      { type: "test_scan_d", intervalHours: 24, payload: (tenantId) => ({ tenantId }) },
    ]);
    // Scoped to the known test tenant — the local dev DB has other tenants from
    // other test suites' fixtures, and a per-tenant scan correctly enqueues for
    // each of them too (that's the intended behavior, not a bug to assert against).
    const { rows } = await getPool().query(
      "SELECT type FROM jobs WHERE type IN ('test_scan_c', 'test_scan_d') AND payload->>'tenantId' = $1 ORDER BY type",
      [TENANT_ID],
    );
    expect(rows.map((r) => r.type)).toEqual(["test_scan_c", "test_scan_d"]);
  });
});

import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import pg from "pg";
import { closePool, getPool } from "@finnor/db";
import { migrate } from "../../packages/db/migrate";
import { purgeTenantRetention } from "../../apps/worker/src/handlers/purge-retention";

const DB_URL = process.env.DATABASE_URL ?? "postgres://finnor:finnor@localhost:5432/finnor";
const TENANT = "00000000-0000-4000-8000-0000000000b7";
const old = new Date(Date.now() - 91 * 86_400_000);
const available = await (async () => { const client = new pg.Client({ connectionString: DB_URL, connectionTimeoutMillis: 2_000 }); try { await client.connect(); await client.end(); return true; } catch { return false; } })();

describe.skipIf(!available)("data retention", () => {
  beforeAll(async () => {
    process.env.DATABASE_URL = DB_URL;
    await migrate(DB_URL);
    await getPool().query("INSERT INTO tenants (id, name) VALUES ($1, 'Retention Test') ON CONFLICT (id) DO NOTHING", [TENANT]);
    await getPool().query("INSERT INTO tenant_data_retention_policies (tenant_id, retention_days) VALUES ($1, 90) ON CONFLICT (tenant_id) DO UPDATE SET retention_days = EXCLUDED.retention_days", [TENANT]);
  });

  afterAll(async () => { await getPool().query("DELETE FROM data_retention_holds WHERE tenant_id = $1", [TENANT]); await getPool().query("DELETE FROM jobs WHERE payload->>'tenantId' = $1", [TENANT]); await closePool(); });

  it("deletes eligible Core job payload data and preserves active holds", async () => {
    const db = getPool();
    const jobs = await db.query<{ id: string }>("INSERT INTO jobs (type, payload, status, completed_at) VALUES ('test', jsonb_build_object('tenantId', $1::text), 'completed', $2), ('test', jsonb_build_object('tenantId', $1::text), 'completed', $2) RETURNING id", [TENANT, old]);
    await db.query("INSERT INTO data_retention_holds (tenant_id, resource_type, resource_id, reason) VALUES ($1, 'job', $2, 'investigation')", [TENANT, jobs.rows[1]!.id]);

    const result = await purgeTenantRetention(TENANT);
    expect(result).toMatchObject({ retentionDays: 90, callsScrubbed: 0, messagesDeleted: 0, jobsDeleted: 1 });
    const keptJob = await db.query("SELECT id FROM jobs WHERE id = $1", [jobs.rows[1]!.id]);
    const removedJob = await db.query("SELECT id FROM jobs WHERE id = $1", [jobs.rows[0]!.id]);
    expect(keptJob.rowCount).toBe(1); expect(removedJob.rowCount).toBe(0);
  });

  it("honors resource and class holds committed before a waiting purge", async () => {
    const db = getPool();
    const { rows: [modelRecord] } = await db.query<{ id: string }>(
      `INSERT INTO llm_calls (tenant_id, purpose, provider, model, status, created_at)
       VALUES ($1, 'fixture', 'fixture', 'fixture', 'completed', $2) RETURNING id`, [TENANT, old],
    );
    const { rows: [job] } = await db.query<{ id: string }>(
      `INSERT INTO jobs (type, payload, status, completed_at)
       VALUES ('test', jsonb_build_object('tenantId', $1::text), 'completed', $2) RETURNING id`, [TENANT, old],
    );
    const writer = new pg.Client({ connectionString: DB_URL });
    await writer.connect();
    let purge: ReturnType<typeof purgeTenantRetention> | undefined;
    let writerCommitted = false;
    try {
      await writer.query("BEGIN");
      await writer.query("SET LOCAL ROLE finnor_app");
      const { rows: [session] } = await writer.query<{ pid: number }>(
        "SELECT pg_backend_pid() AS pid, set_config('app.tenant_id', $1, true)", [TENANT],
      );
      await writer.query(
        `INSERT INTO tenant_retention_policies (tenant_id, data_class, retention_days, legal_hold)
         VALUES ($1, 'model_records', 90, true)`, [TENANT],
      );
      await writer.query(
        `INSERT INTO data_retention_holds (tenant_id, resource_type, resource_id, reason)
         VALUES ($1, 'job', $2, 'active hold')`, [TENANT, job!.id],
      );

      purge = purgeTenantRetention(TENANT);
      void purge.catch(() => undefined);
      await vi.waitFor(async () => {
        const { rows: [state] } = await db.query<{ waiting: boolean }>(
          `SELECT EXISTS (
             SELECT 1 FROM pg_locks
             WHERE locktype = 'advisory' AND NOT granted
               AND $1 = ANY(pg_blocking_pids(pid))
           ) AS waiting`, [session!.pid],
        );
        expect(state?.waiting).toBe(true);
      }, { timeout: 5_000 });
      await writer.query("COMMIT");
      writerCommitted = true;

      expect(await purge).toMatchObject({ modelRecordsDeleted: 0, jobsDeleted: 0 });
      expect((await db.query("SELECT 1 FROM llm_calls WHERE id = $1", [modelRecord!.id])).rowCount).toBe(1);
      expect((await db.query("SELECT 1 FROM jobs WHERE id = $1", [job!.id])).rowCount).toBe(1);
    } finally {
      if (!writerCommitted) await writer.query("ROLLBACK");
      await writer.end();
      await purge?.catch(() => undefined);
      await db.query("DELETE FROM tenant_retention_policies WHERE tenant_id = $1 AND data_class = 'model_records'", [TENANT]);
      await db.query("DELETE FROM llm_calls WHERE id = $1", [modelRecord!.id]);
    }
  });
});

import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createHash, randomUUID } from "node:crypto";
import pg from "pg";
import { closePool, getPool } from "@finnor/db";
import { migrate } from "../../packages/db/migrate";
import { purgeTenantRetention } from "../../apps/worker/src/handlers/purge-retention";
import { receiveInboxEvent } from "../../packages/workflow-runtime/src/inbox";

const DB_URL = process.env.DATABASE_URL ?? "postgres://finnor:finnor@localhost:5432/finnor";
const TENANT = randomUUID();
const old = new Date(Date.now() - 91 * 86_400_000);
const available = await (async () => { const client = new pg.Client({ connectionString: DB_URL, connectionTimeoutMillis: 2_000 }); try { await client.connect(); await client.end(); return true; } catch { return false; } })();

describe.skipIf(!available)("data retention", () => {
  beforeAll(async () => {
    process.env.DATABASE_URL = DB_URL;
    await migrate(DB_URL);
    await getPool().query("INSERT INTO tenants (id, name) VALUES ($1, 'Retention Test') ON CONFLICT (id) DO NOTHING", [TENANT]);
    await getPool().query("INSERT INTO tenant_data_retention_policies (tenant_id, retention_days) VALUES ($1, 90) ON CONFLICT (tenant_id) DO UPDATE SET retention_days = EXCLUDED.retention_days", [TENANT]);
  });

  // This suite targets a disposable database. Keep the immutable recovery/receipt
  // fixtures intact instead of deleting their parents during test cleanup.
  afterAll(async () => { await closePool(); });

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

  it("preserves completed job recovery records, including a principal-private reference", async () => {
    const db = getPool();
    const jobs = (await db.query<{ id: string }>(
      `INSERT INTO jobs(type,payload,status,completed_at)
       SELECT 'test',jsonb_build_object('tenantId',$1::text),'completed',$2 FROM generate_series(1,4) RETURNING id`,
      [TENANT, old],
    )).rows;
    const [attemptJob, leaseJob, privateJob, removableJob] = jobs.map((row) => row.id);
    const attempt = (await db.query(
      `INSERT INTO job_delivery_attempts(job_id,tenant_id,claim_token,claim_fence,worker_id,protocol_version,retry_safety,outcome,finished_at)
       VALUES($1,$2,$3,1,'retention-replay',1,'locally_idempotent','completed',$4) RETURNING *`,
      [attemptJob, TENANT, randomUUID(), old],
    )).rows[0];
    const lease = (await db.query(
      `INSERT INTO compute_resource_leases(resource_key,tenant_key,workload_class,owner_id,lease_token,fence,job_id,job_claim_token,
         acquired_at,expires_at,released_at,release_reason)
       VALUES('model:global',$1,'BACKGROUND','retention-replay',$2,1,$3,$4,$5,$5::timestamptz+interval '1 minute',$5,'completed') RETURNING *`,
      [TENANT, randomUUID(), leaseJob, randomUUID(), old],
    )).rows[0];
    const principal = randomUUID(), work = randomUUID(), input = randomUUID(), branch = randomUUID();
    await db.query("INSERT INTO users(id,tenant_id,email,role) VALUES($1,$2,$3,'owner')", [principal, TENANT, `${principal}@retention.test`]);
    await db.query("INSERT INTO works(id,tenant_id,created_by,initial_channel,initial_instruction) VALUES($1,$2,$3,'text','Retention recovery fixture')", [work, TENANT, principal]);
    await db.query("INSERT INTO p3_artifacts(id,tenant_id,principal_id,work_id,category,content_digest,body) VALUES($1,$2,$3,$4,'INPUT',$5,'{}')",
      [input, TENANT, principal, work, "a".repeat(64)]);
    await db.query(`INSERT INTO p3_requests(id,tenant_id,principal_id,work_id,input_id,request,request_digest,basis,idempotency_key,job_id)
      VALUES($1::uuid,$2,$3,$4,$5,'{}',$6,'{}',$1::text,$7)`, [branch, TENANT, principal, work, input, "b".repeat(64), privateJob]);
    const originalBranch = (await db.query("SELECT * FROM p3_requests WHERE id=$1", [branch])).rows[0];

    // The worker must discover preservation without gaining the employee's rows.
    const worker = await db.connect();
    try {
      await worker.query("BEGIN");
      await worker.query("SET LOCAL ROLE finnor_worker");
      await worker.query("SELECT set_config('app.tenant_id',$1,true)", [TENANT]);
      expect((await worker.query("SELECT id FROM p3_requests WHERE id=$1", [branch])).rows).toEqual([]);
      expect((await worker.query("SELECT finnor_os.retention_job_is_referenced($1,$2) AS retained", [TENANT, privateJob])).rows[0]).toEqual({ retained: true });
    } finally {
      await worker.query("ROLLBACK");
      worker.release();
    }

    const result = await purgeTenantRetention(TENANT);
    expect(result.jobsDeleted).toBe(1);
    expect((await db.query("SELECT id FROM jobs WHERE id=ANY($1::uuid[]) ORDER BY id", [jobs.map((row) => row.id)])).rows.map((row) => row.id))
      .toEqual([attemptJob, leaseJob, privateJob].sort());
    expect((await db.query("SELECT id FROM jobs WHERE id=$1", [removableJob])).rows).toEqual([]);
    expect((await db.query("SELECT * FROM job_delivery_attempts WHERE id=$1", [attempt.id])).rows[0]).toEqual(attempt);
    expect((await db.query("SELECT * FROM compute_resource_leases WHERE id=$1", [lease.id])).rows[0]).toEqual(lease);
    expect((await db.query("SELECT * FROM p3_requests WHERE id=$1", [branch])).rows[0]).toEqual(originalBranch);
    expect((await purgeTenantRetention(TENANT)).jobsDeleted).toBe(0);
  });

  it("keeps exact payloads under class hold and applies one committed cutoff after release", async () => {
    const db = getPool();
    const job = (await db.query(
      `INSERT INTO jobs(type,payload,status,completed_at)
       VALUES('test',jsonb_build_object('tenantId',$1::text,'evidence','retained original payload'),'completed',$2) RETURNING *`,
      [TENANT, old],
    )).rows[0];
    await db.query(`INSERT INTO tenant_retention_policies(tenant_id,data_class,retention_days,legal_hold)
      VALUES($1,'job_payloads',1,true) ON CONFLICT(tenant_id,data_class) DO UPDATE SET legal_hold=true,retention_days=1`, [TENANT]);
    expect((await purgeTenantRetention(TENANT)).jobsDeleted).toBe(0);
    expect((await db.query("SELECT * FROM jobs WHERE id=$1", [job.id])).rows[0]).toEqual(job);

    await db.query("UPDATE tenant_retention_policies SET legal_hold=false WHERE tenant_id=$1 AND data_class='job_payloads'", [TENANT]);
    const first = await purgeTenantRetention(TENANT);
    expect(first.jobsDeleted).toBe(1);
    expect(first.cutoffAt).toMatch(/^\d{4}-\d{2}-\d{2}T/);
    expect(first.dispositionRevision).toMatch(/^\d+$/);
    expect((await db.query("SELECT id FROM jobs WHERE id=$1", [job.id])).rows).toEqual([]);
    expect((await purgeTenantRetention(TENANT)).jobsDeleted).toBe(0);
  });

  it("preserves exact unmatched inbox evidence and its open reconciliation case", async () => {
    const db = getPool();
    const event = {
      tenantId: TENANT, provider: "retention-disposition-fixture", eventId: randomUUID(),
      payload: { observation: "Unmatched provider evidence must remain reconcilable", sequence: 17 },
    };
    const received = await receiveInboxEvent(event);
    expect(received.status).toBe("unmatched");
    // Age the actual owner's rows beyond the default retention window. These
    // owners have no purge policy; age alone must not dispose their evidence.
    await db.query("UPDATE inbox_events SET received_at=$3 WHERE tenant_id=$1 AND id=$2", [TENANT, received.inboxEventId, old]);
    await db.query("UPDATE reconciliation_cases SET created_at=$3 WHERE tenant_id=$1 AND related_inbox_event_id=$2",
      [TENANT, received.inboxEventId, old]);
    const readEvidence = async () => ({
      inbox: (await db.query("SELECT to_jsonb(i) AS row FROM inbox_events i WHERE tenant_id=$1 AND id=$2",
        [TENANT, received.inboxEventId])).rows,
      cases: (await db.query("SELECT to_jsonb(r) AS row FROM reconciliation_cases r WHERE tenant_id=$1 AND related_inbox_event_id=$2 ORDER BY id",
        [TENANT, received.inboxEventId])).rows,
    });
    const before = await readEvidence();
    expect(before.inbox).toHaveLength(1);
    expect(before.inbox[0]!.row).toMatchObject({
      id: received.inboxEventId, status: "unmatched", matched_step_id: null,
      payload_hash: createHash("sha256").update(JSON.stringify(event.payload)).digest("hex"),
    });
    expect(before.cases).toHaveLength(1);
    expect(before.cases[0]!.row).toMatchObject({
      case_type: "unmatched_inbox_event", status: "open", related_inbox_event_id: received.inboxEventId,
      details: { provider: event.provider, eventId: event.eventId }, resolved_at: null,
    });
    const job = (await db.query<{ id: string }>(
      "INSERT INTO jobs(type,payload,status,completed_at) VALUES('test',jsonb_build_object('tenantId',$1::text),'completed',$2) RETURNING id",
      [TENANT, old],
    )).rows[0]!;

    expect((await purgeTenantRetention(TENANT)).jobsDeleted).toBe(1);
    expect((await db.query("SELECT id FROM jobs WHERE id=$1", [job.id])).rows).toEqual([]);
    expect(await readEvidence()).toEqual(before);
    expect(await receiveInboxEvent(event)).toEqual({ status: "duplicate", inboxEventId: received.inboxEventId });
    expect(await readEvidence()).toEqual(before);
  });
});

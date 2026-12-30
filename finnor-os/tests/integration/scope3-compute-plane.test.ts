import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { randomUUID } from "node:crypto";
import { spawn, type ChildProcess } from "node:child_process";
import { resolve } from "node:path";
import pg from "pg";
import { eq, inArray, sql } from "drizzle-orm";
import {
  COMPUTE_CUTOVER_EPOCH,
  ComputeCapacityUnavailableError,
  PRODUCTION_JOB_CONTRACTS,
  WORKLOAD_CLASSES,
  acquireComputeControlLease,
  acquireComputeResourceLeases,
  closePool,
  domainActions,
  getPool,
  releaseComputeControlLease,
  releaseComputeResourceLeases,
  renewComputeControlLease,
  renewComputeResourceLeases,
  transactionClient,
  withGovernedProviderInvocation,
  withGovernedModelInvocation,
  withTenantTransaction,
} from "@finnor/db";
import { readComputePressureSignals } from "../../apps/api/lib/backpressure";
import { CLASS_CLAIM_SQL, JobQueue } from "../../apps/worker/src/queue";
import { collectComputeTelemetry } from "../../apps/worker/src/telemetry";
import { scanApprovalExpiry } from "../../apps/worker/src/handlers/scan-approval-expiry";
import { startHeartbeat, WORKER_HEARTBEAT_ID } from "../../apps/worker/src/heartbeat";
import { migrate } from "../../packages/db/migrate";
import { DatabaseExecutionDeadlineError, executionDeadlineMilliseconds, outsideRequestRead, requestReadSignal,
  withDatabaseExecutionDeadline } from "../../packages/db/execution-deadline";
import { assertDisposableDatabaseTarget } from "../../packages/db/production-target-guard";
import { seed, SEED_TENANT_ID } from "../../packages/db/seed";
import { releaseBudget, reserveBudget } from "../../packages/tools/src/provider-budget";
import { resolveProvider } from "@finnor/tools";

const DB_URL = process.env.DATABASE_URL ?? "postgres://finnor:finnor@127.0.0.1:5432/finnor";
const OTHER_TENANT_ID = "00000000-0000-4000-8000-0000000000c3";
const RELEASE_SHA = "a".repeat(40);

if (process.env.FINNOR_SCOPE3_CERTIFICATION === "1") {
  assertDisposableDatabaseTarget(DB_URL, "Scope-3 compute certification");
  if (process.env.FINNOR_SCOPE3_DISPOSABLE_DB !== "1"
      || !/^\/finnor_scope3_cert_[a-f0-9_]+$/.test(new URL(DB_URL).pathname)) {
    throw new Error("Scope-3 compute certification requires its dedicated disposable database harness");
  }
}

async function dbUp(): Promise<boolean> {
  const client = new pg.Client({ connectionString: DB_URL, connectionTimeoutMillis: 2_000 });
  try {
    await client.connect();
    await client.end();
    return true;
  } catch {
    return false;
  }
}

const available = await dbUp();

function queueFor(workloadClass: (typeof WORKLOAD_CLASSES)[number], handler: () => Promise<void> = async () => undefined): JobQueue {
  const queue = new JobQueue(`scope3:${workloadClass}:${randomUUID()}`, 3, workloadClass);
  const type = {
    REALTIME: "release_probe",
    INTERACTIVE: "process_instruction",
    BACKGROUND: "learning_digest",
    HEAVY: "purge_retention",
  }[workloadClass] as "release_probe" | "process_instruction" | "learning_digest" | "purge_retention";
  queue.register(type, handler, PRODUCTION_JOB_CONTRACTS[type]);
  return queue;
}

async function enqueue(type: "release_probe" | "process_instruction" | "learning_digest" | "purge_retention", tenantId?: string): Promise<void> {
  const workloadClass = PRODUCTION_JOB_CONTRACTS[type].defaultClass;
  const queue = queueFor(workloadClass);
  await queue.enqueue(type, tenantId ? { tenantId } : {}, `scope3:${randomUUID()}`);
}

async function withRestrictedTransactionFixture(
  run: (actions: { mine: string; other: string; forged: string }) => Promise<void>,
): Promise<void> {
  const actions = { mine: randomUUID(), other: randomUUID(), forged: randomUUID() };
  const previousUrl = process.env.DATABASE_URL;
  const appUrl = new URL(DB_URL);
  appUrl.username = "finnor_app";
  appUrl.password = "finnor_app";
  await getPool().query("ALTER ROLE finnor_app LOGIN PASSWORD 'finnor_app'");
  await getPool().query(
    `INSERT INTO finnor_os.domain_actions(id,tenant_id,action_type,status,payload)
       VALUES($1,$2,'record_finding','pending','{}'::jsonb),
             ($3,$4,'record_finding','pending','{}'::jsonb)`,
    [actions.mine, SEED_TENANT_ID, actions.other, OTHER_TENANT_ID],
  );
  await closePool();
  process.env.DATABASE_URL = appUrl.toString();
  try {
    const role = await getPool().query<{ role: string; rolsuper: boolean; rolbypassrls: boolean }>(
      "SELECT current_user AS role,rolsuper,rolbypassrls FROM pg_roles WHERE rolname=current_user",
    );
    expect(role.rows).toEqual([{ role: "finnor_app", rolsuper: false, rolbypassrls: false }]);
    await run(actions);
  } finally {
    try { await closePool(); }
    finally {
      if (previousUrl === undefined) delete process.env.DATABASE_URL;
      else process.env.DATABASE_URL = previousUrl;
      await getPool().query("DELETE FROM finnor_os.domain_actions WHERE id=ANY($1::uuid[])", [Object.values(actions)]);
    }
  }
}

async function expectReleasedTenantContext(expectedBackend?: number): Promise<void> {
  const client = await getPool().connect();
  try {
    const result = await client.query<{ backend: number; tenant: string | null; actor: string | null; timeout: string }>(
      `SELECT pg_backend_pid() AS backend,
              nullif(current_setting('app.tenant_id',true),'') AS tenant,
              nullif(current_setting('app.user_id',true),'') AS actor,
              current_setting('statement_timeout') AS timeout`,
    );
    if (expectedBackend !== undefined) expect(result.rows[0]!.backend).toBe(expectedBackend);
    expect(result.rows[0]).toMatchObject({ tenant: null, actor: null, timeout: "0" });
  } finally { client.release(); }
}

// This suite changes the compute cutover fence and resource policies. It must
// run only against the disposable database created by the dedicated harness,
// never concurrently with the repository's shared integration database.
describe.skipIf(!available || process.env.FINNOR_SCOPE3_CERTIFICATION !== "1")("Scope-3 real PostgreSQL compute plane", () => {
  // A fresh database applies the full migration history before the first test.
  beforeAll(async () => {
    process.env.DATABASE_URL = DB_URL;
    await migrate(DB_URL);
    await seed(DB_URL);
    await getPool().query(
      `INSERT INTO tenants(id,name) VALUES($1,'Scope 3 fair-claim peer') ON CONFLICT(id) DO NOTHING`,
      [OTHER_TENANT_ID],
    );
    await getPool().query(
      `INSERT INTO tenant_vertical_assignments(tenant_id,vertical_key,version,effective_from,source_system,created_by)
       VALUES($1,'private_equity',1,now(),'certification:scope3','system:certification')
       ON CONFLICT(tenant_id) DO NOTHING`,
      [OTHER_TENANT_ID],
    );
    await getPool().query(
      `UPDATE compute_plane_cutover SET state='authoritative',accepted_job_epoch=$1,
        minimum_claim_epoch=$1,enforce_known_job_types=true,legacy_tenant_writes_allowed=false,
        activated_release_sha=$2,activated_at=clock_timestamp(),updated_at=clock_timestamp()
       WHERE singleton=true`,
      [COMPUTE_CUTOVER_EPOCH, RELEASE_SHA],
    );
  }, 60_000);

  beforeEach(async () => {
    await getPool().query(
      `DELETE FROM job_delivery_attempts WHERE job_id IN (SELECT id FROM jobs WHERE idempotency_key LIKE 'scope3:%')`,
    );
    await getPool().query(`DELETE FROM jobs WHERE idempotency_key LIKE 'scope3:%'`);
    await getPool().query(`DELETE FROM compute_resource_leases WHERE owner_id LIKE 'scope3:%'`);
  });

  afterAll(async () => {
    await closePool();
  });

  it.each([undefined, "1", "3"])("separates browser and artifact slots within the tenant ceiling %s", async limit => {
    const previous = process.env.FINNOR_TENANT_INFLIGHT_LIMIT;
    if (limit) process.env.FINNOR_TENANT_INFLIGHT_LIMIT = limit;
    else delete process.env.FINNOR_TENANT_INFLIGHT_LIMIT;
    let unblock!: () => void, entered!: () => void;
    const held = new Promise<void>(resolve => { unblock = resolve; });
    const ready = new Promise<void>(resolve => { entered = resolve; });
    const seen: string[] = [];
    const worker = () => {
      const q = new JobQueue("scope3:HEAVY:" + randomUUID(), 3, "HEAVY");
      q.register("run_computer_task", async () => { seen.push("browser"); if (seen.length === 1) { entered(); await held; } }, PRODUCTION_JOB_CONTRACTS.run_computer_task);
      q.register("materialize_artifact_version", async () => { seen.push("file"); }, PRODUCTION_JOB_CONTRACTS.materialize_artifact_version);
      return q;
    };
    let active: Promise<boolean> | undefined;
    try {
      const first = worker(), second = worker();
      const enqueue = (type:string, priority:number) => first.enqueue(type, {tenantId:SEED_TENANT_ID}, "scope3:" + randomUUID(), "batch", priority);
      await enqueue("run_computer_task", 100);
      active = first.tick();
      await Promise.race([ready, active.then(() => { throw Error("Browser ended before barrier"); })]);
      await enqueue("run_computer_task", 90);
      await enqueue("materialize_artifact_version", 10);
      expect(await second.tick()).toBe(limit !== "1");
      expect(seen).toEqual(limit === "1" ? ["browser"] : ["browser", limit === "3" ? "browser" : "file"]);
      if (limit === "3") expect(await second.tick()).toBe(true);
      expect(await second.tick()).toBe(false);
    } finally {
      unblock();
      if (previous === undefined) delete process.env.FINNOR_TENANT_INFLIGHT_LIMIT;
      else process.env.FINNOR_TENANT_INFLIGHT_LIMIT = previous;
      if (active) await active;
    }
  });

  it.each(["direct", "frozen", "reflected"] as const)(
    "preserves restricted tenant and transaction identity through explicit-to-relational ORM use (%s)",
    async (mode) => withRestrictedTransactionFixture(async (actions) => {
      const actor = randomUUID();
      let backend: number | undefined;
      await withTenantTransaction(SEED_TENANT_ID, { userId: actor }, async (db, client) => {
        const explicit = await db.select({
          id: domainActions.id,
          tenantId: domainActions.tenantId,
          backend: sql<number>`pg_backend_pid()`,
          transactionId: sql<string>`txid_current()::text`,
        }).from(domainActions).where(inArray(domainActions.id, [actions.mine, actions.other]));
        expect(explicit).toHaveLength(1);
        expect(explicit[0]).toMatchObject({ id: actions.mine, tenantId: SEED_TENANT_ID });
        backend = explicit[0]!.backend;
        if (mode === "frozen") {
          Object.freeze(db);
          expect(Object.isFrozen(db)).toBe(true);
        } else if (mode === "reflected") {
          expect(Reflect.ownKeys(db)).toContain("query");
          expect(Object.getOwnPropertyDescriptor(db, "query")?.value).toBeDefined();
        }
        const relational = await db.query.domainActions.findMany({
          columns: { id: true, tenantId: true },
          where: inArray(domainActions.id, [actions.mine, actions.other]),
          extras: {
            backend: sql<number>`pg_backend_pid()`.as("backend"),
            transactionId: sql<string>`txid_current()::text`.as("transaction_id"),
          },
        });
        expect(relational).toEqual(explicit);
        expect(transactionClient(db)).toBe(client);
        const context = await client.query<{ tenant: string; actor: string }>(
          "SELECT current_setting('app.tenant_id') AS tenant,current_setting('app.user_id') AS actor",
        );
        expect(context.rows).toEqual([{ tenant: SEED_TENANT_ID, actor }]);
      });
      await expectReleasedTenantContext(backend);
      const other = await withTenantTransaction(OTHER_TENANT_ID, {}, (db) => db.query.domainActions.findMany({
        columns: { id: true, tenantId: true },
        where: inArray(domainActions.id, [actions.mine, actions.other]),
      }));
      expect(other).toEqual([{ id: actions.other, tenantId: OTHER_TENANT_ID }]);
      await expectReleasedTenantContext(backend);
    }),
  );

  it("rolls back callback failures and hostile tenant writes without leaking pooled transaction context", async () => {
    await withRestrictedTransactionFixture(async (actions) => {
      const actor = randomUUID();
      let backend: number | undefined;
      await expect(withTenantTransaction(SEED_TENANT_ID, { userId: actor }, async (db, client) => {
        backend = (await client.query<{ backend: number }>("SELECT pg_backend_pid() AS backend")).rows[0]!.backend;
        await db.update(domainActions).set({ status: "rejected" }).where(eq(domainActions.id, actions.mine));
        const pendingWrite = await db.query.domainActions.findFirst({
          columns: { status: true }, where: eq(domainActions.id, actions.mine),
        });
        expect(pendingWrite?.status).toBe("rejected");
        throw new Error("scope3_callback_must_rollback");
      })).rejects.toThrow("scope3_callback_must_rollback");
      await expectReleasedTenantContext(backend);

      let rejected: unknown;
      try {
        await withTenantTransaction(SEED_TENANT_ID, { userId: actor }, async (db) => {
          const changed = await db.update(domainActions).set({ status: "rejected" })
            .where(eq(domainActions.id, actions.mine)).returning({ id: domainActions.id });
          expect(changed).toEqual([{ id: actions.mine }]);
          await db.insert(domainActions).values({
            id: actions.forged, tenantId: OTHER_TENANT_ID,
            actionType: "record_finding", status: "pending", payload: {},
          });
        });
      } catch (error) { rejected = error; }
      expect(rejected).toBeInstanceOf(Error);
      const databaseError = (rejected as Error & { cause?: unknown }).cause ?? rejected;
      expect(databaseError).toMatchObject({ code: "42501" });
      expect((databaseError as Error).message).toMatch(/row-level security/);
      await expectReleasedTenantContext(backend);

      const own = await withTenantTransaction(SEED_TENANT_ID, {}, (db) => db.query.domainActions.findMany({
        columns: { id: true, status: true }, where: eq(domainActions.id, actions.mine),
      }));
      expect(own).toEqual([{ id: actions.mine, status: "pending" }]);
      const other = await withTenantTransaction(OTHER_TENANT_ID, {}, (db) => db.query.domainActions.findMany({
        columns: { id: true, status: true }, where: inArray(domainActions.id, [actions.other, actions.forged]),
      }));
      expect(other).toEqual([{ id: actions.other, status: "pending" }]);
    });
  });

  it("detaches a durable operation from the cancelled reader while retaining its own deadline", async () => {
    const reader = new AbortController();
    const started = performance.now();
    await withDatabaseExecutionDeadline(started + 20_000, () =>
      withDatabaseExecutionDeadline(started + 1_000, async () => {
        reader.abort();
        await outsideRequestRead(async () => {
          expect(requestReadSignal()).toBeUndefined();
          expect(executionDeadlineMilliseconds()).toBeGreaterThan(1_000);
          expect(executionDeadlineMilliseconds()).toBeLessThanOrEqual(20_000);
        });
        expect(requestReadSignal()?.aborted).toBe(true);
      }, reader.signal));
    await withDatabaseExecutionDeadline(started + 20_000, () =>
      withDatabaseExecutionDeadline(started - 1, () =>
        outsideRequestRead(async () => {
          expect(() => executionDeadlineMilliseconds()).toThrow(DatabaseExecutionDeadlineError);
        })), new AbortController().signal);
  });

  it("keeps the original execution deadline armed after grouped tenant transaction setup", async () => {
    await withRestrictedTransactionFixture(async () => {
      const started = performance.now();
      await expect(withDatabaseExecutionDeadline(started + 500, () =>
        withTenantTransaction(SEED_TENANT_ID, { userId: randomUUID() }, async (_db, client) => {
          await client.query("SELECT pg_sleep(3)");
        }),
      )).rejects.toBeInstanceOf(DatabaseExecutionDeadlineError);
      expect(performance.now() - started).toBeLessThan(2_500);
      // Deadline cancellation may destroy the physical client. Its replacement
      // must still be clean, and must be able to enter a fresh tenant scope.
      await expectReleasedTenantContext();
      const tenant = await withTenantTransaction(OTHER_TENANT_ID, {}, async (_db, client) =>
        (await client.query<{ tenant: string }>("SELECT current_setting('app.tenant_id') AS tenant")).rows[0]!.tenant);
      expect(tenant).toBe(OTHER_TENANT_ID);
    });
  });

  it("persists trusted instance classification and rejects forged class or unknown type", async () => {
    await getPool().query(
      `INSERT INTO jobs(tenant_id,type,payload,idempotency_key,workload_class,lane)
       VALUES($1,'process_instruction',$2::jsonb,$3,'REALTIME','batch')`,
      [SEED_TENANT_ID, JSON.stringify({ tenantId: SEED_TENANT_ID, workloadClass: "REALTIME" }), `scope3:${randomUUID()}`],
    );
    const classified = await getPool().query<{
      workload_class: string; classification_policy_revision: number; classification_reason: string;
      tenant_key: string; tenant_identity_source: string; required_compute_epoch: number;
    }>(`SELECT workload_class,classification_policy_revision,classification_reason,tenant_key,
              tenant_identity_source,required_compute_epoch FROM jobs WHERE idempotency_key LIKE 'scope3:%'`);
    expect(classified.rows[0]).toMatchObject({
      workload_class: "INTERACTIVE",
      classification_policy_revision: 1,
      classification_reason: "policy:process_instruction:fixed:batch",
      tenant_key: SEED_TENANT_ID,
      tenant_identity_source: "durable_column",
      required_compute_epoch: COMPUTE_CUTOVER_EPOCH,
    });
    await expect(getPool().query(
      `UPDATE jobs SET workload_class='REALTIME' WHERE idempotency_key LIKE 'scope3:%'`,
    )).rejects.toThrow(/classification is immutable/);
    await expect(getPool().query(
      `INSERT INTO jobs(type,payload,idempotency_key) VALUES('scope3_unknown','{}'::jsonb,$1)`,
      [`scope3:${randomUUID()}`],
    )).rejects.toThrow(/no active compute classification policy/);
  });

  it("allows legacy draining before cutover, then fences classless and old-epoch claims", async () => {
    await getPool().query(
      `UPDATE compute_plane_cutover SET state='preparing',accepted_job_epoch=1,
         minimum_claim_epoch=1,enforce_known_job_types=false,legacy_tenant_writes_allowed=true,
         activated_release_sha=NULL,activated_at=NULL,updated_at=clock_timestamp()
       WHERE singleton=true`,
    );
    const oldWorker = new JobQueue(`scope3:old-monolith:${randomUUID()}`, 3, null);
    oldWorker.register("process_instruction", async () => undefined, PRODUCTION_JOB_CONTRACTS.process_instruction);
    try {
      await enqueue("process_instruction", SEED_TENANT_ID);
      expect(await queueFor("INTERACTIVE").tick()).toBe(false);
      expect((await readComputePressureSignals(SEED_TENANT_ID, "INTERACTIVE")).eligibleQueued).toBe(0);
      expect(await oldWorker.tick()).toBe(true);
    } finally {
      await getPool().query(
        `UPDATE compute_plane_cutover SET state='authoritative',accepted_job_epoch=$1,
           minimum_claim_epoch=$1,enforce_known_job_types=true,legacy_tenant_writes_allowed=false,
           activated_release_sha=$2,activated_at=clock_timestamp(),updated_at=clock_timestamp()
         WHERE singleton=true`,
        [COMPUTE_CUTOVER_EPOCH, RELEASE_SHA],
      );
    }
    await enqueue("process_instruction", SEED_TENANT_ID);
    await expect(oldWorker.tick()).rejects.toThrow(/compute claimant class/);
    await expect(getPool().query(
      `UPDATE jobs SET status='running' WHERE idempotency_key LIKE 'scope3:%' AND status='queued'`,
    )).rejects.toThrow(/compute claimant epoch/);
    expect(await queueFor("INTERACTIVE").tick()).toBe(true);
  });

  it("claims each of four classes only with its corresponding class service", async () => {
    await enqueue("release_probe");
    await enqueue("process_instruction", SEED_TENANT_ID);
    await enqueue("learning_digest", SEED_TENANT_ID);
    await enqueue("purge_retention", SEED_TENANT_ID);
    const executed: string[] = [];
    const queues = WORKLOAD_CLASSES.map((workloadClass) => queueFor(workloadClass, async () => { executed.push(workloadClass); }));
    for (const queue of queues) expect(await queue.tick()).toBe(true);
    expect(executed.sort()).toEqual([...WORKLOAD_CLASSES].sort());
    for (const queue of queues) expect(await queue.tick()).toBe(false);
    const outcomes = await getPool().query<{ workload_class: string; status: string; worker_id: string }>(
      `SELECT j.workload_class,j.status,d.worker_id FROM jobs j JOIN job_delivery_attempts d ON d.job_id=j.id
        WHERE j.idempotency_key LIKE 'scope3:%' ORDER BY j.workload_class`,
    );
    expect(outcomes.rows).toHaveLength(4);
    expect(outcomes.rows.every((row) => row.status === "completed" && row.worker_id.includes(row.workload_class))).toBe(true);
  });

  it("claims newly enqueued work after its own empty probe without an idle-cache delay", async () => {
    const queue = queueFor("REALTIME");
    expect(await queue.tick()).toBe(false);
    await queue.enqueue("release_probe", {}, `scope3:${randomUUID()}`);
    expect(await queue.tick()).toBe(true);
    const jobs = await getPool().query<{ status: string; attempts: number }>(
      `SELECT status,attempts FROM jobs WHERE idempotency_key LIKE 'scope3:%'`,
    );
    expect(jobs.rows).toEqual([{ status: "completed", attempts: 1 }]);
  });

  it("does not cache a stale empty result after a concurrent local enqueue commits", async () => {
    const queue = queueFor("REALTIME");
    const key = `scope3:${randomUUID()}`;
    const stopping = new AbortController();
    const pool = getPool();
    const patched = new Map<pg.PoolClient, pg.PoolClient["query"]>();
    let observedEmpty!: () => void;
    let releaseEmpty!: () => void;
    const emptyObserved = new Promise<void>((resolve) => { observedEmpty = resolve; });
    const resumeEmpty = new Promise<void>((resolve) => { releaseEmpty = resolve; });
    let pauseNextEmpty = true;
    let pending: Promise<boolean> | undefined;
    let timeout: ReturnType<typeof setTimeout> | undefined;
    const onAcquire = (client: pg.PoolClient) => {
      if (patched.has(client)) return;
      const original = client.query;
      patched.set(client, original);
      const query = original.bind(client) as (...args: unknown[]) => unknown;
      client.query = ((...args: unknown[]) => {
        const result = query(...args);
        const statement = args[0];
        const text = statement && typeof statement === "object" && "text" in statement ? statement.text : statement;
        if (text !== CLASS_CLAIM_SQL || !pauseNextEmpty) return result;
        return Promise.resolve(result).then(async (actual) => {
          if (!pauseNextEmpty || (actual as pg.QueryResult).rows.length !== 0) return actual;
          // PostgreSQL has already produced the empty snapshot. Delay only its
          // delivery to the queue while a second connection commits real work.
          pauseNextEmpty = false;
          observedEmpty();
          await resumeEmpty;
          return actual;
        });
      }) as typeof client.query;
    };
    pool.on("acquire", onAcquire);
    try {
      pending = queue.tick(stopping.signal);
      await Promise.race([
        emptyObserved,
        pending.then(() => { throw new Error("Claim finished before the empty-result barrier"); }),
        new Promise<never>((_resolve, reject) => {
          timeout = setTimeout(() => reject(new Error("Empty-result barrier was not reached")), 5_000);
        }),
      ]);
      clearTimeout(timeout);
      await queue.enqueue("release_probe", {}, key);
      const accepted = await pool.query<{ status: string; attempts: number }>(
        "SELECT status,attempts FROM jobs WHERE idempotency_key=$1", [key],
      );
      expect(accepted.rows).toEqual([{ status: "queued", attempts: 0 }]);
      // The next worker slot is already waiting when the older snapshot arrives.
      const queuedClaim = queue.tick(stopping.signal);
      releaseEmpty();
      expect(await Promise.all([pending, queuedClaim])).toEqual([false, true]);
      const completed = await pool.query<{ status: string; attempts: number; outcome: string }>(
        `SELECT j.status,j.attempts,d.outcome FROM jobs j
          JOIN job_delivery_attempts d ON d.job_id=j.id WHERE j.idempotency_key=$1`, [key],
      );
      expect(completed.rows).toEqual([{ status: "completed", attempts: 1, outcome: "completed" }]);
    } finally {
      clearTimeout(timeout);
      pauseNextEmpty = false;
      stopping.abort();
      releaseEmpty();
      pool.off("acquire", onAcquire);
      await pending?.catch(() => undefined);
      for (const [client, query] of patched) client.query = query;
    }
  }, 15_000);

  it("rechecks tenant eligibility when a running handler frees an inflight slot", async () => {
    let started!: () => void;
    let release!: () => void;
    const entered = new Promise<void>((resolve) => { started = resolve; });
    const finish = new Promise<void>((resolve) => { release = resolve; });
    const queue = queueFor("REALTIME", async () => { started(); await finish; });
    await queue.enqueue("release_probe", {}, `scope3:${randomUUID()}`);
    await queue.enqueue("release_probe", {}, `scope3:${randomUUID()}`);
    const running = queue.tick();
    try {
      await entered;
      // REALTIME permits one global-bucket job at a time. This miss means
      // capacity is occupied; there is still a second due job in PostgreSQL.
      expect(await queue.tick()).toBe(false);
    } finally { release(); }
    expect(await running).toBe(true);
    expect(await queue.tick()).toBe(true);
    const jobs = await getPool().query<{ status: string; attempts: number }>(
      `SELECT status,attempts FROM jobs WHERE idempotency_key LIKE 'scope3:%' ORDER BY id`,
    );
    expect(jobs.rows).toEqual([
      { status: "completed", attempts: 1 }, { status: "completed", attempts: 1 },
    ]);
  });

  it("stops new claims on shutdown and leaves queued Work for a live class worker", async () => {
    await enqueue("process_instruction", SEED_TENANT_ID);
    const stopped = new AbortController();
    stopped.abort();
    expect(await queueFor("INTERACTIVE").tick(stopped.signal)).toBe(false);
    const before = await getPool().query<{ status: string; attempts: number }>(
      `SELECT status,attempts FROM jobs WHERE idempotency_key LIKE 'scope3:%'`,
    );
    expect(before.rows).toEqual([{ status: "queued", attempts: 0 }]);
    expect(await queueFor("INTERACTIVE").tick()).toBe(true);
    const after = await getPool().query<{ status: string; attempts: number }>(
      `SELECT status,attempts FROM jobs WHERE idempotency_key LIKE 'scope3:%'`,
    );
    expect(after.rows).toEqual([{ status: "completed", attempts: 1 }]);
  });

  it("handles actual SIGTERM by finishing in-flight Work without claiming the next job", async () => {
    await enqueue("process_instruction", SEED_TENANT_ID);
    await enqueue("process_instruction", SEED_TENANT_ID);
    const child = spawn(process.execPath, ["--import", "tsx", resolve("tests/integration/fixtures/scope3-sigterm-child.ts")], {
      cwd: process.cwd(),
      env: { ...process.env, DATABASE_URL: DB_URL },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let output = "";
    child.stdout?.on("data", (chunk: Buffer) => { output += chunk.toString(); });
    child.stderr?.on("data", (chunk: Buffer) => { output += chunk.toString(); });
    try {
      await new Promise<void>((resolveStarted, rejectStarted) => {
        const timer = setTimeout(() => rejectStarted(new Error(`Signal child did not claim: ${output}`)), 10_000);
        const onOutput = () => {
          if (!output.includes("IN_FLIGHT\n")) return;
          clearTimeout(timer);
          child.stdout?.off("data", onOutput);
          resolveStarted();
        };
        child.stdout?.on("data", onOutput);
        child.once("error", (error) => { clearTimeout(timer); rejectStarted(error); });
        child.once("exit", (code) => {
          if (!output.includes("IN_FLIGHT\n")) { clearTimeout(timer); rejectStarted(new Error(`Signal child exited ${code}: ${output}`)); }
        });
      });
      const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolveExited) => {
        child.once("close", (code, signal) => resolveExited({ code, signal }));
      });
      expect(child.kill("SIGTERM")).toBe(true);
      const exit = await exited;
      expect(exit).toEqual({ code: 0, signal: null });
      expect(output).toContain("DRAINED\n");
      const states = await getPool().query<{ status: string; attempts: number }>(
        `SELECT status,attempts FROM jobs WHERE idempotency_key LIKE 'scope3:%' ORDER BY status`,
      );
      expect(states.rows).toEqual([{ status: "completed", attempts: 1 }, { status: "queued", attempts: 0 }]);
      expect(await queueFor("INTERACTIVE").tick()).toBe(true);
      const remaining = await getPool().query<{ queued: number }>(
        `SELECT count(*)::int queued FROM jobs WHERE idempotency_key LIKE 'scope3:%' AND status='queued'`,
      );
      expect(remaining.rows[0]?.queued).toBe(0);
    } finally {
      if (child.exitCode === null && child.signalCode === null) {
        child.kill("SIGKILL");
        await new Promise<void>((resolveExit) => child.once("close", () => resolveExit()));
      }
    }
  }, 25_000);

  it("enforces the local slot cap while concurrent handlers execute", async () => {
    for (let i = 0; i < 6; i += 1) await enqueue("learning_digest", SEED_TENANT_ID);
    const stopping = new AbortController();
    let active = 0;
    let peak = 0;
    let completed = 0;
    const queue = queueFor("BACKGROUND", async () => {
      active += 1;
      peak = Math.max(peak, active);
      await new Promise((resolveDelay) => setTimeout(resolveDelay, 50));
      active -= 1;
      completed += 1;
      if (completed === 6) stopping.abort();
    });
    await queue.runLoop(10, stopping.signal, 2);
    expect(completed).toBe(6);
    expect(peak).toBe(2);
    expect(active).toBe(0);
    const outcome = await getPool().query<{ count: number }>(
      `SELECT count(*)::int count FROM jobs WHERE idempotency_key LIKE 'scope3:%' AND status='completed'`,
    );
    expect(outcome.rows[0]?.count).toBe(6);
  }, 15_000);

  it("rolls back a claim when shutdown arrives during the cutover lock wait", async () => {
    await enqueue("process_instruction", SEED_TENANT_ID);
    const holder = new pg.Client({ connectionString: DB_URL });
    await holder.connect();
    await holder.query("BEGIN");
    await holder.query("UPDATE compute_plane_cutover SET updated_at=updated_at WHERE singleton=true");
    const stopping = new AbortController();
    const pending = queueFor("INTERACTIVE").tick(stopping.signal);
    try {
      let waiting = false;
      for (let i = 0; i < 100; i += 1) {
        const activity = await getPool().query<{ count: string }>(
          `SELECT count(*)::text AS count FROM pg_stat_activity
            WHERE pid<>pg_backend_pid() AND wait_event_type='Lock'
              AND query IN ('SELECT state FROM compute_plane_cutover WHERE singleton=true FOR SHARE',
                            'BEGIN; SELECT state FROM compute_plane_cutover WHERE singleton=true FOR SHARE')`,
        );
        if (Number(activity.rows[0]?.count) > 0) { waiting = true; break; }
        await new Promise((resolveDelay) => setTimeout(resolveDelay, 20));
      }
      expect(waiting).toBe(true);
      stopping.abort();
      await holder.query("COMMIT");
      expect(await pending).toBe(false);
      const queued = await getPool().query<{ status: string; attempts: number }>(
        `SELECT status,attempts FROM jobs WHERE idempotency_key LIKE 'scope3:%'`,
      );
      expect(queued.rows).toEqual([{ status: "queued", attempts: 0 }]);
    } finally {
      await holder.query("ROLLBACK").catch(() => undefined);
      await holder.end();
      await pending.catch(() => undefined);
    }
  }, 15_000);

  it("returns a committed but undispatched claim when draining wins the dispatch race", async () => {
    await enqueue("process_instruction", SEED_TENANT_ID);
    const stopping = new AbortController();
    let handlerCalls = 0;
    const queue = queueFor("INTERACTIVE", async () => { handlerCalls += 1; });
    const pool = getPool();
    const patched = new Map<pg.PoolClient, pg.PoolClient["query"]>();
    const deliveryInserted = new Set<pg.PoolClient>();
    const onAcquire = (client: pg.PoolClient) => {
      if (patched.has(client)) return;
      const original = client.query;
      patched.set(client, original);
      const query = original.bind(client) as (...args: unknown[]) => unknown;
      client.query = ((...args: unknown[]) => {
        const sql = typeof args[0] === "string" ? args[0] : (args[0] as { text?: string })?.text;
        if (typeof sql === "string" && sql.includes("INSERT INTO job_delivery_attempts")) {
          deliveryInserted.add(client);
        }
        const result = query(...args);
        return sql === "COMMIT" && deliveryInserted.has(client)
          ? Promise.resolve(result).then((value) => { stopping.abort(); return value; })
          : result;
      }) as typeof client.query;
    };
    pool.on("acquire", onAcquire);
    try {
      expect(await queue.tick(stopping.signal)).toBe(false);
    } finally {
      pool.off("acquire", onAcquire);
      for (const [client, query] of patched) client.query = query;
    }
    expect(handlerCalls).toBe(0);
    const row = await getPool().query<{ status: string; attempts: number; outcome: string }>(
      `SELECT j.status,j.attempts,d.outcome FROM jobs j
         JOIN job_delivery_attempts d ON d.job_id=j.id
        WHERE j.idempotency_key LIKE 'scope3:%'`,
    );
    expect(row.rows).toEqual([{ status: "queued", attempts: 0, outcome: "drained_before_dispatch" }]);
    expect(await queueFor("INTERACTIVE").tick()).toBe(true);
  });

  it("bounds four physical task processes to four DB sessions and releases a crashed holder", async () => {
    const names = Array.from({ length: 4 }, () => `scope3-db-child-${randomUUID()}`);
    const children: ChildProcess[] = [];
    const countSessions = async () => {
      const result = await getPool().query<{ count: number }>(
        `SELECT count(*)::int count FROM pg_stat_activity WHERE application_name = ANY($1::text[])`,
        [names],
      );
      return result.rows[0]?.count ?? 0;
    };
    const waitReady = (child: ChildProcess) => new Promise<void>((resolveReady, rejectReady) => {
      let output = "";
      const timer = setTimeout(() => rejectReady(new Error(`DB child did not become ready: ${output}`)), 10_000);
      child.stdout?.on("data", (chunk: Buffer) => {
        output += chunk.toString();
        if (output.includes("READY\n")) { clearTimeout(timer); resolveReady(); }
      });
      child.stderr?.on("data", (chunk: Buffer) => { output += chunk.toString(); });
      child.once("error", (error) => { clearTimeout(timer); rejectReady(error); });
      child.once("exit", (code) => {
        if (!output.includes("READY\n")) { clearTimeout(timer); rejectReady(new Error(`DB child exited ${code}: ${output}`)); }
      });
    });
    try {
      for (const name of names) {
        const child = spawn(process.execPath, ["--import", "tsx", resolve("tests/integration/fixtures/scope3-db-capacity-child.ts")], {
          cwd: process.cwd(),
          env: { ...process.env, DATABASE_URL: DB_URL, FINNOR_SCOPE3_DB_CHILD_NAME: name },
          stdio: ["ignore", "pipe", "pipe"],
        });
        children.push(child);
      }
      await Promise.all(children.map(waitReady));
      expect(await countSessions()).toBe(4);
      for (let sample = 0; sample < 5; sample += 1) {
        expect(await countSessions()).toBeLessThanOrEqual(4);
        await new Promise((resolveDelay) => setTimeout(resolveDelay, 100));
      }
      children[0]!.kill("SIGKILL");
      let reclaimed = false;
      for (let sample = 0; sample < 100; sample += 1) {
        if (await countSessions() === 3) { reclaimed = true; break; }
        await new Promise((resolveDelay) => setTimeout(resolveDelay, 50));
      }
      expect(reclaimed).toBe(true);
    } finally {
      await Promise.all(children.map((child) => new Promise<void>((resolveExit) => {
        if (child.exitCode !== null || child.signalCode !== null) { resolveExit(); return; }
        child.once("close", () => resolveExit());
        child.kill("SIGKILL");
      })));
    }
  }, 25_000);

  it("fails saturated DB pool waits within a bounded deadline without opening extra sessions", async () => {
    const name = `scope3-db-saturated-${randomUUID()}`;
    const pool = new pg.Pool({ connectionString: DB_URL, max: 1,
      application_name: name, connectionTimeoutMillis: 250 });
    const holder = await pool.connect();
    try {
      const started = Date.now();
      const queued = await Promise.allSettled(Array.from({ length: 20 }, () => pool.query("SELECT 1")));
      expect(queued.every((result) => result.status === "rejected"
        && /timeout exceeded when trying to connect/i.test(String(result.reason)))).toBe(true);
      expect(Date.now() - started).toBeLessThan(2_000);
      expect(pool.totalCount).toBe(1);
      const sessions = await getPool().query<{ count: number }>(
        `SELECT count(*)::int count FROM pg_stat_activity WHERE application_name=$1`, [name],
      );
      expect(sessions.rows[0]?.count).toBe(1);
    } finally {
      holder.release();
      await pool.end();
    }
  }, 5_000);

  it("keeps 100 simultaneously contending class workers inside their claim boundary", async () => {
    const fixtures = WORKLOAD_CLASSES.flatMap((workloadClass) =>
      Array.from({ length: 25 }, () => workloadClass));
    const types = {
      REALTIME: "release_probe",
      INTERACTIVE: "process_instruction",
      BACKGROUND: "learning_digest",
      HEAVY: "purge_retention",
    } as const;
    await Promise.all(fixtures.map((workloadClass) => enqueue(
      types[workloadClass], workloadClass === "REALTIME" ? undefined : SEED_TENANT_ID,
    )));
    const workers = fixtures.map((workloadClass) => queueFor(workloadClass));
    expect(new Set(workers.map((worker) => worker.instanceId)).size).toBe(100);
    const contended = await Promise.all(workers.map((worker) => worker.tick()));
    expect(contended.some(Boolean)).toBe(true);
    // Tenant fairness intentionally serializes a tenant's simultaneous claims.
    // Drain the remaining fixtures with eligible class workers; asserting only
    // the first few successful claims would miss late cross-class leakage.
    for (const workloadClass of WORKLOAD_CLASSES) {
      const drain = queueFor(workloadClass);
      for (let i = 0; i < 25; i += 1) {
        if (!await drain.tick()) break;
      }
    }
    const attempts = await getPool().query<{ id: string; workload_class: string; status: string; worker_id: string }>(
      `SELECT j.id,j.workload_class,j.status,d.worker_id
         FROM job_delivery_attempts d JOIN jobs j ON j.id=d.job_id
        WHERE j.idempotency_key LIKE 'scope3:%'`,
    );
    expect(attempts.rows).toHaveLength(100);
    expect(new Set(attempts.rows.map((row) => row.workload_class))).toEqual(new Set(WORKLOAD_CLASSES));
    expect(new Set(attempts.rows.map((row) => row.id)).size).toBe(attempts.rows.length);
    expect(attempts.rows.every((row) => row.status === "completed" && row.worker_id.includes(`:${row.workload_class}:`))).toBe(true);
  }, 60_000);

  it("uses a durable fair cursor so a tenant flood cannot bury another tenant", async () => {
    const producer = queueFor("BACKGROUND");
    for (let i = 0; i < 40; i += 1) {
      await producer.enqueue("learning_digest", { tenantId: SEED_TENANT_ID }, `scope3:${randomUUID()}`, "batch", 100);
    }
    await producer.enqueue("learning_digest", { tenantId: OTHER_TENANT_ID }, `scope3:${randomUUID()}`, "batch", 0);
    await getPool().query(
      `UPDATE jobs SET run_at=now()-interval '1 hour'
        WHERE type='learning_digest' AND idempotency_key LIKE 'scope3:%'`,
    );
    await getPool().query(
      `UPDATE compute_tenant_claim_state SET last_claimed_at=clock_timestamp()
        WHERE workload_class='BACKGROUND' AND tenant_key=$1`, [SEED_TENANT_ID],
    );
    await getPool().query(
      `UPDATE compute_tenant_claim_state SET last_claimed_at=NULL
        WHERE workload_class='BACKGROUND' AND tenant_key=$1`, [OTHER_TENANT_ID],
    );
    const worker = queueFor("BACKGROUND");
    expect(await worker.tick()).toBe(true);
    const first = await getPool().query<{ tenant_id: string }>(
      `SELECT j.tenant_id FROM job_delivery_attempts d JOIN jobs j ON j.id=d.job_id
        WHERE j.idempotency_key LIKE 'scope3:%' ORDER BY d.started_at,d.id LIMIT 1`,
    );
    expect(first.rows[0]?.tenant_id).toBe(OTHER_TENANT_ID);
    const peer = await getPool().query<{ status: string }>(
      `SELECT status FROM jobs WHERE type='learning_digest' AND tenant_id=$1 AND idempotency_key LIKE 'scope3:%'`,
      [OTHER_TENANT_ID],
    );
    expect(peer.rows).toEqual([{ status: "completed" }]);
  });

  it("preserves deterministic priority order inside one fresh tenant class", async () => {
    const producer = queueFor("BACKGROUND");
    const low = `scope3:${randomUUID()}`;
    const high = `scope3:${randomUUID()}`;
    await producer.enqueue("learning_digest", { tenantId: SEED_TENANT_ID }, low, "batch", 0);
    await producer.enqueue("learning_digest", { tenantId: SEED_TENANT_ID }, high, "batch", 100);
    await getPool().query(
      `UPDATE jobs SET run_at=now()-interval '1 second'
        WHERE idempotency_key=ANY($1::text[])`, [[low, high]],
    );
    expect(await queueFor("BACKGROUND").tick()).toBe(true);
    const first = await getPool().query<{ idempotency_key: string }>(
      `SELECT j.idempotency_key FROM job_delivery_attempts d
         JOIN jobs j ON j.id=d.job_id WHERE j.idempotency_key=ANY($1::text[])`, [[low, high]],
    );
    expect(first.rows).toEqual([{ idempotency_key: high }]);
  });

  it("advances an accepted workflow before equal-priority planning while honoring aged Work", async () => {
    const worker = new JobQueue(`scope3:INTERACTIVE:${randomUUID()}`, 3, "INTERACTIVE");
    const order: unknown[] = [];
    worker.register("run_objective_iteration", async payload => { order.push(payload.qualification); },
      PRODUCTION_JOB_CONTRACTS.run_objective_iteration);
    worker.register("run_workflow_step_v2", async payload => { order.push(payload.qualification); },
      PRODUCTION_JOB_CONTRACTS.run_workflow_step_v2);
    for (const qualification of ["aged", "fresh"]) {
      await worker.enqueue("run_objective_iteration", { tenantId: SEED_TENANT_ID, qualification },
        `scope3:${qualification}`, "interactive", 100);
    }
    await worker.enqueue("run_workflow_step_v2", { tenantId: SEED_TENANT_ID, qualification: "workflow" },
      "scope3:workflow", "interactive", 100, 2);
    await getPool().query(
      `UPDATE jobs SET run_at=now()-interval '1 second' WHERE idempotency_key='scope3:fresh'`);
    await getPool().query(
      `UPDATE jobs SET run_at=now()-($1::int+1)*interval '1 second' WHERE idempotency_key='scope3:aged'`,
      [worker.priorityAgingSeconds]);
    for (let claim = 0; claim < 3; claim++) expect(await worker.tick()).toBe(true);
    expect(order).toEqual(["aged", "workflow", "fresh"]);
  });

  it("claims only the original scoped job even when higher-priority neighbors are eligible", async () => {
    const producer = queueFor("BACKGROUND");
    const requestedKey = `scope3:${randomUUID()}`;
    const neighborKey = `scope3:${randomUUID()}`;
    const otherTenantKey = `scope3:${randomUUID()}`;
    const keys = [requestedKey, neighborKey, otherTenantKey];
    await producer.enqueue("learning_digest", { tenantId: SEED_TENANT_ID }, requestedKey, "batch", 0);
    await producer.enqueue("learning_digest", { tenantId: SEED_TENANT_ID }, neighborKey, "batch", 100);
    await producer.enqueue("learning_digest", { tenantId: OTHER_TENANT_ID }, otherTenantKey, "batch", 100);
    const requested = await getPool().query<{ id: string }>(
      "SELECT id FROM jobs WHERE idempotency_key=$1", [requestedKey],
    );
    expect(requested.rows).toHaveLength(1);
    const jobId = requested.rows[0]!.id;
    const observed: Array<{ jobId: string; tenantId: string | null }> = [];
    const previousEnvironment = process.env.FINNOR_ENVIRONMENT;
    process.env.FINNOR_ENVIRONMENT = "staging";
    try {
      const scoped = new JobQueue(`scope3:scoped:${randomUUID()}`, 3, "BACKGROUND", {
        tenantId: SEED_TENANT_ID, jobId,
      });
      scoped.register("learning_digest", async (_payload, context) => {
        if (!context) throw new Error("Scoped claim did not supply its execution context");
        observed.push({ jobId: context.jobId, tenantId: context.tenantId });
      }, PRODUCTION_JOB_CONTRACTS.learning_digest);
      expect(await scoped.tick()).toBe(true);
      // The two compatible due neighbors must not replace the original job,
      // either during tenant selection or after the scoped obligation finishes.
      expect(await scoped.tick()).toBe(false);
      expect(observed).toEqual([{ jobId, tenantId: SEED_TENANT_ID }]);
      const outcomes = await getPool().query<{ idempotency_key: string; status: string; attempts: number }>(
        "SELECT idempotency_key,status,attempts FROM jobs WHERE idempotency_key=ANY($1::text[])", [keys],
      );
      expect(outcomes.rows).toHaveLength(3);
      expect(outcomes.rows).toEqual(expect.arrayContaining([
        { idempotency_key: requestedKey, status: "completed", attempts: 1 },
        { idempotency_key: neighborKey, status: "queued", attempts: 0 },
        { idempotency_key: otherTenantKey, status: "queued", attempts: 0 },
      ]));
    } finally {
      if (previousEnvironment === undefined) delete process.env.FINNOR_ENVIRONMENT;
      else process.env.FINNOR_ENVIRONMENT = previousEnvironment;
    }
  });

  it("keeps global jobs in an explicit fair bucket independent of tenant backlog", async () => {
    const tenantProducer = queueFor("BACKGROUND");
    for (let i = 0; i < 20; i += 1) {
      await tenantProducer.enqueue("learning_digest", { tenantId: SEED_TENANT_ID }, `scope3:${randomUUID()}`);
    }
    const globalProducer = queueFor("REALTIME");
    await globalProducer.enqueue("release_probe", {}, `scope3:${randomUUID()}`);
    const global = await getPool().query<{ tenant_id: string | null; tenant_key: string; workload_class: string }>(
      `SELECT tenant_id,tenant_key,workload_class FROM jobs
        WHERE type='release_probe' AND idempotency_key LIKE 'scope3:%'`,
    );
    expect(global.rows).toEqual([{ tenant_id: null, tenant_key: "__global__", workload_class: "REALTIME" }]);
    expect(await queueFor("REALTIME").tick()).toBe(true);
    const background = await getPool().query<{ count: string }>(
      `SELECT count(*)::text AS count FROM jobs WHERE type='learning_digest'
         AND status='queued' AND idempotency_key LIKE 'scope3:%'`,
    );
    expect(Number(background.rows[0]?.count)).toBe(20);
  });

  it("excludes future and incompatible jobs from canonical eligible backlog and age", async () => {
    const producer = queueFor("INTERACTIVE");
    await producer.enqueue("process_instruction", { tenantId: SEED_TENANT_ID }, `scope3:${randomUUID()}`);
    await producer.enqueue("process_instruction", { tenantId: SEED_TENANT_ID }, `scope3:${randomUUID()}`);
    await getPool().query(
      `UPDATE jobs SET run_at=now()+interval '1 day' WHERE id=(
         SELECT id FROM jobs WHERE idempotency_key LIKE 'scope3:%' ORDER BY id LIMIT 1)`,
    );
    const pressure = await readComputePressureSignals(SEED_TENANT_ID, "INTERACTIVE");
    expect(pressure.cutoverState).toBe("authoritative");
    expect(pressure.eligibleQueued).toBe(1);
    expect(pressure.tenantEligibleQueued).toBe(1);
    expect(pressure.oldestEligibleAgeSeconds).toBeGreaterThanOrEqual(0);
    expect(pressure.oldestEligibleAgeSeconds).toBeLessThan(60);
    expect(pressure.telemetryStatus).toBe("missing");
    const background = await readComputePressureSignals(SEED_TENANT_ID, "BACKGROUND");
    expect(background.eligibleQueued).toBe(0);
    const published = await collectComputeTelemetry("INTERACTIVE");
    expect(published.eligibleQueued).toBe(pressure.eligibleQueued);
    expect(published.oldestEligibleAgeSeconds).toBeGreaterThanOrEqual(pressure.oldestEligibleAgeSeconds!);
    expect(await collectComputeTelemetry("BACKGROUND")).toMatchObject({ eligibleQueued: 0, oldestEligibleAgeSeconds: 0 });
  });

  // Regression property
  it("counts live model units for pressure across tenants and excludes released and expired leases", async () => {
    const read = (tenant: string) => readComputePressureSignals(tenant, "INTERACTIVE");
    await getPool().query(`
      INSERT INTO compute_resource_leases
        (resource_key,tenant_key,workload_class,units,owner_id,lease_token,fence,acquired_at,expires_at,released_at)
      SELECT p.resource_key,$1,'INTERACTIVE',p.capacity,'scope3:pressure',gen_random_uuid(),1,
             now()-interval '2 minutes',expiry,released
        FROM compute_resource_policies p CROSS JOIN (VALUES
          (now()-interval '1 minute',NULL::timestamptz),
          (now()+interval '1 minute',now())
        ) old(expiry,released) WHERE p.resource_key='model:global'`, [SEED_TENANT_ID]);
    expect(await read(SEED_TENANT_ID)).toMatchObject({ globalGovernorSaturated: false, tenantGovernorSaturated: false });
    await getPool().query(`
      INSERT INTO compute_resource_leases
        (resource_key,tenant_key,workload_class,units,owner_id,lease_token,fence,expires_at)
      SELECT resource_key,$1,'BACKGROUND',capacity,'scope3:pressure',gen_random_uuid(),2,now()+interval '1 minute'
        FROM compute_resource_policies WHERE resource_key='model:global'`, [SEED_TENANT_ID]);
    expect(await read(SEED_TENANT_ID)).toMatchObject({ globalGovernorSaturated: true, tenantGovernorSaturated: true });
    expect(await read(OTHER_TENANT_ID)).toMatchObject({ globalGovernorSaturated: true, tenantGovernorSaturated: false });
  });

  it("defers physical capacity contention without burning the logical attempt", async () => {
    const producer = queueFor("INTERACTIVE");
    await producer.enqueue("process_instruction", { tenantId: SEED_TENANT_ID }, `scope3:${randomUUID()}`);
    const worker = queueFor("INTERACTIVE", async () => {
      throw new ComputeCapacityUnavailableError("model:global", 5_000);
    });
    expect(await worker.tick()).toBe(true);
    const outcome = await getPool().query<{
      status: string; attempts: number; capacity_defer_count: number; retry_in_future: boolean;
      outcome: string; failure_kind: string;
    }>(`SELECT j.status,j.attempts,j.capacity_defer_count,j.run_at>now() AS retry_in_future,
              d.outcome,d.failure_kind FROM jobs j JOIN job_delivery_attempts d ON d.job_id=j.id
        WHERE j.idempotency_key LIKE 'scope3:%'`);
    expect(outcome.rows).toEqual([{
      status: "queued", attempts: 0, capacity_defer_count: 1, retry_in_future: true,
      outcome: "capacity_deferred", failure_kind: "capacity_deferred",
    }]);
    expect(await worker.tick()).toBe(false);
  });

  it("honors a disabled optional resource and never renews any part of a revoked lease set", async () => {
    const key = "model:local:"+randomUUID();
    await getPool().query(`INSERT INTO compute_resource_policies
      (resource_key,capacity,per_tenant_capacity,interactive_reserve,lease_seconds,source)
      VALUES ($1,2,1,0,120,'scope3')`, [key]);
    const input = { resourceKeys: ["model:global",key], requiredResourceKeys: ["model:global"],
      tenantId: SEED_TENANT_ID, workloadClass: "INTERACTIVE" as const, ownerId: "scope3:"+randomUUID() };
    const leases = await acquireComputeResourceLeases(input);
    try {
      await getPool().query("UPDATE compute_resource_policies SET enabled=false WHERE resource_key=$1", [key]);
      expect(await renewComputeResourceLeases(leases)).toBe(false);
      await expect(acquireComputeResourceLeases(input)).rejects.toThrow(/disabled/);
      const renewed = await getPool().query("SELECT id FROM compute_resource_leases WHERE owner_id=$1 AND heartbeat_at<>acquired_at", [input.ownerId]);
      expect(renewed.rowCount).toBe(0);
    } finally {
      await releaseComputeResourceLeases(leases, "scope3");
      await getPool().query("DELETE FROM compute_resource_leases WHERE owner_id=$1", [input.ownerId]);
      await getPool().query("DELETE FROM compute_resource_policies WHERE resource_key=$1", [key]);
    }
  });

  it("globally fences configured provider permits and recovers a crashed holder after expiry", async () => {
    await getPool().query(
      `UPDATE compute_resource_policies SET capacity=1,per_tenant_capacity=1,interactive_reserve=0,lease_seconds=15
        WHERE resource_key='provider:microsoft-graph'`,
    );
    const first = await acquireComputeResourceLeases({
      resourceKeys: ["provider:microsoft-graph"], requiredResourceKeys: ["provider:microsoft-graph"],
      tenantId: SEED_TENANT_ID, workloadClass: "INTERACTIVE", ownerId: `scope3:${randomUUID()}`,
    });
    await expect(acquireComputeResourceLeases({
      resourceKeys: ["provider:microsoft-graph"], requiredResourceKeys: ["provider:microsoft-graph"],
      tenantId: OTHER_TENANT_ID, workloadClass: "INTERACTIVE", ownerId: `scope3:${randomUUID()}`,
    })).rejects.toBeInstanceOf(ComputeCapacityUnavailableError);
    await getPool().query(
      `UPDATE compute_resource_leases SET expires_at=clock_timestamp()+interval '1 second'
        WHERE lease_token=$1`, [first[0]!.token],
    );
    expect(await renewComputeResourceLeases(first)).toBe(true);
    const renewed = await getPool().query<{ seconds_left: number }>(
      `SELECT extract(epoch FROM expires_at-clock_timestamp())::int AS seconds_left
         FROM compute_resource_leases WHERE lease_token=$1`, [first[0]!.token],
    );
    expect(renewed.rows[0]!.seconds_left).toBeGreaterThanOrEqual(10);
    expect(await renewComputeResourceLeases([{ ...first[0]!, fence: first[0]!.fence + 1 }])).toBe(false);
    await getPool().query(
      `UPDATE compute_resource_leases
          SET acquired_at=clock_timestamp()-interval '2 seconds',
              expires_at=clock_timestamp()-interval '1 second'
        WHERE lease_token=$1`,
      [first[0]!.token],
    );
    expect(await renewComputeResourceLeases(first)).toBe(false);
    const successor = await acquireComputeResourceLeases({
      resourceKeys: ["provider:microsoft-graph"], requiredResourceKeys: ["provider:microsoft-graph"],
      tenantId: OTHER_TENANT_ID, workloadClass: "INTERACTIVE", ownerId: `scope3:${randomUUID()}`,
    });
    expect(successor).toHaveLength(1);
    expect(successor[0]!.fence).toBeGreaterThan(first[0]!.fence);
    await releaseComputeResourceLeases(successor, "scope3_test_finished");
  });

  it("atomically admits one complete multi-policy grant after contending policy locks", async () => {
    const keys = ["scope3:batch:a", "scope3:batch:b", "scope3:batch:c"];
    await getPool().query(`
      INSERT INTO compute_resource_policies(resource_key,capacity,per_tenant_capacity,
        interactive_reserve,lease_seconds,source)
      SELECT key,1,1,0,60,'disposable multi-policy contention fixture' FROM unnest($1::text[]) AS key
      ON CONFLICT(resource_key) DO UPDATE SET enabled=true,capacity=1,per_tenant_capacity=1,
        interactive_reserve=0,lease_seconds=60`, [keys]);
    const blocker = await getPool().connect();
    let contenders: Promise<PromiseSettledResult<Awaited<ReturnType<typeof acquireComputeResourceLeases>>>[]> | undefined;
    try {
      await blocker.query("BEGIN");
      await blocker.query("SELECT resource_key FROM compute_resource_policies WHERE resource_key=ANY($1::text[]) ORDER BY resource_key FOR UPDATE", [keys]);
      contenders = Promise.allSettled([SEED_TENANT_ID, OTHER_TENANT_ID].map((tenantId) =>
        acquireComputeResourceLeases({ resourceKeys: [keys[2]!, keys[0]!, keys[1]!, keys[0]!, "scope3:optional-absent"],
          requiredResourceKeys: keys, tenantId, workloadClass: "INTERACTIVE", ownerId: `scope3:${randomUUID()}` })));
      // Observe the actual database lock wait, not mocked invocation order.
      // Both transactions have begun before the first can commit its grant.
      let waiting = 0;
      for (let attempt = 0; attempt < 100 && waiting < 2; attempt += 1) {
        const observed = await getPool().query<{ waiting: number }>(`
          SELECT count(*)::int AS waiting FROM pg_stat_activity
           WHERE datname=current_database() AND wait_event_type='Lock'`);
        waiting = observed.rows[0]!.waiting;
        if (waiting < 2) await new Promise((resolve) => setTimeout(resolve, 10));
      }
      expect(waiting).toBeGreaterThanOrEqual(2);
    } finally {
      await blocker.query("COMMIT");
      blocker.release();
    }
    const results = await contenders!;
    const accepted = results.filter((result) => result.status === "fulfilled");
    const refused = results.filter((result) => result.status === "rejected");
    expect(accepted).toHaveLength(1);
    expect(refused).toHaveLength(1);
    expect(refused[0]!.reason).toBeInstanceOf(ComputeCapacityUnavailableError);
    const leases = accepted[0]!.value;
    expect(leases.map((lease) => lease.resourceKey)).toEqual(keys);
    const durable = await getPool().query<{ resource_key: string; count: number }>(`
      SELECT resource_key,count(*)::int AS count FROM compute_resource_leases
       WHERE resource_key=ANY($1::text[]) AND released_at IS NULL GROUP BY resource_key ORDER BY resource_key`, [keys]);
    expect(durable.rows).toEqual(keys.map((resource_key) => ({ resource_key, count: 1 })));
    await releaseComputeResourceLeases(leases, "scope3_test_finished");
    const successor = await acquireComputeResourceLeases({ resourceKeys: keys, requiredResourceKeys: keys,
      tenantId: SEED_TENANT_ID, workloadClass: "INTERACTIVE", ownerId: `scope3:${randomUUID()}` });
    expect(successor.every((lease, index) => lease.fence > leases[index]!.fence)).toBe(true);
    await releaseComputeResourceLeases(successor, "scope3_test_finished");
  });

  it("isolates a saturated provider from another configured provider", async () => {
    await getPool().query(
      `UPDATE compute_resource_policies SET capacity=1,per_tenant_capacity=1,interactive_reserve=0
        WHERE resource_key='provider:microsoft-graph'`,
    );
    await getPool().query(
      `INSERT INTO compute_resource_policies(
         resource_key,capacity,per_tenant_capacity,interactive_reserve,lease_seconds,source
       ) VALUES('provider:scope3-independent',1,1,0,60,'disposable certification fixture')
       ON CONFLICT(resource_key) DO UPDATE SET enabled=true,capacity=1,per_tenant_capacity=1`,
    );
    const blocker = await acquireComputeResourceLeases({
      resourceKeys: ["provider:microsoft-graph"], requiredResourceKeys: ["provider:microsoft-graph"],
      tenantId: SEED_TENANT_ID, workloadClass: "INTERACTIVE", ownerId: `scope3:${randomUUID()}`,
    });
    const prior = process.env.P3_GOVERNORS;
    process.env.P3_GOVERNORS = "1";
    try {
      await expect(withGovernedProviderInvocation({
        provider: "microsoft-graph", tenantId: OTHER_TENANT_ID,
      }, async () => "should-not-run")).rejects.toBeInstanceOf(ComputeCapacityUnavailableError);
      expect(await withGovernedProviderInvocation({
        provider: "scope3-independent", tenantId: OTHER_TENANT_ID,
      }, async () => "unrelated-progress")).toBe("unrelated-progress");
    } finally {
      await releaseComputeResourceLeases(blocker, "scope3_test_finished");
      if (prior === undefined) delete process.env.P3_GOVERNORS;
      else process.env.P3_GOVERNORS = prior;
    }
  });

  it("aborts a provider invocation when owned permit renewal loses its fence", async () => {
    await getPool().query(
      `UPDATE compute_resource_policies SET capacity=1,per_tenant_capacity=1,
        interactive_reserve=0,lease_seconds=15 WHERE resource_key='provider:microsoft-graph'`,
    );
    const prior = process.env.P3_GOVERNORS;
    process.env.P3_GOVERNORS = "1";
    const ownerId = `scope3:lease-loss:${randomUUID()}`;
    let started!: () => void;
    const invoked = new Promise<void>((resolve) => { started = resolve; });
    try {
      const operation = withGovernedProviderInvocation({
        provider: "microsoft-graph", tenantId: SEED_TENANT_ID, ownerId,
      }, async (capacitySignal) => {
        started();
        await new Promise<never>((_, reject) => {
          capacitySignal.addEventListener("abort", () => reject(capacitySignal.reason), { once: true });
        });
      });
      await invoked;
      await getPool().query(
        `UPDATE compute_resource_leases
            SET acquired_at=clock_timestamp()-interval '2 seconds',
                expires_at=clock_timestamp()-interval '1 second'
          WHERE owner_id=$1`, [ownerId],
      );
      await expect(operation).rejects.toThrow(/lease ownership was lost/);
      const lease = await getPool().query<{ released_at: Date | null }>(
        `SELECT released_at FROM compute_resource_leases WHERE owner_id=$1`, [ownerId],
      );
      expect(lease.rows).toHaveLength(1);
      expect(lease.rows[0]!.released_at).not.toBeNull();
    } finally {
      if (prior === undefined) delete process.env.P3_GOVERNORS;
      else process.env.P3_GOVERNORS = prior;
    }
  }, 15_000);

  it.each([
    ["mantle-deepseek", "deepseek.v3.2"],
    ["mantle-openai-oss", "openai.gpt-oss-120b"],
    ["mantle-qwen", "qwen.qwen3-32b"],
  ])("acquires migrated production governor leases before generating through %s", async (provider, model) => {
    vi.stubEnv("FINNOR_LLM_TRANSPORT", "bedrock-mantle");
    vi.stubEnv("FINNOR_BEDROCK_MANTLE_API_KEY", "fixture-only");
    const fetchMock = vi.fn().mockResolvedValue(Response.json({ model,
      choices: [{ message: { content: "Ok." } }], usage: { prompt_tokens: 2, completion_tokens: 1 },
    }));
    vi.stubGlobal("fetch", fetchMock);
    try {
      await expect(resolveProvider(provider).complete({
        system: "", user: "say ok", tenantId: SEED_TENANT_ID, requireGovernance: true,
        deadlineAt: Date.now() + 10_000, signal: AbortSignal.timeout(10_000),
        maxResponseBytes: 1024, maxOutputTokens: 16,
        beforeInvocation: async ({ leases }) => {
          expect(leases.map(lease => lease.resourceKey)).toEqual(expect.arrayContaining([
            "model:global", `model-provider:${provider}`, `model:${provider}:${model}`,
          ]));
        },
      })).resolves.toBe("Ok.");
      expect(JSON.parse(fetchMock.mock.calls[0]![1].body).model).toBe(model);
    } finally {
      vi.unstubAllGlobals();
      vi.unstubAllEnvs();
    }
  });

  it("rotates a waiting peer past a fresh priority flood before the class aging timer", async () => {
    const producer = queueFor("BACKGROUND");
    for (let i = 0; i < 8; i++) {
      await producer.enqueue("learning_digest", { tenantId: SEED_TENANT_ID }, "scope3:hot-" + i, "batch", 100);
    }
    await producer.enqueue("learning_digest", { tenantId: OTHER_TENANT_ID }, "scope3:small", "batch", 0);
    await getPool().query("UPDATE jobs SET run_at=now()-interval '1 second' WHERE idempotency_key LIKE 'scope3:%'");
    await getPool().query("UPDATE compute_tenant_claim_state SET last_claimed_at=NULL WHERE workload_class='BACKGROUND'");
    for (let i = 0; i < 2; i++) expect(await producer.tick()).toBe(true);
    const { rows } = await getPool().query("SELECT status FROM jobs WHERE idempotency_key='scope3:small'");
    expect(rows).toEqual([{ status: "completed" }]);
  });

  it("serves older short work among equal sweeps without losing the protected fourth turn", async () => {
    const order: string[] = [];
    const queue = new JobQueue("scope3:sweeps", 3, "BACKGROUND");
    for (const type of ["learning_digest", "scan_approval_expiry"] as const) {
      queue.register(type, async () => { order.push(type); }, PRODUCTION_JOB_CONTRACTS[type]);
      for (let i = 0; i < 5; i++) await queue.enqueue(type, { tenantId: SEED_TENANT_ID }, `scope3:${type}:${i}`);
    }
    await getPool().query("UPDATE jobs SET run_at=now()-interval '1 second' WHERE idempotency_key LIKE 'scope3:learning_digest:%'");
    await getPool().query("UPDATE compute_tenant_claim_state SET claim_count=0 WHERE workload_class='BACKGROUND' AND tenant_key=$1",
      [SEED_TENANT_ID]);
    for (let i = 0; i < 4; i++) expect(await queue.tick()).toBe(true);
    expect(order).toEqual(["learning_digest", "learning_digest", "learning_digest", "scan_approval_expiry"]);
  });

  it("skips a locked due approval, then repairs it without escalating another tenant", async () => {
    const [locked, ready, peer] = [randomUUID(), randomUUID(), randomUUID()];
    await getPool().query(`INSERT INTO domain_actions(id,tenant_id,action_type,status,created_at)
      SELECT id,tenant,'search_web','pending',now()-interval '25 hours'
      FROM unnest($1::uuid[],$2::uuid[]) actions(id,tenant)`,
    [[locked, ready, peer], [SEED_TENANT_ID, SEED_TENANT_ID, OTHER_TENANT_ID]]);
    const status = async (id: string) => (await getPool().query("SELECT status FROM domain_actions WHERE id=$1", [id])).rows[0].status;
    const locker = await getPool().connect();
    try {
      await locker.query("BEGIN");
      await locker.query("SELECT id FROM domain_actions WHERE id=$1 FOR UPDATE", [locked]);
      await scanApprovalExpiry({ tenantId: SEED_TENANT_ID, deadlineIndex: true });
      expect(await status(ready)).toBe("needs_human_review");
      expect(await status(locked)).toBe("pending");
    } finally {
      await locker.query("ROLLBACK");
      locker.release();
    }
    await scanApprovalExpiry({ tenantId: SEED_TENANT_ID });
    expect(await status(locked)).toBe("needs_human_review");
    expect(await status(peer)).toBe("pending");
  });

  it("rechecks a legacy timeout extended while the expiry scan waits for the policy", async () => {
    const id = randomUUID(), policy = randomUUID();
    await getPool().query(`INSERT INTO domain_policies(id,tenant_id,action_type,confirmation_timeout_hours)
      VALUES($1,$2,'scope3_expiry',1)`, [policy, SEED_TENANT_ID]);
    await getPool().query(`INSERT INTO domain_actions(id,tenant_id,policy_id,action_type,status,created_at)
      VALUES($1,$2,$3,'scope3_expiry','pending',now()-interval '2 hours')`, [id, SEED_TENANT_ID, policy]);
    const locker = await getPool().connect();
    let scan: Promise<void> | undefined;
    try {
      await locker.query("BEGIN");
      await locker.query("UPDATE domain_policies SET confirmation_timeout_hours=6 WHERE id=$1", [policy]);
      const { rows: [blocker] } = await locker.query("SELECT pg_backend_pid() AS pid");
      scan = scanApprovalExpiry({ tenantId: SEED_TENANT_ID, deadlineIndex: true });
      await vi.waitFor(async () => {
        const waiting = await getPool().query(`SELECT 1 FROM pg_stat_activity
          WHERE $1=ANY(pg_blocking_pids(pid)) AND query LIKE '%FOR SHARE OF p%'`, [blocker.pid]);
        expect(waiting.rowCount).toBe(1);
      }, { timeout: 2_000 });
      await locker.query("COMMIT");
    } catch (error) {
      await locker.query("ROLLBACK");
      throw error;
    } finally {
      locker.release();
      await scan;
    }
    expect((await getPool().query("SELECT status FROM domain_actions WHERE id=$1", [id])).rows).toEqual([{ status: "pending" }]);
  });

  it("protects an observation within four tenant grants and still drains aged planning", async () => {
    const order: string[] = [];
    const queue = new JobQueue("scope3:protected", 3, "INTERACTIVE");
    for (const type of ["observe_external_effect", "run_objective_iteration"] as const) {
      queue.register(type, async () => { order.push(type); }, PRODUCTION_JOB_CONTRACTS[type]);
    }
    for (let i = 0; i < 6; i++) {
      await queue.enqueue("run_objective_iteration", { tenantId: SEED_TENANT_ID }, "scope3:plan-" + i, "interactive", 100);
    }
    await getPool().query("UPDATE jobs SET run_at=now()-interval '1 hour' WHERE idempotency_key LIKE 'scope3:plan-%'");
    await queue.enqueue("observe_external_effect", { tenantId: SEED_TENANT_ID }, "scope3:observe", "interactive", 0);
    for (let i = 0; i < 4; i++) expect(await queue.tick()).toBe(true);
    expect(order.filter(type => type === "observe_external_effect")).toHaveLength(1);
    expect(order.filter(type => type === "run_objective_iteration")).toHaveLength(3);
  });

  it("skips incompatible protection and aged deliveries without consuming their attempts", async () => {
    const seen: string[] = [];
    const consumer = new JobQueue("scope3:filter", 3, "INTERACTIVE");
    for (const type of ["observe_external_effect", "process_instruction"] as const) {
      consumer.register(type, async payload => { seen.push(String(payload.label)); }, PRODUCTION_JOB_CONTRACTS[type]);
    }
    for (const type of ["observe_external_effect", "process_instruction"] as const) {
      await consumer.enqueue(type, { tenantId: SEED_TENANT_ID, label: type }, "scope3:future-version-" + type, "interactive", 100);
    }
    await getPool().query(`UPDATE jobs SET run_at=now()-interval '1 hour',protocol_version=999
      WHERE idempotency_key LIKE 'scope3:future-version-%'`);
    await getPool().query(`UPDATE compute_tenant_claim_state SET claim_count=3
      WHERE tenant_key=$1 AND workload_class='INTERACTIVE'`, [SEED_TENANT_ID]);
    await consumer.enqueue("process_instruction", { tenantId: SEED_TENANT_ID, label: "ready" }, "scope3:ready", "interactive", 0);
    expect(await consumer.tick()).toBe(true);
    expect(await consumer.tick()).toBe(false);
    expect(seen).toEqual(["ready"]);
    const untouched = await getPool().query(`SELECT count(*)::int AS n FROM jobs
      WHERE idempotency_key LIKE 'scope3:future-version-%' AND status='queued' AND attempts=0`);
    expect(untouched.rows).toEqual([{ n: 2 }]);
  });

  it("rechecks the durable queue on a new poll even when no notification arrived", async () => {
    const consumer = queueFor("INTERACTIVE");
    expect(await consumer.tick()).toBe(false);
    await enqueue("process_instruction", SEED_TENANT_ID);
    expect(await consumer.tick()).toBe(true);
  });

  it("serializes competing multi-resource grants and never spends a fence twice", async () => {
    const keys = ["scope3:one", "scope3:two"];
    await getPool().query(`INSERT INTO compute_resource_policies(resource_key,capacity,per_tenant_capacity,source)
      SELECT k,1,1,'disposable' FROM unnest($1::text[]) k`, [keys]);
    const results = await Promise.allSettled(Array.from({ length: 12 }, (_, i) => acquireComputeResourceLeases({
      resourceKeys: i%2 ? [...keys].reverse() : keys, requiredResourceKeys: keys,
      ownerId: "scope3:race-" + i, tenantId: i%2 ? SEED_TENANT_ID : OTHER_TENANT_ID, workloadClass: "INTERACTIVE",
    })));
    const winners = results.flatMap(row => row.status === "fulfilled" ? [row.value] : []);
    expect(winners).toHaveLength(1);
    for (const row of results) if (row.status === "rejected") expect(row.reason).toBeInstanceOf(ComputeCapacityUnavailableError);
    const first = winners[0]!;
    expect(first.map(lease => lease.resourceKey)).toEqual(keys);
    await releaseComputeResourceLeases(first, "fixture");
    const next = await acquireComputeResourceLeases({ resourceKeys: keys, requiredResourceKeys: keys,
      ownerId: "scope3:successor", tenantId: OTHER_TENANT_ID, workloadClass: "INTERACTIVE" });
    expect(next.map(lease => lease.fence)).toEqual([2, 2]);
    expect(await renewComputeResourceLeases(first)).toBe(false);
    await releaseComputeResourceLeases(first, "stale");
    expect(await renewComputeResourceLeases(next)).toBe(true);
    await releaseComputeResourceLeases(next, "fixture");
  });

  it("clears only the original timed-out grants even if the caller reuses its array", async () => {
    const keys = ["scope3:drain-1", "scope3:drain-2"];
    await getPool().query(`INSERT INTO compute_resource_policies(resource_key,capacity,per_tenant_capacity,source)
      SELECT k,2,1,'disposable' FROM unnest($1::text[]) k`, [keys]);
    const take = (tenantId: string, ownerId: string) => acquireComputeResourceLeases({
      resourceKeys: keys, requiredResourceKeys: keys, ownerId, tenantId, workloadClass: "INTERACTIVE",
    });
    const original = await take(SEED_TENANT_ID, "scope3:blocked");
    const peer = await take(OTHER_TENANT_ID, "scope3:peer");
    const locker = await getPool().connect();
    try {
      await locker.query("BEGIN");
      await locker.query("SELECT id FROM compute_resource_leases WHERE owner_id='scope3:blocked' FOR UPDATE");
      await expect(releaseComputeResourceLeases(original, "timed-out")).rejects.toMatchObject({
        name: "DatabaseExecutionDeadlineError",
      });
      original.splice(0, original.length, ...peer);
    } finally {
      await locker.query("ROLLBACK");
      locker.release();
    }
    await vi.waitFor(async () => {
      const { rows } = await getPool().query(`SELECT owner_id,release_reason FROM compute_resource_leases
        WHERE resource_key=ANY($1::text[]) AND released_at IS NOT NULL`, [keys]);
      expect(rows).toEqual(keys.map(() => ({ owner_id: "scope3:blocked", release_reason: "timed-out" })));
    }, { timeout: 2_000 });
    expect(await renewComputeResourceLeases(peer)).toBe(true);
    await releaseComputeResourceLeases(peer, "fixture");
  });

  it("cannot publish a retry from an expired physical delivery, even before takeover", async () => {
    await enqueue("process_instruction", SEED_TENANT_ID);
    const queue = queueFor("INTERACTIVE", async () => {
      await getPool().query(`UPDATE jobs SET lease_expires_at=clock_timestamp()-interval '1 second'
        WHERE idempotency_key LIKE 'scope3:%' AND status='running'`);
      throw new ComputeCapacityUnavailableError("model:global");
    });
    await queue.tick();
    expect(await queue.recoverExpiredRunningJobs()).toBe(1);
    const { rows } = await getPool().query(`SELECT j.status,j.attempts,j.capacity_defer_count,d.outcome
      FROM jobs j JOIN job_delivery_attempts d ON j.id=d.job_id WHERE j.idempotency_key LIKE 'scope3:%'`);
    expect(rows).toEqual([{ status: "queued", attempts: 1, capacity_defer_count: 0, outcome: "lease_lost" }]);
  });

  it("accounts for occupied units and rolls back the entire policy set on refusal", async () => {
    const keys = ["scope3:a", "scope3:b"];
    await getPool().query(`INSERT INTO compute_resource_policies(resource_key,capacity,per_tenant_capacity,source)
      SELECT k,3,3,'disposable' FROM unnest($1::text[]) k`, [keys]);
    const input = { workloadClass: "INTERACTIVE" as const, tenantId: SEED_TENANT_ID,
      ownerId: "scope3:weighted", requiredResourceKeys: keys, resourceKeys: keys };
    const leases = await acquireComputeResourceLeases(input);
    await getPool().query("UPDATE compute_resource_leases SET units=3 WHERE lease_token=$1", [leases[1]!.token]);
    await expect(acquireComputeResourceLeases({ ...input, ownerId: "scope3:blocked", tenantId: OTHER_TENANT_ID }))
      .rejects.toBeInstanceOf(ComputeCapacityUnavailableError);
    const { rows } = await getPool().query("SELECT next_fence FROM compute_resource_policies WHERE resource_key=ANY($1)", [keys]);
    expect(rows).toEqual([{ next_fence: "2" }, { next_fence: "2" }]);
    await releaseComputeResourceLeases(leases, "fixture");
  });

  it("does not start protected model work after its original deadline passes in admission", async () => {
    const ownerId = "scope3:admission-wait";
    const key = "model:bedrock:scope3-deadline";
    await getPool().query(`INSERT INTO compute_resource_policies(resource_key,capacity,per_tenant_capacity,lease_seconds,source)
      VALUES($1,1,1,120,'disposable')`, [key]);
    const lock = await getPool().connect();
    let calls = 0;
    try {
      await lock.query("BEGIN");
      await lock.query("SELECT resource_key FROM compute_resource_policies WHERE resource_key=$1 FOR UPDATE", [key]);
      const result = withGovernedModelInvocation({ provider: "bedrock", model: "scope3-deadline",
        ownerId, tenantId: SEED_TENANT_ID, requireGovernance: true, deadlineAt: Date.now() + 150 },
      async () => ++calls).catch((error: unknown) => error);
      await new Promise(resolve => setTimeout(resolve, 220));
      await lock.query("COMMIT");
      expect(await result).toBeInstanceOf(Error);
      expect(calls).toBe(0);
      const { rows } = await getPool().query("SELECT id FROM compute_resource_leases WHERE owner_id=$1 AND released_at IS NULL", [ownerId]);
      expect(rows).toEqual([]);
    } finally {
      await lock.query("ROLLBACK");
      lock.release();
    }
  });

  it("charges concurrent originals once and keeps denied replays at zero after a refund", async () => {
    const provider = "scope3-" + randomUUID();
    const day = "2026-01-31";
    const take = (key: string, amount = 1) => reserveBudget(SEED_TENANT_ID, provider, "calls", 2, amount, day, key);
    const same = await Promise.all(Array.from({ length: 6 }, () => take("first")));
    for (const receipt of same) expect(receipt).toMatchObject({ granted: 1, used: 1, allowed: true });
    const race = await Promise.all(["a", "b"].map(key => take(key)));
    expect(race.map(x => x.granted).sort()).toEqual([0, 1]);
    for (const receipt of race) expect(receipt.used).toBe(2);
    const denied = race[0]!.granted ? "b" : "a";
    expect(await releaseBudget(SEED_TENANT_ID, provider, "calls", 1, day, "first")).toBe(1);
    expect(await take(denied)).toMatchObject({ granted: 0, used: 1, allowed: false });
    expect(await take("large", Number.MAX_SAFE_INTEGER)).toMatchObject({ granted: 1, used: 2, allowed: false });
  });

  it("returns unused keyed capacity once across concurrent partial settlement retries", async () => {
    const provider = "scope3-" + randomUUID();
    const day = "2026-01-31";
    const take = (key: string, amount: number) => reserveBudget(SEED_TENANT_ID, provider, "calls", 120, amount, day, key);
    expect((await take("original",90)).granted).toBe(90);
    const release = () => releaseBudget(SEED_TENANT_ID,provider,"calls",30,day,"original");
    expect(await Promise.all([release(),release()])).toEqual([60,60]);
    expect((await take("next",90)).granted).toBe(60);
    expect(await release()).toBe(120);
  });

  it("leaves even the first fence untouched when all slots belong to foreground", async () => {
    const key = "scope3:reserved";
    await getPool().query(`INSERT INTO compute_resource_policies
      (resource_key,capacity,per_tenant_capacity,interactive_reserve,source) VALUES($1,1,1,1,'disposable')`, [key]);
    const request = { tenantId: SEED_TENANT_ID, ownerId: "scope3:empty", resourceKeys: [key], requiredResourceKeys: [key] };
    await expect(acquireComputeResourceLeases({ ...request, workloadClass: "BACKGROUND" }))
      .rejects.toBeInstanceOf(ComputeCapacityUnavailableError);
    const granted = await acquireComputeResourceLeases({ ...request, workloadClass: "INTERACTIVE" });
    expect(granted.map(lease => lease.fence)).toEqual([1]);
    await releaseComputeResourceLeases(granted, "fixture");
  });

  it("keeps a peer's keyed allocation through anonymous cancellation and UTC rollover", async () => {
    const provider = "scope3-" + randomUUID();
    const day = new Date("2026-01-31T23:59:59.999Z");
    const nextDay = new Date(day.getTime() + 1);
    const reserve = (key: string, date: Date = day) =>
      reserveBudget(SEED_TENANT_ID, provider, "calls", 3, 2, date, key);
    expect(await reserve("owned")).toMatchObject({ granted: 2, used: 2 });
    expect(await reserveBudget(SEED_TENANT_ID, provider, "calls", 3, 1, day)).toMatchObject({ granted: 1 });
    expect(await releaseBudget(SEED_TENANT_ID, provider, "calls", 3, day)).toBe(2);
    expect(await reserve("unrelated", nextDay)).toMatchObject({ date: "2026-02-01", used: 2 });
    expect(await reserve("owned")).toMatchObject({ date: "2026-01-31", used: 2 });
    expect(await reserve("competing")).toMatchObject({ allowed: false, granted: 1, used: 3 });
    expect(await releaseBudget(SEED_TENANT_ID, provider, "calls", 2, day, "owned")).toBe(1);
    expect(await releaseBudget(SEED_TENANT_ID, provider, "calls", 2, day, "owned")).toBe(1);
    expect(await reserve("owned")).toMatchObject({ allowed: false, granted: 0, used: 1 });
    await expect(reserveBudget(SEED_TENANT_ID, provider, "calls", 3, 1, "2026-02-30")).rejects.toThrow("Invalid provider budget");
  });

  it("reserves model capacity for foreground and enforces per-tenant limits", async () => {
    await getPool().query(
      `UPDATE compute_resource_policies SET capacity=2,per_tenant_capacity=1,interactive_reserve=1
        WHERE resource_key='model:global'`,
    );
    const background = await acquireComputeResourceLeases({
      resourceKeys: ["model:global"], requiredResourceKeys: ["model:global"],
      tenantId: SEED_TENANT_ID, workloadClass: "BACKGROUND", ownerId: `scope3:${randomUUID()}`,
    });
    await expect(acquireComputeResourceLeases({
      resourceKeys: ["model:global"], requiredResourceKeys: ["model:global"],
      tenantId: OTHER_TENANT_ID, workloadClass: "BACKGROUND", ownerId: `scope3:${randomUUID()}`,
    })).rejects.toBeInstanceOf(ComputeCapacityUnavailableError);
    const foreground = await acquireComputeResourceLeases({
      resourceKeys: ["model:global"], requiredResourceKeys: ["model:global"],
      tenantId: OTHER_TENANT_ID, workloadClass: "INTERACTIVE", ownerId: `scope3:${randomUUID()}`,
    });
    await expect(acquireComputeResourceLeases({
      resourceKeys: ["model:global"], requiredResourceKeys: ["model:global"],
      tenantId: OTHER_TENANT_ID, workloadClass: "INTERACTIVE", ownerId: `scope3:${randomUUID()}`,
    })).rejects.toBeInstanceOf(ComputeCapacityUnavailableError);
    await releaseComputeResourceLeases([...background, ...foreground], "scope3_test_finished");
  });

  it("writes truthful per-class heartbeat roles and removes them on drain", async () => {
    const services = {
      REALTIME: "compute-realtime", INTERACTIVE: "compute-interactive",
      BACKGROUND: "compute-background", HEAVY: "compute-heavy",
    } as const;
    // This verifies configured readiness; no provider credential or network call.
    const previousAuthMode = process.env.AWS_BEDROCK_AUTH_MODE;
    process.env.AWS_BEDROCK_AUTH_MODE = "iam";
    try {
      for (const workloadClass of WORKLOAD_CLASSES) {
        const stopping = new AbortController();
        const heartbeat = startHeartbeat(60_000, stopping.signal, {
          workloadClass, ownsScheduler: () => workloadClass === "BACKGROUND",
        });
        try {
          let rows: Array<{ service: string }> = [];
          let meta: { serviceClass?: string; allowedWorkloadClasses?: string[]; draining?: boolean; modelRoutes?: unknown } = {};
          for (let attempt = 0; attempt < 100; attempt += 1) {
            const found = await getPool().query<{ meta: typeof meta }>(
              `SELECT meta FROM worker_heartbeat WHERE id=$1`, [WORKER_HEARTBEAT_ID],
            );
            meta = found.rows[0]?.meta ?? {};
            const roles = await getPool().query<{ service: string }>(
              `SELECT service FROM service_release_heartbeats WHERE instance_id=$1 ORDER BY service`,
              [WORKER_HEARTBEAT_ID],
            );
            rows = roles.rows;
            if (meta.serviceClass === workloadClass && rows.some((row) => row.service === services[workloadClass])) break;
            await new Promise((resolveDelay) => setTimeout(resolveDelay, 20));
          }
          expect(meta).toMatchObject({ serviceClass: workloadClass, allowedWorkloadClasses: [workloadClass], draining: false,
            modelRoutes: workloadClass === "REALTIME" ? null : { configured: true, unavailableRoutes: [] },
          });
          expect(rows.map((row) => row.service).sort()).toEqual([
            services[workloadClass],
            ...(workloadClass === "INTERACTIVE" ? ["orchestrator"] : []),
            ...(workloadClass === "BACKGROUND" ? ["scheduler-owner"] : []),
          ].sort());
        } finally {
          stopping.abort();
          await heartbeat.markDraining();
        }
        const remaining = await getPool().query<{ count: number }>(
          `SELECT count(*)::int count FROM service_release_heartbeats WHERE instance_id=$1`,
          [WORKER_HEARTBEAT_ID],
        );
        expect(remaining.rows[0]?.count).toBe(0);
      }
    } finally {
      if (previousAuthMode === undefined) delete process.env.AWS_BEDROCK_AUTH_MODE;
      else process.env.AWS_BEDROCK_AUTH_MODE = previousAuthMode;
    }
  }, 15_000);

  it("refuses to revive a scheduler lease when renewal waits past expiry", async () => {
    const name = `scope3:scheduler:${randomUUID()}`;
    const lease = await acquireComputeControlLease(name, `scope3:${randomUUID()}`, 15);
    if (!lease) throw new Error("Missing initial scheduler lease");
    const holder = await getPool().connect();
    let renewal: Promise<boolean> | undefined;
    try {
      // Commit a short expiry before taking the lock. Rewriting the locked tuple
      // would cause PostgreSQL to recheck the old UPDATE and hide this race.
      await holder.query("UPDATE compute_control_leases SET expires_at=clock_timestamp()+interval '2 seconds' WHERE lease_name=$1", [name]);
      await holder.query("BEGIN");
      const blocker = await holder.query<{ pid: number }>(
        "SELECT pg_backend_pid() AS pid FROM compute_control_leases WHERE lease_name=$1 FOR UPDATE", [name],
      );
      renewal = renewComputeControlLease(lease, 15);
      await vi.waitFor(async () => {
        const blocked = await holder.query("SELECT 1 FROM pg_stat_activity WHERE $1=ANY(pg_blocking_pids(pid))", [blocker.rows[0]!.pid]);
        expect(blocked.rowCount).toBe(1);
      }, { timeout: 3_000, interval: 20 });
      const remaining = await holder.query<{ live: boolean }>(
        "SELECT expires_at>clock_timestamp() AS live FROM compute_control_leases WHERE lease_name=$1", [name],
      );
      expect(remaining.rows[0]!.live).toBe(true);
      await holder.query(
        "SELECT pg_sleep(GREATEST(0,extract(epoch FROM expires_at-clock_timestamp()))) FROM compute_control_leases WHERE lease_name=$1", [name],
      );
    } finally {
      await holder.query("ROLLBACK");
      holder.release();
    }
    expect(await renewal).toBe(false);
    const successor = await acquireComputeControlLease(name, `scope3:${randomUUID()}`, 15);
    expect(successor?.fence).toBeGreaterThan(lease.fence);
    if (successor) await releaseComputeControlLease(successor);
  }, 10_000);

  it("elects one fenced scheduler owner and transfers only after expiry", async () => {
    const name = `scope3:scheduler:${randomUUID()}`;
    const first = await acquireComputeControlLease(name, `scope3:${randomUUID()}`, 15);
    expect(first).not.toBeNull();
    expect(await acquireComputeControlLease(name, `scope3:${randomUUID()}`, 15)).toBeNull();
    expect(await renewComputeControlLease(first!, 15)).toBe(true);
    await getPool().query(
      `UPDATE compute_control_leases
          SET acquired_at=clock_timestamp()-interval '2 seconds',
              expires_at=clock_timestamp()-interval '1 second'
        WHERE lease_name=$1`,
      [name],
    );
    const successor = await acquireComputeControlLease(name, `scope3:${randomUUID()}`, 15);
    expect(successor?.fence).toBeGreaterThan(first!.fence);
    expect(await renewComputeControlLease(first!, 15)).toBe(false);
    expect(await releaseComputeControlLease(successor!)).toBe(true);
  });
});

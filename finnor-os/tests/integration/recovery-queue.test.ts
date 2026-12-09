import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { randomUUID } from "node:crypto";
import pg from "pg";
import { getPool, closePool } from "@finnor/db";
import { migrate } from "../../packages/db/migrate";
import { JobQueue } from "../../apps/worker/src/queue";
import { activateRecoveryOwner, getRecoveryDispatches, initializeRecoveryAuthority,
  provisionRecoveryWorkerRole, type RecoveryOwner } from "../../packages/db/recovery-authority";

const DATABASE_URL = process.env.DATABASE_URL ?? "postgres://finnor:finnor@localhost:5432/finnor";
const admin = new pg.Client({ connectionString: DATABASE_URL, connectionTimeoutMillis: 2_000 });
let available = false;
try { await admin.connect(); available = true; } catch { await admin.end().catch(() => undefined); }
const authorityDb = `finnor_queue_authority_${randomUUID().replaceAll("-", "_")}`;
const authority = new URL(DATABASE_URL); authority.pathname = `/${authorityDb}`;
const authorityUrl = authority.toString();
const authorityAdmin = new pg.Client({ connectionString: authorityUrl });
const roles: string[] = [], jobIds: string[] = [];
const keys = ["FINNOR_RECOVERY_FENCE_REQUIRED", "FINNOR_RECOVERY_AUTHORITY_DATABASE_URL",
  "FINNOR_RECOVERY_DOMAIN_ID", "FINNOR_RECOVERY_STACK_ID", "FINNOR_RECOVERY_EPOCH"] as const;
const originalEnv = new Map(keys.map((key) => [key, process.env[key]]));
const PURE = { protocolVersions: [1], retrySafety: "pure" as const };

function configure(owner: RecoveryOwner) {
  process.env.FINNOR_RECOVERY_FENCE_REQUIRED = "1";
  process.env.FINNOR_RECOVERY_AUTHORITY_DATABASE_URL = owner.databaseUrl;
  process.env.FINNOR_RECOVERY_DOMAIN_ID = owner.domainId;
  process.env.FINNOR_RECOVERY_STACK_ID = owner.stackId;
  process.env.FINNOR_RECOVERY_EPOCH = owner.epoch;
}
async function restrictedOwner(domainId: string = randomUUID(), epoch: string | null = null) {
  const owner = await activateRecoveryOwner(authorityUrl, domainId, epoch ? "replacement" : "original", epoch);
  const role = `rq_${randomUUID().replaceAll("-", "")}`; roles.push(role);
  return provisionRecoveryWorkerRole(authorityUrl, owner, role, randomUUID() + randomUUID());
}
async function enqueue(type: string, exactPayloadJson = "{}") {
  const result = await getPool().query<{id:string}>("INSERT INTO jobs(type,payload,retry_safety) VALUES($1,$2::jsonb,'pure') RETURNING id", [type, exactPayloadJson]);
  const id = result.rows[0]!.id; jobIds.push(id); return id;
}

describe.skipIf(!available)("actual queue under replacement authority", () => {
  beforeAll(async () => {
    await migrate(DATABASE_URL);
    await admin.query(`CREATE DATABASE ${authorityDb}`); await initializeRecoveryAuthority(authorityUrl);
    await authorityAdmin.connect();
  }, 120_000);
  afterEach(() => { for (const [key, value] of originalEnv) { if (value === undefined) delete process.env[key]; else process.env[key] = value; } });
  afterAll(async () => {
    await getPool().query("DELETE FROM job_delivery_attempts WHERE job_id=ANY($1::uuid[])", [jobIds]);
    await getPool().query("DELETE FROM jobs WHERE id=ANY($1::uuid[])", [jobIds]);
    await closePool(); await authorityAdmin.end();
    await admin.query(`DROP DATABASE IF EXISTS ${authorityDb} WITH (FORCE)`);
    for (const role of roles) await admin.query(`DROP ROLE "${role}"`);
    await admin.end();
  });

  it("quarantines an old completed job restored as queued instead of dispatching it again", async () => {
    const old = await restrictedOwner(); configure(old);
    let invoked = 0; const first = new JobQueue();
    first.register("recovery_old_completed_fixture", async () => { invoked++; }, PURE);
    const id = await enqueue("recovery_old_completed_fixture");
    expect(await first.tick()).toBe(true); expect(invoked).toBe(1);
    // The restoration fault is the older local queue state; the independently
    // retained authority is deliberately not rewound with it.
    await getPool().query("UPDATE jobs SET status='queued',completed_at=NULL WHERE id=$1", [id]);
    const successor = await restrictedOwner(old.domainId, old.epoch); configure(successor);
    const next = new JobQueue(); next.register("recovery_old_completed_fixture", async () => { invoked++; }, PURE);
    expect(await next.tick()).toBe(true); expect(invoked).toBe(1);
    expect((await getPool().query("SELECT status,last_error FROM jobs WHERE id=$1", [id])).rows[0])
      .toEqual({ status: "quarantined", last_error: "RECOVERY_DISPATCH_RESERVED" });
  });

  it("binds native claims to exact JSONB text when integers exceed JavaScript precision", async () => {
    const owner = await restrictedOwner(); configure(owner);
    let invoked = 0; const queue = new JobQueue();
    queue.register("recovery_exact_jsonb_fixture", async () => { invoked++; }, PURE);
    const id = await enqueue("recovery_exact_jsonb_fixture", '{"sequence":9007199254740993}');
    expect(await queue.tick()).toBe(true); expect(invoked).toBe(1);
    const envelope = (await getRecoveryDispatches(owner))[0]!.job_envelope as {payload:unknown;exactPayloadJson:string};
    expect(envelope.exactPayloadJson).toBe('{"sequence": 9007199254740993}');
    const changed = '{"sequence":9007199254740992}';
    expect(JSON.parse(changed)).toEqual(envelope.payload);
    await getPool().query("UPDATE jobs SET status='queued',completed_at=NULL,payload=$2::jsonb WHERE id=$1", [id, changed]);
    expect(await queue.tick()).toBe(true); expect(invoked).toBe(1);
    expect((await getPool().query("SELECT status,last_error FROM jobs WHERE id=$1", [id])).rows[0])
      .toEqual({ status: "quarantined", last_error: "RECOVERY_PAYLOAD_CONFLICT" });
  });

  it("returns an undispatched claim when SIGTERM arrives while the external reservation commits", async () => {
    const owner = await restrictedOwner(); configure(owner);
    const queue = new JobQueue(); let invoked = 0;
    queue.register("recovery_admission_drain_fixture", async () => { invoked++; }, PURE);
    const id = await enqueue("recovery_admission_drain_fixture");
    // The delay is in a real authority transaction, not a mocked call ordering.
    await authorityAdmin.query(`CREATE OR REPLACE FUNCTION finnor_recovery_authority.pause_fixture_admission()
      RETURNS trigger LANGUAGE plpgsql AS $fn$ BEGIN PERFORM pg_sleep(0.3); RETURN NEW; END $fn$;
      CREATE TRIGGER pause_fixture_admission BEFORE INSERT ON finnor_recovery_authority.dispatches
      FOR EACH ROW WHEN(NEW.job_id='${id}'::uuid) EXECUTE FUNCTION finnor_recovery_authority.pause_fixture_admission()`);
    const shutdown = new AbortController(), running = queue.tick(shutdown.signal);
    let observed = false;
    try {
      for (let attempt = 0; attempt < 100; attempt++) {
        const blocked = await authorityAdmin.query("SELECT 1 FROM pg_stat_activity WHERE application_name='finnor-recovery-authority' AND wait_event='PgSleep'");
        if (blocked.rowCount) { observed = true; shutdown.abort(); break; }
        await new Promise(resolve => setTimeout(resolve, 10));
      }
      expect(observed).toBe(true); expect(await running).toBe(false); expect(invoked).toBe(0);
      expect((await getPool().query("SELECT status,attempts FROM jobs WHERE id=$1", [id])).rows[0])
        .toEqual({ status: "queued", attempts: 0 });
      expect((await getRecoveryDispatches(owner))[0]!.state).toBe("retryable");
    } finally { await authorityAdmin.query("DROP TRIGGER pause_fixture_admission ON finnor_recovery_authority.dispatches"); }
    expect(await queue.tick()).toBe(true); expect(invoked).toBe(1);
    expect((await getPool().query("SELECT status FROM jobs WHERE id=$1", [id])).rows[0]!.status).toBe("completed");
  });

  it("retains native safe retry behavior in one surviving epoch", async () => {
    const owner = await restrictedOwner(); configure(owner); const queue = new JobQueue(); let invoked = 0;
    queue.register("recovery_safe_retry_fixture", async () => { if (++invoked === 1) throw new Error("fixture-known-failure"); }, PURE);
    const id = await enqueue("recovery_safe_retry_fixture");
    expect(await queue.tick()).toBe(true);
    expect((await getPool().query("SELECT status FROM jobs WHERE id=$1", [id])).rows[0]!.status).toBe("queued");
    await getPool().query("UPDATE jobs SET run_at=now() WHERE id=$1", [id]);
    expect(await queue.tick()).toBe(true); expect(invoked).toBe(2);
    const history = await getRecoveryDispatches(owner);
    expect(history.map((row) => row.state)).toEqual(["retryable", "completed"]);
  });
});

import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { randomUUID } from "node:crypto";
import { createServer } from "node:http";
import pg from "pg";
import {
  activateRecoveryOwner, assertRecoveryOwner, finishRecoveryDispatch, getRecoveryDispatches, getRecoveryEffects,
  initializeRecoveryAuthority, openRecoveryTraffic, reconcileRecoveryDispatch, provisionRecoveryWorkerRole,
  authorizeRecoveredWorkContinuations,
  recoveryDigest, recoveryOwnerFromEnvironment, reserveRecoveryDispatch, reserveRecoveryEffect,
  type RecoveryDispatchInput, type RecoveryEffectInput,
} from "../../packages/db/recovery-authority";
import { assertNotProductionDatabaseTarget } from "../../packages/db/production-target-guard";
import { dumpAllTables } from "../../packages/db/backup";

const SOURCE_URL = process.env.DATABASE_URL ?? "postgres://finnor:finnor@localhost:5432/finnor";
const admin = new pg.Client({ connectionString: SOURCE_URL, connectionTimeoutMillis: 2_000 });
let available = false;
try { assertNotProductionDatabaseTarget(SOURCE_URL, "recovery authority integration test"); await admin.connect(); available = true; }
catch { await admin.end().catch(() => undefined); }
const dbName = `finnor_recovery_authority_${randomUUID().replaceAll("-", "_")}`;
const authorityUrl = new URL(SOURCE_URL); authorityUrl.pathname = `/${dbName}`;
const url = authorityUrl.toString();
const runtimeRoles: string[] = [];
const replacementDb = `finnor_recovery_cut_${randomUUID().replaceAll("-", "_")}`;
const replacementUrl = new URL(SOURCE_URL); replacementUrl.pathname = `/${replacementDb}`;
const replacement = new pg.Client({ connectionString: replacementUrl.toString() });

function job(): RecoveryDispatchInput {
  return { jobId: randomUUID(), tenantId: randomUUID(), jobType: "governed_fixture",
    workloadClass: "INTERACTIVE", deliveryId: randomUUID(), protocolVersion: 1,
    payload: { workId: randomUUID(), deadline: "2026-01-01T00:00:00.123456Z", revision: 7 } };
}

describe("recovery authority configuration", () => {
  it("fails closed on partial configuration and colocated databases", () => {
    expect(recoveryOwnerFromEnvironment({})).toBeNull();
    expect(() => recoveryOwnerFromEnvironment({ FINNOR_RECOVERY_FENCE_REQUIRED: "1" })).toThrow("configuration");
    expect(() => recoveryOwnerFromEnvironment({ FINNOR_RECOVERY_DOMAIN_ID: "d" })).toThrow("configuration");
    expect(() => recoveryOwnerFromEnvironment({ DATABASE_URL: SOURCE_URL,
      FINNOR_RECOVERY_AUTHORITY_DATABASE_URL: SOURCE_URL, FINNOR_RECOVERY_DOMAIN_ID: "domain",
      FINNOR_RECOVERY_STACK_ID: "replacement", FINNOR_RECOVERY_EPOCH: "2" })).toThrow("separate");
  });
});

describe.skipIf(!available)("independent PostgreSQL recovery ownership", () => {
  beforeAll(async () => {
    await admin.query(`CREATE DATABASE ${dbName}`); await initializeRecoveryAuthority(url);
    await admin.query(`CREATE DATABASE ${replacementDb}`); await replacement.connect();
    await replacement.query(`CREATE SCHEMA finnor_os;
      CREATE TABLE finnor_os.works(id uuid PRIMARY KEY,tenant_id uuid NOT NULL);
      CREATE TABLE finnor_os.jobs(id uuid PRIMARY KEY,tenant_id uuid NOT NULL,type text NOT NULL,
        protocol_version integer NOT NULL,workload_class text NOT NULL,payload jsonb NOT NULL,status text NOT NULL,completed_at timestamptz);
      CREATE TABLE finnor_os.job_delivery_attempts(id uuid PRIMARY KEY,job_id uuid NOT NULL,tenant_id uuid NOT NULL,
        outcome text NOT NULL,finished_at timestamptz);`);
  });
  afterAll(async () => {
    await replacement.end(); await admin.query(`DROP DATABASE IF EXISTS ${replacementDb} WITH (FORCE)`);
    await admin.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    for (const role of runtimeRoles) await admin.query(`DROP ROLE IF EXISTS "${role}"`);
    await admin.end();
  });

  async function exactJob(input: RecoveryDispatchInput, json = JSON.stringify(input.payload)): Promise<RecoveryDispatchInput> {
    const result = await replacement.query<{payload:string}>("SELECT $1::jsonb::text AS payload", [json]);
    const exactPayloadJson = result.rows[0]!.payload;
    return { ...input, payload: JSON.parse(exactPayloadJson), exactPayloadJson };
  }

  async function completionCut(input: RecoveryDispatchInput, workId: string, completed = true) {
    await replacement.query("TRUNCATE finnor_os.works,finnor_os.jobs,finnor_os.job_delivery_attempts");
    await replacement.query("INSERT INTO finnor_os.works(id,tenant_id) VALUES($1,$2)", [workId, input.tenantId]);
    await replacement.query(`INSERT INTO finnor_os.jobs(id,tenant_id,type,protocol_version,workload_class,payload,status,completed_at)
      VALUES($1,$2,$3,$4,$5,$6,$7,CASE WHEN $8 THEN clock_timestamp() ELSE NULL END)`,
    [input.jobId, input.tenantId, input.jobType, input.protocolVersion, input.workloadClass,
      input.exactPayloadJson ?? JSON.stringify(input.payload), completed ? "completed" : "running", completed]);
    await replacement.query(`INSERT INTO finnor_os.job_delivery_attempts(id,job_id,tenant_id,outcome,finished_at)
      VALUES($1,$2,$3,$4,CASE WHEN $5 THEN clock_timestamp() ELSE NULL END)`,
    [input.deliveryId, input.jobId, input.tenantId, completed ? "completed" : "running", completed]);
    return dumpAllTables(replacementUrl.toString());
  }

  it("allows one dispatch under concurrent claims and keeps the exact original envelope", async () => {
    const owner = await activateRecoveryOwner(url, randomUUID(), "original", null), input = job();
    const attempts = await Promise.allSettled(Array.from({ length: 12 }, () => reserveRecoveryDispatch(owner,
      { ...input, deliveryId: randomUUID() })));
    expect(attempts.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    expect(attempts.filter((r) => r.status === "rejected")).toHaveLength(11);
    const records = await getRecoveryDispatches(owner);
    expect(records).toHaveLength(1);
    expect(records[0]).toMatchObject({ job_id: input.jobId, tenant_id: input.tenantId,
      job_type: input.jobType, workload_class: input.workloadClass, state: "admitted" });
    expect((records[0]!.job_envelope as RecoveryDispatchInput).payload).toEqual(input.payload);
  });

  it("preserves an uncertain old admission across takeover and independent provider readback", async () => {
    const old = await activateRecoveryOwner(url, randomUUID(), "original", null), input = job();
    await reserveRecoveryDispatch(old, input);
    // Independent owning-system fixture. Acceptance precedes response loss; the
    // dispatcher's call result is deliberately unavailable after the loss.
    const provider = new Map([[input.jobId, { receipt: "provider-acceptance-9", amount: "124.50" }]]);
    const replacement = await activateRecoveryOwner(url, old.domainId, "replacement", old.epoch);
    await expect(assertRecoveryOwner(old)).rejects.toMatchObject({ code: "RECOVERY_OWNER_REVOKED" });
    await expect(reserveRecoveryDispatch(old, job())).rejects.toMatchObject({ code: "RECOVERY_OWNER_REVOKED" });
    await expect(reserveRecoveryDispatch(replacement, { ...input, deliveryId: randomUUID() }))
      .rejects.toMatchObject({ code: "RECOVERY_DISPATCH_RESERVED" });
    expect((await getRecoveryDispatches(replacement))[0]!.state).toBe("unknown");
    const observation = await reconcileRecoveryDispatch(replacement, input.jobId, async () => ({
      disposition: "observed_complete", sourceSystem: "independent-fixture-provider",
      sourceRef: `operation:${input.jobId}`, evidence: provider.get(input.jobId)!,
    }));
    expect(observation.disposition).toBe("observed_complete");
    const records = await getRecoveryDispatches(replacement);
    expect(records[0]!.observations).toHaveLength(1);
    expect(provider.size).toBe(1);
    // Readback is evidence, never permission to send the original request again.
    await expect(reserveRecoveryDispatch(replacement, { ...input, deliveryId: randomUUID() }))
      .rejects.toMatchObject({ code: "RECOVERY_DISPATCH_RESERVED" });
  });

  it("does not redispatch after an absent observation when the old process can still resume", async () => {
    const old = await activateRecoveryOwner(url, randomUUID(), "original", null), input = job();
    const reserved = await reserveRecoveryDispatch(old, input);
    const replacement = await activateRecoveryOwner(url, old.domainId, "replacement", old.epoch);
    await reconcileRecoveryDispatch(replacement, input.jobId, async () => ({ disposition: "observed_absent",
      sourceSystem: "provider-readback", sourceRef: input.jobId, evidence: { found: false } }));
    await expect(reserveRecoveryDispatch(replacement, input)).rejects.toMatchObject({ code: "RECOVERY_DISPATCH_RESERVED" });
    // Original resumes its already-reserved request. Preserve its acknowledgement
    // as evidence; it still cannot reserve any new request after the takeover.
    await finishRecoveryDispatch(reserved, "completed");
    expect((await getRecoveryDispatches(replacement))[0]!.state).toBe("completed");
    await expect(reserveRecoveryDispatch(replacement, input)).rejects.toMatchObject({ code: "RECOVERY_DISPATCH_RESERVED" });
  });

  it("allows only explicitly completed safe retries in the same application timeline", async () => {
    const old = await activateRecoveryOwner(url, randomUUID(), "original", null), input = job();
    const first = await reserveRecoveryDispatch(old, input);
    await finishRecoveryDispatch(first, "retryable");
    const second = await reserveRecoveryDispatch(old, { ...input, deliveryId: randomUUID() });
    expect(second.token).not.toBe(first.token);
    expect(await getRecoveryDispatches(old)).toHaveLength(2);
    await finishRecoveryDispatch(second, "retryable");
    const replacement = await activateRecoveryOwner(url, old.domainId, "replacement", old.epoch);
    await expect(reserveRecoveryDispatch(replacement, input)).rejects.toMatchObject({ code: "RECOVERY_DISPATCH_RESERVED" });
  });

  it("detects the same restored job identity with a changed payload or protocol", async () => {
    const owner = await activateRecoveryOwner(url, randomUUID(), "original", null), input = job();
    await reserveRecoveryDispatch(owner, input);
    await expect(reserveRecoveryDispatch(owner, { ...input, payload: { ...input.payload, revision: 8 } }))
      .rejects.toMatchObject({ code: "RECOVERY_PAYLOAD_CONFLICT" });
    await expect(reserveRecoveryDispatch(owner, { ...input, protocolVersion: 2 }))
      .rejects.toMatchObject({ code: "RECOVERY_PAYLOAD_CONFLICT" });
    expect(await getRecoveryDispatches(owner)).toHaveLength(1);
  });

  it("distinguishes exact PostgreSQL JSONB integers that collapse to the same JavaScript Number", async () => {
    const owner = await activateRecoveryOwner(url, randomUUID(), "original", null);
    const input = await exactJob(job(), '{"sequence":9007199254740993}');
    const changed = await exactJob(input, '{"sequence":9007199254740992}');
    expect(input.payload).toEqual(changed.payload);
    expect(input.exactPayloadJson).not.toBe(changed.exactPayloadJson);
    await reserveRecoveryDispatch(owner, input);
    await expect(reserveRecoveryDispatch(owner, changed)).rejects.toMatchObject({ code: "RECOVERY_PAYLOAD_CONFLICT" });
    expect((await getRecoveryDispatches(owner))[0]!.job_envelope).toMatchObject({ exactPayloadJson: input.exactPayloadJson });
    await expect(reserveRecoveryDispatch(owner, { ...input, payload: { sequence: 12 } }))
      .rejects.toMatchObject({ code: "RECOVERY_PAYLOAD_CONFLICT" });
  });

  it("blocks a replacement from bypassing an admitted Work with new job identities", async () => {
    const old = await activateRecoveryOwner(url, randomUUID(), "original", null), input = job();
    const workId = randomUUID();
    await reserveRecoveryDispatch(old, { ...input, workIds: [workId] });
    const replacement = await activateRecoveryOwner(url, old.domainId, "replacement", old.epoch);
    await expect(reserveRecoveryDispatch(replacement, { ...input, jobId: randomUUID(),
      deliveryId: randomUUID(), workIds: [workId] })).rejects.toMatchObject({ code: "RECOVERY_WORK_RECONCILIATION_REQUIRED" });
    expect(await getRecoveryDispatches(replacement)).toHaveLength(1);
    // An unrelated never-admitted Work is still eligible on the replacement.
    await reserveRecoveryDispatch(replacement, { ...job(), workIds: [randomUUID()] });
    expect(await getRecoveryDispatches(replacement)).toHaveLength(2);
  });

  it("keeps semantic provider identity and readback metadata outside restored application rows", async () => {
    const old = await activateRecoveryOwner(url, randomUUID(), "original", null);
    const input: RecoveryEffectInput = {
      tenantId: randomUUID(), workId: null, ownerType: "domain_action", ownerKey: randomUUID(),
      operationKey: "update:semantic:invoice-901", operationId: randomUUID(), invocationId: randomUUID(),
      attemptId: randomUUID(), requestHash: recoveryDigest({ invoice: "901", amount: "124.50" }),
      provider: "fixture-provider", integrationId: randomUUID(), targetKey: "invoice:901",
      providerIdempotencyKey: "immutable-provider-key", providerIdempotencyScope: "fixture-account",
      providerIdempotencyExpiresAt: "2026-01-01 00:00:00.123456+00",
    };
    await reserveRecoveryEffect(old, input);
    const replacement = await activateRecoveryOwner(url, old.domainId, "replacement", old.epoch);
    // A restored application can mint new random rows; the semantic identity is
    // still the same protected operation and cannot gain dispatch permission.
    await expect(reserveRecoveryEffect(replacement, { ...input, operationId: randomUUID(),
      invocationId: randomUUID(), attemptId: randomUUID() })).rejects.toMatchObject({ code: "RECOVERY_DISPATCH_RESERVED" });
    const records = await getRecoveryEffects(replacement);
    expect(records).toHaveLength(1);
    expect(records[0]!.metadata).toEqual(input);
  });

  it("blocks a replacement action with a new semantic key under an admitted Work", async () => {
    const old = await activateRecoveryOwner(url, randomUUID(), "original", null), prior = job(), workId = randomUUID();
    await reserveRecoveryDispatch(old, { ...prior, workIds: [workId] });
    const replacement = await activateRecoveryOwner(url, old.domainId, "replacement", old.epoch);
    await expect(reserveRecoveryEffect(replacement, { tenantId: prior.tenantId!, workId,
      ownerType: "domain_action", ownerKey: randomUUID(), operationKey: "newly-replanned-step",
      operationId: randomUUID(), invocationId: randomUUID(), attemptId: randomUUID(),
      requestHash: "exact-request", provider: "fixture-provider", integrationId: null, targetKey: null,
      providerIdempotencyKey: null, providerIdempotencyScope: null, providerIdempotencyExpiresAt: null,
    })).rejects.toMatchObject({ code: "RECOVERY_WORK_RECONCILIATION_REQUIRED" });
    expect(await getRecoveryEffects(replacement)).toHaveLength(0);
  });

  it("continues completed-before-cut Work after verifying every restored value without replaying its old job", async () => {
    const original = await activateRecoveryOwner(url, randomUUID(), "original", null), workId = randomUUID();
    const input = await exactJob({ ...job(), workIds: [workId] }, '{"sequence":9007199254740993}');
    const reserved = await reserveRecoveryDispatch(original, input);
    await finishRecoveryDispatch(reserved, "completed");
    const dump = await completionCut(input, workId);
    expect(dump.tables.jobs![0]!.payload).toBe(input.exactPayloadJson);
    const successor = await activateRecoveryOwner(url, original.domainId, "replacement", original.epoch);
    await expect(authorizeRecoveredWorkContinuations(successor, replacementUrl.toString(), dump, "0".repeat(64),
      [{ tenantId: input.tenantId!, workId }])).rejects.toThrow("protected recovery-point digest");
    const permitted = await authorizeRecoveredWorkContinuations(successor, replacementUrl.toString(), dump, dump.sha256,
      [{ tenantId: input.tenantId!, workId }]);
    expect(permitted.authorizedWorks).toBe(1);
    await reserveRecoveryDispatch(successor, { ...input, jobId: randomUUID(), deliveryId: randomUUID() });
    await expect(reserveRecoveryDispatch(successor, input)).rejects.toMatchObject({ code: "RECOVERY_DISPATCH_RESERVED" });
  });

  it("does not continue completed-after-cut Work whose completion records are absent from the restored cut", async () => {
    const original = await activateRecoveryOwner(url, randomUUID(), "original", null), workId = randomUUID();
    const input = await exactJob({ ...job(), workIds: [workId] });
    const reserved = await reserveRecoveryDispatch(original, input);
    const dump = await completionCut(input, workId, false);
    await finishRecoveryDispatch(reserved, "completed");
    const successor = await activateRecoveryOwner(url, original.domainId, "replacement", original.epoch);
    await expect(authorizeRecoveredWorkContinuations(successor, replacementUrl.toString(), dump, dump.sha256,
      [{ tenantId: input.tenantId!, workId }])).rejects.toThrow("post-cut job delivery");
    await expect(reserveRecoveryDispatch(successor, { ...input, jobId: randomUUID() }))
      .rejects.toMatchObject({ code: "RECOVERY_WORK_RECONCILIATION_REQUIRED" });
  });

  it("does not continue uncertain Work despite completed-looking restored records or an absent readback", async () => {
    const original = await activateRecoveryOwner(url, randomUUID(), "original", null), workId = randomUUID();
    const input = await exactJob({ ...job(), workIds: [workId] });
    await reserveRecoveryDispatch(original, input);
    const dump = await completionCut(input, workId);
    const successor = await activateRecoveryOwner(url, original.domainId, "replacement", original.epoch);
    await reconcileRecoveryDispatch(successor, input.jobId, async () => ({ disposition: "observed_absent",
      sourceSystem: "fixture-provider", sourceRef: input.jobId, evidence: { found: false } }));
    await expect(authorizeRecoveredWorkContinuations(successor, replacementUrl.toString(), dump, dump.sha256,
      [{ tenantId: input.tenantId!, workId }])).rejects.toThrow("uncertain");
  });

  it("does not continue Work when an admitted provider effect has no exact verified records in the cut", async () => {
    const original = await activateRecoveryOwner(url, randomUUID(), "original", null), workId = randomUUID();
    const input = await exactJob({ ...job(), workIds: [workId] });
    const reserved = await reserveRecoveryDispatch(original, input); await finishRecoveryDispatch(reserved, "completed");
    const dump = await completionCut(input, workId);
    await reserveRecoveryEffect(original, { tenantId: input.tenantId!, workId,
      ownerType: "domain_action", ownerKey: randomUUID(), operationKey: "accepted-after-cut",
      operationId: randomUUID(), invocationId: randomUUID(), attemptId: randomUUID(), requestHash: "request-hash",
      provider: "fixture-provider", integrationId: null, targetKey: null, providerIdempotencyKey: "provider-key",
      providerIdempotencyScope: "fixture", providerIdempotencyExpiresAt: null });
    const successor = await activateRecoveryOwner(url, original.domainId, "replacement", original.epoch);
    await expect(authorizeRecoveredWorkContinuations(successor, replacementUrl.toString(), dump, dump.sha256,
      [{ tenantId: input.tenantId!, workId }])).rejects.toThrow("effect absent from the cut");
  });

  it("refuses continuation when exact restored integers differ despite identical parsed payloads", async () => {
    const original = await activateRecoveryOwner(url, randomUUID(), "original", null), workId = randomUUID();
    const input = await exactJob({ ...job(), workIds: [workId] }, '{"sequence":9007199254740993}');
    const reserved = await reserveRecoveryDispatch(original, input); await finishRecoveryDispatch(reserved, "completed");
    const changed = await exactJob(input, '{"sequence":9007199254740992}');
    expect(changed.payload).toEqual(input.payload);
    const dump = await completionCut(changed, workId);
    const successor = await activateRecoveryOwner(url, original.domainId, "replacement", original.epoch);
    await expect(authorizeRecoveredWorkContinuations(successor, replacementUrl.toString(), dump, dump.sha256,
      [{ tenantId: input.tenantId!, workId }])).rejects.toThrow("post-cut job delivery");
  });

  it("keeps legacy synthetic reservations compatible but refuses continuation without exact payload evidence", async () => {
    const original = await activateRecoveryOwner(url, randomUUID(), "original", null), workId = randomUUID();
    const input = { ...job(), workIds: [workId] };
    const reserved = await reserveRecoveryDispatch(original, input); await finishRecoveryDispatch(reserved, "completed");
    const dump = await completionCut(input, workId);
    const successor = await activateRecoveryOwner(url, original.domainId, "replacement", original.epoch);
    await expect(authorizeRecoveredWorkContinuations(successor, replacementUrl.toString(), dump, dump.sha256,
      [{ tenantId: input.tenantId!, workId }])).rejects.toThrow("post-cut job delivery");
  });

  it("uses compare-and-swap takeover and keeps traffic closed until verified", async () => {
    const old = await activateRecoveryOwner(url, randomUUID(), "original", null);
    const competing = await Promise.allSettled([activateRecoveryOwner(url, old.domainId, "a", old.epoch),
      activateRecoveryOwner(url, old.domainId, "b", old.epoch)]);
    expect(competing.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    const winner = competing.find((r) => r.status === "fulfilled")!;
    if (winner.status !== "fulfilled") throw new Error("Missing winner");
    const c = new pg.Client({ connectionString: url }); await c.connect();
    try {
      expect((await c.query("SELECT traffic_enabled FROM finnor_recovery_authority.owners WHERE domain_id=$1", [old.domainId])).rows[0].traffic_enabled).toBe(false);
      await expect(openRecoveryTraffic(winner.value, "not-evidence")).rejects.toThrow("digest");
      await openRecoveryTraffic(winner.value, recoveryDigest({ allSourcesVerified: true }));
      expect((await c.query("SELECT traffic_enabled FROM finnor_recovery_authority.owners WHERE domain_id=$1", [old.domainId])).rows[0].traffic_enabled).toBe(true);
    } finally { await c.end(); }
  });

  it("prevents runtime credentials from advancing epochs, erasing guards, or impersonating the replacement", async () => {
    const originalAdmin = await activateRecoveryOwner(url, randomUUID(), "original", null);
    const role = `recovery_test_${randomUUID().replaceAll("-", "")}`; runtimeRoles.push(role);
    const original = await provisionRecoveryWorkerRole(url, originalAdmin, role, randomUUID() + randomUUID());
    const input = job(), held = await reserveRecoveryDispatch(original, input);
    const c = new pg.Client({ connectionString: original.databaseUrl }); await c.connect();
    try {
      await expect(c.query("UPDATE finnor_recovery_authority.owners SET epoch=epoch+1 WHERE domain_id=$1", [original.domainId])).rejects.toThrow();
      await expect(c.query("UPDATE finnor_recovery_authority.owners SET traffic_enabled=true WHERE domain_id=$1", [original.domainId])).rejects.toThrow();
      await expect(c.query("DELETE FROM finnor_recovery_authority.job_guards WHERE domain_id=$1", [original.domainId])).rejects.toThrow();
      await expect(c.query("TRUNCATE finnor_recovery_authority.dispatches CASCADE")).rejects.toThrow();
      await expect(c.query("UPDATE finnor_recovery_authority.runtime_roles SET epoch=99 WHERE role_name=current_user")).rejects.toThrow();
      const replacementAdmin = await activateRecoveryOwner(url, original.domainId, "replacement", original.epoch);
      // Even supplying the new epoch in code cannot elevate the old login role.
      const forged = { ...replacementAdmin, databaseUrl: original.databaseUrl };
      await expect(reserveRecoveryDispatch(forged, job())).rejects.toThrow();
      await expect(assertRecoveryOwner(original)).rejects.toThrow();
      await finishRecoveryDispatch(held, "completed"); // old acknowledgement is retained
      expect((await getRecoveryDispatches(replacementAdmin))[0]!.state).toBe("completed");
      const replacementRole = `recovery_test_${randomUUID().replaceAll("-", "")}`; runtimeRoles.push(replacementRole);
      const replacement = await provisionRecoveryWorkerRole(url, replacementAdmin, replacementRole, randomUUID() + randomUUID());
      await reserveRecoveryDispatch(replacement, job());
      expect(await getRecoveryDispatches(replacement)).toHaveLength(2);
    } finally { await c.end(); }
  });

  it("atomically provisions concurrent restricted roles across independent domains sharing the authority catalogs", async () => {
    const owners = await Promise.all(Array.from({ length: 12 }, () => activateRecoveryOwner(url, randomUUID(), "replacement", null)));
    const roles = owners.map(() => `recovery_parallel_${randomUUID().replaceAll("-", "")}`);
    runtimeRoles.push(...roles);
    const provisions = await Promise.allSettled(owners.map((owner, index) =>
      provisionRecoveryWorkerRole(url, owner, roles[index]!, randomUUID() + randomUUID())));
    // Report only database error codes/messages; fulfilled values contain the
    // newly provisioned credential URLs and must never enter assertion output.
    expect(provisions.flatMap(result => result.status === "rejected"
      ? [{ code: result.reason?.code, message: result.reason?.message }] : [])).toEqual([]);
    for (let index = 0; index < provisions.length; index++) {
      const provision = provisions[index]!; if (provision.status !== "fulfilled") throw new Error("Missing concurrent provision");
      const runtime = provision.value, client = new pg.Client({ connectionString: runtime.databaseUrl });
      await client.connect();
      try {
        const flags = (await client.query("SELECT rolsuper,rolcreatedb,rolcreaterole,rolinherit,rolbypassrls FROM pg_roles WHERE rolname=current_user")).rows[0];
        expect(flags).toEqual({ rolsuper: false, rolcreatedb: false, rolcreaterole: false, rolinherit: false, rolbypassrls: false });
        const visible = (await client.query("SELECT domain_id,stack_id,epoch::text FROM finnor_recovery_authority.owners")).rows;
        expect(visible).toEqual([{ domain_id: runtime.domainId, stack_id: runtime.stackId, epoch: runtime.epoch }]);
        await reserveRecoveryDispatch(runtime, job());
        const other = owners[(index + 1) % owners.length]!;
        await expect(assertRecoveryOwner({ ...other, databaseUrl: runtime.databaseUrl }))
          .rejects.toMatchObject({ code: "RECOVERY_OWNER_REVOKED" });
      } finally { await client.end(); }
    }
  });

  it("rolls back CREATE ROLE on a later binding failure and releases the provisioning lock", async () => {
    const owner = await activateRecoveryOwner(url, randomUUID(), "replacement", null);
    const role = `recovery_rollback_${randomUUID().replaceAll("-", "")}`; runtimeRoles.push(role);
    const client = new pg.Client({ connectionString: url }); await client.connect();
    try {
      expect((await client.query("SELECT 1 FROM pg_roles WHERE rolname=$1", [role])).rowCount).toBe(0);
      // The conflicting immutable binding fails AFTER CREATE ROLE has executed.
      // The SQL login and any partial privileges must roll back with the call.
      await client.query("INSERT INTO finnor_recovery_authority.runtime_roles(role_name,domain_id,stack_id,epoch) VALUES($1,$2,$3,$4)",
        [role, owner.domainId, owner.stackId, owner.epoch]);
      await expect(provisionRecoveryWorkerRole(url, owner, role, randomUUID() + randomUUID()))
        .rejects.toMatchObject({ code: "23505" });
      expect((await client.query("SELECT 1 FROM pg_roles WHERE rolname=$1", [role])).rowCount).toBe(0);
      expect((await client.query("SELECT domain_id,stack_id,epoch::text FROM finnor_recovery_authority.runtime_roles WHERE role_name=$1", [role])).rows)
        .toEqual([{ domain_id: owner.domainId, stack_id: owner.stackId, epoch: owner.epoch }]);
      await client.query("DELETE FROM finnor_recovery_authority.runtime_roles WHERE role_name=$1", [role]);
      const runtime = await provisionRecoveryWorkerRole(url, owner, role, randomUUID() + randomUUID());
      await assertRecoveryOwner(runtime);
    } finally { await client.end(); }
  });

  it("settles HTTP acceptance with a lost response by independent GET without a second POST", async () => {
    const providerRecords = new Map<string, Record<string, unknown>>(); let physicalPosts = 0;
    const provider = createServer((request, response) => {
      const key = request.url!.slice("/operations/".length);
      if (request.method === "POST") {
        let body = ""; request.on("data", chunk => { body += chunk; });
        request.on("end", () => {
          physicalPosts++;
          providerRecords.set(key, { key, accepted: JSON.parse(body), providerReceipt: `receipt-${physicalPosts}` });
          // Provider commit happened. The worker receives no acknowledgement.
          response.destroy();
        });
      } else {
        response.setHeader("content-type", "application/json");
        response.end(JSON.stringify(providerRecords.get(key) ?? null));
      }
    });
    await new Promise<void>(resolve => provider.listen(0, "127.0.0.1", resolve));
    const address = provider.address(); if (!address || typeof address === "string") throw new Error("Missing fixture address");
    const old = await activateRecoveryOwner(url, randomUUID(), "original", null), input = job();
    const key = input.jobId, endpoint = `http://127.0.0.1:${address.port}/operations/${key}`;
    try {
      await reserveRecoveryDispatch(old, input);
      await expect(fetch(endpoint, { method: "POST", body: JSON.stringify({ amount: "124.50", currency: "USD" }) })).rejects.toThrow();
      const replacement = await activateRecoveryOwner(url, old.domainId, "replacement", old.epoch);
      const observed = await reconcileRecoveryDispatch(replacement, input.jobId, async () => {
        const response = await fetch(endpoint); if (!response.ok) throw new Error("Provider readback unavailable");
        const record = await response.json() as Record<string, unknown> | null;
        return { disposition: record ? "observed_complete" : "unknown", sourceSystem: "disposable-http-provider",
          sourceRef: `operation:${key}`, evidence: record ?? { available: false } };
      });
      expect(observed.disposition).toBe("observed_complete");
      await expect(reserveRecoveryDispatch(replacement, { ...input, deliveryId: randomUUID() }))
        .rejects.toMatchObject({ code: "RECOVERY_DISPATCH_RESERVED" });
      expect(physicalPosts).toBe(1);
      expect(providerRecords.get(key)?.accepted).toEqual({ amount: "124.50", currency: "USD" });
    } finally {
      provider.closeAllConnections(); await new Promise<void>((resolve, reject) => provider.close(error => error ? reject(error) : resolve()));
    }
  });
});

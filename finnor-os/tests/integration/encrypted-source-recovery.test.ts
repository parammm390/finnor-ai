import { createDecipheriv, createHash, randomBytes, randomUUID } from "node:crypto";
import { mkdtemp, mkdir, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { closePool, COMPUTE_CUTOVER_EPOCH, configureTenantVertical, receiveWork } from "@finnor/db";
import { dumpAllTables, restoreAllTables, type DatabaseDump } from "../../packages/db/backup";
import { migrate } from "../../packages/db/migrate";
import { assertDisposableDatabaseTarget } from "../../packages/db/production-target-guard";
import { canonical, hash } from "../../packages/private-equity/src/branch-fabric/contracts";
import { branchQueue } from "../../packages/private-equity/src/branch-fabric/worker";
import { browserHttpFixture } from "../../scripts/v2/browser-http-fixture.mjs";

const CONTROL_URL = process.env.ADMIN_DATABASE_URL ?? process.env.DATABASE_URL;
function deferred() {
  let release!: () => void;
  const promise = new Promise<void>(resolve => { release = resolve; });
  return { promise, release };
}
const available = await (async () => {
  if (!CONTROL_URL) return false;
  assertDisposableDatabaseTarget(CONTROL_URL, "encrypted recovery integration");
  const client = new pg.Client({ connectionString: CONTROL_URL, connectionTimeoutMillis: 2_000 });
  try { await client.connect(); return true; } catch { return false; } finally { await client.end().catch(() => undefined); }
})();

describe.skipIf(!available)("encrypted checkpoint recovery keeps current owner disposition", () => {
  const sourceName = `p3_disposition_source_${randomUUID().replaceAll("-", "")}`;
  const targetName = `p3_disposition_target_${randomUUID().replaceAll("-", "")}`;
  const tenantId = randomUUID(), ownerId = randomUUID(), otherId = randomUUID(), organizationId = randomUUID();
  const environmentNames = ["DATABASE_URL", "FINNOR_P3_CHECKPOINT_KEYRING", "FINNOR_P3_RESOURCE_ROOT"] as const;
  const priorEnvironment = Object.fromEntries(environmentNames.map(name => [name, process.env[name]]));
  let control: pg.Client, source: pg.Client, target: pg.Client;
  let sourceUrl: string, targetUrl: string, custodyDirectory: string, resourceDirectory: string;
  let http: Awaited<ReturnType<typeof browserHttpFixture>>;
  const observed: Record<string, unknown> = {};

  const databaseUrl = (name: string, role?: "finnor_app" | "finnor_worker") => {
    const url = new URL(CONTROL_URL!); url.pathname = `/${name}`;
    if (role) { url.username = role; url.password = role; }
    return url.toString();
  };
  async function useDatabase(name: string, role: "finnor_app" | "finnor_worker" = "finnor_app") {
    await closePool(); process.env.DATABASE_URL = databaseUrl(name, role);
  }
  async function snapshot(): Promise<DatabaseDump> {
    return JSON.parse(JSON.stringify(await dumpAllTables(sourceUrl)));
  }

  beforeAll(async () => {
    control = new pg.Client({ connectionString: CONTROL_URL }); await control.connect();
    await control.query(`CREATE DATABASE ${sourceName}`);
    await control.query(`CREATE DATABASE ${targetName}`);
    sourceUrl = databaseUrl(sourceName); targetUrl = databaseUrl(targetName);
    source = new pg.Client({ connectionString: sourceUrl }); await source.connect();
    target = new pg.Client({ connectionString: targetUrl }); await target.connect();
    // 0001's disposable ordinary-role defaults are restricted to a database
    // named finnor. Install the same defaults before migrations in these two
    // guarded throwaway databases, so later owner-specific revocations apply.
    for (const db of [source, target]) await db.query("CREATE SCHEMA finnor_os; GRANT USAGE ON SCHEMA finnor_os TO finnor_app; ALTER DEFAULT PRIVILEGES IN SCHEMA finnor_os GRANT SELECT,INSERT,UPDATE,DELETE ON TABLES TO finnor_app");
    await migrate(sourceUrl); await migrate(targetUrl);
    await source.query("ALTER ROLE finnor_app LOGIN PASSWORD 'finnor_app' NOSUPERUSER NOBYPASSRLS");
    await source.query("ALTER ROLE finnor_worker LOGIN PASSWORD 'finnor_worker' NOSUPERUSER NOBYPASSRLS");
    await source.query("SET app.test_vertical_mode='explicit'");
    await source.query("INSERT INTO finnor_os.tenants(id,client_key,name) VALUES($1,$2,'Disposable encrypted recovery')", [tenantId, randomUUID()]);
    await source.query(`INSERT INTO finnor_os.users(id,tenant_id,email,role,status) VALUES
      ($1,$3,$4,'owner','active'),($2,$3,$5,'owner','active')`,
    [ownerId, otherId, tenantId, `${ownerId}@recovery.test.invalid`, `${otherId}@recovery.test.invalid`]);
    await source.query("INSERT INTO finnor_os.external_organizations(id,tenant_id,organization_key,name,kind) VALUES($1,$2,$3,'Private financing fixture','other')",
      [organizationId, tenantId, randomUUID()]);
    await source.query(`UPDATE finnor_os.compute_plane_cutover SET state='authoritative',accepted_job_epoch=$1,
      minimum_claim_epoch=$1,enforce_known_job_types=true,legacy_tenant_writes_allowed=false,
      activated_release_sha=$2,activated_at=clock_timestamp() WHERE singleton=true`, [COMPUTE_CUTOVER_EPOCH, "3".repeat(40)]);
    custodyDirectory = await realpath(await mkdtemp(join(tmpdir(), "finnor-checkpoint-custody-")));
    resourceDirectory = await realpath(await mkdtemp(join(tmpdir(), "finnor-checkpoint-resources-")));
    await mkdir(join(custodyDirectory, "keys"), { mode: 0o700 });
    const key = randomBytes(32);
    try { await writeFile(join(custodyDirectory, "keys", "disposable-v1.key"), key, { flag: "wx", mode: 0o600 }); }
    finally { key.fill(0); }
    await writeFile(join(custodyDirectory, "current.json"), JSON.stringify({ schema: "finnor.p3.local-keyring.v1",
      activeKeyId: "disposable-v1", maxRetentionMs: 86_400_000 }), { flag: "wx", mode: 0o600 });
    process.env.FINNOR_P3_CHECKPOINT_KEYRING = custodyDirectory;
    process.env.FINNOR_P3_RESOURCE_ROOT = resourceDirectory;
    await useDatabase(sourceName);
    await configureTenantVertical({ tenantId, verticalKey: "private_equity", expectedVersion: 0,
      createdBy: ownerId, sourceSystem: "test:encrypted-source-recovery" });
    http = await browserHttpFixture(source, tenantId, ownerId, otherId);
  }, 180_000);

  afterAll(async () => {
    const destination = process.env.FINNOR_ENCRYPTED_RECOVERY_READBACK_FILE;
    if (destination) {
      await mkdir(dirname(resolve(destination)), { recursive: true });
      await writeFile(destination, JSON.stringify({ schema: "finnor.encrypted-recovery-readback.v1", tenantId,
        scope: "Actual signed P3 owner routes, native worker/checker, independent AES-GCM plaintext digest verification, and PostgreSQL logical restore. Overall test status is in the separate Vitest receipt.", observed }, null, 2) + "\n");
    }
    await http?.close(); await closePool(); await source?.end(); await target?.end();
    if (control) {
      await control.query(`DROP DATABASE IF EXISTS ${targetName} WITH (FORCE)`);
      await control.query(`DROP DATABASE IF EXISTS ${sourceName} WITH (FORCE)`);
      await control.end();
    }
    for (const name of environmentNames) {
      const value = priorEnvironment[name]; if (value === undefined) delete process.env[name]; else process.env[name] = value;
    }
    if (custodyDirectory) await rm(custodyDirectory, { recursive: true, force: true });
    if (resourceDirectory) await rm(resourceDirectory, { recursive: true, force: true });
  }, 60_000);

  it("refuses old sealed recovery after real checkpoint revocation or erasure while retaining held ciphertext and history", async () => {
    const work = await receiveWork({ tenantId, userId: ownerId, instruction: "Rehearse the registered private financing fixture", channel: "console" });
    const beforePrivateMaterial = await snapshot();
    const prepared = await http.request("branches/prepare", { workId: work.workId,
      root: { entityType: "external_organization", entityId: organizationId }, kind: "application_fixture", profile: "TRUSTED_NATIVE_H0",
      source: { kind: "financing_fixture", steps: [
        { operation: "autosave", target: "C_01", feeCents: 2000, memo: null, effectId: randomUUID() },
        { operation: "navigate", target: "C_01", effectId: randomUUID() },
        { operation: "submit", target: "C_01", effectId: randomUUID() },
      ] } });
    expect(prepared.status, JSON.stringify(prepared.body)).toBe(200);
    const submitted = await http.request("branches/submit", { schema: "finnor.branch-request.v1", workId: work.workId,
      inputId: prepared.body.inputId, programme: prepared.body.programme, mode: "COLD_BUILD", idempotencyKey: randomUUID() });
    expect(submitted.status, JSON.stringify(submitted.body)).toBe(202);
    const branchId = submitted.body.branchId;
    await useDatabase(sourceName, "finnor_worker");
    try { expect(await branchQueue().tick()).toBe(true); }
    finally { await useDatabase(sourceName); }
    const completed = await http.request("branches/read", { branchId });
    expect(completed.status, JSON.stringify(completed.body)).toBe(200);
    const deliveryReadback = (await source.query(`SELECT j.id,j.status,j.attempts,
      to_jsonb(j)->>'last_error' AS last_error,a.outcome,a.failure_kind,a.failure_detail
      FROM finnor_os.p3_requests h JOIN finnor_os.jobs j ON j.id=h.job_id
      LEFT JOIN finnor_os.job_delivery_attempts a ON a.job_id=j.id WHERE h.id=$1 ORDER BY a.started_at,a.id`, [branchId])).rows;
    observed.workerDelivery = deliveryReadback;
    expect(completed.body.status, JSON.stringify({ branch: completed.body, deliveryReadback })).toBe("COMPLETE");
    expect(completed.body.result.candidate.state.rows).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: "C_01", feeCents: 2000, submitted: true }),
      expect.objectContaining({ id: "C_010", feeCents: 20000 }),
    ]));
    observed.completedBranch = { workId: work.workId, branchId, status: completed.body.status,
      independentlyCheckedC01FeeCents: 2000, unchangedC010FeeCents: 20000 };
    const checkpoint = await http.request("branches/checkpoint", { branchId });
    expect(checkpoint.status, JSON.stringify(checkpoint.body)).toBe(200);
    const checkpointId = checkpoint.body.checkpointId;
    const readCiphertext = async (db: pg.Client) => (await db.query(`SELECT key_id,nonce,tag,ciphertext,expires_at::text
      FROM finnor_os.p3_checkpoint_payloads WHERE tenant_id=$1 AND checkpoint_id=$2`, [tenantId, checkpointId])).rows[0];
    const originalPayload = await readCiphertext(source);
    const metadata = (await source.query("SELECT body FROM finnor_os.p3_artifacts WHERE id=$1", [checkpointId])).rows[0]!.body;
    const immutableHistory = async (db: pg.Client) => (await db.query(`SELECT id,category,content_digest,body
      FROM finnor_os.p3_artifacts WHERE tenant_id=$1 AND work_id=$2 ORDER BY id`, [tenantId, work.workId])).rows;
    const originalHistory = await immutableHistory(source);
    expect(originalHistory.some(row => row.category === "COST")).toBe(true);
    // An empty private-owner snapshot cannot erase a first checkpoint and its
    // accounting merely because it had no recovery rows to name at dump time.
    await expect(restoreAllTables(targetUrl, beforePrivateMaterial, { sourceAuthorityDatabaseUrl: sourceUrl }))
      .rejects.toMatchObject({ code: "RESTORE_CURRENT_RECOVERY_REQUIRED", reason: "current_recovery_changed" });
    observed.emptySnapshotRefused = { code: "RESTORE_CURRENT_RECOVERY_REQUIRED", reason: "current_recovery_changed" };
    const key = await readFile(join(custodyDirectory, "keys", `${metadata.keyId}.key`));
    try {
      const decipher = createDecipheriv("aes-256-gcm", key, originalPayload.nonce);
      decipher.setAAD(Buffer.from(canonical({ schema: "finnor.p3.checkpoint-payload.v2", checkpointId,
        tenantId, principalId: ownerId, workId: work.workId, metadataDigest: hash(metadata), keyId: metadata.keyId })));
      decipher.setAuthTag(originalPayload.tag);
      const decoded = JSON.parse(Buffer.concat([decipher.update(originalPayload.ciphertext), decipher.final()]).toString());
      expect(hash(decoded)).toBe(metadata.payloadDigest);
      expect(decoded.state).toEqual(completed.body.result.candidate.state);
    } finally { key.fill(0); }
    const ciphertextSha256 = createHash("sha256").update(originalPayload.ciphertext).digest("hex");
    observed.checkpoint = { checkpointId, keyId: metadata.keyId, ciphertextSha256,
      ciphertextBytes: originalPayload.ciphertext.length, verifiedPlaintextDigest: metadata.payloadDigest,
      immutableArtifacts: originalHistory.length, costEvidencePresent: true };
    const holdId = randomUUID();
    await source.query(`INSERT INTO finnor_os.data_retention_holds(id,tenant_id,resource_type,resource_id,reason,held_by)
      VALUES($1,$2,'work',$3,'Preserve actual encrypted checkpoint evidence',$4)`, [holdId, tenantId, work.workId, ownerId]);
    const beforeRevocation = await snapshot();
    await restoreAllTables(targetUrl, beforeRevocation, { sourceAuthorityDatabaseUrl: sourceUrl });
    expect(await readCiphertext(target)).toEqual(originalPayload);
    observed.heldBaselineRestore = { ciphertextSha256, exactEncryptedPayloadRetained: true, holdId };

    // Pause the actual owner after its revocation INSERT, while that client's
    // transaction still owns its table/row locks. A maintenance restore must
    // refuse promptly instead of joining the live writer's lock order.
    const revocationEntered = deferred(), revocationResume = deferred();
    const originalQuery = pg.Client.prototype.query;
    let revocationPaused = false;
    const gate = vi.spyOn(pg.Client.prototype, "query").mockImplementation(function (this: pg.Client, ...args: any[]) {
      const result = (originalQuery as any).apply(this, args);
      // The real owner deadline wrapper passes pg.QueryConfig, including its
      // actual statement deadline; keep that config and its values untouched.
      const text = typeof args[0] === "string" ? args[0] : args[0]?.text;
      const values = typeof args[0] === "string" ? args[1] : args[0]?.values;
      if (!revocationPaused && typeof text === "string"
        && text.includes("INSERT INTO finnor_os.p3_checkpoint_revocations")
        && values?.includes(checkpointId)) {
        revocationPaused = true;
        return Promise.resolve(result).then(async value => {
          revocationEntered.release(); await revocationResume.promise; return value;
        });
      }
      return result;
    } as any);
    const pendingRevocation = http.request("branches/checkpoint-revoke", { branchId, checkpointId });
    try {
      await Promise.race([revocationEntered.promise, pendingRevocation.then(result => {
        throw new Error(`Revocation returned before its transaction boundary: ${JSON.stringify(result)}`);
      })]);
      await expect(restoreAllTables(targetUrl, beforeRevocation, { sourceAuthorityDatabaseUrl: sourceUrl }))
        .rejects.toMatchObject({ code: "RESTORE_CURRENT_RECOVERY_REQUIRED", reason: "current_recovery_busy" });
      expect(await readCiphertext(target)).toEqual(originalPayload);
      observed.inFlightWriterRestoreRefused = { code: "RESTORE_CURRENT_RECOVERY_REQUIRED", reason: "current_recovery_busy",
        targetCiphertextUnchanged: true };
    } finally { revocationResume.release(); gate.mockRestore(); }
    const revoked = await pendingRevocation;
    expect(revoked.status).toBe(200); expect(revoked.body.status).toBe("REVOKED");
    const deniedResume = await http.request("branches/resume", { branchId, checkpointId, idempotencyKey: randomUUID() });
    expect(deniedResume).toMatchObject({ status: 409, body: { code: "CHECKPOINT_REVOKED" } });
    const heldPurge = await http.request("branches/checkpoint-purge", { branchId });
    expect(heldPurge).toMatchObject({ status: 200, body: { purgedPayloads: 0, immutableHistoryRetained: true } });
    expect(await readCiphertext(source)).toEqual(originalPayload);
    expect(await immutableHistory(source)).toEqual(expect.arrayContaining(originalHistory));
    observed.revokedWhileHeld = { revokeStatus: revoked.body.status, resumeStatus: deniedResume.status,
      resumeCode: deniedResume.body.code, purgedPayloads: heldPurge.body.purgedPayloads,
      ciphertextSha256, originalHistoryPreserved: true };
    await expect(restoreAllTables(targetUrl, beforeRevocation, { sourceAuthorityDatabaseUrl: sourceUrl }))
      .rejects.toMatchObject({ code: "RESTORE_CURRENT_RECOVERY_REQUIRED", reason: "current_recovery_changed" });
    observed.preRevocationSnapshotRefused = { code: "RESTORE_CURRENT_RECOVERY_REQUIRED", reason: "current_recovery_changed" };

    const revokedSnapshot = await snapshot();
    const revokedHistory = await immutableHistory(source);
    await restoreAllTables(targetUrl, revokedSnapshot, { sourceAuthorityDatabaseUrl: sourceUrl });
    expect(await readCiphertext(target)).toEqual(originalPayload);
    expect(await immutableHistory(target)).toEqual(revokedHistory);
    expect((await target.query("SELECT reason FROM finnor_os.p3_checkpoint_revocations WHERE checkpoint_id=$1", [checkpointId])).rows)
      .toEqual([{ reason: "OWNER_REVOKED" }]);
    expect((await target.query("SELECT released_at FROM finnor_os.data_retention_holds WHERE id=$1", [holdId])).rows)
      .toEqual([{ released_at: null }]);
    await useDatabase(targetName);
    try {
      const restoredRead = await http.request("branches/read", { branchId });
      expect(restoredRead).toMatchObject({ status: 200, body: { checkpoint: { checkpointId, status: "REVOKED" } } });
      expect((await http.request("branches/resume", { branchId, checkpointId, idempotencyKey: randomUUID() })))
        .toMatchObject({ status: 409, body: { code: "CHECKPOINT_REVOKED" } });
      observed.restoredRevokedHold = { checkpointId, ownerStatus: restoredRead.body.checkpoint.status,
        resumeStatus: 409, resumeCode: "CHECKPOINT_REVOKED", ciphertextSha256,
        exactImmutableArtifacts: revokedHistory.length, activeHoldRetained: true };
    } finally { await useDatabase(sourceName); }

    await source.query("UPDATE finnor_os.data_retention_holds SET released_at=clock_timestamp() WHERE id=$1", [holdId]);
    const erased = await http.request("branches/checkpoint-purge", { branchId });
    expect(erased).toMatchObject({ status: 200, body: { purgedPayloads: 1, immutableHistoryRetained: true } });
    expect(await readCiphertext(source)).toBeUndefined();
    expect(await immutableHistory(source)).toEqual(expect.arrayContaining(revokedHistory));
    await expect(restoreAllTables(targetUrl, revokedSnapshot, { sourceAuthorityDatabaseUrl: sourceUrl }))
      .rejects.toMatchObject({ code: "RESTORE_CURRENT_RECOVERY_REQUIRED", reason: "current_recovery_changed" });
    observed.releasedHoldErasure = { purgedPayloads: erased.body.purgedPayloads, remainingCiphertextRows: 0,
      originalHistoryPreserved: true, olderHeldSnapshotRefused: "current_recovery_changed" };
  }, 180_000);
});

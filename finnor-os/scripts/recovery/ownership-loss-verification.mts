/** Disposable native-provider loss rehearsal. The business handler below is an
 * explicit fault fixture; it uses the real queue, native provider protocol,
 * managed-secret bootstrap, and independent ownership store. */
import { strict as assert } from "node:assert";
import { randomUUID } from "node:crypto";
import { createServer } from "node:http";
import { fork, type ChildProcess } from "node:child_process";
import { mkdir, mkdtemp, readFile, writeFile, rm } from "node:fs/promises";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import pg from "pg";
import { closePool, enqueueJob, getPool } from "@finnor/db";
import { ensureSecretsLoaded, secretProviderStatus } from "../../packages/security/src/secrets";
import { JobQueue } from "../../apps/worker/src/queue";
import { PRODUCTION_JOB_CONTRACTS } from "../../packages/db/compute-contract";
import { migrate } from "../../packages/db/migrate";
import { dumpAllTables, restoreAllTables, verifyRestoredDatabase } from "../../packages/db/backup";
import { assertNotProductionDatabaseTarget } from "../../packages/db/production-target-guard";
import { activateRecoveryOwner, getRecoveryDispatches, getRecoveryEffects, provisionRecoveryWorkerRole,
  reconcileRecoveryDispatch, recoveryDigest, recoveryOwnerFromEnvironment, reserveRecoveryDispatch,
  reserveRecoveryEffect, type RecoveryOwner } from "../../packages/db/recovery-authority";
import { claimOwnedExternalOperation, markProviderRequestMayHaveLeft, prepareProviderInvocation,
  reconcileOwnedExternalOperation, recordOwnedExternalOperationResult, recordProviderInvocationFailure,
  type ExternalOperationContract, type ProviderInvocationContext } from "../../packages/tools/src/idempotent-call";
import { disposablePostgres } from "./disposable-postgres.mjs";

const providerName = "recovery_disposable_http_provider";
const contract: ExternalOperationContract = { protocolVersion: 2, retrySafety: "readback_required",
  verification: "readback", sourceTruthRequired: false, idempotency: { mode: "readback", scope: "disposable-recovery-fixture" } };
const redact = (value: string) => value.replace(/postgres(?:ql)?:\/\/[^@\s]+@/g, "postgres://[REDACTED]@");
type FixtureConfig = { mode: "original" | "replacement"; tenantId: string; fixtureKey: string;
  endpoint: string; request: Record<string, unknown>; requestHash: string; original?: OriginalResult;
  lossBoundary: "unknown-persisted" | "provider-accepted-before-worker-persistence" };
type OriginalResult = { jobId: string; deliveryId: string; operationId: string; attemptId: string;
  invocationId: string; ownerKey: string; operationKey: string; unknownStatus: string; invocationOutcome: string };

function message(child: ChildProcess, expected: string, timeoutMs = 180_000): Promise<any> {
  return new Promise((yes, no) => {
    const cleanup = () => { clearTimeout(timer); child.off("message", receive); child.off("exit", exited); child.off("error", failed); };
    const receive = (value: any) => {
      if (value?.type === "failed") { cleanup(); no(Error(value.error)); }
      else if (value?.type === expected) { cleanup(); yes(value.result); }
    };
    const exited = (code: number | null) => { cleanup(); no(Error(`Ownership fixture exited before ${expected}: ${code}`)); };
    const failed = (error: Error) => { cleanup(); no(error); };
    const timer = setTimeout(() => { cleanup(); no(Error(`Ownership fixture timed out waiting for ${expected}`)); }, timeoutMs);
    child.on("message", receive); child.once("exit", exited); child.once("error", failed);
  });
}

async function launch(root: string, config: FixtureConfig, databaseUrl: string, owner: RecoveryOwner,
  token: string, nodeExecutable?: string) {
  const directory = await mkdtemp(join(root, "runtime-")); await mkdir(join(directory, "secrets"), { mode: 0o700 });
  const secrets = { DATABASE_URL: databaseUrl, FINNOR_RECOVERY_AUTHORITY_DATABASE_URL: owner.databaseUrl,
    RECOVERY_PROVIDER_FIXTURE_TOKEN: token };
  const mappings: Record<string, string> = {};
  for (const [key, value] of Object.entries(secrets)) {
    const name = key.toLowerCase().replaceAll("_", "-"); mappings[key] = name;
    await writeFile(join(directory, "secrets", name), value, { mode: 0o600 });
  }
  const configFile = join(directory, "config.json"); await writeFile(configFile, JSON.stringify(config), { mode: 0o600 });
  const environment: NodeJS.ProcessEnv = { ...process.env, NODE_ENV: "test", FINNOR_ENVIRONMENT: "staging", FINNOR_TEST_MANAGED_EXTENSIONS: "omit",
    SECRETS_PROVIDER: "mounted-files", FINNOR_RUNTIME_SECRETS_DIR: join(directory, "secrets"), FINNOR_SECRET_IDS: JSON.stringify(mappings),
    FINNOR_RECOVERY_FENCE_REQUIRED: "1", FINNOR_RECOVERY_DOMAIN_ID: owner.domainId,
    FINNOR_RECOVERY_STACK_ID: owner.stackId, FINNOR_RECOVERY_EPOCH: owner.epoch };
  delete environment.DATABASE_URL; delete environment.FINNOR_RECOVERY_AUTHORITY_DATABASE_URL;
  delete environment.AUTH_DEV_BYPASS;
  const child = fork(fileURLToPath(import.meta.url), ["--fixture-child", configFile], {
    execPath: nodeExecutable ?? process.execPath, execArgv: ["--import=tsx"], env: environment,
    stdio: ["ignore", "pipe", "pipe", "ipc"],
  });
  let logs = "";
  for (const stream of [child.stdout!, child.stderr!]) stream.on("data", (chunk) => { if (logs.length < 500_000) logs += chunk.toString(); });
  return { child, directory, logs: () => redact(logs) };
}

export async function rehearseOwnershipLoss(options: {
  authorityAdminUrl: string; sourceDatabaseUrl: string; tenantId: string;
  artifactDirectory: string; nodeExecutable?: string;
  lossBoundary?: FixtureConfig["lossBoundary"];
}) {
  assertNotProductionDatabaseTarget(options.sourceDatabaseUrl, "ownership loss fixture source");
  assertNotProductionDatabaseTarget(options.authorityAdminUrl, "ownership loss fixture authority");
  await mkdir(options.artifactDirectory, { recursive: true });
  const root = await mkdtemp(join(options.artifactDirectory, "ownership-loss-"));
  const fixtureKey = randomUUID(), token = randomUUID() + randomUUID();
  const request = { amount: "124.50", currency: "USD", originalDeadline: new Date(Date.now() + 300_000).toISOString() };
  const requestHash = recoveryDigest(request), providerRecords = new Map<string, Record<string, unknown>>();
  const lossBoundary = options.lossBoundary ?? "provider-accepted-before-worker-persistence";
  let originalRuntime: Awaited<ReturnType<typeof launch>> | undefined;
  let replacementRuntime: Awaited<ReturnType<typeof launch>> | undefined;
  let target: Awaited<ReturnType<typeof disposablePostgres>> | undefined;
  let accepted!: () => void, acceptanceFailed!: (error: unknown) => void;
  const acceptance = new Promise<void>((yes, no) => { accepted = yes; acceptanceFailed = no; });
  // Attach a rejection handler immediately; preparation may fail before the
  // parent reaches the provider-acceptance await.
  void acceptance.catch(() => undefined);
  let stoppedAtAcceptance = false, declaredLoss = "", lossBegan = 0;
  let physicalPosts = 0, independentGets = 0, authenticatedRequests = 0;
  const provider = createServer((incoming, response) => {
    if (incoming.headers.authorization !== `Bearer ${token}`) { response.statusCode = 401; response.end(); return; }
    authenticatedRequests++;
    const key = incoming.url?.slice("/operations/".length) ?? "";
    if (incoming.method === "POST") {
      let body = ""; incoming.on("data", chunk => { body += chunk; });
      incoming.on("end", () => {
        try {
          physicalPosts++;
          const value = JSON.parse(body);
          assert.equal(key, fixtureKey); assert.equal(value.requestHash, requestHash);
          assert.deepEqual(value.request, request);
          providerRecords.set(key, { externalRecordId: key, nativeOperationId: value.nativeOperationId,
            requestHash: value.requestHash, request: value.request, providerReceiptId: "fixture-receipt-" + physicalPosts });
          if (lossBoundary === "provider-accepted-before-worker-persistence") {
            assert(originalRuntime?.child.kill("SIGSTOP"), "Stop original immediately at provider acceptance");
            stoppedAtAcceptance = true; declaredLoss = new Date().toISOString(); lossBegan = performance.now();
          }
          // The owning system committed its record, then the network lost ACK.
          response.destroy(); accepted();
        } catch (error) { acceptanceFailed(error); response.statusCode = 400; response.end(String(error)); }
      });
    } else if (incoming.method === "GET") {
      independentGets++; response.setHeader("content-type", "application/json");
      response.end(JSON.stringify(providerRecords.get(key) ?? null));
    } else { response.statusCode = 405; response.end(); }
  });
  await new Promise<void>(yes => provider.listen(0, "127.0.0.1", yes));
  const address = provider.address(); assert(address && typeof address !== "string");
  const endpoint = `http://127.0.0.1:${address.port}/operations/${fixtureKey}`;
  const phases: Record<string, number> = {}, began = performance.now();
  try {
    const originalAdmin = await activateRecoveryOwner(options.authorityAdminUrl, "ownership-" + fixtureKey, "original", null);
    const original = await provisionRecoveryWorkerRole(options.authorityAdminUrl, originalAdmin,
      "ownership_original_" + randomUUID().replaceAll("-", ""), randomUUID() + randomUUID());
    let phase = performance.now();
    originalRuntime = await launch(root, { mode: "original", tenantId: options.tenantId, fixtureKey,
      endpoint, request, requestHash, lossBoundary }, options.sourceDatabaseUrl, original, token, options.nodeExecutable);
    const originalResult = await message(originalRuntime.child,
      lossBoundary === "unknown-persisted" ? "unknown" : "dispatching") as OriginalResult;
    const expectedState = lossBoundary === "unknown-persisted" ? "unknown" : "running";
    const expectedInvocation = lossBoundary === "unknown-persisted" ? "unknown_outcome" : "request_may_have_left";
    assert.equal(originalResult.unknownStatus, expectedState); assert.equal(originalResult.invocationOutcome, expectedInvocation);
    phases.nativePreparationMs = performance.now() - phase;
    phase = performance.now(); const dump = await dumpAllTables(options.sourceDatabaseUrl);
    phases.captureConsistentUncertainPointMs = performance.now() - phase;
    assert(dump.tables.external_operations?.some(row => row.id === originalResult.operationId && row.status === expectedState));
    assert(dump.tables.provider_invocations?.some(row => row.id === originalResult.invocationId && row.outcome === expectedInvocation));
    if (lossBoundary === "provider-accepted-before-worker-persistence") {
      assert.equal(physicalPosts, 0, "The recovery point must predate provider acceptance");
      phase = performance.now(); originalRuntime.child.send({ type: "allow-provider" });
      const acceptanceTimer = setTimeout(() => acceptanceFailed(Error("Provider acceptance fixture timed out")), 15_000);
      try { await acceptance; } finally { clearTimeout(acceptanceTimer); }
      assert(stoppedAtAcceptance); phases.providerDispatchToCommittedAcceptanceMs = performance.now() - phase;
    }
    assert.equal(physicalPosts, 1);
    const lossObserver = new pg.Client({ connectionString: options.sourceDatabaseUrl }); await lossObserver.connect();
    let sourcePersistenceAtLoss: Record<string, unknown>;
    try {
      sourcePersistenceAtLoss = (await lossObserver.query(`SELECT o.status AS operation_status,i.outcome AS invocation_outcome,j.status AS job_status
        FROM finnor_os.external_operations o JOIN finnor_os.provider_operation_attempts a ON a.external_operation_id=o.id
        JOIN finnor_os.provider_invocations i ON i.provider_operation_attempt_id=a.id
        JOIN finnor_os.jobs j ON j.id=$4 WHERE o.tenant_id=$1 AND o.id=$2 AND i.id=$3`,
      [options.tenantId, originalResult.operationId, originalResult.invocationId, originalResult.jobId])).rows[0];
      assert.equal(sourcePersistenceAtLoss.operation_status, expectedState);
      assert.equal(sourcePersistenceAtLoss.invocation_outcome, expectedInvocation);
      assert.equal(sourcePersistenceAtLoss.job_status, lossBoundary === "unknown-persisted" ? "quarantined" : "running");
    } finally { await lossObserver.end(); }
    // An actual stopped worker process represents the lost original. It is later
    // resumed to exercise reappearance with its original process/secret identity.
    if (!stoppedAtAcceptance) {
      assert(originalRuntime.child.kill("SIGSTOP")); declaredLoss = new Date().toISOString(); lossBegan = performance.now();
    }
    phase = performance.now();
    const replacementAdmin = await activateRecoveryOwner(options.authorityAdminUrl, original.domainId, "replacement", original.epoch);
    let replacement = await provisionRecoveryWorkerRole(options.authorityAdminUrl, replacementAdmin,
      "ownership_replacement_" + randomUUID().replaceAll("-", ""), randomUUID() + randomUUID());
    phases.takeoverMs = performance.now() - phase;
    phase = performance.now(); target = await disposablePostgres(root, "empty-effect-target");
    await target.start(); await target.createDatabase(); await migrate(target.url());
    await restoreAllTables(target.url(), dump);
    const verified = await verifyRestoredDatabase(target.url(), dump);
    phases.emptyTargetRestoreAndVerificationMs = performance.now() - phase;
    const priorDispatch = (await getRecoveryDispatches(replacement)).find(row => row.job_id === originalResult.jobId); assert(priorDispatch);
    await assert.rejects(() => reserveRecoveryDispatch(replacement, { ...(priorDispatch.job_envelope as any), deliveryId: randomUUID() }), /RECOVERY_DISPATCH_RESERVED/);
    const effect = (await getRecoveryEffects(replacement)).find(row => (row.metadata as any).operationId === originalResult.operationId); assert(effect);
    await assert.rejects(() => reserveRecoveryEffect(replacement, { ...(effect.metadata as any),
      operationId: randomUUID(), attemptId: randomUUID(), invocationId: randomUUID() }), /RECOVERY_DISPATCH_RESERVED/);
    // Exercise a rollback before any independent readback. Restoring the
    // original stack identity must never restore its old dispatch epoch.
    const rollbackAdmin = await activateRecoveryOwner(options.authorityAdminUrl, original.domainId, original.stackId, replacement.epoch);
    const rollback = await provisionRecoveryWorkerRole(options.authorityAdminUrl, rollbackAdmin,
      "rollback_" + randomUUID().replaceAll("-", ""), randomUUID() + randomUUID());
    await assert.rejects(() => reserveRecoveryDispatch(replacement, { ...(priorDispatch.job_envelope as any),
      deliveryId: randomUUID() }), /RECOVERY_OWNER_REVOKED/);
    await assert.rejects(() => reserveRecoveryDispatch(rollback, { ...(priorDispatch.job_envelope as any),
      deliveryId: randomUUID() }), /RECOVERY_DISPATCH_RESERVED/);
    await assert.rejects(() => reserveRecoveryEffect(rollback, { ...(effect.metadata as any),
      operationId: randomUUID(), attemptId: randomUUID(), invocationId: randomUUID() }), /RECOVERY_DISPATCH_RESERVED/);
    assert.equal(physicalPosts, 1);
    assert.equal(independentGets, 0);
    const rollbackEpoch = rollback.epoch;
    replacement = rollback;
    phase = performance.now();
    replacementRuntime = await launch(root, { mode: "replacement", tenantId: options.tenantId,
      fixtureKey, endpoint, request, requestHash, original: originalResult, lossBoundary }, target.url(), replacement, token, options.nodeExecutable);
    const settlement = await message(replacementRuntime.child, "reconciled");
    phases.restoredNativeReadbackAndReconciliationMs = performance.now() - phase;
    const targetReader = new pg.Client({ connectionString: target.url() }); await targetReader.connect();
    let operation: Record<string, unknown>, invocation: Record<string, unknown>, job: Record<string, unknown>;
    try {
      operation = (await targetReader.query("SELECT status,execution_state,verification_status FROM finnor_os.external_operations WHERE tenant_id=$1 AND id=$2", [options.tenantId, originalResult.operationId])).rows[0];
      invocation = (await targetReader.query("SELECT outcome FROM finnor_os.provider_invocations WHERE tenant_id=$1 AND id=$2", [options.tenantId, originalResult.invocationId])).rows[0];
      job = (await targetReader.query("SELECT status FROM finnor_os.jobs WHERE tenant_id=$1 AND id=$2", [options.tenantId, originalResult.jobId])).rows[0];
    } finally { await targetReader.end(); }
    assert.deepEqual(operation, { status: "succeeded", execution_state: "reconciled", verification_status: "verified" });
    assert.equal(invocation.outcome, expectedInvocation, "Do not rewrite the original transport uncertainty fact");
    assert.equal(job.status, "quarantined", "Provider settlement does not invent whole-job completion");
    phase = performance.now(); const stalePromise = message(originalRuntime.child, "stale-refused");
    assert(originalRuntime.child.kill("SIGCONT")); originalRuntime.child.send({ type: "reappear" });
    const stale = await stalePromise; assert.equal(stale.refusedAtNativeProviderMarker, true);
    phases.originalReappearanceRefusalMs = performance.now() - phase;
    assert.equal(physicalPosts, 1); assert.equal(independentGets, 1); assert.equal(providerRecords.size, 1);
    const report = { status: "PASS", lossBoundary, rollbackEpoch,
      scope: "REAL_QUEUE_WITH_EXPLICIT_PROVIDER_FAULT_FIXTURE_NOT_A_PRODUCTION_BUSINESS_HANDLER",
      declaredLoss, recoveryPoint: dump.recoveryPoint, backupSha256: dump.sha256, phases,
      lossToVerifiedExternalSettlementMs: performance.now() - lossBegan, totalMs: performance.now() - began,
      restoredDatabase: verified, original: originalResult, sourcePersistenceAtLoss, restoredOperation: operation,
      originalInvocation: invocation, originalJob: job, settlement, staleWorker: stale,
      provider: { physicalPosts, independentGets, authenticatedRequests, records: providerRecords.size,
        receipt: providerRecords.get(fixtureKey) },
      invariants: { exactUncertainStateRestoredToEmptyTarget: true,
        snapshotPredatesProviderAcceptance: lossBoundary === "provider-accepted-before-worker-persistence",
        stoppedBeforeWorkerCouldPersistProviderOutcome: stoppedAtAcceptance,
        duplicateJobBlocked: true, duplicateSemanticEffectBlocked: true,
        uncertainInvocationHistoryPreserved: true, independentReadbackSettledNativeOwner: true,
        originalDeadlinePreserved: settlement.originalDeadline === request.originalDeadline },
      managedSecretPath: "mounted-files fixture credentials in both fresh child runtimes" };
    assert.equal(report.invariants.originalDeadlinePreserved, true);
    await writeFile(join(options.artifactDirectory, "ownership-loss-verification.json"), JSON.stringify(report, null, 2) + "\n");
    return report;
  } finally {
    for (const runtime of [originalRuntime, replacementRuntime]) if (runtime) {
      if (runtime.child.exitCode === null && runtime.child.signalCode === null) {
        const exited = new Promise<void>((yes, no) => {
          const killTimer = setTimeout(() => { runtime.child.kill("SIGKILL"); }, 5_000);
          const finalTimer = setTimeout(() => { clearTimeout(killTimer); no(Error("Owned recovery child did not exit")); }, 10_000);
          runtime.child.once("exit", () => { clearTimeout(killTimer); clearTimeout(finalTimer); yes(); });
        });
        runtime.child.kill("SIGCONT"); runtime.child.kill("SIGTERM"); await exited;
      }
      await writeFile(join(options.artifactDirectory, `${runtime === originalRuntime ? "original" : "replacement"}-ownership-runtime.log`), runtime.logs());
    }
    provider.closeAllConnections(); await new Promise<void>(yes => provider.close(() => yes()));
    await target?.stop(); await rm(root, { recursive: true, force: true });
  }
}

async function childMain(configFile: string) {
  const config = JSON.parse(await readFile(configFile, "utf8")) as FixtureConfig;
  assert.equal(process.env.FINNOR_ENVIRONMENT, "staging");
  assert.equal(new URL(config.endpoint).hostname, "127.0.0.1");
  await ensureSecretsLoaded();
  const secretStatus = secretProviderStatus(); assert.equal(secretStatus.provider, "mounted-files"); assert(secretStatus.loaded);
  assertNotProductionDatabaseTarget(process.env.DATABASE_URL!, "native provider loss fixture");
  const recoveryOwner = recoveryOwnerFromEnvironment(); assert(recoveryOwner);
  const headers = { authorization: `Bearer ${process.env.RECOVERY_PROVIDER_FIXTURE_TOKEN}`, "content-type": "application/json" };
  if (config.mode === "replacement") {
    const original = config.original!;
    const prior = (await getPool().query("SELECT status FROM external_operations WHERE tenant_id=$1 AND id=$2", [config.tenantId, original.operationId])).rows[0];
    assert.equal(prior.status, original.unknownStatus);
    const restoredJob = (await getPool().query(`SELECT status,
      greatest(0,extract(epoch FROM (lease_expires_at-clock_timestamp()))*1000)::int AS lease_ms
      FROM jobs WHERE tenant_id=$1 AND id=$2`, [config.tenantId, original.jobId])).rows[0];
    if (restoredJob.status === "running") {
      // Preserve the native expiry. The test lease is three seconds; no clock,
      // deadline, or stored lease is shortened to manufacture recovery.
      assert(restoredJob.lease_ms <= 3_000);
      if (restoredJob.lease_ms > 0) await new Promise(yes => setTimeout(yes, restoredJob.lease_ms + 10));
      const queue = new JobQueue("ownership-restored-recovery", 3, "INTERACTIVE", { tenantId: config.tenantId, jobId: original.jobId });
      assert.equal(await queue.recoverExpiredRunningJobs(), 1);
    }
    const repeat = await claimOwnedExternalOperation(config.tenantId, { type: "system_job", key: original.ownerKey },
      original.operationKey, config.requestHash, providerName, undefined, undefined, contract);
    assert.equal(repeat.claimed, false, "Restored uncertainty must refuse native blind replay");
    let observed: any;
    const observation = await reconcileRecoveryDispatch(recoveryOwner, original.jobId, async () => {
      const response = await fetch(config.endpoint, { headers }); assert.equal(response.status, 200);
      observed = await response.json(); assert.equal(observed.externalRecordId, config.fixtureKey);
      assert.equal(observed.nativeOperationId, original.operationId); assert.equal(observed.requestHash, config.requestHash);
      assert.deepEqual(observed.request, config.request);
      return { disposition: "observed_complete", sourceSystem: providerName,
        sourceRef: "operation:" + config.fixtureKey, evidence: observed };
    });
    const settled = await reconcileOwnedExternalOperation(config.tenantId, original.operationId, "succeeded", {
      externalRecordId: observed.externalRecordId, providerReceiptId: observed.providerReceiptId,
      observedRequestHash: observed.requestHash, observedRequest: observed.request, source: providerName,
    });
    assert.equal(settled.verificationStatus, "verified");
    process.send?.({ type: "reconciled", result: { nativeOperationId: settled.id, status: settled.status,
      verificationStatus: settled.verificationStatus, observation, originalDeadline: observed.request.originalDeadline,
      secretProvider: secretStatus.provider } });
    await closePool(); process.disconnect?.(); return;
  }
  const idempotencyKey = "ownership-loss-fixture:" + config.fixtureKey;
  await enqueueJob("reconciliation", { tenantId: config.tenantId, ownershipLossFixture: config.fixtureKey,
    originalDeadline: config.request.originalDeadline }, idempotencyKey, undefined, "interactive");
  const jobRow = (await getPool().query("SELECT id FROM jobs WHERE idempotency_key=$1", [idempotencyKey])).rows[0]; assert(jobRow);
  let result: OriginalResult | undefined;
  const command = (type: string) => new Promise<void>(yes => {
    const receive = (input: any) => { if (input?.type === type) { process.off("message", receive); yes(); } };
    process.on("message", receive);
  });
  // Register before provider dispatch: reappearance can arrive while the resumed
  // process is still unwinding the lost response and heartbeat failure.
  const reappeared = command("reappear");
  const queue = new JobQueue("ownership-loss-fixture", 3, "INTERACTIVE", { tenantId: config.tenantId, jobId: jobRow.id });
  // Explicit fixture handler: this is not presented as the production
  // reconciliation business handler. All dispatch/claim/protocol owners are real.
  queue.register("reconciliation", async (_payload, execution) => {
    assert(execution); const operationKey = "fixture-provider-member:" + config.fixtureKey;
    const claim = await claimOwnedExternalOperation(config.tenantId, { type: "system_job", key: execution.jobId },
      operationKey, config.requestHash, providerName, undefined, undefined, contract);
    assert(claim.claimed);
    const context: ProviderInvocationContext = { tenantId: config.tenantId,
      providerOperationAttemptId: claim.providerOperationAttemptId, provider: providerName,
      requestHash: config.requestHash, transportLayer: "http_client" };
    const invocationId = await prepareProviderInvocation(context, 1);
    await markProviderRequestMayHaveLeft(config.tenantId, invocationId);
    if (config.lossBoundary === "provider-accepted-before-worker-persistence") {
      const allowed = command("allow-provider");
      const native = (await getPool().query("SELECT o.status,i.outcome FROM external_operations o JOIN provider_operation_attempts a ON a.external_operation_id=o.id JOIN provider_invocations i ON i.provider_operation_attempt_id=a.id WHERE o.tenant_id=$1 AND o.id=$2 AND i.id=$3", [config.tenantId, claim.operation.id, invocationId])).rows[0];
      process.send?.({ type: "dispatching", result: { jobId: execution.jobId, deliveryId: execution.deliveryAttemptId,
        operationId: claim.operation.id, attemptId: claim.providerOperationAttemptId, invocationId,
        ownerKey: execution.jobId, operationKey, unknownStatus: native.status, invocationOutcome: native.outcome } });
      await allowed;
    }
    await assert.rejects(() => fetch(config.endpoint, { method: "POST", headers,
      body: JSON.stringify({ nativeOperationId: claim.operation.id, requestHash: config.requestHash, request: config.request }) }));
    await recordProviderInvocationFailure(context, invocationId, { kind: "unknown_outcome", message: "Fixture provider accepted but response was lost", definitePreDispatch: false });
    await recordOwnedExternalOperationResult(config.tenantId, claim.operation.id, "unknown", { reason: "response_lost_after_possible_acceptance" }, claim.providerOperationAttemptId);
    const native = (await getPool().query("SELECT o.status,i.outcome FROM external_operations o JOIN provider_operation_attempts a ON a.external_operation_id=o.id JOIN provider_invocations i ON i.provider_operation_attempt_id=a.id WHERE o.tenant_id=$1 AND o.id=$2 AND i.id=$3", [config.tenantId, claim.operation.id, invocationId])).rows[0];
    result = { jobId: execution.jobId, deliveryId: execution.deliveryAttemptId, operationId: claim.operation.id,
      attemptId: claim.providerOperationAttemptId, invocationId, ownerKey: execution.jobId,
      operationKey, unknownStatus: native.status, invocationOutcome: native.outcome };
    throw Error("Fixture native provider outcome requires independent readback");
  }, { ...PRODUCTION_JOB_CONTRACTS.reconciliation, retrySafety: "reconcilable" });
  assert.equal(await queue.tick(), true); assert(result); process.send?.({ type: "unknown", result });
  await reappeared;
  const stale = await claimOwnedExternalOperation(config.tenantId, { type: "system_job", key: result!.jobId },
    result!.operationKey + ":stale-new-dispatch", config.requestHash, providerName, undefined, undefined, contract);
  assert(stale.claimed);
  const context: ProviderInvocationContext = { tenantId: config.tenantId, providerOperationAttemptId: stale.providerOperationAttemptId,
    provider: providerName, requestHash: config.requestHash, transportLayer: "http_client" };
  const invocationId = await prepareProviderInvocation(context, 1);
  await assert.rejects(() => markProviderRequestMayHaveLeft(config.tenantId, invocationId), /RECOVERY_OWNER_REVOKED/);
  await recordProviderInvocationFailure(context, invocationId, { kind: "conflict", message: "Stale recovery owner refused before dispatch", definitePreDispatch: true });
  process.send?.({ type: "stale-refused", result: { refusedAtNativeProviderMarker: true,
    oldEpoch: recoveryOwner.epoch, nativeStaleOperationId: stale.operation.id,
    oldProcessResumed: true, additionalPostAttempted: false } });
  await closePool(); process.disconnect?.();
}

if (process.argv[2] === "--fixture-child") {
  childMain(resolve(process.argv[3]!)).catch(async error => {
    process.send?.({ type: "failed", error: redact(String(error)) });
    await closePool().catch(() => undefined); process.exitCode = 1; process.disconnect?.();
  });
}

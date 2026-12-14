/** Full data-loss rehearsal. Run from finnor-os through
 * scripts/restore-drill-from-backup.ts --disposable --output <directory>.
 * All mutable services and credentials are owned loopback fixtures. */
import { strict as assert } from "node:assert";
import { createHash, generateKeyPairSync, randomUUID } from "node:crypto";
import { execFileSync, spawn } from "node:child_process";
import { mkdir, mkdtemp, readFile, writeFile, rename, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { gzipSync } from "node:zlib";
import pg from "pg";
import { closePool, transitionWork } from "@finnor/db";
import { ensureSecretsLoaded } from "@finnor/security";
import { migrate } from "../../packages/db/migrate";
import { dumpAllTables, restoreAllTables, verifyRestoredDatabase } from "../../packages/db/backup";
import { initializeRecoveryAuthority, activateRecoveryOwner, assertRecoveryOwner, recoveryDigest, openRecoveryTraffic, provisionRecoveryWorkerRole } from "../../packages/db/recovery-authority";
import { signRecoveryBundle, verifyRecoveryBundle, type RecoveryBundleSources } from "../../packages/db/recovery-manifest";
import { localManagedSecrets } from "../v2/local-managed-secrets.mjs";
import { disposablePostgres, REPLACEMENT_RESOURCES, restoreDatabaseImage } from "./disposable-postgres.mjs";
import { seedRecoveryEmployeeFixture, createRecoveryIdentityProvider, createRecoveryFrontendBuild } from "./employee-verification.mjs";
import { seedRecoveryJobs } from "./worker-verification.mjs";
import { recoveryReceiptFixture } from "./protected-receipts.mjs";
import { rehearseOwnershipLoss } from "./ownership-loss-verification.mjs";

const args = process.argv.slice(2);
const argument = (name: string, fallback: string) => { const index = args.indexOf(name); return index < 0 ? fallback : args[index + 1] ?? fallback; };
const output = resolve(argument("--output", "docs/recovery/evidence/local"));
const samples = Number(argument("--samples", "20"));
assert(Number.isInteger(samples) && samples >= 1 && samples <= 100, "Use 1..100 declared repetitions");
const browserRequested = !args.includes("--routes-only");
await mkdir(output, { recursive: true });
const root = await mkdtemp(join(tmpdir(), "finnor-recovery-"));
const revision = execFileSync("git", ["rev-parse", "HEAD"], { encoding: "utf8" }).trim();
const sha256 = (value: string | Uint8Array) => createHash("sha256").update(value).digest("hex");
async function sourceProvenance() {
  const repo = resolve("..");
  const paths = execFileSync("git", ["ls-files", "-z", "--cached", "--others", "--exclude-standard"], { cwd: repo, encoding: "utf8", maxBuffer: 16 * 1024 * 1024 }).split("\0")
    .filter(path => /^(finnor-os\/(apps|packages|scripts)\/|src\/|app\/|infra\/deployment\/production.contract.json$|(?:finnor-os\/)?(?:package[^/]*\.json|tsconfig[^/]*\.json)$|next.config\.)/.test(path))
    .filter(path => !path.includes("node_modules/")).sort();
  const files = [];
  for (const path of paths) files.push({ path, sha256: sha256(await readFile(join(repo, path))) });
  return { sha256: recoveryDigest(files), files };
}
const sourceContent = await sourceProvenance();
const report: any = { schema: "finnor.recovery.loss-rehearsal.v1", status: "RUNNING", startedAt: new Date().toISOString(),
  revision, patchSha256: sha256(execFileSync("git", ["diff", "--binary", "HEAD"])), node: process.version,
  sourceContentSha256: sourceContent.sha256,
  qualification: "DISPOSABLE_REAL_POSTGRES_REAL_ROUTES_REAL_QUEUE_LOCAL_IDP_SECRET_PROVIDER_AND_RECEIPT_WITNESS_PROTOCOLS",
  resources: REPLACEMENT_RESOURCES, resourceQualification: "IDENTICAL_POSTGRES_LIMITS_FOUR_FRESH_CLASS_PROCESSES_ONE_FIXTURE_HANDLER_PER_CLASS_FRESH_API_NEXT_BROWSER_SHARED_HOST_NO_RESERVED_CPU_OR_RAM_QUOTAS", samplesPerMethod: samples, pairs: [], trials: [], faults: [],
  sourceSystems: [
    { name: "application-postgres", recovery: "one exact MVCC snapshot: schema lineage, rights, Work, artifact bytes, jobs, effect metadata" },
    { name: "receipt-ledger", recovery: "exact signed journal/head and encrypted content; verified by the actual ledger" },
    { name: "managed-secrets", recovery: "ordinary AWS SDK secret bootstrap with fixture credentials; not embedded in database backup" },
    { name: "monotonic-witness", recovery: "independent retained witness; fail closed if unavailable" },
    { name: "dispatch-authority", recovery: "independent durable epochs and reservations; never rolled back with application data" },
    { name: "identity-provider", recovery: "disposable Supabase protocol identity inventory; real hosted IdP disaster restoration unverified" },
  ],
  target100x: { status: "UNPROVEN", endpoint: "declared loss to verified browser operation and governed Work across all configured worker classes" },
};
let saving = Promise.resolve();
const save = () => { const bytes = JSON.stringify(report, null, 2) + "\n"; saving = saving.then(() => writeFile(join(output, "recovery-report.json"), bytes, { mode: 0o600 })); return saving; };
const clusters: Awaited<ReturnType<typeof disposablePostgres>>[] = [];
let receipts: Awaited<ReturnType<typeof recoveryReceiptFixture>> | undefined;
let activeSecrets: Awaited<ReturnType<typeof localManagedSecrets>> | undefined;
let identityProvider: Awaited<ReturnType<typeof createRecoveryIdentityProvider>> | undefined;
async function newCluster(name: string, initialize = true) { const cluster = await disposablePostgres(root, name, initialize); clusters.push(cluster); return cluster; }
async function configureRoles(url: string) {
  const client = new pg.Client({ connectionString: url }); await client.connect();
  try { await client.query("ALTER ROLE finnor_app LOGIN PASSWORD 'local-recovery-disposable-only'; ALTER ROLE finnor_worker LOGIN PASSWORD 'local-recovery-disposable-only'"); }
  finally { await client.end(); }
}
async function runtimeRolePosture(url: string) {
  const client = new pg.Client({ connectionString: url }); await client.connect();
  try {
    const roles = (await client.query("SELECT rolname,rolsuper,rolinherit,rolcreaterole,rolcreatedb,rolcanlogin,rolreplication,rolbypassrls,rolconnlimit,rolconfig FROM pg_roles WHERE rolname IN ('finnor_app','finnor_worker') ORDER BY rolname")).rows;
    assert.equal(roles.length, 2);
    for (const role of roles) { assert(role.rolcanlogin); for (const key of ["rolsuper","rolcreaterole","rolcreatedb","rolreplication","rolbypassrls"]) assert.equal(role[key], false, role.rolname + " must retain restricted " + key); }
    const memberships = (await client.query("SELECT role.rolname AS role,member.rolname AS member,m.admin_option,m.inherit_option,m.set_option FROM pg_auth_members m JOIN pg_roles role ON role.oid=m.roleid JOIN pg_roles member ON member.oid=m.member WHERE member.rolname IN ('finnor_app','finnor_worker') ORDER BY role.rolname,member.rolname")).rows;
    return { roles, memberships, qualification: "EXPLICIT_INSTALLATION_ROLE_PROVISIONING_AND_LIVE_POSTURE_CHECK_GLOBAL_ROLES_ARE_NOT_RECONSTRUCTED_BY_APPLICATION_LOGICAL_DUMP" };
  } finally { await client.end(); }
}
async function childRuntime(input: any, environment: Record<string, string>,
  onVerified?: (result: any, live: { frontendOrigin: string; trafficOrigin: string }, admit: () => Promise<void>) => Promise<any>, timeoutMs = 300000) {
  const config = join(root, "runtime-" + randomUUID() + ".json"); await writeFile(config, JSON.stringify(input), { mode: 0o600 });
  await new Promise<void>((yes, no) => {
    const childEnvironment: NodeJS.ProcessEnv = { ...process.env, ...environment, NODE_ENV: "production", SECRET_REFRESH_MS: "300000" };
    for (const name of Object.keys(JSON.parse(childEnvironment.FINNOR_SECRET_IDS ?? "{}"))) delete childEnvironment[name];
    for (const name of ["AWS_SESSION_TOKEN", "AWS_PROFILE", "AWS_DEFAULT_PROFILE", "AWS_CONTAINER_CREDENTIALS_RELATIVE_URI", "AWS_CONTAINER_CREDENTIALS_FULL_URI", "AWS_WEB_IDENTITY_TOKEN_FILE", "AWS_ROLE_ARN", "AUTH_DEV_BYPASS"]) delete childEnvironment[name];
    const child = spawn(process.execPath, ["--import=tsx", resolve("scripts/recovery/replacement-runtime.mts"), config],
      { env: childEnvironment, detached: process.platform !== "win32", stdio: ["ignore", "pipe", "pipe", "ipc"] });
    const signalOwned = (signal: NodeJS.Signals) => { try { if (process.platform !== "win32" && child.pid) process.kill(-child.pid, signal); else child.kill(signal); } catch (error: any) { if (error?.code !== "ESRCH") throw error; } };
    let logs = "", timedOut = false, handshakeFailure: unknown, force: ReturnType<typeof setTimeout> | undefined;
    const timer = setTimeout(() => { timedOut = true; signalOwned("SIGTERM"); force = setTimeout(() => signalOwned("SIGKILL"), 5000); }, timeoutMs);
    child.on("message", async (message: any) => {
      if (message?.type !== "VERIFIED") return;
      try {
        assert(onVerified, "A verified runtime needs an admission controller");
        const admit = () => new Promise<void>((yes, no) => {
          const clear = () => { clearTimeout(deadline); child.off("message", receive); child.off("exit", exited); };
          const receive = (reply: any) => { if (reply?.type === "INGRESS_OPENED") { clear(); yes(); } };
          const exited = () => { clear(); no(Error("Replacement exited during traffic admission")); };
          const deadline = setTimeout(() => { clear(); no(Error("Replacement ingress did not open")); }, 15000);
          child.on("message", receive); child.once("exit", exited); child.send?.({ type: "ADMIT" });
        });
        const trafficVerification = await onVerified(message.result, message.live, admit);
        child.send?.({ type: "CLEANUP", trafficVerification });
      } catch (error) { handshakeFailure = error; if (child.connected) child.send?.({ type: "REJECT" }); else signalOwned("SIGTERM"); }
    });
    for (const stream of [child.stdout!, child.stderr!]) stream.on("data", chunk => { if (logs.length < 2000000) logs += chunk; });
    child.once("error", error => { clearTimeout(timer); if (force) clearTimeout(force); no(error); }); child.once("exit", async code => {
      clearTimeout(timer); if (force) clearTimeout(force); signalOwned("SIGKILL");
      const safeLog = logs.replace(/postgres(?:ql)?:\/\/[^@\s]+@/g, "postgres://[REDACTED]@").replace(/Bearer\s+[A-Za-z0-9._-]+/gi, "Bearer [REDACTED]");
      try { await writeFile(input.resultFile + ".log", safeLog); if (handshakeFailure) no(handshakeFailure); else code === 0 && !timedOut ? yes() : no(Error((timedOut ? "Replacement runtime timed out: " : "Replacement runtime failed: ") + safeLog.slice(-5000))); } catch (error) { no(error); }
    });
  });
  return JSON.parse(await readFile(input.resultFile, "utf8"));
}
const percentile = (values: number[], p: number) => { const sorted = [...values].sort((a, b) => a - b); return sorted[Math.max(0, Math.ceil(sorted.length * p) - 1)]!; };

try {
  Object.assign(process.env, { NODE_ENV: "test", FINNOR_ENVIRONMENT: "staging", FINNOR_TEST_MANAGED_EXTENSIONS: "omit", SECRETS_PROVIDER: "env",
    FINNOR_COMMIT_SHA: revision, FINNOR_BUILD_ID: "finnor-" + revision.slice(0, 12), FINNOR_VERSION: "0.1.0+" + revision.slice(0, 12), FINNOR_RELEASE_SOURCE: "disposable-recovery-rehearsal" });
  for (const key of Object.keys(process.env)) if (key.startsWith("FINNOR_RECOVERY_") || key === "AUTH_DEV_BYPASS") delete process.env[key];
  console.log("RECOVERY preparing source and independent authority");
  const source = await newCluster("source"), authority = await newCluster("authority");
  await source.start(); await source.createDatabase(); await authority.start(); await authority.createDatabase("authority");
  await migrate(source.url()); await configureRoles(source.url()); await initializeRecoveryAuthority(authority.url("authority"));
  const originalRuntimeRoles = await runtimeRolePosture(source.url()); report.originalRuntimeRoles = originalRuntimeRoles;
  const employee = await seedRecoveryEmployeeFixture({ adminUrl: source.url(), appUrl: source.url("finnor", "finnor_app") });
  const jobs = await seedRecoveryJobs(source.url(), employee, revision);
  const deployment = JSON.parse(await readFile(resolve("../infra/deployment/production.contract.json"), "utf8"));
  assert.deepEqual(jobs.jobs.map(job => job.workloadClass).sort(), Object.keys(deployment.topology.computePlane.classes).sort(), "Every configured worker class must be exercised");
  identityProvider = await createRecoveryIdentityProvider(employee);
  const originalSession = await identityProvider.captureOriginalSession();
  const { token: originalSessionToken, ...originalSessionEvidence } = originalSession;
  report.identityProvider = { ...identityProvider.manifest, originalSession: originalSessionEvidence };
  if (browserRequested) {
    console.log("RECOVERY building the common production frontend before loss");
    report.frontendPreparation = await createRecoveryFrontendBuild({ repoRoot: resolve(".."), authOrigin: identityProvider.origin, outputDirectory: output });
  }
  receipts = await recoveryReceiptFixture(root, employee.tenantId, employee.employeeId);
  activeSecrets = await localManagedSecrets(receipts.secretValues);
  Object.assign(process.env, activeSecrets.environment, { SECRET_REFRESH_MS: "0" });
  await ensureSecretsLoaded();
  const immutableSecretVersions = [...activeSecrets.observedVersions];
  assert.equal(immutableSecretVersions.length, Object.keys(receipts.secretValues).length);
  report.sourceManagedSecretReads = immutableSecretVersions;
  await activeSecrets.close(); activeSecrets = undefined; process.env.SECRETS_PROVIDER = "env";
  process.env.DATABASE_URL = source.url();
  await transitionWork(employee.tenantId, employee.workId, "received", "recovery_receipts_bound", {
    ledgerCheckpoint: receipts.manifest.checkpoint.checkpointDigest,
    references: receipts.manifest.references.map((ref: any) => ({ id: ref.id, digest: ref.contentDigest, receiptDigest: recoveryDigest(ref.receipt) })),
  }, { expectedStatus: "received", expectedWorkInputId: employee.workInputId });
  await closePool();
  const observer = new pg.Client({ connectionString: source.url() }); await observer.connect();
  const baselineProbes: number[] = [];
  for (let n = 0; n < 100; n++) { const start = performance.now(); await observer.query("SELECT count(*) FROM finnor_os.works"); baselineProbes.push(performance.now() - start); }
  const beforeWal = (await observer.query("SELECT pg_current_wal_lsn()::text lsn")).rows[0].lsn;
  const backupStart = performance.now(), cpuStart = process.cpuUsage(), probes: number[] = [];
  let probing = true;
  const probe = (async () => { while (probing) { const start = performance.now(); await observer.query("SELECT count(*) FROM finnor_os.works"); probes.push(performance.now() - start); await new Promise(yes => setTimeout(yes, 5)); } })();
  const dump = await dumpAllTables(source.url());
  const snapshotUsers = dump.tables.users ?? assert.fail("The selected recovery point is missing employee identities");
  probing = false; await probe;
  const dumpElapsedMs = performance.now() - backupStart, cpu = process.cpuUsage(cpuStart), json = JSON.stringify(dump), compressed = gzipSync(json);
  const walBytes = (await observer.query("SELECT pg_wal_lsn_diff(pg_current_wal_lsn(),$1::pg_lsn)::text bytes", [beforeWal])).rows[0].bytes;
  await observer.end(); await writeFile(join(root, "database.json.gz"), compressed, { mode: 0o600 });
  report.backup = { logicalCaptureMs: dumpElapsedMs, logicalBytes: Buffer.byteLength(json), compressedBytes: compressed.length, cpuUserMicros: cpu.user, cpuSystemMicros: cpu.system, observedWalBytes: walBytes,
    concurrentReadProbe: { count: probes.length, p95Ms: percentile(probes, .95), baselineCount: baselineProbes.length, baselineP95Ms: percentile(baselineProbes, .95), p95Ratio: percentile(probes,.95) / percentile(baselineProbes,.95), qualification: "READ_PROBE_DURING_BACKUP_NOT_PRODUCTION_WRITE_OVERHEAD" }, recoveryPoint: dump.recoveryPoint, dumpSha256: dump.sha256 };
  report.reconciliation = { allTables: Object.keys(dump.tables).length, allRows: Object.values(dump.tables).reduce((sum, rows) => sum + rows.length, 0), tableIntegrity: dump.tableIntegrity,
    artifactVersions: employee.artifacts, originalWork: { id: employee.workId, deadlineAt: employee.deadlineAt }, receipts: receipts.manifest, acknowledgedAfterCut: [], unacknowledgedDuringLoss: [] };
  await save();
  console.log("RECOVERY preparing an offline image from the exact logical recovery point");
  const preparationStart = performance.now(), imageCluster = await newCluster("image-builder");
  await imageCluster.start(); await imageCluster.createDatabase(); await migrate(imageCluster.url()); await configureRoles(imageCluster.url());
  await restoreAllTables(imageCluster.url(), dump); await verifyRestoredDatabase(imageCluster.url(), dump);
  await imageCluster.stop(); const image = await imageCluster.seal(dump.sha256);
  report.backup.imagePreparationMs = performance.now() - preparationStart; report.backup.imageBytes = image.totalBytes; report.backup.imageFiles = image.files.length;
  report.backup.imageQualification = "OFFLINE_WHOLE_CLUSTER_FROM_VERIFIED_LOGICAL_RESTORE_SAME_POSTGRES_BINARY_NOT_MANAGED_SUPABASE_PITR";
  report.backup.postgresVersion = image.postgresVersion; report.backup.postgresBinarySha256 = image.postgresBinarySha256;
  const authorityConnection = new pg.Client({ connectionString: authority.url("authority") }); await authorityConnection.connect();
  const authoritySystemIdentifier = (await authorityConnection.query("SELECT system_identifier::text FROM pg_control_system()")).rows[0].system_identifier; await authorityConnection.end();
  const signingKey = generateKeyPairSync("ed25519"), backupId = randomUUID();
  const bundleSources: RecoveryBundleSources = { dump, preparedImage: image, protectedReceipts: receipts.manifest, receiptFiles: receipts.receiptFiles, externalArtifacts: [],
    secretVersions: immutableSecretVersions,
    identityProvider: identityProvider.manifest, dispatchAuthority: { authorityId: "independent-recovery-authority", systemIdentifier: authoritySystemIdentifier, retention: "independent-not-restored" } };
  const signedBundle = signRecoveryBundle({ backupId, release: { commit: revision, patchSha256: sourceContent.sha256 } }, bundleSources, signingKey.privateKey);
  const trust = { publicKey: signingKey.publicKey, expectedBackupId: backupId, expectedRelease: { commit: revision, patchSha256: sourceContent.sha256 } };
  report.bundle = verifyRecoveryBundle(signedBundle, trust, bundleSources);
  await writeFile(join(output, "signed-recovery-manifest.json"), JSON.stringify(signedBundle, null, 2) + "\n");
  await writeFile(join(output, "backup-signer-public.pem"), signingKey.publicKey.export({ type: "spki", format: "pem" }));
  await writeFile(join(output, "source-content-manifest.json"), JSON.stringify(sourceContent, null, 2) + "\n");
  for (const name of ["signature", "receipt", "identity", "secret", "authority"] as const) {
    const envelope = structuredClone(signedBundle), sources = { ...bundleSources };
    if (name === "signature") envelope.signature = "A".repeat(86) + "==";
    if (name === "receipt") sources.receiptFiles = [];
    if (name === "identity") sources.identityProvider = { ...bundleSources.identityProvider, identities: [] };
    if (name === "secret") sources.secretVersions = [];
    if (name === "authority") sources.dispatchAuthority = { ...bundleSources.dispatchAuthority, systemIdentifier: "wrong-surviving-authority" };
    assert.throws(() => verifyRecoveryBundle(envelope, trust, sources));
    report.faults.push({ scenario: "missing-or-corrupt-" + name, status: "PASS", result: "BUNDLE_REFUSED_BEFORE_TARGET_MUTATION" });
  }
  const corruptArchive = join(root, "corrupt-image-source"), firstImageFile = image.files[0]!;
  const corruptFile = join(corruptArchive, firstImageFile.path);
  await mkdir(dirname(corruptFile), { recursive: true });
  const corruptBytes = Buffer.from(await readFile(join(imageCluster.data, firstImageFile.path)));
  assert(corruptBytes.length > 0); corruptBytes[0] = corruptBytes[0]! ^ 1; await writeFile(corruptFile, corruptBytes);
  await assert.rejects(() => restoreDatabaseImage(corruptArchive, join(root, "corrupt-image-target"), image), /Recovery image checksum/);
  report.faults.push({ scenario: "corrupt-prepared-image-byte", status: "PASS", result: "COPY_CHECKSUM_REFUSED_BEFORE_POSTGRES_START", file: firstImageFile.path });
  // Acknowledged post-cut data is explicitly retained on the independent
  // original; it is never silently presented as recovered through the old cut.
  const postCut = new pg.Client({ connectionString: source.url() }); await postCut.connect();
  const acceptedAfter = employee.deniedEmployeeId, interrupted = employee.foreignEmployeeId;
  await postCut.query("UPDATE finnor_os.users SET display_name='Acknowledged after selected recovery point' WHERE id=$1", [acceptedAfter]);
  await postCut.end();
  report.reconciliation.acknowledgedAfterCut.push({ table: "users", id: acceptedAfter, field: "display_name", value: "Acknowledged after selected recovery point", acknowledgedAt: new Date().toISOString(), disposition: "OUTSIDE_RECOVERY_POINT_REQUIRES_SOURCE_LOG_OR_CLIENT_RECONCILIATION_NOT_SILENTLY_REPLAYED" });
  report.reconciliation.acknowledgedThroughCut = {
    qualification: "ALL_CURRENT_DATABASE_VALUES_PLUS_INDEPENDENTLY_RECORDED_FIXTURE_ACKNOWLEDGEMENTS_NOT_AN_UNOBSERVED_PRODUCTION_CLIENT_HISTORY",
    work: { id: employee.workId, workInputId: employee.workInputId, instructionId: employee.instructionId, deadlineAt: employee.deadlineAt },
    artifactVersions: employee.artifacts, pendingJobs: jobs.jobs, protectedReceiptIds: receipts.manifest.references.map(ref => ref.id),
  };
  await save();

  async function runTrial(sample: number, method: string, original: Awaited<ReturnType<typeof activateRecoveryOwner>>, began: number, pair: any) {
    const id = method + "-" + String(sample + 1).padStart(2, "0"), resultFile = join(output, id + ".json");
    const trial: any = { id, sample: sample + 1, method, status: "RUNNING", lossDeclaredAt: pair.lossDeclaredAt,
      recoveryPointAgeMs: pair.recoveryPointAgeMs, dumpSha256: dump.sha256, resources: REPLACEMENT_RESOURCES, phases: {} };
    report.trials.push(trial);
    let target: Awaited<ReturnType<typeof disposablePostgres>> | undefined;
    let secrets: Awaited<ReturnType<typeof localManagedSecrets>> | undefined;
    try {
      let phase = performance.now();
      trial.bundle = verifyRecoveryBundle(signedBundle, trust, bundleSources);
      const liveAuthority = new pg.Client({ connectionString: authority.url("authority") }); await liveAuthority.connect();
      try { assert.equal((await liveAuthority.query("SELECT system_identifier::text FROM pg_control_system()")).rows[0].system_identifier,
        bundleSources.dispatchAuthority.systemIdentifier, "Surviving dispatch authority identity differs from the pinned source"); }
      finally { await liveAuthority.end(); }
      trial.phases.sourceVerificationMs = performance.now() - phase;
      phase = performance.now();
      const owner = await activateRecoveryOwner(authority.url("authority"), original.domainId, "replacement", original.epoch);
      const runtimeOwner = await provisionRecoveryWorkerRole(authority.url("authority"), owner, "runtime_" + randomUUID().replaceAll("-", ""), "disposable-runtime-" + randomUUID());
      await assert.rejects(() => assertRecoveryOwner(original), /RECOVERY_OWNER_REVOKED/);
      trial.phases.fenceMs = performance.now() - phase;
      phase = performance.now(); target = await newCluster(id, method !== "prepared-image");
      if (method === "prepared-image") await restoreDatabaseImage(imageCluster.data, target.data, image);
      await target.start(); trial.phases.emptyTargetProvisionMs = performance.now() - phase;
      phase = performance.now();
      if (method !== "prepared-image") { await target.createDatabase(); await migrate(target.url()); await configureRoles(target.url()); await restoreAllTables(target.url(), dump); }
      trial.phases.schemaAndDataRestoreMs = performance.now() - phase;
      phase = performance.now(); trial.database = await verifyRestoredDatabase(target.url(), dump); trial.phases.independentDatabaseVerificationMs = performance.now() - phase;
      trial.runtimeRoles = await runtimeRolePosture(target.url()); assert.deepEqual(trial.runtimeRoles, originalRuntimeRoles);
      const readback = new pg.Client({ connectionString: target.url() }); await readback.connect();
      try {
        const rows = (await readback.query("SELECT id,display_name FROM finnor_os.users WHERE id=ANY($1::uuid[])", [[acceptedAfter, interrupted]])).rows;
        assert.equal(rows.length, 2);
        for (const row of rows) assert.equal(row.display_name, snapshotUsers.find(user => user.id === row.id)!.display_name);
      } finally { await readback.end(); }
      phase = performance.now();
      secrets = await localManagedSecrets({ DATABASE_URL: target.url("finnor", "finnor_app"), RECOVERY_WORKER_DATABASE_URL: target.url("finnor", "finnor_worker"), SUPABASE_SERVICE_ROLE_KEY: "disposable-fixture-public-key",
        FINNOR_RECOVERY_AUTHORITY_DATABASE_URL: runtimeOwner.databaseUrl, ...receipts!.secretValues });
      for (const ref of bundleSources.secretVersions) assert.equal(secrets.versions[ref.name], ref.versionId);
      let readyAt: number | undefined;
      trial.runtime = await childRuntime({ adminUrl: target.url(), workerUrl: target.url("finnor", "finnor_worker"), appUrl: target.url("finnor", "finnor_app"),
        employee, jobs, resultFile, browser: browserRequested, outputDirectory: join(output, id + "-browser"),
        receiptRestore: receipts!.restoreInput, receiptManifest: receipts!.manifest, receiptDirectory: join(target.directory, "receipts"),
        identityProviderOrigin: identityProvider!.origin, originalSessionToken },
        { ...secrets.environment, FINNOR_RECOVERY_FENCE_REQUIRED: "1", FINNOR_RECOVERY_DOMAIN_ID: owner.domainId, FINNOR_RECOVERY_STACK_ID: owner.stackId, FINNOR_RECOVERY_EPOCH: owner.epoch },
        async (runtime, live, admit) => {
          trial.runtime = runtime; trial.receipts = runtime.receipts;
          if (browserRequested) {
            assert.equal(runtime.browser.status, "PASS");
            assert.deepEqual(runtime.browser.productionBuild.artifact, report.frontendPreparation.artifact);
            assert.equal(runtime.browser.productionBuild.buildId, report.frontendPreparation.buildId);
          }
          trial.managedSecretReads = [...new Set(secrets!.observed)].sort();
          trial.managedSecretVersionObservations = secrets!.observedVersions;
          assert.deepEqual(trial.managedSecretReads, Object.keys(secrets!.versions).sort());
          trial.replacementSecretVersions = Object.keys(secrets!.versions).sort().map(name => ({ name, versionId: secrets!.versions[name],
            classification: Object.hasOwn(receipts!.secretValues, name) ? "RESTORED_IMMUTABLE_CREDENTIAL" : "REPLACEMENT_CONNECTION_CONFIGURATION" }));
          const path = (browserRequested ? "/api/centropy/works/" : "/api/works/") + employee.workId;
          const headers = { authorization: "Bearer " + originalSessionToken };
          const closed = await fetch(live.trafficOrigin + path, { headers, signal: AbortSignal.timeout(5000) });
          assert.equal(closed.status, 503); await closed.arrayBuffer();
          trial.readinessEvidence = { schema: "finnor.recovery.readiness.v1", bundle: trial.bundle, database: trial.database, runtimeRoles: trial.runtimeRoles,
            receipts: runtime.receipts, runtime: structuredClone(runtime), dumpSha256: dump.sha256 };
          const readinessDigest = recoveryDigest(trial.readinessEvidence);
          await openRecoveryTraffic(owner, readinessDigest); await admit();
          const opened = await fetch(live.trafficOrigin + path, { headers, signal: AbortSignal.timeout(15000) });
          assert.equal(opened.status, 200); const work = await opened.json(); assert.equal(work.work.work.id, employee.workId);
          assert.equal(work.work.work.authorityContext.deadlineAt, employee.deadlineAt);
          const anonymous = await fetch(live.trafficOrigin + path, { signal: AbortSignal.timeout(5000) });
          assert.equal(anonymous.status, 401); await anonymous.arrayBuffer();
          readyAt = performance.now(); trial.elapsedMs = readyAt - began; trial.status = "PASS";
          trial.traffic = { readinessRecordedAfterVerification: true, readinessDigest, fixtureOnly: true,
            closedIngressStatus: 503, authenticatedWorkThroughOpenedIngressStatus: 200, unauthenticatedIngressStatus: 401,
            servingProcessesAliveAtVerifiedEndpoint: true, qualification: "ACTUAL_LOOPBACK_INGRESS_GATE_AND_PROXY_PROBE_NOT_PRODUCTION_LOAD_BALANCER_SWITCH" };
          return trial.traffic;
        });
      assert(readyAt !== undefined, "Replacement never reached verified live operation");
      assert.equal(trial.runtime.trafficVerification.fourWorkerProcessesAliveAfterTrafficProbe, true);
      assert.equal(trial.runtime.workers.cleanup.status, "PASS");
      trial.phases.freshSecretsReceiptsRuntimeAndEmployeeMs = readyAt - phase;
      trial.cleanupAfterVerifiedOperationMs = performance.now() - readyAt;
      console.log("RECOVERY", id, "PASS", Math.round(trial.elapsedMs), "ms");
    } catch (error) {
      trial.status = "FAIL"; trial.elapsedMs = performance.now() - began; trial.error = String(error); report.status = "FAIL"; await save(); throw error;
    } finally { await secrets?.close(); await target?.stop(); await save(); }
    return target!.directory;
  }

  for (let sample = 0; sample < samples; sample++) {
    const methods = sample % 2 === 0 ? ["logical", "prepared-image"] : ["prepared-image", "logical"];
    const originals = new Map<string, Awaited<ReturnType<typeof activateRecoveryOwner>>>();
    // Ownership already exists while the original database is alive.
    for (const method of methods) {
      const original = await activateRecoveryOwner(authority.url("authority"), "recovery-" + randomUUID(), "original", null);
      const restricted = await provisionRecoveryWorkerRole(authority.url("authority"), original, "original_" + randomUUID().replaceAll("-", ""), "disposable-original-" + randomUUID());
      await assertRecoveryOwner(restricted); originals.set(method, restricted);
    }
    const inflight = new pg.Client({ connectionString: source.url() }); inflight.on("error", () => undefined); await inflight.connect();
    await inflight.query("BEGIN"); await inflight.query("UPDATE finnor_os.users SET display_name='Uncommitted during loss' WHERE id=$1", [interrupted]);
    const began = performance.now(), lossDeclaredAt = new Date().toISOString();
    const pair = { sample: sample + 1, lossDeclaredAt, recoveryPointAgeMs: Date.parse(lossDeclaredAt) - Date.parse(dump.recoveryPoint.capturedAt), launchOrder: methods,
      concurrency: "TWO_EQUAL_CONFIGURED_REPLACEMENTS_SHARED_HOST", status: "RUNNING" };
    report.pairs.push(pair);
    if (sample === 0) { report.lossDeclaredAt = lossDeclaredAt; report.recoveryPointAgeMs = pair.recoveryPointAgeMs; }
    await source.stop(true); await inflight.end().catch(() => undefined);
    report.reconciliation.unacknowledgedDuringLoss.push({ sample: sample + 1, table: "users", id: interrupted, field: "display_name", acknowledged: false, expected: "ORIGINAL_VALUE" });
    // Both clocks begin at the SAME actual loss declaration, before crash
    // completion. Neither arm receives an older checkpoint or a warmed target.
    const results = await Promise.allSettled(methods.map(method => runTrial(sample, method, originals.get(method)!, began, pair)));
    pair.status = results.every(result => result.status === "fulfilled") ? "PASS" : "FAIL";
    for (const result of results) if (result.status === "rejected") throw result.reason;
    // Cleanup only after BOTH measured endpoints and serving-process teardowns
    // have finished. Retaining forty whole clusters would distort disk pressure.
    for (const result of results) if (result.status === "fulfilled") await rm(result.value, { recursive: true, force: false });
    await source.start(); // Real original-database reappearance.
    const reappeared = new pg.Client({ connectionString: source.url() }); await reappeared.connect();
    try {
      const rows = (await reappeared.query("SELECT id,display_name FROM finnor_os.users WHERE id=ANY($1::uuid[])", [[acceptedAfter, interrupted]])).rows;
      assert.equal(rows.find(row => row.id === acceptedAfter).display_name, "Acknowledged after selected recovery point");
      assert.equal(rows.find(row => row.id === interrupted).display_name, snapshotUsers.find(row => row.id === interrupted)!.display_name);
      for (const original of originals.values()) await assert.rejects(() => assertRecoveryOwner(original), /RECOVERY_OWNER_REVOKED/);
    } finally { await reappeared.end(); }
    report.faults.push({ scenario: "loss-during-write-and-original-database-reappearance", sample: sample + 1, injection: "SIGQUIT_WITH_OPEN_TRANSACTION", status: "PASS",
      acknowledgedPostCutRetainedOnOriginal: true, uncommittedWriteRolledBack: true, originalFixedCredentialsRejected: true,
      qualification: "ORIGINAL_DATABASE_AND_CREDENTIAL_REAPPEARANCE_WORKER_PROCESS_EFFECT_CASE_IS_SEPARATE" });
    await save();
  }

  // A separate fault episode, outside the paired estimator. Retain the
  // attempt and start its clock before stopping the source or testing the image.
  // A missing standby permits a verified logical restore, never a partial copy.
  if (args.includes("--standby-down")) {
    const primary = await activateRecoveryOwner(authority.url("authority"), "recovery-" + randomUUID(), "original", null);
    const original = await provisionRecoveryWorkerRole(authority.url("authority"), primary,
      "original_" + randomUUID().replaceAll("-", ""), "disposable-original-" + randomUUID());
    const offline = join(root, "offline-image");
    const began = performance.now(), lossDeclaredAt = new Date().toISOString();
    await source.stop(true);
    await rename(imageCluster.data, offline);
    try {
      await assert.rejects(() => restoreDatabaseImage(imageCluster.data, join(root, "absent-standby"), image),
        (error: NodeJS.ErrnoException) => error.code === "ENOENT" && Boolean(error.path?.startsWith(imageCluster.data + "/")));
      const failedProbeMs = performance.now() - began;
      const restored = await runTrial(0, "standby-down", original, began, {
        lossDeclaredAt, recoveryPointAgeMs: Date.parse(lossDeclaredAt) - Date.parse(dump.recoveryPoint.capturedAt),
      });
      await assert.rejects(() => assertRecoveryOwner(original), /RECOVERY_OWNER_REVOKED/);
      report.faults.push({ scenario: "standby-down", status: "PASS", failedProbeMs, trial: "standby-down-01",
        recovery: "VERIFIED_LOGICAL_RESTORE_WITH_ORIGINAL_CLOCK" });
      await rm(restored, { recursive: true, force: false });
    } finally { await rename(offline, imageCluster.data); await source.start(); }
    await save();
  }
  // Exercise a backend death after real inserts have begun, prove transaction
  // rollback against the target's previous state, then retry from that state.
  console.log("RECOVERY injecting loss during restore");
  const interruptedTarget = await newCluster("interrupted-restore"); await interruptedTarget.start(); await interruptedTarget.createDatabase();
  await migrate(interruptedTarget.url()); await configureRoles(interruptedTarget.url());
  const previousTarget = await dumpAllTables(interruptedTarget.url());
  const monitor = new pg.Client({ connectionString: interruptedTarget.url() }); await monitor.connect();
  let interruptedPid: number | undefined, restoreFinished = false;
  const interruptedRestore = restoreAllTables(interruptedTarget.url(), dump).then(
    value => { restoreFinished = true; return { ok: true, value }; },
    error => { restoreFinished = true; return { ok: false, error: String(error) }; });
  const injectionDeadline = Date.now() + 20000;
  while (!restoreFinished && Date.now() < injectionDeadline) {
    const row = (await monitor.query("SELECT pid FROM pg_stat_activity WHERE application_name='finnor-recovery-restore' AND state='active' AND query LIKE 'INSERT INTO finnor_os.%' LIMIT 1")).rows[0];
    if (row) { interruptedPid = row.pid; assert.equal((await monitor.query("SELECT pg_terminate_backend($1) terminated", [row.pid])).rows[0].terminated, true); break; }
    await new Promise(yes => setTimeout(yes, 2));
  }
  const interruptedResult = await interruptedRestore; await monitor.end(); assert(interruptedPid, "Missed restore fault injection"); assert.equal(interruptedResult.ok, false);
  await verifyRestoredDatabase(interruptedTarget.url(), previousTarget);
  await restoreAllTables(interruptedTarget.url(), dump); await verifyRestoredDatabase(interruptedTarget.url(), dump); await interruptedTarget.stop();
  report.faults.push({ scenario: "loss-during-restore", status: "PASS", injection: "TERMINATED_RESTORE_BACKEND_DURING_INSERT",
    priorTargetStateExactlyPreserved: true, retryExactlyVerified: true, trafficReadinessNotGranted: true });

  // Independent dependencies failing verification cannot become readiness.
  activeSecrets = await localManagedSecrets(receipts.secretValues);
  Object.assign(process.env, activeSecrets.environment, { SECRET_REFRESH_MS: "0" }); await ensureSecretsLoaded();
  await receipts.setWitnessAvailable(false);
  await assert.rejects(() => receipts!.restore(join(root, "unavailable-witness-replacement")));
  await receipts.setWitnessAvailable(true); await activeSecrets.close(); activeSecrets = undefined;
  report.faults.push({ scenario: "independent-witness-unavailable", status: "PASS", result: "RESTORE_REFUSED_BEFORE_TRAFFIC" });
  activeSecrets = await localManagedSecrets({ DATABASE_URL: source.url("finnor", "finnor_app"), ...receipts.secretValues }, { denyNames: ["RECOVERY_FIXTURE_LEDGER_SIGNER"] });
  await assert.rejects(() => childRuntime({ resultFile: join(output, "denied-secret.json") }, activeSecrets!.environment), /[Ss]ecret|AccessDenied/);
  assert(activeSecrets.refused.includes("RECOVERY_FIXTURE_LEDGER_SIGNER"));
  await activeSecrets.close(); activeSecrets = undefined;
  report.faults.push({ scenario: "runtime-managed-secret-denied", status: "PASS", inheritedFixtureSecretsRemoved: true, result: "FRESH_REPLACEMENT_STARTUP_REFUSED_BEFORE_READINESS" });
  console.log("RECOVERY rehearsing native provider acceptance, loss and independent settlement");
  report.providerLoss = await rehearseOwnershipLoss({ authorityAdminUrl: authority.url("authority"), sourceDatabaseUrl: source.url(),
    tenantId: employee.tenantId, artifactDirectory: join(output, "provider-loss") });
  report.faults.push({ scenario: "provider-acceptance-lost-response-empty-target-restore-and-original-worker-reappearance", status: report.providerLoss.status,
    physicalProviderPosts: report.providerLoss.provider.physicalPosts, independentProviderReadbacks: report.providerLoss.provider.independentGets });

  const summary = Object.fromEntries(["logical", "prepared-image"].map(method => {
    const trials = report.trials.filter((trial: any) => trial.method === method);
    return [method, { count: trials.length, failures: trials.filter((trial: any) => trial.status !== "PASS").length,
      p50Ms: percentile(trials.map((trial: any) => trial.elapsedMs), .50), p95Ms: percentile(trials.map((trial: any) => trial.elapsedMs), .95),
      endpoint: browserRequested ? "ACTUAL_DECLARED_LOSS_TO_VERIFIED_FRESH_BROWSER_LOGIN_WORK_EXACT_DOWNLOADS_FOUR_CLASSES_RECEIPTS_AND_READINESS" : "ROUTES_ONLY_FULL_BROWSER_ENDPOINT_NOT_MEASURED" }];
  }));
  const logicalSummary = summary.logical, imageSummary = summary["prepared-image"]; assert(logicalSummary && imageSummary);
  report.comparison = { ...summary, p95Ratio: logicalSummary.p95Ms / imageSummary.p95Ms,
    recoveryPointAgeMatchedWithinEveryPair: true, identicalSnapshotWithinAndAcrossPairs: true, replacementConfiguredLimitsMatched: true,
    method: "PAIRED_CONCURRENT_RESTORATIONS_ACTUAL_SOURCE_LOSS_PER_PAIR_ALTERNATING_LAUNCH_ORDER_SHARED_HOST",
    p95Estimator: "nearest-rank", sampleSizeQualification: "20_OR_MORE_PAIRS_IS_A_LOCAL_ENGINEERING_SAMPLE_NOT_A_PRODUCTION_SLO_CONFIDENCE_BOUND",
    browserIncludedEveryTrial: browserRequested };
  report.target100x = { status: browserRequested && samples >= 20 ? (report.comparison.p95Ratio >= 100 ? "MET_IN_CONTROLLED_REHEARSAL" : "NOT_MET") : "UNPROVEN",
    measuredP95Ratio: report.comparison.p95Ratio, threshold: 100,
    reason: browserRequested ? "Both arms include the same prebuilt frontend, fresh process/browser, identical exact cut and all readiness checks. Shared-host fixture results are not hosted-provider performance." : "Explicit routes-only qualification excluded the browser." };
  const afterSource = await sourceProvenance();
  report.sourceContentStable = afterSource.sha256 === sourceContent.sha256;
  assert(report.sourceContentStable, "Runtime source changed during the measurement; result is not a frozen-code benchmark");
  report.status = "PASS_CONTROLLED_REHEARSAL_WITH_DECLARED_SCOPE"; report.finishedAt = new Date().toISOString(); await save();
} catch (error) { report.status = "FAIL"; report.failure = String(error); report.finishedAt = new Date().toISOString(); await save(); console.error(error); process.exitCode = 1; }
finally {
  await activeSecrets?.close(); await identityProvider?.close(); await receipts?.close(); await closePool();
  for (const cluster of clusters.reverse()) await cluster.stop().catch(error => { console.error("Owned cluster cleanup failed", String(error)); process.exitCode = 1; });
  if (!process.exitCode) await rm(root, { recursive: true, force: false });
}

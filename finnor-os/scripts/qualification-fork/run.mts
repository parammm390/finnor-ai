import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { mkdir, readFile, readdir, rm } from "node:fs/promises";
import { arch, release } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { z } from "zod";
import {
  databaseIdentity, databaseURL, digest, durableJson, epoch, origin, ports, restoreSnapshot,
  seal, sealSnapshot, setClock, startDatabase, storageBytes, treeCpuSeconds, verifyCommitBoundary, type Snapshot,
} from "./checkpoint.mjs";
import { emptyProvider, restrictFetch, sendRecorded, startProvider, wire, type ProviderInput, type RecordedRequest } from "./recorded-io.mjs";
import { frame, observationJob, observationsComplete, persisted, verifyCut, verifyFinal, type Frame } from "./proof.mjs";
import { RuntimeExited, startRuntime, type Transport } from "./runtime.mjs";
import { registerFixture, type Fixture } from "./sourcing-fixture.mjs";

const [run, output, casesPath, phase, registeredInputsDigest] = process.argv.slice(2);
assert(run && output && casesPath && (phase === "registration" || phase === "full" || phase === "fork"));
assert(process.platform === "linux" && process.env.LD_PRELOAD && process.env.FINNOR_FORK_CLOCK_FILE,
  "Start this runner with qualify.py");
assert(!process.env.DATABASE_URL && !process.env.ADMIN_DATABASE_URL, "Ambient database refused");
const ticks = Number(execFileSync("getconf", ["CLK_TCK"], { encoding: "utf8" }).trim());
const startCpu = treeCpuSeconds(ticks);
const cpu = () => treeCpuSeconds(ticks) - startCpu;
const stage = (name: string) => process.stdout.write(`qualification ${name} (cpu ${cpu().toFixed(2)} s)\n`);

const caseSpec = z.object({
  schema: z.literal(1),
  cases: z.array(z.object({
    id: z.string().regex(/^[a-z][a-z0-9-]{0,63}$/),
    steps: z.union([
      z.tuple([z.enum(["readback", "delayed"])]),
      z.tuple([z.literal("interrupt"), z.enum(["readback", "delayed"])]),
    ]),
  }).strict()).min(1),
}).strict();
type Case = z.infer<typeof caseSpec>["cases"][number];
const caseBytes = await readFile(casesPath);
const { cases } = caseSpec.parse(JSON.parse(caseBytes.toString()));
assert.equal(new Set(cases.map(test => test.id)).size, cases.length, "Case IDs must be unique");

interface RegisteredInputs {
  schema: 1;
  caseFileSha256: string;
  dbPort: number;
  transport: Transport;
  fixture: Fixture;
  inputs: { save: RecordedRequest; dispatch: ProviderInput; cases: Array<CaseInputs & { id: string }> };
  tapeHash: string;
  environmentHash: string;
  registered: Awaited<ReturnType<typeof sealSnapshot>>;
}

async function readRegistration(): Promise<RegisteredInputs | undefined> {
  if (phase === "registration") return;
  const bytes = await readFile(join(output!, "registered-inputs.json"));
  assert.equal(digest(bytes), registeredInputsDigest, "Registered inputs changed before execution");
  const registration = JSON.parse(bytes.toString()) as RegisteredInputs;
  assert.equal(registration.schema, 1);
  assert.equal(registration.caseFileSha256, digest(caseBytes), "Frozen case definitions changed");
  assert.equal(seal(registration.inputs), registration.tapeHash, "Registered tape changed");
  return registration;
}

const registration = await readRegistration();
async function transportForNewRun() {
  const [dbPort, apiPort, authPort, providerPort] = (await ports(4)) as [number, number, number, number];
  const tenant = randomUUID(), owner = randomUUID(), peer = randomUUID();
  const transport: Transport = {
    tenant, owner, peer, issuedAt: epoch, apiPort, authPort, providerPort,
    key: randomBytes(32).toString("hex"),
    sessions: { [owner]: randomUUID(), [peer]: randomUUID() },
    users: [owner, peer].map(id => ({ id, email: `${id}@qualification.test.invalid` })),
  };
  return { dbPort, transport };
}
const { dbPort, transport } = registration ?? await transportForNewRun();
const { tenant, apiPort, authPort, providerPort } = transport;
restrictFetch([apiPort, authPort, providerPort]);
const revision = execFileSync("git", ["rev-parse", "HEAD"], { encoding: "utf8" }).trim();
const sourceDiff = () => digest(execFileSync("git", ["diff", "--binary", "HEAD"], { maxBuffer: 16 << 20 }));
const trackedChangesBefore = sourceDiff();
async function runnerSource() {
  const files = readdir(import.meta.dirname);
  return Promise.all((await files).filter(name => /\.(c|json|mjs|mts|py)$/.test(name)).sort().map(async name =>
    [name, digest(await readFile(join(import.meta.dirname, name)))]));
}
const runnerFiles = await runnerSource();
const commonEnvironment = {
  ...process.env, FINNOR_ENVIRONMENT: "ordinary_disposable", NODE_ENV: "test" as const,
  AUTH_DEV_BYPASS: "0", SECRETS_PROVIDER: "env", FINNOR_TEST_MANAGED_EXTENSIONS: "omit",
  LOG_LEVEL: "silent", FINNOR_COMMIT_SHA: revision, FINNOR_DB_POOL_MAX: "4",
  FINNOR_DISPOSABLE_SOURCING_PROVIDER_ORIGIN: origin(providerPort),
  WORKER_JOB_LEASE_SECONDS: "3", WORKER_CONCURRENCY: "1",
  LLM_PROVIDER_PLANNING_TEXT: "qualification-source-wait",
};
const applicationEnv = { ...commonEnvironment, DATABASE_URL: databaseURL(dbPort, "finnor_app") };
const workerEnv = (recovering = false) => ({
  ...commonEnvironment, DATABASE_URL: databaseURL(dbPort, "finnor_worker"),
  FINNOR_WORKER_INSTANCE_ID: recovering ? "qualification-recovery" : "qualification-worker",
});
Object.assign(process.env, applicationEnv);
const environment = {
  revision, trackedChanges: trackedChangesBefore, node: process.versions, linux: release(), arch: arch(),
  runnerFiles,
  nodeExecutable: digest(await readFile(process.execPath)),
  runtimeImage: process.env.FINNOR_QUALIFICATION_IMAGE
    ? digest(await readFile(join(process.env.FINNOR_QUALIFICATION_IMAGE, "manifest.json"))) : null,
  clock: digest(await readFile(process.env.LD_PRELOAD!)),
  lockfile: digest(await readFile("package-lock.json")), port: dbPort,
  nodePoolLimit: 4, modes: { applicationEnv, worker: workerEnv(), recovery: workerEnv(true) },
  authorizationFingerprint: seal(transport),
  postgresLimits: { maxConnections: 22, sharedBuffers: "64MB", jit: false, autovacuum: false },
};
const environmentHash = seal(environment);
if (registration) assert.equal(environmentHash, registration.environmentHash, "Exact fixture environment changed");
const seed = join(run!, "registration");
const checkpoint = join(run!, "checkpoint");
const boundaries = { prefixStart: epoch + 500, post: epoch + 600, cut: epoch + 700, read: epoch + 1000,
  interrupt: epoch + 1100, recovery: epoch + 4500, retry: epoch + 64500, delay: 250 };

type Database = Awaited<ReturnType<typeof startDatabase>>;
type Provider = Awaited<ReturnType<typeof startProvider>>;
type Runtime = Awaited<ReturnType<typeof startRuntime>>;
type Services = { db: Database; provider: Provider; app: Runtime; worker: Runtime;
  restored?: Awaited<ReturnType<typeof persisted>> };
type Runtimes = Pick<Services, "app" | "worker">;
type RegistrationCpu = Partial<Record<"databaseBootstrap" | "migrateAndRoles" | "runtimeStartup" | "fixture" | "seal", number>>;

async function closeDatabase(services: Partial<Services>) {
  await services.db?.stop();
  delete services.db;
}
async function closeProcesses(services: Partial<Services>) {
  // Signal the other services even when the first cleanup reports a failure.
  const failures = await Promise.allSettled([services.app?.close(), services.worker?.close(), services.provider?.close()]);
  delete services.app;
  delete services.worker;
  delete services.provider;
  for (const failure of failures) if (failure.status === "rejected") throw failure.reason;
}
async function closeAll(services: Partial<Services>) {
  try { await closeProcesses(services); }
  finally { await closeDatabase(services); }
}
async function openServices(directory: string, setup: { registrationCpu: RegistrationCpu } | { manifest: Snapshot },
  continuation?: Runtimes): Promise<Services> {
  const services: Partial<Services> = { ...continuation };
  try {
    const databaseStart = "registrationCpu" in setup ? cpu() : 0;
    services.db = await startDatabase(join(directory, "pg"), dbPort, "registrationCpu" in setup);
    if ("registrationCpu" in setup) {
      const migrationStart = cpu();
      setup.registrationCpu.databaseBootstrap = migrationStart - databaseStart;
      const { migrate } = await import("../../packages/db/migrate");
      await migrate(databaseURL(dbPort));
      await services.db.admin.query("ALTER ROLE finnor_app LOGIN PASSWORD 'finnor_app'");
      await services.db.admin.query("ALTER ROLE finnor_worker LOGIN PASSWORD 'finnor_worker'");
      setup.registrationCpu.migrateAndRoles = cpu() - migrationStart;
    } else {
      services.restored = await validateRestored(services.db, setup.manifest);
    }
    const startup = "registrationCpu" in setup ? cpu() : 0;
    services.provider = await startProvider(providerPort, join(directory, "provider.json"));
    // Registration and each restored qualification path use ordinary SQL roles.
    if (continuation) {
      await continuation.app.call("resume");
      await continuation.worker.call("resume");
    } else {
      services.app = await startRuntime("app", applicationEnv, transport);
      services.worker = await startRuntime("worker", workerEnv(), transport);
    }
    if ("registrationCpu" in setup) setup.registrationCpu.runtimeStartup = cpu() - startup;
    return services as Services;
  } catch (error) {
    await closeAll(services);
    throw error;
  }
}

const requestGet = (f: Fixture, id: string, at: number, replay = false, viewer: "actor" | "other" = "actor"): RecordedRequest => ({
  id, at, request: wire("GET", apiPort, `/api/works/${f.workId}${replay ? "/replay" : ""}`, "", f.authorization[viewer]),
});
function providerGet(f: Fixture, test: Case, index: number): ProviderInput {
  return {
    id: `${test.id}:${index + 1}`, at: index === 0 ? boundaries.read : boundaries.retry,
    request: wire("GET", providerPort, `/operations/${f.effectId}`),
    behavior: test.steps[index] === "readback" ? "readback" : "held",
  };
}
function caseInputs(f: Fixture, test: Case) {
  const provider = test.steps.map((_, index) => providerGet(f, test, index));
  const terminal = provider.at(-1)!;
  const after = terminal.at + (terminal.behavior === "held" ? boundaries.delay : 0) + 100;
  return {
    provider,
    callback: test.steps.flatMap((step, index) => step === "delayed" ? [
      { id: provider[index]!.id, at: provider[index]!.at + boundaries.delay },
    ] : []),
    interruption: test.steps[0] === "interrupt" ? { at: boundaries.interrupt, recover: boundaries.recovery, retry: boundaries.retry } : null,
    api: [requestGet(f, "pre-observation", boundaries.read, true),
      requestGet(f, "owner-final", after, true), requestGet(f, "peer-denied", after, true, "other")],
  };
}
type CaseInputs = ReturnType<typeof caseInputs>;
interface Ledger { frames: Frame[]; proof?: unknown }

async function runPrefix(services: Services, fixture: Fixture, dispatch: ProviderInput, ledger: Ledger) {
  const { app, worker, db, provider } = services;
  assert.deepEqual(app.authorization, fixture.authorization);
  await app.call("arm", [fixture.apiSave]);
  provider.arm([dispatch]);
  await setClock(boundaries.prefixStart);
  const duplicate = await sendRecorded(apiPort, fixture.apiSave);
  assert.equal(duplicate.status, 200);
  assert.equal(duplicate.body.objective?.workId, fixture.workId);
  assert.equal(duplicate.body.objective?.workInputId, fixture.workInputId);
  assert.equal(duplicate.body.objective?.duplicate, true);
  ledger.frames.push(frame("duplicate-save-committed", await persisted(db.admin, tenant), provider.state));
  await setClock(boundaries.post);
  for (let attempt = 0; attempt < 20 && !Object.keys(provider.state.records).length; attempt++) {
    if (!await worker.call<boolean>("tick")) break;
  }
  await provider.quiesce();
  await app.call("finish");
  await setClock(boundaries.cut);
  const facts = await persisted(db.admin, tenant);
  ledger.frames.push(frame("provider-committed-local-observation-queued", facts, provider.state));
  verifyCut(facts, provider.state, fixture);
  return facts;
}

async function observe(services: Services, waiting: boolean) {
  // Run the installed scheduler entry point in single-tick mode. The trace
  // records any work ahead of the original observation delivery.
  const pending = (async () => {
    for (let count = 0; count < 16; count++) {
      if (!await services.worker.call<boolean>("tick")) break;
      if (await observationsComplete(services.db.admin)) return;
    }
    throw Error("The original observation job did not complete");
  })();
  if (waiting) {
    // Observe a child error even if the remote request has yet to arrive.
    void pending.catch(() => undefined);
    const callback = await Promise.race([
      services.provider.waitForCallback(),
      pending.then(() => { throw Error("Worker completed without the recorded callback"); }),
    ]);
    return { pending, callback };
  }
  await pending;
  return undefined;
}

async function runSuffix(services: Services, fixture: Fixture, inputs: CaseInputs, ledger: Ledger) {
  const { app, db, provider } = services;
  const facts = (boundary: string) => persisted(db.admin, tenant).then(rows => {
    ledger.frames.push(frame(boundary, rows, provider.state));
    return rows;
  });
  await app.call("arm", inputs.api);
  provider.arm(inputs.provider);
  await setClock(inputs.api[0]!.at);
  const before = await sendRecorded(apiPort, inputs.api[0]!);
  assert.equal(before.status, 200);
  assert.equal(before.body.replay.mode, "read_only");
  assert.equal(before.body.replay.work.id, fixture.workId);
  assert(before.body.replay.nodes.some((row: { stage: string; status: string }) => row.stage === "receipt" && row.status === "open"));
  await facts("signed-read-before-observation");
  let interrupted = false;
  if (inputs.interruption) {
    const interrupt = inputs.interruption;
    const holding = (await observe(services, true))!;
    assert.equal(holding.callback, inputs.provider[0]!.id);
    const running = await facts("worker-claimed-before-sigkill");
    const originalJob = observationJob(running);
    assert.equal(originalJob.status, "running");
    assert.equal(running.business_effects[0]!.status === "verified", false);
    assert(originalJob.claim_token && Date.parse(originalJob.lease_expires_at) > Date.now());
    const delivery = running.job_delivery_attempts.find(row => row.job_id === originalJob.id
      && row.claim_token === originalJob.claim_token);
    assert(delivery && !delivery.finished_at && delivery.claim_fence === originalJob.claim_fence);
    await setClock(interrupt.at);
    await services.worker.kill();
    await assert.rejects(holding.pending, RuntimeExited);
    await provider.waitForDisconnect(holding.callback);
    const crashed = await facts("worker-killed-provider-still-committed");
    assert.equal(observationJob(crashed).claim_token, originalJob.claim_token);
    assert.equal(crashed.external_operations[0]!.verification_status === "verified", false);
    services.worker = await startRuntime("worker", workerEnv(true), transport);
    assert.equal(await services.worker.call("recover"), 0, "Job reclaimed before its original lease expired");
    await setClock(interrupt.recover);
    assert.equal(await services.worker.call("recover"), 1, "Expected exactly one expired delivery");
    const retried = observationJob(await facts("original-observation-requeued"));
    assert.equal(retried.id, originalJob.id);
    assert.equal(retried.status, "queued");
    assert.equal(Date.parse(retried.run_at), interrupt.retry, "Recorded retry does not match the native backoff");
    await setClock(interrupt.retry);
    interrupted = true;
  }
  const terminal = inputs.provider.at(-1)!;
  if (terminal.behavior === "held") {
    const holding = (await observe(services, true))!;
    const callback = inputs.callback[0];
    assert(callback && callback.id === holding.callback, "Missing registered callback input");
    const unverified = await facts("delayed-callback-pending");
    assert.equal(unverified.external_operations[0]!.verification_status === "verified", false);
    assert.equal(observationJob(unverified).status, "running");
    assert(callback.at > terminal.at);
    await delay(callback.at - terminal.at);
    await setClock(callback.at);
    provider.deliverCallback(callback.id);
    await holding.pending;
  } else {
    await observe(services, false);
  }
  await provider.quiesce();
  const verified = await facts("independent-provider-readback-verified");
  verifyFinal(verified, provider.state, fixture, interrupted);
  await setClock(inputs.api[1]!.at);
  const [visible, denied] = [
    await sendRecorded(apiPort, inputs.api[1]!),
    await sendRecorded(apiPort, inputs.api[2]!),
  ];
  assert.equal(visible.status, 200);
  assert.equal(denied.status, 404);
  assert.equal(visible.body.replay.work.id, fixture.workId);
  const receiptId = verified.decision_receipts.find(row => row.workflow_step_id === fixture.stepId)!.id;
  const nodes: Array<{ id: string; stage: string; status: string }> = visible.body.replay.nodes;
  assert(nodes.some(row => row.id === `receipt:${receiptId}` && row.stage === "receipt" && row.status === "finalized"));
  assert(nodes.some(row => row.id === `verification:${receiptId}` && row.stage === "verification" && row.status === "verified"));
  assert(visible.body.replay.completeness.missing.length > 0, "Causal replay lost the fixture's outstanding proof gaps");
  await app.call("finish");
  ledger.proof = { before: before.body.replay, owner: visible.body.replay, peer: denied.body,
    exactProvider: provider.state, persisted: verified };
}

interface CaseResult { id: string; cpuSeconds: number; prefixCpuSeconds: number; suffixCpuSeconds: number;
  restoreCpuSeconds: number; cleanupCpuSeconds: number; wallMs: number; frames: Frame[]; restoredBytes: number;
  restoreMethod: "copy" | "move"; continuedPrefixRuntime: boolean; passed: boolean; error?: string }
interface ModeResult { cpuSeconds: number; setupCpuSeconds: number; snapshotCpuSeconds: number; prefixCpuSeconds: number;
  cleanupCpuSeconds: number; cases: CaseResult[]; peakAllocatedBytes: number }
const errorText = (error: unknown) => error instanceof Error ? error.stack ?? error.message : String(error);

async function register() {
  const registrationCpu: RegistrationCpu = {};
  await setClock(epoch);
  await mkdir(seed, { mode: 0o700 });
  await durableJson(join(seed, "provider.json"), emptyProvider);
  stage("registering signed Work and exact provider inputs");
  const services = await openServices(seed, { registrationCpu });
  const fixtureStart = cpu();
  let fixture: Fixture;
  let registeredBoundary;
  let dbID;
  let registeredState;
  let fixtureEnd: number;
  try {
    fixture = await registerFixture(services.db.admin, services.app, services.worker, transport);
    fixtureEnd = cpu();
    registrationCpu.fixture = fixtureEnd - fixtureStart;
    await closeProcesses(services);
    registeredBoundary = await verifyCommitBoundary(services.db.admin);
    dbID = await databaseIdentity(services.db.admin);
    registeredState = seal(await persisted(services.db.admin, tenant));
  } finally {
    await closeAll(services);
  }

  const dispatch: ProviderInput = {
    id: "submit-approved-indication", at: boundaries.post,
    request: wire("POST", providerPort, "/operations", JSON.stringify(fixture.expected.providerBody)),
    behavior: "commit",
  };
  const inputs = { save: fixture.apiSave, dispatch, cases: cases.map(test => ({ id: test.id, ...caseInputs(fixture, test) })) };
  const tapeHash = seal(inputs);
  const binding = { environment: environmentHash, inputTape: tapeHash };
  const registered = await sealSnapshot(seed, { ...binding, clock: Date.now(), databaseIdentity: seal(dbID),
    state: registeredState, boundary: registeredBoundary });
  await durableJson(join(output!, "registered-inputs.json"), {
    schema: 1, caseFileSha256: digest(caseBytes), dbPort, transport, fixture, inputs, tapeHash, environmentHash, registered,
  });
  registrationCpu.seal = cpu() - fixtureEnd;
  await durableJson(join(output!, "environment.json"), { environment, database: dbID, registration: registered, registrationCpu });
  stage("registration sealed");
}

async function validateRestored(db: Database, manifest: Snapshot) {
  assert.equal(seal(await databaseIdentity(db.admin)), manifest.databaseIdentity, "Database runtime or migration changed");
  const facts = await persisted(db.admin, tenant);
  assert.equal(seal(facts), manifest.state, "Restored durable state differs from the cut");
  const { rows: [clock] } = await db.admin.query("SELECT clock_timestamp() AS now");
  assert.equal(clock.now.getTime(), manifest.clock);
  return facts;
}

async function qualify(mode: "full" | "fork", registeredInputs: RegisteredInputs): Promise<ModeResult> {
  const { fixture, inputs, registered, tapeHash } = registeredInputs;
  const binding = { environment: environmentHash, inputTape: tapeHash };
  const dispatch = inputs.dispatch;
  let checkpointHash: string | undefined;
  let prefixFrames: Frame[] = [];
  let continuation: Runtimes | undefined;
  const began = cpu();
  const results: ModeResult = { cpuSeconds: 0, prefixCpuSeconds: 0, setupCpuSeconds: 0,
    snapshotCpuSeconds: 0, cleanupCpuSeconds: 0, cases: [], peakAllocatedBytes: 0 };
  const peak = () => { results.peakAllocatedBytes = Math.max(results.peakAllocatedBytes, storageBytes(run!)); };
  if (mode === "fork") {
    const setup = cpu();
    const { manifest } = await restoreSnapshot(seed, checkpoint, registered.sha256, binding);
    const prefix = await openServices(checkpoint, { manifest });
    const ledger: Ledger = { frames: [] };
    try {
      const start = cpu();
      results.setupCpuSeconds = start - setup;
      const cutFacts = await runPrefix(prefix, fixture, dispatch, ledger);
      prefixFrames = ledger.frames;
      const cut = cpu();
      results.prefixCpuSeconds = cut - start;
      // Keep the original runtime for one continuation of its own prefix.
      // Only the sealed PostgreSQL and provider files can reach other suffixes.
      let canContinue = cases.length > 1;
      if (canContinue) {
        await prefix.app.call("suspend");
        await prefix.worker.call("suspend");
        await prefix.provider.close();
        delete (prefix as Partial<Services>).provider;
      } else {
        await closeProcesses(prefix);
      }
      const boundary = await verifyCommitBoundary(prefix.db.admin, canContinue ? async () => {
        stage("closing suspended runtimes with open connections at the cut");
        canContinue = false;
        await closeProcesses(prefix);
      } : undefined);
      const state = seal(await persisted(prefix.db.admin, tenant));
      assert.equal(state, seal(cutFacts), "Durable facts changed while fencing the cut");
      await closeDatabase(prefix);
      const snapshot = await sealSnapshot(checkpoint, { ...binding, clock: Date.now(),
        databaseIdentity: registered.manifest.databaseIdentity, state, boundary });
      checkpointHash = snapshot.sha256;
      await durableJson(join(output!, "checkpoint.json"), { ...snapshot, prefix: prefixFrames });
      peak();
      results.snapshotCpuSeconds = cpu() - cut;
      if (canContinue) {
        continuation = { app: prefix.app, worker: prefix.worker };
        delete (prefix as Partial<Services>).app;
        delete (prefix as Partial<Services>).worker;
      }
    } finally {
      await closeAll(prefix);
    }
    stage("PostgreSQL and provider checkpoint sealed");
  }

  for (const test of cases) {
    const startWall = performance.now();
    const caseStart = cpu();
    const path = join(run!, "active");
    const held = inputs.cases.find(entry => entry.id === test.id);
    assert(held, "Missing registered case");
    const continuing = continuation;
    continuation = undefined;
    const consume = mode === "fork" && test === cases.at(-1);
    const ledger: Ledger = { frames: mode === "fork" ? [...prefixFrames] : [] };
    const result: CaseResult = { id: test.id, cpuSeconds: 0, prefixCpuSeconds: 0, suffixCpuSeconds: 0,
      restoreCpuSeconds: 0, cleanupCpuSeconds: 0, wallMs: 0, frames: ledger.frames, restoredBytes: 0,
      restoreMethod: consume ? "move" : "copy", continuedPrefixRuntime: Boolean(continuing), passed: false };
    results.cases.push(result);
    let services: Services | undefined;
    stage(`${mode} ${test.id}`);
    try {
      const { manifest, restoredAllocatedBytes } = await restoreSnapshot(mode === "full" ? seed : checkpoint,
        path, mode === "full" ? registered.sha256 : checkpointHash!, binding, consume);
      result.restoredBytes = restoredAllocatedBytes;
      services = await openServices(path, { manifest }, continuing);
      if (mode === "fork") {
        assert(services.restored);
        verifyCut(services.restored, services.provider.state, fixture);
        ledger.frames.push(frame("restore-verified", services.restored, services.provider.state));
      }
      result.restoreCpuSeconds = cpu() - caseStart;
      if (mode === "full") {
        const start = cpu();
        await runPrefix(services, fixture, dispatch, ledger);
        result.prefixCpuSeconds = cpu() - start;
        results.prefixCpuSeconds += result.prefixCpuSeconds;
      }
      const start = cpu();
      await runSuffix(services, fixture, held, ledger);
      result.suffixCpuSeconds = cpu() - start;
      result.passed = true;
    } catch (error) {
      result.error = errorText(error);
      process.stderr.write(result.error + "\n");
    } finally {
      const cleanup = cpu();
      try {
        peak();
        if (services) await closeAll(services);
        else if (continuing) await closeProcesses(continuing);
      } finally {
        await rm(path, { recursive: true, force: true });
      }
      result.cleanupCpuSeconds = cpu() - cleanup;
      result.cpuSeconds = cpu() - caseStart;
      result.wallMs = performance.now() - startWall;
      await durableJson(join(output!, `${mode}-${test.id}.json`), { ...result, proof: ledger.proof });
      result.cpuSeconds = cpu() - caseStart;
    }
  }
  const cleanup = cpu();
  if (mode === "fork") await rm(checkpoint, { recursive: true, force: true });
  results.cleanupCpuSeconds = cpu() - cleanup;
  results.cpuSeconds = cpu() - began;
  return results;
}

if (phase === "registration") {
  await register();
} else {
  assert(registration);
  const result = await qualify(phase, registration);
  await durableJson(join(output!, `${phase}-mode.json`), result);
  assert(result.cases.every(test => test.passed), "A qualification case failed");
}
assert.equal(sourceDiff(), trackedChangesBefore, "Tracked source changed during qualification");
assert.deepEqual(await runnerSource(), runnerFiles, "Runner source changed during qualification");

import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { spawn, spawnSync, execFileSync, type ChildProcess } from "node:child_process";
import { mkdir, readFile, writeFile, rename } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { createRequire } from "node:module";
import pg from "pg";
import { sql } from "drizzle-orm";
import { createNativeOwnerDatabase } from "../../scripts/s7/native-owner-database.mjs";
import { browserHttpFixture } from "../../scripts/v2/browser-http-fixture.mjs";
import { reclaimProviderBudgetGrantsTx } from "../../packages/tools/src/provider-budget-ledger";

// This is a correctness qualification. Do not run it alongside the CPU replay.
// The native optimizer and original S3/S4/S5 owners execute real code. The Modal
// service is an official-SDK protocol fixture and NEVER executes guest code.
const output = resolve(process.env.FINNOR_NATIVE_BUDGET_OUTPUT ?? "verification/budget-ledger/results/native-shinka-budget");
await mkdir(dirname(output), { recursive: true });
await mkdir(output); // Each run needs a fresh directory; never replace a receipt.
const save = async (name: string, value: unknown) => {
  const path = resolve(output, name); assert(path.startsWith(output + "/"));
  await mkdir(dirname(path), { recursive: true });
  const temporary = `${path}.${randomUUID()}.tmp`;
  await writeFile(temporary, JSON.stringify(value, null, 2) + "\n"); await rename(temporary, path);
};
const digest = (value: string | Buffer) => createHash("sha256").update(value).digest("hex");
const sourcePaths = [
  "packages/db/migration-head.ts", "packages/db/migrations/0207_llm_usage_ledger.sql", "packages/db/migrations/0208_provider_budget_ledger.sql",
  "packages/tools/src/provider-budget-ledger.ts", "packages/tools/src/provider-budget.ts", "packages/tools/src/llm.ts", "packages/tools/src/llm-usage-ledger.ts",
  "packages/orchestration/src/capabilities/budget-accounting.ts", "packages/orchestration/src/capabilities/execution.ts", "packages/orchestration/src/capabilities/job-claim.ts",
  "packages/orchestration/src/capabilities/shinka-execution.ts", "packages/orchestration/src/capabilities/modal-execution.ts", "packages/orchestration/src/capabilities/optimization-broker.ts",
  "packages/orchestration/src/capabilities/repository.ts", "packages/orchestration/src/capabilities/policy.ts", "packages/orchestration/src/capabilities/contracts.ts",
  "packages/tools/src/capabilities/python/shinka_engine.py", "packages/tools/src/capabilities/python/shinka_evaluator.py", "packages/tools/src/capabilities/python/modal_engine.py",
  "packages/tools/src/capabilities/python/modal_bootstrap.py", "packages/tools/src/capabilities/python-runner.ts", "packages/tools/src/capabilities/python/requirements-runtime.lock.txt",
  "packages/epistemic-runtime/src/allocation-checker.ts", "packages/epistemic-runtime/src/allocation-contracts.ts", "packages/private-equity/src/allocation-store.ts",
  "apps/worker/src/queue.ts", "apps/worker/src/handlers/run-capability-provider.ts", "apps/api/app/api/capabilities/runs/route.ts", "apps/api/app/api/capabilities/runs/[id]/route.ts",
  "scripts/s5/owner-fixture.mts", "scripts/s3/reference.py", "scripts/v2/browser-http-fixture.mts", "scripts/s7/native-owner-database.mjs",
  "scripts/release/run-shinka-native-e2e.mts", "scripts/release/modal-protocol-fixture.py",
  "verification/budget-ledger/native-shinka-budget.mts", "verification/budget-ledger/modal-budget-protocol-fixture.py", "verification/budget-ledger/reconcile-native-shinka.py",
];
const cut = () => Promise.all(sourcePaths.map(async path => ({ path, sha256: digest(await readFile(path)) })));
const before = await cut(); await save("sources-before.json", before);
const expectedCommit = "8adc053a2ce4511ad2ac310e004c530a73fb974a";
const seedCode = '# EVOLVE-BLOCK-START\n# SELECT_FIRST\nimport sys,json\np=json.load(sys.stdin)\nprint(json.dumps({"solutions":[{"taskId":t["taskId"],"selectedPolicyIds":[v["ref"]["id"] for v in t["problem"]["policies"][:1]]} for t in p["problems"]]}))\n# EVOLVE-BLOCK-END\n';
const bestCode = seedCode.replace("SELECT_FIRST", "SELECT_ALL").replace('["policies"][:1]', '["policies"]');
const tables = ["provider_budget_opening_balances", "provider_budget_dispatches", "provider_budget_reservations", "provider_budget_dispatch_debits", "provider_budget_settlements", "provider_budget_grants",
  "llm_usage_attempts", "llm_usage_settlements", "llm_usage_daily", "llm_calls", "jobs", "job_delivery_attempts", "capability_runs", "capability_run_events"];
const modelJournal: Array<Record<string, unknown>> = [], queryJournal: Array<Record<string, any>> = [], roleEvidence: Array<Record<string, unknown>> = [];
const runCases: Record<string, any> = {};
let phase = "setup", tapEnabled = false, tenant: string | null = null, principal: string | null = null;
let database: Awaited<ReturnType<typeof createNativeOwnerDatabase>> | undefined;
let http: Awaited<ReturnType<typeof browserHttpFixture>> | undefined;
let provider: ChildProcess | undefined, providerLog = "", routeDb: any;
let failure: Record<string, unknown> | null = null, observed: Record<string, unknown> | null = null;
const cleanupErrors: string[] = [];
const originalQuery = pg.Client.prototype.query as any;
// Observation only: the real driver, quota code, checkpoints and transactions
// execute unchanged. Rolled-back budget attempts remain visible in this witness.
(pg.Client.prototype as any).query = function (...args: any[]) {
  const query = typeof args[0] === "string" ? args[0] : args[0]?.text ?? "";
  const values = Array.isArray(args[1]) ? args[1] : args[0]?.values ?? [];
  const budgetQuery = /provider_budget_|provider_budget_dispatch/i.test(query)
    || values.some((value: unknown) => typeof value === "string" && /^(budget:|budget-reservation:|provider-debit:)/.test(value));
  const boundary = /^(BEGIN|COMMIT|ROLLBACK|SAVEPOINT|RELEASE SAVEPOINT)(?:\s|$)/i.test(query);
  const record = tapEnabled && (budgetQuery || boundary || phase === "reclamation") ? { ordinal: queryJournal.length, phase, backendPid: this.processID,
    startedAt: new Date().toISOString(), query, values, completedAt: null as string | null, result: null as unknown, error: null as unknown } : null;
  if (record) queryJournal.push(record);
  let result;
  try { result = originalQuery.apply(this, args); }
  catch (error) { if (record) { record.completedAt = new Date().toISOString(); record.error = String(error); } throw error; }
  if (!record || !result || typeof result.then !== "function") return result;
  return result.then((value: any) => { record.completedAt = new Date().toISOString(); record.result = { command: value.command, rowCount: value.rowCount, rows: value.rows }; return value; },
    (error: unknown) => { record.completedAt = new Date().toISOString(); record.error = String(error); throw error; });
};

async function snapshot(name: string) {
  assert(database && tenant);
  const priorTap = tapEnabled; tapEnabled = false;
  const rows: Record<string, any[]> = {};
  try {
    for (const table of tables) {
      rows[table] = (await database.admin.query(`SELECT * FROM finnor_os.${table} WHERE tenant_id=$1`, [tenant])).rows;
      await save(`${name}/${table}.json`, rows[table]);
    }
    rows.api_rate_limits = (await database.admin.query("SELECT * FROM finnor_os.api_rate_limits WHERE bucket_key LIKE $1 OR bucket_key LIKE $2 ORDER BY bucket_key,window_started_at",
      [`budget:${tenant}:%`, `budget-reservation:${tenant}:%`])).rows;
    await save(`${name}/api_rate_limits.json`, rows.api_rate_limits);
    await save(`${name}/snapshot.json`, { capturedAt: new Date().toISOString(), tenant, phase, submissionCaps: { shinka: Number(process.env.FINNOR_SHINKA_MAX_RUNS_PER_TENANT_DAY), modal: Number(process.env.FINNOR_MODAL_MAX_RUNS_PER_TENANT_DAY) } });
    return rows;
  } finally { tapEnabled = priorTap; }
}
async function role(connection: any, label: string) {
  assert(tenant);
  const result = await connection.withTenant(tenant, (db: any) => db.execute(sql`SELECT current_user AS role`));
  const observedRole = result.rows[0]?.role; roleEvidence.push({ label, role: observedRole, at: new Date().toISOString() }); return observedRole;
}
async function closePools() {
  await database?.db.closePool();
  if (routeDb && routeDb.closePool !== database?.db.closePool) await routeDb.closePool();
}
async function work(jobId: string) {
  assert(database && tenant);
  await closePools(); process.env.DATABASE_URL = database.workerUrl;
  const startedAt = new Date().toISOString(), started = performance.now();
  try {
    assert.equal(await role(database.db, `${phase}:worker-esm`), "finnor_worker");
    assert.equal(await role(routeDb, `${phase}:worker-route`), "finnor_worker");
    const { JobQueue } = await import("../../apps/worker/src/queue");
    const { runCapabilityProvider } = await import("../../apps/worker/src/handlers/run-capability-provider");
    const queue = new JobQueue(`native-budget:${randomUUID()}`, 300, "HEAVY", { tenantId: tenant, jobId });
    queue.register("run_capability_provider_v1", runCapabilityProvider, database.db.PRODUCTION_JOB_CONTRACTS.run_capability_provider_v1);
    assert.equal(await queue.tick(), true, "The exact accepted capability job must be claimed");
    return { jobId, startedAt, completedAt: new Date().toISOString(), elapsedMs: performance.now() - started };
  } finally { await closePools(); process.env.DATABASE_URL = database.appUrl; }
}
async function submit(label: string, source: { documentId: string; versionId: string }) {
  assert(http && database);
  assert.equal(process.env.AUTH_DEV_BYPASS, "0"); assert.equal(await role(database.db, `${phase}:signed-intake`), "finnor_app");
  const input = { kind: "shinka_evolve", idempotencyKey: label, problemSet: source, generations: 2, seed: 13, timeoutMs: 300_000 };
  const intake = await http.request("capabilities/runs", input); assert.equal(intake.status, 202, JSON.stringify(intake));
  const runId = String(intake.body.run.id);
  const stored = (await database.admin.query("SELECT job_id,deadline_at,request_digest FROM finnor_os.capability_runs WHERE id=$1", [runId])).rows[0];
  return { runId, input, intake, jobId: String(stored.job_id), requestDigest: stored.request_digest, originalDeadline: stored.deadline_at.toISOString(),
    acceptedDay: new Date(stored.deadline_at.getTime() - input.timeoutMs).toISOString().slice(0, 10) };
}
async function protocol() { return JSON.parse(await readFile(join(output, "protocol/modal-protocol-observed.json"), "utf8")); }
const createRequests = (journal: any) => journal.requests.filter((row: any) => ["SandboxCreate", "SandboxCreateV2"].includes(row.method));
const stdinRequests = (journal: any) => journal.requests.filter((row: any) => ["SandboxStdinWrite", "SandboxStdinWriteV2"].includes(row.method));
const quantities = (rows: any[], providerName: string, state?: string) => rows.filter(row => row.provider === providerName && (!state || row.state === state)).reduce((sum, row) => sum + Number(row.quantity), 0);
const freeCredit = (rows: any[], providerName: string) => rows.filter(row => row.provider === providerName).reduce((sum, row) => sum + Number(row.remaining), 0);

try {
  const python = process.env.FINNOR_CAPABILITY_PYTHON, sourceDirectory = process.env.FINNOR_SHINKA_SOURCE_DIR;
  assert(python && sourceDirectory, "FINNOR_CAPABILITY_PYTHON and FINNOR_SHINKA_SOURCE_DIR are required; this harness installs nothing");
  process.env.FINNOR_S3_PYTHON ??= python; process.env.FINNOR_S5_PYTHON ??= process.env.FINNOR_S3_PYTHON;
  process.env.FINNOR_S3_MODEL_STORE = join(output, "ordinary-models"); process.env.FINNOR_S4_POLICY_STORE = join(output, "ordinary-policies");
  const pinProgram = [
    "import hashlib,importlib.metadata,importlib.util,json,pathlib,subprocess,sys",
    "source=pathlib.Path(sys.argv[1]); expected=sys.argv[2]",
    "commit=subprocess.check_output(['git','-C',str(source),'rev-parse','HEAD'],text=True).strip()",
    "assert commit==expected, 'SHINKA_SOURCE_COMMIT_MISMATCH'",
    "assert importlib.metadata.version('modal')=='1.6.2', 'MODAL_SDK_VERSION_MISMATCH'",
    "spec=importlib.util.find_spec('shinka'); assert spec and spec.submodule_search_locations",
    "installed=pathlib.Path(next(iter(spec.submodule_search_locations)))",
    "assert not (installed/'.env').exists(), 'SHINKA_PACKAGE_DOTENV_FORBIDDEN'",
    "names=subprocess.check_output(['git','-C',str(source),'ls-tree','-r','--name-only',expected,'shinka'],text=True).splitlines()",
    "names=sorted(name for name in names if name.endswith('.py')); assert names",
    "observed=[]",
    "for name in names:",
    " original=subprocess.check_output(['git','-C',str(source),'show',expected+':'+name])",
    " actual=(installed/pathlib.Path(name).relative_to('shinka')).read_bytes()",
    " assert actual==original, 'INSTALLED_SHINKA_SOURCE_MISMATCH:'+name",
    " observed.append({'path':name,'sha256':hashlib.sha256(actual).hexdigest()})",
    "actual_names=sorted('shinka/'+str(path.relative_to(installed)) for path in installed.rglob('*.py') if '__pycache__' not in path.parts)",
    "assert actual_names==names, 'INSTALLED_SHINKA_SOURCE_POPULATION_MISMATCH'",
    "print(json.dumps({'commit':commit,'modalVersion':importlib.metadata.version('modal'),'shinkaVersion':importlib.metadata.version('shinka-evolve'),'installedPythonFiles':observed,'allInstalledPythonFilesMatchPinnedGitObjects':True}))",
  ].join("\n");
  const pinned = spawnSync(python, ["-I", "-B", "-c", pinProgram, sourceDirectory, expectedCommit], { encoding: "utf8", timeout: 30_000 });
  assert.equal(pinned.status, 0, pinned.stderr); await save("runtime-pin.json", JSON.parse(pinned.stdout));
  Object.assign(process.env, { NODE_ENV: "test", FINNOR_ENVIRONMENT: "staging", LOG_LEVEL: "silent", FINNOR_CAPABILITY_NATIVE_WORKER_ROLE: "0",
    FINNOR_PROVIDER_BUDGET_DISJOINT_GRANTS: "1", FINNOR_SHINKA_ENABLED: "1", FINNOR_MODAL_ENABLED: "1", FINNOR_SHINKA_MAX_RUNS_PER_TENANT_DAY: "2", FINNOR_MODAL_MAX_RUNS_PER_TENANT_DAY: "100",
    MODAL_TOKEN_ID: "ak-native-budget-fixture", MODAL_TOKEN_SECRET: "as-native-budget-fixture", FINNOR_MODAL_APP_NAME: "finnor-fixture", FINNOR_MODAL_IMAGE_ID: "im-Fixture123" });
  database = await createNativeOwnerDatabase(); routeDb = createRequire(import.meta.url)("@finnor/db");
  provider = spawn(python, ["-I", "-B", "verification/budget-ledger/modal-budget-protocol-fixture.py", join(output, "protocol")],
    { env: { PATH: process.env.PATH, NODE_ENV: "test", FINNOR_MODAL_PROTOCOL_FIXTURE: "1" }, stdio: ["ignore", "pipe", "pipe"] });
  const ready = await new Promise<string>((done, reject) => {
    const timer = setTimeout(() => reject(new Error("MODAL_FIXTURE_START_TIMEOUT")), 10_000); let pending = "";
    provider!.once("error", error => { clearTimeout(timer); reject(error); });
    provider!.stderr!.on("data", chunk => { if (providerLog.length < 65536) providerLog += String(chunk); });
    provider!.stdout!.on("data", chunk => { pending += String(chunk); const end = pending.indexOf("\n"); if (end >= 0) {
      try { const message = JSON.parse(pending.slice(0, end)); assert(/^http:\/\/127\.0\.0\.1:\d+$/.test(message.url)); clearTimeout(timer); done(message.url); }
      catch (error) { clearTimeout(timer); reject(error); }
    } });
  });
  process.env.FINNOR_MODAL_SERVER_URL = ready;
  await database.admin.query("UPDATE finnor_os.compute_plane_cutover SET state='authoritative',accepted_job_epoch=3,minimum_claim_epoch=3,enforce_known_job_types=true,legacy_tenant_writes_allowed=false,activated_release_sha=$1,activated_at=clock_timestamp() WHERE singleton",
    [createHash("sha1").update(JSON.stringify(before)).digest("hex")]);
  const { POST: allocationPost } = await import("../../apps/api/app/api/allocations/[operation]/route");
  const { createUpstreamFixtureSupport } = await import("../../scripts/s5/owner-fixture.mjs");
  const { createDocument, appendDocumentVersion } = await import("../../packages/data-platform/src/index");
  const api = async (fixture: any, operation: string, body: unknown, handler = allocationPost) => {
    const response = await handler(new Request(`http://127.0.0.1/api/allocations/${operation}`, { method: "POST",
      headers: { "content-type": "application/json", "x-tenant-id": fixture.tenant, "x-user-id": fixture.principal, "x-user-role": "owner" }, body: JSON.stringify(body) }), { params: Promise.resolve({ operation }) });
    return { status: response.status, body: await response.json() };
  };
  // Reuse the original upstream owner fixture under its setup-only dev headers.
  // Every measured capability intake below uses signed auth with bypass off.
  const generated = spawnSync(process.env.FINNOR_S3_PYTHON, ["scripts/s3/reference.py"], { input: JSON.stringify({ operation: "equivalent" }), encoding: "utf8", timeout: 30_000 });
  assert.equal(generated.status, 0, generated.stderr);
  const day = 86_400_000, begin = new Date(Math.floor(Date.now() / day) * day - 128 * day).toISOString();
  const upstream = createUpstreamFixtureSupport({ admin: () => database!.admin, generatedRows: JSON.parse(generated.stdout).rows, begin, day, fixtures: {}, api,
    artifact: async (name: string, value: unknown) => { await save(`upstream/${name}`, value); return join(output, "upstream", name); } });
  const f = await upstream.fixture("native-budget-allocation", 1, [{ id: "cash", unit: "USD", capacity: 100, totalLimit: 100 }]);
  tenant = f.tenant; principal = f.principal;
  for (const label of ["A", "B", "C"]) await upstream.policy(f, label, { cash: 10 });
  await upstream.resource(f, "cash", "USD", "STOCK", ["100", "100"]);
  const development = await api(f, "clear", upstream.clearing(f, { A: ["1"], B: ["2"], C: ["4"] })); assert.equal(development.status, 200, JSON.stringify(development));
  for (const label of ["D", "E", "F"]) await upstream.policy(f, label, { cash: 10 });
  const heldout = await api(f, "clear", upstream.clearing(f, { D: ["2"], E: ["3"], F: ["5"] }, [], [], f.policies.slice(3))); assert.equal(heldout.status, 200, JSON.stringify(heldout));
  const dataset = { schema: "finnor.allocation-evolution-dataset.v1", seedCode, objectiveScale: 10,
    tasks: [{ id: "development", split: "development", allocationRef: development.body.certificate.ref }, { id: "holdout", split: "holdout", allocationRef: heldout.body.certificate.ref }] };
  await save("dataset.json", dataset); await save("upstream-allocations.json", { development, heldout, nativeModelRef: f.model.ref });
  const source = await database.db.withTenant(f.tenant, async connection => {
    const document = await createDocument(connection, { tenantId: f.tenant, kind: "evaluation_dataset", title: "Native Shinka budget qualification.json", provenance: { sourceSystem: "budget-ledger-qualification", createdBy: f.principal } });
    const version = await appendDocumentVersion(connection, { tenantId: f.tenant, documentId: document.documentId, bytes: Buffer.from(JSON.stringify(dataset)), mediaType: "application/json", format: "unknown", origin: "manual_upload", actor: f.principal });
    return { documentId: document.documentId, versionId: version.id };
  }, f.principal);
  const foreign = randomUUID();
  await database.admin.query("INSERT INTO finnor_os.users(id,tenant_id,email,role,status) VALUES($1,$2,$3,'owner','active')", [foreign, tenant, `${foreign}@native-budget.invalid`]);
  await database.admin.query("SELECT finnor_os.ensure_legacy_authority($1)", [tenant]);
  await database.admin.query("INSERT INTO finnor_os.employee_role_assignments(tenant_id,employee_id,role_id,resource_scope) SELECT $1,$2,id,'{\"kind\":\"tenant\"}'::jsonb FROM finnor_os.employee_roles WHERE tenant_id=$1 AND key='owner' ON CONFLICT DO NOTHING", [tenant, foreign]);
  const providerFactory = () => ({ name: "native-budget-proposal", async complete(options: any) {
    const response = `<NAME>select_all</NAME>\n<DESCRIPTION>Feasible independent fixture policy set.</DESCRIPTION>\n<CODE>\n\x60\x60\x60python\n${bestCode}\x60\x60\x60\n</CODE>`;
    modelJournal.push({ ordinal: modelJournal.length, phase, acceptedAt: new Date().toISOString(), tenantId: options.tenantId, runId: options.accounting?.runId ?? null,
      ownerAttemptId: options.accounting?.ownerAttemptId ?? null, traceId: options.traceId ?? null, purpose: options.purpose,
      harnessRunId: runCases[phase]?.runId ?? null, harnessJobId: runCases[phase]?.jobId ?? null,
      ownerContextQualification: "HARNESS_ACTIVE_ACCEPTED_RUN_CONTEXT_NOT_PROVIDER_SUPPLIED_IDENTITY",
      inputDigest: digest(JSON.stringify({ system: options.system, user: options.user })), responseDigest: digest(response),
      inputTokens: null, outputTokens: null, moneyUsd: null, qualification: "LOCAL_ADAPTER_CALL_WITH_UNREPORTED_USAGE_AND_NO_PROVIDER_CHARGE_EVIDENCE" });
    return response;
  } });
  const esmLlm = await import("@finnor/tools/llm"), routeLlm = createRequire(import.meta.url)("@finnor/tools/llm");
  esmLlm.registerProvider("native-budget-proposal", providerFactory);
  if (routeLlm.registerProvider !== esmLlm.registerProvider) routeLlm.registerProvider("native-budget-proposal", providerFactory);
  process.env.LLM_PROVIDER_REPAIR_BACKGROUND = "native-budget-proposal";
  http = await browserHttpFixture(database.admin, f.tenant, f.principal, foreign);
  assert.equal(process.env.AUTH_DEV_BYPASS, "0");
  await snapshot("before-success"); phase = "success"; tapEnabled = true;
  const success = await submit("native-budget-success", source); runCases.success = success; await save("run-cases.json", runCases);
  runCases.success.worker = await work(success.jobId);
  runCases.success.readback = await http.read(`capabilities/runs/${success.runId}`);
  const successfulRun = runCases.success.readback.body.run;
  assert.equal(runCases.success.readback.status, 200); assert.equal(successfulRun.status, "SUCCEEDED", JSON.stringify(runCases.success.readback));
  assert.equal(successfulRun.deadlineAt, success.originalDeadline);
  const result = successfulRun.result;
  assert.equal(result.optimizer.backend.commit, expectedCommit); assert.equal(result.optimizer.backend.name, "ShinkaEvolve");
  assert.equal(result.proposalCalls, 1); assert.equal(modelJournal.filter(row => row.phase === "success").length, 1);
  assert.equal(result.evaluations.length, 4); assert.equal(result.evaluations.filter((value: any) => value.split === "holdout").length, 2);
  assert.equal(result.holdoutAvailableToEvolution, false); assert.equal(result.holdout.allFeasible, true); assert(result.holdout.candidate > result.holdout.baseline);
  assert.equal(result.admission.status, "BLOCKED_EXTERNAL"); assert.equal(result.executionAuthorityGranted, false);
  const protocolAfterSuccess = await protocol(); assert.equal(createRequests(protocolAfterSuccess).length, 4);
  assert.equal(Object.keys(protocolAfterSuccess.sandboxes).length, 4);
  assert(Object.values(protocolAfterSuccess.sandboxes).every((value: any) => value.terminated && value.inputSupplied));
  const afterSuccess = await snapshot("after-success");
  assert.equal(quantities(afterSuccess.provider_budget_reservations!, "modal", "settled"), 4);
  assert.equal(quantities(afterSuccess.provider_budget_reservations!, "shinka", "settled"), 1);
  assert.equal(afterSuccess.provider_budget_dispatches!.filter(row => row.provider === "modal" && row.operation.endsWith(":create")).length, 4);
  assert.equal(afterSuccess.provider_budget_dispatches!.filter(row => row.provider === "modal" && row.operation.endsWith(":stdin")).length, 4);
  assert(freeCredit(afterSuccess.provider_budget_grants!, "modal") > 0, "The fixture must expose unused old-cap credit before the refusal");
  await save("protocol-after-success.json", protocolAfterSuccess); await save("run-cases.json", runCases);

  // Exactly the existing four Modal sandboxes exhaust the changed cap. The
  // Shinka cap permits its distinct logical attempt. Do not pre-reclaim grants.
  process.env.FINNOR_MODAL_MAX_RUNS_PER_TENANT_DAY = "4"; phase = "refusal";
  const refused = await submit("native-budget-second-provider-refusal", source); runCases.refusal = refused;
  assert.equal(refused.acceptedDay, success.acceptedDay, "This two-budget fixture must not silently cross an uncontrolled UTC boundary");
  await save("run-cases.json", runCases); runCases.refusal.worker = await work(refused.jobId);
  runCases.refusal.readback = await http.read(`capabilities/runs/${refused.runId}`);
  assert.equal(runCases.refusal.readback.status, 200);
  assert.equal(runCases.refusal.readback.body.run.status, "UNKNOWN", JSON.stringify(runCases.refusal.readback));
  assert.equal(runCases.refusal.readback.body.run.deadlineAt, refused.originalDeadline);
  const protocolAfterRefusal = await protocol(); assert.equal(createRequests(protocolAfterRefusal).length, 4);
  assert.equal(stdinRequests(protocolAfterRefusal).length, stdinRequests(protocolAfterSuccess).length);
  const afterRefusal = await snapshot("after-refusal");
  assert.equal(afterRefusal.provider_budget_reservations!.filter(row => row.owner_id === refused.runId && row.provider === "modal").length, 0);
  assert.equal(afterRefusal.provider_budget_dispatches!.filter(row => row.owner_id === refused.runId && row.provider === "modal").length, 0);
  assert.equal(quantities(afterRefusal.provider_budget_reservations!.filter(row => row.owner_id === refused.runId), "shinka", "reserved"), 1);
  const rolledBack = queryJournal.filter(row => row.phase === "refusal" && /ROLLBACK TO SAVEPOINT provider_budget_dispatch/i.test(row.query) && !row.error);
  assert(rolledBack.length > 0, "Observe the real atomic reservation rollback at the second provider budget");
  const freeBeforeReclaim = freeCredit(afterRefusal.provider_budget_grants!, "modal");
  assert.equal(freeBeforeReclaim, freeCredit(afterSuccess.provider_budget_grants!, "modal"), "A refused dispatch must roll back its cap-change reclamation too");
  await save("protocol-after-refusal.json", protocolAfterRefusal); await save("run-cases.json", runCases);

  // This is explicit operator cleanup in its own transaction, recorded as work.
  // Only proven unused escrow is reclaimed. The unresolved Shinka debit remains.
  phase = "reclamation"; const reclamationStarted = performance.now(), queryStart = queryJournal.length;
  const reclaimed = await database.db.withTenant(f.tenant, connection => reclaimProviderBudgetGrantsTx(connection,
    { tenantId: f.tenant, provider: "modal", metric: "capability_submissions", acceptedDay: success.acceptedDay, keepCap: 4 }));
  const reclamationElapsedMs = performance.now() - reclamationStarted, reclamationQueries = queryJournal.length - queryStart;
  const afterReclamation = await snapshot("after-reclamation");
  assert.equal(reclaimed, freeBeforeReclaim); assert.equal(freeCredit(afterReclamation.provider_budget_grants!, "modal"), 0);
  assert.equal(quantities(afterReclamation.provider_budget_reservations!, "modal", "settled"), 4);
  assert.equal(quantities(afterReclamation.provider_budget_reservations!, "shinka", "reserved"), 1);
  assert.deepEqual(afterReclamation.provider_budget_reservations, afterRefusal.provider_budget_reservations, "Reclamation must not change any debit");
  await save("reclamation.json", { acceptedDay: success.acceptedDay, operator: "EXPLICIT_PROVEN_UNUSED_GRANT_RECLAMATION", before: { unusedModalCredit: freeBeforeReclaim },
    after: { unusedModalCredit: 0 }, reclaimed, queryStart, queryEnd: queryJournal.length, databaseQueries: reclamationQueries, elapsedMs: reclamationElapsedMs,
    unresolvedShinkaDebitPreserved: true });
  phase = "checks";
  const invalid = await http.request("capabilities/runs", success.input, "invalid"), foreignRead = await http.read(`capabilities/runs/${success.runId}`, "other");
  assert.equal(invalid.status, 401); assert.equal(foreignRead.status, 404); await save("authority.json", { invalid, foreignRead, observed: http.observed });
  observed = { successRunId: success.runId, refusedRunId: refused.runId, acceptedDay: success.acceptedDay, nativeEvaluations: result.evaluations.length,
    providerCreates: createRequests(protocolAfterRefusal).length, providerStdinRequests: stdinRequests(protocolAfterRefusal).length, providerRpcRequests: protocolAfterRefusal.requests.length,
    modelCalls: modelJournal.length, atomicRefusals: rolledBack.length, freeModalCreditBeforeOperatorCleanup: freeBeforeReclaim, reclaimedUnusedModalCredit: reclaimed,
    unresolvedShinkaSubmissions: 1, money: "UNKNOWN", modelTokens: "UNKNOWN", liveProviderBillingVerified: false };
} catch (error) {
  failure = { error: String(error), stack: (error as Error)?.stack, phase };
  await save("failure.json", failure);
} finally {
  tapEnabled = false;
  if (database && tenant) try { await snapshot("final"); } catch (error) { cleanupErrors.push(`final-export:${String(error)}`); }
  try { await http?.close(); } catch (error) { cleanupErrors.push(`http-close:${String(error)}`); }
  try { await closePools(); await database?.stop(); } catch (error) { cleanupErrors.push(`database-stop:${String(error)}`); }
  if (provider && provider.exitCode === null && provider.signalCode === null) {
    await new Promise<void>(done => {
      const timer = setTimeout(() => { provider!.kill("SIGKILL"); }, 5000);
      provider!.once("exit", () => { clearTimeout(timer); done(); }); provider!.kill("SIGTERM");
    });
  }
  (pg.Client.prototype as any).query = originalQuery;
  await save("model-journal.json", modelJournal); await save("provider-query-journal.json", queryJournal);
  await save("roles.json", roleEvidence); await save("run-cases.json", runCases); await save("provider-log.json", { log: providerLog });
}
const after = await cut(), sourcesUnchanged = JSON.stringify(before) === JSON.stringify(after);
const status = !failure && !cleanupErrors.length && sourcesUnchanged ? "PASS" : "FAIL";
await save("result.json", { schema: "finnor.native-shinka-budget.v1", status, before, after, sourcesUnchanged, revision: execFileSync("git", ["rev-parse", "HEAD"], { encoding: "utf8" }).trim(),
  tenant, principal, expectedShinkaCommit: expectedCommit, observed, failure, cleanupErrors, limits: { shinkaDailyCap: 2, initialModalDailyCap: 100, refusalModalDailyCap: 4, deadlineMs: 300_000, generations: 2, disjointGrants: true },
  qualification: "PINNED_NATIVE_SHINKA_AND_ORIGINAL_NATIVE_S3_S4_S5_OWNERS; SIGNED_CAPABILITY_ROUTES_APP_ROLE_AND_REAL_QUEUE_WORKER_ROLE; OFFICIAL_MODAL_SDK_LOOPBACK_GRPC_FIXTURE_NEVER_EXECUTES_GUEST_CODE; NO_LIVE_BILLING_OR_ISOLATION_CLAIM" });
console.log(JSON.stringify({ output, status, sourcesUnchanged, failure }));
process.exit(status === "PASS" ? 0 : 1);

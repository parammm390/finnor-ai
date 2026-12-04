import { strict as assert } from "node:assert";
import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { createWriteStream, type WriteStream } from "node:fs";
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { availableParallelism, cpus, tmpdir, totalmem } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import EmbeddedPostgres from "embedded-postgres";
import pg from "pg";
import { installIncomingHttpProbe, installProbes, recordProbe, runWithTrace, sampleDatabaseWaits } from "./probes.mts";
import { canonicalSha, capabilityQuery, classes, csvBytes, expectedCapabilityRows, expectedDigest, expectedDigestSummary, freezeOffers, identity, sha, stableUuid, summary, threadText, type LedgerRow, type Manifest, type Offer, type Outcome } from "./contract.mts";
import { parseCpuList, startFamilySampler } from "./resources.mts";

const directory = dirname(fileURLToPath(import.meta.url));
const repo = resolve(directory, "../../../..");
const osRoot = join(repo, "finnor-os");
const args = process.argv.slice(2);
function option(name: string, fallback?: string): string {
  const index = args.indexOf(name);
  const value = index === -1 ? fallback : args[index + 1];
  if (!value) throw Error(`missing_option:${name}`);
  return value;
}
const manifestPath = resolve(option("--manifest", join(directory, "manifest.local.json")));
const output = resolve(option("--out"));
const label = option("--label", "local");
const manifestBytes = await readFile(manifestPath, "utf8");
const manifest = JSON.parse(manifestBytes) as Manifest;
const schedule = freezeOffers(manifest);
const scheduleDigest = sha(JSON.stringify(schedule));
await mkdir(output, { recursive: true });
// Refuse accidental overwriting of a completed or partial evidence directory.
const entries = await readdir(output);
if (entries.length) throw Error("evidence_directory_must_be_empty");
await writeFile(join(output, "manifest.json"), manifestBytes);
await writeFile(join(output, "schedule.json"), JSON.stringify({ schema: "finnor.k01-k11.schedule.v1", manifestSha256: sha(manifestBytes), scheduleSha256: scheduleDigest, offers: schedule }, null, 2));
if (args.includes("--freeze-only")) { console.log(JSON.stringify({ event: "K01_K11_FROZEN", offers: schedule.length, scheduleSha256: scheduleDigest })); process.exit(0); }
if (!process.execArgv.some(arg => arg === "--max-old-space-size=512")) throw Error("run_requires_node_--max-old-space-size=512");
if (!process.env.FINNOR_CAPABILITY_PYTHON) throw Error("FINNOR_CAPABILITY_PYTHON_must_name_the_pinned_real_analytics_python");
if (manifest.resourceEnvelope.workerProcesses !== 2 || manifest.resourceEnvelope.backgroundConcurrency !== 2 || manifest.resourceEnvelope.heavyConcurrency !== 1
  || manifest.resourceEnvelope.nodeOldSpaceMiB !== 512 || manifest.resourceEnvelope.postgresMaxConnections !== 40 || manifest.resourceEnvelope.applicationPoolMaxPerProcess !== 10
  || manifest.resourceEnvelope.queuePollMs !== 2000) throw Error("resource_envelope_mismatch");

const streams = new Map<string, WriteStream>();
let writeFailure: string | null = null;
function append(name: string, entry: unknown): void {
  let stream = streams.get(name);
  if (!stream) {
    stream = createWriteStream(join(output, name), { flags: "wx", highWaterMark: 1024 * 1024 });
    stream.on("error", error => { writeFailure = String(error); }); streams.set(name, stream);
  }
  stream.write(JSON.stringify(entry) + "\n");
}
const probes = installProbes({ processLabel: "api-harness", sink: event => append("spans.jsonl", event), retainLimit: 0, resourceIntervalMs: 1000 });
const load = (relative: string) => import(pathToFileURL(join(osRoot, relative)).href);
const sleep = (ms: number) => new Promise<void>(done => setTimeout(done, Math.max(0, ms)));
const stamp = (value: unknown): number | null => value === null || value === undefined ? null : value instanceof Date ? value.getTime() : new Date(String(value)).getTime();
let api: { origin: string; authOrigin: string; token: string; password: string; close(): Promise<void> } | null = null;
let postgres: EmbeddedPostgres | null = null;
let db: any = null;
let admin: pg.Client | null = null;
let postgresDirectory: string | null = null;
let workers: ChildProcess[] = [];
let workersStopping = false;
const workerFailures: Array<{ workClass: string; code: number | null; signal: string | null; atMs: number }> = [];
const workerProbeSnapshots: Record<string, unknown>[] = [];
let currentRows = new Map<string, LedgerRow>();
let workerMessages = 0;
let finished = false;
let finalReceipt: Record<string, unknown> | null = null;
let runFailed = false;
let restoreHttpProbe: (() => void) | null = null;
let interval: NodeJS.Timeout | null = null;
let pollInFlight: Promise<void> | null = null;
const workerReady: Record<string, unknown>[] = [];
const allRows: LedgerRow[] = [];
const curve: Record<string, unknown>[] = [];
let initialResource: Record<string, unknown> = {};
let unexpectedExternalFetches = 0;
let pointStartMs = 0;
let familySampler: Awaited<ReturnType<typeof startFamilySampler>> | null = null;
let currentPointId: string | null = null;
let pointQueueSamples: Array<{ atMs: number; classes: Array<{ workClass: string; awaitingVerification: number; queuedCount: number; oldestOfferedAgeMs: number }> }> = [];
const pendingHttp = new Set<Promise<void>>();
const tokens = new Map<string, string>();
const fixtures = new Map<string, { threadId: string; messageId: string; documentId: string; versionId: string; sourceSha256: string }>();

function finishRow(row: LedgerRow, outcome: Outcome, oracle: string, observed: Record<string, unknown> | null, failure: string | null = null) {
  if (row.terminalAtMs !== null) return;
  const now = Date.now();
  row.terminalAtMs = now; row.outcome = outcome; row.oracle = oracle; row.observed = observed; row.failure = failure;
  if (outcome === "correct_on_time" || outcome === "late") {
    row.verifiedAtMs = now; row.latencyMs = now - row.offeredAtMs;
    row.outcome = now <= row.deadlineAtMs ? "correct_on_time" : "late";
  }
  append("outcome-events.jsonl", { offerId: row.offerId, atMs: now, outcome: row.outcome, oracle, failure });
}

function onWorkerMessage(message: any) {
  workerMessages++;
  if (message.type === "probe") { append("spans.jsonl", message.event); return; }
  append("worker-events.jsonl", message);
  if (message.type === "stopped" && message.probeSnapshot) workerProbeSnapshots.push(message.probeSnapshot);
  const row = message.offerId ? currentRows.get(message.offerId) : undefined;
  if (!row || row.terminalAtMs !== null) return;
  if (message.jobId) row.jobId = message.jobId;
  if (message.type === "accepted") { row.acceptedAtMs = message.utcMs; row.queueCreatedAtMs = message.queueCreatedAtMs; }
  if (message.type === "handler-start") { row.handlerStartedAtMs ??= message.utcMs; }
  if (message.type === "handler-end") { row.handlerEndedAtMs = message.utcMs; }
  if (message.type === "admission-error") {
    if (message.durableAdmissionKnown) { row.acceptedAtMs = message.utcMs; row.failure = "post_admission_observation_failed:" + message.error; }
    else finishRow(row, "unfinished", "scheduled_admission_outcome_not_proven", null, message.error);
  }
}

async function spawnWorker(workClass: "BACKGROUND" | "HEAVY", workerUrl: string): Promise<ChildProcess> {
  const child = spawn(process.execPath, ["--max-old-space-size=512", "--import=tsx", join(directory, "worker.mts")], {
    cwd: osRoot, stdio: ["ignore", "pipe", "pipe", "ipc"],
    env: { ...process.env, DATABASE_URL: workerUrl, FINNOR_WORKLOAD_CLASS: workClass,
      FINNOR_WORKER_INSTANCE_ID: `k01-k11:${workClass.toLowerCase()}`, WORKER_CONCURRENCY: workClass === "BACKGROUND" ? "2" : "1", K01_K11_SOURCE_ROOT: repo },
  });
  workers.push(child);
  child.stdout?.on("data", chunk => append("worker-stdout.jsonl", { workClass, atMs: Date.now(), text: String(chunk).slice(0, 8192) }));
  child.stderr?.on("data", chunk => append("worker-stderr.jsonl", { workClass, atMs: Date.now(), text: String(chunk).slice(0, 8192) }));
  child.on("message", onWorkerMessage);
  child.on("exit", (code, signal) => {
    if (!workersStopping) { const event = { workClass, code, signal, atMs: Date.now() }; workerFailures.push(event); append("worker-unexpected-exits.jsonl", event); }
  });
  await new Promise<void>((done, reject) => {
    const timer = setTimeout(() => reject(Error(`worker_start_timeout:${workClass}`)), 45_000);
    child.once("error", error => { clearTimeout(timer); reject(error); });
    child.once("exit", code => { clearTimeout(timer); if (!finished) reject(Error(`worker_exited_before_ready:${workClass}:${code}`)); });
    child.on("message", (raw: any) => { if (raw.type === "ready") { workerReady.push(raw); clearTimeout(timer); done(); } });
  });
  return child;
}

async function seedTenant(tenantId: string, actorId?: string) {
  await admin!.query("INSERT INTO finnor_os.tenants(id,name) VALUES($1,$2)", [tenantId, "K01-K11 frozen synthetic qualification tenant"]);
  await admin!.query("SELECT finnor_os.ensure_legacy_authority($1)", [tenantId]);
  await admin!.query("INSERT INTO finnor_os.tenant_vertical_assignments(tenant_id,vertical_key,source_system,created_by) VALUES($1,'private_equity','k01-k11-fixture','system:k01-k11-fixture') ON CONFLICT(tenant_id) DO NOTHING", [tenantId]);
  if (actorId) {
    await admin!.query("INSERT INTO finnor_os.users(id,tenant_id,email,role,status) VALUES($1,$2,$3,'owner','active')", [actorId, tenantId, `${actorId}@test.invalid`]);
    await admin!.query("INSERT INTO finnor_os.employee_role_assignments(tenant_id,employee_id,role_id,resource_scope) SELECT $1,$2,id,'{\"kind\":\"tenant\"}'::jsonb FROM finnor_os.employee_roles WHERE tenant_id=$1 AND key='owner' ON CONFLICT DO NOTHING", [tenantId, actorId]);
  }
}

async function seedPoint(pointId: string, offers: Offer[]) {
  const { createDocument, appendDocumentVersion } = await load("packages/data-platform/src/index.ts");
  for (const label of ["heavy", "small"] as const) {
    const { tenantId, actorId } = identity(manifest.seed, pointId, label);
    await seedTenant(tenantId, actorId);
    const threadId = stableUuid(`thread:${tenantId}`), messageId = stableUuid(`message:${tenantId}`);
    await admin!.query("INSERT INTO finnor_os.employee_conversation_threads(id,tenant_id,owner_employee_id,title,revision) VALUES($1,$2,$3,'Frozen qualification conversation',2)", [threadId, tenantId, actorId]);
    await admin!.query("INSERT INTO finnor_os.employee_conversation_messages(id,tenant_id,thread_id,owner_employee_id,sequence,role,channel,author_employee_id,original_text,idempotency_key) VALUES($1,$2,$3,$4,1,'user','console',$4,$5,$6)", [messageId, tenantId, threadId, actorId, threadText, `seed-message:${tenantId}`]);
    const source = await db.withTenant(tenantId, async (connection: any) => {
      const document = await createDocument(connection, { tenantId, kind: "tabular_evidence", title: "Frozen concentration fixture.csv", provenance: { sourceSystem: "k01-k11-real-handler-benchmark", createdBy: actorId } });
      const version = await appendDocumentVersion(connection, { tenantId, documentId: document.documentId, bytes: csvBytes, mediaType: "text/csv", format: "unknown", origin: "manual_upload", actor: actorId });
      return { documentId: document.documentId, versionId: version.id, sourceSha256: version.byte_sha256 };
    }, actorId);
    assert.equal(source.sourceSha256, sha(csvBytes));
    fixtures.set(tenantId, { threadId, messageId, ...source });
    append("fixtures.jsonl", { pointId, tenantId, actorId, tenantLabel: label, threadId, messageId, ...source, bytesSha256: sha(csvBytes), querySha256: sha(capabilityQuery) });
  }
  const actionOffers = offers.filter(offer => offer.workClass === "signed_action_reject");
  if (actionOffers.length) await admin!.query("INSERT INTO finnor_os.domain_actions(id,tenant_id,action_type,status,payload,created_at,initiated_by) SELECT id::uuid,tenant::uuid,'record_finding','pending','{}'::jsonb,now()-interval '100 days',actor::uuid FROM jsonb_to_recordset($1::jsonb) AS x(id text,tenant text,actor text)", [JSON.stringify(actionOffers.map(offer => ({ id: offer.actionId, tenant: offer.tenantId, actor: offer.actorId })))]);
  const digests = offers.filter(offer => offer.workClass === "scheduled_learning_digest");
  // Each digest is the first real delivery of a unique scheduled tenant/day
  // obligation. Replaying the same already-digested tenant would inflate work.
  for (const offer of digests) await seedTenant(offer.tenantId);
  if (digests.length) await admin!.query("INSERT INTO finnor_os.domain_actions(id,tenant_id,action_type,status,payload) SELECT id::uuid,tenant::uuid,'record_finding',status,'{}'::jsonb FROM jsonb_to_recordset($1::jsonb) AS x(id text,tenant text,status text)", [JSON.stringify(digests.flatMap(offer => Array.from({ length: 10 }, (_, index) => ({ id: stableUuid(`digest-fixture:${offer.offerId}:${index}`), tenant: offer.tenantId, status: index < 5 ? "completed" : "failed" }))))]);
}

async function tokenFor(actorId: string): Promise<string> {
  const known = tokens.get(actorId); if (known) return known;
  const response = await fetch(`${api!.authOrigin}/auth/v1/token?grant_type=password`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ email: `${actorId}@test.invalid`, password: api!.password }) });
  const body = await response.json() as { access_token?: string };
  if (response.status !== 200 || !body.access_token) throw Error("real_bearer_login_failed");
  tokens.set(actorId, body.access_token); return body.access_token;
}

async function verifyAction(row: LedgerRow) {
  const result = await admin!.query(`SELECT a.status,a.tenant_id,a.business_effect_id,
      coalesce((SELECT jsonb_agg(jsonb_build_object('input',l.input,'output',l.output)) FROM finnor_os.action_log l WHERE l.domain_action_id=a.id AND l.step='rejected'),'[]'::jsonb) AS rejection_audits
    FROM finnor_os.domain_actions a WHERE a.id=$1`, [row.actionId]);
  const found = result.rows[0];
  const audits = found?.rejection_audits ?? [];
  const reason = `frozen explicit rejection ${row.offerId}`;
  const valid = found?.tenant_id === row.tenantId && found.status === "rejected" && found.business_effect_id === null && audits.length === 1 && audits[0].input?.by === row.actorId && audits[0].output?.reason === reason;
  finishRow(row, valid ? "correct_on_time" : "incorrect", "independent_sql_action_status_and_one_exact_actor_reason_audit", { status: found?.status, auditCount: audits.length, actorMatches: audits[0]?.input?.by === row.actorId, reasonMatches: audits[0]?.output?.reason === reason, businessEffectId: found?.business_effect_id }, valid ? null : "action_end_result_mismatch");
}

async function executeOffer(row: LedgerRow, background: ChildProcess) {
  row.dispatchAtMs = Date.now(); row.driverLagMs = row.dispatchAtMs - row.offeredAtMs;
  append("offers.jsonl", row);
  if (row.workClass === "scheduled_learning_digest") {
    background.send({ type: "enqueue-digest", offerId: row.offerId, tenantId: row.tenantId, obligationKey: row.obligationKey });
    return;
  }
  try {
    const fixture = fixtures.get(row.tenantId)!;
    const token = tokens.get(row.actorId!); if (!token) throw Error("prefetched_signed_identity_missing");
    const headers = { authorization: `Bearer ${token}`, "content-type": "application/json", "x-correlation-id": row.offerId,
      // Two stable client addresses. No per-request or per-offer quota evasion.
      "x-forwarded-for": row.tenantLabel === "heavy" ? "192.0.2.10" : "192.0.2.20" };
    const path = row.workClass === "signed_thread_read" ? `/api/threads/${fixture.threadId}` : row.workClass === "signed_action_reject" ? `/api/actions/${row.actionId}/reject` : "/api/capabilities/runs";
    const body = row.workClass === "signed_action_reject" ? { reason: `frozen explicit rejection ${row.offerId}` } : row.workClass === "capability_duckdb" ? {
      kind: "duckdb_query", idempotencyKey: row.offerId, timeoutMs: row.deadlineBudgetMs,
      datasets: [{ documentId: fixture.documentId, versionId: fixture.versionId, name: "sales", format: "csv" }], query: capabilityQuery, maxRows: 10,
    } : undefined;
    const remaining = row.deadlineAtMs - Date.now();
    if (remaining <= 0) { row.expiredByTransport = true; finishRow(row, "expired", "original_offer_deadline_elapsed_before_dispatch", null); return; }
    const response = await runWithTrace({ offerId: row.offerId, tenantId: row.tenantId, workClass: row.workClass, operation: "signed.http" }, () => fetch(api!.origin + path, { method: body ? "POST" : "GET", headers, body: body ? JSON.stringify(body) : undefined, signal: AbortSignal.timeout(Math.ceil(remaining)) }));
    if (row.terminalAtMs !== null) { append("after-censor-events.jsonl", { offerId: row.offerId, event: "late_http_headers", status: response.status, atMs: Date.now() }); await response.body?.cancel(); return; }
    row.statusCode = response.status;
    const value = await response.json() as any;
    append("http-results.jsonl", { offerId: row.offerId, atMs: Date.now(), status: response.status, error: value.error ?? value.code ?? null, acceptedRunId: value.run?.id ?? null });
    if (row.terminalAtMs !== null) return;
    if (!response.ok) {
      if (row.workClass === "capability_duckdb" && response.status >= 500) { row.failure = `transport:HTTP_${response.status}`; return; }
      finishRow(row, "rejected", "signed_handler_admission_response", { status: response.status, error: value.error ?? value.code ?? null }); return;
    }
    row.acceptedAtMs = Date.now();
    if (row.workClass === "signed_thread_read") {
      const valid = value.thread?.id === fixture.threadId && value.thread?.title === "Frozen qualification conversation" && value.messages?.length === 1
        && value.messages[0]?.id === fixture.messageId && value.messages[0]?.threadId === fixture.threadId && value.messages[0]?.originalText === threadText && value.messages[0]?.role === "user" && value.messages[0]?.sequence === 1;
      finishRow(row, valid ? "correct_on_time" : "incorrect", "literal_frozen_thread_and_message_oracle_independent_of_read_handler", { threadId: value.thread?.id, messageCount: value.messages?.length, textMatches: value.messages?.[0]?.originalText === threadText }, valid ? null : "thread_result_mismatch");
    } else if (row.workClass === "signed_action_reject") {
      if (value.status !== "rejected" || value.idempotent === true) finishRow(row, "incorrect", "distinct_action_must_transition_once", value, "unexpected_action_response");
      else await verifyAction(row);
    } else {
      if (typeof value.run?.id !== "string" || value.replayed === true) { finishRow(row, "incorrect", "unique_capability_admission", value, "unexpected_capability_admission"); return; }
      row.runId = value.run.id;
      const found = await admin!.query("SELECT job_id,created_at,deadline_at FROM finnor_os.capability_runs WHERE id=$1 AND tenant_id=$2 AND principal_id=$3", [row.runId, row.tenantId, row.actorId]);
      if (row.terminalAtMs !== null) return;
      if (found.rows.length !== 1 || !found.rows[0].job_id) { finishRow(row, "incorrect", "capability_admission_requires_one_durable_canonical_job", null); return; }
      row.jobId = found.rows[0].job_id;
      append("capability-admissions.jsonl", { offerId: row.offerId, runId: row.runId, jobId: row.jobId, offeredDeadlineAtMs: row.deadlineAtMs, admittedDeadlineAtMs: stamp(found.rows[0].deadline_at),
        admittedDeadlineExtensionMs: stamp(found.rows[0].deadline_at)! - row.deadlineAtMs, qualification: "the actual capability owner anchors timeout at admission; the scoring deadline stays at original offer and is never extended" });
    }
  } catch (error) {
    if (row.terminalAtMs !== null) { append("after-censor-events.jsonl", { offerId: row.offerId, event: "late_http_error", atMs: Date.now() }); return; }
    const timeout = error instanceof Error && ["TimeoutError", "AbortError"].includes(error.name);
    row.expiredByTransport = timeout;
    if (row.workClass === "capability_duckdb") {
      // A lost admission response does not prove no durable capability exists.
      // The observer resolves the original idempotency key without resubmission.
      row.failure = `transport:${String(error).slice(0, 1000)}`;
      return;
    }
    if (timeout && row.workClass === "signed_action_reject") {
      // The timeout is not proof that the action failed; independent readback can
      // still establish a late durable rejection without repeating the mutation.
      await verifyAction(row).catch(() => finishRow(row, "unfinished", "action_readback_failed_after_transport_timeout", null, String(error)));
    } else finishRow(row, timeout ? "expired" : "unfinished", "transport_failed_without_verified_expected_result", null, String(error).slice(0, 1000));
  }
}

async function pollOutcomes() {
  const uncertainCapabilities = [...currentRows.values()].filter(row => row.workClass === "capability_duckdb" && row.terminalAtMs === null && !row.jobId && row.failure?.startsWith("transport:"));
  if (uncertainCapabilities.length) {
    const found = await admin!.query("SELECT id,tenant_id,principal_id,idempotency_key,job_id,created_at,deadline_at FROM finnor_os.capability_runs WHERE idempotency_key=ANY($1::text[])", [uncertainCapabilities.map(row => row.offerId)]);
    for (const run of found.rows) {
      const row = currentRows.get(run.idempotency_key);
      if (!row || row.terminalAtMs !== null || row.tenantId !== run.tenant_id || row.actorId !== run.principal_id) continue;
      row.runId = run.id; row.jobId = run.job_id; row.acceptedAtMs = stamp(run.created_at);
      append("capability-response-reconciliation.jsonl", { offerId: row.offerId, runId: run.id, jobId: run.job_id, atMs: Date.now(), admittedDeadlineAtMs: stamp(run.deadline_at), originalDeadlineAtMs: row.deadlineAtMs, mutationRetried: false });
    }
  }
  const pending = [...currentRows.values()].filter(row => row.terminalAtMs === null && row.jobId);
  if (pending.length) {
    const result = await admin!.query(`SELECT j.id,j.tenant_id,j.type,j.status,j.attempts,j.accepted_at,j.started_at,j.completed_at,j.last_error,j.claim_fence,
        (SELECT min(d.started_at) FROM finnor_os.job_delivery_attempts d WHERE d.job_id=j.id) AS first_claim_at,
        r.id AS run_id,r.status AS run_status,r.principal_id,r.result,r.result_digest,r.sources,r.failure_code,r.deadline_at
      FROM finnor_os.jobs j LEFT JOIN finnor_os.capability_runs r ON r.job_id=j.id WHERE j.id=ANY($1::uuid[])`, [pending.map(row => row.jobId)]);
    const byJob = new Map(pending.map(row => [row.jobId, row]));
    for (const job of result.rows) {
      const row = byJob.get(job.id)!;
      row.queueCreatedAtMs = stamp(job.accepted_at);
      row.claimedAtMs = stamp(job.first_claim_at) ?? stamp(job.started_at) ?? row.claimedAtMs;
      row.jobCompletedAtMs = stamp(job.completed_at);
      if (row.claimedAtMs !== null) { row.timeToClaimMs = row.claimedAtMs - row.offeredAtMs; row.queueAgeMs = row.queueCreatedAtMs === null ? null : row.claimedAtMs - row.queueCreatedAtMs; }
      if (job.status !== "completed") {
        if (["dead_letter", "quarantined", "cancelled"].includes(job.status) || ["FAILED", "CANCELLED"].includes(job.run_status)) {
          const expired = /DEADLINE|TIMEOUT|EXPIRED/.test(String(job.failure_code ?? job.last_error));
          finishRow(row, expired ? "expired" : "incorrect", "real_queue_terminal_failure", { jobStatus: job.status, runStatus: job.run_status, failureCode: job.failure_code, attempts: job.attempts }, String(job.last_error ?? job.failure_code ?? "terminal_failure").slice(0, 1000));
        }
        continue;
      }
      if (row.workClass === "capability_duckdb") {
        if (!row.runId) continue;
        const fixture = fixtures.get(row.tenantId)!;
        const expectedSource = { documentId: fixture.documentId, versionId: fixture.versionId, sha256: sha(csvBytes), mediaType: "text/csv", sizeBytes: csvBytes.byteLength };
        const sourceIdentity = canonicalSha(job.sources) === canonicalSha([expectedSource]);
        const resultSourceIdentity = canonicalSha(job.result?.sources) === canonicalSha([{ name: "sales", sha256: sha(csvBytes), format: "csv", bytes: csvBytes.byteLength, source: expectedSource }]);
        const digestMatches = job.result !== null && canonicalSha(job.result) === job.result_digest;
        const columnIdentity = JSON.stringify(job.result?.columns) === JSON.stringify([{ name: "customer", type: "VARCHAR" }, { name: "revenue", type: "BIGINT" }, { name: "share", type: "DOUBLE" }]);
        const engineIdentity = job.result?.backend?.name === "duckdb" && job.result?.backend?.version === "1.4.5";
        const valid = job.tenant_id === row.tenantId && job.principal_id === row.actorId && job.run_id === row.runId && job.run_status === "SUCCEEDED"
          && JSON.stringify(job.result?.rows) === JSON.stringify(expectedCapabilityRows) && columnIdentity && engineIdentity && digestMatches && sourceIdentity && resultSourceIdentity && job.claim_fence >= 1
          && job.result?.truncated === false && job.result?.rowLimit === 10 && job.result?.querySha256 === sha(capabilityQuery) && job.result?.executionAuthorityGranted === false;
        finishRow(row, valid ? "correct_on_time" : "incorrect", "independent_literal_rows_columns_exact_source_tuples_canonical_digest_principal_and_completed_job", { rows: job.result?.rows, columns: job.result?.columns, resultDigest: job.result_digest, recomputedDigest: canonicalSha(job.result), digestMatches, sourceIdentity, resultSourceIdentity, columnIdentity, engineIdentity, tenantMatches: job.tenant_id === row.tenantId, principalMatches: job.principal_id === row.actorId, jobStatus: job.status, runStatus: job.run_status, attempts: job.attempts, claimFence: String(job.claim_fence), engine: job.result?.backend ?? null }, valid ? null : "capability_end_result_mismatch");
      } else {
        const found = await admin!.query("SELECT summary,details,digested_at FROM finnor_os.scan_findings WHERE tenant_id=$1 AND scan_type='learning_digest'", [row.tenantId]);
        const proposalCount = await admin!.query("SELECT count(*)::int AS count FROM finnor_os.learning_proposals WHERE tenant_id=$1", [row.tenantId]);
        const finding = found.rows[0];
        const statsMatch = finding && Object.entries(expectedDigest).every(([key, value]) => finding.details?.[key] === value);
        const valid = job.tenant_id === row.tenantId && found.rows.length === 1 && finding.summary === expectedDigestSummary && finding.digested_at === null && statsMatch && proposalCount.rows[0].count === 0;
        finishRow(row, valid ? "correct_on_time" : "incorrect", "independent_5_failed_5_completed_literal_digest_and_no_proposal", { findingCount: found.rows.length, summary: finding?.summary, details: finding?.details, learningProposalCount: proposalCount.rows[0].count, jobStatus: job.status, attempts: job.attempts }, valid ? null : "digest_end_result_mismatch");
      }
    }
  }
  const now = Date.now();
  const byClass = classes.map(workClass => {
    const rows = [...currentRows.values()].filter(row => row.workClass === workClass);
    const queued = rows.filter(row => row.dispatchAtMs !== null && row.acceptedAtMs !== null && row.terminalAtMs === null && row.handlerStartedAtMs === null);
    return { workClass, offered: rows.filter(row => row.dispatchAtMs !== null).length, awaitingVerification: rows.filter(row => row.dispatchAtMs !== null && row.terminalAtMs === null).length,
      queuedCount: queued.length, oldestOfferedAgeMs: queued.length ? Math.max(...queued.map(row => now - row.offeredAtMs)) : 0 };
  });
  append("queue-age.jsonl", { pointId: currentPointId, atMs: now, elapsedMs: now - pointStartMs, classes: byClass });
  pointQueueSamples.push({ atMs: now, classes: byClass });
  await sampleDatabaseWaits(admin!);
}

async function sourceHashes() {
  const paths = ["finnor-os/apps/worker/src/queue.ts", "finnor-os/packages/db/compute-governor.ts", "finnor-os/apps/worker/src/handlers/learning-digest.ts", "finnor-os/apps/worker/src/handlers/run-capability-provider.ts", "finnor-os/packages/orchestration/src/capabilities/repository.ts", "finnor-os/packages/tools/src/capabilities/python/duckdb_engine.py"];
  const result: Record<string, string | null> = {};
  for (const path of paths) result[path] = await readFile(join(repo, path)).then(sha).catch(() => null);
  const harness: Record<string, string> = {};
  for (const path of (await readdir(directory)).filter(path => /\.(mts|json)$/.test(path)).sort()) harness[path] = sha(await readFile(join(directory, path)));
  return { sourceFiles: result, harnessFiles: harness };
}

async function cleanup() {
  if (interval) { clearInterval(interval); interval = null; }
  await pollInFlight?.catch(() => undefined);
  await familySampler?.stop().catch(() => undefined);
  workersStopping = true;
  for (const worker of workers) { if (worker.connected) worker.send({ type: "stop" }); }
  await Promise.all(workers.map(worker => new Promise<void>(done => {
    if (worker.exitCode !== null) { done(); return; }
    const timer = setTimeout(() => { worker.kill("SIGKILL"); done(); }, 10_000);
    worker.once("exit", () => { clearTimeout(timer); done(); });
  })));
  await api?.close().catch(() => undefined);
  restoreHttpProbe?.();
  await db?.closePool().catch(() => undefined);
  await admin?.end().catch(() => undefined);
  await postgres?.stop().catch(() => undefined);
  if (postgresDirectory) await rm(postgresDirectory, { force: true, recursive: true }).catch(() => undefined);
  const finalProbeSnapshot = probes.stop();
  await writeFile(join(output, "probe-summary.json"), JSON.stringify({ parent: finalProbeSnapshot, workers: workerProbeSnapshots, workerFailures }, null, 2));
  await Promise.all([...streams.values()].map(stream => new Promise<void>(done => stream.end(done))));
}

// Keep a live watchdog during asynchronous embedded-postgres startup so a failed
// native start cannot silently exit zero while a top-level promise is unresolved.
const watchdog = setTimeout(() => { append("fatal.jsonl", { event: "watchdog", atMs: Date.now() }); process.exitCode = 1; void cleanup().finally(() => process.exit(1)); }, 60 * 60_000);
try {
  Object.assign(process.env, { NODE_ENV: "test", AUTH_DEV_BYPASS: "0", SECRETS_PROVIDER: "env", FINNOR_TEST_MANAGED_EXTENSIONS: "omit", LOG_LEVEL: "silent" });
  for (const name of ["RATE_LIMIT_PER_MINUTE", "RATE_LIMIT_IP_PER_MINUTE", "FINNOR_TENANT_INFLIGHT_LIMIT", "FINNOR_PRIORITY_AGING_SECONDS", "WORKER_JOB_LEASE_SECONDS", "FINNOR_WORKLOAD_CLASS", "FINNOR_DB_POOL_MAX", "FINNOR_ENVIRONMENT"]) delete process.env[name];
  const port = await new Promise<number>((done, reject) => {
    const server = createServer(); server.once("error", reject);
    server.listen(0, "127.0.0.1", () => { const address = server.address(); if (!address || typeof address === "string") { reject(Error("loopback_address_missing")); return; } server.close(() => done(address.port)); });
  });
  postgresDirectory = await mkdtemp(join(tmpdir(), "finnor-k01-k11-pg-"));
  postgres = new EmbeddedPostgres({ databaseDir: postgresDirectory, user: "finnor", password: "finnor", port, persistent: false,
    postgresFlags: ["-c", "unix_socket_directories=", "-c", "listen_addresses=127.0.0.1", "-c", "track_commit_timestamp=on", "-c", "max_connections=40"], onLog() {} });
  console.log(JSON.stringify({ event: "K01_K11_DATABASE_STARTING", label, scheduleSha256: scheduleDigest }));
  await postgres.initialise(); await postgres.start(); await postgres.createDatabase("finnor");
  const adminUrl = `postgres://finnor:finnor@127.0.0.1:${port}/finnor`;
  const { migrate } = await load("packages/db/migrate.ts");
  const migrations = await migrate(adminUrl);
  admin = new pg.Client({ connectionString: adminUrl, application_name: "k01-k11-observer" }); await admin.connect();
  await admin.query("ALTER ROLE finnor_app LOGIN PASSWORD 'finnor_app'");
  await admin.query("ALTER ROLE finnor_worker LOGIN PASSWORD 'finnor_worker'");
  await admin.query("UPDATE finnor_os.compute_plane_cutover SET state='authoritative',accepted_job_epoch=3,minimum_claim_epoch=3,enforce_known_job_types=true,legacy_tenant_writes_allowed=false,activated_release_sha=$1,activated_at=clock_timestamp() WHERE singleton", ["dca4921324fe138b5f44bdf81a7ac208d624aef4"]);
  process.env.DATABASE_URL = `postgres://finnor_app:finnor_app@127.0.0.1:${port}/finnor`;
  db = await load("packages/db/index.ts");
  const workerUrl = `postgres://finnor_worker:finnor_worker@127.0.0.1:${port}/finnor`;
  const pgSettings = (await admin.query("SELECT name,setting,unit FROM pg_settings WHERE name=ANY($1::text[]) ORDER BY name", [["server_version", "max_connections", "shared_buffers", "work_mem", "maintenance_work_mem", "max_worker_processes", "max_parallel_workers", "max_parallel_workers_per_gather", "effective_cache_size", "track_commit_timestamp"]])).rows;
  assert.equal(pgSettings.find(row => row.name === "max_connections")?.setting, "40");
  const beforeHashes = await sourceHashes();
  const affinityLine = (await readFile("/proc/self/status", "utf8")).split("\n").find(line => line.startsWith("Cpus_allowed_list:"));
  const actualCpuAffinity = affinityLine ? parseCpuList(affinityLine.split(":")[1]) : null;
  assert.deepEqual(actualCpuAffinity, manifest.resourceEnvelope.cpuAffinity, "cpu_affinity_must_match_frozen_manifest");
  initialResource = { label, localQualificationOnly: true, manifestSha256: sha(manifestBytes), scheduleSha256: scheduleDigest, repositoryHead: execFileSync("git", ["rev-parse", "HEAD"], { cwd: repo, encoding: "utf8" }).trim(),
    modifiedTrackedPaths: execFileSync("git", ["diff", "--name-only"], { cwd: repo, encoding: "utf8" }).trim().split("\n").filter(Boolean), nodeVersion: process.version, execArguments: process.execArgv,
    nodeOldSpaceMiB: 512, originalProductionEnvelopeAvailable: false, pgSettings, migrations, actualApplicationPoolMax: db.getPool().options.max,
    fixedPoolTopology: { apiHarness: 10, backgroundWorker: 10, heavyWorker: 10, observerDedicatedClient: 1, postgresMaxConnections: 40 },
    inheritedCpuAffinity: actualCpuAffinity,
    availableParallelism: availableParallelism(), hostLogicalCpuCount: cpus().length, cpuModel: cpus()[0]?.model, hostMemoryBytes: totalmem(),
    cgroupCpuMax: await readFile("/sys/fs/cgroup/cpu.max", "utf8").catch(() => null), cgroupMemoryMax: await readFile("/sys/fs/cgroup/memory.max", "utf8").catch(() => null), physicalMemoryCapBytes: null,
    fixedApiLimits: { ipPerMinute: 120, tenantPerMinute: 120, capabilityAdmissionPerTenantPerMinute: 20 },
    python: { executableProvided: true, requiredDuckdb: "1.4.5", engineThreads: 1, duckdbMemoryLimit: "128MB", providerRequestsExpected: 0 },
    computeGovernor: { expectedInvocations: 0, qualification: "this supported DuckDB path owns a local native child concurrency cap and does not call compute-governor" },
    model: { expectedCalls: 0, qualification: "no model-dependent action creation included" },
    handlerCpu: "process-shared overlapping handler windows; process.resource_interval CPU samples are disjoint; exclusive handler CPU unavailable",
    databaseLockTime: "instantaneous pg_stat_activity/pg_blocking_pids samples; SQL elapsed includes locks but is not exact lock duration",
    sourceHashes: beforeHashes,
  };
  await writeFile(join(output, "resource-envelope.json"), JSON.stringify(initialResource, null, 2));
  // Freeze fixtures before any measured request. Seeding is excluded from curve
  // intervals and does not borrow extra pools or alter API quotas.
  for (const point of manifest.points) { console.log(JSON.stringify({ event: "K01_K11_SEEDING", pointId: point.id })); await seedPoint(point.id, schedule.filter(offer => offer.pointId === point.id)); }
  const actors = manifest.points.flatMap(point => [identity(manifest.seed, point.id, "heavy").actorId, identity(manifest.seed, point.id, "small").actorId]);
  if (actors.length > 16) throw Error("existing_signed_fixture_supports_at_most_16_actors");
  const { authenticatedApiFixture } = await load("scripts/frontier5/x1/authenticated-api-fixture.mts");
  restoreHttpProbe = installIncomingHttpProbe(request => {
    const key = request.headers["x-correlation-id"];
    const row = typeof key === "string" ? currentRows.get(key) : undefined;
    return row ? { offerId: row.offerId, tenantId: row.tenantId, workClass: row.workClass, operation: "signed.actual_http_handler" } : null;
  });
  api = await authenticatedApiFixture(repo, actors[0], (event: unknown) => append("signed-transport.jsonl", event), { additionalActors: actors.slice(1), maximumActors: 16 });
  for (const actor of actors) await tokenFor(actor);
  // Import the real route owners before the timed schedule to separate common
  // process bootstrap from offered work. No response or business state is mocked.
  for (const path of ["apps/api/app/api/threads/[id]/route.ts", "apps/api/app/api/actions/[id]/reject/route.ts", "apps/api/app/api/capabilities/runs/route.ts"]) await load(path);
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async (...fetchArgs: Parameters<typeof fetch>) => {
    const target = new URL(typeof fetchArgs[0] === "string" ? fetchArgs[0] : fetchArgs[0] instanceof URL ? fetchArgs[0].href : fetchArgs[0].url);
    const local = target.hostname === "127.0.0.1" || target.hostname === "localhost";
    if (!local) { unexpectedExternalFetches++; recordProbe("provider.fetch", { local: false, host: target.hostname }); throw Error("LOCAL_PROFILE_UNEXPECTED_EXTERNAL_PROVIDER_REQUEST"); }
    return originalFetch(...fetchArgs);
  }) as typeof fetch;
  const background = await spawnWorker("BACKGROUND", workerUrl);
  await spawnWorker("HEAVY", workerUrl);
  familySampler = await startFamilySampler({ rootPid: process.pid, postgresBackendPid: (admin as any).processID, intervalMs: 1000, sink: sample => append("process-family.jsonl", sample) });
  for (const worker of workerReady) assert.equal(worker.poolMax, 10);
  await writeFile(join(output, "resource-envelope.json"), JSON.stringify({ ...initialResource, workers: workerReady }, null, 2));

  for (const point of manifest.points) {
    const carryIn: unknown[] = (await admin.query("SELECT id,type,workload_class,status,tenant_id,accepted_at FROM finnor_os.jobs WHERE status IN ('queued','running') ORDER BY accepted_at,id")).rows;
    append("point-boundaries.jsonl", { pointId: point.id, phase: "before", atMs: Date.now(), pendingHttp: pendingHttp.size, activeJobs: carryIn });
    assert.equal(pendingHttp.size, 0, "prior_point_http_still_active_cannot_claim_isolated_load_point");
    assert.equal(carryIn.length, 0, "prior_point_jobs_still_active_cannot_claim_isolated_load_point");
    assert.equal(workerFailures.length, 0, "worker_resource_topology_changed");
    if (manifest.alignment.alignToWindow) {
      const { rateLimitWindowMs: window, startPhaseMs: phase } = manifest.alignment;
      const now = Date.now(); const next = Math.ceil((now - phase) / window) * window + phase;
      console.log(JSON.stringify({ event: "K01_K11_ALIGNING", pointId: point.id, waitMs: next - now }));
      while (Date.now() < next) await sleep(Math.min(1000, next - Date.now()));
    }
    pointStartMs = Date.now(); currentPointId = point.id; pointQueueSamples = [];
    const offers = schedule.filter(offer => offer.pointId === point.id);
    currentRows = new Map(offers.map(offer => [offer.offerId, { ...offer, offeredAtMs: pointStartMs + offer.offsetMs, deadlineAtMs: pointStartMs + offer.offsetMs + offer.deadlineBudgetMs,
      dispatchAtMs: null, driverLagMs: null, acceptedAtMs: null, verifiedAtMs: null, terminalAtMs: null, outcome: "unfinished", statusCode: null, jobId: null, runId: null,
      queueCreatedAtMs: null, claimedAtMs: null, handlerStartedAtMs: null, handlerEndedAtMs: null, jobCompletedAtMs: null, latencyMs: null, queueAgeMs: null, timeToClaimMs: null,
      oracle: "not_yet_observed", observed: null, failure: null, expiredByTransport: false, censoredAtMs: null,
    } satisfies LedgerRow]));
    append("point-events.jsonl", { event: "start", pointId: point.id, atMs: pointStartMs, actualRateLimitPhaseMs: pointStartMs % manifest.alignment.rateLimitWindowMs, offers: offers.length, durationMs: point.durationMs });
    console.log(JSON.stringify({ event: "K01_K11_POINT_STARTED", pointId: point.id, offers: offers.length, atMs: pointStartMs }));
    interval = setInterval(() => {
      if (pollInFlight) return;
      pollInFlight = runWithTrace({ operation: "outcome.observer" }, pollOutcomes).catch(error => { append("observer-errors.jsonl", { pointId: point.id, atMs: Date.now(), error: String(error) }); }).finally(() => { pollInFlight = null; });
    }, manifest.resourceEnvelope.observerIntervalMs);
    // The next offer is driven only by the frozen clock. It never waits for any
    // preceding handler, HTTP response, permit, queue claim or outcome observer.
    for (const offer of offers) {
      const target = pointStartMs + offer.offsetMs;
      if (target > Date.now()) await sleep(target - Date.now());
      const row = currentRows.get(offer.offerId)!;
      const pending = executeOffer(row, background); pendingHttp.add(pending);
      void pending.finally(() => pendingHttp.delete(pending));
    }
    if (Date.now() < pointStartMs + point.durationMs) await sleep(pointStartMs + point.durationMs - Date.now());
    const endOfArrivals = Date.now();
    const maxDeadline = Math.max(...[...currentRows.values()].map(row => row.deadlineAtMs));
    // Bounded censoring is explicit. Completion after arrival stop counts only
    // against the original offer deadline and the original arrival denominator.
    while ([...currentRows.values()].some(row => row.terminalAtMs === null) && Date.now() < maxDeadline + 1000) await sleep(100);
    await Promise.race([Promise.allSettled([...pendingHttp]), sleep(1000)]);
    if (pendingHttp.size) append("observer-errors.jsonl", { pointId: point.id, atMs: Date.now(), error: "HTTP_TASKS_STILL_RUNNING_AT_BOUNDED_CENSOR", count: pendingHttp.size });
    clearInterval(interval); interval = null; await pollInFlight;
    await runWithTrace({ operation: "outcome.final_observer" }, pollOutcomes);
    const censoredAt = Date.now();
    const carryOut = (await admin.query("SELECT id,type,workload_class,status,tenant_id,accepted_at FROM finnor_os.jobs WHERE status IN ('queued','running') ORDER BY accepted_at,id")).rows;
    append("point-boundaries.jsonl", { pointId: point.id, phase: "after", atMs: censoredAt, pendingHttp: pendingHttp.size, activeJobs: carryOut });
    for (const row of currentRows.values()) {
      if (row.terminalAtMs === null) { row.outcome = "unfinished"; row.censoredAtMs = censoredAt; row.terminalAtMs = censoredAt; row.oracle = "no_verified_terminal_result_before_censor"; }
      allRows.push(row); append("outcome-ledger.jsonl", row);
    }
    const rows = [...currentRows.values()];
    const byClass = Object.fromEntries(classes.map(workClass => [workClass, summary(rows.filter(row => row.workClass === workClass), point.durationMs)]));
    const byTenant = Object.fromEntries(["heavy", "small", "scheduled-obligation"].map(tenant => [tenant, summary(rows.filter(row => row.tenantLabel === tenant), point.durationMs)]));
    const fairnessRows = rows.filter(row => row.workClass === "capability_duckdb" && row.sequence < 20);
    const initialHeavy = fairnessRows.find(row => row.tenantLabel === "heavy");
    const initialSmall = fairnessRows.find(row => row.tenantLabel === "small");
    const smallAcceptedBeforeHeavyHandlerEnd = initialSmall?.acceptedAtMs != null && initialHeavy?.handlerEndedAtMs != null ? initialSmall.acceptedAtMs < initialHeavy.handlerEndedAtMs : null;
    const smallWaitingWhileHeavyActive = initialSmall?.acceptedAtMs != null && initialSmall?.handlerStartedAtMs != null && initialHeavy?.handlerStartedAtMs != null && initialHeavy?.handlerEndedAtMs != null
      ? Math.max(initialSmall.acceptedAtMs, initialHeavy.handlerStartedAtMs) < Math.min(initialSmall.handlerStartedAtMs, initialHeavy.handlerEndedAtMs) : null;
    const fairness = { initialBurst: fairnessRows.map(row => ({ offerId: row.offerId, tenant: row.tenantLabel, offsetMs: row.offsetMs, acceptedAtMs: row.acceptedAtMs, claimedAtMs: row.claimedAtMs, handlerStartedAtMs: row.handlerStartedAtMs, handlerEndedAtMs: row.handlerEndedAtMs, verifiedAtMs: row.verifiedAtMs, outcome: row.outcome })),
      smallAcceptedBeforeHeavyHandlerEnd, smallWaitingWhileHeavyActive,
      smallTenantServed: rows.some(row => row.tenantLabel === "small" && row.outcome === "correct_on_time"),
      smallCapabilityServed: fairnessRows.some(row => row.tenantLabel === "small" && row.outcome === "correct_on_time"),
      originalFairnessBudget: null, originalFairnessPreserved: null };
    const arrivalWindowEnd = pointStartMs + point.durationMs;
    const verifiedWithinArrivalWindowCount = rows.filter(row => row.outcome === "correct_on_time" && row.verifiedAtMs !== null && row.verifiedAtMs <= arrivalWindowEnd).length;
    const verifiedDuringDrainCount = rows.filter(row => row.verifiedAtMs !== null && row.verifiedAtMs > arrivalWindowEnd).length;
    const quarter = Math.min(15000, point.durationMs / 2);
    const backlogWindow = (start: number, end: number) => {
      const samples = pointQueueSamples.filter(sample => sample.atMs >= start && sample.atMs <= end);
      return Object.fromEntries(classes.map(workClass => {
        const values = samples.flatMap(sample => sample.classes.filter(value => value.workClass === workClass));
        return [workClass, { samples: values.length, meanAwaitingVerification: values.length ? values.reduce((sum, value) => sum + value.awaitingVerification, 0) / values.length : null,
          meanQueuedCount: values.length ? values.reduce((sum, value) => sum + value.queuedCount, 0) / values.length : null,
          meanOldestOfferedAgeMs: values.length ? values.reduce((sum, value) => sum + value.oldestOfferedAgeMs, 0) / values.length : null,
          maxOldestOfferedAgeMs: values.length ? Math.max(...values.map(value => value.oldestOfferedAgeMs)) : null }];
      }));
    };
    const pointResult = { pointId: point.id, pointStartMs, offersPerSecond: point.offersPerSecond, arrivalDurationMs: point.durationMs, actualArrivalWindowEndedAtMs: endOfArrivals, drainMs: censoredAt - endOfArrivals,
      ...summary(rows, point.durationMs), byClass, byTenant, fairness, originalInteractiveP95Ms: manifest.originalInteractiveP95Ms, originalP95Preserved: null,
      throughputInterpretation: "correctOnTimePerMinute is finite-cohort goodput normalized by arrival duration; it is not automatically sustainable capacity",
      verifiedWithinArrivalWindowCount, verifiedWithinArrivalWindowPerMinute: verifiedWithinArrivalWindowCount * 60000 / point.durationMs, verifiedDuringDrainCount,
      elapsedThroughCensorMs: censoredAt - pointStartMs, goodputPerElapsedMinute: rows.filter(row => row.outcome === "correct_on_time").length * 60000 / (censoredAt - pointStartMs),
      arrivalWindowUnfinishedCount: rows.filter(row => row.terminalAtMs === null || row.terminalAtMs > arrivalWindowEnd).length,
      initialBacklog: backlogWindow(pointStartMs, pointStartMs + quarter), finalBacklog: backlogWindow(arrivalWindowEnd - quarter, arrivalWindowEnd),
      pendingHttpAtCensor: pendingHttp.size, activeJobsAtCensor: carryOut.length, loadPointIsolation: "requires_zero_pending_http_and_active_jobs_before_next_point",
      qualifiedFor100xClaim: false, observedApi429: rows.filter(row => row.statusCode === 429).length, unexpectedExternalFetches };
    curve.push(pointResult);
    await writeFile(join(output, "saturation-curve.json"), JSON.stringify({ schema: "finnor.k01-k11.curve.v1", label, scheduleSha256: scheduleDigest, qualificationGaps: manifest.qualificationGaps, points: curve }, null, 2));
    console.log(JSON.stringify({ event: "K01_K11_POINT_FINISHED", pointId: point.id, ...summary(rows, point.durationMs), api429: pointResult.observedApi429 }));
  }
  assert.equal(allRows.length, schedule.length);
  assert.equal(workerFailures.length, 0, "worker_resource_topology_changed");
  assert.equal(pendingHttp.size, 0, "http_tasks_active_after_final_censor");
  assert.equal(new Set(allRows.map(row => row.offerId)).size, schedule.length);
  assert.deepEqual(await sourceHashes(), initialResource.sourceHashes, "source_or_harness_changed_during_curve");
  assert.equal(writeFailure, null, "raw_evidence_stream_failure");
  finished = true;
  finalReceipt = { schema: "finnor.k01-k11.complete.v1", label, completed: true, qualifiedFor100xClaim: false, offers: allRows.length, ledgerRows: allRows.length,
    scheduleSha256: scheduleDigest, unexpectedExternalFetches, workerMessages, reason: "controlled local real-handler curve; original production SLO/resource/provider contract unavailable", completedAt: new Date().toISOString() };
} catch (error) {
  runFailed = true;
  process.exitCode = 1;
  await writeFile(join(output, "FAILED.json"), JSON.stringify({ completed: false, error: String(error), stack: error instanceof Error ? error.stack : null, atMs: Date.now() }, null, 2));
  console.error(JSON.stringify({ event: "K01_K11_FAILED", error: String(error) }));
} finally {
  clearTimeout(watchdog);
  try { await cleanup(); } catch (error) { runFailed = true; console.error(JSON.stringify({ event: "K01_K11_CLEANUP_FAILED", error: String(error) })); }
  if (writeFailure !== null) runFailed = true;
  if (workerFailures.length || workerProbeSnapshots.length !== workers.length || workerProbeSnapshots.some((value: any) => value.sinkFailures !== 0 || value.pendingQueries !== 0 || value.openTransactions !== 0)) {
    runFailed = true;
    await writeFile(join(output, "FAILED-INTEGRITY.json"), JSON.stringify({ reason: "worker_lifecycle_or_probe_integrity", workerFailures, workerProbeSnapshots }, null, 2));
  }
  if (!runFailed && finalReceipt) {
    await writeFile(join(output, "COMPLETE.json"), JSON.stringify(finalReceipt, null, 2));
    console.log(JSON.stringify({ event: "K01_K11_COMPLETE", ...finalReceipt }));
  }
  // embedded-postgres shutdown may assign an exit code; the evidence disposition
  // remains the benchmark's authority after all cleanup has completed.
  process.exitCode = runFailed ? 1 : 0;
}

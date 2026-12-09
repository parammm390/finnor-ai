// One sealed-pilot case through the real objective intake route and installed worker handlers.
// The cohort file stays outside the repository; only its digest is committed.
import { execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readFile, rename, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import EmbeddedPostgres from "embedded-postgres";
import pg from "pg";
import { assertDisposableDatabaseTarget } from "../../../packages/db/production-target-guard";
import type { LLMProvider } from "@finnor/tools";

const [cohortPath, caseId, outputDir] = process.argv.slice(2);
if (!cohortPath || !caseId || !outputDir) throw new Error("Use run-case.mts <sealed-cohort.json> <case-id> <output-directory>");
const cohortBytes = await readFile(resolve(cohortPath));
const cohort = JSON.parse(cohortBytes.toString("utf8")) as {
  cases: Array<{ id: string; stage: string; instruction: string; requestedPredicate: string;
    source: { title: string; url: string; sha256: string }; exhibits: Array<{ id: string; text: string }> }>;
};
const pilotCase = cohort.cases.find(row => row.id === caseId);
if (!pilotCase) throw new Error(`Unknown case ${caseId}.`);
const deadlineSeconds = Number(process.env.PILOT_DEADLINE_SECONDS ?? 120);
const runId = randomUUID();
// PILOT_MODEL=bedrock keeps the authorized Bedrock key and FINNOR's own model routes; otherwise only the local observer runs.
const useBedrock = process.env.PILOT_MODEL === "bedrock";
if (useBedrock && !process.env.AWS_BEARER_TOKEN_BEDROCK) throw new Error("PILOT_MODEL=bedrock needs AWS_BEARER_TOKEN_BEDROCK.");
const keep = new Set(["PATH", "HOME", "USER", "LANG", "LC_ALL", "TMPDIR", "TZ", ...(useBedrock ? ["AWS_BEARER_TOKEN_BEDROCK", "AWS_BEDROCK_REGION", "AWS_REGION", "FINNOR_PROJECT_REGION"] : [])]);
for (const name of Object.keys(process.env)) if (!keep.has(name)) delete process.env[name];
if (useBedrock && !process.env.AWS_BEDROCK_REGION) {
  const selectedRegion = process.env.AWS_REGION ?? process.env.FINNOR_PROJECT_REGION;
  if (selectedRegion) process.env.AWS_BEDROCK_REGION = selectedRegion;
}
Object.assign(process.env, {
  NODE_ENV: "test", FINNOR_TEST_MANAGED_EXTENSIONS: "omit", SECRETS_PROVIDER: "env",
  ...(useBedrock ? {} : {
    LLM_PROVIDER_PLANNING: "pilot-local-observer", LLM_PROVIDER_ANSWER: "pilot-local-observer",
    LLM_PROVIDER_UNDERSTANDING: "pilot-local-observer",
  }),
});

const git = (args: string[]) => execFileSync("git", args, { encoding: "utf8" }).trim();
const sha256 = (value: string | Buffer) => createHash("sha256").update(value).digest("hex");
const normalize = (text: string) => text.trim().replace(/\s+/g, " ");
const report = {
  schema: "finnor.pe.sealed-pilot.case-observation.v1", runId, caseId, stage: pilotCase.stage,
  cohortSha256: sha256(cohortBytes), requestedPredicate: pilotCase.requestedPredicate,
  build: {
    revision: git(["rev-parse", "HEAD"]), patchSha256: sha256(git(["diff", "--binary", "HEAD"])),
    runnerSha256: sha256(await readFile(new URL(import.meta.url), "utf8")), node: process.version,
  },
  model: useBedrock ? "amazon-bedrock (FINNOR default routes)" : "local diagnostic observer",
  qualification: "Internal pilot. Owner intake over signed loopback fixture auth, real objective route and worker handlers; the only external calls are model calls when PILOT_MODEL=bedrock.",
  deadlineSeconds, released: [] as Array<Record<string, unknown>>, modelCalls: [] as Array<Record<string, unknown>>,
  intake: null as unknown, loop: null as unknown, steps: [] as unknown[], plannerAttempts: [] as unknown[],
  actions: [] as unknown[], effects: [] as unknown[], jobs: [] as unknown[], llmCalls: [] as unknown[],
  startedAt: new Date().toISOString(), finishedAt: null as string | null,
  status: "RUNNING", failure: null as { boundary: string; message: string } | null,
};
await mkdir(resolve(outputDir), { recursive: true });
const file = join(resolve(outputDir), `${caseId}-${runId}.json`);
async function save() {
  await writeFile(file + ".pending", JSON.stringify(report, null, 2) + "\n", { mode: 0o600 });
  await rename(file + ".pending", file);
}

function pdf(text: string) {
  const lines = [""];
  for (const word of normalize(text).split(" ")) {
    if (word.length > 80) throw new Error("Exhibit contains an overlong word.");
    const last = lines.at(-1) ?? "";
    const next = last ? `${last} ${word}` : word;
    if (next.length <= 80) lines[lines.length - 1] = next;
    else lines.push(word);
  }
  const pages: string[][] = [];
  for (let i = 0; i < lines.length; i += 51) pages.push(lines.slice(i, i + 51));
  const objects = ["<< /Type /Catalog /Pages 2 0 R >>", "", "<< /Type /Font /Subtype /Type1 /BaseFont /Courier >>"];
  const kids: string[] = [];
  for (const page of pages) {
    const data = `BT /F1 10 Tf 14 TL 40 750 Td\n${page.map(line => `(${line.replace(/[\\()]/g, "\\$&")}) Tj`).join(" T*\n")}\nET\n`;
    objects.push(`<< /Length ${Buffer.byteLength(data)} >>\nstream\n${data}endstream`);
    const contents = objects.length;
    objects.push(`<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 3 0 R >> >> /Contents ${contents} 0 R >>`);
    kids.push(`${objects.length} 0 R`);
  }
  objects[1] = `<< /Type /Pages /Kids [${kids.join(" ")}] /Count ${kids.length} >>`;
  let body = "%PDF-1.4\n";
  const offsets = objects.map((value, index) => {
    const offset = Buffer.byteLength(body);
    body += `${index + 1} 0 obj\n${value}\nendobj\n`;
    return offset;
  });
  const xref = `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n${offsets.map(value => `${String(value).padStart(10, "0")} 00000 n \n`).join("")}`;
  return Buffer.from(body + `${xref}trailer\n<< /Root 1 0 R /Size ${objects.length + 1} >>\nstartxref\n${Buffer.byteLength(body)}\n%%EOF\n`);
}

let boundary = "database";
let postgres: EmbeddedPostgres | undefined;
let admin: pg.Client | undefined;
let stop: (() => Promise<void>) | undefined;

async function run() {
  const port = await new Promise<number>((accept, reject) => {
    const server = createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      server.close(() => address && typeof address !== "string" ? accept(address.port) : reject(new Error("No loopback port")));
    });
  });
  postgres = new EmbeddedPostgres({ databaseDir: await mkdtemp(join(tmpdir(), "finnor-pilot-")), user: "pilot_admin", password: "local-fixture", port, persistent: false });
  await postgres.initialise();
  await postgres.start();
  await postgres.createDatabase("pilot");
  const url = `postgres://pilot_admin:local-fixture@127.0.0.1:${port}/pilot`;
  assertDisposableDatabaseTarget(url, "Sealed pilot fixture");
  const { migrate } = await import("../../../packages/db/migrate");
  await migrate(url);
  admin = new pg.Client({ connectionString: url });
  await admin.connect();
  await admin.query("ALTER ROLE finnor_app LOGIN PASSWORD 'local-fixture'; ALTER ROLE finnor_worker LOGIN PASSWORD 'local-fixture'");
  await admin.query("SET app.test_vertical_mode='explicit'");
  const appUrl = `postgres://finnor_app:local-fixture@127.0.0.1:${port}/pilot`;
  const workerUrl = `postgres://finnor_worker:local-fixture@127.0.0.1:${port}/pilot`;
  process.env.DATABASE_URL = appUrl;

  boundary = "fixture setup";
  const { closePool, configureTenantVertical } = await import("@finnor/db");
  const { createDefaultPluginRegistry, registerProvider } = await import("@finnor/orchestration");
  const { configureAgentProfile } = await import("../../../packages/orchestration/src/workforce-runtime");
  const { attachDocumentTx, createDeal, peTransaction } = await import("@finnor/private-equity");
  const { ingestArtifact, bindArtifact } = await import("@finnor/artifacts");
  const { browserHttpFixture } = await import("../../v2/browser-http-fixture.mjs");
  const { startHeartbeat } = await import("../../../apps/worker/src/heartbeat");
  const { readWorkerFleetReadiness } = await import("../../../apps/api/lib/worker-readiness");
  const { JobQueue } = await import("../../../apps/worker/src/queue");
  const { runObjectiveIteration } = await import("../../../apps/worker/src/handlers/run-objective-iteration");
  const { runWorkforceAssignment } = await import("../../../apps/worker/src/handlers/run-workforce-assignment");
  const { PRODUCTION_JOB_CONTRACTS } = await import("../../../apps/worker/src/job-contracts");
  const tenant = randomUUID(), actor = randomUUID(), custodian = randomUUID(), company = randomUUID(), role = randomUUID(), setupRole = randomUUID();
  const owner = { tenantId: tenant, userId: custodian, employeeId: custodian, role: "owner" as const };
  await admin.query("INSERT INTO finnor_os.tenants(id,client_key,name) VALUES($1,$2,'Sealed pilot')", [tenant, runId]);
  await admin.query("INSERT INTO finnor_os.users(id,tenant_id,email,role,status,display_name) VALUES($1,$3,$4,'owner','active','Pilot Deal Lead'),($2,$3,$5,'owner','active','Fixture Custodian')",
    [actor, custodian, tenant, `${actor}@pilot.test.invalid`, `${custodian}@pilot.test.invalid`]);
  await admin.query("INSERT INTO finnor_os.external_organizations(id,tenant_id,organization_key,name,kind) VALUES($1,$2,$3,$4,'other')", [company, tenant, runId, `Case ${caseId}`]);
  await admin.query("INSERT INTO finnor_os.employee_roles(id,tenant_id,key,name) VALUES($1,$2,'pilot-deal-lead','Pilot Deal Lead'),($3,$2,'fixture-custodian','Fixture Custodian')", [role, tenant, setupRole]);
  await admin.query("INSERT INTO finnor_os.employee_role_assignments(tenant_id,employee_id,role_id,resource_scope) VALUES($1,$2,$4,'{\"kind\":\"tenant\"}'::jsonb),($1,$3,$5,'{\"kind\":\"tenant\"}'::jsonb)", [tenant, actor, custodian, role, setupRole]);
  await admin.query("INSERT INTO finnor_os.role_authority_grants(tenant_id,role_id,capability,resource_type,effect,max_risk,approval_required) VALUES($1,$2,'query:*','*','allow','low',false),($1,$3,'*','*','allow','high',false)", [tenant, role, setupRole]);
  await configureTenantVertical({ tenantId: tenant, verticalKey: "private_equity", expectedVersion: 0, createdBy: custodian, sourceSystem: "fixture:sealed-pilot" });
  const deal = String((await createDeal({ auth: owner }, {
    name: `Case ${caseId}`, targetOrganizationId: company, dealLeadEmployeeId: actor,
    signedLoiAt: new Date(Date.now() - 86_400_000), targetClosingAt: new Date(Date.now() + 30 * 86_400_000),
  })).row.id);
  const root = { entityType: "pe_deal", entityId: deal } as const;
  await configureAgentProfile(tenant, createDefaultPluginRegistry(), {
    key: "sealed-pilot-readonly", name: "Sealed pilot read-only", actor: owner,
    capabilityGrants: [{ kind: "query", capability: "query:pe_world_state" }, { kind: "check", capability: "check:objective_success" }],
    autonomyLimits: { maxActions: 1, maxQueries: 11, maxReplans: 4, maxPlannerCalls: 4, maxWallClockMs: deadlineSeconds * 1000 },
  });
  for (const exhibit of pilotCase!.exhibits) {
    const artifact = await ingestArtifact(owner, {
      title: `${exhibit.id} – ${pilotCase!.source.title}.pdf`, bytes: pdf(exhibit.text), origin: "manual_upload",
      sourceSystem: "public:sec-edgar", sourceRef: `${pilotCase!.source.url}#sha256=${pilotCase!.source.sha256}`,
    });
    const pages = artifact.ir.nodes.filter(node => node.kind === "page");
    const pageText = pages.map(page => typeof page.data.text === "string" ? page.data.text : "").join(" ");
    const textVerified = normalize(pageText) === normalize(exhibit.text);
    if (!pages[0]) throw new Error(`${exhibit.id} missing page anchor`);
    await bindArtifact(owner, artifact.documentId, {
      versionId: artifact.version.id, anchorId: pages[0].id, anchorHash: pages[0].hash,
      targetKind: "canonical_entity", targetEntityType: "pe_deal", targetId: deal,
    });
    await peTransaction({ auth: owner }, (_db, client) => attachDocumentTx(client, { auth: owner }, {
      dealId: deal, entity: root, documentId: artifact.documentId, linkRole: "source",
    }));
    report.released.push({ id: exhibit.id, documentId: artifact.documentId, versionId: artifact.version.id, byteSha256: artifact.version.byte_sha256, pages: pages.length, textVerified });
  }
  const observer = (): LLMProvider => ({
    name: "pilot-local-observer", contextWindowTokens: 131072,
    async complete(options) {
      report.modelCalls.push({
        purpose: options.purpose,
        exposedExhibits: pilotCase!.exhibits.filter(exhibit => options.user.includes(exhibit.text.slice(0, 200))).map(exhibit => exhibit.id),
      });
      return JSON.stringify({ candidates: [] });
    },
  });
  if (!useBedrock) registerProvider("pilot-local-observer", observer);
  if (!useBedrock) (createRequire(import.meta.url)("../../../packages/tools/src/llm.ts") as typeof import("../../../packages/tools/src/llm")).registerProvider("pilot-local-observer", observer);
  const http = await browserHttpFixture(admin, tenant, actor, custodian);
  const controller = new AbortController();
  const heartbeat = startHeartbeat(500, controller.signal);
  stop = async () => {
    controller.abort();
    try { await heartbeat.markDraining(); } finally {
      try { await http.close(); } finally { await closePool(); }
    }
  };
  const queue = new JobQueue();
  queue.register("run_objective_iteration", runObjectiveIteration, PRODUCTION_JOB_CONTRACTS.run_objective_iteration);
  queue.register("run_workforce_assignment", runWorkforceAssignment, PRODUCTION_JOB_CONTRACTS.run_workforce_assignment);
  boundary = "worker readiness";
  const readyBy = Date.now() + 10_000;
  while (true) {
    const fleet = await readWorkerFleetReadiness();
    if ((fleet.legacyCompatibleWorkers ?? 0) > 0 || fleet.computeReady) break;
    if (Date.now() >= readyBy) throw new Error("Worker heartbeat was not admitted.");
    await delay(100);
  }
  const deadline = new Date(Date.now() + deadlineSeconds * 1000);
  await save();
  boundary = "authenticated objective intake";
  const response = await http.request("objectives", {
    objective: pilotCase!.instruction, channel: "text", idempotencyKey: `pilot:${runId}`,
    activeContext: {
      version: 1, capturedAt: new Date().toISOString(), source: "text", selectedEntities: [root],
      excludedEntities: [], businessRoot: root, surface: { id: "world", route: "/centropy", spatialState: "detail" }, filters: [],
    },
    budgets: { maxActions: 0, maxSteps: 8, maxQueries: 12, maxPlannerFailures: 1, deadlineAt: deadline.toISOString() },
  });
  report.intake = response;
  await save();
  const workId = response.body.objective?.workId ?? response.body.workId;
  if (response.status === 202 && typeof workId === "string") {
    boundary = "worker/model";
    const signal = AbortSignal.timeout(Math.max(1, deadline.getTime() - Date.now()));
    process.env.DATABASE_URL = workerUrl;
    try {
      while (!signal.aborted) {
        const loop = (await admin.query("SELECT state FROM finnor_os.work_objective_loops WHERE tenant_id=$1 AND work_id=$2", [tenant, workId])).rows[0];
        if (["blocked", "failed", "completed", "cancelled", "awaiting_approval", "waiting"].includes(loop?.state)) break;
        if (!await queue.tick(signal)) await delay(150);
      }
    } finally {
      await closePool();
      process.env.DATABASE_URL = appUrl;
    }
    boundary = "durable objective observation";
    report.loop = (await admin.query("SELECT id, state, reason, success_condition FROM finnor_os.work_objective_loops WHERE tenant_id=$1 AND work_id=$2", [tenant, workId])).rows[0] ?? null;
    report.plannerAttempts = (await admin.query("SELECT status, failure FROM finnor_os.work_planner_attempts WHERE tenant_id=$1 AND work_id=$2 ORDER BY attempt", [tenant, workId])).rows;
    report.steps = (await admin.query("SELECT phase, decision_kind, decision_reason, iteration_outcome FROM finnor_os.work_objective_steps WHERE tenant_id=$1 AND work_id=$2 ORDER BY step_number", [tenant, workId])).rows;
    report.actions = (await admin.query("SELECT action_type, status FROM finnor_os.domain_actions WHERE tenant_id=$1 ORDER BY created_at,id", [tenant])).rows;
    report.effects = (await admin.query("SELECT operation_class, status FROM finnor_os.business_effects WHERE tenant_id=$1 ORDER BY created_at", [tenant])).rows;
    report.llmCalls = (await admin.query("SELECT purpose, provider, model, status, input_tokens, output_tokens FROM finnor_os.llm_calls WHERE tenant_id=$1 ORDER BY created_at", [tenant])).rows;
    report.jobs = (await admin.query("SELECT type, status, last_error FROM finnor_os.jobs WHERE tenant_id=$1 AND type IN ('run_objective_iteration','run_workforce_assignment') ORDER BY run_at,id", [tenant])).rows;
  }
  const state = (report.loop as { state?: string } | null)?.state;
  report.status = response.status !== 202 ? "INTAKE_REFUSED" : state ? `LOOP_${state.toUpperCase()}` : "LOOP_NOT_OBSERVED";
}

try {
  await run();
} catch (error) {
  report.status = "FAILED";
  report.failure = { boundary, message: error instanceof Error ? error.message : String(error) };
} finally {
  report.finishedAt = new Date().toISOString();
  try { await stop?.(); } catch { /* best effort */ }
  try { await admin?.end(); } catch { /* best effort */ }
  try { await postgres?.stop(); } catch { /* best effort */ }
  await save();
  console.log(`PILOT_OBSERVATION ${report.status} ${file}`);
}
process.exit(0);

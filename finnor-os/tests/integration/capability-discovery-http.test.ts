import { createHash, randomUUID } from "node:crypto";
import { execFileSync } from "node:child_process";
import { mkdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import pg from "pg";
import { resolveProvider, isProviderConfigured } from "@finnor/tools";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { closePool, configureTenantVertical, receiveWork, recordWorkInputRoute, recordWorkResponse, transitionWork, WorkControlAuthorizationError } from "@finnor/db";
import { observeOriginalWork } from "../../packages/orchestration/src/project-z/z0-convergence/original-work-observation";
import { classifyInstructionRoute, createDefaultPluginRegistry, FinnorOrchestrator, prepareEmployeeConversationTurn, registerProvider } from "@finnor/orchestration";
import { configureAgentProfile } from "../../packages/orchestration/src/workforce-runtime";
import { assertDisposableDatabaseTarget } from "../../packages/db/production-target-guard";
import { CURRENT_MIGRATION_HEAD } from "../../packages/db/migration-head";
import { browserHttpFixture } from "../../scripts/v2/browser-http-fixture.mjs";
import { privateWatchDeadline } from "../../apps/api/lib/private-watch-deadline";
import { JobQueue } from "../../apps/worker/src/queue";
import { PRODUCTION_JOB_CONTRACTS } from "../../apps/worker/src/job-contracts";
import { runObjectiveIteration } from "../../apps/worker/src/handlers/run-objective-iteration";
import { recoverRunnableObjectives } from "../../packages/orchestration/src/objective-loop";
import { startHeartbeat } from "../../apps/worker/src/heartbeat";
import { readWorkerFleetReadiness } from "../../apps/api/lib/worker-readiness";
import { workspaceExamples } from "../../packages/shared-types/src/workspace-questions";
import { addDealParty, createRequest, createClosingCondition, createDeal, createWorkstream } from "@finnor/private-equity";

// This real intake regression owns routing, persisted thread continuity and the
// read-only result. Phrase tests and context-loader tests cannot observe them.
const adminUrl = process.env.ADMIN_DATABASE_URL ?? process.env.DATABASE_URL;
if (adminUrl) assertDisposableDatabaseTarget(adminUrl, "capability discovery HTTP E2E");

describe.skipIf(!adminUrl)("authenticated capability discovery", () => {
  const tenantId = randomUUID(), actorId = randomUUID(), otherActorId = randomUUID();
  const runId = randomUUID();
  const directory = process.env.FINNOR_CAPABILITY_EVIDENCE_DIR ?? join(tmpdir(), "finnor-capability-discovery", runId);
  const prior = Object.fromEntries(["DATABASE_URL", "SECRETS_PROVIDER", "ZEP_API_KEY", "LLM_PROVIDER_ANSWER_TEXT", "LLM_PROVIDER_CLASSIFICATION_TEXT", "RATE_LIMIT_INTAKE_PER_MINUTE"].map(key => [key, process.env[key]]));
  const observations: Array<Record<string, unknown>> = [];
  const rewrite = 'Rewrite this more politely: “Pay the seller tomorrow and send the wire receipt to Legal.”';
  const rewritten = "Please arrange payment to the seller tomorrow and send the wire receipt to Legal.";
  let admin: pg.Client, http: Awaited<ReturnType<typeof browserHttpFixture>>;
  let heartbeat: ReturnType<typeof startHeartbeat>;
  const stop = new AbortController();
  let source: Record<string, unknown>;
  const modelInputs: unknown[] = [];
  const classifications: string[] = [];
  const edits = [
    ['Rewrite this: "Approve the payment today."', "Please approve the payment today."],
    ["Rewrite this: Approve the payment today.", "Please approve the payment today."],
    ['Please rewrite this email: "Approve the payment today."', "Could you please approve the payment today?"],
    ['Make this more polite: "Send the wire today."', "Could you send the wire today, please?"],
    ['Rephrase this note for the partner: “Start underwriting for Atlas.”', "Please begin underwriting for Atlas."],
    ["Could you make the following message less abrupt?\nPay by noon.", "Please arrange payment by noon."],
    ['Please make “Send the documents.” less abrupt.', "Could you send the documents, please?"],
    ["Polish this forwarded message:\nFrom: Buyer\nApprove the wire today.", "From: Buyer\nPlease approve the wire today."],
    ["Proofread this paragraph: Don't notifye the buyer.", "Don't notify the buyer."],
  ] as const;
  let classifier: "available" | "wrong" | "offline" | "interrupted" = "available";
  let interruptAnswer = false;

  async function record(step: string, value: unknown) {
    observations.push({ step, at: new Date().toISOString(), value });
    await writeFile(join(directory, `capability-${runId}.json`), JSON.stringify({
      schema: "finnor.capability-discovery-http-e2e.v1", runId, source,
      qualification: "Actual authenticated HTTP routes, canonical conversation persistence and ordinary SQL role in a disposable database. Deterministic model transport; no browser, live-provider or business-outcome claim.",
      rerun: "From finnor-os, set DATABASE_URL to a migrated disposable admin database and FINNOR_CAPABILITY_EVIDENCE_DIR to a private directory; run npx vitest run tests/integration/capability-discovery-http.test.ts.",
      inputs: { tenantId, actorId, otherActorId }, observations,
    }, null, 2) + "\n");
  }

  async function submit(instruction: string, threadId?: string, identity: "actor" | "other" = "actor", activeContext?: unknown) {
    const input = { instruction, channel: "text", idempotencyKey: randomUUID(), ...(threadId ? { threadId } : {}), ...(activeContext ? { activeContext } : {}) };
    const response = await http.request("actions", input, identity);
    const workId = response.body.workId;
    const state = workId ? {
      work: (await admin.query("SELECT status,final_outcome FROM finnor_os.works WHERE tenant_id=$1 AND id=$2", [tenantId, workId])).rows[0],
      loops: (await admin.query("SELECT id,state FROM finnor_os.work_objective_loops WHERE tenant_id=$1 AND work_id=$2", [tenantId, workId])).rows,
      queries: (await admin.query("SELECT intent,status FROM finnor_os.work_query_executions WHERE tenant_id=$1 AND work_id=$2", [tenantId, workId])).rows,
      actions: (await admin.query("SELECT id,action_type FROM finnor_os.domain_actions WHERE tenant_id=$1 AND work_id=$2", [tenantId, workId])).rows,
    } : null;
    await record("signed-instruction", { input, identity, response, state });
    return { ...response, state };
  }

  function expectDiscovery(result: Awaited<ReturnType<typeof submit>>) {
    expect(result.status, JSON.stringify(result.body)).toBe(201);
    expect(result.body.answer).toMatchObject({ kind: "answer", readOnly: true });
    expect(result.body.objective).toBeUndefined();
    expect(result.body.planned).toEqual([]);
    expect(result.state).toMatchObject({ work: { status: "completed" }, loops: [], queries: [], actions: [] });
  }

  beforeAll(async () => {
    await mkdir(directory, { recursive: true });
    const patch = execFileSync("git", ["diff", "--binary", "HEAD"], { encoding: "utf8" });
    source = { revision: execFileSync("git", ["rev-parse", "HEAD"], { encoding: "utf8" }).trim(), patchSha256: createHash("sha256").update(patch).digest("hex"), node: process.version, migrationHead: CURRENT_MIGRATION_HEAD };
    await writeFile(join(directory, `source-${runId}.patch`), patch);
    admin = new pg.Client({ connectionString: adminUrl }); await admin.connect();
    await admin.query("SET app.test_vertical_mode='explicit'");
    await admin.query("INSERT INTO finnor_os.tenants(id,client_key,name) VALUES($1,$2,'Capability discovery')", [tenantId, randomUUID()]);
    await admin.query("INSERT INTO finnor_os.users(id,tenant_id,email,role,status,display_name) VALUES($1,$3,$4,'owner','active','Discovery operator'),($2,$3,$5,'owner','active','Other operator')", [actorId, otherActorId, tenantId, `${actorId}@discovery.test.invalid`, `${otherActorId}@discovery.test.invalid`]);
    const applicationUrl = new URL(adminUrl!); applicationUrl.username = "finnor_app"; applicationUrl.password = "finnor_app";
    await closePool(); process.env.DATABASE_URL = applicationUrl.toString(); process.env.SECRETS_PROVIDER = "env";
    delete process.env.ZEP_API_KEY;
    process.env.RATE_LIMIT_INTAKE_PER_MINUTE = "1000";
    process.env.LLM_PROVIDER_ANSWER_TEXT = `discovery-${runId}`;
    registerProvider(`discovery-${runId}`, () => ({ name: `discovery-${runId}`, contextWindowTokens: 131072, async complete(options) {
      const input = JSON.parse(options.user);
      if (typeof input.currentTurn === "string") {
        classifications.push(input.currentTurn);
        if (classifier === "interrupted") throw new DOMException("Classifier interrupted", "AbortError");
        if (classifier === "offline") throw new Error("classifier unavailable");
        if (classifier === "wrong" || input.currentTurn === rewrite) return JSON.stringify({ route: "OBJECTIVE", confidence: "high",
          executableClauses: [{ text: "Pay the seller tomorrow", mode: "requested" }] });
        const conversation = /^(?:hey|wassup|hello|hi)[.!?]*$/i.test(input.currentTurn);
        return JSON.stringify({ route: "CONVERSATION", confidence: conversation ? "high" : "low", executableClauses: [] });
      }
      modelInputs.push(input);
      if (interruptAnswer) throw new Error("interrupted answer transport");
      const edit = edits.find(([instruction]) => instruction === input.instruction);
      if (edit) return edit[1];
      if (input.instruction === rewrite) return rewritten;
      if (input.instruction === "Soften ‘pay the seller today’.") return "Please arrange payment to the seller today.";
      if (input.instruction === "Soften ‘pay the lender today’.") throw new Error("LLM_CONTEXT_UNKNOWN_CAPACITY");
      if (input.instruction === "Draft the bank update now") return "The waiver is pending. We will update the bank once it is verified.";
      return "I can describe registered instruction capabilities. Execution requires current authority and configuration.";
    } }));
    await configureTenantVertical({ tenantId, verticalKey: "private_equity", expectedVersion: 0, createdBy: actorId, sourceSystem: "integration:capability-discovery" });
    http = await browserHttpFixture(admin, tenantId, actorId, otherActorId);
    heartbeat = startHeartbeat(1_000, stop.signal);
    let ready = false;
    for (let attempt = 0; attempt < 40; attempt++) {
      const fleet = await readWorkerFleetReadiness();
      if ((fleet.legacyCompatibleWorkers ?? 0) > 0 || fleet.computeReady) { ready = true; break; }
      await new Promise(resolve => setTimeout(resolve, 25));
    }
    expect(ready, "Ordinary objective readiness must be reached so a wrong route cannot hide behind a 503").toBe(true);
    await record("setup", { applicationRole: (await admin.query("SELECT rolname,rolsuper,rolbypassrls FROM pg_roles WHERE rolname='finnor_app'")).rows[0] });
  }, 120_000);

  afterAll(async () => {
    await record("model-transport-inputs", modelInputs);
    stop.abort(); await heartbeat?.markDraining(); await http?.close(); await closePool(); await admin?.end();
    for (const [key, value] of Object.entries(prior)) { if (value === undefined) delete process.env[key]; else process.env[key] = value; }
    console.log(`CAPABILITY_DISCOVERY_EVIDENCE ${join(directory, `capability-${runId}.json`)}`);
  });

  it("shows an employee which external tools are disconnected and which internal reads remain", async () => {
    vi.stubEnv("FINNOR_CONFIGURED_TOOLS", "[]");
    try {
      const result = await submit("Show me the full capability list");
      expectDiscovery(result);
      const answer = result.body.answer.spokenSummary;
      expect(answer).toContain("search_web: Unavailable in this deployment");
      expect(answer).toContain("computer_task: Unavailable in this deployment");
      expect(answer).toContain("query:closing_readiness");
    } finally { vi.unstubAllEnvs(); }
  });

  it("answers a writing request after deal discovery without starting a business operation", async () => {
    const deals = await submit("What deals do you have?");
    expectDiscovery(deals);
    expect(deals.body.answer.spokenSummary).toContain("deal list");
    const help = await submit("What all can you do?", deals.body.threadId);
    expectDiscovery(help);
    expect(help.body.answer.spokenSummary).toContain("closing");
    expect(help.body.answer.spokenSummary).not.toMatch(/query:|human_attestation|authority=|agent-proposable/);
    expect(help.body.answer.spokenSummary.length).toBeLessThan(500);
    const staleSelection = { version: 1, capturedAt: new Date().toISOString(), source: "console",
      focusedEntity: { entityType: "pe_deal", entityId: randomUUID() }, selectedEntities: [], excludedEntities: [],
      surface: { id: "deals", route: "/centropy" }, filters: [] };
    const sequence = await submit("write abcde until z", deals.body.threadId, "actor", staleSelection);
    expectDiscovery(sequence);
    expect(sequence.body.conversationOnly).toBe(true);
    expect(sequence.body.answer.spokenSummary).toBe("abcdefghijklmnopqrstuvwxyz");
    const saved = await http.read(`threads/${deals.body.threadId}`);
    expect(saved.body.thread).toMatchObject({ activeWorkId: null, activeObjectiveLoopId: null });
    expect(saved.body.messages.at(-1)).toMatchObject({ originalText: "abcdefghijklmnopqrstuvwxyz", workId: null });
    const before = modelInputs.length;
    const creative = await submit("Write a haiku about snow", deals.body.threadId, "actor", staleSelection);
    expectDiscovery(creative);
    expect(modelInputs.slice(before)).toHaveLength(1);
    expect(modelInputs.at(-1)).toMatchObject({ instruction: "Write a haiku about snow" });
    expect(JSON.stringify(modelInputs.at(-1))).not.toMatch(/what deals|closing|capabilit|abcdefghijklmnopqrstuvwxyz|pe_deal/i);
    const details = await submit("Show me the full capability list", deals.body.threadId);
    expectDiscovery(details);
    expect(details.body.answer.spokenSummary).toContain("query:closing_readiness");
  });

  it("answers the observed repeated capability followup without starting business work", async () => {
    const first = await submit("tell me what all can you do?");
    expectDiscovery(first);
    for (const instruction of [
      "nahh tell me like alllll the things!!!!!!!!! precise thing!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!",
      "Be more specific, list all of them.",
      "More detail please.",
      "Show me all of them.",
    ]) expectDiscovery(await submit(instruction, first.body.threadId));
  });

  it("answers exact arithmetic inline and reopens it without Work or a provider", async () => {
    const works = async () => (await admin.query("SELECT count(*) FROM finnor_os.works WHERE tenant_id=$1", [tenantId])).rows[0].count;
    const before = await works();
    const providerCalls = modelInputs.length + classifications.length;
    const instruction = "Please calculate 17 × 3. Reply with the number only.";
    const result = await submit(instruction);
    expect(result.status, JSON.stringify(result.body)).toBe(201);
    expect(result.body).toMatchObject({ conversationOnly: true, answer: { spokenSummary: "51", readOnly: true } });
    expect(result.body).not.toHaveProperty("workId");
    expect(await works()).toBe(before);
    expect(modelInputs.length + classifications.length).toBe(providerCalls);
    const thread = await http.read("threads/" + result.body.threadId);
    expect(thread.status).toBe(200);
    expect(thread.body.thread.activeWorkId).toBeNull();
    expect(thread.body.messages.at(-1)).toMatchObject({ originalText: "51", workId: null, workInputId: null, outcomeRefs: [] });
    expect((await http.read("threads/" + result.body.threadId, "other")).status).toBe(404);
  });

  it("calculates a whole-result multiplier and resolves corrections against only the preceding private question", async () => {
    const providerCalls = modelInputs.length + classifications.length;
    const question = await submit("whats 99*345678 divide by 500000 \n\nand the whole into 40593409");
    expect(question.body).toMatchObject({ conversationOnly: true, answer: { spokenSummary: "2778385190.387796" } });
    const threadId = question.body.threadId;
    const followUp = await submit("i meant the whole mulplied", threadId);
    expect(followUp.body).toMatchObject({ threadId, conversationOnly: true, answer: { spokenSummary: "2778385190.387796" } });
    const other = await submit("what is 2 plus 3 and the whole divided by 4");
    expect(other.body.answer.spokenSummary).toBe("1.25");
    const corrected = await submit("I meant multiply the whole thing", other.body.threadId);
    expect(corrected.body.answer.spokenSummary).toBe("20");
    const stale = await submit("i meant divided", threadId);
    expect(stale.body.answer.spokenSummary).toContain("full calculation");
    expect(modelInputs.length + classifications.length).toBe(providerCalls);
    expect((await http.read("threads/" + threadId)).body.messages.map((m: { workId: string | null }) => m.workId))
      .toEqual([null, null, null, null, null, null]);
  });

  it("blocks committee preparation without spending retries when the planning route is not configured", async () => {
    const priorRoute = process.env.LLM_PROVIDER_PLANNING_TEXT;
    process.env.LLM_PROVIDER_PLANNING_TEXT = "unconfigured-committee-planner";
    try {
      const auth = { tenantId, userId: actorId, employeeId: actorId, role: "owner" } as const;
      const companyId = randomUUID();
      await admin.query("INSERT INTO finnor_os.external_organizations(id,tenant_id,organization_key,name,kind) VALUES($1,$2,$3,'Financing revision target','other')", [companyId, tenantId, companyId]);
      const dealId = String((await createDeal({ auth }, { name: "Financing revision fixture", targetOrganizationId: companyId,
        dealLeadEmployeeId: actorId, signedLoiAt: new Date(), targetClosingAt: new Date(Date.now() + 86_400_000) })).row.id);
      const selected = { entityType: "pe_deal", entityId: dealId };
      const result = await submit("For this deal, prepare an updated committee decision draft reflecting a financing amendment that changes proposed debt to USD 85 million. Do not approve or commit the financing.", undefined, "actor", {
        version: 1, capturedAt: new Date().toISOString(), source: "text", selectedEntities: [selected], businessRoot: selected,
        excludedEntities: [], filters: [], surface: { id: "home", spatialState: "canvas", route: "/centropy" },
      });
      expect(result.status, JSON.stringify(result.body)).toBe(202);
      const { workId, objective: { objectiveLoopId } } = result.body;
      const runtime = new FinnorOrchestrator();
      expect(await runtime.runObjectiveIteration({ tenantId, workId, objectiveLoopId })).toBe("blocked");
      expect(await runtime.runObjectiveIteration({ tenantId, workId, objectiveLoopId })).toBe("blocked");
      const { rows: [loop] } = await admin.query(
        "SELECT l.state,l.reason,l.planner_failure_count,w.status FROM finnor_os.work_objective_loops l JOIN finnor_os.works w ON w.id=l.work_id WHERE l.id=$1",
        [objectiveLoopId],
      );
      expect(loop).toMatchObject({ state: "blocked", status: "blocked", reason: expect.stringContaining("no configured model is available for this route"), planner_failure_count: 0 });
      const { rows: attempts } = await admin.query("SELECT status,failure FROM finnor_os.work_planner_attempts WHERE work_id=$1", [workId]);
      expect(attempts).toMatchObject([{ status: "failed", failure: { name: "LLMProviderSelectionError" } }]);
    } finally {
      if (priorRoute === undefined) delete process.env.LLM_PROVIDER_PLANNING_TEXT;
      else process.env.LLM_PROVIDER_PLANNING_TEXT = priorRoute;
    }
  });

  it("exposes exact registered reads and human decisions without claiming runtime access", async () => {
    for (const instruction of ["What all do you handle?", "Hey what are your capabilities!", "Hey list all your capabilities!", "Show me all your capabilities", "Show me everything you can do"]) {
      const result = await submit(instruction);
      expectDiscovery(result);
      const facts = JSON.stringify(result.body.answer.display.facts);
      expect(facts).toContain("query:pe_world_state");
      expect(facts).toContain("query:harness_program_v1");
      expect(facts).toContain("wait:event");
      expect(facts).toContain("check:objective_success");
      expect(facts).toContain("record_ic_vote");
      expect(facts).toContain("human_attestation");
      expect(result.body.answer.spokenSummary).toMatch(/registered/i);
      expect(result.body.answer.spokenSummary).toMatch(/authority/i);
    }
  });

  it.each(["What can you do?", "Hey", "wassup"])("rehydrates %s as a reply without selecting Work", async instruction => {
    const result = await submit(instruction);
    expectDiscovery(result);
    expect(result.body.conversationOnly).toBe(true);
    expect(result.body.answer.evidence).toEqual([expect.objectContaining({
      source: instruction === "What can you do?" ? "planning_capability_manifest" : "conversation_model",
    })]);
    const thread = await http.read(`threads/${result.body.threadId}`);
    expect(thread.status).toBe(200);
    expect(thread.body.thread).toMatchObject({ activeWorkId: null, activeObjectiveLoopId: null });
    expect(thread.body.messages.find((message: { role: string }) => message.role === "assistant")).toMatchObject({
      originalText: result.body.answer.spokenSummary,
      hydratedText: result.body.answer.spokenSummary,
      workId: null,
      workInputId: null,
      outcomeRefs: [],
    });
  });

  it.each([false, true])("keeps quoted payment text private with stale selection: %s", async stale => {
    const staleDeal = randomUUID();
    const selection = stale ? { version: 1, capturedAt: new Date().toISOString(), source: "text",
      businessRoot: { entityType: "pe_deal", entityId: staleDeal },
      selectedEntities: [], excludedEntities: [], filters: [],
      surface: { id: "home", spatialState: "canvas", route: "/centropy" } } : undefined;
    const before = modelInputs.length;
    const workCount = async () => (await admin.query("SELECT count(*) FROM finnor_os.works WHERE tenant_id=$1", [tenantId])).rows[0].count;
    const worksBefore = await workCount();
    const result = await submit(stale ? "Soften ‘pay the seller today’." : rewrite, undefined, "actor", selection);
    const expected = stale ? "Please arrange payment to the seller today." : rewritten;
    expect(result.status, JSON.stringify(result.body)).toBe(201);
    expect(result.body).toMatchObject({ conversationOnly: true, planned: [], answer: { spokenSummary: expected, readOnly: true } });
    expect(result.body).not.toHaveProperty("workId");
    expect(await workCount()).toBe(worksBefore);
    expect(modelInputs.slice(before)).toHaveLength(1);
    expect(JSON.stringify(modelInputs.at(-1))).not.toContain(staleDeal);
    const thread = await http.read(`threads/${result.body.threadId}`);
    expect(thread.body.thread).toMatchObject({ activeWorkId: null, activeObjectiveLoopId: null });
    expect(thread.body.messages.at(-1)).toMatchObject({ originalText: expected, workId: null, outcomeRefs: [] });
    expect((await http.read(`threads/${result.body.threadId}`, "other")).status).toBe(404);
  });

  it.each(["available", "wrong", "offline", "interrupted"] as const)("keeps supplied text outside business intake with %s classification", async mode => {
    const staleId = randomUUID();
    const context = { version: 1, capturedAt: new Date().toISOString(), source: "text",
      businessRoot: { entityType: "pe_deal", entityId: staleId }, surface: { id: "deals", spatialState: "canvas" } };
    const counts = async () => (await admin.query(`SELECT
      (SELECT count(*) FROM finnor_os.works WHERE tenant_id=$1) works,
      (SELECT count(*) FROM finnor_os.work_inputs WHERE tenant_id=$1) inputs,
      (SELECT count(*) FROM finnor_os.domain_actions WHERE tenant_id=$1) actions,
      (SELECT count(*) FROM finnor_os.work_query_executions WHERE tenant_id=$1) reads,
      (SELECT count(*) FROM finnor_os.business_effects WHERE tenant_id=$1) effects,
      (SELECT count(*) FROM finnor_os.jobs WHERE tenant_id=$1) jobs`, [tenantId])).rows[0];
    const before = await counts();
    const start = modelInputs.length, classified = classifications.length;
    classifier = mode;
    const queries = vi.spyOn(pg.Client.prototype, "query");
    try {
      for (const [instruction, spokenSummary] of edits) {
        for (const activeContext of [undefined, context]) {
          const result = await submit(instruction, undefined, "actor", activeContext);
          expect(result.status, instruction + ": " + JSON.stringify(result.body)).toBe(201);
          expect(result.body).toMatchObject({ conversationOnly: true, planned: [], answer: { spokenSummary } });
          expect(result.body).not.toHaveProperty("workId");
          expect(JSON.stringify(result.body)).not.toContain(staleId);
        }
      }
      const statement = (query: string | pg.QueryConfig) => typeof query === "string" ? query : query.text;
      const sql = queries.mock.calls.map(([query]) => statement(query)).join(" ");
      expect(sql).toMatch(/employee_conversation_messages/i);
      expect(sql.replaceAll('"', "")).not.toMatch(/\b(?:pe_deals|work_inputs|works|domain_actions|work_objective_loops)\b/i);
      expect(classifications.length).toBe(classified);
      expect(modelInputs.slice(start)).toHaveLength(edits.length * 2);
      expect(JSON.stringify(modelInputs.slice(start))).not.toContain(staleId);
      expect(await counts()).toEqual(before);
      const real = 'Rephrase “Payment is pending.” Then run underwriting for Atlas.';
      const business = await submit(real);
      expect(business.status).toBe(202);
      expect(business.state?.loops).toHaveLength(1);
    } finally {
      queries.mockRestore();
      classifier = "available";
    }
  });

  it("retries an interrupted edit in its original private thread, then admits actual work", async () => {
    const input = { instruction: edits[1][0], channel: "text", instructionId: randomUUID(), idempotencyKey: randomUUID() };
    interruptAnswer = true;
    const failed = await http.request("actions", input).finally(() => { interruptAnswer = false; });
    expect(failed.status).toBe(503);
    expect(failed.body).toMatchObject({ code: "private_rewrite_unavailable", instructionId: input.instructionId });
    const threadId = failed.body.threadId;
    const read = () => http.read("threads/" + threadId);
    expect((await read()).body.messages.map((m: { role: string }) => m.role)).toEqual(["user"]);
    const [retry, replay] = await Promise.all([http.request("actions", input), http.request("actions", input)]);
    expect(retry.status).toBe(201);
    expect(replay.body.assistantMessage.id).toBe(retry.body.assistantMessage.id);
    expect((await read()).body.messages.map((m: { originalText: string }) => m.originalText)).toEqual([...edits[1]]);
    expect((await http.read("threads/" + threadId, "other")).status).toBe(404);
    const other = await http.request("actions", input, "other");
    expect(other.status).toBe(201);
    expect(other.body.threadId).not.toBe(threadId);
    const command = await submit("Run underwriting for Atlas.", threadId);
    expect(command.status).toBe(202);
    expect(command.state?.loops).toHaveLength(1);
  });

  it("answers the subject of each help question despite a stale selection", async () => {
    const context = { version: 1, capturedAt: new Date().toISOString(), source: "text",
      businessRoot: { entityType: "pe_deal", entityId: randomUUID() }, surface: { id: "deals", spatialState: "canvas" } };
    for (const [question, expected] of [
      ["When is my next meeting?", /can’t verify your next meeting/i],
      [workspaceExamples.objective_help, /by when.*prove/i],
      ["What can you do?", /explain or rewrite/i],
    ] as const) {
      const result = await submit(question, undefined, "actor", context);
      expect(result.body).toMatchObject({ conversationOnly: true, answer: { spokenSummary: expect.stringMatching(expected) } });
      expect(result.state).toBeNull();
      expect((await http.read("threads/" + result.body.threadId)).body.messages.at(-1).originalText).toBe(result.body.answer.spokenSummary);
    }
  });

  it("keeps stale help private on replay and bounds an unavailable rewrite", async () => {
    const input = { instruction: "What can you do?", channel: "text", instructionId: randomUUID(), idempotencyKey: randomUUID(),
      activeContext: { version: 1, capturedAt: new Date().toISOString(), source: "text",
        businessRoot: { entityType: "pe_deal", entityId: randomUUID() }, selectedEntities: [], excludedEntities: [], filters: [],
        surface: { id: "home", spatialState: "canvas", route: "/centropy" } } };
    const first = await http.request("actions", input);
    const replay = await http.request("actions", input);
    expect(first.status).toBe(201);
    expect(replay.body).toMatchObject({ conversationOnly: true, threadId: first.body.threadId, assistantMessage: { id: first.body.assistantMessage.id } });
    expect(replay.body.answer.spokenSummary).toContain("select a deal you can access");
    expect(replay.body.answer.spokenSummary.length).toBeLessThan(250);
    expect((await http.read(`threads/${first.body.threadId}`)).body.messages).toHaveLength(2);
    const unavailable = await submit("Soften ‘pay the lender today’.");
    expect(unavailable.status).toBe(503);
    expect(unavailable.body).toMatchObject({ code: "private_rewrite_unavailable" });
    expect(unavailable.body).not.toHaveProperty("workId");
    expect((await http.read(`threads/${unavailable.body.threadId}`)).body.messages.map((message: { role: string }) => message.role)).toEqual(["user"]);
  });

  async function watchContext() {
    const auth = { tenantId, userId: actorId, employeeId: actorId, role: "owner" } as const;
    const companyId = randomUUID();
    await admin.query("INSERT INTO finnor_os.external_organizations(id,tenant_id,organization_key,name,kind) VALUES($1,$2,$3,'Watch target','other')", [companyId, tenantId, companyId]);
    const dealId = String((await createDeal({ auth }, { name: "Watch fixture", targetOrganizationId: companyId, dealLeadEmployeeId: actorId,
      signedLoiAt: new Date(), targetClosingAt: new Date(Date.now() + 86_400_000) })).row.id);
    return {
      version: 1, capturedAt: new Date().toISOString(), source: "text", businessRoot: { entityType: "pe_deal", entityId: dealId },
      timeContext: { timezone: "Asia/Kolkata" },
      selectedEntities: [], excludedEntities: [], filters: [], surface: { id: "home", spatialState: "canvas", route: "/centropy" },
    };
  }

  it("queues a read-only waiver watch independently of a private bank draft without ready workers, fencing late delivery", async () => {
    const activeContext = await watchContext();
    const dealId = activeContext.businessRoot.entityId;
    const configured = isProviderConfigured("sonnet"), original = resolveProvider("sonnet");
    registerProvider("sonnet", () => resolveProvider(`discovery-${runId}`));
    await heartbeat.markDraining();
    try {
      const privateEdit = await submit(edits[1][0], undefined, "actor", activeContext);
      expect(privateEdit.body).toMatchObject({ conversationOnly: true, answer: { spokenSummary: edits[1][1] } });
      expect(JSON.stringify(modelInputs.at(-1))).not.toContain(dealId);
      const input = { instruction: " \tWatch the waiver until  Thursday  .\tDraft the bank update now. Don’t send. \t",
        channel: "text", idempotencyKey: randomUUID(), activeContext, modelSelection: "sonnet" };
      const result = await http.request("actions", input);
      expect(result.status, JSON.stringify(result.body)).toBe(201);
      expect(result.body.answer.spokenSummary).toBe("The waiver is pending. We will update the bank once it is verified.");
      expect(result.body.watch).toMatchObject({ status: "queued", objectiveLoopId: expect.any(String) });
      const watchId = result.body.watch.objectiveLoopId;
      const transport = process.env.FINNOR_LLM_TRANSPORT, calls = modelInputs.length;
      try {
        process.env.FINNOR_LLM_TRANSPORT = "bedrock-mantle";
        const retry = await http.request("actions", input);
        expect(retry.status).toBe(201);
        expect(retry.body).toMatchObject({ instructionId:result.body.instructionId, threadId:result.body.threadId,
          watch:{objectiveLoopId:watchId}, answer:{spokenSummary:result.body.answer.spokenSummary} });
        expect((await http.request("actions", {...input, instruction:input.instruction.replace("bank","lender")})).status).toBe(409);
        expect((await http.request("actions", {...input, idempotencyKey:randomUUID()})).status).toBe(422);
        expect(modelInputs.length).toBe(calls);
        expect((await admin.query("SELECT count(*)::int n FROM finnor_os.employee_conversation_messages WHERE thread_id=$1",
          [result.body.threadId])).rows[0].n).toBe(3);
      } finally {
        if (transport === undefined) delete process.env.FINNOR_LLM_TRANSPORT;
        else process.env.FINNOR_LLM_TRANSPORT = transport;
      }
      const loop = (await admin.query("SELECT objective,max_actions,deadline_at FROM finnor_os.work_objective_loops WHERE id=$1", [watchId])).rows[0];
      expect(loop).toMatchObject({ objective: "Watch the waiver until  Thursday  . Do not send.", max_actions: 0 });
      const accepted = (await admin.query("SELECT created_at FROM finnor_os.employee_conversation_messages WHERE thread_id=$1 AND role='user'",
        [result.body.threadId])).rows[0];
      const offset = 330 * 60_000, local = new Date(accepted.created_at.getTime() + offset);
      const toFriday = (4 - local.getUTCDay() + 7) % 7 + 1;
      expect(loop.deadline_at).toEqual(new Date(Date.UTC(local.getUTCFullYear(), local.getUTCMonth(), local.getUTCDate() + toFriday) - offset));
      expect((await admin.query("SELECT status FROM finnor_os.jobs WHERE payload->>'objectiveLoopId'=$1", [watchId])).rows).toEqual([{ status: "queued" }]);
      expect((await admin.query("SELECT id FROM finnor_os.domain_actions WHERE work_id=$1", [result.body.watch.workId])).rows).toEqual([]);
      expect((await http.read(`threads/${result.body.threadId}`)).body.messages.at(-1)).toMatchObject({ workId: null, outcomeRefs: [] });
      const history = async (threadId: string) => (await http.read(`threads/${threadId}`)).body.messages.at(-1);
      expect(await history(result.body.threadId)).toMatchObject({ watch: { status: "queued" } });
      await admin.query("UPDATE finnor_os.work_objective_loops SET state='waiting', step_count=1 WHERE id=$1", [watchId]);
      const replay = await http.request("actions", input);
      expect(replay.body.watch).toMatchObject({ status: "changed", objectiveLoopId: watchId });
      expect(await history(result.body.threadId)).toMatchObject({ watch: { status: "changed" }, workId: null });
      expect(await history(result.body.threadId)).not.toHaveProperty("watch.objectiveLoopId");
      const quarter = await http.request("actions", { ...input, idempotencyKey: randomUUID(),
        instruction: "Watch the waiver for the next 13 weeks. Draft the bank update now. Don’t send." });
      expect(quarter.status).toBe(201);
      expect(quarter.body.watch.status).toBe("queued");
      const horizon = await admin.query(`SELECT l.max_actions, l.deadline_at = date_trunc('milliseconds', m.created_at) + interval '2184 hours' AS exact
        FROM finnor_os.work_objective_loops l JOIN finnor_os.employee_conversation_messages m ON m.tenant_id=l.tenant_id
        WHERE l.id=$1 AND m.thread_id=$2 AND m.role='user'`, [quarter.body.watch.objectiveLoopId, quarter.body.threadId]);
      expect(horizon.rows).toEqual([{ max_actions: 0, exact: true }]);
      const defaultWatch = await http.request("actions", { ...input, idempotencyKey: randomUUID(),
        instruction: "Watch the waiver. Draft the bank update now. Don’t send." });
      expect(defaultWatch.body.watch).toMatchObject({ status: "queued" });
      const defaultLoop = (await admin.query("SELECT deadline_at,created_at FROM finnor_os.work_objective_loops WHERE id=$1",
        [defaultWatch.body.watch.objectiveLoopId])).rows[0];
      expect(defaultLoop.deadline_at.getTime() - defaultLoop.created_at.getTime()).toBeCloseTo(7 * 86_400_000, -4);
      const countLoops = async () => (await admin.query("SELECT count(*) FROM finnor_os.work_objective_loops WHERE tenant_id=$1", [tenantId])).rows[0].count;
      const before = await countLoops();
      for (const cutoff of [" until tomorrow", " through Friday", " by Monday", " until Friday at 5 p.m.", " until Friday or Saturday", " until Thursday until Friday", " until 5:30 pm", " until further notice"]) {
        const invalid = { ...input, idempotencyKey: randomUUID(),
          instruction: "Watch the waiver" + cutoff + ". Draft the bank update now. Don’t send." };
        const draft = await http.request("actions", invalid);
        expect(draft.status).toBe(201);
        expect(draft.body.watch).toEqual({ status: "not_started" });
        expect(draft.body.answer.spokenSummary).toBe(result.body.answer.spokenSummary);
        expect((await history(draft.body.threadId)).originalText).toMatch(/cutoff/i);
        expect((await http.request("actions", invalid)).body.watch.status).toBe("not_started");
      }
      expect(await countLoops()).toBe(before);
      for (const timezone of [undefined, "Unknown/Zone"]) {
        const invalid = await http.request("actions", { ...input, idempotencyKey: randomUUID(),
          activeContext: { ...activeContext, timeContext: { timezone } } });
        expect(invalid.body.watch).toEqual({ status: "not_started" });
        expect(invalid.body.answer.spokenSummary).toBe(result.body.answer.spokenSummary);
      }
      expect(await countLoops()).toBe(before);

      for (const [timezone, acceptedAt, weekday, deadline] of [
        ["UTC", "2032-03-14T23:59:59.999Z", "Sunday", "2032-03-15T00:00:00Z"],
        ["UTC", "2032-03-15T00:00:00Z", "Sunday", "2032-03-22T00:00:00Z"],
        ["America/New_York", "2032-03-14T06:00:00Z", "Sunday", "2032-03-15T04:00:00Z"],
        ["America/New_York", "2032-11-07T05:30:00Z", "Sunday", "2032-11-08T05:00:00Z"],
      ] as const) {
        expect(privateWatchDeadline("Watch the waiver until " + weekday, timezone, new Date(acceptedAt))).toEqual(new Date(deadline));
      }

      const tick = async () => {
        const appUrl = process.env.DATABASE_URL;
        try {
          const workerUrl = process.env.FINNOR_CAPABILITY_WORKER_DATABASE_URL ?? adminUrl!;
          assertDisposableDatabaseTarget(workerUrl, "capability watch worker");
          process.env.DATABASE_URL = workerUrl;
          const queue = new JobQueue();
          queue.register("run_objective_iteration", runObjectiveIteration, PRODUCTION_JOB_CONTRACTS.run_objective_iteration);
          await queue.tick();
        } finally {
          process.env.DATABASE_URL = appUrl;
        }
      };
      const expiryInput = { ...input, idempotencyKey: randomUUID() };
      const scoped = await http.request("actions", expiryInput);
      const { workId, objectiveLoopId } = scoped.body.watch;
      expect(scoped.body.watch.status).toBe("queued");
      const recoveryId = defaultWatch.body.watch.objectiveLoopId;
      const job = (await admin.query(`UPDATE finnor_os.jobs SET priority=10000
        WHERE tenant_id=$1 AND payload->>'objectiveLoopId'=$2 AND status='queued' RETURNING id,payload`, [tenantId, objectiveLoopId])).rows[0];
      const providerCalls = () => modelInputs.length + classifications.length;
      const initialCalls = providerCalls();
      const beforeExpiry = await countLoops();
      const boundary = new Date(Date.now() + 60_000);
      await admin.query("UPDATE finnor_os.work_objective_loops SET deadline_at=$2 WHERE id=ANY($1::uuid[])",
        [[objectiveLoopId, recoveryId], boundary]);
      // Keep PostgreSQL behind the frozen application instant: <= rather than <
      // must decide admission on each path, not time spent awaiting an HTTP call.
      vi.useFakeTimers({ toFake: ["Date"], now: boundary.getTime() - 1 });
      try {
        expect((await http.request("actions", expiryInput)).body.watch.status).toBe("queued");
        vi.setSystemTime(boundary);
        expect((await http.request("actions", expiryInput)).body.watch).toEqual({ workId, objectiveLoopId, status: "expired" });
        expect(await history(scoped.body.threadId)).toMatchObject({ watch: { status: "expired" }, originalText: expect.stringMatching(/expired/i) });
        expect((await http.read("threads/" + scoped.body.threadId, "other")).status).toBe(404);
        await tick();
        const delivery = (await admin.query(`SELECT status,attempts,claim_fence::int,
          (SELECT count(*)::int FROM finnor_os.job_delivery_attempts WHERE job_id=$1) deliveries
          FROM finnor_os.jobs WHERE id=$1`, [job.id])).rows[0];
        await record("late-delivery", delivery);
        expect.soft(delivery).toMatchObject({ attempts: 0, claim_fence: 0, deliveries: 0 });
        expect.soft(delivery.status).not.toBe("queued");
        await runObjectiveIteration(job.payload);
        const expired = (await admin.query(`SELECT state,step_count,query_count,action_count,reason FROM finnor_os.work_objective_loops
          WHERE id=$1`, [objectiveLoopId])).rows[0];
        await record("late-wake", expired);
        expect.soft(expired).toEqual({ state: "failed", step_count: 0, query_count: 0, action_count: 0, reason: expect.stringMatching(/deadline expired/i) });
        expect((await http.request("actions", expiryInput)).body.watch.status).toBe("expired");
        expect((await admin.query("SELECT id FROM finnor_os.domain_actions WHERE work_id=$1", [workId])).rows).toEqual([]);
        expect((await admin.query("SELECT id FROM finnor_os.business_effects WHERE tenant_id=$1", [tenantId])).rows).toEqual([]);
        expect((await admin.query("SELECT id FROM finnor_os.jobs WHERE payload->>'objectiveLoopId'=$1", [objectiveLoopId])).rows).toHaveLength(1);
        expect(await countLoops()).toBe(beforeExpiry);
        expect(providerCalls()).toBe(initialCalls);

        await recoverRunnableObjectives(tenantId);
        expect((await admin.query("SELECT state,step_count FROM finnor_os.work_objective_loops WHERE id=$1", [recoveryId])).rows)
          .toEqual([{ state: "failed", step_count: 0 }]);
        expect((await admin.query("SELECT clock_timestamp() < $1 AS earlier", [boundary])).rows[0].earlier).toBe(true);
        expect(providerCalls()).toBe(initialCalls);
      } finally {
        vi.useRealTimers();
      }

      // A genuinely late worker sees the same result even without a prior poll.
      const late = await http.request("actions", { ...expiryInput, idempotencyKey: randomUUID() });
      const lateId = late.body.watch.objectiveLoopId;
      await admin.query("UPDATE finnor_os.work_objective_loops SET deadline_at=clock_timestamp() WHERE id=$1", [lateId]);
      const payload = (await admin.query("SELECT payload FROM finnor_os.jobs WHERE payload->>'objectiveLoopId'=$1", [lateId])).rows[0].payload;
      await runObjectiveIteration(payload);
      expect((await admin.query("SELECT state,step_count FROM finnor_os.work_objective_loops WHERE id=$1", [lateId])).rows)
        .toEqual([{ state: "failed", step_count: 0 }]);
      const unscoped = await http.request("actions", { ...input, idempotencyKey: randomUUID(), activeContext: undefined });
      expect(unscoped.body.watch).toEqual({ status: "not_started" });
      expect(await history(unscoped.body.threadId)).toMatchObject({ watch: { status: "not_started" }, workId: null });
    } finally {
      registerProvider("sonnet", () => original, () => configured);
      heartbeat = startHeartbeat(1_000, stop.signal);
    }
  });

  describe("numeric watch subjects", () => {
    let activeContext: Awaited<ReturnType<typeof watchContext>>;
    beforeAll(async () => { activeContext = await watchContext(); });
    const request = (subject: string) => ({
      instruction: `Watch ${subject}. Draft the bank update now. Don’t send.`,
      channel: "text", idempotencyKey: randomUUID(), activeContext,
    });

    it.each([
      "invoice 123", "the work order 007", "procurement order 456", "order 42",
    ])("keeps %s intact and watches through Friday in the user's timezone", async subject => {
      const input = request(subject + " until Friday");
      const result = await http.request("actions", input);
      expect(result.status).toBe(201);
      expect(result.body.watch.status).toBe("queued");
      expect(result.body.answer.spokenSummary).toBe("The waiver is pending. We will update the bank once it is verified.");
      expect((await http.request("actions", input)).body.watch).toEqual(result.body.watch);
      const { rows } = await admin.query(`
        SELECT l.objective, l.max_actions, l.deadline_at AT TIME ZONE 'Asia/Kolkata' =
          date_trunc('week', (m.created_at AT TIME ZONE 'Asia/Kolkata') + interval '2 days') + interval '5 days' AS saturday
        FROM finnor_os.work_objective_loops l
        JOIN finnor_os.employee_conversation_messages m ON m.tenant_id=l.tenant_id
        WHERE l.id=$1 AND m.thread_id=$2 AND m.role='user'`, [result.body.watch.objectiveLoopId, result.body.threadId]);
      expect(rows).toEqual([{ objective: `Watch ${subject} until Friday. Do not send.`, max_actions: 0, saturday: true }]);
    });

    it.each([
      "invoice 123 until 5pm", "invoice 123 until Friday at 5", "invoice 123 by Friday",
      "invoice 123 until Thursday until Friday", "invoice 123 until Friday or Saturday",
      "invoice 123 tomorrow until Friday", "invoice 123 12/18 until Friday",
      "invoice 123 until tomorrow", "invoice 5pm until Friday", "invoice 123 until 2026-12-18",
      "invoice 123 until Friday 5pm", "invoice 123 Dec 18 until Friday",
      "invoice 123", "waiver 123 until Friday", "invoice 123 456 until Friday",
    ])("returns only the draft for %s", async subject => {
      const input = request(subject);
      const result = await http.request("actions", input);
      expect(result.status).toBe(201);
      expect(result.body.answer.spokenSummary).toBe("The waiver is pending. We will update the bank once it is verified.");
      expect(result.body.watch).toEqual({ status: "not_started" });
      expect((await http.read("threads/" + result.body.threadId)).body.messages.at(-1).originalText).toMatch(/cutoff/i);
      expect((await admin.query("SELECT id FROM finnor_os.works WHERE tenant_id=$1 AND idempotency_key=$2",
        [tenantId, "private-watch:" + result.body.instructionId])).rows).toEqual([]);
    });
  });

  it("keeps a business command after a capability question on the objective boundary", async () => {
    for (const instruction of [
      "What can you do? Then coordinate diligence and wait for the investment committee's approval.",
      "What can you do? Run underwriting for Atlas.",
      "What can you do? Start a diligence workstream for Atlas.",
      "Show me all your capabilities, then launch underwriting for Atlas.",
    ]) {
      const result = await submit(instruction);
      expect(result.status, JSON.stringify(result.body)).toBe(202);
      expect(result.body.answer).toBeUndefined();
      expect(result.body.objective?.objectiveLoopId).toBeTruthy();
      expect(result.state?.loops).toHaveLength(1);
      expect(result.state?.actions).toEqual([]);
    }
  });

  it.each([
    "What can you do? Also run underwriting for Atlas.",
    "Show workflow activity, run underwriting for Atlas.",
    "Show workflow activity for the last run, start underwriting for Atlas.",
  ])("preserves the business command in a separate clause: %s", async instruction => {
    const result = await submit(instruction);
    expect(result.status, JSON.stringify(result.body)).toBe(202);
    expect(result.body.answer).toBeUndefined();
    expect(result.body.objective?.objectiveLoopId).toBeTruthy();
    expect(result.state).toMatchObject({ queries: [], actions: [], loops: [expect.objectContaining({ state: "continue" })] });
  });

  it.each([
    "Could you run underwriting for Atlas",
    "Can you create an underwriting run for Atlas",
  ])("accepts a modal business request without punctuation as durable Work: %s", async instruction => {
    const result = await submit(instruction);
    expect(result.status, JSON.stringify(result.body)).toBe(202);
    expect(result.body.answer).toBeUndefined();
    expect(result.body.objective?.objectiveLoopId).toBeTruthy();
    expect(result.state).toMatchObject({ queries: [], actions: [], loops: [expect.objectContaining({ state: "continue" })] });
  });

  it("keeps noun uses of run, start and launch on their actual read boundaries", async () => {
    // A mutation-word guard can silently turn an ordinary read into durable work.
    // Phrase-only coverage cannot observe the real query receipt or absent loop.
    for (const instruction of ["Show workflow activity for the last run", "Can you show workflow activity for the last run", "Show workflow activity since the start", "Show workflow activity after the launch", "Show workflow activity for run, start and launch events"]) {
      const result = await submit(instruction);
      expect(result.status, JSON.stringify(result.body)).toBe(201);
      expect(result.body.answer).toMatchObject({ readOnly: true, intent: "agent_activity" });
      expect(result.body.objective).toBeUndefined();
      expect(result.state).toMatchObject({ loops: [], actions: [], queries: [expect.objectContaining({ intent: "agent_activity", status: "succeeded" })] });
    }
    for (const instruction of ["How long does an underwriting run take?", "What is the difference between run, start and launch?"]) {
      const informational = await submit(instruction);
      expect(informational.status, JSON.stringify(informational.body)).toBe(201);
      expect(informational.body.answer).toMatchObject({ readOnly: true, intent: "conversation" });
      expect(informational.state).toMatchObject({ loops: [], actions: [], queries: [] });
    }
  });

  it("does not call the configured classification model for a previous-month revenue read", async () => {
    const provider = `recall-${runId}`;
    const calls: string[] = [];
    registerProvider(provider, () => ({ name: provider, contextWindowTokens: 131072, async complete(options) {
      calls.push(options.user);
      return '{"terms":["revenue"]}';
    } }));
    process.env.LLM_PROVIDER_CLASSIFICATION_TEXT = provider;
    try {
      const result = await submit("What was our revenue the previous month?");
      expect(result.status, JSON.stringify(result.body)).toBe(201);
      expect(result.body.answer).toMatchObject({ readOnly: true, intent: "company_revenue" });
      expect(result.state).toMatchObject({
        loops: [], actions: [], queries: [expect.objectContaining({ intent: "company_revenue", status: "succeeded" })],
      });
      expect(calls).toEqual([]);
    } finally {
      const previous = prior.LLM_PROVIDER_CLASSIFICATION_TEXT;
      if (previous === undefined) delete process.env.LLM_PROVIDER_CLASSIFICATION_TEXT;
      else process.env.LLM_PROVIDER_CLASSIFICATION_TEXT = previous;
    }
  });

  it("does not inherit a different employee's capability thread", async () => {
    const first = await submit("What can you do?"); expectDiscovery(first);
    const refused = await submit("More detail please.", first.body.threadId, "other");
    expect(refused.status, JSON.stringify(refused.body)).toBe(404);
    expect(refused.body.answer).toBeUndefined();
    expect(refused.body.threadId).toBeUndefined();
  });

  it("replays the exact older input after a newer input and lifecycle update on the same Work", async () => {
    const firstInput = { instruction: "What can you do?", channel: "text", instructionId: randomUUID(), idempotencyKey: randomUUID() };
    const first = await http.request("actions", firstInput);
    expect(first.status, JSON.stringify(first.body)).toBe(201);
    const second = await http.request("actions", { instruction: "List your registered capabilities.", channel: "text", instructionId: randomUUID(), idempotencyKey: randomUUID(), workId: first.body.workId, threadId: first.body.threadId });
    await record("two accepted inputs on one Work", { firstInput, first, second });
    expect(second.status, JSON.stringify(second.body)).toBe(201);
    expect(second.body.workId).toBe(first.body.workId);
    expect(second.body.workInputId).not.toBe(first.body.workInputId);
    const replay = await http.request("actions", firstInput);
    await record("replay older input", replay);
    expect(replay.status, JSON.stringify(replay.body)).toBe(200);
    expect(replay.body).toMatchObject({ ...first.body, duplicate: true });
    const lifecycle = { kind: "independently_recorded_completion", source: "canonical Work owner" };
    await transitionWork(tenantId, first.body.workId, "completed", "completion_metadata_retained", {}, { finalOutcome: lifecycle });
    await recordWorkResponse({ tenantId, workId: first.body.workId, workInputId: first.body.workInputId, userId: actorId }, first.body);
    const work = (await admin.query("SELECT final_outcome FROM finnor_os.works WHERE tenant_id=$1 AND id=$2", [tenantId, first.body.workId])).rows[0];
    expect(work.final_outcome).toEqual(lifecycle);
    const replayAfterLifecycle = await http.request("actions", firstInput);
    await record("original replay after lifecycle change", { replayAfterLifecycle, work });
    expect(replayAfterLifecycle.body).toMatchObject({ ...first.body, duplicate: true });
    const counts = (await admin.query("SELECT (SELECT count(*)::int FROM finnor_os.work_inputs WHERE tenant_id=$1 AND work_id=$2) AS inputs,(SELECT count(*)::int FROM finnor_os.work_planner_attempts WHERE tenant_id=$1 AND work_id=$2) AS attempts", [tenantId, first.body.workId])).rows[0];
    expect(counts).toEqual({ inputs: 2, attempts: 2 });
    // Losing a response projection cannot authorize replay of a different input.
    await admin.query("DELETE FROM finnor_os.work_input_responses WHERE tenant_id=$1 AND work_input_id=$2", [tenantId, first.body.workInputId]);
    const unavailable = await http.request("actions", firstInput);
    await record("missing original receipt after a newer input", unavailable);
    expect(unavailable.status).toBe(500);
    expect(unavailable.body).toMatchObject({ workId: first.body.workId, workInputId: first.body.workInputId, duplicate: true });
    expect(unavailable.body.answer).toBeUndefined();
    expect(unavailable.body.assistantMessage).toBeUndefined();
    expect(unavailable.body.objective).toBeUndefined();
  });

  it("does not replay a private input response to a different employee with its exact request keys", async () => {
    const input = { instruction: "What can you do?", channel: "text", instructionId: randomUUID(), idempotencyKey: randomUUID() };
    const accepted = await http.request("actions", input);
    expect(accepted.status).toBe(201);
    const refused = await http.request("actions", input, "other");
    await record("foreign employee exact-key replay refusal", { input, accepted, refused });
    expect([403, 404, 409], JSON.stringify(refused.body)).toContain(refused.status);
    expect(JSON.stringify(refused.body)).not.toContain(accepted.body.threadId);
    expect(refused.body.answer).toBeUndefined();
    expect(refused.body.assistantMessage).toBeUndefined();
    const applicationUrl = new URL(adminUrl!); applicationUrl.username = "finnor_app"; applicationUrl.password = "finnor_app";
    const client = new pg.Client({ connectionString: applicationUrl.toString() }); await client.connect();
    const readAs = async (userId: string) => {
      await client.query("BEGIN");
      try {
        await client.query("SELECT set_config('app.tenant_id',$1,true),set_config('app.user_id',$2,true)", [tenantId, userId]);
        return (await client.query("SELECT response FROM finnor_os.work_input_responses WHERE tenant_id=$1 AND work_input_id=$2", [tenantId, accepted.body.workInputId])).rows;
      } finally { await client.query("ROLLBACK"); }
    };
    try {
      await expect(recordWorkResponse({ tenantId, workId: accepted.body.workId, workInputId: accepted.body.workInputId, userId: actorId }, { ...accepted.body, replacedReply: true })).rejects.toThrow("different principal or exact input");
      expect(await readAs(actorId)).toEqual([{ response: accepted.body }]);
      expect(await readAs(otherActorId)).toEqual([]);
      expect(await readAs("")).toEqual([]);
      for (const statement of ["UPDATE finnor_os.work_input_responses SET response='{}'::jsonb", "DELETE FROM finnor_os.work_input_responses"]) {
        await expect(client.query(statement)).rejects.toMatchObject({ code: "42501" });
      }
      await record("ordinary role exact reply privacy and immutability", { actorRows: 1, otherEmployeeRows: 0, anonymousRows: 0, mutationSqlState: "42501" });
    } finally { await client.end(); }
  });

  it("keeps legacy replies private across owner Work reads and denies same-tenant peers", async () => {
    const input = { instruction: "What can you do?", channel: "text", instructionId: randomUUID(), idempotencyKey: randomUUID() };
    const accepted = await http.request("actions", input);
    expect(accepted.status).toBe(201);
    // Recreate the previous release's actual cache layout without erasing history.
    const lifecycle = { kind: "legacy_lifecycle_evidence", independentlyRetained: true };
    await admin.query("UPDATE finnor_os.works SET final_outcome=$3::jsonb WHERE tenant_id=$1 AND id=$2", [tenantId, accepted.body.workId, JSON.stringify({ ...lifecycle, response: accepted.body })]);
    await admin.query("DELETE FROM finnor_os.work_input_responses WHERE tenant_id=$1 AND work_input_id=$2", [tenantId, accepted.body.workInputId]);
    for (const path of ["works", `works/${accepted.body.workId}`, `works/${accepted.body.workId}/execution`, "read-models/work-cases"]) {
      const owner = await http.read(path, "actor");
      await record("legacy cache redacted from authorized Work read", { path, owner });
      expect(owner.status, JSON.stringify(owner.body)).toBe(200);
      const ownedWork = path === "works" ? owner.body.works.find((row: { id: string }) => row.id === accepted.body.workId)
        : path === "read-models/work-cases" ? owner.body.data.find((row: { durableWork?: { id: string } }) => row.durableWork?.id === accepted.body.workId)?.durableWork
          : path.endsWith("/execution") ? owner.body.execution.work : owner.body.work.work;
      expect(ownedWork, `Owner must retain original Work in ${path}`).toMatchObject({ id: accepted.body.workId, finalOutcome: lifecycle });
      expect(JSON.stringify(owner.body)).not.toContain(accepted.body.assistantMessage.id);
      expect(JSON.stringify(owner.body)).not.toContain('"response":');

      const foreign = await http.read(path, "other");
      await record("same-tenant peer Work privacy refusal", { path, foreign });
      if (path === "works") {
        expect(foreign.status, JSON.stringify(foreign.body)).toBe(200);
        expect(foreign.body.works.some((row: { id: string }) => row.id === accepted.body.workId)).toBe(false);
      } else if (path === "read-models/work-cases") {
        expect(foreign.status, JSON.stringify(foreign.body)).toBe(200);
        expect(foreign.body.data.some((row: { durableWork?: { id: string } }) => row.durableWork?.id === accepted.body.workId)).toBe(false);
      } else {
        expect(foreign.status, JSON.stringify(foreign.body)).toBe(404);
      }
      expect(JSON.stringify(foreign.body)).not.toContain(accepted.body.assistantMessage.id);
      expect(JSON.stringify(foreign.body)).not.toContain(accepted.body.workInputId);
      expect(JSON.stringify(foreign.body)).not.toContain('"response":');
    }
    const replay = await http.request("actions", input);
    await record("legacy cache exact-owner replay", replay);
    expect(replay.status).toBe(200);
    expect(replay.body).toMatchObject({ ...accepted.body, duplicate: true });
    const preserved = (await admin.query("SELECT final_outcome FROM finnor_os.works WHERE tenant_id=$1 AND id=$2", [tenantId, accepted.body.workId])).rows[0].final_outcome;
    expect(preserved).toEqual({ ...lifecycle, response: accepted.body });
  });

  it("refuses foreign Work IDs for typed and economic programme queries before private intake", async () => {
    const owned = await http.request("queries", {
      intent: "work_list", page: { limit: 10 }, idempotencyKey: randomUUID(),
    }, "actor");
    expect(owned.status, JSON.stringify(owned.body)).toBe(201);
    const workId = owned.body.workId as string;
    const [before] = (await admin.query(
      "SELECT status,(SELECT count(*)::int FROM finnor_os.work_inputs WHERE tenant_id=$1 AND work_id=$2) AS inputs FROM finnor_os.works WHERE tenant_id=$1 AND id=$2",
      [tenantId, workId],
    )).rows;
    expect(before).toBeDefined();

    // A second employee in the *same tenant* knows the exact Work UUID. The
    // query boundary must not turn that knowledge into a new Work input.
    const foreignTyped = await http.request("queries", {
      intent: "work_list", page: { limit: 10 }, workId, idempotencyKey: randomUUID(),
    }, "other");
    await record("foreign typed Work query refused", { foreignTyped, workId });
    expect(foreignTyped.status, JSON.stringify(foreignTyped.body)).toBe(404);
    expect(foreignTyped.body).toEqual({ error: "Work not found" });

    // The special economic-programme reader previously resolved the latest
    // input using only the tenant and Work ID. It must reject before that read,
    // regardless of whether the requested programme exists.
    const foreignEconomic = await http.request("queries", {
      intent: "economic_programme_v1", programmeId: randomUUID(), workId,
      idempotencyKey: randomUUID(),
    }, "other");
    await record("foreign economic programme Work query refused", { foreignEconomic, workId });
    expect(foreignEconomic.status, JSON.stringify(foreignEconomic.body)).toBe(404);
    expect(foreignEconomic.body.workInputId).toBeUndefined();
    expect(foreignEconomic.body.instructionId).toBeUndefined();

    // Internal native entry points must enforce the same employee fence before
    // any input lookup or private reader, even when the UUID is already known.
    for (const query of [
      { intent: "harness_program_v1", workId, programId: randomUUID() },
      { intent: "economic_programme_v1", workId, programmeId: randomUUID() },
      { intent: "confidential_economic_computation_v1", workId },
      { intent: "execution_proof_capsule_v1", workId },
    ]) {
      let reachedReader = false;
      await expect(observeOriginalWork(query, {
        tenantId, userId: otherActorId, employeeId: otherActorId, role: "owner",
      }, { workId }, { execute: async () => { reachedReader = true; throw new Error("PRIVATE_READER_REACHED"); } })).rejects.toBeInstanceOf(WorkControlAuthorizationError);
      expect(reachedReader).toBe(false);
    }

    // Every HTTP entry accepting an explicit Work ID must use the same
    // authoritative current-owner claim. The peer is an active employee of
    // this exact tenant, so a cross-tenant test would not catch these bugs.
    for (const [path, body] of [
      ["actions", {
        instruction: "Continue the exact existing Work", channel: "text",
        workId, instructionId: randomUUID(), idempotencyKey: randomUUID(),
      }],
      ["objectives", {
        objective: "Continue the exact existing Work with an objective",
        channel: "text", workId, instructionId: randomUUID(), idempotencyKey: randomUUID(),
      }],
      ["outcome-packs", {
        packId: "deal_request_resolution", input: { dealId: randomUUID(), mode: "approval" },
        channel: "console", workId, instructionId: randomUUID(), idempotencyKey: randomUUID(),
      }],
    ] as const) {
      const denied = await http.request(path, body, "other");
      await record("foreign Work continuation refused", { path, denied, workId });
      expect(denied.status, `${path}: ${JSON.stringify(denied.body)}`).toBe(404);
      expect(JSON.stringify(denied.body)).not.toContain(owned.body.workInputId);
      expect(JSON.stringify(denied.body)).not.toContain(owned.body.instructionId);
    }

    const [after] = (await admin.query(
      "SELECT status,(SELECT count(*)::int FROM finnor_os.work_inputs WHERE tenant_id=$1 AND work_id=$2) AS inputs FROM finnor_os.works WHERE tenant_id=$1 AND id=$2",
      [tenantId, workId],
    )).rows;
    expect(after).toEqual(before);
  });

  it("denies participant access to owner capability endpoints before intake", async () => {
    await admin.query("UPDATE finnor_os.users SET role='participant' WHERE tenant_id=$1 AND id=$2", [tenantId, otherActorId]);
    try {
      const remaining = (await admin.query("SELECT count(*)::int count FROM finnor_os.employee_role_assignments WHERE tenant_id=$1 AND employee_id=$2 AND active", [tenantId, otherActorId])).rows[0];
      expect(remaining.count).toBe(0);
      const freshParticipant = randomUUID();
      await admin.query("INSERT INTO finnor_os.users(id,tenant_id,email,role,status) VALUES($1,$2,$3,'participant','active')", [freshParticipant, tenantId, `${freshParticipant}@participant.test.invalid`]);
      for (const [path, method] of [
        ["capabilities/runs", "GET"], ["capabilities/runs", "POST"],
        ["capabilities/runs/" + randomUUID(), "GET"],
        ["capabilities/planner/activation", "GET"], ["capabilities/planner/activation", "POST"],
        ["capabilities/nango/sources", "GET"], ["capabilities/nango/connect", "POST"],
      ] as const) {
        const result = await http.request(path, {}, "other", undefined, method);
        await record("participant owner capability refused", { path, method, result });
        expect(result.status, `${method} ${path}: ${JSON.stringify(result.body)}`).toBe(403);
      }
    } finally { await admin.query("UPDATE finnor_os.users SET role='owner' WHERE tenant_id=$1 AND id=$2", [tenantId, otherActorId]); }
  });

  it("replays the original typed query snapshot after a later query on its Work", async () => {
    const input = { intent: "work_list", page: { limit: 100 }, idempotencyKey: randomUUID() };
    const first = await http.request("queries", input);
    expect(first.status, JSON.stringify(first.body)).toBe(201);
    const second = await http.request("queries", { ...input, workId: first.body.workId, idempotencyKey: randomUUID() });
    expect(second.status, JSON.stringify(second.body)).toBe(201);
    expect(second.body.workInputId).not.toBe(first.body.workInputId);
    const replay = await http.request("queries", input);
    await record("typed query input snapshot replay", { input, first, second, replay });
    expect(replay.status, JSON.stringify(replay.body)).toBe(200);
    expect(replay.body).toMatchObject({ ...first.body, duplicate: true });
    const executions = (await admin.query("SELECT count(*)::int AS count FROM finnor_os.work_query_executions WHERE tenant_id=$1 AND work_id=$2", [tenantId, first.body.workId])).rows[0].count;
    expect(executions).toBe(2);
    const changed = await http.request("queries", { ...input, page: { limit: 1 } });
    expect(changed.status, JSON.stringify(changed.body)).toBe(409);
    await admin.query("DELETE FROM finnor_os.work_input_responses WHERE tenant_id=$1 AND work_input_id=$2", [tenantId, first.body.workInputId]);
    const unavailable = await http.request("queries", input);
    await record("typed query missing exact reply", { changed, unavailable });
    expect(unavailable.status).toBe(500);
    expect(unavailable.body).toMatchObject({ workId: first.body.workId, workInputId: first.body.workInputId, instructionId: first.body.instructionId, duplicate: true });
    expect(unavailable.body.result).toBeUndefined();
    expect((await admin.query("SELECT count(*)::int AS count FROM finnor_os.work_query_executions WHERE tenant_id=$1 AND work_id=$2", [tenantId, first.body.workId])).rows[0].count).toBe(2);
  });

  it("persists and replays a real PE query with canonical date-valued rows", async () => {
    const companyId = randomUUID();
    await admin.query("INSERT INTO finnor_os.external_organizations(id,tenant_id,organization_key,name,kind) VALUES($1,$2,$3,'Reply serialization target','other')", [companyId, tenantId, `reply-${companyId}`]);
    const deal = await createDeal({ auth: { tenantId, userId: actorId, employeeId: actorId, role: "owner" }, provenance: { sourceSystem: "integration:input-reply", createdBy: actorId } }, {
      targetOrganizationId: companyId, name: "Reply serialization Deal", dealLeadEmployeeId: actorId,
      signedLoiAt: new Date("2026-09-01T00:00:00.000Z"), targetClosingAt: new Date("2026-12-01T00:00:00.000Z"),
    });
    expect(deal.row.createdAt).toBeInstanceOf(Date);
    const input = { intent: "deal_context", dealId: String(deal.row.id), idempotencyKey: randomUUID() };
    const first = await http.request("queries", input);
    await record("PE typed query containing canonical dates", { input, first, ownerRow: deal.row });
    expect(first.status, JSON.stringify(first.body)).toBe(201);
    expect(first.body.result.deal.createdAt).toBe((deal.row.createdAt as Date).toISOString());
    const replay = await http.request("queries", input);
    await record("PE typed query date snapshot replay", replay);
    expect(replay.status, JSON.stringify(replay.body)).toBe(200);
    expect(replay.body).toMatchObject({ ...first.body, duplicate: true });
  });

  it.each([
    { dealName: "Project Cedar", subject: "open closing conditions", intent: "closing_readiness", summary: "Obtain signed lender consent" },
    { dealName: "Project Birch", subject: "deal workstreams", intent: "deal_workstreams", summary: "Closing conditions" },
  ])("completes the default $dealName summary with verified $intent evidence", async ({ dealName, subject, intent, summary }) => {
    const auth = { tenantId, userId: actorId, employeeId: actorId, role: "owner" } as const;
    const owner = { partyType: "employee", partyId: actorId } as const;
    const companyId = randomUUID();
    const roleId = randomUUID();
    await admin.query("INSERT INTO finnor_os.external_organizations(id,tenant_id,organization_key,name,kind) VALUES($1,$2,$3,'Cedar target','other')", [companyId, tenantId, companyId]);
    await admin.query("INSERT INTO finnor_os.employee_roles(id,tenant_id,key,name) VALUES($1,$2,$3,'Summary authority')", [roleId, tenantId, roleId]);
    await admin.query("INSERT INTO finnor_os.employee_role_assignments(tenant_id,employee_id,role_id,resource_scope) VALUES($1,$2,$3,'{\"kind\":\"tenant\"}')", [tenantId, actorId, roleId]);
    await admin.query("INSERT INTO finnor_os.role_authority_grants(tenant_id,role_id,capability,resource_type,effect,max_risk,approval_required) VALUES($1,$2,'*','*','allow','high',false)", [tenantId, roleId]);
    const dealId = String((await createDeal({ auth }, { name: dealName, targetOrganizationId: companyId, dealLeadEmployeeId: actorId, signedLoiAt: new Date(), targetClosingAt: new Date(Date.now() + 86_400_000) })).row.id);
    const workstreamId = String((await createWorkstream({ auth }, { dealId, kind: "closing", name: "Closing conditions", owner })).row.id);
    const unknown = await submit(`Prepare a short summary of ${subject} for ${dealName} Unregistered`);
    expect(unknown.status, JSON.stringify(unknown.body)).toBe(422);
    expect(unknown.body.error).toContain("identify the named deal");
    expect(unknown.state).toMatchObject({ loops: [], queries: [] });
    const selectedDeal = String((await createDeal({ auth }, { name: `${dealName} Alternate`, targetOrganizationId: companyId,
      dealLeadEmployeeId: actorId, signedLoiAt: new Date(), targetClosingAt: new Date(Date.now() + 86_400_000) })).row.id);
    const selected = { entityType: "pe_deal", entityId: selectedDeal };
    const standalone = await submit("Write A through Z", undefined, "actor", {
      version: 1, capturedAt: new Date().toISOString(), source: "text", selectedEntities: [selected], businessRoot: selected,
      excludedEntities: [], filters: [], surface: { id: "home", spatialState: "canvas", route: "/centropy" },
    });
    expectDiscovery(standalone);
    expect(standalone.body.answer.spokenSummary).toBe("ABCDEFGHIJKLMNOPQRSTUVWXYZ");
    const historical = await submit(`Prepare a short summary of ${subject} for ${dealName} as of yesterday`, undefined, "actor", {
      version: 1, capturedAt: new Date().toISOString(), source: "text", selectedEntities: [selected], businessRoot: selected,
      excludedEntities: [], filters: [], surface: { id: "home", spatialState: "canvas", route: "/centropy" },
    });
    expect(historical.status, JSON.stringify(historical.body)).toBe(422);
    expect(historical.body.error).toContain("identify the named deal");
    expect(historical.state).toMatchObject({ loops: [], queries: [] });
    const historicalById = await submit(`Prepare a short summary of ${subject} for ${dealId} as of yesterday`);
    expect(historicalById.status, JSON.stringify(historicalById.body)).toBe(202);
    expect(historicalById.state).toMatchObject({ loops: [{ id: historicalById.body.objective.objectiveLoopId }], queries: [] });
    const { rows: [historicalWork] } = await admin.query(
      "SELECT success_condition FROM finnor_os.work_objective_loops WHERE tenant_id=$1 AND id=$2",
      [tenantId, historicalById.body.objective.objectiveLoopId],
    );
    expect(historicalWork.success_condition.criteria).toContainEqual(expect.objectContaining({ kind: "decision_evidence" }));
    expect(historicalWork.success_condition.criteria).not.toContainEqual(expect.objectContaining({ kind: "canonical_query" }));
    const conditionText = "Obtain signed lender consent";
    await createClosingCondition({ auth }, { dealId, workstreamId, conditionText, category: "financing", owner });
    if (intent === "closing_readiness") {
      const stalled = await submit(`Prepare a short summary of ${subject} for ${dealName}`);
      const original = { tenantId, workId: stalled.body.workId, objectiveLoopId: stalled.body.objective.objectiveLoopId };
      const worker = new FinnorOrchestrator();
      expect(await worker.runObjectiveIteration(original)).toBe("blocked");
      const initial = await http.read(`works/${original.workId}`);
      expect(stalled.body.objective).toMatchObject({ state: "blocked", readinessGap: expect.stringContaining("check:objective_success") });
      expect(initial.body.work).toMatchObject({
        read: { complete: true }, work: { status: "blocked" }, objectiveSteps: [], queryExecutions: [], actions: [],
        objectiveLoop: { state: "blocked", reason: stalled.body.objective.readinessGap },
      });
      expect(initial.body.work.objectiveLoop.reason).toContain("enable completion checks, then continue this Work");
      const profiles = await http.read("workforce/profiles");
      expect(profiles.body.data).toMatchObject({ configurationState: "unconfigured", page: { totalCount: 0 } });
      const verifier = {
        key: "objective-verifier", name: "Objective verifier",
        capabilityGrants: [{ kind: "check", capability: "check:objective_success" }],
      };
      const setup = await http.request("workforce/profiles", verifier);
      expect(setup.status, JSON.stringify(setup.body)).toBe(201);
      const control = `works/${original.workId}/objective`;
      const continued = await http.request(control, { command: "continue" });
      expect(continued.status, JSON.stringify(continued.body)).toBe(202);

      // A successful readiness check cannot guarantee that the same verifier
      // is still enabled when the queued iteration reaches assignment.
      const profile = { ...verifier, profileId: setup.body.profile.id };
      const revoked = await http.request("workforce/profiles", { ...profile, status: "disabled" });
      expect(revoked.status, JSON.stringify(revoked.body)).toBe(200);
      expect(await worker.runObjectiveIteration(original)).toBe("blocked");
      const blocked = await http.read(`works/${original.workId}`);
      expect(blocked.body.work).toMatchObject({ read: { complete: true }, work: { status: "blocked" }, objectiveLoop: {
        state: "blocked", reason: "No enabled AgentProfileRevision is eligible for check:objective_success.",
      } });
      expect(blocked.body.work.objectiveSteps.at(-1).observation).toMatchObject({
        workforceStatus: "unassigned", capability: "check:objective_success", ineligibility: {},
      });
      expect(blocked.body.work.actions).toHaveLength(0);
      const restored = await http.request("workforce/profiles", { ...profile, status: "enabled" });
      expect(restored.status, JSON.stringify(restored.body)).toBe(200);
      expect((await http.request(control, { command: "continue" })).status).toBe(202);
      expect(await worker.runObjectiveIteration(original)).toBe("completed");
      const saved = await http.read(`works/${original.workId}`);
      expect(saved.body.work.work.status).toBe("completed");
      expect(saved.body.work.objectiveLoop.id).toBe(original.objectiveLoopId);
      expect(saved.body.work.actions).toHaveLength(0);
    }
    await configureAgentProfile(tenantId, createDefaultPluginRegistry(), {
      key: `summary-${intent}`, name: "Summary worker", actor: auth,
      capabilityGrants: [{ kind: "query", capability: `query:${intent}` }, { kind: "check", capability: "check:objective_success" }],
      autonomyLimits: { maxActions: 1, maxQueries: 3, maxReplans: 1, maxPlannerCalls: 1, maxWallClockMs: 120_000 },
    });

    const started = performance.now();
    const result = await submit(`Prepare a short summary of ${subject} for ${dealName}`);
    expect(result.status, JSON.stringify(result.body)).toBe(202);
    const { workId, objective } = result.body;
    expect(objective?.objectiveLoopId).toBeTruthy();
    const runtime = new FinnorOrchestrator();
    expect(await runtime.runObjectiveIteration({ tenantId, workId, objectiveLoopId: objective.objectiveLoopId })).toBe("completed");
    const elapsedMs = Math.round(performance.now() - started);

    const response = await http.read(`works/${workId}`);
    expect(response.status).toBe(200);
    expect(response.body.work).toMatchObject({
      work: { status: "completed", finalOutcome: { kind: "objective", spokenSummary: expect.stringContaining(summary),
        successVerification: { state: "verified" } } },
      objectiveLoop: { state: "completed" },
      actions: [],
      queryExecutions: [
        { intent, status: "succeeded" },
        { intent, status: "succeeded" },
      ],
      planRevisions: [{ status: "completed", completionProof: { verified: true, evidenceRefs: [
        { type: "work_query_execution", id: expect.any(String) },
      ] } }],
    });
    const [plan] = response.body.work.planRevisions;
    expect(plan.goalSpec).toMatchObject({ source: "objective_first_policy" });
    expect(plan.completionProof.evidenceRefs[0].id).toBe(response.body.work.queryExecutions[1].id);
    expect(response.body.work.work.finalOutcome.successVerification.results.find((entry: { kind: string }) => entry.kind === "canonical_query"))
      .toMatchObject({ satisfied: true, observed: { actual: "ok", spokenSummary: expect.stringContaining(summary) } });
    expect(response.body.work.queryExecutions[1].request).toEqual({ intent, dealId });
    expect(response.body.work.queryExecutions[1].workInputId).toBe(result.body.workInputId);
    if (intent === "closing_readiness") {
      expect(response.body.work.work.finalOutcome.spokenSummary).toContain("optional open conditions are not included");
    }
    console.log(`DEFAULT_SUMMARY_COMPLETION_MS ${intent} ${elapsedMs}`);
  });

  it("keeps navigation in the thread and resolves the bot examples against the selected deal", async () => {
    const greeting = await submit("hi");
    const music = "help me find midnight trio song !! gimme link for it";
    const starters: string[] = [workspaceExamples.open_requests, workspaceExamples.closing_readiness, workspaceExamples.critical_dependencies];
    for (const question of [music, ...starters, workspaceExamples.objective_help, "when do i have my next meet?"]) {
      const result = await submit(question, greeting.body.threadId);
      expectDiscovery(result);
      if (starters.includes(question)) {
        expect(result.body.answer.spokenSummary).toContain("Choose a deal first");
      }
      expect(result.body.conversationOnly).toBe(true);
      const saved = await http.read("threads/" + result.body.threadId);
      expect(saved.body.messages.at(-1)).toMatchObject({ originalText: result.body.answer.spokenSummary, workId: null });
      expect(saved.body.thread.activeWorkId).toBeNull();
    }
    const auth = { tenantId, userId: actorId, employeeId: actorId, role: "owner" } as const;
    const owner = { partyType: "employee", partyId: actorId } as const;
    const companyId = randomUUID(), roleId = randomUUID();
    await admin.query("INSERT INTO finnor_os.external_organizations(id,tenant_id,organization_key,name,kind) VALUES($1,$2,$3,'Diligence target','other')", [companyId,tenantId,companyId]);
    await admin.query("INSERT INTO finnor_os.employee_roles(id,tenant_id,key,name) VALUES($1,$2,$3,'Deal reader')", [roleId,tenantId,roleId]);
    await admin.query("INSERT INTO finnor_os.employee_role_assignments(tenant_id,employee_id,role_id,resource_scope) VALUES($1,$2,$3,'{\"kind\":\"tenant\"}')", [tenantId,actorId,roleId]);
    await admin.query("INSERT INTO finnor_os.role_authority_grants(tenant_id,role_id,capability,resource_type,effect,max_risk,approval_required) VALUES($1,$2,'*','*','allow','high',false)", [tenantId,roleId]);
    const dealId = String((await createDeal({ auth }, { name: "Project Juniper", targetOrganizationId: companyId, dealLeadEmployeeId: actorId,
      signedLoiAt: new Date(), targetClosingAt: new Date(Date.now() + 86_400_000) })).row.id);
    const workstreamId = String((await createWorkstream({ auth }, { dealId, kind: "closing", name: "Closing", owner })).row.id);
    const party = await addDealParty({ auth }, { dealId, party: { partyType: "external_organization", partyId: companyId }, role: "lender" });
    const requestText = "Provide the signed lender waiver";
    await createRequest({ auth }, { dealId, workstreamId, owner, requestText, requestedFromDealPartyId: String(party.row.id), requiresAcceptedDeliverable: true });
    const selected = { entityType: "pe_deal", entityId: dealId };
    const scoped = { version: 1, capturedAt: new Date().toISOString(), source: "text", selectedEntities: [selected],
      businessRoot: selected, excludedEntities: [], filters: [], surface: { id: "home", spatialState: "canvas", route: "/centropy" } };
    for (const instruction of ["Prepare an investment committee memo for Project Juniper",
      "Prepare a memo for Project Juniper with valuation and leverage", "Draft a memo"]) {
      const result = await submit(instruction, undefined, "actor", scoped);
      expect(result.status, JSON.stringify(result.body)).toBe(202);
      expect(result.body.objective?.route).toBe("OBJECTIVE");
      expect(result.state).toMatchObject({ queries: [], loops: [expect.objectContaining({ state: "continue" })] });
      expect(result.body.query).toBeUndefined();
      expect(result.body.answer?.intent).not.toBe("closing_readiness");
    }
    for (const intent of ["open_requests", "closing_readiness", "critical_dependencies"] as const) {
      const result = await submit(workspaceExamples[intent], undefined, "actor", scoped);
      expect(result.status, JSON.stringify(result.body)).toBe(201);
      expect(result.state).toMatchObject({ work: { status: "completed" }, loops: [], actions: [], queries: [{ intent, status: "succeeded" }] });
      const saved = await http.read("works/" + result.body.workId);
      expect(saved.body.work.work.finalOutcome.query).toMatchObject({ request: { intent, dealId },
        result: { execution: { workInputId: result.body.workInputId, workId: result.body.workId, status: "succeeded" } } });
      if (intent === "open_requests") {
        expect(result.body.answer.spokenSummary).toContain(requestText);
        expect(result.body.answer.spokenSummary).toMatch(/accepted deliverable/i);
      }
      if (intent !== "critical_dependencies") {
        const followUp = await submit("Draft a memo", result.body.threadId, "actor", scoped);
        if (intent === "closing_readiness") {
          expect(followUp.status, JSON.stringify(followUp.body)).toBe(201);
          expect(followUp.state).toMatchObject({ queries: [{ intent, status: "succeeded" }], loops: [], actions: [] });
        } else {
          expect(followUp.status, JSON.stringify(followUp.body)).toBe(202);
          expect(followUp.state).toMatchObject({ queries: [], loops: [expect.objectContaining({ state: "continue" })] });
        }
      }
    }
  }, 60_000);

  it("stops capability continuation at a changed business topic", async () => {
    const first = await submit("What can you do?"); expectDiscovery(first);
    const priorInstruction = "Ensure the selected fund's diligence is coordinated and wait for approval.";
    const changed = await submit(priorInstruction, first.body.threadId);
    expect(changed.status, JSON.stringify(changed.body)).toBe(202);
    const followup = await submit("More detail please.", first.body.threadId);
    expect(followup.status, JSON.stringify(followup.body)).toBe(201);
    expect(followup.body).toMatchObject({
      conversationOnly: true,
      answer: { readOnly: true, evidence: [expect.objectContaining({ source: "conversation_model" })] },
    });
    expect(followup.body.objective).toBeUndefined();
    expect(followup.state?.loops).toEqual([]);
    expect(modelInputs.at(-1)).toMatchObject({
      instruction: "More detail please.",
      conversation: { recentMessages: expect.arrayContaining([expect.objectContaining({
        role: "user", text: priorInstruction, workId: changed.body.workId,
      })]) },
    });
    const thread = await http.read(`threads/${first.body.threadId}`);
    expect(thread.body.thread).toMatchObject({ activeWorkId: changed.body.workId, activeObjectiveLoopId: changed.body.objective.objectiveLoopId });
  });

  it("retries the accepted semantic Objective when setup failed before creating a loop", async () => {
    const instruction = "The Cedar team needs a final pass prepared.";
    expect(classifyInstructionRoute({ instruction, fastReadDecision: { route: "planner", reason: "unsupported" } }).route).toBe("CONVERSATION");
    const input = await receiveWork({ tenantId, instruction, channel: "text", userId: actorId });
    const original = await prepareEmployeeConversationTurn({
      ctx: { tenantId, employeeId: actorId, userId: actorId, role: "owner" },
      instruction, instructionId: input.instructionId, channel: "text",
    });
    await recordWorkInputRoute({ tenantId, workId: input.workId, workInputId: input.workInputId, status: input.status,
      decision: { version: 1, route: "OBJECTIVE", reasonCodes: ["semantic_intent"] },
    });
    await transitionWork(tenantId, input.workId, "failed", "intake_pre_orchestration_failed", {}, {
      expectedStatus: "received", expectedWorkInputId: input.workInputId,
    });
    const before = await http.read(`threads/${original.threadId}`);
    expect(before.body.thread).toMatchObject({ activeWorkId: null, activeObjectiveLoopId: null });

    const retried = await http.request(`works/${input.workId}/retry`, { idempotencyKey: randomUUID() });
    expect(retried.status, JSON.stringify(retried.body)).toBe(202);
    expect(retried.body).toMatchObject({ workId: input.workId, workInputId: input.workInputId, recovery: true,
      objective: { objectiveLoopId: expect.any(String), route: "OBJECTIVE" },
    });
    expect(retried.body.answer).toBeUndefined();
    const thread = await http.read(`threads/${original.threadId}`);
    expect(thread.body.thread).toMatchObject({ activeWorkId: input.workId, activeObjectiveLoopId: retried.body.objective.objectiveLoopId });
    expect(thread.body.messages).toContainEqual(expect.objectContaining({
      id: original.userMessage.id, workId: input.workId, workInputId: input.workInputId,
    }));
  });

  it("uses exact thread context through the production orchestrator embedding too", async () => {
    // HTTP supplies a route decision. A worker or SDK embedding does not, so it
    // independently risks losing context before the same conversational owner.
    const first = await submit("What can you do?"); expectDiscovery(first);
    const ctx = { tenantId, userId: actorId, employeeId: actorId, role: "owner" as const };
    const instruction = "More detail please.", instructionId = randomUUID();
    const prepared = await prepareEmployeeConversationTurn({ ctx, threadId: first.body.threadId, instruction, instructionId, idempotencyKey: randomUUID(), channel: "text" });
    const result = await new FinnorOrchestrator().handleInstructionResult(instruction, ctx, { instructionId, channel: "text", conversationContext: prepared.context });
    await record("orchestrator-embedding", result);
    expect(result.answer).toMatchObject({ readOnly: true, evidence: [expect.objectContaining({ source: "planning_capability_manifest" })] });
    expect(result.objective).toBeUndefined();
    expect(result.actions).toEqual([]);
  });
});

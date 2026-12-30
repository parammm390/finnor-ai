import { readReview } from "../../packages/private-equity/src/capital-learning/review";
import { inspectBasis } from "../../packages/private-equity/src/capital-learning/ledger";
import { recordOutcome } from "../../packages/private-equity/src/digital-twin";
import { prepareIcArtifactPacket, readIcArtifactPacketQueue } from "../../packages/private-equity/src/ic-artifact-packet";
import { resolve } from "node:path";
import { randomUUID } from "node:crypto";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { closePool, configureTenantVertical } from "@finnor/db";
import { FinnorOrchestrator } from "@finnor/orchestration";
import {
  activateIcCondition,
  activateInvestmentCase,
  answerIcQuestion,
  attachCanonicalDocument,
  attachIcQuestionSource,
  beginIcPreparation as beginIcPreparationExact,
  closeIcVoting as closeIcVotingExact,
  createDeal,
  createDealRisk,
  createIcCase,
  createIcCommitteeConfiguration,
  createIcCondition,
  createIcQuestion,
  createIcRecommendation,
  createInvestmentCase,
  createWorkstream,
  finalizeIcDecision as finalizeIcDecisionExact,
  getIcWorkspace,
  groundIcMemoDocumentVersion,
  markIcReadyForReview as markIcReadyForReviewExact,
  markIcReadyForVote as markIcReadyForVoteExact,
  openIcVoting as openIcVotingExact,
  prepareIcDecisionProposal as prepareIcDecisionProposalExact,
  recordIcDissent,
  recordIcVote as recordIcVoteExact,
  resolveIcQuestion,
  resolveDealRisk,
  satisfyIcCondition,
  selectIcMemoVersion as selectIcMemoVersionExact,
  startMitigatingDealRisk,
  supersedeIcCondition,
  withdrawIcCase,
  waiveIcQuestion,
  type IcPolicySnapshot,
  type PeMutationContext,
  selectPrimaryIcUnderwritingRun as selectPrimaryIcUnderwritingRunExact,
} from "@finnor/private-equity";
import { migrate } from "../../packages/db/migrate";
import { ownedHttp } from "../../scripts/v5/owned-http.mts";
import { LIVE_CONTROL_OPERATIONS } from "../../packages/private-equity/src/live-controls/contracts";
import { executeAttentionQueueQuery } from "@finnor/read-models";
import { runWorkflowStep } from "../../apps/worker/src/handlers/run-workflow-step";
import { reviewedEffectHash } from "../reviewed-effect";
import { recordIcCaseRecusal, requireCurrentFinalizedIcPacketTx } from "../../packages/private-equity/src/ic-repository";
import { attachWorkToDealGraph, peTransaction } from "../../packages/private-equity/src/repository";

const SUPER_URL = process.env.DATABASE_URL ?? "postgres://finnor:finnor@localhost:5432/finnor";
const APP_URL = SUPER_URL.replace(/\/\/[^@]+@/, "//finnor_app:finnor_app@");

function withPacket<I extends { icCaseId: string; expectedPacketRevision: string }, R>(
  operation: (ctx: PeMutationContext, input: I) => Promise<R>,
) {
  return async (ctx: PeMutationContext, input: Omit<I, "expectedPacketRevision"> & { expectedPacketRevision?: string }): Promise<R> => {
    const expectedPacketRevision = input.expectedPacketRevision
      ?? (await getIcWorkspace(ctx, { icCaseId: input.icCaseId })).packetRevision!.id;
    return operation(ctx, { ...input, expectedPacketRevision } as I);
  };
}

const beginIcPreparation = withPacket(beginIcPreparationExact);
const closeIcVoting = withPacket(closeIcVotingExact);
const finalizeIcDecision = withPacket(finalizeIcDecisionExact);
const markIcReadyForReview = withPacket(markIcReadyForReviewExact);
const markIcReadyForVote = withPacket(markIcReadyForVoteExact);
const openIcVoting = withPacket(openIcVotingExact);
const prepareIcDecisionProposal = withPacket(prepareIcDecisionProposalExact);
const recordIcVote = withPacket(recordIcVoteExact);
const selectIcMemoVersion = withPacket(selectIcMemoVersionExact);
const selectPrimaryIcUnderwritingRun = withPacket(selectPrimaryIcUnderwritingRunExact);

async function canConnect(url: string): Promise<boolean> {
  const client = new pg.Client({ connectionString: url, connectionTimeoutMillis: 2_000 });
  try {
    await client.connect();
    return true;
  } catch {
    return false;
  } finally {
    await client.end().catch(() => undefined);
  }
}

function context(tenantId: string, employeeId: string): PeMutationContext {
  return {
    auth: { tenantId, userId: employeeId, employeeId, role: "owner" },
    provenance: { sourceSystem: "integration:p5-ic", createdBy: employeeId },
  };
}

function idOf(value: Record<string, unknown>, key = "id"): string {
  const id = value[key];
  if (typeof id !== "string") throw new Error(`${key} was not returned as an ID`);
  return id;
}

async function tenantQuery<T extends pg.QueryResultRow = pg.QueryResultRow>(
  tenantId: string,
  userId: string,
  sql: string,
  values: unknown[] = [],
  actorId = userId,
): Promise<pg.QueryResult<T>> {
  const client = new pg.Client({ connectionString: APP_URL });
  await client.connect();
  try {
    await client.query("BEGIN");
    await client.query("SET LOCAL search_path=finnor_os,public");
    await client.query(
      "SELECT set_config('app.tenant_id',$1,true),set_config('app.user_id',$2,true),set_config('app.pe_actor',$3,true)",
      [tenantId, userId, actorId],
    );
    const result = await client.query<T>(sql, values);
    await client.query("COMMIT");
    return result;
  } catch (error) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw error;
  } finally {
    await client.end();
  }
}

async function expectRejected(action: () => Promise<unknown>, pattern: RegExp): Promise<void> {
  try {
    await action();
  } catch (error) {
    const messages: string[] = [];
    let current: unknown = error;
    const seen = new Set<unknown>();
    while (typeof current === "object" && current !== null && !seen.has(current)) {
      seen.add(current);
      messages.push(String((current as Error).message));
      current = "cause" in current ? (current as { cause?: unknown }).cause : undefined;
    }
    expect(messages.join("\ncaused by: ")).toMatch(pattern);
    return;
  }
  throw new Error(`Expected rejection matching ${pattern}`);
}

const available = await canConnect(SUPER_URL);

describe.skipIf(!available)("P5 governed PE Investment Committee runtime", () => {
  const tenantA = randomUUID();
  const tenantB = randomUUID();
  const members = Array.from({ length: 20 }, () => randomUUID());
  const benchmarkMembers = [...members, ...Array.from({ length: 30 }, () => randomUUID())];
  const outsider = randomUUID();
  const ownerA = members[0]!;
  const ownerB = randomUUID();
  const targetA = randomUUID();
  const targetB = randomUUID();
  const orgUnitA = randomUUID();
  const policyId = randomUUID();
  const policyRevisionId = randomUUID();
  const workId = randomUUID();
  const memoDocumentId = randomUUID();
  const memoVersionId = randomUUID();
  const memoAnchorId = "p5-memo-summary";
  const memoAnchorHash = "b".repeat(64);
  const wrongRootDocumentId = randomUUID();
  const wrongRootVersionId = randomUUID();
  const ctxA = context(tenantA, ownerA);
  const ctxB = context(tenantB, ownerB);
  const policy: IcPolicySnapshot = {
    schemaVersion: "pe-ic-policy.v1",
    quorum: { kind: "MIN_COUNT", minimum: 11 },
    threshold: { kind: "SIMPLE_MAJORITY" },
    abstentionsCountForQuorum: true,
    deferralsCountForQuorum: false,
    abstentionsCountAsNonApprove: true,
    deferralsCountAsNonApprove: true,
    memoChange: "REQUIRE_REVOTE",
    underwritingRunChange: "REQUIRE_NEW_RECOMMENDATION",
    requiredQuestionWaiverAllowed: true,
    conditionWaiverAllowed: true,
    allowedPrimaryRunValidities: ["VALID"],
  };

  let admin: pg.Client;
  let dealId = "";
  let investmentCaseId = "";
  let wrongDealId = "";
  let wrongInvestmentCaseId = "";
  let foreignDealId = "";
  let foreignInvestmentCaseId = "";
  let runId = "";
  let wrongRunId = "";
  let configId = "";
  let benchmarkConfigId = "";
  let icCaseId = "";
  let memoId = "";
  let recommendationId = "";
  let proposalId = "";
  let finalDecisionId = "";
  let rejectVoteId = "";

  interface RaceFixture {
    dealId: string;
    investmentCaseId: string;
    runId: string;
    icCaseId: string;
    memoId: string;
    recommendationId: string;
    questionId?: string;
    questionVersion?: number;
    proposalId?: string;
  }

  async function currentWorkspace() {
    return getIcWorkspace(ctxA, { icCaseId });
  }

  async function currentVersion(): Promise<number> {
    return Number((await currentWorkspace()).case.version);
  }

  async function seedRun(tenantId: string, caseId: string, suffix: string): Promise<string> {
    const modelId = randomUUID();
    const modelVersionId = randomUUID();
    const createdRunId = randomUUID();
    const modelHash = `sha256:${suffix.repeat(64).slice(0, 64)}`;
    const inputHash = `sha256:${suffix.toUpperCase().repeat(64).slice(0, 64).toLowerCase()}`;
    const resultHash = `sha256:${suffix === "a" ? "c" : "d".repeat(64)}`;
    const normalizedResultHash = resultHash.length === 71 ? resultHash : `sha256:${suffix === "a" ? "c".repeat(64) : "d".repeat(64)}`;
    const worldAt = new Date(Date.now() - 60_000);
    const modelDefinition = {
      schemaVersion: "underwriting-model-ir.v1",
      financialConventionVersion: "test-convention.v1",
      minimumEngineVersion: "test-engine.v1",
      modelVersion: "v1",
      nodes: [{ id: "revenue", kind: "input" }],
    };
    const inputSnapshot = { semanticHash: inputHash, investmentCaseId: caseId, worldAt: worldAt.toISOString(), values: {} };
    const result = {
      resultSemanticHash: normalizedResultHash,
      modelSemanticHash: modelHash,
      inputSemanticHash: inputHash,
      engineVersion: "test-engine.v1",
      status: "SUCCEEDED",
      validity: "VALID",
      outputs: { revenue:{nodeId:"revenue",value:"127500",valueType:"decimal",unit:"money",currency:"USD",
        shape:"scalar",truthClass:"assumption",directDependencies:[],calculation:"fixture"} },
      checks: [],
    };
    await admin.query(
      `INSERT INTO finnor_os.underwriting_models(id,tenant_id,investment_case_id,model_key,name,created_by)
       VALUES($1,$2,$3,$4,$5,$6)`,
      [modelId, tenantId, caseId, `p5-${suffix}-${modelId}`, `P5 model ${suffix}`, ownerA],
    );
    await admin.query(
      `INSERT INTO finnor_os.underwriting_model_versions(
         id,tenant_id,investment_case_id,model_id,version_key,schema_version,financial_convention_version,
         minimum_engine_version,semantic_hash,model_definition,created_by
       ) VALUES($1,$2,$3,$4,'v1','underwriting-model-ir.v1','test-convention.v1','test-engine.v1',$5,$6::jsonb,$7)`,
      [modelVersionId, tenantId, caseId, modelId, modelHash, JSON.stringify(modelDefinition), ownerA],
    );
    await admin.query(
      `INSERT INTO finnor_os.underwriting_runs(
         id,tenant_id,investment_case_id,model_version_id,world_at,computed_at,engine_version,model_semantic_hash,
         input_hash,input_snapshot,result_hash,result,status,validity,idempotency_key,created_by
       ) VALUES($1,$2,$3,$4,$5,clock_timestamp(),'test-engine.v1',$6,$7,$8::jsonb,$9,$10::jsonb,'SUCCEEDED','VALID',$11,$12)`,
      [createdRunId, tenantId, caseId, modelVersionId, worldAt, modelHash, inputHash, JSON.stringify(inputSnapshot),
        normalizedResultHash, JSON.stringify(result), `p5-run-${createdRunId}`, ownerA],
    );
    return createdRunId;
  }

  async function buildRaceFixture(input: {
    stage: "READY_FOR_VOTE" | "VOTING" | "CONDITIONS_PENDING";
    outcome?: "INVEST" | "DECLINE";
    answeredOptionalQuestion?: boolean;
    memoDocument?: string;
    memoVersion?: string;
    committeeConfigVersionId?: string;
    existingRoot?: { dealId: string; investmentCaseId: string; runId: string; reconsidersDecisionId?: string };
  }): Promise<RaceFixture> {
    let fixtureDealId: string;
    let fixtureInvestmentCaseId: string;
    let fixtureRunId: string;
    if (input.existingRoot) {
      fixtureDealId = input.existingRoot.dealId;
      fixtureInvestmentCaseId = input.existingRoot.investmentCaseId;
      fixtureRunId = input.existingRoot.runId;
    } else {
      fixtureDealId = idOf((await createDeal(ctxA, {
        targetOrganizationId: targetA, name: `P5 race Deal ${randomUUID()}`, dealLeadEmployeeId: ownerA,
        signedLoiAt: new Date(Date.now() - 86_400_000), targetClosingAt: new Date(Date.now() + 30 * 86_400_000),
      })).row as Record<string, unknown>);
      fixtureInvestmentCaseId = idOf((await createInvestmentCase(ctxA, {
        dealId: fixtureDealId, title: `P5 race InvestmentCase ${randomUUID()}`,
      })).row as Record<string, unknown>);
      await activateInvestmentCase(ctxA, { investmentCaseId: fixtureInvestmentCaseId, expectedVersion: 1 });
      await attachCanonicalDocument(ctxA, {
        dealId: fixtureDealId,
        entity: { entityType: "pe_investment_case", entityId: fixtureInvestmentCaseId },
        documentId: input.memoDocument ?? memoDocumentId,
        linkRole: "governing",
      });
      fixtureRunId = await seedRun(tenantA, fixtureInvestmentCaseId, "e");
    }

    const opened = await createIcCase(ctxA, {
      id: randomUUID(), dealId: fixtureDealId, investmentCaseId: fixtureInvestmentCaseId,
      committeeConfigVersionId: input.committeeConfigVersionId ?? configId, primaryUnderwritingRunId: fixtureRunId,
      reconsidersDecisionId: input.existingRoot?.reconsidersDecisionId,
      idempotencyKey: `p5-race-case-${randomUUID()}`,
    });
    const fixtureCaseId = idOf(opened.row as Record<string, unknown>);
    const preparing = await beginIcPreparation(ctxA, { icCaseId: fixtureCaseId, expectedVersion: 1 });
    const selected = await selectIcMemoVersion(ctxA, {
      id: randomUUID(), icCaseId: fixtureCaseId, expectedCaseVersion: Number(preparing.row.version),
      artifactRole: "MEMO", documentId: input.memoDocument ?? memoDocumentId, documentVersionId: input.memoVersion ?? memoVersionId,
      underwritingRunId: fixtureRunId, evidenceCutoffAt: new Date(Date.now() - 1_000).toISOString(),
      sourceCompleteness: "COMPLETE", idempotencyKey: `p5-race-memo-${randomUUID()}`,
    });
    const fixtureMemoId = idOf(selected.memo);
    let questionId: string | undefined;
    let questionVersion: number | undefined;
    if (input.answeredOptionalQuestion) {
      const question = await createIcQuestion(ctxA, {
        id: randomUUID(), icCaseId: fixtureCaseId, expectedCaseVersion: Number(selected.case.version),
        question: "Optional race-safe clarification", requiredBeforeVote: false, requiredBeforeDecision: false,
        idempotencyKey: `p5-race-question-${randomUUID()}`,
      });
      questionId = idOf(question.question);
      const sourced = await attachIcQuestionSource(ctxA, {
        icCaseId: fixtureCaseId, questionId, expectedQuestionVersion: 1,
        link: {
          source: { kind: "UNDERWRITING_RUN", underwritingRunId: fixtureRunId }, relationship: "ANSWERS",
          idempotencyKey: `p5-race-question-source-${randomUUID()}`,
        },
      });
      const answered = await answerIcQuestion(ctxA, {
        icCaseId: fixtureCaseId, questionId, expectedQuestionVersion: Number(sourced.question.version),
        answer: "Answered against the exact pinned P4 Run.",
      });
      questionVersion = Number(answered.row.version);
    }
    const current = await getIcWorkspace(ctxA, { icCaseId: fixtureCaseId });
    const review = await markIcReadyForReview(ctxA, { icCaseId: fixtureCaseId, expectedVersion: Number(current.case.version) });
    const recommendation = await createIcRecommendation(ctxA, {
      id: randomUUID(), icCaseId: fixtureCaseId, expectedCaseVersion: Number(review.row.version),
      outcome: input.outcome ?? "INVEST", rationale: "Independent race fixture Recommendation.",
      memoId: fixtureMemoId, underwritingRunId: fixtureRunId,
      idempotencyKey: `p5-race-rec-${randomUUID()}`,
    });
    const fixtureRecommendationId = idOf(recommendation.recommendation);
    const ready = await markIcReadyForVote(ctxA, {
      icCaseId: fixtureCaseId, expectedVersion: Number(recommendation.case.version),
    });
    const fixture: RaceFixture = {
      dealId: fixtureDealId, investmentCaseId: fixtureInvestmentCaseId, runId: fixtureRunId,
      icCaseId: fixtureCaseId, memoId: fixtureMemoId, recommendationId: fixtureRecommendationId,
      ...(questionId ? { questionId, questionVersion } : {}),
    };
    if (input.stage === "READY_FOR_VOTE") return fixture;
    const voting = await openIcVoting(ctxA, {
      icCaseId: fixtureCaseId, expectedCaseVersion: Number(ready.row.version),
      recommendationId: fixtureRecommendationId, memoId: fixtureMemoId, underwritingRunId: fixtureRunId,
      idempotencyKey: `p5-race-open-${randomUUID()}`,
    });
    if (input.stage === "VOTING") return fixture;
    const basisVersion = Number(voting.case.votingBasisVersion);
    await Promise.all(members.slice(0, 11).map((employeeId) => recordIcVote(context(tenantA, employeeId), {
      id: randomUUID(), icCaseId: fixtureCaseId, recommendationId: fixtureRecommendationId,
      memoId: fixtureMemoId, underwritingRunId: fixtureRunId, expectedVotingBasisVersion: basisVersion,
      choice: "APPROVE", idempotencyKey: `p5-race-vote-${fixtureCaseId}-${employeeId}`,
    })));
    const beforeClose = await getIcWorkspace(ctxA, { icCaseId: fixtureCaseId });
    const closed = await closeIcVoting(ctxA, {
      icCaseId: fixtureCaseId, expectedCaseVersion: Number(beforeClose.case.version),
      expectedVoteSetVersion: Number(beforeClose.case.voteSetVersion), idempotencyKey: `p5-race-close-${randomUUID()}`,
    });
    fixture.proposalId = idOf(closed.proposal);
    return fixture;
  }

  async function votingBasis(fixture: RaceFixture) {
    const workspace = await getIcWorkspace(ctxA, { icCaseId: fixture.icCaseId });
    return {
      workspace,
      votingBasisVersion: Number(workspace.case.votingBasisVersion),
      caseVersion: Number(workspace.case.version),
      voteSetVersion: Number(workspace.case.voteSetVersion),
    };
  }

  async function signedIssuer() {
    for (const key of ["AUTH_DEV_BYPASS", "SUPABASE_URL", "SUPABASE_SERVICE_ROLE_KEY", "RATE_LIMIT_PER_MINUTE", "RATE_LIMIT_IP_PER_MINUTE"])
      vi.stubEnv(key, process.env[key]);
    vi.stubEnv("FINNOR_AUTH_PROVIDER", "supabase");
    vi.stubEnv("FINNOR_ENVIRONMENT", "staging");
    vi.stubEnv("FINNOR_W3_PROFILE", "ordinary_disposable");
    vi.stubEnv("FINNOR_W4_PROFILE", "ordinary_disposable");
    const issuer = await ownedHttp(resolve(import.meta.dirname, "../../.."), admin);
    return { ...issuer, close: async () => { vi.unstubAllEnvs(); await issuer.close(); } };
  }

  it("keeps signed recipients on exact recipient ports and denies neighboring operations and views", async () => {
    const id = randomUUID(), recipient = randomUUID();
    const peerWork = randomUUID(), peerInstruction = "Private peer task " + randomUUID();
    const privateWorkValue = "Private author context " + randomUUID();
    await admin.query("INSERT INTO finnor_os.users(id,tenant_id,email,role,status) VALUES($1,$2,$3,'participant','active')",
      [recipient, tenantA, recipient + "@test.invalid"]);
    await admin.query(`INSERT INTO finnor_os.works(id,tenant_id,status,initial_channel,initial_instruction,assigned_to,created_by,
      authority_context,active_context,session_id,idempotency_key,failure,recovery)
      VALUES($1,$2,'received','text','Private assigned task',$3,$4,
        jsonb_build_object('private',$5::text),jsonb_build_object('private',$5::text),$5,$5,
        jsonb_build_object('private',$5::text),jsonb_build_object('private',$5::text))`,
    [id, tenantA, recipient, ownerA, privateWorkValue]);
    await admin.query(`INSERT INTO finnor_os.works(id,tenant_id,status,initial_channel,initial_instruction,assigned_to,created_by)
      VALUES($1,$2,'received','text',$3,$4,$4)`, [peerWork, tenantA, peerInstruction, ownerA]);
    const issuer = await signedIssuer();
    try {
      const token = await issuer.issue(recipient), owner = await issuer.issue(ownerA);
      const check = async (method: string, route: string, expected: number | "denied", query = "", asOwner = false, input = {}) => {
        const response = await fetch(issuer.origin + "/api/" + route.replace(/\[\w+\]/g, id) + query, {
          method, headers: { authorization: "Bearer " + (asOwner ? owner : token), "content-type": "application/json" },
          body: method === "POST" || method === "PUT" ? JSON.stringify(input) : undefined,
        });
        const data = await response.json();
        const label = method + " " + route + query;
        expect.soft(response.status, label).toBe(expected === "denied" ? 404 : expected);
        if (expected === "denied") {
          const absent = route === "works/[id]" ? { error: "Work not found" }
            : route.startsWith("real-world-services/") ? { code: "PE_ENTITY_NOT_FOUND", error: "Permitted service context is unavailable" }
            : route.startsWith("demand-to-business/") ? { code: "PE_ENTITY_NOT_FOUND", error: "Permitted business context is unavailable" }
            : { error: "Not found" };
          expect.soft(data, label).toEqual(absent);
          expect.soft(response.headers.get("cache-control"), label).toContain("no-store");
        }
        if (expected === 400) expect.soft(JSON.stringify(data), label).toMatch(/INVALID|Invalid|invalid/);
        if (route === "works/[id]" && expected === 200) expect(asOwner ? data.work.work.id : data.work.id).toBe(id);
        return data;
      };
      await check("GET", "me/desk", 200);
      await check("GET", "works/[id]", 200, "?view=desk");
      await check("GET", "works/[id]", 200, "", true);
      for (const [method, path] of [
        ["POST", "coalition-programmes/read"], ["POST", "interventions/model"],
        ["POST", "obligations/read"], ["POST", "outcome-packs/control"],
        ["GET", "outcome-packs/grants"], ["POST", "outcome-packs/grants"],
        ["DELETE", "outcome-packs/grants/[id]"], ["PUT", `policies/${tenantA}/create_task`],
        ["POST", `policies/${tenantA}/create_task/simulate`], ["PUT", "workspace-config"],
      ] as const) await check(method, path, 403);
      await check("GET", `policies/${tenantA}/create_task`, "denied");
      await check("PUT", "operating-profile", 403, "", false, { company: {
        industry: null, niche: null, description: null, primaryGeographies: [], foundedYear: null,
        idealCustomerProfile: {}, businessFacts: {}, comparisonDefaults: {},
      } });
      await check("PUT", "operating-profile", "denied", "", false, { employee: { title: null, profileFacts: {} } });
      for (const query of ["", "?view=", "?export=valuation-brief", "?view=financial-evidence", "?view=commercial-review", "?view=supplier-economic-history",
        "?view=desk&view=desk", "?view=desk&view=other", "?view=desk&extra=1"]) await check("GET", "works/[id]", "denied", query);
      const list = await check("GET", "works", 200);
      expect(list.works).toContainEqual({ id, initialInstruction: "Private assigned task", status: "received",
        executionModel: null, updatedAt: expect.any(String) });
      expect(list.works.map((work: { id: string }) => work.id)).not.toContain(peerWork);
      expect(JSON.stringify(list)).not.toContain(peerInstruction);
      expect(JSON.stringify(list)).not.toContain(privateWorkValue);
      for (const route of ["works/[id]/execution", "works/[id]/objective", "works/[id]/replay",
        "workforce/profiles", "documents/[id]", "documents/[id]/artifact"]) await check("GET", route, "denied");
      for (const route of ["works/[id]/retry", "works/[id]/handoff", "works/[id]/objective",
        "workforce/participants", "workforce/execution-programs", "workforce/execution-programs/intake",
        "workforce/execution-programs/[id]/reconcile", "workforce/assignments/[id]/reassign",
        "workforce/proposals/[id]", "workforce/profiles"]) await check("POST", route, "denied");
      await check("GET", "workforce/participants", 200);
      await check("GET", "workforce/execution-programs", 200, "?workId=" + id);
      await check("GET", "workforce/execution-programs/[id]", 404);
      // Invalid commands must reach the existing domain validator, never execute or become workspace denials.
      await check("POST", "workforce/participants/[id]", 400);
      await check("POST", "workforce/execution-programs/[id]/actions", 400);
      for (const base of ["real-world-services/", "demand-to-business/"]) {
        await check("POST", base + "inbox", 200);
        for (const operation of ["consent", "report"]) await check("POST", base + operation, 400);
        for (const operation of ["intake", "prepare-native", "submit", "read", "advance", "invite", "unknown"])
          await check("POST", base + operation, "denied");
        await check("POST", base + "intake", 400, "", true);
      }
      await check("POST", "real-world-services/source", "denied");
      await check("POST", "demand-to-business/source", 400);
      await check("POST", "demand-to-business/protocol-progress", 400);
      for (const op of ["inbox", "protocol-progress", "consent", "source", "report"])
        await check("POST", "demand-to-business/" + op, "denied", "?audience=OWNER");
      const org = "organization/transformation-programs/";
      for (const op of ["adoption", "process-use", "packet-read"]) await check("POST", org + op, 400);
      for (const op of ["source", "intake", "submit", "action", "compose-obligation", "compose-resource-constraint",
        "continuation", "evaluation", "trial", "trial-observation", "unknown"]) await check("POST", org + op, "denied");
      for (const op of ["input", "continuation", "evaluation", "unknown"]) await check("GET", org + op, "denied");
      const work = "?workId=" + id, request = "?requestId=" + id;
      for (const op of ["offers", "packets"]) {
        await check("GET", org + op, 200, work);
        for (const query of ["", "?workId=invalid", request, work + "&extra=1", work + "&workId=" + id])
          await check("GET", org + op, "denied", query);
      }
      await check("GET", org + "read", 404, request + "&workId=" + id);
      await check("GET", org + "trial", 404, request + "&audience=SELF");
      for (const query of ["", work, request, work + "&requestId=invalid", request + "&workId=invalid",
        request + "&workId=" + id + "&audience=SELF", request + "&requestId=" + id])
        await check("GET", org + "read", "denied", query);
      for (const query of ["", request, "?audience=SELF", "?requestId=invalid&audience=SELF", request + "&audience=OWNER",
        request + "&audience=self", request + "&audience=SELF&audience=SELF",
        request + "&audience=SELF&extra=1"]) await check("GET", org + "trial", "denied", query);
      await check("GET", org + "trial", 404, request + "&audience=EVALUATOR");
      await check("GET", org + "read", 404, request + "&workId=" + id + "&audience=EVALUATOR");
      for (const op of ["source", "trial-observation"]) {
        await check("POST", org + op, 400, "?audience=EVALUATOR");
        for (const query of ["?audience=SELF", "?audience=OWNER", "?audience=EVALUATOR&extra=1"])
          await check("POST", org + op, "denied", query);
      }
      const ic = "private-equity/ic/";
      for (const route of ["cases", "cases/[id]", "cases/[id]/decision-proof"]) await check("GET", ic + route, "denied");
      for (const route of ["cases", "committee-configurations"]) await check("POST", ic + route, "denied");
      for (const op of ["begin-preparation", "conditions", "decision-proposals", "dissents", "finalize", "memos", "open-questions",
        "ready-for-review", "ready-for-vote", "recusals", "reviewed-deck-link", "recommendations", "underwriting-run",
        "voting/open", "voting/close", "withdraw", ...["activate","fail","satisfy","supersede","waive"].map(s => "conditions/[conditionId]/" + s),
        ...["answer","resolve","sources","supersede","waive"].map(s => "questions/[questionId]/" + s)])
        await check("POST", ic + "cases/[id]/" + op, "denied");
    } finally { await issuer.close(); }
  }, 60000);

  it("binds signed participant corrections, votes and owner recusals to the current memo and grant", async () => {
    const junior = randomUUID(), partner = randomUUID(), executive = randomUUID();
    for (const id of [junior, partner, executive]) {
      await admin.query("INSERT INTO finnor_os.users(id,tenant_id,email,role,status) VALUES($1,$2,$3,'participant','active')",
        [id, tenantA, id + "@test.invalid"]);
    }
    const issuer = await signedIssuer();
    try {
      const [chair, analyst, voter, ceo] = await Promise.all([issuer.issue(ownerA), issuer.issue(junior),
        issuer.issue(partner), issuer.issue(executive)]);
      const api = async (token: string, path: string, body?: unknown) => {
        const response = await fetch(issuer.origin + "/api/" + path, {
          method: body === undefined ? "GET" : "POST",
          headers: { authorization: "Bearer " + token, "content-type": "application/json" }, body: JSON.stringify(body),
        });
        return { status: response.status, data: await response.json(), cache: response.headers.get("cache-control") };
      };
      for (const [i, token] of [chair, analyst, voter, ceo].entries()) {
        expect(await api(token!, "me")).toMatchObject({ status: 200, data: {
          employeeId: [ownerA, junior, partner, executive][i], role: i ? "participant" : "owner",
        } });
      }
      const config = await createIcCommitteeConfiguration(ctxA, {
        id: randomUUID(), committeeOrgUnitId: orgUnitA, policyRevisionId,
        members: [...members.slice(0, 19), partner].map((employeeId, i) => ({
          employeeId, memberRole: i ? "MEMBER" : "CHAIR", chair: !i, votingEligible: true,
          effectiveFrom: new Date(Date.now() - 60000).toISOString(),
        })), idempotencyKey: randomUUID(),
      });
      const { createBlankArtifactBytes } = await import("@finnor/artifacts");
      const { OfficePackage, sha256 } = await import("@finnor/ooxml");
      async function publish(ordinal: number) {
        const id = randomUUID();
        const pkg = new OfficePackage(createBlankArtifactBytes("docx"));
        const main = pkg.mainPart;
        const bytes = pkg.patch(new Map([[main,Buffer.from(pkg.text(main).replace("<w:t></w:t>",
          "<w:t>Review the revised funding terms in memo " + ordinal + "</w:t>"))]]),[main]);
        await admin.query(`INSERT INTO finnor_os.document_versions(id,tenant_id,document_id,version_ordinal,origin,format,media_type,byte_sha256,size_bytes,created_by)
          VALUES($1,$2,$3,$4,'finnor_generated','docx','application/vnd.openxmlformats-officedocument.wordprocessingml.document',$5,$7,$6)`,
          [id, tenantA, memoDocumentId, ordinal, sha256(bytes), ownerA, bytes.length]);
        await admin.query(`INSERT INTO finnor_os.document_version_contents
          (tenant_id,version_id,storage_backend,bytes,media_type,size_bytes,sha256)
          SELECT tenant_id,id,'postgres',$2,media_type,size_bytes,byte_sha256 FROM finnor_os.document_versions WHERE id=$1`,[id,bytes]);
        await admin.query(`INSERT INTO finnor_os.document_version_heads(tenant_id,document_id,kind,head_key,version_id)
          VALUES($1,$2,'current','default',$3) ON CONFLICT (tenant_id,document_id,kind,head_key) DO UPDATE SET version_id=EXCLUDED.version_id`,
          [tenantA, memoDocumentId, id]);
        return id;
      }
      const original = await publish(17);
      const fixture = await buildRaceFixture({ stage: "VOTING", committeeConfigVersionId: idOf(config.config), memoVersion: original });
      const { icCaseId, runId } = fixture;
      const path = "private-equity/ic/cases/" + icCaseId;
      const inbox = "private-equity/ic/assignments";
      const grant = async (employee: string, capabilities: string[], effect = "allow", broad = false) => {
        const role = randomUUID();
        await admin.query("INSERT INTO finnor_os.employee_roles(id,tenant_id,key,name) VALUES($1,$2,$3,'Case duty')", [role,tenantA,role]);
        await admin.query("INSERT INTO finnor_os.employee_role_assignments(tenant_id,employee_id,role_id,resource_scope) VALUES($1,$2,$3,$4)",
          [tenantA, employee, role, broad ? { kind: "tenant" } : { kind: "resources", resourceType: "pe_ic_case", resourceIds: [icCaseId] }]);
        for (const capability of capabilities) {
          await admin.query(`INSERT INTO finnor_os.role_authority_grants(tenant_id,role_id,capability,resource_type,effect,max_risk,approval_required)
            VALUES($1,$2,$3,'pe_ic_case',$4,'high',false)`, [tenantA,role,capability,effect]);
        }
        return role;
      };
      const voting = ["ic:review_packet", "ic:record_vote"];
      await grant(executive, [...voting, "ic:submit_correction"], "allow", true);
      await grant(junior, ["ic:submit_correction"]);
      await grant(partner, ["ic:record_vote"]);
      const empty = { status: 200, data: { tasks: [] } };
      expect(await api(voter, inbox)).toMatchObject(empty);
      expect(await api(ceo, inbox)).toMatchObject(empty);
      const reviewRole = await grant(partner, ["ic:review_packet"]);
      const denial = { status: 404, data: { error: "Committee assignment unavailable" }, cache: "no-store" };
      const ballot = async () => {
        const read = await api(voter, inbox);
        expect(read).toMatchObject({ status: 200, data: { employeeId: partner, tasks: [{ kind: "BALLOT", id: icCaseId }] } });
        const { id, kind, recordedChoice, outcome, ...basis } = read.data.tasks[0];
        expect(Object.keys(basis).sort()).toEqual(["expectedPacketRevision","expectedVotingBasisVersion","memoId","recommendationId","underwritingRunId"]);
        return { ...basis, choice: "APPROVE", idempotencyKey: randomUUID() };
      };
      const old = await ballot();
      const packet = inbox + "?caseId=" + icCaseId + "&revision=" + encodeURIComponent(old.expectedPacketRevision);
      expect(await api(voter, packet)).toEqual(denial);
      expect(await api(voter, path + "/votes", old)).toEqual(denial);
      for (const [resourceType,resourceId] of [["document",memoDocumentId], ["underwriting_run",runId]]) {
        const docs = randomUUID();
        await admin.query("INSERT INTO finnor_os.employee_roles(id,tenant_id,key,name) VALUES($1,$2,$3,'Assigned evidence')", [docs,tenantA,docs]);
        await admin.query("INSERT INTO finnor_os.employee_role_assignments(tenant_id,employee_id,role_id,resource_scope) VALUES($1,$2,$3,$4)",
          [tenantA, partner, docs, {kind:"resources",resourceType,resourceIds:[resourceId]}]);
        await admin.query("INSERT INTO finnor_os.role_authority_grants(tenant_id,role_id,capability,resource_type,effect,max_risk,approval_required) VALUES($1,$2,'ic:review_packet',$3,'allow','high',false)",
          [tenantA,docs,resourceType]);
        if (resourceType === "document") expect(await api(voter, packet)).toEqual(denial);
      }
      expect(await api(ceo, packet)).toEqual(denial);
      expect(await api(analyst, packet)).toEqual(denial);
      expect(await api(voter, packet)).toMatchObject({status:200, cache:"no-store", data:{
        employeeId:partner, caseId:icCaseId, revision:old.expectedPacketRevision,
        documents:[{kind:"MEMO",versionId:original,lines:["Review the revised funding terms in memo 17"]},
          {kind:"UNDERWRITING_RUN",versionId:runId,lines:["revenue = 127500 · USD · money · assumption"]}]}});
      expect(await api(voter, packet + "&caseId=" + icCaseId)).toEqual(denial);
      expect(await api(analyst, path + "/votes", old)).toEqual(denial);
      expect(await api(ceo, path + "/votes", old)).toEqual(denial);
      expect(await api(ceo, "private-equity/ic/cases/" + randomUUID() + "/votes", old)).toEqual(denial);
      expect(await api(voter, path + "/votes", old)).toMatchObject({ status: 201, data: { employeeId: partner, choice: "APPROVE" } });
      const revised = await publish(18);
      expect(await api(voter, packet)).toEqual(denial);
      expect(await api(voter, inbox)).toMatchObject(empty);
      expect(await api(voter, path + "/votes", old)).toEqual(denial);
      const changed = await votingBasis(fixture);
      expect(changed.workspace.readiness.aggregation?.counts.approve).toBe(0);
      const renew = await markIcReadyForReview(ctxA, { icCaseId, expectedVersion: changed.caseVersion });
      const selected = await selectIcMemoVersion(ctxA, {
        icCaseId, expectedCaseVersion: Number(renew.row.version), artifactRole: "MEMO", documentId: memoDocumentId,
        documentVersionId: revised, evidenceCutoffAt: new Date(Date.now() - 1000).toISOString(),
        sourceCompleteness: "COMPLETE", idempotencyKey: randomUUID(),
      });
      const expectedCaseVersion = Number(selected.case.version);
      expect((await api(analyst, inbox)).data).toEqual({ employeeId: junior, tasks: [{ id: icCaseId, kind: "CORRECTION", expectedCaseVersion }] });
      const correction = { question: "Version 18: correct the duplicated cost before voting", expectedCaseVersion,
        requiredBeforeDecision: true, requiredBeforeVote: true, idempotencyKey: randomUUID() };
      expect(await api(ceo, path + "/questions", correction)).toEqual(denial);
      expect(await api(analyst, path + "/questions", { ...correction, workId })).toEqual(denial);
      const sent = await api(analyst, path + "/questions", correction);
      expect(sent).toMatchObject({ status: 201, data: { employeeId: junior, icCaseId } });
      expect(await api(analyst, path + "/questions", correction)).toEqual(sent);
      const questionId = sent.data.correctionId;
      const linked = await attachIcQuestionSource(ctxA, { icCaseId, questionId, expectedQuestionVersion: 1,
        link: { source: { kind: "UNDERWRITING_RUN", underwritingRunId: runId }, relationship: "ANSWERS", idempotencyKey: randomUUID() } });
      const answer = await answerIcQuestion(ctxA, { icCaseId, questionId, expectedQuestionVersion: Number(linked.question.version),
        answer: "The revised cost is included once in the pinned run." });
      await resolveIcQuestion(ctxA, { icCaseId, questionId, expectedQuestionVersion: Number(answer.row.version) });
      const recommendation = await createIcRecommendation(ctxA, {
        icCaseId, expectedCaseVersion: (await votingBasis(fixture)).caseVersion, outcome: "INVEST",
        rationale: "Restricted partner analysis", idempotencyKey: randomUUID(),
      });
      const ready = await markIcReadyForVote(ctxA, { icCaseId, expectedVersion: Number(recommendation.case.version) });
      await openIcVoting(ctxA, { icCaseId, expectedCaseVersion: Number(ready.row.version), memoId: idOf(selected.memo),
        recommendationId: idOf(recommendation.recommendation), underwritingRunId: runId, idempotencyKey: randomUUID() });
      expect(await api(voter, path + "/votes", old)).toEqual(denial);
      const fresh = await ballot();
      expect(fresh.expectedPacketRevision).not.toBe(old.expectedPacketRevision);
      const deny = await grant(partner, ["ic:record_vote"], "deny", true);
      expect(await api(voter, inbox)).toMatchObject(empty);
      expect(await api(voter, path + "/votes", fresh)).toEqual(denial);
      await admin.query("DELETE FROM finnor_os.role_authority_grants WHERE role_id=$1", [deny]);
      const writer = new pg.Client({ connectionString: SUPER_URL });
      await writer.connect();
      try {
        await writer.query("BEGIN");
        await writer.query("SELECT 1 FROM finnor_os.pe_ic_cases WHERE id=$1 FOR UPDATE", [icCaseId]);
        const waiting = api(voter, path + "/votes", fresh);
        let blocked = false;
        for (let i = 0; i < 200 && !blocked; i++) {
          blocked = (await writer.query("SELECT EXISTS(SELECT FROM pg_stat_activity WHERE pg_backend_pid()=ANY(pg_blocking_pids(pid))) blocked")).rows[0].blocked;
          if (!blocked) await new Promise(resolve => setTimeout(resolve, 10));
        }
        await writer.query("UPDATE finnor_os.employee_role_assignments SET active=false WHERE role_id=$1", [reviewRole]);
        await writer.query("COMMIT");
        expect(await waiting).toEqual(denial);
        expect(blocked).toBe(true);
      } finally { await writer.query("ROLLBACK"); await writer.end(); }
      expect((await votingBasis(fixture)).workspace.votes).toHaveLength(1);
      await grant(partner, ["ic:review_packet"]);
      expect(await api(voter, path + "/votes", { ...fresh, choice: "REJECT" })).toMatchObject({ status: 201, data: { choice: "REJECT" } });
      const view = await api(chair, path);
      expect(view.data.votes).toEqual(expect.arrayContaining([
        expect.objectContaining({ employeeId: partner, packetRevisionId: old.expectedPacketRevision, choice: "APPROVE" }),
        expect.objectContaining({ employeeId: partner, packetRevisionId: fresh.expectedPacketRevision, choice: "REJECT" }),
      ]));
      const change = { employeeId: partner, recused: true, expectedCaseVersion: view.data.case.version, expectedRecusalRevision: null };
      expect(await api(voter, path + "/recusals", change)).toMatchObject({ status: 404 });
      const receipt = await api(chair, path + "/recusals", change);
      expect(receipt).toMatchObject({ status: 200, data: { employeeId: partner, recused: true } });
      expect(await api(voter, inbox)).toMatchObject(empty);
      expect(await api(voter, path + "/votes", fresh)).toEqual(denial);
      expect(await api(chair, path + "/recusals", { ...change, recused: false })).toEqual(denial);
      const after = await api(chair, path);
      expect(after.data.committee.members).toContainEqual(expect.objectContaining({ employeeId: partner, recused: true,
        recusalRevision: receipt.data.revision }));
      expect(after.data.votes).toHaveLength(2);
      expect(await api(chair, path + "/recusals", { ...change, recused: false, expectedCaseVersion: after.data.case.version,
        expectedRecusalRevision: receipt.data.revision })).toMatchObject({ status: 200 });
      expect(await api(voter, inbox)).toMatchObject(empty);
      const end = { operation: "end-delivery", input: {} };
      const sessionId = issuer.sessions.get(ownerA);
      for (const body of [...[...LIVE_CONTROL_OPERATIONS, "begin", "unknown"].map(operation => ({ operation, input: {} })),
        { ...end, target: sessionId }, { ...end, input: { sessionId } }]) {
        expect(await api(ceo, "live-controls", body)).toMatchObject({ status: 404, data: { error: "Not found" } });
      }
      expect(await api(ceo, "live-controls?sessionId=" + sessionId, end)).toMatchObject({ status: 404 });
      expect(await api(ceo, "live-controls", end)).toMatchObject({ status: 200, data: { deliveryEnded: true } });
      expect((await admin.query(`SELECT session_id FROM finnor_os.auth_delivery_sessions
        WHERE tenant_id=$1 AND session_id IN ($2,$3) AND revoked_at IS NOT NULL`,
        [tenantA, sessionId, issuer.sessions.get(executive)])).rows).toEqual([{ session_id: issuer.sessions.get(executive) }]);
      expect(await api(ceo, inbox)).toMatchObject({ status: 404 });
      expect(await api(chair, "live-controls", end)).toMatchObject({ status: 200, data: { deliveryEnded: true } });
    } finally {
      await admin.query("UPDATE finnor_os.document_version_heads SET version_id=$3 WHERE tenant_id=$1 AND document_id=$2 AND kind='current' AND head_key='default'",
        [tenantA, memoDocumentId, memoVersionId]);
      await issuer.close();
    }
  }, 60_000);

  it("binds a composed deck to its approved workbook edits and blocks a later change of source", async () => {
    const { createBlankArtifactBytes, ingestArtifact, patchWorkbook } = await import("@finnor/artifacts");
    const { OfficePackage, sha256 } = await import("@finnor/ooxml");
    const { readBallotDocuments } = await import("../../packages/private-equity/src/ic-ballot-documents");
    const actor = { tenantId: tenantA, userId: ownerA, role: "owner" as const };
    const doc = new OfficePackage(createBlankArtifactBytes("docx"));
    const memo = await ingestArtifact(actor, { title: "Committee.docx", origin: "finnor_generated",
      bytes: doc.patch(new Map([[doc.mainPart, Buffer.from(doc.text(doc.mainPart).replace("<w:t></w:t>", "<w:t>Terms for review</w:t>"))]]), [doc.mainPart]) });
    const fixture = await buildRaceFixture({ stage: "READY_FOR_VOTE", memoDocument: memo.documentId, memoVersion: memo.version.id });
    const { dealId, icCaseId, runId, memoId, recommendationId } = fixture;
    const { caseVersion } = await votingBasis(fixture);
    const presentation = new OfficePackage(createBlankArtifactBytes("pptx"));
    const slide = "ppt/slides/slide1.xml";
    const shape = '<p:sp><p:nvSpPr><p:cNvPr id="5" name="Terms"/><p:cNvSpPr/><p:nvPr/></p:nvSpPr><p:spPr/>' +
      '<p:txBody><a:bodyPr/><a:lstStyle/><a:p><a:r><a:t>Draft terms</a:t></a:r></a:p></p:txBody></p:sp>';
    const bytes = presentation.patch(new Map([[slide, Buffer.from(presentation.text(slide).replace("</p:spTree>", shape + "</p:spTree>"))]]), [slide]);
    const deck = await ingestArtifact(actor, { title: "Committee.pptx", bytes, origin: "finnor_generated" });
    const workbook = await ingestArtifact(actor, { title: "Terms.xlsx", bytes: createBlankArtifactBytes("xlsx"), origin: "manual_upload" });
    const entity = { entityType: "pe_ic_case" as const, entityId: icCaseId };
    const linked = await attachCanonicalDocument(ctxA, { dealId, entity, documentId: deck.documentId, linkRole: "governing" });
    await attachCanonicalDocument(ctxA, { dealId, entity, documentId: workbook.documentId, linkRole: "source" });
    // Supply the completed Work receipt. Composition, selection and packet checks use their actual owners.
    const action = randomUUID();
    await admin.query("INSERT INTO finnor_os.domain_actions(id,tenant_id,work_id,action_type,status) VALUES($1,$2,$3,'create_ic_deck_draft','completed')",
      [action, tenantA, workId]);
    await admin.query(`INSERT INTO finnor_os.business_effects(tenant_id,domain_action_id,semantic_hash,scope_hash,operation_class,effect,
        status,observed_result,verification,observed_at) VALUES($1,$2,$3,$3,'internal_write',$5,'verified',$4,'{"state":"verified"}',now())`,
      [tenantA, action, sha256(Buffer.from(action)), { canonicalState: { id: idOf(linked.row as Record<string, unknown>),
        documentVersionId: deck.version.id, sourceUnderwritingRunId: runId, sourceMemoId: memoId, sourceRecommendationId: recommendationId } },
        { schemaVersion: 1, source: { domainActionId: action, actionType: "create_ic_deck_draft", workId }, targets: [], bindings: [] }]);
    await admin.query("INSERT INTO finnor_os.decision_receipts(tenant_id,domain_action_id,objective,finalized_at) VALUES($1,$2,'Prepare committee documents',now())",
      [tenantA, action]);
    const basis = { caseVersion, workId, workbook: { documentId: workbook.documentId, versionId: workbook.version.id },
      deck: { documentId: deck.documentId, versionId: deck.version.id } };
    const id = randomUUID(), section = deck.ir.nodes.find(n => n.kind === "shape")!, cell = workbook.ir.nodes.find(n => n.kind === "cell")!;
    await prepareIcArtifactPacket(ctxA, icCaseId, { action: "stage", basis, edits: [{ id,
      cells: [{ sheetId: "1", address: "A1", expectedHash: cell.hash, value: 243 }],
      sections: [{ anchor: section.id, expectedHash: section.hash, text: "Reviewed terms 243" }],
    }] });
    const request = { action: "compose" as const, basis, editIds: [id] };
    const result = await prepareIcArtifactPacket(ctxA, icCaseId, request);
    if (!("deck" in result)) throw Error("The two edits did not compose");
    expect(result.workbookChanges).toEqual(["cell:1!A1"]);
    expect(await prepareIcArtifactPacket(ctxA, icCaseId, request)).toMatchObject({ deck: result.deck, workbook: result.workbook, replayed: true });
    const selection = { icCaseId, expectedCaseVersion: caseVersion, documentId: deck.documentId, documentVersionId: result.deck.versionId,
      artifactRole: "DECK" as const, underwritingRunId: runId, evidenceCutoffAt: new Date().toISOString(),
      sourceCompleteness: "COMPLETE" as const, idempotencyKey: randomUUID() };
    await expect(selectIcMemoVersion(ctxA, selection)).rejects.toMatchObject({ code: "IC_PACKET_REVIEW_AUTHORITY_REQUIRED" });
    const review = await admin.query("INSERT INTO finnor_os.artifact_reviews(tenant_id,version_id,actor_id,state) VALUES($1,$2,$3,'approved') RETURNING id",
      [tenantA, result.deck.versionId, ownerA]);
    const selected = await selectIcMemoVersion(ctxA, { ...selection, artifactReviewId: review.rows[0].id });
    const deckId = idOf(selected.memo);
    const ready = (await votingBasis(fixture)).workspace;
    expect(ready.packetRevision!.blockedReasons).not.toContain("ARTIFACT_VERSION_CHANGED:" + deckId);
    expect(ready.packetRevision!.blockedReasons).not.toContain("ARTIFACT_UNAVAILABLE:" + deckId);
    expect(ready.artifacts.workbook).toMatchObject({ documentId: workbook.documentId, documentVersionId: result.workbook.versionId });
    const evidence = await peTransaction(ctxA, (db, client) => readBallotDocuments(db, client, {
      tenant: tenantA, caseId: icCaseId, memo: memoId, deck: deckId, recommendation: recommendationId, run: runId,
    }, async ids => { expect(ids).toContain(workbook.documentId); }));
    expect(evidence).toContainEqual(expect.objectContaining({ kind: "WORKBOOK_CHANGES",
      versionId: result.workbook.versionId, lines: [expect.stringMatching(/!A1 · 243$/)] }));
    await ingestArtifact(actor, { title: "Terms.xlsx", documentId: workbook.documentId, origin: "manual_upload",
      parentVersionId: workbook.version.id, expectedHead: workbook.version.id, bytes: patchWorkbook(
        new OfficePackage(createBlankArtifactBytes("xlsx")), [{ type: "set_value", sheetId: "1", address: "A1", expectedHash: cell.hash, value: 444 }]) });
    expect((await votingBasis(fixture)).workspace.packetRevision!.blockedReasons).toContain("ARTIFACT_VERSION_CHANGED:" + deckId);
  }, 60000);

  it("withdraws packet editing from a recused reviewer only on the affected case", async () => {
    const affected = await buildRaceFixture({ stage: "READY_FOR_VOTE" });
    const separate = await buildRaceFixture({ stage: "READY_FOR_VOTE" });
    const employeeId = members[1]!;
    const reviewer = context(tenantA, employeeId);
    const queue = async (icCaseId: string) => {
      const version = Number((await getIcWorkspace(ctxA, { icCaseId })).case.version);
      return readIcArtifactPacketQueue(reviewer, icCaseId, version, { documentId: randomUUID(), versionId: randomUUID() });
    };
    await expect(queue(affected.icCaseId)).resolves.toEqual([]);
    const change = { icCaseId: affected.icCaseId, employeeId };
    await recordIcCaseRecusal(ctxA, { ...change, recused: true });
    await expect(queue(affected.icCaseId)).rejects.toMatchObject({ code: "IC_PACKET_REVIEW_AUTHORITY_REQUIRED" });
    await expect(queue(separate.icCaseId)).resolves.toEqual([]);
    await recordIcCaseRecusal(ctxA, { ...change, recused: false });
    await expect(queue(affected.icCaseId)).resolves.toEqual([]);
  });

  it("blocks a rendered vote after case recusal and does not revive it after lifting recusal", async () => {
    const fixture = await buildRaceFixture({ stage: "VOTING" });
    const other = await buildRaceFixture({ stage: "VOTING" });
    const voter = members[1]!;
    const request = async (f: RaceFixture) => {
      const basis = await votingBasis(f);
      return { icCaseId: f.icCaseId, recommendationId: f.recommendationId, memoId: f.memoId,
        underwritingRunId: f.runId, expectedVotingBasisVersion: basis.votingBasisVersion,
        expectedPacketRevision: basis.workspace.packetRevision!.id, choice: "APPROVE" as const, idempotencyKey: randomUUID() };
    };
    const original = await request(fixture);
    const unrelated = await request(other);
    const recusal = { icCaseId: fixture.icCaseId, employeeId: voter };
    await expect(recordIcCaseRecusal(ctxB, { ...recusal, recused: true })).rejects.toMatchObject({ code: "IC_CASE_NOT_FOUND" });
    await recordIcCaseRecusal(ctxA, { ...recusal, recused: true });
    await expect(recordIcVoteExact(context(tenantA, voter), original)).rejects.toMatchObject({ code: "IC_PACKET_REVISION_CONFLICT" });
    await expect(recordIcVoteExact(context(tenantA, voter), unrelated)).resolves.toMatchObject({ idempotent: false });
    await recordIcCaseRecusal(ctxA, { ...recusal, recused: false });
    await expect(recordIcVoteExact(context(tenantA, voter), original)).rejects.toMatchObject({ code: "IC_PACKET_REVISION_CONFLICT" });
  }, 120_000);

  it.each(["recusal", "disabled", "grant denied"] as const)("invalidates approval before finalization and downstream reuse: %s", async fault => {
    const open = await buildRaceFixture({ stage: "CONDITIONS_PENDING" });
    const decided = await buildRaceFixture({ stage: "CONDITIONS_PENDING" });
    const before = await votingBasis(decided);
    const proof = await finalizeIcDecisionExact(ctxA, {
      icCaseId: decided.icCaseId, decisionProposalId: decided.proposalId!,
      expectedCaseVersion: before.caseVersion, expectedPacketRevision: before.workspace.packetRevision!.id,
      title: "Decided current IC basis", rationale: "Exact current evidence and votes.", idempotencyKey: randomUUID(),
    });
    const stale = await votingBasis(open);
    const pinned = (fixture: RaceFixture, decisionId: string, packet: string) => peTransaction(ctxA,
      (_db, tx) => requireCurrentFinalizedIcPacketTx(tx, tenantA, fixture.icCaseId, decisionId, packet));
    const check = () => pinned(decided, idOf(proof.decision), before.workspace.packetRevision!.id);
    await expect(check()).resolves.toBeUndefined();
    const voter = members[1]!;
    const denial = randomUUID();
    const denyRole = randomUUID();
    try {
      if (fault === "recusal") {
        for (const icCaseId of [open.icCaseId, decided.icCaseId])
          await recordIcCaseRecusal(ctxA, { icCaseId, employeeId: voter, recused: true });
      } else if (fault === "disabled") {
        await admin.query("UPDATE finnor_os.users SET status='suspended' WHERE id=$1", [voter]);
      } else {
        await admin.query("INSERT INTO finnor_os.employee_roles(id,tenant_id,key,name) VALUES($1,$2,$3,'IC adverse')", [denyRole,tenantA,denyRole]);
        await admin.query("INSERT INTO finnor_os.employee_role_assignments(tenant_id,employee_id,role_id,resource_scope) VALUES($1,$2,$3,'{\"kind\":\"tenant\"}')", [tenantA,voter,denyRole]);
        await admin.query("INSERT INTO finnor_os.role_authority_grants(id,tenant_id,role_id,capability,resource_type,effect,max_risk,approval_required) VALUES($1,$2,$3,'ic:record_vote','pe_ic_case','deny','high',false)", [denial,tenantA,denyRole]);
      }
      const rejection = fault === "grant denied" ? "IC_AUTHORITY_DENIED" : "IC_PACKET_REVISION_CONFLICT";
      await expect(check()).rejects.toMatchObject({ code: rejection });
      await expect(finalizeIcDecisionExact(ctxA, {
        icCaseId: open.icCaseId, decisionProposalId: open.proposalId!, expectedCaseVersion: (await votingBasis(open)).caseVersion,
        expectedPacketRevision: stale.workspace.packetRevision!.id, title: "Cannot finalize old vote",
        rationale: "This must not authorize a decision.", idempotencyKey: randomUUID(),
      })).rejects.toMatchObject({ code: rejection });
      const { rows } = await admin.query("SELECT final_decision_id FROM finnor_os.pe_ic_cases WHERE id=$1", [open.icCaseId]);
      expect(rows[0].final_decision_id).toBeNull();
    } finally {
      if (fault === "disabled") await admin.query("UPDATE finnor_os.users SET status='active' WHERE id=$1", [voter]);
      if (fault === "grant denied") await admin.query("DELETE FROM finnor_os.role_authority_grants WHERE id=$1", [denial]);
    }
  }, 120_000);

  it("rechecks the entered packet after waiting behind a committing case recusal", async () => {
    const fixture = await buildRaceFixture({ stage: "CONDITIONS_PENDING" });
    const before = await votingBasis(fixture);
    const packet = before.workspace.packetRevision!.id;
    const finalized = await finalizeIcDecisionExact(ctxA, {
      icCaseId: fixture.icCaseId, decisionProposalId: fixture.proposalId!,
      expectedCaseVersion: before.caseVersion, expectedPacketRevision: packet,
      title: "Concurrent review", rationale: "Exact packet for downstream use.", idempotencyKey: randomUUID(),
    });
    const decisionId = idOf(finalized.decision);
    const writer = new pg.Client({ connectionString: SUPER_URL });
    await writer.connect();
    try {
      await writer.query("BEGIN");
      const authorityId = randomUUID();
      await writer.query(`INSERT INTO finnor_os.authority_decisions(id,tenant_id,employee_id,authority_revision,operation,capability,
        resource_type,resource_id,risk,outcome,reason_code)
        SELECT $1,$2,$3,revision,'action','ic:record_recusal','pe_ic_case',$4,'high','allowed','grant_allows'
        FROM finnor_os.authority_states WHERE tenant_id=$2`, [authorityId,tenantA,ownerA,fixture.icCaseId]);
      await writer.query(`INSERT INTO finnor_os.pe_ic_case_recusals(tenant_id,ic_case_id,employee_id,recused,recorded_by,authority_decision_id)
        VALUES($1,$2,$3,true,$4,$5)`, [tenantA,fixture.icCaseId,members[1],ownerA,authorityId]);
      let reachedUse = false;
      let readerPid!: number;
      let started!: () => void;
      const entering = new Promise<void>(resolve => { started = resolve; });
      const pending = peTransaction(ctxA, async (_db, tx) => {
        readerPid = (await tx.query("SELECT pg_backend_pid() pid")).rows[0].pid;
        started();
        await requireCurrentFinalizedIcPacketTx(tx, tenantA, fixture.icCaseId, decisionId, packet);
        reachedUse = true;
      });
      const rejected = expect(pending).rejects.toMatchObject({ code: "IC_PACKET_REVISION_CONFLICT" });
      await entering;
      try {
        await expect.poll(async () => (await admin.query("SELECT cardinality(pg_blocking_pids($1)) n", [readerPid])).rows[0].n).toBe(1);
      } finally {
        await writer.query("COMMIT");
      }
      await rejected;
      expect(reachedUse).toBe(false);
    } finally {
      await writer.query("ROLLBACK");
      await writer.end();
    }
  }, 120_000);

  type CrashTable = "pe_ic_cases" | "work_entity_links" | "pe_ic_questions" | "pe_ic_recommendations" | "pe_ic_votes"
    | "pe_ic_conditions" | "decision_receipts" | "pe_decisions";

  async function installCrashTrigger(input: {
    table: CrashTable;
    event: "INSERT" | "UPDATE";
    order?: "before_business_event" | "after_business_event";
    predicates: Array<{ path: readonly string[]; value: string }>;
    label: string;
  }): Promise<() => Promise<void>> {
    const suffix = randomUUID().replaceAll("-", "");
    const prefix = input.order === "before_business_event" ? "aa" : "zz";
    const triggerName = `${prefix}_p5_crash_${suffix}`;
    const functionName = `p5_crash_${suffix}`;
    const literal = (value: string) => `'${value.replaceAll("'", "''")}'`;
    const predicate = input.predicates.map(({ path, value }) => {
      if (path.length === 0 || path.some((part) => !/^[A-Za-z_][A-Za-z0-9_]*$/.test(part))) throw new Error("unsafe crash predicate path");
      return `to_jsonb(NEW)#>>${literal(`{${path.join(",")}}`)}=${literal(value)}`;
    }).join(" AND ");
    if (!/^[a-z_]+$/.test(input.table) || !/^[A-Z]+$/.test(input.event)) throw new Error("unsafe crash trigger target");
    await admin.query(
      `CREATE FUNCTION finnor_os.${functionName}() RETURNS trigger LANGUAGE plpgsql AS $crash$
       BEGIN
         IF ${predicate} THEN
           RAISE EXCEPTION 'P5_INJECTED_CRASH:${input.label}' USING ERRCODE='P5001';
         END IF;
         RETURN NEW;
       END $crash$`,
    );
    await admin.query(
      `CREATE TRIGGER ${triggerName} AFTER ${input.event} ON finnor_os.${input.table}
       FOR EACH ROW EXECUTE FUNCTION finnor_os.${functionName}()`,
    );
    return async () => {
      await admin.query(`DROP TRIGGER IF EXISTS ${triggerName} ON finnor_os.${input.table}`);
      await admin.query(`DROP FUNCTION IF EXISTS finnor_os.${functionName}()`);
    };
  }

  async function crashOnce(
    trigger: Parameters<typeof installCrashTrigger>[0],
    action: () => Promise<unknown>,
  ): Promise<void> {
    const cleanup = await installCrashTrigger(trigger);
    try {
      await expectRejected(action, new RegExp(`P5_INJECTED_CRASH:${trigger.label}`));
    } finally {
      await cleanup();
    }
  }

  beforeAll(async () => {
    process.env.DATABASE_URL = SUPER_URL;
    await migrate(SUPER_URL);
    admin = new pg.Client({ connectionString: SUPER_URL });
    await admin.connect();
    await admin.query("ALTER ROLE finnor_app LOGIN PASSWORD 'finnor_app'");
    await admin.query("SET app.test_vertical_mode = 'explicit'");
    await admin.query(
      `INSERT INTO finnor_os.tenants(id,client_key,name) VALUES
       ($1,$2,'P5 IC project A'),($3,$4,'P5 IC project B')`,
      [tenantA, `p5-ic-a-${randomUUID()}`, tenantB, `p5-ic-b-${randomUUID()}`],
    );
    const userRows = [
      ...benchmarkMembers.map((id, index) => [id, tenantA, `p5-member-${index}-${randomUUID()}@test.invalid`, `IC Member ${index}`]),
      [outsider, tenantA, `p5-outsider-${randomUUID()}@test.invalid`, "IC Outsider"],
      [ownerB, tenantB, `p5-owner-b-${randomUUID()}@test.invalid`, "P5 Owner B"],
    ];
    for (const [id, tenantId, email, name] of userRows) {
      await admin.query(
        "INSERT INTO finnor_os.users(id,tenant_id,email,role,status,display_name) VALUES($1,$2,$3,'owner','active',$4)",
        [id, tenantId, email, name],
      );
    }
    await admin.query(
      `INSERT INTO finnor_os.external_organizations(id,tenant_id,organization_key,name,kind) VALUES
       ($1,$2,$3,'P5 Target A','other'),($4,$5,$6,'P5 Target B','other')`,
      [targetA, tenantA, `p5-target-a-${randomUUID()}`, targetB, tenantB, `p5-target-b-${randomUUID()}`],
    );
    await admin.query(
      "INSERT INTO finnor_os.org_units(id,tenant_id,unit_key,name,kind,active) VALUES($1,$2,$3,'Investment Committee','team',true)",
      [orgUnitA, tenantA, `ic-${randomUUID()}`],
    );
    await admin.query(
      `INSERT INTO finnor_os.domain_policies(id,tenant_id,action_type,policy,requires_confirmation,version,effective_from)
       VALUES($1,$2,'private_equity:ic_process',$3::jsonb,false,1,now())`,
      [policyId, tenantA, JSON.stringify(policy)],
    );
    await admin.query(
      `INSERT INTO finnor_os.domain_policy_revisions(
         id,tenant_id,policy_id,action_type,version,policy,requires_confirmation,effective_from
       ) VALUES($1,$2,$3,'private_equity:ic_process',1,$4::jsonb,false,now())`,
      [policyRevisionId, tenantA, policyId, JSON.stringify(policy)],
    );
    await admin.query(
      `INSERT INTO finnor_os.works(id,tenant_id,status,initial_channel,initial_instruction,created_by,idempotency_key)
       VALUES($1,$2,'received','console','Run the governed P5 IC process',$3,$4)`,
      [workId, tenantA, ownerA, `p5-work-${workId}`],
    );
    await admin.query(
      `INSERT INTO finnor_os.documents(id,tenant_id,kind,title,source_system,created_by) VALUES
       ($1,$3,'ic_memo','P5 exact IC Memo','integration:p5-ic',$4),
       ($2,$3,'ic_memo','P5 wrong-root Memo','integration:p5-ic',$4)`,
      [memoDocumentId, wrongRootDocumentId, tenantA, ownerA],
    );
    await admin.query(
      `INSERT INTO finnor_os.document_versions(
         id,tenant_id,document_id,version_ordinal,origin,format,media_type,byte_sha256,size_bytes,created_by
       ) VALUES
       ($1,$3,$4,1,'finnor_generated','docx','application/vnd.openxmlformats-officedocument.wordprocessingml.document',$6,100,$7),
       ($2,$3,$5,1,'finnor_generated','docx','application/vnd.openxmlformats-officedocument.wordprocessingml.document',$6,100,$7)`,
      [memoVersionId, wrongRootVersionId, tenantA, memoDocumentId, wrongRootDocumentId, "a".repeat(64), ownerA],
    );
    await admin.query(
      `INSERT INTO finnor_os.artifact_ir_snapshots(
         tenant_id,version_id,parser_schema,kind,semantic_hash,parse_status,fidelity_status,ir
       ) VALUES($1,$2,'artifact-ir.v1','docx',$3,'parsed','preserved',$4::jsonb)`,
      [tenantA, memoVersionId, "c".repeat(64), JSON.stringify({ nodes: [{ id: memoAnchorId, hash: memoAnchorHash, kind: "paragraph" }] })],
    );

    process.env.DATABASE_URL = APP_URL;
    await closePool();
    await configureTenantVertical({ tenantId: tenantA, verticalKey: "private_equity", expectedVersion: 0, createdBy: ownerA, sourceSystem: "integration:p5-ic" });
    await configureTenantVertical({ tenantId: tenantB, verticalKey: "private_equity", expectedVersion: 0, createdBy: ownerB, sourceSystem: "integration:p5-ic" });

    dealId = idOf((await createDeal(ctxA, {
      targetOrganizationId: targetA, name: "P5 IC primary Deal", dealLeadEmployeeId: ownerA,
      signedLoiAt: new Date(Date.now() - 86_400_000), targetClosingAt: new Date(Date.now() + 30 * 86_400_000),
    })).row as Record<string, unknown>);
    investmentCaseId = idOf((await createInvestmentCase(ctxA, { dealId, title: "P5 IC InvestmentCase" })).row as Record<string, unknown>);
    await activateInvestmentCase(ctxA, { investmentCaseId, expectedVersion: 1 });

    wrongDealId = idOf((await createDeal(ctxA, {
      targetOrganizationId: targetA, name: "P5 IC wrong-root Deal", dealLeadEmployeeId: ownerA,
      signedLoiAt: new Date(Date.now() - 86_400_000), targetClosingAt: new Date(Date.now() + 30 * 86_400_000),
    })).row as Record<string, unknown>);
    wrongInvestmentCaseId = idOf((await createInvestmentCase(ctxA, { dealId: wrongDealId, title: "Wrong-root InvestmentCase" })).row as Record<string, unknown>);
    await activateInvestmentCase(ctxA, { investmentCaseId: wrongInvestmentCaseId, expectedVersion: 1 });

    foreignDealId = idOf((await createDeal(ctxB, {
      targetOrganizationId: targetB, name: "P5 IC foreign Deal", dealLeadEmployeeId: ownerB,
      signedLoiAt: new Date(Date.now() - 86_400_000), targetClosingAt: new Date(Date.now() + 30 * 86_400_000),
    })).row as Record<string, unknown>);
    foreignInvestmentCaseId = idOf((await createInvestmentCase(ctxB, { dealId: foreignDealId, title: "Foreign InvestmentCase" })).row as Record<string, unknown>);
    await activateInvestmentCase(ctxB, { investmentCaseId: foreignInvestmentCaseId, expectedVersion: 1 });

    await attachCanonicalDocument(ctxA, {
      dealId, entity: { entityType: "pe_investment_case", entityId: investmentCaseId },
      documentId: memoDocumentId, linkRole: "governing",
    });
    await attachCanonicalDocument(ctxA, {
      dealId: wrongDealId, entity: { entityType: "pe_investment_case", entityId: wrongInvestmentCaseId },
      documentId: wrongRootDocumentId, linkRole: "governing",
    });
    runId = await seedRun(tenantA, investmentCaseId, "a");
    wrongRunId = await seedRun(tenantA, wrongInvestmentCaseId, "b");

    const config = await createIcCommitteeConfiguration(ctxA, {
      id: randomUUID(), committeeOrgUnitId: orgUnitA, policyRevisionId,
      members: members.map((employeeId, index) => ({
        employeeId, memberRole: index === 0 ? "CHAIR" : "MEMBER", chair: index === 0,
        votingEligible: true, effectiveFrom: new Date(Date.now() - 3_600_000).toISOString(),
      })),
      idempotencyKey: `p5-config-${randomUUID()}`,
    });
    configId = idOf(config.config);
    const benchmarkConfig = await createIcCommitteeConfiguration(ctxA, {
      id: randomUUID(), committeeOrgUnitId: orgUnitA, policyRevisionId,
      members: benchmarkMembers.map((employeeId, index) => ({
        employeeId, memberRole: index === 0 ? "CHAIR" : "MEMBER", chair: index === 0,
        votingEligible: true, effectiveFrom: new Date(Date.now() - 3_600_000).toISOString(),
      })),
      idempotencyKey: `p5-benchmark-config-${randomUUID()}`,
    });
    benchmarkConfigId = idOf(benchmarkConfig.config);
  }, 120_000);

  afterAll(async () => {
    await closePool();
    await admin?.end();
    process.env.DATABASE_URL = SUPER_URL;
  });

  it.each(["fresh", "refused result", "legacy partial case"])("dispatches an authorized IC case opening: %s", async (scenario) => {
    const deal = idOf((await createDeal(ctxA, {
      targetOrganizationId: targetA, name: "Governed opening", dealLeadEmployeeId: ownerA,
      signedLoiAt: new Date(Date.now() - 86_400_000), targetClosingAt: new Date(Date.now() + 30 * 86_400_000),
    })).row);
    const investment = idOf((await createInvestmentCase(ctxA, { dealId: deal, title: "Governed opening" })).row);
    await activateInvestmentCase(ctxA, { investmentCaseId: investment, expectedVersion: 1 });
    const openingWork = randomUUID();
    await admin.query(`INSERT INTO finnor_os.works(id,tenant_id,status,initial_channel,initial_instruction,created_by,idempotency_key)
      VALUES($1::uuid,$2,'received','console','Open an IC case',$3,$1::uuid::text)`, [openingWork, tenantA, ownerA]);
    await attachWorkToDealGraph(ctxA, { dealId: deal, workId: openingWork, entities: [{ entityType: "pe_deal", entityId: deal }] });
    const opening = randomUUID();
    const orchestrator = new FinnorOrchestrator();
    const { action, result } = await orchestrator.draftKnownAction("open_ic_case", {
      dealId: deal, investmentCaseId: investment, committeeConfigVersionId: configId, icCaseId: opening,
    }, tenantA, { actionId: opening, initiatedBy: ownerA, workId: openingWork });
    expect(result).toMatchObject({ status: "success" });
    expect(await orchestrator.decide(action.id, tenantA, "approve", ownerA, {
      role: "owner", expectedEffectHash: await reviewedEffectHash(tenantA, action.id),
    })).toMatchObject({ status: "success", output: { queued: true } });
    const readOpening = async () => (await admin.query(`SELECT
      (SELECT status FROM finnor_os.domain_actions WHERE tenant_id=$1 AND id=$2) AS status,
      (SELECT deal_id FROM finnor_os.pe_ic_cases WHERE tenant_id=$1 AND id=$2) AS deal,
      (SELECT idempotency_key FROM finnor_os.pe_ic_cases WHERE tenant_id=$1 AND id=$2) AS "idempotencyKey",
      ARRAY(SELECT relationship FROM finnor_os.work_entity_links WHERE tenant_id=$1 AND entity_id=$2
        AND entity_type='pe_ic_case' AND work_id=$3 ORDER BY relationship) AS links`, [tenantA, opening, openingWork])).rows[0];
    if (scenario === "legacy partial case") {
      await createIcCase(ctxA, {
        id: opening, dealId: deal, investmentCaseId: investment, committeeConfigVersionId: configId,
        workId: openingWork, idempotencyKey: opening,
      });
      expect(await readOpening()).toEqual({ status: "executing", deal, idempotencyKey: opening, links: ["about"] });
    }
    const { rows: [step] } = await admin.query(
      "SELECT id FROM finnor_os.workflow_steps WHERE tenant_id=$1 AND domain_action_id=$2", [tenantA, action.id]);
    const cleanup = scenario === "refused result" ? await installCrashTrigger({
      table: "work_entity_links", event: "INSERT",
      predicates: [{ path: ["entity_id"], value: opening }, { path: ["relationship"], value: "result" }],
      label: "refused_ic_result_link",
    }) : undefined;
    try {
      await runWorkflowStep({ tenantId: tenantA, workflowStepId: step!.id });
    } finally {
      await cleanup?.();
    }
    expect(await readOpening()).toEqual(scenario === "refused result" ? { status: "failed", deal: null, idempotencyKey: null, links: [] }
      : { status: "completed", deal, idempotencyKey: opening, links: ["about", "result"] });
    if (scenario === "refused result") {
      const { rows: [receipt] } = await admin.query(
        "SELECT failure FROM finnor_os.decision_receipts WHERE tenant_id=$1 AND workflow_step_id=$2", [tenantA, step!.id]);
      expect(receipt?.failure).toMatchObject({
        message: expect.stringMatching(/insert into "finnor_os"\."work_entity_links"[\s\S]+,pe_ic_case,[^,]+,result,/),
      });
    }
    if (scenario === "fresh") {
      await expect(attachWorkToDealGraph(ctxA, {
        dealId: wrongDealId, workId: openingWork, entities: [{ entityType: "pe_ic_case", entityId: opening, relationship: "target" }],
      })).rejects.toMatchObject({ code: "PE_WORK_CROSS_DEAL" });
    }
  }, 120_000);

  it("keeps the exact underwriting basis of a finalized IC case", async () => {
    const fixture = await buildRaceFixture({ stage: "CONDITIONS_PENDING" });
    const alternate = await seedRun(tenantA, fixture.investmentCaseId, "e");
    const before = await getIcWorkspace(ctxA, { icCaseId: fixture.icCaseId });
    await finalizeIcDecision(ctxA, {
      icCaseId: fixture.icCaseId, decisionProposalId: fixture.proposalId!, expectedCaseVersion: Number(before.case.version),
      title: "Finalized underwriting basis", rationale: "Keep the exact recorded voting basis after finalization.",
      idempotencyKey: `p5-frozen-basis-${randomUUID()}`,
    });
    const finalized = await getIcWorkspace(ctxA, { icCaseId: fixture.icCaseId });
    const request = { icCaseId: fixture.icCaseId, expectedCaseVersion: Number(finalized.case.version) };
    await expect(selectPrimaryIcUnderwritingRun(ctxA, { ...request, underwritingRunId: fixture.runId })).resolves.toMatchObject({ idempotent: true });
    await expect(selectPrimaryIcUnderwritingRun(ctxA, { ...request, underwritingRunId: alternate })).rejects.toMatchObject({ code: "IC_TERMINAL" });
    await expect(tenantQuery(tenantA, ownerA, `UPDATE finnor_os.pe_ic_cases
      SET primary_underwriting_run_id=$2, current_recommendation_id=NULL, version=version+1, updated_at=clock_timestamp()
      WHERE id=$1`, [fixture.icCaseId, alternate])).rejects.toThrow(/retains its underwriting and recommendation basis/);
    const after = await getIcWorkspace(ctxA, { icCaseId: fixture.icCaseId });
    expect(after.case).toMatchObject({ state: "DECIDED", version: finalized.case.version, primaryUnderwritingRunId: fixture.runId });
    expect(after.decisionProof).toEqual(finalized.decisionProof);
  }, 120_000);


  it("rejects missing, cross-root and cross-InvestmentCase prerequisites before mutation", async () => {
    const opened = await createIcCase(ctxA, {
      id: randomUUID(), dealId, investmentCaseId, committeeConfigVersionId: configId,
      primaryUnderwritingRunId: runId, workId, idempotencyKey: `p5-case-${randomUUID()}`,
    });
    icCaseId = idOf(opened.row as Record<string, unknown>);
    await beginIcPreparation(ctxA, { icCaseId, expectedVersion: 1 });

    await expectRejected(
      () => groundIcMemoDocumentVersion(ctxA, { icCaseId, documentId: wrongRootDocumentId, documentVersionId: wrongRootVersionId }),
      /active PE Document link.*ICCase Deal root/i,
    );
    await expectRejected(
      () => selectIcMemoVersion(ctxA, {
        icCaseId, expectedCaseVersion: 2, artifactRole: "MEMO", documentId: memoDocumentId,
        documentVersionId: memoVersionId, underwritingRunId: wrongRunId,
        evidenceCutoffAt: new Date(Date.now() - 1_000).toISOString(), sourceCompleteness: "COMPLETE",
        idempotencyKey: `p5-wrong-run-${randomUUID()}`,
      }),
      /crosses InvestmentCase|foreign key|missing, later/i,
    );
    expect(await currentVersion()).toBe(2);
  });

  it("runs Question → Evidence → Recommendation → Condition on exact P3/P4 truth", async () => {
    const selected = await selectIcMemoVersion(ctxA, {
      icCaseId, expectedCaseVersion: await currentVersion(), artifactRole: "MEMO", documentId: memoDocumentId,
      documentVersionId: memoVersionId, underwritingRunId: runId,
      evidenceCutoffAt: new Date(Date.now() - 1_000).toISOString(), sourceCompleteness: "COMPLETE",
      semanticChecks: { artifactOwner: "P3", financeOwner: "P4" }, idempotencyKey: `p5-memo-${randomUUID()}`,
    });
    memoId = idOf(selected.memo);

    const questionResult = await createIcQuestion(ctxA, {
      id: randomUUID(), icCaseId, expectedCaseVersion: await currentVersion(),
      question: "Does the downside case preserve minimum liquidity?", priority: "CRITICAL",
      requiredBeforeVote: true, requiredBeforeDecision: true, workId,
      idempotencyKey: `p5-question-${randomUUID()}`,
    });
    const questionId = idOf(questionResult.question);

    const attention = await executeAttentionQueueQuery(tenantA, { intent: "attention_queue" }, {
      employeeId: ownerA,
      userId: ownerA,
      verticalKey: "private_equity",
    }, new Date());
    expect(attention.sourceStatus.status).toBe("complete");
    expect(attention.items).toEqual(expect.arrayContaining([
      expect.objectContaining({
        id: `p5_question_blocking:${questionId}`,
        workId,
        kind: "p5_question_blocking",
        assignedOrEligibleActor: expect.objectContaining({ employeeId: ownerA }),
        nextHumanBoundary: expect.objectContaining({ kind: "resolve_question", executable: false }),
      }),
    ]));
    const outsiderAttention = await executeAttentionQueueQuery(tenantA, { intent: "attention_queue" }, {
      employeeId: outsider,
      userId: outsider,
      verticalKey: "private_equity",
    }, new Date());
    expect(outsiderAttention.sourceStatus.status).toBe("complete");
    expect(outsiderAttention.items).not.toEqual(expect.arrayContaining([
      expect.objectContaining({ id: `p5_question_blocking:${questionId}` }),
    ]));

    await expectRejected(
      () => markIcReadyForVote(ctxA, { icCaseId, expectedVersion: Number(questionResult.case.version) }),
      /Invalid ICCase transition|required IC Questions|Voting requires/i,
    );

    const sourced = await attachIcQuestionSource(ctxA, {
      icCaseId, questionId, expectedQuestionVersion: 1,
      link: {
        source: { kind: "UNDERWRITING_RUN", underwritingRunId: runId }, relationship: "ANSWERS",
        truthStatus: "ATTACHED", idempotencyKey: `p5-question-source-${randomUUID()}`,
      },
    });
    expect(sourced.question.substantiationStatus).toBe("ATTACHED");
    const answered = await answerIcQuestion(ctxA, {
      icCaseId, questionId, expectedQuestionVersion: Number(sourced.question.version),
      answer: "The exact pinned P4 Run passes every required error-severity check.",
    });
    await resolveIcQuestion(ctxA, { icCaseId, questionId, expectedQuestionVersion: Number(answered.row.version) });
    await markIcReadyForReview(ctxA, { icCaseId, expectedVersion: await currentVersion() });

    const recommendation = await createIcRecommendation(ctxA, {
      id: randomUUID(), icCaseId, expectedCaseVersion: await currentVersion(), outcome: "INVEST_WITH_CONDITIONS",
      rationale: "Approve on the exact Memo and P4 Run, subject to the explicit pre-decision verification.",
      memoId, underwritingRunId: runId,
      sources: [{
        source: { kind: "UNDERWRITING_RUN", underwritingRunId: runId }, relationship: "SUPPORTS",
        idempotencyKey: `p5-rec-source-${randomUUID()}`,
      }],
      idempotencyKey: `p5-rec-${randomUUID()}`,
    });
    recommendationId = idOf(recommendation.recommendation);

    const condition = await createIcCondition(ctxA, {
      id: randomUUID(), icCaseId, expectedCaseVersion: await currentVersion(), sourceRecommendationId: recommendationId,
      conditionType: "PRE_DECISION", title: "Verify downside liquidity",
      description: "Confirm the exact successful P4 Run remains the selected voting basis.",
      ownerEmployeeId: ownerA, workId, required: true, evidenceRequired: true,
      idempotencyKey: `p5-condition-${randomUUID()}`,
    });
    const conditionId = idOf(condition.condition);
    const active = await activateIcCondition(ctxA, { icCaseId, conditionId, expectedConditionVersion: 1 });
    const satisfied = await satisfyIcCondition(ctxA, {
      icCaseId, conditionId, expectedConditionVersion: Number(active.row.version),
      verification: {
        source: { kind: "UNDERWRITING_RUN", underwritingRunId: runId }, relationship: "VERIFIES",
        idempotencyKey: `p5-condition-proof-${randomUUID()}`,
      },
    });
    expect(satisfied.condition.state).toBe("SATISFIED");
    expect((await currentWorkspace()).readiness.blockers).not.toContain("REQUIRED_QUESTION_BLOCKS_DECISION");
  });

  it("authenticates 20 simultaneous member Votes, converges retries, and preserves Dissent", async () => {
    await markIcReadyForVote(ctxA, { icCaseId, expectedVersion: await currentVersion() });
    const beforeOpen = await currentWorkspace();
    const opened = await openIcVoting(ctxA, {
      icCaseId, expectedCaseVersion: Number(beforeOpen.case.version), recommendationId, memoId,
      underwritingRunId: runId, idempotencyKey: `p5-open-voting-${randomUUID()}`,
    });
    const votingBasisVersion = Number(opened.case.votingBasisVersion);

    await expectRejected(
      () => recordIcVote(context(tenantA, outsider), {
        icCaseId, recommendationId, memoId, underwritingRunId: runId, expectedVotingBasisVersion: votingBasisVersion,
        choice: "APPROVE", idempotencyKey: `p5-outsider-vote-${randomUUID()}`,
      }),
      /effective eligible member|IC_VOTER_INELIGIBLE/i,
    );

    const firstVoteId = randomUUID();
    const firstVoteKey = `p5-vote-retry-${randomUUID()}`;
    const attempts = [
      ...Array.from({ length: 10 }, () => recordIcVote(context(tenantA, members[0]!), {
        id: firstVoteId, icCaseId, recommendationId, memoId, underwritingRunId: runId,
        expectedVotingBasisVersion: votingBasisVersion, choice: "APPROVE", rationale: "Approve exact basis.",
        idempotencyKey: firstVoteKey,
      })),
      ...members.slice(1).map((employeeId, index) => recordIcVote(context(tenantA, employeeId), {
        id: randomUUID(), icCaseId, recommendationId, memoId, underwritingRunId: runId,
        expectedVotingBasisVersion: votingBasisVersion, choice: index === 18 ? "REJECT" : "APPROVE",
        rationale: index === 18 ? "Reject due to downside concentration." : "Approve exact basis.",
        idempotencyKey: `p5-vote-${employeeId}`,
      })),
    ];
    const votes = await Promise.all(attempts);
    expect(votes.filter((value) => !value.idempotent)).toHaveLength(20);
    expect(new Set(votes.map((value) => idOf(value.vote))).size).toBe(20);
    rejectVoteId = idOf(votes.at(-1)!.vote);

    const dissent = await recordIcDissent(context(tenantA, members.at(-1)!), {
      id: randomUUID(), icCaseId, voteId: rejectVoteId,
      rationale: "The downside concentration remains material even though the committee majority approves.",
      sources: [{
        source: { kind: "UNDERWRITING_RUN", underwritingRunId: runId }, relationship: "SUPPORTS",
        idempotencyKey: `p5-dissent-source-${randomUUID()}`,
      }],
      idempotencyKey: `p5-dissent-${randomUUID()}`,
    });
    expect(dissent.dissent.employeeId).toBe(members.at(-1));

    const workspace = await currentWorkspace();
    expect(workspace.votes).toHaveLength(20);
    expect(workspace.dissents).toHaveLength(1);
    expect(workspace.readiness.aggregation?.quorum.status).toBe("QUORUM_MET");
    expect(workspace.readiness.aggregation?.threshold.status).toBe("THRESHOLD_MET");

    const prepared = await prepareIcDecisionProposal(ctxA, {
      id: randomUUID(), icCaseId, expectedCaseVersion: Number(workspace.case.version),
      expectedVoteSetVersion: Number(workspace.case.voteSetVersion), idempotencyKey: `p5-proposal-${randomUUID()}`,
    });
    expect(prepared.aggregation.process.status).toBe("PROCESS_ELIGIBLE");
    expect(prepared.aggregation.proposedOutcome).toBe("INVEST_WITH_CONDITIONS");
  }, 120_000);

  it("closes voting and finalizes exactly one canonical P1 Decision with convergent retry", async () => {
    const workspace = await currentWorkspace();
    const closed = await closeIcVoting(ctxA, {
      icCaseId, expectedCaseVersion: Number(workspace.case.version),
      expectedVoteSetVersion: Number(workspace.case.voteSetVersion), idempotencyKey: `p5-close-${randomUUID()}`,
    });
    expect(closed.aggregation.process.status).toBe("PROCESS_ELIGIBLE");
    proposalId = idOf(closed.proposal);

    const finalizationKey = `p5-finalize-${randomUUID()}`;
    const request = {
      icCaseId, decisionProposalId: proposalId, expectedCaseVersion: Number(closed.case.version),
      title: "Investment Committee Decision — P5 exact basis",
      rationale: "Finalized from the exact pinned policy, membership, Memo, Run, Questions, Votes, Dissent and Conditions.",
      idempotencyKey: finalizationKey,
      forecast: {
        horizon: new Date(Date.now() + 3_000).toISOString(), currency: "USD", benchmark: "Matched sector",
        probabilityTargetBeatsBenchmark: 0.65, expectedTargetReturnBps: 800, lowReturnBps: -400, highReturnBps: 1600,
        regime: "stress" as const, risk: "pricing" as const, thesis: "Repricing at renewal",
        competingExplanation: "Temporary sector demand", criticalAssumption: "Low churn",
        reversalCondition: "Renewal loss above plan",
        alternatives: [{ action: "retain_cash" as const, terms: "Unencumbered", expectedReturnBps: 200, downsideBps: 0 }],
      },
    };
    const finalized = await finalizeIcDecision(ctxA, request);
    const retried = await finalizeIcDecision(ctxA, request);
    await expect(finalizeIcDecision(ctxA, { ...request, forecast: { ...request.forecast,
      probabilityTargetBeatsBenchmark: 0.9 } })).rejects.toMatchObject({ code: "IC_IDEMPOTENCY_CONFLICT" });
    const saved = (await admin.query("SELECT proposed_action FROM finnor_os.decision_receipts WHERE id=$1",
      [finalized.receiptId])).rows[0].proposed_action;
    expect(saved.forecast).toEqual(request.forecast);
    expect(saved.investmentBasis.basis).toContainEqual(expect.objectContaining({
      kind: "pe_investment_case", hash: expect.stringMatching(/^[a-f0-9]{64}$/),
    }));
    finalDecisionId = idOf(finalized.decision);
    expect(finalized.idempotent).toBe(false);
    expect(retried.idempotent).toBe(true);
    expect(idOf(retried.decision)).toBe(finalDecisionId);
    expect(finalized.decision.state).toBe("final");
    expect(finalized.decision.decisionType).toBe("investment_committee");

    const counts = (await admin.query<{ decisions: number; links: number; receipts: number }>(
      `SELECT
        (SELECT count(*)::int FROM finnor_os.pe_decisions WHERE tenant_id=$1 AND id=$2) decisions,
        (SELECT count(*)::int FROM finnor_os.pe_ic_decision_links WHERE tenant_id=$1 AND ic_case_id=$3) links,
        (SELECT count(*)::int FROM finnor_os.decision_receipts WHERE tenant_id=$1 AND id=$4 AND finalized_at IS NOT NULL) receipts`,
      [tenantA, finalDecisionId, icCaseId, finalized.receiptId],
    )).rows[0]!;
    expect(counts).toEqual({ decisions: 1, links: 1, receipts: 1 });
    const proof = await currentWorkspace();
    expect(proof.case.state).toBe("DECIDED");
    expect(proof.decision?.id).toBe(finalDecisionId);
    expect(proof.decisionProof?.decisionReceiptId).toBe(finalized.receiptId);
    expect(proof.dissents).toHaveLength(1);
  }, 120_000);

  it("scores only a committed target observation and replays the original knowledge cut", async () => {
    const before = await readReview(ctxA);
    const original = before.decisions.find(d => d.id === finalDecisionId)!;
    expect(original.forecast?.probabilityTargetBeatsBenchmark).toBe(0.65);
    expect(original.observation.state).not.toBe("OBSERVED");
    const basis = await inspectBasis(ctxA, original.id, before.cut);
    expect(basis.pins.some(b => b.kind === "pe_investment_case" && b.valid)).toBe(true);
    await expect(inspectBasis(context(tenantB, ownerB), original.id, before.cut)).rejects.toMatchObject({ code: "IC_CASE_NOT_FOUND" });
    await expect(readReview({ auth: { ...ctxA.auth, role: "participant" } })).rejects.toMatchObject({ code: "IC_CASE_NOT_FOUND" });
    const due = new Date(original.forecast!.horizon);
    await new Promise(resolve => setTimeout(resolve, Math.max(0, due.getTime()-Date.now()+20)));
    const source = randomUUID(), version = randomUUID();
    await admin.query(`INSERT INTO finnor_os.evidence_sources(id,scope,tenant_id,source_key,source_type,title)
      VALUES ($1,'tenant',$2,$3,'document','Matched sector return')`, [source, tenantA, source]);
    await admin.query(`INSERT INTO finnor_os.evidence_source_versions
        (id,source_id,scope,tenant_id,version_number,content_hash,content,snapshot,as_of,retrieved_at)
        VALUES ($1,$2,'tenant',$3,1,$4,'Target +3%, sector +4%','{}',$5,$5)`,
      [version, source, tenantA, "b".repeat(64), due]);
    const append = () => recordOutcome(ctxA, {
      subjectType: "external_organization", subjectId: targetA, decisionId: finalDecisionId,
      outcomeType: "capital.target-return.v1", description: "Matched sector return", observedAt: new Date(),
      validFrom: due, evidence: { evidenceSourceId: source, evidenceVersionId: version },
      observedValue: { benchmark: "Matched sector", currency: "USD", targetReturnBps: 300, benchmarkReturnBps: 400 },
    });
    await append();
    const matched = await readReview(ctxA);
    expect(matched.decisions.find(d => d.id === original.id)?.observation).toMatchObject({
      state: "OBSERVED", hit: 0, excess: -100, evidenceVersion: version,
    });
    expect(matched.audit.scores.A?.brier).toBeCloseTo(0.4225);
    expect((await readReview(ctxA, before.cut)).digest).toBe(before.digest);
    await append();
    expect((await readReview(ctxA)).decisions.find(d => d.id === original.id)?.observation.state).toBe("CONFLICT");
    expect((await readReview(ctxA, matched.cut)).digest).toBe(matched.digest);
  }, 30_000);

  it("enforces RLS, immutable Vote history, authenticated DB identity, and metadata-only events", async () => {
    expect((await tenantQuery(tenantB, ownerB,
      "SELECT id FROM finnor_os.pe_ic_cases WHERE id=$1", [icCaseId])).rows).toHaveLength(0);

    await expectRejected(
      () => tenantQuery(tenantA, ownerA,
        "UPDATE finnor_os.pe_ic_votes SET rationale='forged' WHERE id=$1", [rejectVoteId]),
      /permission denied|immutable/i,
    );
    await expectRejected(
      () => tenantQuery(tenantA, ownerA,
        `INSERT INTO finnor_os.pe_ic_votes(
           tenant_id,deal_id,investment_case_id,ic_case_id,recommendation_id,memo_id,underwriting_run_id,
           voting_basis_version,employee_id,choice,idempotency_key
         ) SELECT tenant_id,deal_id,investment_case_id,id,current_recommendation_id,current_memo_id,
                  primary_underwriting_run_id,voting_basis_version,$2,'APPROVE',$3
             FROM finnor_os.pe_ic_cases WHERE id=$1`,
        [icCaseId, members[1], `p5-forged-${randomUUID()}`], outsider),
      /authenticated canonical employee|voting basis/i,
    );

    const events = await admin.query<{ event_type: string; payload: Record<string, unknown> }>(
      "SELECT event_type,payload FROM finnor_os.business_events WHERE tenant_id=$1 AND entity_id=ANY($2::uuid[]) ORDER BY occurred_at,id",
      [tenantA, [icCaseId, finalDecisionId]],
    );
    expect(events.rows.some((row) => row.event_type === "ic_case_opened")).toBe(true);
    expect(events.rows.some((row) => row.event_type === "ic_decision_finalized")).toBe(true);
    const allPayload = JSON.stringify(events.rows.map((row) => row.payload));
    expect(allPayload).not.toContain("downside concentration");
    expect(allPayload).not.toContain("minimum liquidity");
    expect(allPayload).not.toContain("Finalized from the exact pinned");

    const decisionEvent = await admin.query<{ payload: Record<string, unknown> }>(
      "SELECT payload FROM finnor_os.business_events WHERE tenant_id=$1 AND event_type='ic_decision_finalized' AND payload->>'decisionId'=$2",
      [tenantA, finalDecisionId],
    );
    expect(decisionEvent.rows).toHaveLength(1);
    expect(JSON.stringify(decisionEvent.rows[0]!.payload)).not.toMatch(/rationale|memo|answer|evidence/i);
  });

  it("races two conflicting Votes from the same authenticated member", async () => {
    const fixture = await buildRaceFixture({ stage: "VOTING" });
    const basis = await votingBasis(fixture);
    const results = await Promise.allSettled([
      recordIcVote(context(tenantA, members[0]!), {
        id: randomUUID(), icCaseId: fixture.icCaseId, recommendationId: fixture.recommendationId,
        memoId: fixture.memoId, underwritingRunId: fixture.runId, expectedVotingBasisVersion: basis.votingBasisVersion,
        choice: "APPROVE", idempotencyKey: `p5-conflict-approve-${randomUUID()}`,
      }),
      recordIcVote(context(tenantA, members[0]!), {
        id: randomUUID(), icCaseId: fixture.icCaseId, recommendationId: fixture.recommendationId,
        memoId: fixture.memoId, underwritingRunId: fixture.runId, expectedVotingBasisVersion: basis.votingBasisVersion,
        choice: "REJECT", idempotencyKey: `p5-conflict-reject-${randomUUID()}`,
      }),
    ]);
    expect(results.filter((result) => result.status === "fulfilled")).toHaveLength(1);
    expect(results.filter((result) => result.status === "rejected")).toHaveLength(1);
    const stored = await admin.query<{ choice: string }>(
      "SELECT choice FROM finnor_os.pe_ic_votes WHERE tenant_id=$1 AND recommendation_id=$2 AND employee_id=$3",
      [tenantA, fixture.recommendationId, members[0]],
    );
    expect(stored.rows).toHaveLength(1);
    expect(["APPROVE", "REJECT"]).toContain(stored.rows[0]!.choice);
  }, 120_000);

  it("races voting close against a new Vote without losing or accepting a late Vote", async () => {
    const fixture = await buildRaceFixture({ stage: "VOTING" });
    let basis = await votingBasis(fixture);
    await Promise.all(members.slice(0, 11).map((employeeId) => recordIcVote(context(tenantA, employeeId), {
      id: randomUUID(), icCaseId: fixture.icCaseId, recommendationId: fixture.recommendationId,
      memoId: fixture.memoId, underwritingRunId: fixture.runId, expectedVotingBasisVersion: basis.votingBasisVersion,
      choice: "APPROVE", idempotencyKey: `p5-close-race-seed-${fixture.icCaseId}-${employeeId}`,
    })));
    basis = await votingBasis(fixture);
    const closeKey = `p5-close-race-${randomUUID()}`;
    const results = await Promise.allSettled([
      closeIcVoting(ctxA, {
        icCaseId: fixture.icCaseId, expectedCaseVersion: basis.caseVersion,
        expectedVoteSetVersion: basis.voteSetVersion, idempotencyKey: closeKey,
      }),
      recordIcVote(context(tenantA, members[11]!), {
        id: randomUUID(), icCaseId: fixture.icCaseId, recommendationId: fixture.recommendationId,
        memoId: fixture.memoId, underwritingRunId: fixture.runId, expectedVotingBasisVersion: basis.votingBasisVersion,
        choice: "APPROVE", idempotencyKey: `p5-close-race-vote-${randomUUID()}`,
      }),
    ]);
    expect(results.filter((result) => result.status === "fulfilled")).toHaveLength(1);
    let after = await votingBasis(fixture);
    if (after.workspace.case.state === "VOTING") {
      await closeIcVoting(ctxA, {
        icCaseId: fixture.icCaseId, expectedCaseVersion: after.caseVersion,
        expectedVoteSetVersion: after.voteSetVersion, idempotencyKey: `p5-close-after-race-${randomUUID()}`,
      });
      after = await votingBasis(fixture);
    }
    expect(after.workspace.case.state).toBe("CONDITIONS_PENDING");
    expect(after.workspace.votes).toHaveLength(results[1]!.status === "fulfilled" ? 12 : 11);
    expect(after.workspace.decisionProposal).not.toBeNull();
  }, 120_000);

  it("races a Recommendation revision against a Vote on the prior exact revision", async () => {
    const fixture = await buildRaceFixture({ stage: "VOTING" });
    const basis = await votingBasis(fixture);
    const results = await Promise.allSettled([
      createIcRecommendation(ctxA, {
        id: randomUUID(), icCaseId: fixture.icCaseId, expectedCaseVersion: basis.caseVersion,
        outcome: "DEFER", rationale: "Material revision requires an explicit new vote basis.",
        memoId: fixture.memoId, underwritingRunId: fixture.runId,
        idempotencyKey: `p5-rec-vote-race-${randomUUID()}`,
      }),
      recordIcVote(context(tenantA, members[0]!), {
        id: randomUUID(), icCaseId: fixture.icCaseId, recommendationId: fixture.recommendationId,
        memoId: fixture.memoId, underwritingRunId: fixture.runId, expectedVotingBasisVersion: basis.votingBasisVersion,
        choice: "APPROVE", idempotencyKey: `p5-rec-vote-race-vote-${randomUUID()}`,
      }),
    ]);
    expect(results.filter((result) => result.status === "fulfilled")).toHaveLength(1);
    const after = await getIcWorkspace(ctxA, { icCaseId: fixture.icCaseId });
    if (results[0]!.status === "fulfilled") {
      expect(after.case.state).toBe("READY_FOR_REVIEW");
      expect(after.currentRecommendation?.id).not.toBe(fixture.recommendationId);
      expect(after.votes).toHaveLength(0);
    } else {
      expect(after.case.state).toBe("VOTING");
      expect(after.currentRecommendation?.id).toBe(fixture.recommendationId);
      expect(after.votes).toHaveLength(1);
    }
  }, 120_000);

  it("races a Memo revision selection against opening voting", async () => {
    const fixture = await buildRaceFixture({ stage: "READY_FOR_VOTE" });
    const before = await getIcWorkspace(ctxA, { icCaseId: fixture.icCaseId });
    const expected = Number(before.case.version);
    const expectedPacketRevision = before.packetRevision!.id;
    const results = await Promise.allSettled([
      selectIcMemoVersion(ctxA, {
        expectedPacketRevision,
        id: randomUUID(), icCaseId: fixture.icCaseId, expectedCaseVersion: expected,
        artifactRole: "MEMO", documentId: memoDocumentId, documentVersionId: memoVersionId,
        underwritingRunId: fixture.runId, evidenceCutoffAt: new Date(Date.now() - 1_000).toISOString(),
        sourceCompleteness: "COMPLETE", changeClassification: "MANUAL_REVIEW_REQUIRED",
        idempotencyKey: `p5-memo-open-race-${randomUUID()}`,
      }),
      openIcVoting(ctxA, {
        expectedPacketRevision,
        icCaseId: fixture.icCaseId, expectedCaseVersion: expected,
        recommendationId: fixture.recommendationId, memoId: fixture.memoId, underwritingRunId: fixture.runId,
        idempotencyKey: `p5-memo-open-race-open-${randomUUID()}`,
      }),
    ]);
    expect(results.filter((result) => result.status === "fulfilled")).toHaveLength(1);
    const after = await getIcWorkspace(ctxA, { icCaseId: fixture.icCaseId });
    expect(["VOTING", "READY_FOR_REVIEW"]).toContain(after.case.state);
    if (after.case.state === "VOTING") expect(after.memo?.id).toBe(fixture.memoId);
    else expect(after.currentRecommendation).toBeNull();
  }, 120_000);

  it("rejects a foreign or stale packet revision even when the submitted case version is current", async () => {
    const fixture = await buildRaceFixture({ stage: "READY_FOR_VOTE" });
    const foreign = await buildRaceFixture({ stage: "READY_FOR_VOTE" });
    const [before, other] = await Promise.all([votingBasis(fixture), votingBasis(foreign)]);
    const alternate = await seedRun(tenantA, fixture.investmentCaseId, "e");
    const pin = { icCaseId: fixture.icCaseId, expectedCaseVersion: before.caseVersion, underwritingRunId: alternate };
    await expect(selectPrimaryIcUnderwritingRunExact(ctxA, { ...pin, expectedPacketRevision: other.workspace.packetRevision!.id }))
      .rejects.toMatchObject({ code: "IC_PACKET_REVISION_CONFLICT" });
    await selectPrimaryIcUnderwritingRunExact(ctxA, { ...pin, expectedPacketRevision: before.workspace.packetRevision!.id });
    const after = await votingBasis(fixture);
    expect(after.workspace.packetRevision!.id).not.toBe(before.workspace.packetRevision!.id);
    await expect(markIcReadyForReviewExact(ctxA, {
      icCaseId: fixture.icCaseId, expectedVersion: after.caseVersion, expectedPacketRevision: before.workspace.packetRevision!.id,
    })).rejects.toMatchObject({ code: "IC_PACKET_REVISION_CONFLICT" });
    await expect(selectPrimaryIcUnderwritingRunExact(ctxA, {
      ...pin, expectedCaseVersion: after.caseVersion, underwritingRunId: fixture.runId, expectedPacketRevision: before.workspace.packetRevision!.id,
    })).rejects.toMatchObject({ code: "IC_PACKET_REVISION_CONFLICT" });
  }, 120_000);

  it("renews review after a memo head change and counts votes only from the reopened packet", async () => {
    const fixture = await buildRaceFixture({ stage: "VOTING" });
    const before = await votingBasis(fixture);
    const expectedPacketRevision = before.workspace.packetRevision!.id;
    expect(before.workspace.controls.readyForReview).toBe(false);
    await expect(markIcReadyForReviewExact(ctxA, {
      icCaseId: fixture.icCaseId, expectedVersion: before.caseVersion, expectedPacketRevision,
    })).rejects.toMatchObject({ code: "IC_INVALID_TRANSITION" });
    const voteInput = {
      expectedPacketRevision, icCaseId: fixture.icCaseId, recommendationId: fixture.recommendationId,
      memoId: fixture.memoId, underwritingRunId: fixture.runId, expectedVotingBasisVersion: before.votingBasisVersion,
      choice: "APPROVE" as const,
    };
    const first = await recordIcVoteExact(context(tenantA, members[0]!), { ...voteInput, idempotencyKey: randomUUID() });
    expect(first.vote.packetRevisionId).toBe(expectedPacketRevision);
    const dissent = await recordIcDissent(context(tenantA, members[0]!), {
      icCaseId: fixture.icCaseId, voteId: idOf(first.vote),
      rationale: "The old memo understates the downside despite my approval.",
      sources: [{
        source: { kind: "UNDERWRITING_RUN", underwritingRunId: fixture.runId },
        relationship: "SUPPORTS", idempotencyKey: randomUUID(),
      }],
      idempotencyKey: randomUUID(),
    });

    const revised = randomUUID();
    await admin.query(
      `INSERT INTO finnor_os.document_versions(id,tenant_id,document_id,version_ordinal,origin,format,media_type,byte_sha256,size_bytes,created_by)
       VALUES($1,$2,$3,2,'finnor_generated','docx','application/vnd.openxmlformats-officedocument.wordprocessingml.document',$4,100,$5)`,
      [revised, tenantA, memoDocumentId, "b".repeat(64), ownerA],
    );
    await admin.query(
      `INSERT INTO finnor_os.document_version_heads(tenant_id,document_id,kind,head_key,version_id)
       VALUES($1,$2,'current','default',$3)
       ON CONFLICT (tenant_id,document_id,kind,head_key) DO UPDATE SET version_id=EXCLUDED.version_id`,
      [tenantA, memoDocumentId, revised],
    );
    try {
      const after = await votingBasis(fixture);
      expect(after.caseVersion).toBe(Number(dissent.case.version));
      expect(after.workspace.packetRevision?.blockedReasons).toContain(`ARTIFACT_VERSION_CHANGED:${fixture.memoId}`);
      expect(after.workspace.packetRevision?.changedSections).toEqual(["artifacts", "eligibility"]);
      expect(after.workspace.artifacts.memo?.currentHeadVersionId).toBe(revised);
      expect(after.workspace.controls).toMatchObject({ readyForReview: true, prepareDecisionProposal: false });
      expect(after.workspace.controlBlockers.prepareDecisionProposal).toContain(`ARTIFACT_VERSION_CHANGED:${fixture.memoId}`);
      expect(after.workspace.votes).toEqual([expect.objectContaining({ id: first.vote.id, packetRevisionId: expectedPacketRevision })]);
      expect(after.workspace.readiness.aggregation?.counts.approve).toBe(0);
      await expect(recordIcVoteExact(context(tenantA, members[1]!), { ...voteInput, idempotencyKey: randomUUID() }))
        .rejects.toMatchObject({ code: "IC_PACKET_REVISION_CONFLICT" });
      await expect(prepareIcDecisionProposalExact(ctxA, {
        icCaseId: fixture.icCaseId, expectedCaseVersion: after.caseVersion, expectedVoteSetVersion: after.voteSetVersion,
        expectedPacketRevision: after.workspace.packetRevision!.id, idempotencyKey: randomUUID(),
      })).rejects.toMatchObject({ code: "IC_PACKET_REVISION_CONFLICT" });

      const renew = { icCaseId: fixture.icCaseId, expectedVersion: after.caseVersion, expectedPacketRevision: after.workspace.packetRevision!.id };
      await expect(markIcReadyForReviewExact(ctxA, { ...renew, expectedPacketRevision }))
        .rejects.toMatchObject({ code: "IC_PACKET_REVISION_CONFLICT" });
      await expect(markIcReadyForReviewExact(ctxA, { ...renew, expectedVersion: before.caseVersion }))
        .rejects.toMatchObject({ code: "IC_STALE_PRECONDITION" });
      const review = await markIcReadyForReviewExact(ctxA, renew);
      expect(review.row).toMatchObject({ state: "READY_FOR_REVIEW", currentRecommendationId: null, votingOpenReceiptId: null, votingBasisVersion: null });
      const selected = await selectIcMemoVersion(ctxA, {
        icCaseId: fixture.icCaseId, expectedCaseVersion: Number(review.row.version),
        artifactRole: "MEMO", documentId: memoDocumentId, documentVersionId: revised,
        evidenceCutoffAt: new Date(Date.now() - 1_000).toISOString(), sourceCompleteness: "COMPLETE", idempotencyKey: randomUUID(),
      });
      const recommendation = await createIcRecommendation(ctxA, {
        icCaseId: fixture.icCaseId, expectedCaseVersion: Number(selected.case.version), outcome: "INVEST",
        rationale: "Reassessed on the revised memo.", idempotencyKey: randomUUID(),
      });
      const ready = await markIcReadyForVote(ctxA, { icCaseId: fixture.icCaseId, expectedVersion: Number(recommendation.case.version) });
      const reopened = await openIcVoting(ctxA, {
        icCaseId: fixture.icCaseId, expectedCaseVersion: Number(ready.row.version),
        recommendationId: idOf(recommendation.recommendation), memoId: idOf(selected.memo), underwritingRunId: fixture.runId,
        idempotencyKey: randomUUID(),
      });
      const newRound = await votingBasis(fixture);
      expect(reopened.receiptId).not.toBe(before.workspace.case.votingOpenReceiptId);
      expect(newRound.workspace.packetRevision?.openedRevisionId).toBe(newRound.workspace.packetRevision?.id);
      expect(newRound.workspace.packetRevision?.id).not.toBe(expectedPacketRevision);
      expect(newRound.workspace.readiness.aggregation?.counts.approve).toBe(0);
      const second = await recordIcVoteExact(context(tenantA, members[0]!), {
        ...voteInput, expectedPacketRevision: newRound.workspace.packetRevision!.id, expectedVotingBasisVersion: newRound.votingBasisVersion,
        recommendationId: idOf(recommendation.recommendation), memoId: idOf(selected.memo), idempotencyKey: randomUUID(),
      });
      const voted = await votingBasis(fixture);
      expect(voted.workspace.votes).toEqual(expect.arrayContaining([
        expect.objectContaining({ id: first.vote.id, packetRevisionId: expectedPacketRevision }),
        expect.objectContaining({ id: second.vote.id, packetRevisionId: newRound.workspace.packetRevision!.id }),
      ]));
      expect(voted.workspace.dissents).toEqual([expect.objectContaining({
        id: dissent.dissent.id, voteId: first.vote.id,
        memoId: fixture.memoId, recommendationId: fixture.recommendationId,
        sources: [expect.objectContaining({ id: dissent.sourceLinks[0]!.id })],
      })]);
      expect(voted.workspace.currentRecommendation?.id).toBe(recommendation.recommendation.id);
      expect(voted.workspace.readiness.aggregation?.effectiveVotes.map((vote) => vote.id)).toEqual([second.vote.id]);
    } finally {
      await admin.query("UPDATE finnor_os.document_version_heads SET version_id=$3 WHERE tenant_id=$1 AND document_id=$2 AND kind='current' AND head_key='default'",
        [tenantA, memoDocumentId, memoVersionId]);
    }
  }, 120_000);

  it("keeps a same-case world citation stable across opening voting and casting a vote", async () => {
    const fixture = await buildRaceFixture({ stage: "READY_FOR_VOTE" });
    const before = await votingBasis(fixture);
    const recommendation = await createIcRecommendation(ctxA, {
      icCaseId: fixture.icCaseId, expectedCaseVersion: before.caseVersion, outcome: "INVEST",
      rationale: "References the case record at citation time.",
      sources: [{ source: { kind: "P1_WORLD", entityType: "pe_ic_case", entityId: fixture.icCaseId },
        relationship: "REFERENCES", idempotencyKey: randomUUID() }],
      idempotencyKey: randomUUID(),
    });
    const ready = await markIcReadyForVote(ctxA, { icCaseId: fixture.icCaseId, expectedVersion: Number(recommendation.case.version) });
    const packet = (await votingBasis(fixture)).workspace.packetRevision!;
    const basis = { icCaseId: fixture.icCaseId, recommendationId: idOf(recommendation.recommendation),
      memoId: fixture.memoId, underwritingRunId: fixture.runId, expectedPacketRevision: packet.id };
    const opened = await openIcVotingExact(ctxA, { ...basis, expectedCaseVersion: Number(ready.row.version), idempotencyKey: randomUUID() });
    const vote = await recordIcVoteExact(context(tenantA, members[0]!), {
      ...basis, expectedVotingBasisVersion: Number(opened.case.votingBasisVersion), choice: "APPROVE", idempotencyKey: randomUUID(),
    });
    expect(vote.vote.packetRevisionId).toBe(packet.id);
    expect((await votingBasis(fixture)).workspace.packetRevision).toMatchObject({ id: packet.id, blockedReasons: [] });
  }, 120_000);

  it("retains expired question evidence without blocking voting after a governed waiver", async () => {
    const fixture = await buildRaceFixture({ stage: "READY_FOR_VOTE", answeredOptionalQuestion: true });
    const questionId = fixture.questionId!;
    const expired = await attachIcQuestionSource(ctxA, {
      icCaseId: fixture.icCaseId, questionId, expectedQuestionVersion: fixture.questionVersion!,
      link: { source: { kind: "UNDERWRITING_RUN", underwritingRunId: fixture.runId }, relationship: "REFERENCES",
        expiresAt: new Date(Date.now() - 1_000).toISOString(), idempotencyKey: randomUUID() },
    });
    const blocker = `SOURCE_EXPIRED:${expired.link.id}`;
    expect((await votingBasis(fixture)).workspace.packetRevision?.blockedReasons).toContain(blocker);
    await waiveIcQuestion(ctxA, {
      icCaseId: fixture.icCaseId, questionId, expectedQuestionVersion: Number(expired.question.version),
      reason: "Proceed without relying on this clarification.", idempotencyKey: randomUUID(),
    });
    const reviewed = await votingBasis(fixture);
    expect(reviewed.workspace.packetRevision?.blockedReasons).not.toContain(blocker);
    expect(reviewed.workspace.questions.find((question) => question.id === questionId)).toMatchObject({
      state: "WAIVED", sources: expect.arrayContaining([expect.objectContaining({ id: expired.link.id })]),
    });
    await expect(openIcVotingExact(ctxA, {
      icCaseId: fixture.icCaseId, recommendationId: fixture.recommendationId, memoId: fixture.memoId,
      underwritingRunId: fixture.runId, expectedCaseVersion: reviewed.caseVersion,
      expectedPacketRevision: reviewed.workspace.packetRevision!.id, idempotencyKey: randomUUID(),
    })).resolves.toMatchObject({ case: { state: "VOTING" } });
  }, 120_000);

  it("blocks expired condition verification until the same condition is re-verified, even at 50 conditions", async () => {
    const fixture = await buildRaceFixture({ stage: "CONDITIONS_PENDING" });
    const before = await votingBasis(fixture);
    const conditionInput = {
      icCaseId: fixture.icCaseId, conditionType: "PRE_DECISION" as const,
      title: "Reverify downside liquidity", description: "Verification is time-limited.",
      ownerEmployeeId: ownerA, required: true, evidenceRequired: true,
    };
    const created = await createIcCondition(ctxA, {
      ...conditionInput, expectedCaseVersion: before.caseVersion, idempotencyKey: randomUUID(),
    });
    const conditionId = idOf(created.condition);
    const active = await activateIcCondition(ctxA, { icCaseId: fixture.icCaseId, conditionId, expectedConditionVersion: 1 });
    const satisfaction = { icCaseId: fixture.icCaseId, conditionId, expectedConditionVersion: Number(active.row.version) };
    const owner = { partyType: "employee" as const, partyId: ownerA };
    const workstream = await createWorkstream(ctxA, { dealId: fixture.dealId, kind: "financing", name: "Liquidity review", owner });
    const risk = await createDealRisk(ctxA, {
      dealId: fixture.dealId, workstreamId: idOf(workstream.row), statement: "Downside liquidity is below target.", severity: "high", owner,
    });
    const dealRiskId = idOf(risk.row);
    const mitigating = await startMitigatingDealRisk(ctxA, { dealRiskId, expectedVersion: Number(risk.row.version), response: "Monitor committed liquidity." });
    const verification = { source: { kind: "PE_RISK" as const, riskId: dealRiskId },
      relationship: "VERIFIES" as const, idempotencyKey: randomUUID() };
    await expect(satisfyIcCondition(ctxA, {
      ...satisfaction, verification: { ...verification, expiresAt: new Date(Date.now() - 1_000).toISOString() },
    })).rejects.toMatchObject({ code: "IC_CONDITION_VERIFICATION_BLOCKED" });
    expect((await votingBasis(fixture)).workspace.conditions).toContainEqual(expect.objectContaining({ id: conditionId, state: "ACTIVE", sources: [] }));

    let caseVersion = (await votingBasis(fixture)).caseVersion;
    for (let index = 1; index < 50; index++) {
      const other = await createIcCondition(ctxA, {
        ...conditionInput, title: `Optional condition ${index}`, required: false,
        expectedCaseVersion: caseVersion, idempotencyKey: randomUUID(),
      });
      caseVersion = Number(other.case.version);
    }

    const { expiresAt } = (await admin.query<{ expiresAt: Date }>('SELECT clock_timestamp() + interval \'5 seconds\' AS "expiresAt"')).rows[0]!;
    const first = await satisfyIcCondition(ctxA, { ...satisfaction, verification: { ...verification, expiresAt: expiresAt.toISOString() } });
    const satisfied = await votingBasis(fixture);
    const prepare = { icCaseId: fixture.icCaseId, expectedCaseVersion: satisfied.caseVersion,
      expectedVoteSetVersion: satisfied.voteSetVersion, expectedPacketRevision: satisfied.workspace.packetRevision!.id };
    const proposal = await prepareIcDecisionProposalExact(ctxA, { ...prepare, idempotencyKey: randomUUID() });
    expect(proposal.aggregation.process.status).toBe("PROCESS_ELIGIBLE");
    const refresh = {
      ...satisfaction, expectedConditionVersion: Number(first.condition.version),
      verification: { ...verification, idempotencyKey: randomUUID() },
    };
    await expect(satisfyIcCondition(ctxA, refresh)).rejects.toMatchObject({ code: "IC_CONDITION_VERIFICATION_BLOCKED" });
    await admin.query("SELECT pg_sleep(GREATEST(0, EXTRACT(EPOCH FROM ($1::timestamptz-clock_timestamp()))))", [expiresAt.toISOString()]);

    const blocker = `CONDITION_VERIFICATION_EXPIRED:${conditionId}`;
    expect((await getIcWorkspace(ctxA, { icCaseId: fixture.icCaseId })).readiness.aggregation?.process.blockers).toContain(blocker);
    const finalize = {
      icCaseId: fixture.icCaseId, expectedCaseVersion: satisfied.caseVersion, expectedPacketRevision: prepare.expectedPacketRevision,
      decisionProposalId: idOf(proposal.proposal), title: "Finalize with current verification", rationale: "The required condition must be verified.",
      idempotencyKey: randomUUID(),
    };
    await expect(finalizeIcDecisionExact(ctxA, finalize))
      .rejects.toMatchObject({ code: "IC_CONDITION_VERIFICATION_BLOCKED", details: { blockers: [blocker] } });
    const blocked = await prepareIcDecisionProposalExact(ctxA, { ...prepare, idempotencyKey: randomUUID() });
    expect(blocked.aggregation.process.blockers).toContain(blocker);
    await expect(supersedeIcCondition(ctxA, refresh)).rejects.toMatchObject({ code: "IC_CONDITION_VERIFICATION_BLOCKED" });
    await expect(satisfyIcCondition(ctxA, { ...refresh, expectedConditionVersion: satisfaction.expectedConditionVersion }))
      .rejects.toMatchObject({ code: "IC_STALE_PRECONDITION" });
    await resolveDealRisk(ctxA, { dealRiskId, expectedVersion: Number(mitigating.row.version), response: "Committed liquidity now covers the downside." });
    await expect(satisfyIcCondition(ctxA, { ...refresh, verification: { ...refresh.verification, expiresAt: expiresAt.toISOString() } }))
      .rejects.toMatchObject({ code: "IC_CONDITION_VERIFICATION_BLOCKED" });
    const renewed = await satisfyIcCondition(ctxA, refresh);
    expect(renewed.condition).toMatchObject({ id: conditionId, state: "SATISFIED", required: true, version: refresh.expectedConditionVersion + 1 });
    await expect(satisfyIcCondition(ctxA, refresh)).resolves.toMatchObject({ idempotent: true, sourceLink: { id: renewed.sourceLink.id } });

    const recovered = await votingBasis(fixture);
    expect(recovered.workspace.conditions).toHaveLength(50);
    expect(recovered.workspace.conditions).toContainEqual(expect.objectContaining({
      id: conditionId, sources: expect.arrayContaining([expect.objectContaining({ id: first.sourceLink.id }), expect.objectContaining({ id: renewed.sourceLink.id })]),
    }));
    const currentProposal = await prepareIcDecisionProposalExact(ctxA, {
      ...prepare, expectedCaseVersion: recovered.caseVersion, expectedVoteSetVersion: recovered.voteSetVersion, idempotencyKey: randomUUID(),
    });
    expect(currentProposal.aggregation.process.status).toBe("PROCESS_ELIGIBLE");
    await expect(finalizeIcDecisionExact(ctxA, {
      ...finalize, expectedCaseVersion: recovered.caseVersion, decisionProposalId: idOf(currentProposal.proposal), idempotencyKey: randomUUID(),
    })).resolves.toMatchObject({ case: { state: "DECIDED" }, decision: { state: "final" } });
  }, 120_000);

  it("does not open a current packet with expired recommendation evidence", async () => {
    const fixture = await buildRaceFixture({ stage: "READY_FOR_VOTE" });
    const before = await votingBasis(fixture);
    const recommendation = await createIcRecommendation(ctxA, {
      icCaseId: fixture.icCaseId, expectedCaseVersion: before.caseVersion, outcome: "INVEST",
      rationale: "This evidence is no longer eligible for a committee vote.",
      sources: [{ source: { kind: "UNDERWRITING_RUN", underwritingRunId: fixture.runId }, relationship: "SUPPORTS",
        expiresAt: new Date(Date.now() - 1_000).toISOString(), idempotencyKey: randomUUID() }],
      idempotencyKey: randomUUID(),
    });
    const after = await votingBasis(fixture);
    expect(after.workspace.packetRevision?.blockedReasons).toContain(`SOURCE_EXPIRED:${recommendation.sourceLinks[0]!.id}`);
    await expect(markIcReadyForVoteExact(ctxA, {
      icCaseId: fixture.icCaseId, expectedVersion: after.caseVersion,
      expectedPacketRevision: after.workspace.packetRevision!.id,
    })).rejects.toMatchObject({ code: "IC_PACKET_REVISION_CONFLICT" });
    expect((await votingBasis(fixture)).workspace.votes).toHaveLength(0);
  }, 120_000);

  it("races Question resolution against opening voting and retains both truths when ordered safely", async () => {
    const fixture = await buildRaceFixture({ stage: "READY_FOR_VOTE", answeredOptionalQuestion: true });
    const before = await getIcWorkspace(ctxA, { icCaseId: fixture.icCaseId });
    const results = await Promise.allSettled([
      resolveIcQuestion(ctxA, {
        icCaseId: fixture.icCaseId, questionId: fixture.questionId!, expectedQuestionVersion: fixture.questionVersion!,
      }),
      openIcVoting(ctxA, {
        icCaseId: fixture.icCaseId, expectedCaseVersion: Number(before.case.version),
        recommendationId: fixture.recommendationId, memoId: fixture.memoId, underwritingRunId: fixture.runId,
        idempotencyKey: `p5-question-open-race-${randomUUID()}`,
      }),
    ]);
    expect(results.some((result) => result.status === "fulfilled")).toBe(true);
    const after = await getIcWorkspace(ctxA, { icCaseId: fixture.icCaseId });
    expect(after.questions.find((question) => question.id === fixture.questionId)?.state).toBe("RESOLVED");
    expect(["READY_FOR_VOTE", "VOTING"]).toContain(after.case.state);
    expect(after.votes).toHaveLength(0);
    expect(after.case.finalDecisionId).toBeNull();
  }, 120_000);

  it("races Condition creation against Decision finalization", async () => {
    const fixture = await buildRaceFixture({ stage: "CONDITIONS_PENDING" });
    const before = await getIcWorkspace(ctxA, { icCaseId: fixture.icCaseId });
    const expected = Number(before.case.version);
    const results = await Promise.allSettled([
      createIcCondition(ctxA, {
        id: randomUUID(), icCaseId: fixture.icCaseId, expectedCaseVersion: expected,
        sourceRecommendationId: fixture.recommendationId, conditionType: "MONITORING",
        title: "Race-created monitoring Condition", description: "Must not disappear across finalization.",
        ownerEmployeeId: ownerA, required: false, evidenceRequired: false,
        idempotencyKey: `p5-condition-final-race-${randomUUID()}`,
      }),
      finalizeIcDecision(ctxA, {
        icCaseId: fixture.icCaseId, decisionProposalId: fixture.proposalId!, expectedCaseVersion: expected,
        title: "P5 condition race Decision", rationale: "Only one coherent side of the race may commit.",
        idempotencyKey: `p5-condition-final-race-final-${randomUUID()}`,
      }),
    ]);
    expect(results.filter((result) => result.status === "fulfilled")).toHaveLength(1);
    const after = await getIcWorkspace(ctxA, { icCaseId: fixture.icCaseId });
    if (results[0]!.status === "fulfilled") {
      expect(after.case.state).toBe("CONDITIONS_PENDING");
      expect(after.conditions).toHaveLength(1);
      expect(after.decision).toBeNull();
    } else {
      expect(after.case.state).toBe("DECIDED");
      expect(after.conditions).toHaveLength(0);
      expect(after.decision).not.toBeNull();
    }
  }, 120_000);

  it("converges two simultaneous identical finalization requests to one P1 Decision", async () => {
    const fixture = await buildRaceFixture({ stage: "CONDITIONS_PENDING" });
    const before = await getIcWorkspace(ctxA, { icCaseId: fixture.icCaseId });
    const request = {
      icCaseId: fixture.icCaseId, decisionProposalId: fixture.proposalId!,
      expectedCaseVersion: Number(before.case.version), title: "P5 concurrent finalization Decision",
      rationale: "Two requests share one exact finalization identity.", idempotencyKey: `p5-double-final-${randomUUID()}`,
    };
    const results = await Promise.all([finalizeIcDecision(ctxA, request), finalizeIcDecision(ctxA, request)]);
    expect(results.filter((result) => result.idempotent)).toHaveLength(1);
    expect(new Set(results.map((result) => idOf(result.decision))).size).toBe(1);
    const count = await admin.query<{ count: number }>(
      "SELECT count(*)::int count FROM finnor_os.pe_ic_decision_links WHERE tenant_id=$1 AND ic_case_id=$2",
      [tenantA, fixture.icCaseId],
    );
    expect(count.rows[0]!.count).toBe(1);
  }, 120_000);

  it("races P1 Decision supersession against an authenticated Decision read", async () => {
    const reconsideration = await buildRaceFixture({
      stage: "CONDITIONS_PENDING", outcome: "DECLINE",
      existingRoot: { dealId, investmentCaseId, runId, reconsidersDecisionId: finalDecisionId },
    });
    const before = await getIcWorkspace(ctxA, { icCaseId: reconsideration.icCaseId });
    const finalization = finalizeIcDecision(ctxA, {
      icCaseId: reconsideration.icCaseId, decisionProposalId: reconsideration.proposalId!,
      expectedCaseVersion: Number(before.case.version), title: "P5 reconsidered IC Decision",
      rationale: "Supersede the prior P1 Decision through the governed reconsideration path.",
      idempotencyKey: `p5-supersede-read-race-${randomUUID()}`,
    });
    const [, racingRead] = await Promise.all([
      finalization,
      getIcWorkspace(ctxA, { icCaseId }),
    ]);
    expect(["DECIDED", "SUPERSEDED"]).toContain(racingRead.case.state);
    const oldAfter = await getIcWorkspace(ctxA, { icCaseId });
    const replacementAfter = await getIcWorkspace(ctxA, { icCaseId: reconsideration.icCaseId });
    expect(oldAfter.case.state).toBe("SUPERSEDED");
    expect(oldAfter.decision?.state).toBe("superseded");
    expect(replacementAfter.case.state).toBe("DECIDED");
    expect(replacementAfter.decision?.supersedesDecisionId).toBe(finalDecisionId);
  }, 120_000);

  it("crash/replay: after ICCase row before BusinessEvent converges to one case, event, and Work link", async () => {
    const crashCaseId = randomUUID();
    const idempotencyKey = `p5-crash-case-${randomUUID()}`;
    const request = {
      id: crashCaseId, dealId, investmentCaseId, committeeConfigVersionId: configId,
      primaryUnderwritingRunId: runId, workId, idempotencyKey,
    };
    await crashOnce({
      table: "pe_ic_cases", event: "INSERT", order: "before_business_event",
      predicates: [{ path: ["id"], value: crashCaseId }], label: "after_ic_case_row_before_event",
    }, () => createIcCase(ctxA, request));
    const rolledBack = await admin.query<{ cases: number; events: number; links: number }>(
      `SELECT
        (SELECT count(*)::int FROM finnor_os.pe_ic_cases WHERE tenant_id=$1 AND id=$2) cases,
        (SELECT count(*)::int FROM finnor_os.business_events WHERE tenant_id=$1 AND entity_id=$2) events,
        (SELECT count(*)::int FROM finnor_os.work_entity_links WHERE tenant_id=$1 AND entity_id=$2) links`,
      [tenantA, crashCaseId],
    );
    expect(rolledBack.rows[0]).toEqual({ cases: 0, events: 0, links: 0 });

    const replay = await createIcCase(ctxA, request);
    expect(idOf(replay.row as Record<string, unknown>)).toBe(crashCaseId);
    const converged = await admin.query<{ cases: number; events: number; links: number }>(
      `SELECT
        (SELECT count(*)::int FROM finnor_os.pe_ic_cases WHERE tenant_id=$1 AND id=$2) cases,
        (SELECT count(*)::int FROM finnor_os.business_events WHERE tenant_id=$1 AND entity_id=$2 AND event_type='ic_case_opened') events,
        (SELECT count(*)::int FROM finnor_os.work_entity_links WHERE tenant_id=$1 AND work_id=$3 AND entity_type='pe_ic_case' AND entity_id=$2) links`,
      [tenantA, crashCaseId, workId],
    );
    expect(converged.rows[0]).toEqual({ cases: 1, events: 1, links: 1 });
    await withdrawIcCase(ctxA, { icCaseId: crashCaseId, expectedVersion: 1 });
  }, 120_000);

  it("crash/replay: after Question create before Core Work link converges without an orphan", async () => {
    const fixtureCase = await createIcCase(ctxA, {
      id: randomUUID(), dealId, investmentCaseId, committeeConfigVersionId: configId,
      primaryUnderwritingRunId: runId, idempotencyKey: `p5-crash-question-case-${randomUUID()}`,
    });
    const fixtureCaseId = idOf(fixtureCase.row as Record<string, unknown>);
    await beginIcPreparation(ctxA, { icCaseId: fixtureCaseId, expectedVersion: 1 });
    const questionId = randomUUID();
    const request = {
      id: questionId, icCaseId: fixtureCaseId, expectedCaseVersion: 2,
      question: "Crash-injected Question must remain atomically linked to Core Work.",
      requiredBeforeVote: true, requiredBeforeDecision: true, workId,
      idempotencyKey: `p5-crash-question-${randomUUID()}`,
    };
    await crashOnce({
      table: "pe_ic_questions", event: "INSERT", order: "after_business_event",
      predicates: [{ path: ["id"], value: questionId }], label: "after_question_before_work_link",
    }, () => createIcQuestion(ctxA, request));
    expect((await admin.query("SELECT id FROM finnor_os.pe_ic_questions WHERE tenant_id=$1 AND id=$2", [tenantA, questionId])).rows).toHaveLength(0);

    await createIcQuestion(ctxA, request);
    const converged = await admin.query<{ questions: number; links: number; events: number }>(
      `SELECT
        (SELECT count(*)::int FROM finnor_os.pe_ic_questions WHERE tenant_id=$1 AND id=$2) questions,
        (SELECT count(*)::int FROM finnor_os.work_entity_links WHERE tenant_id=$1 AND work_id=$3 AND entity_type='pe_ic_question' AND entity_id=$2) links,
        (SELECT count(*)::int FROM finnor_os.business_events WHERE tenant_id=$1 AND entity_id=$2 AND event_type='ic_question_opened') events`,
      [tenantA, questionId, workId],
    );
    expect(converged.rows[0]).toEqual({ questions: 1, links: 1, events: 1 });
  }, 120_000);

  it("crash/replay: after Recommendation create before exact P3 ArtifactAnchor link converges atomically", async () => {
    const fixture = await buildRaceFixture({ stage: "READY_FOR_VOTE" });
    const before = await getIcWorkspace(ctxA, { icCaseId: fixture.icCaseId });
    const recommendationId = randomUUID();
    const sourceKey = `p5-crash-rec-anchor-${randomUUID()}`;
    const request = {
      id: recommendationId, icCaseId: fixture.icCaseId, expectedCaseVersion: Number(before.case.version),
      outcome: "DECLINE" as const, rationale: "Crash-injected revision pins one exact P3 memo anchor.",
      memoId: fixture.memoId, underwritingRunId: fixture.runId,
      sources: [{
        source: {
          kind: "ARTIFACT_ANCHOR" as const, documentId: memoDocumentId, documentVersionId: memoVersionId,
          anchorId: memoAnchorId, anchorHash: memoAnchorHash,
        },
        relationship: "SUPPORTS" as const, idempotencyKey: sourceKey,
      }],
      idempotencyKey: `p5-crash-rec-${randomUUID()}`,
    };
    await crashOnce({
      table: "pe_ic_recommendations", event: "INSERT", order: "after_business_event",
      predicates: [{ path: ["id"], value: recommendationId }], label: "after_recommendation_before_artifact_link",
    }, () => createIcRecommendation(ctxA, request));
    expect((await admin.query("SELECT id FROM finnor_os.pe_ic_recommendations WHERE tenant_id=$1 AND id=$2", [tenantA, recommendationId])).rows).toHaveLength(0);

    const replay = await createIcRecommendation(ctxA, request);
    expect(replay.sourceLinks).toHaveLength(1);
    const converged = await admin.query<{ recommendations: number; anchors: number }>(
      `SELECT
        (SELECT count(*)::int FROM finnor_os.pe_ic_recommendations WHERE tenant_id=$1 AND id=$2) recommendations,
        (SELECT count(*)::int FROM finnor_os.pe_ic_source_links
          WHERE tenant_id=$1 AND owner_kind='RECOMMENDATION' AND owner_id=$2
            AND source_kind='ARTIFACT_ANCHOR' AND document_version_id=$3 AND anchor_id=$4 AND anchor_hash=$5) anchors`,
      [tenantA, recommendationId, memoVersionId, memoAnchorId, memoAnchorHash],
    );
    expect(converged.rows[0]).toEqual({ recommendations: 1, anchors: 1 });
  }, 120_000);

  it("crash/replay: after Vote insert before response converges to one immutable effective Vote", async () => {
    const fixture = await buildRaceFixture({ stage: "VOTING" });
    const before = await votingBasis(fixture);
    const voteId = randomUUID();
    const request = {
      id: voteId, icCaseId: fixture.icCaseId, recommendationId: fixture.recommendationId,
      memoId: fixture.memoId, underwritingRunId: fixture.runId,
      expectedVotingBasisVersion: before.votingBasisVersion, choice: "APPROVE" as const,
      rationale: "Crash-safe exact Vote.", idempotencyKey: `p5-crash-vote-${randomUUID()}`,
    };
    await crashOnce({
      table: "pe_ic_votes", event: "INSERT", order: "after_business_event",
      predicates: [{ path: ["id"], value: voteId }], label: "after_vote_before_response",
    }, () => recordIcVote(ctxA, request));
    const rolledBack = await votingBasis(fixture);
    expect(rolledBack.workspace.votes).toHaveLength(0);
    expect(rolledBack.voteSetVersion).toBe(before.voteSetVersion);

    const replay = await recordIcVote(ctxA, request);
    expect(idOf(replay.vote)).toBe(voteId);
    const converged = await votingBasis(fixture);
    expect(converged.workspace.votes).toHaveLength(1);
    expect(converged.voteSetVersion).toBe(before.voteSetVersion + 1);
  }, 120_000);

  it("crash/replay: after voting snapshot before status update retains VOTING then converges once", async () => {
    const fixture = await buildRaceFixture({ stage: "VOTING" });
    let basis = await votingBasis(fixture);
    await Promise.all(members.slice(0, 11).map((employeeId) => recordIcVote(context(tenantA, employeeId), {
      id: randomUUID(), icCaseId: fixture.icCaseId, recommendationId: fixture.recommendationId,
      memoId: fixture.memoId, underwritingRunId: fixture.runId, expectedVotingBasisVersion: basis.votingBasisVersion,
      choice: "APPROVE", idempotencyKey: `p5-crash-close-seed-${fixture.icCaseId}-${employeeId}`,
    })));
    basis = await votingBasis(fixture);
    const idempotencyKey = `p5-crash-close-${randomUUID()}`;
    const request = {
      icCaseId: fixture.icCaseId, expectedCaseVersion: basis.caseVersion,
      expectedVoteSetVersion: basis.voteSetVersion, idempotencyKey,
    };
    await crashOnce({
      table: "decision_receipts", event: "INSERT", order: "after_business_event",
      predicates: [
        { path: ["tenant_id"], value: tenantA },
        { path: ["proposed_action", "action"], value: "close_ic_voting" },
        { path: ["proposed_action", "icCaseId"], value: fixture.icCaseId },
      ],
      label: "after_voting_snapshot_before_status_update",
    }, () => closeIcVoting(ctxA, request));
    const rolledBack = await getIcWorkspace(ctxA, { icCaseId: fixture.icCaseId });
    expect(rolledBack.case.state).toBe("VOTING");
    expect(rolledBack.decisionProposal).toBeNull();

    const replay = await closeIcVoting(ctxA, request);
    expect(replay.case.state).toBe("CONDITIONS_PENDING");
    const converged = await admin.query<{ proposals: number; receipts: number }>(
      `SELECT
        (SELECT count(*)::int FROM finnor_os.pe_ic_decision_proposals WHERE tenant_id=$1 AND ic_case_id=$2::uuid) proposals,
        (SELECT count(*)::int FROM finnor_os.decision_receipts
          WHERE tenant_id=$1 AND proposed_action->>'action'='close_ic_voting'
            AND proposed_action->>'icCaseId'=$2::text AND proposed_action->>'idempotencyKey'=$3::text) receipts`,
      [tenantA, fixture.icCaseId, idempotencyKey],
    );
    expect(converged.rows[0]).toEqual({ proposals: 1, receipts: 1 });
  }, 120_000);

  it("crash/replay: after Condition transition before BusinessEvent restores prior state then converges", async () => {
    const fixture = await buildRaceFixture({ stage: "READY_FOR_VOTE" });
    const before = await getIcWorkspace(ctxA, { icCaseId: fixture.icCaseId });
    const created = await createIcCondition(ctxA, {
      id: randomUUID(), icCaseId: fixture.icCaseId, expectedCaseVersion: Number(before.case.version),
      sourceRecommendationId: fixture.recommendationId, conditionType: "MONITORING",
      title: "Crash-safe monitoring Condition", description: "Transition and event must commit together.",
      ownerEmployeeId: ownerA, required: false, evidenceRequired: false,
      idempotencyKey: `p5-crash-condition-${randomUUID()}`,
    });
    const conditionId = idOf(created.condition);
    const request = { icCaseId: fixture.icCaseId, conditionId, expectedConditionVersion: 1 };
    await crashOnce({
      table: "pe_ic_conditions", event: "UPDATE", order: "before_business_event",
      predicates: [{ path: ["id"], value: conditionId }, { path: ["state"], value: "ACTIVE" }],
      label: "after_condition_transition_before_event",
    }, () => activateIcCondition(ctxA, request));
    expect((await admin.query<{ state: string }>(
      "SELECT state FROM finnor_os.pe_ic_conditions WHERE tenant_id=$1 AND id=$2", [tenantA, conditionId],
    )).rows[0]?.state).toBe("PROPOSED");

    await activateIcCondition(ctxA, request);
    const converged = await admin.query<{ state: string; version: number; events: number }>(
      `SELECT condition.state,condition.version,
         (SELECT count(*)::int FROM finnor_os.business_events event WHERE event.tenant_id=$1 AND event.entity_id=$2) events
       FROM finnor_os.pe_ic_conditions condition WHERE condition.tenant_id=$1 AND condition.id=$2`,
      [tenantA, conditionId],
    );
    expect(converged.rows[0]).toMatchObject({ state: "ACTIVE", version: 2, events: 2 });
  }, 120_000);

  it("crash/replay: after P1 recordDecision before P5 linkage rolls back and creates one canonical Decision", async () => {
    const fixture = await buildRaceFixture({ stage: "CONDITIONS_PENDING" });
    const before = await getIcWorkspace(ctxA, { icCaseId: fixture.icCaseId });
    const idempotencyKey = `p5-crash-after-record-decision-${randomUUID()}`;
    const request = {
      icCaseId: fixture.icCaseId, decisionProposalId: fixture.proposalId!,
      expectedCaseVersion: Number(before.case.version), title: "Crash-safe P1 Decision after recordDecision",
      rationale: "P1 Decision and P5 linkage remain one atomic finalization.", idempotencyKey,
    };
    await crashOnce({
      table: "pe_decisions", event: "INSERT", order: "after_business_event",
      predicates: [
        { path: ["tenant_id"], value: tenantA },
        { path: ["investment_case_id"], value: fixture.investmentCaseId },
        { path: ["decision_type"], value: "investment_committee" },
      ],
      label: "after_p1_record_before_p5_link",
    }, () => finalizeIcDecision(ctxA, request));
    expect((await admin.query(
      "SELECT id FROM finnor_os.pe_decisions WHERE tenant_id=$1 AND investment_case_id=$2 AND decision_type='investment_committee'",
      [tenantA, fixture.investmentCaseId],
    )).rows).toHaveLength(0);

    const replay = await finalizeIcDecision(ctxA, request);
    const converged = await admin.query<{ decisions: number; links: number }>(
      `SELECT
        (SELECT count(*)::int FROM finnor_os.pe_decisions WHERE tenant_id=$1 AND investment_case_id=$2 AND decision_type='investment_committee') decisions,
        (SELECT count(*)::int FROM finnor_os.pe_ic_decision_links WHERE tenant_id=$1 AND ic_case_id=$3) links`,
      [tenantA, fixture.investmentCaseId, fixture.icCaseId],
    );
    expect(replay.decision.state).toBe("final");
    expect(converged.rows[0]).toEqual({ decisions: 1, links: 1 });
  }, 120_000);

  it("crash/replay: after P1 finalizeDecision before response rolls back then converges with one Receipt", async () => {
    const fixture = await buildRaceFixture({ stage: "CONDITIONS_PENDING" });
    const before = await getIcWorkspace(ctxA, { icCaseId: fixture.icCaseId });
    const idempotencyKey = `p5-crash-after-finalize-decision-${randomUUID()}`;
    const request = {
      icCaseId: fixture.icCaseId, decisionProposalId: fixture.proposalId!,
      expectedCaseVersion: Number(before.case.version), title: "Crash-safe P1 finalized Decision",
      rationale: "Final state, Receipt, effect, and linkage converge after retry.", idempotencyKey,
    };
    await crashOnce({
      table: "pe_decisions", event: "UPDATE", order: "after_business_event",
      predicates: [
        { path: ["tenant_id"], value: tenantA },
        { path: ["investment_case_id"], value: fixture.investmentCaseId },
        { path: ["state"], value: "final" },
      ],
      label: "after_p1_finalize_before_response",
    }, () => finalizeIcDecision(ctxA, request));
    expect((await admin.query(
      "SELECT id FROM finnor_os.pe_decisions WHERE tenant_id=$1 AND investment_case_id=$2 AND decision_type='investment_committee'",
      [tenantA, fixture.investmentCaseId],
    )).rows).toHaveLength(0);

    const replay = await finalizeIcDecision(ctxA, request);
    const retried = await finalizeIcDecision(ctxA, request);
    expect(retried.idempotent).toBe(true);
    expect(idOf(retried.decision)).toBe(idOf(replay.decision));
    const receipts = await admin.query<{ count: number }>(
      `SELECT count(*)::int count FROM finnor_os.decision_receipts
        WHERE tenant_id=$1 AND proposed_action->>'action'='finalize_ic_decision'
          AND proposed_action->>'icCaseId'=$2 AND proposed_action->>'idempotencyKey'=$3`,
      [tenantA, fixture.icCaseId, idempotencyKey],
    );
    expect(receipts.rows[0]!.count).toBe(1);
  }, 120_000);

  it("crash/replay: after Core DecisionReceipt creation before completion leaves no partial proof", async () => {
    const fixture = await buildRaceFixture({ stage: "CONDITIONS_PENDING" });
    const before = await getIcWorkspace(ctxA, { icCaseId: fixture.icCaseId });
    const idempotencyKey = `p5-crash-after-receipt-${randomUUID()}`;
    const request = {
      icCaseId: fixture.icCaseId, decisionProposalId: fixture.proposalId!,
      expectedCaseVersion: Number(before.case.version), title: "Crash-safe Receipt boundary Decision",
      rationale: "A receipt cannot outlive a rolled-back canonical finalization.", idempotencyKey,
    };
    await crashOnce({
      table: "decision_receipts", event: "INSERT", order: "after_business_event",
      predicates: [
        { path: ["tenant_id"], value: tenantA },
        { path: ["proposed_action", "action"], value: "finalize_ic_decision" },
        { path: ["proposed_action", "icCaseId"], value: fixture.icCaseId },
      ],
      label: "after_receipt_before_completion",
    }, () => finalizeIcDecision(ctxA, request));
    const rolledBack = await admin.query<{ receipts: number; decisions: number; links: number }>(
      `SELECT
        (SELECT count(*)::int FROM finnor_os.decision_receipts
          WHERE tenant_id=$1 AND proposed_action->>'icCaseId'=$2::text AND proposed_action->>'idempotencyKey'=$3::text) receipts,
        (SELECT count(*)::int FROM finnor_os.pe_decisions WHERE tenant_id=$1 AND investment_case_id=$4 AND decision_type='investment_committee') decisions,
        (SELECT count(*)::int FROM finnor_os.pe_ic_decision_links WHERE tenant_id=$1 AND ic_case_id=$2::uuid) links`,
      [tenantA, fixture.icCaseId, idempotencyKey, fixture.investmentCaseId],
    );
    expect(rolledBack.rows[0]).toEqual({ receipts: 0, decisions: 0, links: 0 });

    await finalizeIcDecision(ctxA, request);
    const converged = await admin.query<{ receipts: number; decisions: number; links: number }>(
      `SELECT
        (SELECT count(*)::int FROM finnor_os.decision_receipts
          WHERE tenant_id=$1 AND proposed_action->>'icCaseId'=$2::text AND proposed_action->>'idempotencyKey'=$3::text) receipts,
        (SELECT count(*)::int FROM finnor_os.pe_decisions WHERE tenant_id=$1 AND investment_case_id=$4 AND decision_type='investment_committee') decisions,
        (SELECT count(*)::int FROM finnor_os.pe_ic_decision_links WHERE tenant_id=$1 AND ic_case_id=$2::uuid) links`,
      [tenantA, fixture.icCaseId, idempotencyKey, fixture.investmentCaseId],
    );
    expect(converged.rows[0]).toEqual({ receipts: 1, decisions: 1, links: 1 });
  }, 120_000);

  describe("measured P5 IC database performance and enforced limits", () => {
    interface BenchmarkMetrics {
      loadAggregateMs: number;
      openQuestionMs: number;
      concurrentVotes50Ms: number;
      closeVotingAggregate50Ms: number;
      decisionProposalMs: number;
      finalDecisionTransactionMs: number;
      loadDecisionProofMs: number;
      questions100Ms: number;
      conditions50Ms: number;
    }
    const guardrails: Readonly<BenchmarkMetrics> = Object.freeze({
      loadAggregateMs: 5_000,
      openQuestionMs: 2_000,
      concurrentVotes50Ms: 15_000,
      closeVotingAggregate50Ms: 5_000,
      decisionProposalMs: 5_000,
      finalDecisionTransactionMs: 5_000,
      loadDecisionProofMs: 5_000,
      questions100Ms: 30_000,
      conditions50Ms: 20_000,
    });
    let metrics: BenchmarkMetrics;
    let questionCount = 0;
    let conditionCount = 0;
    let finalDecisionCount = 0;

    beforeAll(async () => {
      const questionFixture = await buildRaceFixture({ stage: "READY_FOR_VOTE" });
      const questionBasis = await getIcWorkspace(ctxA, { icCaseId: questionFixture.icCaseId });
      const revised = await createIcRecommendation(ctxA, {
        id: randomUUID(), icCaseId: questionFixture.icCaseId,
        expectedCaseVersion: Number(questionBasis.case.version), outcome: "CONTINUE_DILIGENCE",
        rationale: "Open the measured Question phase without changing P3/P4 truth.",
        memoId: questionFixture.memoId, underwritingRunId: questionFixture.runId,
        idempotencyKey: `p5-benchmark-question-revision-${randomUUID()}`,
      });
      let expectedCaseVersion = Number(revised.case.version);
      const questionBatchStarted = performance.now();
      const firstQuestionStarted = performance.now();
      const firstQuestion = await createIcQuestion(ctxA, {
        id: randomUUID(), icCaseId: questionFixture.icCaseId, expectedCaseVersion,
        question: "Measured open Question 1", requiredBeforeVote: false, requiredBeforeDecision: false,
        idempotencyKey: `p5-benchmark-question-${questionFixture.icCaseId}-1`,
      });
      const openQuestionMs = performance.now() - firstQuestionStarted;
      expectedCaseVersion = Number(firstQuestion.case.version);
      for (let index = 2; index <= 100; index += 1) {
        const created = await createIcQuestion(ctxA, {
          id: randomUUID(), icCaseId: questionFixture.icCaseId, expectedCaseVersion,
          question: `Measured open Question ${index}`, requiredBeforeVote: false, requiredBeforeDecision: false,
          idempotencyKey: `p5-benchmark-question-${questionFixture.icCaseId}-${index}`,
        });
        expectedCaseVersion = Number(created.case.version);
      }
      const questions100Ms = performance.now() - questionBatchStarted;
      await expectRejected(() => createIcQuestion(ctxA, {
        id: randomUUID(), icCaseId: questionFixture.icCaseId, expectedCaseVersion,
        question: "Measured rejected Question 101", requiredBeforeVote: false, requiredBeforeDecision: false,
        idempotencyKey: `p5-benchmark-question-${questionFixture.icCaseId}-101`,
      }), /open Question limit exceeded \(100\)/i);
      questionCount = (await admin.query<{ count: number }>(
        "SELECT count(*)::int count FROM finnor_os.pe_ic_questions WHERE tenant_id=$1 AND ic_case_id=$2 AND state='OPEN'",
        [tenantA, questionFixture.icCaseId],
      )).rows[0]!.count;

      const conditionFixture = await buildRaceFixture({ stage: "READY_FOR_VOTE" });
      let conditionCaseVersion = Number((await getIcWorkspace(ctxA, { icCaseId: conditionFixture.icCaseId })).case.version);
      const conditionBatchStarted = performance.now();
      for (let index = 1; index <= 50; index += 1) {
        const created = await createIcCondition(ctxA, {
          id: randomUUID(), icCaseId: conditionFixture.icCaseId, expectedCaseVersion: conditionCaseVersion,
          sourceRecommendationId: conditionFixture.recommendationId, conditionType: "MONITORING",
          title: `Measured IC Condition ${index}`, description: "Bounded measured monitoring Condition.",
          ownerEmployeeId: ownerA, required: false, evidenceRequired: false,
          idempotencyKey: `p5-benchmark-condition-${conditionFixture.icCaseId}-${index}`,
        });
        conditionCaseVersion = Number(created.case.version);
      }
      const conditions50Ms = performance.now() - conditionBatchStarted;
      await expectRejected(() => createIcCondition(ctxA, {
        id: randomUUID(), icCaseId: conditionFixture.icCaseId, expectedCaseVersion: conditionCaseVersion,
        sourceRecommendationId: conditionFixture.recommendationId, conditionType: "MONITORING",
        title: "Measured rejected Condition 51", description: "Must exceed the active Condition ceiling.",
        ownerEmployeeId: ownerA, required: false, evidenceRequired: false,
        idempotencyKey: `p5-benchmark-condition-${conditionFixture.icCaseId}-51`,
      }), /active Condition limit exceeded \(50\)/i);
      conditionCount = (await admin.query<{ count: number }>(
        "SELECT count(*)::int count FROM finnor_os.pe_ic_conditions WHERE tenant_id=$1 AND ic_case_id=$2 AND state IN ('PROPOSED','ACTIVE')",
        [tenantA, conditionFixture.icCaseId],
      )).rows[0]!.count;

      const votingFixture = await buildRaceFixture({
        stage: "VOTING", committeeConfigVersionId: benchmarkConfigId,
      });
      let started = performance.now();
      await getIcWorkspace(ctxA, { icCaseId: votingFixture.icCaseId });
      const loadAggregateMs = performance.now() - started;
      const basis = await votingBasis(votingFixture);
      started = performance.now();
      await Promise.all(benchmarkMembers.map((employeeId) => recordIcVote(context(tenantA, employeeId), {
        id: randomUUID(), icCaseId: votingFixture.icCaseId, recommendationId: votingFixture.recommendationId,
        memoId: votingFixture.memoId, underwritingRunId: votingFixture.runId,
        expectedVotingBasisVersion: basis.votingBasisVersion, choice: "APPROVE",
        idempotencyKey: `p5-benchmark-vote-${votingFixture.icCaseId}-${employeeId}`,
      })));
      const concurrentVotes50Ms = performance.now() - started;
      const voted = await votingBasis(votingFixture);
      started = performance.now();
      await prepareIcDecisionProposal(ctxA, {
        id: randomUUID(), icCaseId: votingFixture.icCaseId,
        expectedCaseVersion: voted.caseVersion, expectedVoteSetVersion: voted.voteSetVersion,
        idempotencyKey: `p5-benchmark-proposal-${randomUUID()}`,
      });
      const decisionProposalMs = performance.now() - started;
      started = performance.now();
      const closed = await closeIcVoting(ctxA, {
        icCaseId: votingFixture.icCaseId,
        expectedCaseVersion: voted.caseVersion, expectedVoteSetVersion: voted.voteSetVersion,
        idempotencyKey: `p5-benchmark-close-${randomUUID()}`,
      });
      const closeVotingAggregate50Ms = performance.now() - started;
      expect(closed.aggregation.effectiveVotes).toHaveLength(50);
      started = performance.now();
      const finalized = await finalizeIcDecision(ctxA, {
        icCaseId: votingFixture.icCaseId, decisionProposalId: idOf(closed.proposal),
        expectedCaseVersion: Number(closed.case.version), title: "Measured 50-member P5 IC Decision",
        rationale: "Finalized from the measured exact 50-member pinned snapshot.",
        idempotencyKey: `p5-benchmark-final-${randomUUID()}`,
      });
      const finalDecisionTransactionMs = performance.now() - started;
      started = performance.now();
      const proof = await getIcWorkspace(ctxA, { icCaseId: votingFixture.icCaseId });
      const loadDecisionProofMs = performance.now() - started;
      expect(proof.decisionProof?.decisionReceiptId).toBe(finalized.receiptId);
      finalDecisionCount = (await admin.query<{ count: number }>(
        "SELECT count(*)::int count FROM finnor_os.pe_decisions WHERE tenant_id=$1 AND investment_case_id=$2 AND decision_type='investment_committee'",
        [tenantA, votingFixture.investmentCaseId],
      )).rows[0]!.count;

      metrics = {
        loadAggregateMs,
        openQuestionMs,
        concurrentVotes50Ms,
        closeVotingAggregate50Ms,
        decisionProposalMs,
        finalDecisionTransactionMs,
        loadDecisionProofMs,
        questions100Ms,
        conditions50Ms,
      };
      console.info("P5_IC_BENCHMARK " + JSON.stringify({ metrics, guardrails, observed: {
        eligibleVoters: 50, effectiveVotes: 50, openQuestions: questionCount,
        activeConditions: conditionCount, canonicalDecisions: finalDecisionCount,
      } }));
    }, 120_000);

    it("loads the exact IC aggregate inside the measured guardrail", () => {
      expect(metrics.loadAggregateMs).toBeLessThan(guardrails.loadAggregateMs);
    });

    it("opens one Question inside the measured guardrail", () => {
      expect(metrics.openQuestionMs).toBeLessThan(guardrails.openQuestionMs);
    });

    it("records fifty authenticated concurrent Votes inside the measured guardrail", () => {
      expect(metrics.concurrentVotes50Ms).toBeLessThan(guardrails.concurrentVotes50Ms);
    });

    it("closes and aggregates the exact fifty-member Vote set inside the measured guardrail", () => {
      expect(metrics.closeVotingAggregate50Ms).toBeLessThan(guardrails.closeVotingAggregate50Ms);
    });

    it("computes and persists an immutable DecisionProposal inside the measured guardrail", () => {
      expect(metrics.decisionProposalMs).toBeLessThan(guardrails.decisionProposalMs);
    });

    it("finalizes one canonical P1 Decision transaction inside the measured guardrail", () => {
      expect(metrics.finalDecisionTransactionMs).toBeLessThan(guardrails.finalDecisionTransactionMs);
      expect(finalDecisionCount).toBe(1);
    });

    it("loads the complete authenticated Decision proof inside the measured guardrail", () => {
      expect(metrics.loadDecisionProofMs).toBeLessThan(guardrails.loadDecisionProofMs);
    });

    it("enforces and measures the exact 100-Question and 50-active-Condition limits", () => {
      expect(questionCount).toBe(100);
      expect(conditionCount).toBe(50);
      expect(metrics.questions100Ms).toBeLessThan(guardrails.questions100Ms);
      expect(metrics.conditions50Ms).toBeLessThan(guardrails.conditions50Ms);
    });
  });
});

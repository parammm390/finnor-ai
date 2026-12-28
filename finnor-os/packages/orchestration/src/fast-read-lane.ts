import { operationalQueryPresentation, queryTitle } from "../../shared-types/src/operational-query-presentation";
import { dealReadSubject, parseDealTurn } from "../../shared-types/src/deal-turn";
import { workspaceHelp } from "../../shared-types/src/workspace-questions";
export { operationalQueryPresentation };
import { createHash } from "node:crypto";
import { performance } from "node:perf_hooks";
import { runDeterministicRead } from "@finnor/tools/provider-budget";
import { canonicalJson } from "@finnor/planning";
import {
  AnalysisQuerySchema,
  OPERATIONAL_QUERY_INTENTS,
  EconomicReadRequestSchema,
  OrganizationTransformationQueryRequestSchema,
  storedEconomicQuery,
  PE_WORLD_ROOT_TYPES,
  PRIVATE_EQUITY_OPERATIONAL_QUERY_INTENTS,
  isRetiredWaterCanonicalEntity,
  isRetiredWaterParty,
  isRetiredWaterQuery,
  type CanonicalOperationalQueryIntent,
  type CanonicalOperationalQueryRequest,
  type OperationalQueryResult as SharedOperationalQueryResult,
  type OperationalQuerySource,
  type OperatingEvidenceKind,
  type TenantContext,
  type PeWorldRootRef,
  type FinancialExplanation,
  type FinancialDocumentReviewReceipt,
  type BeliefViewPin,
} from "@finnor/shared-types";
import type { OperationalQueryOptions } from "@finnor/read-models";
import { executeTenantOperationalQuery } from "./operational-query-runtime";
import { interpretEconomicRead } from "./economic-read-intake";
import { answerEconomicQuery } from "./economic-query-answer";
import { readWorkInputResponse } from "@finnor/db";
import { isDeepStrictEqual } from "node:util";
import { MUTATION, EXECUTION_COMMAND, EXECUTION_NAME_LIST, requestsPositiveInstructionEffect } from "./instruction-effects";

export type OperationalQueryIntent = CanonicalOperationalQueryIntent;
export type OperationalQueryRequest = CanonicalOperationalQueryRequest;
export type OperationalQueryResult = SharedOperationalQueryResult;

type QueryTenantContext = Pick<TenantContext, "tenantId"> &
  Partial<Pick<TenantContext, "userId" | "employeeId">>;

export interface OperationalQueryDateRange {
  timeZone: string;
  startLocalDate: string;
  endLocalDateInclusive: string;
  startAt: string;
  endAt: string;
}

export interface OperationalQuerySourceTruth {
  assessedAt: string;
  status: "fresh" | "stale" | "unknown";
  provenance: "tenant_integrations+integration_sync_checkpoints+external_refs";
  sources: Array<{
    integrationId: string;
    capability: string;
    provider: string;
    state: string;
    freshness: string;
    asOf?: string;
    unresolvedConflicts: number;
    blockedReason?: string;
  }>;
}

export interface OperationalQueryMetadata {
  queryId: string;
  source: "postgresql";
  durationMs: number;
  startedAt: string;
  completedAt: string;
  timeZone?: string;
  dateRange?: OperationalQueryDateRange;
  sourceTruth?: OperationalQuerySourceTruth;
}

export interface OperationalQueryExecution {
  request: OperationalQueryRequest;
  result: OperationalQueryResult;
  metadata: OperationalQueryMetadata;
}

export interface OperationalQueryInterpretation {
  route: "fast_read";
  confidence: "high";
  request: OperationalQueryRequest;
}

export interface PlannerReadFallback {
  route: "planner";
  reason: "not_question" | "mutation_or_advice" | "external_or_ambiguous" | "unsupported";
}

export type OperationalQueryDecision = OperationalQueryInterpretation | PlannerReadFallback;

export interface AnswerDisplayFact {
  label: string;
  value: string;
}

export interface AnswerDisplay {
  title: string;
  facts: AnswerDisplayFact[];
}

export interface AnswerEvidence {
  source: string;
  ref: string;
  timestamp: string;
  kind?: OperatingEvidenceKind;
}

export interface AnswerFreshness {
  status: "fresh" | "stale" | "unknown";
  observedAt: string;
  sourceTruth?: OperationalQuerySourceTruth;
}

export interface AnswerEnvelope {
  kind: "answer";
  intent: OperationalQueryIntent | "conversation";
  readOnly: true;
  spokenSummary: string;
  display: AnswerDisplay;
  evidence: AnswerEvidence[];
  asOf: string;
  freshness: AnswerFreshness;
  query?: OperationalQueryExecution;
  analysis?: FinancialExplanation;
  documentReviewReceipt?: FinancialDocumentReviewReceipt;
  /** Server-produced witness for private, freshly authorized Thread readback. */
  readback?: { kind: "supplied_financial"; instructionDigest: string }
    | { kind: "canonical_analysis"; pin: BeliefViewPin };
}

export type FastReadOnlyClassification =
  | { route: "fast_read"; intent: OperationalQueryIntent }
  | PlannerReadFallback;

export type ExecuteOperationalQuery = typeof executeTenantOperationalQuery;

export interface FastReadOnlyRouter {
  classify(instruction: string): FastReadOnlyClassification;
  route(instruction: string, ctx: QueryTenantContext): Promise<AnswerEnvelope | null>;
  interpret?(instruction: string): OperationalQueryDecision;
  execute?(
    request: OperationalQueryRequest,
    ctx: QueryTenantContext,
    options?: OperationalQueryOptions,
  ): Promise<OperationalQueryExecution>;
  answer?(execution: OperationalQueryExecution): AnswerEnvelope;
}

export interface FastReadOnlyRouterDeps {
  executeOperationalQuery?: ExecuteOperationalQuery;
}

const ACTIVE_INTENTS = new Set<string>(OPERATIONAL_QUERY_INTENTS);
const PE_INTENTS = new Set<string>(PRIVATE_EQUITY_OPERATIONAL_QUERY_INTENTS);
const ANALYTICAL_REQUEST = /\b(?:analy[sz]e|assess|compare|evaluate|identify|quantify|rank|recommend|separate|prove)\b/i;
const QUESTION = /\?|\b(?:what|which|who|why|show|list|give|are|is|how|status|context|readiness|open|find)\b/i;
const UUID = /\b[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}\b/i;
const WORLD_ROOT_NAMES: ReadonlyArray<readonly [RegExp, PeWorldRootRef["entityType"]]> = [
  [/\bstrategy\b/i, "pe_strategy"], [/\bopportunity\b/i, "pe_opportunity"],
  [/\bdeal\b/i, "pe_deal"], [/\bfund\b/i, "pe_fund"], [/\bvehicle\b/i, "pe_vehicle"],
  [/\bholding\b/i, "pe_portfolio_holding"], [/\b(?:company|organization)\b/i, "external_organization"],
];
// A mention of "Work" can also describe the product or its replay semantics.
// Claim a deterministic collection read only when the user asks for records.
const WORK_LIST_REQUEST = /^(?:(?:please )?(?:(?:could|can|would) you )?(?:show(?: me)?|list|find|give me|pull up|how many) (?:the )?(?:(?:my|our|all) )?|(?:my|our) )(?:(open|active) )?(work(?: items?)?|tasks?)(?: (?:are there|do (?:i|we) have))?[.!?]*$/i;

function cleanQuery(value: string): string {
  return value.replace(/\?/g, " ").replace(/\s+/g, " ").trim().slice(0, 500);
}

export function interpretDealReadSubject(subject: string, dealId: string): OperationalQueryRequest | null {
  const intent = dealReadSubject(subject);
  return intent ? { intent, dealId } : null;
}

export function interpretOperationalQuery(instruction: string, scope?: { businessRoot?: PeWorldRootRef | null; dealId?: string }): OperationalQueryDecision {
  const text = instruction.trim().replace(/\s+/g, " ");
  const economic = interpretEconomicRead(text);
  if (economic) return { route: "fast_read", confidence: "high", request: economic };
  if (/\b(?:revenue|quote|stock price|share price|trading at)\b/i.test(text) && requestsPositiveInstructionEffect(text))
    return { route: "planner", reason: "mutation_or_advice" };
  const scopedDealId = scope?.dealId ?? (scope?.businessRoot?.entityType === "pe_deal" ? scope.businessRoot.entityId : undefined);
  const scopedRoot = scope?.businessRoot ?? (scopedDealId ? { entityType: "pe_deal" as const, entityId: scopedDealId } : undefined);
  if (!text) return { route: "planner", reason: "not_question" };
  // Match the whole question, just as signed intake does. A name needs
  // the authorized resolver; a selected deal cannot erase a different one.
  const turn = parseDealTurn(text);
  if (turn && !turn.formats.length) {
    const id = turn.reference;
    const dealId = id ?? scopedDealId;
    if (!dealId || (id && (id.match(UUID)?.[0] !== id || (scopedDealId && id !== scopedDealId))))
      return { route: "planner", reason: "external_or_ambiguous" };
    return { route: "fast_read", confidence: "high", request: { intent: turn.intent, dealId } };
  }
  if (MUTATION.test(text) || ANALYTICAL_REQUEST.test(text) || EXECUTION_COMMAND.test(text.replace(EXECUTION_NAME_LIST, "operation names"))) return { route: "planner", reason: "mutation_or_advice" };
  if (workspaceHelp(text)) return { route: "planner", reason: "unsupported" };
  if (!QUESTION.test(text)) return { route: "planner", reason: "not_question" };

  if (/^what changed since yesterday(?:,? and does it affect our recommendation)?\??$/i.test(text)) {
    return scopedRoot
      ? { route: "fast_read", confidence: "high", request: { intent: "pe_world_state", root: scopedRoot, compareWindow: "previous_24h" } }
      : { route: "planner", reason: "external_or_ambiguous" };
  }

  if (/\b(?:pe\s+)?world\s+state\b/i.test(text)) {
    const entityId = text.match(UUID)?.[0];
    const namedTypes = WORLD_ROOT_NAMES.filter(([pattern]) => pattern.test(text));
    if (namedTypes.length > 1) return { route: "planner", reason: "external_or_ambiguous" };
    const entityType = namedTypes[0]?.[1];
    if (entityId && entityType) return { route: "fast_read", confidence: "high", request: { intent: "pe_world_state", root: { entityType, entityId } } };
    if (!entityId && scopedRoot && (!entityType || entityType === scopedRoot.entityType)) {
      return { route: "fast_read", confidence: "high", request: { intent: "pe_world_state", root: scopedRoot } };
    }
    return { route: "planner", reason: "external_or_ambiguous" };
  }

  if (/\b(?:closing (?:readiness|conditions|blockers)|deal (?:risks?|context|overview|status)|open (?:requests?|findings?)|critical dependencies|workstreams?)\b/i.test(text))
    return { route: "planner", reason: "external_or_ambiguous" };

  // Resolve only the requested name. Matching the whole instruction against
  // the directory used to turn a precise name into a fuzzy substring match.
  const subject = text.replace(/[?!.]+$/, "").replace(/^(?:please )?(?:(?:can|could|would) you )?(?:show(?: me)?|find|list|give me|pull up|what(?:'s| is| are)|who (?:is|are)) (?:the |our |my )?/i, "");
  const roster = /^(?:team roster (?:for|of) |members? of (?:the )?team |on (?:the )?team )(.+)$/i.exec(subject);
  const context = /^((?:company|organization) (?:context|graph|relationships?)|context|details?) (?:for|about|of) (.+)$/i.exec(subject);
  if (roster || context) {
    const name = (roster?.[1] ?? context![2]!).trim();
    if (!name || name.length > 180 || /[?!;\n]|\b(?:then|and (?:what|who|where|why|how|show|list|explain|compare|include)|including|except|since|before|after|with|without)\b/i.test(name))
      return { route: "planner", reason: "external_or_ambiguous" };
    const intent = roster ? "team_roster" : /^(?:company|organization) /i.test(context![1]!) ? "company_context" : "party_context";
    return { route: "fast_read", confidence: "high", request: { intent, query: name } };
  }
  if (/^(?:workforce (?:status|activity)|ai workers?|(?:ai )?workers? (?:status|assignments?))$/i.test(subject)) {
    return { route: "fast_read", confidence: "high", request: { intent: "workforce_status" } };
  }
  const activity = /^(agent|workflow|action) activit(?:y|ies)(?: (for (?:the )?(?:last|latest|most recent) (?:run|action)|(?:since|after) (?:the )?(?:start|launch)|for [a-z ,]+ events))?$/i.exec(subject);
  if (activity) {
    const kind = activity[1]!.toLowerCase();
    const section = kind === "workflow" ? "workflows" : kind === "action" ? "actions" : undefined;
    const focus = !activity[2] ? undefined : section && / (?:run|action)$/i.test(activity[2]) ? "latest" : "unresolved_event";
    return { route: "fast_read", confidence: "high", request: { intent: "agent_activity", ...(section && { section }), ...(focus && { focus }) } };
  }
  if (/^(?:please )?(?:(?:show(?: me)?|list|open) (?:the |my )?attention(?: queue)?|what (?:needs|requires) (?:my )?attention(?: (?:now|today))?|what should i do next)[?!.]*$/i.test(text)) {
    return { route: "fast_read", confidence: "high", request: { intent: "attention_queue" } };
  }
  // Replay and trace are product concepts, not Work collection filters.
  if (/\b(?:work\s+replay|instruction\s+trace)\b/i.test(text)) {
    return { route: "planner", reason: "unsupported" };
  }
  const list = WORK_LIST_REQUEST.exec(text);
  if (list) {
    // An unqualified Work list includes both sections, including on replay.
    const section = /^tasks?/i.test(list[2]!) ? "tasks" : /items?/i.test(list[2]!) ? "works" : undefined;
    return { route: "fast_read", confidence: "high", request: { intent: "work_list", openOnly: Boolean(list[1]), ...(section && { section }) } };
  }
  if (/\b(?:due|overdue|pending) (?:tasks?|work(?: items?)?)\b/i.test(text))
    return { route: "planner", reason: "external_or_ambiguous" };
  if (/^(?:how\s+(?:does|do|is|are|can)\b|what\s+(?:is|are|does|can)\b|explain\b|show\s+me\s+how\b)/i.test(text)) {
    return { route: "planner", reason: "unsupported" };
  }
  // Directory reads require a person or company target, not just a search verb.
  const party = /^(?:please\s+)?(?:(?:find|look\s*up|show(?:\s+me)?)\s+(?:the\s+)?(?:employee|contact|person|colleague|team|vendor|company|organization|counterparty|party)\s+|who\s+is\s+)([\p{L}\d][\p{L}\d.'’&@ _-]{0,120})[?!]?$/iu.exec(text);
  if (party && !/\b(?:then|and|song|link|blocking|responsible|assigned|available|working|owner of)\b/i.test(party[1]!)) {
    return { route: "fast_read", confidence: "high", request: { intent: "party_lookup", query: cleanQuery(party[1]!) } };
  }
  return { route: "planner", reason: "unsupported" };
}

function object(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null;
}

export function validateOperationalQueryRequest(
  input: unknown,
): { success: true; request: OperationalQueryRequest } | { success: false; error: string } {
  const value = object(input);
  const intent = typeof value?.intent === "string" ? value.intent : "";
  if (!intent) return { success: false, error: "Operational query intent is required" };
  if (isRetiredWaterQuery(intent)) return { success: false, error: "Operational query intent belongs to the retired Water vertical" };
  if (!ACTIVE_INTENTS.has(intent)) return { success: false, error: "Unsupported operational query intent" };
  if (intent === "company_revenue" || intent === "stock_quote") {
    const parsed = EconomicReadRequestSchema.safeParse(value);
    return parsed.success ? { success: true, request: parsed.data } : { success: false, error: "An exact economic read request is required; identity comes from authentication" };
  }

  if (intent === "organization_transformation_v1") {
    const parsed = OrganizationTransformationQueryRequestSchema.safeParse(value);
    return parsed.success ? { success: true, request: parsed.data } : { success: false,
      error: "Organization query requires exact request and Work IDs; identity comes from authentication" };
  }
  if (intent === "economic_programme_v1") {
    if (Object.keys(value!).some(key=>!["intent","programmeId","workId"].includes(key)) || typeof value?.programmeId!=="string" || !UUID.test(value.programmeId) || typeof value?.workId!=="string" || !UUID.test(value.workId)) return {success:false,error:"Economic query requires exact programme and Work IDs"};
    return {success:true,request:value as unknown as OperationalQueryRequest};
  }
  if (intent === "harness_program_v1") {
    if (Object.keys(value!).some(key=>!["intent","programId","workId"].includes(key)) || typeof value?.programId!=="string" || !UUID.test(value.programId) || typeof value?.workId!=="string" || !UUID.test(value.workId)) return {success:false,error:"Harness query requires exact programme and Work IDs"};
    return {success:true,request:value as unknown as OperationalQueryRequest};
  }
  if (intent === "reviewed_analysis_v1") {
    const result = AnalysisQuerySchema.safeParse(value);
    return result.success ? { success: true, request: result.data } : { success: false, error: "Analysis requires an exact Work, method, source and result digest" };
  }
  if(intent==="execution_proof_capsule_v1"){
    if(Object.keys(value!).some(key=>!["intent","workId"].includes(key))||typeof value?.workId!=="string"||!UUID.test(value.workId))
      return {success:false,error:"Execution proof query requires the exact Work ID; principal and input come from the native controller"};
    return {success:true,request:value as unknown as OperationalQueryRequest};
  }
  if(intent==="confidential_economic_computation_v1"){
    if(Object.keys(value!).some(key=>!["intent","workId"].includes(key))||typeof value?.workId!=="string"||!UUID.test(value.workId))
      return {success:false,error:"Confidential query requires the exact Work ID; principal and input come from the native controller"};
    return {success:true,request:value as unknown as OperationalQueryRequest};
  }

  if (intent === "attention_queue") {
    const permitted = new Set(["intent", "page"]);
    if (Object.keys(value!).some((key) => !permitted.has(key))) {
      return { success: false, error: "Attention queue accepts only intent and page; employee identity comes from authentication" };
    }
    const page = value?.page === undefined ? undefined : object(value.page);
    if (value?.page !== undefined && !page) return { success: false, error: "Attention queue page must be an object" };
    if (page && Object.keys(page).some((key) => key !== "limit")) return { success: false, error: "Attention queue supports only a page limit" };
    if (page?.limit !== undefined && (!Number.isInteger(page.limit) || Number(page.limit) < 1 || Number(page.limit) > 100)) {
      return { success: false, error: "Attention queue limit must be an integer from 1 to 100" };
    }
    return {
      success: true,
      request: {
        intent: "attention_queue",
        ...(page?.limit !== undefined ? { page: { limit: Number(page.limit) } } : {}),
      },
    };
  }

  if (intent === "workforce_status") {
    const permitted = new Set(["intent", "page"]);
    if (Object.keys(value!).some((key) => !permitted.has(key))) {
      return { success: false, error: "Workforce status accepts only intent and page; tenant identity comes from authentication" };
    }
    const page = value?.page === undefined ? undefined : object(value.page);
    if (value?.page !== undefined && !page) return { success: false, error: "Workforce status page must be an object" };
    if (page && Object.keys(page).some((key) => key !== "limit" && key !== "cursor")) return { success: false, error: "Workforce status supports only a page limit and AgentProfile cursor" };
    if (page?.limit !== undefined && (!Number.isInteger(page.limit) || Number(page.limit) < 1 || Number(page.limit) > 100)) {
      return { success: false, error: "Workforce status limit must be an integer from 1 to 100" };
    }
    if (page?.cursor !== undefined && (typeof page.cursor !== "string" || !UUID.test(page.cursor))) {
      return { success: false, error: "Workforce status cursor must be an AgentProfile UUID" };
    }
    return {
      success: true,
      request: {
        intent: "workforce_status",
        ...(page?.limit !== undefined || page?.cursor !== undefined ? { page: {
          ...(page.limit !== undefined ? { limit: Number(page.limit) } : {}),
          ...(page.cursor !== undefined ? { cursor: page.cursor } : {}),
        } } : {}),
      },
    };
  }

  if (intent === "pe_world_state") {
    const root = object(value?.root);
    if (!root || !PE_WORLD_ROOT_TYPES.includes(String(root.entityType) as (typeof PE_WORLD_ROOT_TYPES)[number])
        || typeof root.entityId !== "string" || !UUID.test(root.entityId)) {
      return { success: false, error: "PE world-state queries require a valid canonical PE world root" };
    }
    if (value?.at !== undefined && (typeof value.at !== "string" || !Number.isFinite(Date.parse(value.at)))) {
      return { success: false, error: "PE world-state at must be an ISO timestamp" };
    }
    if (value?.compareWindow !== undefined && value.compareWindow !== "previous_24h") {
      return { success: false, error: "Unsupported PE world-state comparison window" };
    }
    if (value?.compareWindow && (value.at || value.validAt || value.knowledgeAt)) {
      return { success: false, error: "A rolling PE comparison cannot use a separate historical instant" };
    }
  } else if (PE_INTENTS.has(intent)) {
    if (typeof value?.dealId !== "string" || !UUID.test(value.dealId)) {
      return { success: false, error: "Private Equity operational queries require a valid dealId" };
    }
  }
  const ref = object(value?.ref) ?? object(value?.teamRef);
  if (ref && typeof ref.partyType === "string" && isRetiredWaterParty(ref.partyType)) {
    return { success: false, error: "Party type belongs to the retired Water vertical" };
  }
  const anchor = object(value?.anchor);
  if (anchor && typeof anchor.entityType === "string" && isRetiredWaterCanonicalEntity(anchor.entityType)) {
    return { success: false, error: "Entity type belongs to the retired Water vertical" };
  }
  return { success: true, request: value as unknown as OperationalQueryRequest };
}

export function classifyFastReadOnlyQuestion(instruction: string): FastReadOnlyClassification {
  const decision = interpretOperationalQuery(instruction);
  return decision.route === "fast_read"
    ? { route: "fast_read", intent: decision.request.intent }
    : decision;
}

function answerOperationalQuery(execution: OperationalQueryExecution): AnswerEnvelope {
  const economic = answerEconomicQuery(execution);
  if (economic) return economic;
  const { result } = execution;
  const { summary, facts } = operationalQueryPresentation(result);
  const source = result.source as OperationalQuerySource;
  const review = result.intent === "pe_world_state" ? result.temporalReview : undefined;
  const incomplete = result.status !== "ok" || result.truncated || result.page?.hasMore || result.page?.truncated
    || (result.intent === "closing_readiness" && result.coverage?.limited)
    || (review && (review.baselineStatus !== "complete" || review.activityTruncated || review.activitySources.some(item => item.status !== "complete")));
  const temporalEvidence = review?.changes.flatMap((change) => change.sourceRefs.map((ref) => ({
    source: ref.table, ref: ref.id, timestamp: change.occurredAt, kind: "CANONICAL" as const,
  }))).slice(0, 30);
  return {
    kind: "answer",
    intent: result.intent,
    readOnly: true,
    spokenSummary: summary,
    display: { title: queryTitle(result.intent), facts },
    evidence: temporalEvidence?.length ? temporalEvidence : source.tables.map((table) => ({
      source: table,
      ref: "tenant-scoped",
      timestamp: result.asOf,
      kind: "CANONICAL" as const,
    })),
    asOf: result.asOf,
    freshness: { status: incomplete ? "unknown" : "fresh", observedAt: result.asOf },
    query: execution,
  };
}

export function createFastReadOnlyRouter(
  deps: FastReadOnlyRouterDeps = {},
): FastReadOnlyRouter {
  const executeQuery = deps.executeOperationalQuery ?? executeTenantOperationalQuery;
  const execute = async (
    request: OperationalQueryRequest,
    ctx: QueryTenantContext,
    options: OperationalQueryOptions = {},
  ): Promise<OperationalQueryExecution> => {
    const validation = validateOperationalQueryRequest(request);
    if (!validation.success) throw new Error(validation.error);
    const startedAt = new Date();
    const started = performance.now();
    const result = await runDeterministicRead(() => executeQuery(ctx.tenantId, validation.request, {
      ...options,
      employeeId: ctx.employeeId,
      userId: ctx.userId,
    }));
    if (validation.request.intent === "company_revenue" || validation.request.intent === "stock_quote") {
      if (!ctx.userId || !options.workId || !options.workInputId) throw Error("Authenticated exact economic input is required");
      const owned = await readWorkInputResponse({ tenantId: ctx.tenantId, userId: ctx.userId,
        workId: options.workId, workInputId: options.workInputId });
      const original = storedEconomicQuery(owned.response);
      if (!original || !isDeepStrictEqual(original.request, validation.request) || !isDeepStrictEqual(original.result, result))
        throw Error("The complete original economic execution is unavailable");
      return original;
    }
    const completedAt = new Date();
    return {
      request: validation.request,
      result: result as OperationalQueryResult,
      metadata: {
        queryId: result.execution?.id ?? createHash("sha256")
          .update(JSON.stringify([ctx.tenantId, validation.request, startedAt.toISOString()]))
          .digest("hex"),
        source: "postgresql",
        durationMs: Math.max(0, performance.now() - started),
        startedAt: startedAt.toISOString(),
        completedAt: completedAt.toISOString(),
      },
    };
  };

  return {
    classify: classifyFastReadOnlyQuestion,
    interpret: interpretOperationalQuery,
    execute,
    answer: answerOperationalQuery,
    async route(instruction, ctx) {
      const decision = interpretOperationalQuery(instruction);
      if (decision.route !== "fast_read") return null;
      return answerOperationalQuery(await execute(decision.request, ctx));
    },
  };
}

export const defaultFastReadOnlyRouter = createFastReadOnlyRouter();

export function deterministicQueryHash(request: OperationalQueryRequest): string {
  return createHash("sha256").update(canonicalJson({ version: 1, request })).digest("hex");
}

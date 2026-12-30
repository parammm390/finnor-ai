import { profitTarget } from "./profit-objective";
import { guardEconomicSuccess, isEconomicDelegation, isProfitGate } from "./economic-mission";
import { EconomicConditionV1, type Intent } from "../../shared-types/src/mandate-v1";
import { restrictsPublicResearch, requestsMonitoring, requestsDocumentWatch } from "./delegated-work";
import type { PlanningCapabilityManifestEntry } from "./plugin-registry";
import { checkWebResearch, standaloneWebResearch } from "./research-completion";
import { createHash } from "node:crypto";
import { z } from "zod";
import { EconomicReadRequestSchema, OBJECTIVE_DOCUMENT_DECISION_KINDS, isEconomicReadIntent, isEconomicReadMetadataAssertion } from "@finnor/shared-types";
import { economicObjectiveQueryObservation } from "./objective-economic-reads";
import { businessParameterChangeClauses, hasRequestedBusinessEffect, hasTextInterpretationClause, negatesUnderwritingParameterChange, unquotedInstruction } from "./conversation-intent";
import type {
  BusinessEffectSet,
  BusinessEffectVerification,
  ObjectiveCompletionEvidence,
  ObjectiveSuccessAssertion,
  ObjectiveSuccessCondition,
  ObjectiveSuccessCriterion,
  ObjectiveSuccessCriterionResult,
  ObjectiveSuccessVerification,
  OperationalQueryRequest,
  CanonicalOperationalQueryRequest,
} from "@finnor/shared-types";
import {
  DOCUMENT_SOURCE_REVISION_EVENT,
  MAX_HIGH_EGRESS_ROWS,
  PE_PREREQUISITE_SOURCE,
  currentWorkInputMatch,
  businessEffects,
  businessOperations,
  computerArtifacts,
  computerRuns,
  delegations,
  domainActions,
  integrationEvents,
  users,
  withTenant,
  workEventWaits,
  workObjectiveLoops,
  workPlanRevisions,
  workInputs,
  workEntityLinks,
  works,
} from "@finnor/db";
import { and, asc, eq, inArray, or, sql } from "drizzle-orm";
import { interpretDealReadSubject, interpretOperationalQuery, operationalQueryPresentation, validateOperationalQueryRequest } from "./fast-read-lane";
import { executeTenantOperationalQuery } from "./operational-query-runtime";
import { evaluateDealCloseEligibility, loadDealExecutionGraph, peTransaction } from "@finnor/private-equity/src/repository";
import { getIcWorkspace } from "@finnor/private-equity/src/ic-repository";
import type { PeMutationContext } from "@finnor/private-equity/src/types";
import type { IcWorkspaceReadModel } from "@finnor/private-equity/src/ic-types";
import { artifactContext, getArtifact } from "@finnor/artifacts";
import { observeExternalEffect } from "@finnor/data-platform";
import { ELIGIBILITY_ACTION, eligibilityProviderInputForEffect } from "./eligibility-effect";
import { ELIGIBILITY_TEST_PROVIDER } from "../../tools/src/eligibility-test-provider";

const PathSchema = z.array(z.union([z.string().min(1).max(120), z.number().int().nonnegative()])).max(24);
const AssertionSchema = z.object({
  path: PathSchema,
  operator: z.enum(["exists", "not_exists", "eq", "not_eq", "gte", "lte", "contains", "array_contains"]),
  expected: z.unknown().optional(),
}).strict();
const QueryEvidenceSchema = z.object({ kind: z.literal("canonical_query"), request: z.record(z.string(), z.unknown()), assertion: AssertionSchema }).strict();
const CompletionEvidenceSchema = z.discriminatedUnion("kind", [
  QueryEvidenceSchema,
  z.object({ kind: z.literal("business_effect"), businessEffectId: z.string().uuid() }).strict(),
  z.object({ kind: z.literal("matched_event"), integrationEventId: z.string().uuid() }).strict(),
  z.object({ kind: z.literal("delegation"), delegationId: z.string().uuid(), requiredStatus: z.enum(["acknowledged", "accepted", "completed"]) }).strict(),
  z.object({ kind: z.literal("computer_run"), computerRunId: z.string().uuid(), evidenceRequired: z.boolean().optional() }).strict(),
]);
const CriterionSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("independently_attributed_net_profit") }).strict(),
  z.object({ kind: z.literal("verified_public_search") }).strict(),
  z.object({ kind: z.literal("no_open_execution") }).strict(),
  z.object({ kind: z.literal("all_objective_effects_verified"), minimumCount: z.number().int().min(0).max(25) }).strict(),
  QueryEvidenceSchema,
  z.object({
    kind: z.literal("private_equity_truth"),
    dealId: z.string().uuid(),
    entityType: z.enum(["pe_deal", "pe_request", "pe_finding", "pe_deal_risk", "pe_closing_condition", "pe_closing_item"]),
    entityId: z.string().uuid(),
    requirement: z.discriminatedUnion("kind", [
      z.object({ kind: z.literal("state_in"), states: z.array(z.string().min(1).max(80)).min(1).max(10) }).strict(),
      z.object({ kind: z.literal("close_eligible") }).strict(),
      z.object({ kind: z.literal("deal_closed") }).strict(),
    ]),
  }).strict(),
  z.object({ kind: z.literal("private_equity_ic_preparation"), dealId: z.string().uuid(), requireScenario: z.boolean().optional() }).strict(),
  z.object({ kind: z.literal("private_equity_ic_deck_draft"), dealId: z.string().uuid() }).strict(),
  z.object({ kind: z.literal("private_equity_underwriting_scenario"), dealId: z.string().uuid(), growthDecreaseBps: z.number().int().min(1).max(10_000), exitMultiple: z.string().regex(/^(?:0|[1-9]\d*)(?:\.\d+)?$/) }).strict(),
  z.object({ kind: z.literal("matched_wait"), minimumCount: z.number().int().min(1).max(25), eventType: z.string().min(1).max(200).optional() }).strict(),
  z.object({ kind: z.literal("delegation_state"), minimumCount: z.number().int().min(1).max(25), requiredStatus: z.enum(["acknowledged", "accepted", "completed"]) }).strict(),
  z.object({ kind: z.literal("computer_run_state"), minimumCount: z.number().int().min(1).max(25), requiredStatus: z.literal("succeeded"), evidenceRequired: z.boolean() }).strict(),
  z.object({ kind: z.literal("decision_evidence"), minimumCount: z.number().int().min(1).max(25), accepted: z.array(z.enum(["canonical_query", "business_effect", "matched_event", "delegation", "computer_run"])).min(1).max(5) }).strict(),
  z.object({ kind: z.literal("manual_verification"), reason: z.string().min(1).max(2_000) }).strict(),
]);
export const ObjectiveSuccessConditionSchema = z.object({
  version: z.literal(1),
  statement: z.string().min(1).max(10_000),
  mode: z.literal("all"),
  source: z.enum(["explicit", "objective_first_policy", "legacy_backfill"]),
  economic: EconomicConditionV1.optional(),
  documentDecisionKind: z.enum(OBJECTIVE_DOCUMENT_DECISION_KINDS).optional(),
  criteria: z.array(CriterionSchema).min(1).max(20),
}).strict();
export const ObjectiveCompletionEvidenceSchema = z.array(CompletionEvidenceSchema).max(20);

function canonical(value: unknown): string {
  if (value === undefined) return "null";
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  const row = value as Record<string, unknown>;
  return `{${Object.keys(row).filter((key) => row[key] !== undefined).sort().map((key) => `${JSON.stringify(key)}:${canonical(row[key])}`).join(",")}}`;
}

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

function hash(value: unknown): string {
  return createHash("sha256").update(canonical(value)).digest("hex");
}

export function objectiveConditionHash(condition: ObjectiveSuccessCondition): string {
  return hash(condition);
}

function validateQueries(condition: ObjectiveSuccessCondition): ObjectiveSuccessCondition {
  for (const criterion of condition.criteria) {
    if (criterion.kind !== "canonical_query") continue;
    const parsed = validateOperationalQueryRequest(criterion.request);
    if (!parsed.success) throw new Error(`Invalid objective success query: ${parsed.error}`);
    criterion.request = parsed.request;
  }
  return condition;
}

export function parseObjectiveSuccessCondition(value: unknown): ObjectiveSuccessCondition {
  const parsed = ObjectiveSuccessConditionSchema.safeParse(value);
  if (!parsed.success) throw new Error(`Invalid objective success condition: ${parsed.error.issues.map((issue) => issue.message).join("; ")}`);
  return validateQueries(parsed.data as ObjectiveSuccessCondition);
}

export function parseObjectiveCompletionEvidence(value: unknown): ObjectiveCompletionEvidence[] {
  const parsed = ObjectiveCompletionEvidenceSchema.safeParse(value ?? []);
  if (!parsed.success) throw new Error(`Invalid objective completion evidence: ${parsed.error.issues.map((issue) => issue.message).join("; ")}`);
  const evidence = parsed.data as ObjectiveCompletionEvidence[];
  for (const item of evidence) {
    if (item.kind !== "canonical_query") continue;
    const request = validateOperationalQueryRequest(item.request);
    if (!request.success) throw new Error(`Invalid objective completion query evidence: ${request.error}`);
    item.request = request.request;
  }
  return distinctCitations(evidence);
}

function distinctCitations(items: ObjectiveCompletionEvidence[]) {
  return [...new Map(items.map(item => [canonical(item), item])).values()];
}

// A different assertion about the same read, or a different milestone on
// the same delegation, cannot supply a second independent source.
function evidenceSource(item: ObjectiveCompletionEvidence): string {
  switch (item.kind) {
    case "canonical_query": return "query:" + canonical(item.request);
    case "matched_event": return "event:" + item.integrationEventId;
    case "business_effect": return "effect:" + item.businessEffectId;
    case "delegation": return "delegation:" + item.delegationId;
    case "computer_run": return "run:" + item.computerRunId;
  }
}

export function objectiveForbidsCommunication(objective: string): boolean {
  return /\b(?:do\s+not|don['’]t|never|without)\s+(?:ever\s+)?(?:send(?:ing)?|e?mail(?:ing)?|messag(?:e|ing)|notify(?:ing)?|call(?:ing)?|contact(?:ing)?|shar(?:e|ing)|publish(?:ing)?|post(?:ing)?|forward(?:ing)?)\b|\bdrafts?[-\s]+only\b|\b(?:no (?:outreach|external communication|contact)|keep (?:this|it|everything) private)\b/i.test(objective);
}

export function prohibitedForInstruction(instruction: string, manifest: readonly PlanningCapabilityManifestEntry[]) {
  const privateOnly = restrictsPublicResearch(instruction);
  const noCommunication = privateOnly || objectiveForbidsCommunication(instruction);
  return manifest.filter(({ capability, externalSideEffect }) =>
    (privateOnly && ["search_web", "computer_task", "query:company_revenue", "query:stock_quote"].includes(capability))
    || (noCommunication && (externalSideEffect || ["delegate_objective", "handoff_work", "request_acknowledgement",
      "notify_group", "send_message", "place_call", "share_document", "escalate_work"].includes(capability)))
  ).map(item => item.capability);
}

/** Conservative default: effects must verify, execution must be settled, and the
 * completion decision must cite current business evidence. Response/delegation/
 * computer objectives additionally require the corresponding durable outcome. */
export function defaultObjectiveSuccessCondition(objective: string): ObjectiveSuccessCondition {
  if (profitTarget(objective)) return guardEconomicSuccess(objective, { version: 1, statement: objective, mode: "all", source: "objective_first_policy",
    criteria: [{ kind: "no_open_execution" }, { kind: "all_objective_effects_verified", minimumCount: 0 },
      { kind: "independently_attributed_net_profit" }] });
  if (isEconomicDelegation(objective)) return guardEconomicSuccess(objective, {
    version: 1, statement: objective.trim(), mode: "all", source: "objective_first_policy",
    criteria: [{ kind: "no_open_execution" }, { kind: "all_objective_effects_verified", minimumCount: 0 }],
  });
  const read = !requestsMonitoring(objective) && canonicalReadSuccessCondition(objective);
  if (read) return read;
  const criteria: ObjectiveSuccessCriterion[] = [
    { kind: "no_open_execution" },
    { kind: "all_objective_effects_verified", minimumCount: 0 },
  ];
  if (requestsDocumentWatch(objective)) {
    criteria.push({ kind: "matched_wait", minimumCount: 1, eventType: DOCUMENT_SOURCE_REVISION_EVENT },
      { kind: "decision_evidence", accepted: ["matched_event"], minimumCount: 1 },
      { kind: "manual_verification", reason: "A document changed. Review the revision against the requested outcome before closing monitoring." });
    return { version: 1, statement: objective.trim(), mode: "all", source: "objective_first_policy", criteria };
  }
  if (!requestsMonitoring(objective) && !restrictsPublicResearch(objective) && standaloneWebResearch(objective)) {
    criteria.push({ kind: "verified_public_search" });
    return { version: 1, statement: objective.trim(), mode: "all", source: "objective_first_policy", criteria };
  }
  if (requestsMonitoring(objective)) {
    criteria.push({ kind: "manual_verification", reason: "Verify the requested monitoring period and findings before closing this responsibility." });
  }
  const requiresMatchedEvent = /(?:\b(?:when|until|once|after)\b.{0,100}\b(?:reply|response|responds?|confirmation from)\b|\b(?:vendor|supplier)\b.{0,100}\b(?:reply|responds?|confirms?)\b)/i.test(objective);
  if (requiresMatchedEvent) {
    criteria.push({ kind: "matched_wait", minimumCount: 1 });
  }
  const requiresDelegation = /\b(?:delegate|delegation|acknowledg|hand off|handoff)\b/i.test(objective);
  if (requiresDelegation) {
    criteria.push({ kind: "delegation_state", minimumCount: 1, requiredStatus: /\bcomplete|finish\b/i.test(objective) ? "completed" : "acknowledged" });
  }
  const requiresComputer = /\b(?:computer|browser)\b/i.test(objective);
  if (requiresComputer) criteria.push({ kind: "computer_run_state", minimumCount: 1, requiredStatus: "succeeded", evidenceRequired: true });
  const acceptsCommunicationEffect = !objectiveForbidsCommunication(objective)
    && /\b(?:send|message|email|text|call|contact|follow up|notify)\b/i.test(objective);
  const accepted: Array<ObjectiveCompletionEvidence["kind"]> = ["canonical_query"];
  if (acceptsCommunicationEffect) accepted.push("business_effect");
  if (requiresMatchedEvent) accepted.push("matched_event");
  if (requiresDelegation) accepted.push("delegation");
  if (requiresComputer) accepted.push("computer_run");
  criteria.push({
    kind: "decision_evidence",
    minimumCount: 1,
    accepted,
  });
  return { version: 1, statement: objective.trim(), mode: "all", source: "objective_first_policy", criteria };
}

// The installed verifier proves one posted rebate. Routing can be broader
// than automatic completion. Preserve manual review for any unparsed clause,
// constraint, additional deliverable or ambiguous credit.
function singleRebateOutcome(text: string) {
  const verification = /(?:,? (?:and |then )?|[.;?] )(?:verify|confirm|check|track) (?:that )?(?:(?:the |its |our )?(?:posted (?:rebate )?credit|(?:rebate )?credit (?:has been |was |is )?posted)|(?:the )?rebate (?:was |has been |is )credited)[.!?]?$/.exec(text);
  if (!verification) return false;
  const decision = text.slice(0, verification.index);
  const prefix = /^(?:please )?(?:decide|assess|evaluate|determine|review|compare|recommend|should we|tell me whether) (?:whether (?:we should |to )?)?(?:(?:claim|exercise|take|accept|pursue) )?/;
  if (!prefix.test(decision)) return false;
  const parts = decision.replace(prefix, "").split(" rebate");
  if (parts.length !== 2) return false;
  const terms = parts[0]!.split(" ");
  if (!terms.some(word => ["supplier", "vendor", "service", "portfolio"].includes(word))
    || !terms.every(word => /^(?:a|an|the|our|this|new|updated|revised|amended|supplier|vendor|service|portfolio|company)$/.test(word))) return false;
  return /^(?: (?:against|versus|with|to) (?:the |our )?(?:incumbent|existing|current|original|prior) (?:terms|contract|agreement))?(?: for (?:the|this|our) (?:portfolio company|investment|company))?$/.test(parts[1]!);
}

/** Called only after validating a PE business root. A routed comparison
 * requests analysis. It cannot create a mandate or authorize an effect. */
export function resolveCommercialIntake(objective: string, condition: ObjectiveSuccessCondition, supplied: boolean): ObjectiveSuccessCondition {
  if (condition.documentDecisionKind || condition.source === "legacy_backfill") return condition;
  if (!supplied && requestsDocumentWatch(objective)) {
    const instruction = unquotedInstruction(objective);
    const rebate = /\b(?:vendor|supplier|service|portfolio)\b/i.test(instruction) && /\brebates?\b/i.test(instruction);
    const sourcing = /\bsourcing\b/i.test(instruction) && /\b(?:bids?|quotes?|indication)\b/i.test(instruction);
    if (sourcing === rebate) return condition;
    return { ...condition, documentDecisionKind: rebate ? "portfolio_rebate" : "sourcing" };
  }
  const text = objective.toLowerCase().replace(/\s+/g, " ").trim()
    .replace(/^(?:could|can|would) you (?:please )?/, "");
  if (!/^(?:please )?(?:decide|assess|evaluate|determine|review|compare|recommend|should we|tell me whether)\b/.test(text)
    || /\b(?:not|never|without|don['’]t|ignore|instead|example|sample|translate|rewrite|summari[sz]e|draft|hypothetical)\b|["“”]/.test(text)) return condition;
  if (text.length > 600 || /\b(?:or|unless|except)\b/.test(text)) return condition;
  // A second instruction needs its own scope. A credit check can accompany the rebate decision.
  if (/\b(?:and|then|also)\b/.test(text.replace(/,? (?:and|then) (?:verify|confirm|check|track)\b[^,;]*$/, ""))) return condition;
  if (/\b(?:send|email|pay|wire|another company)\b/.test(text)) return condition;
  const sourcing = /\b(?:sourcing|indication of interest|ioi)\b/.test(text);
  const rebate = /\b(?:rebate|rebates)\b/.test(text);
  if (sourcing === rebate || (sourcing && /\b(?:verify|confirm|check|track)\b/.test(text))) return condition;
  if (sourcing && !/\b(?:indication|ioi|bids?|quotes?)\b/.test(text)) return condition;
  if (rebate && !/\b(?:supplier|vendor|service|portfolio)\b/.test(text)) return condition;
  const revision = condition.criteria.some(c => c.kind === "matched_wait" && c.eventType === DOCUMENT_SOURCE_REVISION_EVENT);
  if (supplied ? !revision : !/\b(?:revise[ds]|revisions?|amended|updated|change[ds]?|new terms)\b/.test(text)) return condition;
  const documentDecisionKind = sourcing ? "sourcing" : "portfolio_rebate";
  if (supplied) return { ...condition, documentDecisionKind };
  const postedCredit = rebate && singleRebateOutcome(text);
  const needsCreditEvidence = postedCredit || (rebate && /\bverify (?:the )?(?:supplier |vendor )?credit[.!?]?$/.test(text));
  // Replace only the generated catch-all with the installed credit verifier.
  // Explicit criteria, independent prerequisites and the no-open-work gate survive.
  const criteria: ObjectiveSuccessCriterion[] = condition.criteria
    .filter(c => !postedCredit || c.kind !== "manual_verification" || c.reason !== WORLD_OUTCOME_VERIFICATION)
    .map(c => {
      if (postedCredit && c.kind === "decision_evidence") return { ...c, accepted: ["business_effect"] };
      if (needsCreditEvidence && c.kind === "all_objective_effects_verified") return { ...c, minimumCount: Math.max(1, c.minimumCount) };
      return c;
    });
  if (!revision) criteria.push({ kind: "matched_wait", minimumCount: 1, eventType: DOCUMENT_SOURCE_REVISION_EVENT });
  return { ...condition, documentDecisionKind, criteria };
}

const WORLD_OUTCOME_VERIFICATION = "The PE business outcome requires an accepted outcome-specific verification contract; inspecting its records cannot establish success.";

export function privateEquityWorldObjectiveSuccessCondition(objective: string): ObjectiveSuccessCondition {
  const condition = defaultObjectiveSuccessCondition(objective);
  if (condition.criteria.some(c => c.kind === "manual_verification")) return condition;
  return { ...condition, criteria: [...condition.criteria, { kind: "manual_verification", reason: WORLD_OUTCOME_VERIFICATION }] };
}

/** Only an explicit growth-rate decrease and exit multiple qualify for this exact financial contract. */
export function exactGrowthAndExitRequest(objective: string): { growthDecreaseBps: number; exitMultiple: string } | null {
  if (hasTextInterpretationClause(objective)) return null;
  if (negatesUnderwritingParameterChange(objective)) return null;
  const changes = businessParameterChangeClauses(objective).join("; ");
  const growth = /\b(?:(?:revenue\s+)?growth(?:\s+rate)?\s+(?:(?:down(?:\s+by)?|lower(?:ed)?\s+by|reduc(?:e|ed)\s+by)\s+|[-−]\s*)|(?:lower|reduce|cut|decrease)\s+(?:the\s+)?(?:revenue\s+)?growth(?:\s+rate)?\s+(?:by\s+)?)(\d{1,5})\s*(?:bps|basis\s+points)\b/i.exec(changes);
  const exit = /\bexit(?:\s+multiple)?\s+(?:(?:at|to)\s+)?((?:0|[1-9]\d*)(?:\.\d+)?)\s*x\b/i.exec(changes);
  if (!growth || !exit) return null;
  const growthDecreaseBps = Number(growth[1]);
  if (!Number.isInteger(growthDecreaseBps) || growthDecreaseBps < 1 || growthDecreaseBps > 10_000 || Number(exit[1]) <= 0) return null;
  return { growthDecreaseBps, exitMultiple: exit[1]! };
}

/** Exact decimal arithmetic; 300bps means subtract 0.03 from each recorded growth rate. */
export function growthRateLessBps(value: unknown, decreaseBps: number): string | null {
  if (typeof value !== "string" || !Number.isInteger(decreaseBps) || decreaseBps < 1 || decreaseBps > 10_000) return null;
  const match = /^(-?)(0|[1-9]\d*)(?:\.(\d+))?$/.exec(value);
  if (!match) return null;
  const scale = Math.max(match[3]?.length ?? 0, 4);
  const factor = 10n ** BigInt(scale);
  const units = BigInt(match[2]!) * factor + BigInt((match[3] ?? "").padEnd(scale, "0") || "0");
  const result = (match[1] ? -units : units) - BigInt(decreaseBps) * 10n ** BigInt(scale - 4);
  if (result < -factor) return null;
  const absolute = result < 0n ? -result : result;
  const fraction = (absolute % factor).toString().padStart(scale, "0").replace(/0+$/, "");
  return `${result < 0n ? "-" : ""}${absolute / factor}${fraction ? `.${fraction}` : ""}`;
}

const CONTEXTUAL_DEAL = /^(?:this|that|the selected|the current) deal$/i;

function parseStandaloneRead(objective: string): { subject: string; target: string; historical: boolean } | null {
  const text = objective.trim().replace(/\s+/g, " ");
  const timeQualifier = /\s+(?:as of|since)\s+\S/i.exec(text);
  const match = /^(?:(?:prepare|give me|provide) (?:a )?(?:(?:short|brief) )?summary of|summari[sz]e|show|list) (?:the )?([\p{L} ]+?)(?: for ([\p{L}\p{N}][\p{L}\p{N} &'’-]{0,99}))?[.?!]?$/iu
    .exec(timeQualifier ? text.slice(0, timeQualifier.index) : text);
  if (!match) return null;
  const subject = match[1]!.toLowerCase();
  const target = match[2] ?? "";
  if (/\b(?:and|then|also|after|before|including|plus|with|without|by|sorted|grouped)\b/i.test(target) || businessParameterChangeClauses(target).length
    || target.split(" ").some((_, index, words) => hasRequestedBusinessEffect(words.slice(index).join(" ")))) return null;
  return { subject, target, historical: Boolean(timeQualifier) };
}

function scopedSummaryRequest(objective: string, dealId?: string): OperationalQueryRequest | null {
  const parsed = parseStandaloneRead(objective);
  if (!parsed || parsed.historical) return null;
  const { subject, target } = parsed;
  if (!target && /^(?:workforce status|agent activity)$/.test(subject)) {
    const interpreted = interpretOperationalQuery(`Show ${subject}`);
    return interpreted.route === "fast_read" ? interpreted.request : null;
  }
  return dealId ? interpretDealReadSubject(subject, dealId) : null;
}

export function explicitStandaloneReadDeal(objective: string): string | null {
  const parsed = parseStandaloneRead(objective);
  return parsed?.target && !CONTEXTUAL_DEAL.test(parsed.target) && interpretDealReadSubject(parsed.subject, "scope") ? parsed.target : null;
}

export function requiresSelectedStandaloneReadDeal(objective: string): boolean {
  const parsed = parseStandaloneRead(objective);
  return Boolean(parsed && CONTEXTUAL_DEAL.test(parsed.target) && interpretDealReadSubject(parsed.subject, "scope"));
}

function canonicalReadSuccessCondition(objective: string, dealId?: string): ObjectiveSuccessCondition | null {
  const request = scopedSummaryRequest(objective, dealId);
  return request ? { version: 1, source: "objective_first_policy", mode: "all", statement: objective.trim(), criteria: [
    { kind: "no_open_execution" },
    { kind: "all_objective_effects_verified", minimumCount: 0 },
    { kind: "canonical_query", request, assertion: { path: ["status"], operator: "eq", expected: "ok" } },
  ] } : null;
}

export function standaloneCanonicalRead(condition: unknown): Extract<ObjectiveSuccessCriterion, { kind: "canonical_query" }> | null {
  const parsed = ObjectiveSuccessConditionSchema.safeParse(condition);
  if (!parsed.success || parsed.data.source !== "objective_first_policy" || parsed.data.documentDecisionKind) return null;
  const [settled, effects, check] = parsed.data.criteria;
  if (parsed.data.criteria.length !== 3 || settled?.kind !== "no_open_execution"
    || effects?.kind !== "all_objective_effects_verified" || effects.minimumCount !== 0 || check?.kind !== "canonical_query"
    || check.assertion.operator !== "eq" || check.assertion.expected !== "ok"
    || check.assertion.path.length !== 1 || check.assertion.path[0] !== "status"
    || hash(scopedSummaryRequest(parsed.data.statement, typeof check.request.dealId === "string" ? check.request.dealId : undefined)) !== hash(check.request)) return null;
  return check as Extract<ObjectiveSuccessCriterion, { kind: "canonical_query" }>;
}

/** Canonical PE completion contract. Mutation success alone never satisfies this:
 * the verifier re-reads the PE2 graph/eligibility and, for close, requires the
 * canonical close timestamp, close event, and finalized receipt. */
export function privateEquityObjectiveSuccessCondition(params: {
  objective: string;
  dealId: string;
  subject?: { entityType: "pe_request" | "pe_finding" | "pe_deal_risk" | "pe_closing_condition" | "pe_closing_item"; entityId: string };
}): ObjectiveSuccessCondition {
  if (requestsMonitoring(params.objective)) return defaultObjectiveSuccessCondition(params.objective);
  const read = !params.subject && canonicalReadSuccessCondition(params.objective, params.dealId);
  if (read) return read;
  const normalized = params.objective.toLocaleLowerCase();
  const icPreparation = /\b(?:prepare|preparing|preparation)\b.{0,120}\b(?:ic|investment committee)\b|\b(?:ic|investment committee)\b.{0,120}\b(?:prepare|preparing|preparation)\b/.test(normalized);
  const revenueChallenge = /\bchallenge\b.{0,120}\b(?:revenue|assumption)\b|\b(?:revenue|assumption)\b.{0,120}\bchallenge\b/.test(normalized);
  const dealRecheck = /\brecheck\b.{0,120}\bdeal\b.{0,120}\b(?:ic|investment committee)\b/.test(normalized);
  const icDeck = /\b(?:turn|create|make|prepare|build)\b.{0,150}\b(?:ic|investment committee)\b.{0,40}\b(?:deck|slides|presentation)\b/.test(normalized);
  if (icDeck && !revenueChallenge) return {
    version: 1, statement: params.objective.trim(), mode: "all", source: "objective_first_policy",
    criteria: [
      { kind: "no_open_execution" },
      { kind: "all_objective_effects_verified", minimumCount: 1 },
      { kind: "private_equity_ic_deck_draft", dealId: params.dealId },
      { kind: "decision_evidence", minimumCount: 1, accepted: ["business_effect"] },
    ],
  };
  if (dealRecheck) return {
    version: 1,
    statement: params.objective.trim(),
    mode: "all",
    source: "objective_first_policy",
    criteria: [
      { kind: "no_open_execution" },
      { kind: "all_objective_effects_verified", minimumCount: 0 },
      { kind: "canonical_query", request: { intent: "pe_world_state", root: { entityType: "pe_deal", entityId: params.dealId } }, assertion: { path: ["root", "entityId"], operator: "eq", expected: params.dealId } },
      { kind: "canonical_query", request: { intent: "open_findings", dealId: params.dealId }, assertion: { path: ["status"], operator: "eq", expected: "ok" } },
      { kind: "canonical_query", request: { intent: "open_deal_risks", dealId: params.dealId }, assertion: { path: ["status"], operator: "eq", expected: "ok" } },
    ],
  };
  if (icPreparation) return {
    version: 1,
    statement: params.objective.trim(),
    mode: "all",
    source: "objective_first_policy",
    criteria: [
      { kind: "no_open_execution" },
      { kind: "all_objective_effects_verified", minimumCount: 0 },
      { kind: "private_equity_ic_preparation", dealId: params.dealId, ...(revenueChallenge ? { requireScenario: true } : {}) },
      { kind: "decision_evidence", minimumCount: 1, accepted: ["canonical_query", "business_effect"] },
    ],
  };
  const financialScenario = exactGrowthAndExitRequest(params.objective);
  if (financialScenario) return {
    version: 1,
    statement: params.objective.trim(),
    mode: "all",
    source: "objective_first_policy",
    criteria: [
      { kind: "no_open_execution" },
      { kind: "all_objective_effects_verified", minimumCount: 1 },
      { kind: "private_equity_underwriting_scenario", dealId: params.dealId, ...financialScenario },
      { kind: "decision_evidence", minimumCount: 1, accepted: ["business_effect"] },
    ],
  };
  let criterion: ObjectiveSuccessCriterion | null = null;
  const closingInstruction = normalized.replace(/(\b(?:as\s+of|since|by|at)\s+)(?:the\s+)?(?:close\s+of\s+business|cob)\b/g, "$1");
  if (/\bready\s+to\s+close\b|\bclose[- ]ready\b/.test(closingInstruction)) {
    criterion = { kind: "private_equity_truth", dealId: params.dealId, entityType: "pe_deal", entityId: params.dealId, requirement: { kind: "close_eligible" } };
  } else if (/\bclose(?:d|ing)?\b/.test(closingInstruction) && !params.subject) {
    criterion = { kind: "private_equity_truth", dealId: params.dealId, entityType: "pe_deal", entityId: params.dealId, requirement: { kind: "deal_closed" } };
  } else if (params.subject?.entityType === "pe_request") {
    criterion = { kind: "private_equity_truth", dealId: params.dealId, ...params.subject, requirement: { kind: "state_in", states: ["fulfilled"] } };
  } else if (params.subject?.entityType === "pe_finding") {
    criterion = { kind: "private_equity_truth", dealId: params.dealId, ...params.subject, requirement: { kind: "state_in", states: /\baccept/.test(normalized) ? ["accepted"] : ["resolved"] } };
  } else if (params.subject?.entityType === "pe_deal_risk") {
    criterion = { kind: "private_equity_truth", dealId: params.dealId, ...params.subject, requirement: { kind: "state_in", states: /\baccept/.test(normalized) ? ["accepted"] : ["resolved"] } };
  } else if (params.subject?.entityType === "pe_closing_condition") {
    criterion = { kind: "private_equity_truth", dealId: params.dealId, ...params.subject, requirement: { kind: "state_in", states: /\bwaiv/.test(normalized) ? ["waived"] : ["satisfied", "waived"] } };
  } else if (params.subject?.entityType === "pe_closing_item") {
    criterion = { kind: "private_equity_truth", dealId: params.dealId, ...params.subject, requirement: { kind: "state_in", states: ["verified"] } };
  }
  if (!criterion) return defaultObjectiveSuccessCondition(params.objective);
  return {
    version: 1,
    statement: params.objective.trim(),
    mode: "all",
    source: "objective_first_policy",
    criteria: [
      { kind: "no_open_execution" },
      { kind: "all_objective_effects_verified", minimumCount: 0 },
      criterion,
      { kind: "decision_evidence", minimumCount: 1, accepted: ["canonical_query", "business_effect", "matched_event"] },
    ],
  };
}

/** A redirect may change the requested outcome, but a Deal-scoped Objective
 * must retain its canonical Deal scope when no new explicit contract is given. */
export function redirectedObjectiveSuccessCondition(current: ObjectiveSuccessCondition, objective: string): ObjectiveSuccessCondition {
  const read = standaloneCanonicalRead(current)?.request;
  if (read && "dealId" in read) return privateEquityObjectiveSuccessCondition({ objective, dealId: read.dealId });
  const scoped = current.criteria.find((criterion) => criterion.kind === "private_equity_ic_preparation" || criterion.kind === "private_equity_ic_deck_draft" || criterion.kind === "private_equity_underwriting_scenario" || criterion.kind === "private_equity_truth");
  if (!scoped) return current.documentDecisionKind || current.criteria.some(criterion => criterion.kind === "manual_verification" && criterion.reason === WORLD_OUTCOME_VERIFICATION)
    ? privateEquityWorldObjectiveSuccessCondition(objective) : defaultObjectiveSuccessCondition(objective);
  const truthSubject = scoped.kind === "private_equity_truth" && scoped.entityType !== "pe_deal"
    ? { entityType: scoped.entityType, entityId: scoped.entityId } : undefined;
  return privateEquityObjectiveSuccessCondition({ objective, dealId: scoped.dealId, ...(truthSubject ? { subject: truthSubject } : {}) });
}

type EffectInspection = {
  id: string;
  domainActionId: string | null;
  status: string;
  effect: BusinessEffectSet;
  verification: BusinessEffectVerification | null;
};

export interface ObjectiveSuccessInspection {
  actions: Array<{ id: string; actionType: string; status: string }>;
  operations: Array<{ id: string; status: string }>;
  businessEffects: EffectInspection[];
  delegations: Array<{ id: string; status: string; acknowledgedAt?: string | null; acceptedAt?: string | null; completedAt?: string | null }>;
  computerRuns: Array<{ id: string; status: string; evidence?: unknown[] }>;
  eventWaits: Array<{ id: string; status: string; expectedEventType: string; matchedEventId?: string | null; objectiveRevision?: number | null; planRevisionId?: string | null }>;
  integrationEvents: Array<{ id: string; eventType: string; status: string; workId?: string | null; source?: string; trustClass?: string }>;
}

/** Reload the narrow evidence surface at the completion boundary. The planner's
 * earlier inspection is useful context, but it is not authoritative for a terminal
 * transition because effects and external events may have changed while it reasoned. */
export async function inspectCurrentObjectiveSuccessState(
  tenantId: string,
  workId: string,
  objectiveLoopId: string,
): Promise<ObjectiveSuccessInspection> {
  return withTenant(tenantId, async (db) => {
    const bounded = <T>(table: string, rows: T[]): T[] => {
      if (rows.length > MAX_HIGH_EGRESS_ROWS) {
        throw new Error(`Objective success read exceeded ${MAX_HIGH_EGRESS_ROWS} rows for ${table}; completion is stopped until the evidence is narrowed`);
      }
      return rows;
    };
    const actions = bounded("domain_actions", await db.select({ id: domainActions.id, actionType: domainActions.actionType, status: domainActions.status })
      .from(domainActions)
      .where(and(eq(domainActions.tenantId, tenantId), eq(domainActions.workId, workId)))
      .orderBy(asc(domainActions.createdAt), asc(domainActions.id))
      .limit(MAX_HIGH_EGRESS_ROWS + 1));
    const actionIds = actions.map((row) => row.id);
    const effects = actionIds.length === 0 ? [] : bounded("business_effects", await db.select({
      id: businessEffects.id,
      domainActionId: businessEffects.domainActionId,
      status: businessEffects.status,
      effect: businessEffects.effect,
      verification: businessEffects.verification,
    }).from(businessEffects).where(and(
      eq(businessEffects.tenantId, tenantId),
      inArray(businessEffects.domainActionId, actionIds),
    )).orderBy(asc(businessEffects.createdAt), asc(businessEffects.id)).limit(MAX_HIGH_EGRESS_ROWS + 1));
    const operations = bounded("business_operations", await db.select({ id: businessOperations.id, status: businessOperations.status })
      .from(businessOperations)
      .where(and(eq(businessOperations.tenantId, tenantId), eq(businessOperations.workId, workId)))
      .orderBy(asc(businessOperations.createdAt), asc(businessOperations.id))
      .limit(MAX_HIGH_EGRESS_ROWS + 1));
    const delegationRows = bounded("delegations", await db.select({
      id: delegations.id,
      status: delegations.status,
      acknowledgedAt: delegations.acknowledgedAt,
      acceptedAt: delegations.acceptedAt,
      completedAt: delegations.completedAt,
    }).from(delegations).where(and(eq(delegations.tenantId, tenantId), eq(delegations.workId, workId))).orderBy(asc(delegations.createdAt), asc(delegations.id)).limit(MAX_HIGH_EGRESS_ROWS + 1));
    const runRows = bounded("computer_runs", await db.select({ id: computerRuns.id, status: computerRuns.status, result: computerRuns.result })
      .from(computerRuns)
      .where(and(eq(computerRuns.tenantId, tenantId), eq(computerRuns.workId, workId)))
      .orderBy(asc(computerRuns.createdAt), asc(computerRuns.id))
      .limit(MAX_HIGH_EGRESS_ROWS + 1));
    const runIds = runRows.map((row) => row.id);
    const artifacts = runIds.length === 0 ? [] : bounded("computer_artifacts", await db.select({ id: computerArtifacts.id, runId: computerArtifacts.runId })
      .from(computerArtifacts)
      .where(and(eq(computerArtifacts.tenantId, tenantId), inArray(computerArtifacts.runId, runIds)))
      .orderBy(asc(computerArtifacts.createdAt), asc(computerArtifacts.id))
      .limit(MAX_HIGH_EGRESS_ROWS + 1));
    const waits = bounded("work_event_waits", await db.select({
      id: workEventWaits.id,
      status: workEventWaits.status,
      expectedEventType: workEventWaits.expectedEventType,
      matchedEventId: workEventWaits.matchedEventId,
      objectiveRevision: workEventWaits.objectiveRevision,
      planRevisionId: workEventWaits.planRevisionId,
    }).from(workEventWaits).where(and(
      eq(workEventWaits.tenantId, tenantId),
      eq(workEventWaits.workId, workId),
      eq(workEventWaits.objectiveLoopId, objectiveLoopId),
    )).orderBy(asc(workEventWaits.createdAt), asc(workEventWaits.id)).limit(MAX_HIGH_EGRESS_ROWS + 1));
    const matchedEventIds = waits.flatMap((row) => row.matchedEventId ? [row.matchedEventId] : []);
    const eventScope = matchedEventIds.length > 0
      ? or(eq(integrationEvents.workId, workId), inArray(integrationEvents.id, matchedEventIds))!
      : eq(integrationEvents.workId, workId);
    const events = bounded("integration_events", await db.select({
      id: integrationEvents.id,
      eventType: integrationEvents.eventType,
      status: integrationEvents.status,
      workId: integrationEvents.workId,
      source: integrationEvents.source,
      trustClass: integrationEvents.trustClass,
    }).from(integrationEvents).where(and(eq(integrationEvents.tenantId, tenantId), eventScope)).orderBy(asc(integrationEvents.receivedAt), asc(integrationEvents.id)).limit(MAX_HIGH_EGRESS_ROWS + 1));
    return {
      actions,
      operations,
      businessEffects: effects.map((row) => ({
        ...row,
        effect: row.effect as BusinessEffectSet,
        verification: row.verification as BusinessEffectVerification | null,
      })),
      delegations: delegationRows.map((row) => ({
        id: row.id,
        status: row.status,
        acknowledgedAt: row.acknowledgedAt?.toISOString() ?? null,
        acceptedAt: row.acceptedAt?.toISOString() ?? null,
        completedAt: row.completedAt?.toISOString() ?? null,
      })),
      computerRuns: runRows.map((run) => {
        const artifactEvidence = artifacts.filter((artifact) => artifact.runId === run.id);
        const result = run.result && typeof run.result === "object" && !Array.isArray(run.result) ? run.result as Record<string, unknown> : null;
        return {
          id: run.id,
          status: run.status,
          evidence: [
            ...artifactEvidence,
            ...(result?.verified === true ? [{ kind: "verified_computer_result", result }] : []),
          ],
        };
      }),
      eventWaits: waits,
      integrationEvents: events,
    };
  });
}

function atPath(value: unknown, path: Array<string | number>): unknown {
  let current = value;
  for (const segment of path) {
    if (typeof segment === "number") {
      if (!Array.isArray(current)) return undefined;
      current = current[segment];
    } else {
      if (!current || typeof current !== "object" || Array.isArray(current)) return undefined;
      current = (current as Record<string, unknown>)[segment];
    }
  }
  return current;
}

function partialMatch(actual: unknown, expected: unknown): boolean {
  if (!expected || typeof expected !== "object") return canonical(actual) === canonical(expected);
  if (Array.isArray(expected)) return Array.isArray(actual) && expected.every((item) => actual.some((candidate) => partialMatch(candidate, item)));
  if (!actual || typeof actual !== "object" || Array.isArray(actual)) return false;
  return Object.entries(expected as Record<string, unknown>).every(([key, value]) => partialMatch((actual as Record<string, unknown>)[key], value));
}

export function evaluateObjectiveAssertion(value: unknown, assertion: ObjectiveSuccessAssertion): { satisfied: boolean; actual: unknown } {
  const actual = atPath(value, assertion.path);
  let satisfied = false;
  switch (assertion.operator) {
    case "exists": satisfied = actual !== undefined && actual !== null; break;
    case "not_exists": satisfied = actual === undefined || actual === null; break;
    case "eq": satisfied = canonical(actual) === canonical(assertion.expected); break;
    case "not_eq": satisfied = canonical(actual) !== canonical(assertion.expected); break;
    case "gte": satisfied = typeof actual === "number" && typeof assertion.expected === "number" && actual >= assertion.expected; break;
    case "lte": satisfied = typeof actual === "number" && typeof assertion.expected === "number" && actual <= assertion.expected; break;
    case "contains": satisfied = typeof actual === "string" && typeof assertion.expected === "string" && actual.includes(assertion.expected); break;
    case "array_contains": satisfied = Array.isArray(actual) && actual.some((item) => partialMatch(item, assertion.expected)); break;
  }
  return { satisfied, actual };
}

function delegationReached(row: ObjectiveSuccessInspection["delegations"][number], required: "acknowledged" | "accepted" | "completed"): boolean {
  if (required === "completed") return row.status === "completed" || Boolean(row.completedAt);
  if (required === "accepted") return ["accepted", "completed"].includes(row.status) || Boolean(row.acceptedAt || row.completedAt);
  return ["acknowledged", "accepted", "completed"].includes(row.status) || Boolean(row.acknowledgedAt || row.acceptedAt || row.completedAt);
}

function verifiedEffect(effect: EffectInspection): boolean {
  return effect.status === "verified" && effect.verification?.state === "verified";
}

export function portfolioRebateReadback(
  effects: EffectInspection[], scope: { tenantId: string; planRevisionId?: string; loopId: string; workId: string },
) {
  const current = effects.filter(({ effect }) => effect.operation.name === ELIGIBILITY_ACTION
    && scope.planRevisionId && effect.delta.values.planRevisionId === scope.planRevisionId
    && effect.delta.values.objectiveLoopId === scope.loopId && effect.source.workId === scope.workId
    && effect.delta.values.rebateScope);
  const row = current.length === 1 ? current[0] : undefined;
  const code = (() => {
    if (!row) return current.length > 1 ? "portfolio_rebate_readback_ambiguous" : "portfolio_rebate_readback_required";
    const observation = record(row.verification?.observed?.latestObservation);
    if (observation.tenantId !== scope.tenantId || observation.businessEffectId !== row.id || observation.externalId !== row.id
        || observation.provider !== ELIGIBILITY_TEST_PROVIDER || observation.externalObjectType !== "portfolio_service_rebate_credit"
        || record(observation.evidence).mechanism !== "read_after_write"
        || !row.effect.bindings.some(binding => binding.provider === observation.provider && binding.tenantIntegrationId === observation.integrationId)) {
      return "portfolio_rebate_readback_required";
    }
    if (observation.classification === "divergent") return "portfolio_rebate_readback_divergent";
    if (observation.classification === "unknown" || observation.classification === "absent") return "portfolio_rebate_readback_unknown";
    if (!verifiedEffect(row) || observation.classification !== "present"
        || typeof observation.integrationId !== "string"
        || typeof observation.observedAt !== "string") return "portfolio_rebate_readback_required";
    const { providerProfileDigest: _, ...expected } = eligibilityProviderInputForEffect(row.effect);
    const checked = observeExternalEffect({
      tenantId: scope.tenantId, integrationId: observation.integrationId, businessEffectId: row.id,
      provider: ELIGIBILITY_TEST_PROVIDER, externalObjectType: "portfolio_service_rebate_credit",
      externalId: row.id, observedAt: observation.observedAt, evidence: { mechanism: "read_after_write" },
      expected: { ...expected, status: "credit_posted", postedCreditMinor: expected.grossMinor },
      observed: record(observation.observed),
    });
    return checked.classification === "present" ? "portfolio_rebate_readback_verified" : "portfolio_rebate_readback_divergent";
  })();
  return { code, effectId: row?.id };
}

function effectIsBusinessEvidence(effect: EffectInspection): boolean {
  if (!verifiedEffect(effect)) return false;
  if (effect.effect.expected.observation === "canonical_state" && effect.effect.expected.state) return true;
  return /\bcanonical\b/i.test(effect.verification?.basis ?? "");
}

/** Cite the exact completed IC review action only when its Work-scoped effect
 * already verifies canonical review readiness. The terminal verifier reloads
 * this effect again; this selection itself never grants completion. */
export function icReviewCompletionEvidence(inspection: ObjectiveSuccessInspection): Extract<ObjectiveCompletionEvidence, { kind: "business_effect" }> | null {
  const reviewIds = new Set(inspection.actions.filter((action) =>
    action.actionType === "request_ic_memo_review" && action.status === "completed").map((action) => action.id));
  const effect = inspection.businessEffects.find((item) => item.domainActionId && reviewIds.has(item.domainActionId)
    && item.effect.expected.observation === "canonical_state"
    && item.effect.expected.state?.state === "READY_FOR_REVIEW"
    && effectIsBusinessEvidence(item));
  return effect ? { kind: "business_effect", businessEffectId: effect.id } : null;
}

/** The completion check still validates the exact scenario and Run independently. */
export function underwritingCompletionEvidence(inspection: ObjectiveSuccessInspection): Extract<ObjectiveCompletionEvidence, { kind: "business_effect" }> | null {
  const actionIds = new Set(inspection.actions.filter((action) => action.actionType === "create_underwriting_run" && action.status === "completed").map((action) => action.id));
  const effect = inspection.businessEffects.find((item) => item.domainActionId && actionIds.has(item.domainActionId) && effectIsBusinessEvidence(item));
  return effect ? { kind: "business_effect", businessEffectId: effect.id } : null;
}

export function icDeckCompletionEvidence(inspection: ObjectiveSuccessInspection): Extract<ObjectiveCompletionEvidence, { kind: "business_effect" }> | null {
  const actionIds = new Set(inspection.actions.filter((action) => action.actionType === "create_ic_deck_draft" && action.status === "completed").map((action) => action.id));
  const effect = inspection.businessEffects.find((item) => item.domainActionId && actionIds.has(item.domainActionId) && effectIsBusinessEvidence(item));
  return effect ? { kind: "business_effect", businessEffectId: effect.id } : null;
}

async function privateEquityIcDeckCriterion(params: { tenantId: string; workId: string; dealId: string }): Promise<Omit<ObjectiveSuccessCriterionResult, "index" | "kind">> {
  const rows = await withTenant(params.tenantId, async (db) => (await db.execute(sql`
    SELECT action.id::text action_id,action.initiated_by actor_id,action.payload,
           effect.id::text effect_id,effect.observed_result,receipt.id::text receipt_id,
           link.document_id::text document_id
    FROM finnor_os.domain_actions action
    JOIN finnor_os.business_effects effect ON effect.tenant_id=action.tenant_id AND effect.domain_action_id=action.id
    JOIN finnor_os.decision_receipts receipt ON receipt.tenant_id=action.tenant_id AND receipt.domain_action_id=action.id
    JOIN finnor_os.pe_document_links link ON link.tenant_id=action.tenant_id AND link.deal_id=${params.dealId}::uuid
      AND link.entity_type='pe_ic_case' AND link.entity_id::text=action.payload->>'icCaseId'
      AND link.id::text=(effect.observed_result #>> '{entity,entityId}') AND link.archived_at IS NULL
    WHERE action.tenant_id=${params.tenantId}::uuid AND action.work_id=${params.workId}::uuid
      AND action.action_type='create_ic_deck_draft' AND action.status='completed'
      AND effect.status='verified' AND effect.verification->>'state'='verified'
      AND receipt.finalized_at IS NOT NULL AND receipt.failure IS NULL
    ORDER BY action.created_at DESC LIMIT 5
  `)).rows as Record<string, unknown>[]);
  for (const row of rows) {
    const payload = record(row.payload);
    const state = record(record(row.observed_result).canonicalState);
    const versionId = String(state.documentVersionId ?? "");
    if (payload.dealId !== params.dealId || !/^[0-9a-f-]{36}$/i.test(versionId)) continue;
    const actor = { tenantId: params.tenantId, userId: String(row.actor_id), role: "owner" as const };
    const artifact = await getArtifact(actor, String(row.document_id), versionId);
    const { bindings } = await artifactContext(actor, String(row.document_id), versionId);
    const textNodes = artifact.ir.nodes.filter((node) => node.kind === "shape" && typeof node.data.text === "string" && node.data.text.trim());
    const sourceKinds = new Set(bindings.map((binding) => String(binding.target_entity_type ?? binding.target_kind)));
    const anchorsValid = bindings.length > 0 && bindings.every((binding) => artifact.ir.nodes.some((node) => node.id === binding.anchor_id && node.hash === binding.anchor_hash));
    if (artifact.ir.kind !== "pptx" || artifact.document.external_id !== row.action_id || artifact.version.source_ref !== payload.templateVersionId
      || textNodes.some((node) => String(node.data.text).includes("{{")) || textNodes.length < 4 || !anchorsValid
      || !sourceKinds.has("pe_ic_case") || !sourceKinds.has("underwriting_run")) continue;
    return {
      satisfied: true, basis: "The exact Work-created presentation contains sourced IC and Underwriting content, persisted anchor bindings, verified template lineage, and a finalized action receipt.",
      evidenceRefs: [{ type: "document_version", id: versionId }, { type: "pe_ic_case", id: String(payload.icCaseId) }, { type: "business_effect", id: String(row.effect_id) }, { type: "decision_receipt", id: String(row.receipt_id) }],
      observed: { documentId: row.document_id, versionId, semanticHash: artifact.ir.semanticHash, sourceBindingCount: bindings.length, sourceKinds: [...sourceKinds] },
    };
  }
  return { satisfied: false, basis: "No verified Work-created IC presentation has populated, bound source content and its finalized receipt.", evidenceRefs: [], observed: { candidateCount: rows.length } };
}

export async function evaluateObjectiveQueryCriterion(params: {
  tenantId: string;
  workId: string;
  request: OperationalQueryRequest;
  assertion: ObjectiveSuccessAssertion;
  executionKey: string;
  loopId:string;
  criterionIndex?: number;
  renderAnswer?: boolean;
}): Promise<{ satisfied: boolean; basis: string; evidenceRefs: Array<{ type: string; id: string }>; observed: unknown; queryExecutionId?: string }> {
  if (isEconomicReadIntent(params.request.intent)) {
    if (!isEconomicReadMetadataAssertion(params.assertion) || params.criterionIndex === undefined) return { satisfied: false,
      basis: "Private financial facts are not a supported shared Objective assertion; the accepted condition was not weakened.",
      evidenceRefs: [], observed: { predicate: "PRIVATE_ECONOMIC_ASSERTION_UNSUPPORTED" } };
    try {
      const observation = await economicObjectiveQueryObservation({ tenantId: params.tenantId, workId: params.workId,
        loopId: params.loopId, request: EconomicReadRequestSchema.parse(params.request), criterionIndex: params.criterionIndex });
      const assertion = evaluateObjectiveAssertion(observation, params.assertion);
      return { satisfied: assertion.satisfied, basis: "The original native query receipt and current private use rights were independently checked.",
        evidenceRefs: [{ type: "work_query_execution", id: observation.execution.id }],
        observed: { path: params.assertion.path, operator: "eq", expected: params.assertion.expected, actual: assertion.actual },
        queryExecutionId: observation.execution.id };
    } catch { return { satisfied: false, basis: "The original native private query is unavailable under current custody or source rights.",
      evidenceRefs: [], observed: { predicate: "PRIVATE_ECONOMIC_QUERY_UNAVAILABLE" } }; }
  }
  const identity: { userId?: string; employeeId?: string; workInputId?: string } | null = params.renderAnswer || params.request.intent === "work_list" || params.request.intent === "economic_programme_v1" || params.request.intent === "harness_program_v1" || params.request.intent === "confidential_economic_computation_v1" || params.request.intent === "execution_proof_capsule_v1" || params.request.intent === "organization_transformation_v1" || params.request.intent === "closing_readiness" || params.request.intent === "pe_world_state" ? await withTenant(params.tenantId,async db=>{
    const [loop]=await db.select({createdBy:workObjectiveLoops.createdBy}).from(workObjectiveLoops).where(and(eq(workObjectiveLoops.tenantId,params.tenantId),eq(workObjectiveLoops.workId,params.workId),eq(workObjectiveLoops.id,params.loopId))).limit(1);
    const [input] = await db.select({ id: workInputs.id }).from(workInputs)
      .where(currentWorkInputMatch(params.tenantId, params.workId));
    if (loop && !loop.createdBy && input && !params.renderAnswer && params.request.intent === "work_list") {
      return { userId: "system:objective-loop" };
    }
    if(!loop?.createdBy||!input)return null;
    if (params.request.intent === "reviewed_analysis_v1" || params.request.intent === "organization_transformation_v1") {
      const [plan] = await db.select({ workInputId: workPlanRevisions.workInputId }).from(workPlanRevisions).where(and(
        eq(workPlanRevisions.tenantId, params.tenantId), eq(workPlanRevisions.workId, params.workId),
        eq(workPlanRevisions.objectiveLoopId, params.loopId), eq(workPlanRevisions.status, "active"),
      )).limit(1);
      if (!plan || plan.workInputId !== input.id) return null;
    }
    return {userId:loop.createdBy,employeeId:loop.createdBy,...(params.renderAnswer || ["harness_program_v1","economic_programme_v1","confidential_economic_computation_v1","execution_proof_capsule_v1","organization_transformation_v1"].includes(params.request.intent)?{workInputId:input.id}:{})};
  }):{};
  if (!identity) return { satisfied: false, basis: "Native verification requires the persisted current principal and Work input; no substitute identity was used.", evidenceRefs: [], observed: { predicate: "NATIVE_VERIFIER_PRINCIPAL_INPUT_REQUIRED" } };
  const result = await executeTenantOperationalQuery(params.tenantId, params.request as CanonicalOperationalQueryRequest, { workId: params.workId, executionKey: params.executionKey,...identity });
  const assertion = evaluateObjectiveAssertion(result, params.assertion);
  const executionId = result.execution?.id;
  const satisfied = assertion.satisfied && (!params.renderAnswer || result.execution?.status === "succeeded");
  const spokenSummary = params.renderAnswer && satisfied ? operationalQueryPresentation(result).summary : undefined;
  return {
    satisfied,
    basis: satisfied ? "The current Operational Query result satisfies the persisted assertion." : "The current Operational Query result does not satisfy the persisted assertion.",
    evidenceRefs: executionId ? [{ type: "work_query_execution", id: executionId }] : [],
    observed: { path: params.assertion.path, operator: params.assertion.operator, expected: params.assertion.expected, actual: assertion.actual, ...(spokenSummary ? { spokenSummary } : {}) },
    queryExecutionId: executionId,
  };
}

async function privateEquityTruthCriterion(params: {
  tenantId: string;
  criterion: Extract<ObjectiveSuccessCriterion, { kind: "private_equity_truth" }>;
}): Promise<Omit<ObjectiveSuccessCriterionResult, "index" | "kind">> {
  const ctx: PeMutationContext = { auth: { tenantId: params.tenantId, userId: "system:objective-success", role: "owner" } };
  const graph = await loadDealExecutionGraph(ctx, params.criterion.dealId);
  const eligibility = await evaluateDealCloseEligibility(ctx, params.criterion.dealId);
  const collections: Partial<Record<typeof params.criterion.entityType, Array<Record<string, unknown>>>> = {
    pe_request: graph.requests,
    pe_finding: graph.findings,
    pe_deal_risk: graph.dealRisks,
    pe_closing_condition: graph.closingConditions,
    pe_closing_item: graph.closingItems,
  };
  const row = params.criterion.entityType === "pe_deal"
    ? (String(graph.deal.id) === params.criterion.entityId ? graph.deal : null)
    : collections[params.criterion.entityType]?.find((candidate) => String(candidate.id) === params.criterion.entityId) ?? null;
  let satisfied = false;
  let observed: Record<string, unknown> = { entityType: params.criterion.entityType, entityId: params.criterion.entityId, missing: !row };
  if (row && params.criterion.requirement.kind === "state_in") {
    const state = String(row.state ?? row.status ?? "");
    const invalidWaiver = params.criterion.entityType === "pe_closing_condition" && state === "waived"
      && eligibility.invalidWaivers.some((waiver) => waiver.id === params.criterion.entityId);
    satisfied = params.criterion.requirement.states.includes(state) && !invalidWaiver;
    observed = { state, acceptedStates: params.criterion.requirement.states, invalidWaiver };
  } else if (row && params.criterion.requirement.kind === "close_eligible") {
    satisfied = eligibility.eligible;
    observed = { eligibility };
  } else if (row && params.criterion.requirement.kind === "deal_closed") {
    const closeEvent = graph.businessEvents.find((event) => event.eventType === "pe_deal_closed" && String(event.entityId) === params.criterion.entityId);
    const receipt = graph.decisionReceipts.find((candidate) => candidate.id === row.closeDecisionReceiptId);
    const finalized = Boolean(receipt?.finalizedAt) && !receipt?.failure;
    satisfied = row.status === "closed" && Boolean(row.actualCloseAt) && Boolean(closeEvent) && finalized;
    observed = {
      state: row.status,
      actualCloseAt: row.actualCloseAt ?? null,
      closeEventId: closeEvent?.id ?? null,
      decisionReceiptId: receipt?.id ?? null,
      receiptFinalized: finalized,
    };
  }
  return {
    satisfied,
    basis: satisfied
      ? "Current PE2 canonical truth satisfies the persisted objective contract."
      : "Current PE2 canonical truth does not yet satisfy the persisted objective contract.",
    evidenceRefs: row ? [{ type: params.criterion.entityType, id: params.criterion.entityId }] : [],
    observed,
  };
}

/** A prepared IC case has a new, Work-linked underwriting and memo basis. The
 * existing historical Atlas pin alone cannot satisfy a fresh Objective. */
export function assessPrivateEquityIcPreparation(input: {
  workspace: IcWorkspaceReadModel;
  workId: string;
  workCreatedAt: Date | string;
  memoContentVerified: boolean;
  requireScenario?: boolean;
  scenarioHasOverrides?: boolean;
}): { satisfied: boolean; gaps: string[] } {
  const { workspace } = input;
  const preparedStates = new Set(["READY_FOR_REVIEW", "QUESTIONS_OPEN", "READY_FOR_VOTE", "VOTING", "CONDITIONS_PENDING"]);
  const workTime = new Date(input.workCreatedAt).getTime();
  const runTime = new Date(String(workspace.underwriting?.run.computedAt ?? "")).getTime();
  const memoTime = new Date(String(workspace.artifacts.memo?.createdAt ?? "")).getTime();
  const gaps = [
    ...(!preparedStates.has(String(workspace.case.state)) ? ["IC_CASE_NOT_PREPARED"] : []),
    ...(!workspace.underwriting?.eligibleUnderPinnedPolicy ? ["UNDERWRITING_BASIS_NOT_ELIGIBLE"] : []),
    ...(workspace.underwriting?.run.workId !== input.workId ? ["UNDERWRITING_NOT_LINKED_TO_WORK"] : []),
    ...(!Number.isFinite(workTime) || !Number.isFinite(runTime) || runTime < workTime ? ["NO_FRESH_UNDERWRITING_RUN"] : []),
    ...(input.requireScenario && !input.scenarioHasOverrides ? ["NO_UNDERWRITING_SCENARIO"] : []),
    ...(!workspace.memo || !workspace.artifacts.memo ? ["MEMO_VERSION_MISSING"] : []),
    ...(!Number.isFinite(workTime) || !Number.isFinite(memoTime) || memoTime < workTime ? ["NO_FRESH_MEMO_VERSION"] : []),
    ...(!input.memoContentVerified || workspace.artifacts.memo?.parseStatus !== "parsed" ? ["MEMO_CONTENT_NOT_VERIFIED"] : []),
    ...(workspace.memo?.sourceCompleteness !== "COMPLETE" ? ["MEMO_SOURCE_INCOMPLETE"] : []),
    ...(!workspace.currentRecommendation
      || workspace.currentRecommendation.memoId !== workspace.case.currentMemoId
      || workspace.currentRecommendation.underwritingRunId !== workspace.case.primaryUnderwritingRunId
      ? ["RECOMMENDATION_BASIS_MISMATCH"] : []),
    ...(workspace.readiness.blockers.length ? ["IC_READINESS_BLOCKED"] : []),
  ];
  return { satisfied: gaps.length === 0, gaps };
}

async function privateEquityIcPreparationCriterion(params: {
  tenantId: string;
  workId: string;
  dealId: string;
  requireScenario?: boolean;
}): Promise<Omit<ObjectiveSuccessCriterionResult, "index" | "kind">> {
  const { work, caseIds } = await withTenant(params.tenantId, async (db) => {
    const [work] = await db.select({ createdAt: works.createdAt, employeeId: users.id }).from(works)
      .leftJoin(users, and(eq(users.tenantId, works.tenantId), eq(users.status, "active"),
        sql`${users.id} = coalesce(${works.currentOwnerId}, ${works.createdBy})`))
      .where(and(eq(works.tenantId, params.tenantId), eq(works.id, params.workId))).limit(1);
    const links = await db.select({ entityId: workEntityLinks.entityId }).from(workEntityLinks).where(and(
      eq(workEntityLinks.tenantId, params.tenantId),
      eq(workEntityLinks.workId, params.workId),
      eq(workEntityLinks.entityType, "pe_ic_case"),
      inArray(workEntityLinks.relationship, ["about", "target", "result"]),
    )).limit(26);
    return { work, caseIds: links.map((link) => link.entityId) };
  });
  if (!work || caseIds.length === 0 || caseIds.length > 25) return {
    satisfied: false,
    basis: caseIds.length > 25 ? "Too many IC Case links to verify exactly." : "No exact IC Case is linked to this Work.",
    evidenceRefs: [],
    observed: { linkedCaseCount: caseIds.length },
  };
  if (!work.employeeId) return {
    satisfied: false,
    basis: "Committee preparation verification requires a current responsible employee for this Work.",
    evidenceRefs: [],
  };
  const ctx: PeMutationContext = { auth: { tenantId: params.tenantId, userId: work.employeeId, employeeId: work.employeeId, role: "owner" } };
  const observations: Array<{ caseId: string; gaps: string[] }> = [];
  for (const caseId of caseIds) {
    const workspace = await getIcWorkspace(ctx, { icCaseId: caseId });
    if (workspace.case.dealId !== params.dealId) {
      observations.push({ caseId, gaps: ["IC_CASE_WRONG_DEAL"] });
      continue;
    }
    const versionId = workspace.artifacts.memo?.documentVersionId;
    const memoContentVerified = typeof versionId === "string" && await peTransaction(ctx, async (_db, client) => {
      const result = await client.query<{ valid: boolean }>(
        `SELECT EXISTS (
          SELECT 1 FROM finnor_os.document_version_contents content
          JOIN finnor_os.document_versions version
            ON version.tenant_id=content.tenant_id AND version.id=content.version_id
          WHERE content.tenant_id=$1 AND content.version_id=$2
            AND content.storage_backend='postgres' AND content.bytes IS NOT NULL
            AND content.sha256=version.byte_sha256 AND content.size_bytes=version.size_bytes
        ) valid`,
        [params.tenantId, versionId],
      );
      return result.rows[0]?.valid === true;
    }, { readOnly: true });
    const scenarioId = workspace.underwriting?.run.scenarioId;
    const scenarioHasOverrides = params.requireScenario && typeof scenarioId === "string" && await peTransaction(ctx, async (_db, client) => {
      const result = await client.query<{ overrides: unknown }>(
        `SELECT definition->'overrides' overrides FROM finnor_os.underwriting_scenarios
         WHERE tenant_id=$1 AND id=$2`,
        [params.tenantId, scenarioId],
      );
      const overrides = result.rows[0]?.overrides;
      return Array.isArray(overrides) && overrides.length > 0;
    }, { readOnly: true });
    const assessment = assessPrivateEquityIcPreparation({
      workspace,
      workId: params.workId,
      workCreatedAt: work.createdAt,
      memoContentVerified,
      requireScenario: params.requireScenario,
      scenarioHasOverrides,
    });
    if (assessment.satisfied) return {
      satisfied: true,
      basis: "The Work-linked IC Case has a fresh eligible underwriting run, persisted memo content, exact recommendation, and an unblocked review basis.",
      evidenceRefs: [
        { type: "pe_ic_case", id: caseId },
        { type: "underwriting_run", id: String(workspace.case.primaryUnderwritingRunId) },
        { type: "document_version", id: String(versionId) },
        { type: "pe_ic_recommendation", id: String(workspace.case.currentRecommendationId) },
      ],
      observed: { caseId, state: workspace.case.state, asOf: workspace.asOf },
    };
    observations.push({ caseId, gaps: assessment.gaps });
  }
  return {
    satisfied: false,
    basis: "No Work-linked IC Case has a fresh, verified underwriting and Artifact basis ready for review.",
    evidenceRefs: observations.map((row) => ({ type: "pe_ic_case", id: row.caseId })),
    observed: observations,
  };
}

/** Verify the requested financial deltas against the current immutable base and
 * Work-linked branch records. A similar Scenario from another Work cannot pass. */
async function privateEquityUnderwritingScenarioCriterion(params: {
  tenantId: string; workId: string; dealId: string; growthDecreaseBps: number; exitMultiple: string;
}): Promise<Omit<ObjectiveSuccessCriterionResult, "index" | "kind">> {
  const rows = await withTenant(params.tenantId, async (db) => (await db.execute(sql`
    SELECT action.id::text action_id,action.status action_status,action.payload,
           effect.id::text effect_id,effect.status effect_status,effect.verification,effect.observed_result,
           receipt.id::text receipt_id,receipt.finalized_at,receipt.failure receipt_failure,
           branch.id::text branch_id,branch.status branch_status,branch.validity branch_validity,
           branch.investment_case_id::text investment_case_id,branch.model_version_id::text model_version_id,
           branch.world_at branch_world_at,branch.input_snapshot branch_snapshot,
           scenario.id::text scenario_id,scenario.definition scenario_definition,
           base.id::text base_id,base.status base_status,base.validity base_validity,
           base.investment_case_id::text base_investment_case_id,base.model_version_id::text base_model_version_id,
           base.world_at base_world_at,base.scenario_id::text base_scenario_id,base.input_snapshot base_snapshot,
           investment.deal_id::text deal_id
    FROM finnor_os.domain_actions action
    JOIN finnor_os.business_effects effect ON effect.tenant_id=action.tenant_id AND effect.domain_action_id=action.id
    JOIN finnor_os.decision_receipts receipt ON receipt.tenant_id=action.tenant_id AND receipt.domain_action_id=action.id
    JOIN finnor_os.underwriting_runs branch ON branch.tenant_id=action.tenant_id
      AND branch.work_id=action.work_id AND branch.id::text=(effect.observed_result #>> '{entity,entityId}')
    JOIN finnor_os.underwriting_scenarios scenario ON scenario.tenant_id=branch.tenant_id AND scenario.id=branch.scenario_id
    JOIN finnor_os.underwriting_runs base ON base.tenant_id=branch.tenant_id AND base.id::text=action.payload->>'baseRunId'
    JOIN finnor_os.pe_investment_cases investment ON investment.tenant_id=branch.tenant_id AND investment.id=branch.investment_case_id
    WHERE action.tenant_id=${params.tenantId}::uuid AND action.work_id=${params.workId}::uuid
      AND action.action_type='create_underwriting_run'
    ORDER BY action.created_at DESC LIMIT 10
  `)).rows as Record<string, unknown>[]);
  const gaps: Array<{ actionId: unknown; reason: string }> = [];
  for (const row of rows) {
    const payload = record(row.payload);
    const effectResult = record(row.observed_result);
    const effectEntity = record(effectResult.entity);
    const effectVerification = record(row.verification);
    const baseSnapshot = record(row.base_snapshot);
    const branchSnapshot = record(row.branch_snapshot);
    const baseValues = record(baseSnapshot.values);
    const branchValues = record(branchSnapshot.values);
    const baseGrowth = record(record(baseValues["operating.revenue_growth"]).value);
    const branchGrowth = record(record(branchValues["operating.revenue_growth"]).value);
    const basePeriods = Object.keys(baseGrowth).sort();
    const scenarioOverrides = record(row.scenario_definition).overrides;
    const overrides = Array.isArray(scenarioOverrides) ? scenarioOverrides.map(record) : [];
    const expectedGrowth = Object.fromEntries(basePeriods.map((period) => [period, growthRateLessBps(baseGrowth[period], params.growthDecreaseBps)]));
    const sameOtherInputs = Object.keys(baseValues).sort().join("|") === Object.keys(branchValues).sort().join("|")
      && Object.keys(baseValues).filter((nodeId) => !["operating.revenue_growth", "exit.multiple"].includes(nodeId))
        .every((nodeId) => canonical(baseValues[nodeId]) === canonical(branchValues[nodeId]));
    const exact = row.deal_id === params.dealId && payload.dealId === params.dealId
      && payload.baseRunId === row.base_id && payload.modelVersionId === row.model_version_id
      && payload.investmentCaseId === row.investment_case_id
      && row.action_status === "completed" && row.effect_status === "verified" && effectVerification.state === "verified"
      && row.finalized_at && !row.receipt_failure
      && effectEntity.entityType === "underwriting_run" && effectEntity.entityId === row.branch_id
      && row.branch_status === "SUCCEEDED" && row.branch_validity === "VALID"
      && row.base_status === "SUCCEEDED" && row.base_validity === "VALID" && !row.base_scenario_id
      && row.base_model_version_id === row.model_version_id && row.base_investment_case_id === row.investment_case_id
      && new Date(String(row.base_world_at)).getTime() === new Date(String(row.branch_world_at)).getTime()
      && basePeriods.length > 0 && basePeriods.length <= 240
      && Object.values(expectedGrowth).every((value) => value !== null)
      && canonical(branchGrowth) === canonical(expectedGrowth)
      && record(branchValues["exit.multiple"]).value === params.exitMultiple
      && overrides.length === 2
      && overrides.some((item) => item.nodeId === "operating.revenue_growth" && canonical(item.value) === canonical(expectedGrowth))
      && overrides.some((item) => item.nodeId === "exit.multiple" && item.value === params.exitMultiple)
      && sameOtherInputs;
    if (exact) return {
      satisfied: true,
      basis: `The Work-linked valid Run changed every recorded growth-rate period by exactly ${params.growthDecreaseBps}bps and set the exit multiple to ${params.exitMultiple}x; the base Run is unchanged.`,
      evidenceRefs: [
        { type: "underwriting_run", id: String(row.base_id) },
        { type: "underwriting_scenario", id: String(row.scenario_id) },
        { type: "underwriting_run", id: String(row.branch_id) },
        { type: "business_effect", id: String(row.effect_id) },
        { type: "decision_receipt", id: String(row.receipt_id) },
      ],
      observed: { baseRunId: row.base_id, scenarioId: row.scenario_id, branchRunId: row.branch_id, baseGrowth, branchGrowth, exitMultiple: params.exitMultiple },
    };
    gaps.push({ actionId: row.action_id, reason: "The exact governed Scenario, valid Run, Business Effect, receipt, or base comparison is incomplete." });
  }
  return { satisfied: false, basis: "No Work-linked, verified underwriting Run satisfies both requested financial deltas.", evidenceRefs: [], observed: { candidateCount: rows.length, gaps } };
}

export async function evaluateObjectiveSuccessCondition(params: {
  tenantId: string;
  workId: string;
  loopId: string;
  stepNumber: number;
  planRevisionId?: string;
  objectiveRevision?: number;
  condition: ObjectiveSuccessCondition;
  inspection: ObjectiveSuccessInspection;
  evidence: ObjectiveCompletionEvidence[];
}): Promise<ObjectiveSuccessVerification> {
  const results: ObjectiveSuccessCriterionResult[] = [];
  const queryExecutionIds: string[] = [];
  const standaloneRead = standaloneCanonicalRead(params.condition);
  const add = (index: number, criterion: ObjectiveSuccessCriterion, result: Omit<ObjectiveSuccessCriterionResult, "index" | "kind">) => results.push({ index, kind: criterion.kind, ...result });
  // A document can trigger a new continuation plan within one objective
  // revision. It cannot serve as proof for a replacement objective.
  const eventsById = new Map(params.inspection.integrationEvents.map(event => [event.id, event]));
  const matchedWaits = params.inspection.eventWaits.filter(wait => {
    const event = wait.matchedEventId && eventsById.get(wait.matchedEventId);
    return wait.status === "satisfied" && event && event.status === "matched"
      && event.eventType === wait.expectedEventType && (event.workId == null || event.workId === params.workId)
      && (params.objectiveRevision !== undefined ? wait.objectiveRevision === params.objectiveRevision
        : !params.planRevisionId || wait.planRevisionId === params.planRevisionId);
  });
  const rebateReadback = params.condition.documentDecisionKind === "portfolio_rebate"
    ? portfolioRebateReadback(params.inspection.businessEffects, params)
    : undefined;
  const rebateEffectId = rebateReadback?.code === "portfolio_rebate_readback_verified" ? rebateReadback.effectId : undefined;
  let evidence = rebateEffectId
    && params.condition.criteria.some((criterion) => criterion.kind === "decision_evidence" && criterion.accepted.includes("business_effect"))
    && !params.evidence.some((item) => item.kind === "business_effect" && item.businessEffectId === rebateEffectId)
    ? [...params.evidence, { kind: "business_effect" as const, businessEffectId: rebateEffectId }]
    : params.evidence;
  if (params.planRevisionId && params.condition.criteria.some(criterion =>
    criterion.kind === "decision_evidence" && criterion.accepted.includes("matched_event"))) {
    const matched = new Set(matchedWaits.filter(wait =>
      wait.planRevisionId === params.planRevisionId && wait.status === "satisfied",
    ).map(wait => wait.matchedEventId));
    const cited = new Set(evidence.flatMap(item => item.kind === "matched_event" ? [item.integrationEventId] : []));
    evidence = [...evidence, ...params.inspection.integrationEvents
      .filter(event => event.source === PE_PREREQUISITE_SOURCE && event.trustClass === "trusted_runtime"
        && matched.has(event.id) && !cited.has(event.id))
      .map(event => ({ kind: "matched_event" as const, integrationEventId: event.id }))];
  }

  evidence = distinctCitations(evidence);
  // Scope reuse to this verification snapshot. The same citation in two
  // criteria must consume only the read already charged to this objective.
  const checks = new Map<ObjectiveCompletionEvidence, ObjectiveSuccessCriterionResult>();
  const validateEvidence = async (item: ObjectiveCompletionEvidence, index: number): Promise<ObjectiveSuccessCriterionResult> => {
    if (item.kind === "canonical_query") {
      const result = await evaluateObjectiveQueryCriterion({ renderAnswer: item.request.intent === "reviewed_analysis_v1",
        tenantId: params.tenantId, workId: params.workId, request: item.request, assertion: item.assertion, loopId:params.loopId, executionKey: `objective:${params.loopId}:step:${params.stepNumber}:success:evidence:${index}` });
      if (result.queryExecutionId) queryExecutionIds.push(result.queryExecutionId);
      return { index, kind: "decision_evidence", satisfied: result.satisfied, basis: result.basis, evidenceRefs: result.evidenceRefs, observed: result.observed };
    }
    if (item.kind === "business_effect") {
      const effect = params.inspection.businessEffects.find((row) => row.id === item.businessEffectId);
      if (effect && effect.id === rebateEffectId) {
        return { index, kind: "decision_evidence", satisfied: true,
          basis: "The exact objective Business Effect is verified by independent vendor-credit readback.",
          evidenceRefs: [{ type: "business_effect", id: effect.id }] };
      }
      const satisfied = Boolean(effect && effectIsBusinessEvidence(effect));
      return { index, kind: "decision_evidence", satisfied, basis: satisfied ? "The exact objective Business Effect is verified by canonical business state." : "The cited Business Effect is missing, unverified, or proves only provider/workflow completion.", evidenceRefs: effect ? [{ type: "business_effect", id: effect.id }] : [] };
    }
    if (item.kind === "matched_event") {
      const event = eventsById.get(item.integrationEventId);
      const wait = matchedWaits.find(row => row.matchedEventId === item.integrationEventId
        && (!params.planRevisionId || row.planRevisionId === params.planRevisionId));
      const satisfied = Boolean(event && wait);
      return { index, kind: "decision_evidence", satisfied, basis: satisfied ? "The exact tenant-scoped wait was satisfied by the cited integration event." : "The cited event did not satisfy an exact wait owned by this objective.", evidenceRefs: event ? [{ type: "integration_event", id: event.id }, ...(wait ? [{ type: "work_event_wait", id: wait.id }] : [])] : [] };
    }
    if (item.kind === "delegation") {
      const delegation = params.inspection.delegations.find((row) => row.id === item.delegationId);
      const satisfied = Boolean(delegation && delegationReached(delegation, item.requiredStatus));
      return { index, kind: "decision_evidence", satisfied, basis: satisfied ? `The exact delegation reached ${item.requiredStatus}.` : `The exact delegation has not reached ${item.requiredStatus}.`, evidenceRefs: delegation ? [{ type: "delegation", id: delegation.id }] : [] };
    }
    const run = params.inspection.computerRuns.find((row) => row.id === item.computerRunId);
    const evidenceSatisfied = item.evidenceRequired === false || Boolean(run?.evidence?.length);
    const satisfied = run?.status === "succeeded" && evidenceSatisfied;
    return { index, kind: "decision_evidence", satisfied, basis: satisfied ? "The exact governed computer run succeeded with the required evidence." : "The exact governed computer run is not a verified success with required evidence.", evidenceRefs: run ? [{ type: "computer_run", id: run.id }] : [] };
  };

  for (let index = 0; index < params.condition.criteria.length; index += 1) {
    const criterion = params.condition.criteria[index]!;
    if (criterion.kind === "no_open_execution") {
      const openActions = params.inspection.actions.filter((row) => ["draft", "pending", "approved", "executing", "needs_human_review", "blocked_integration_unavailable"].includes(row.status));
      const openOperations = params.inspection.operations.filter((row) => ["awaiting_approval", "queued", "running", "needs_human_review"].includes(row.status));
      add(index, criterion, { satisfied: openActions.length === 0 && openOperations.length === 0, basis: openActions.length || openOperations.length ? "Execution, approval, or recovery responsibility is still open." : "No objective execution or approval responsibility remains open.", evidenceRefs: [...openActions.map((row) => ({ type: "domain_action", id: row.id })), ...openOperations.map((row) => ({ type: "business_operation", id: row.id }))] });
    } else if (criterion.kind === "all_objective_effects_verified") {
      const effects = params.inspection.businessEffects;
      const satisfied = effects.length >= criterion.minimumCount && effects.every(verifiedEffect);
      add(index, criterion, { satisfied, basis: satisfied ? `All ${effects.length} objective Business Effects are verified.` : `Only ${effects.filter(verifiedEffect).length} of ${effects.length} objective Business Effects are verified; minimum ${criterion.minimumCount}.`, evidenceRefs: effects.map((row) => ({ type: "business_effect", id: row.id })), observed: effects.map((row) => ({ id: row.id, status: row.status, verification: row.verification?.state ?? null })) });
    } else if (criterion.kind === "canonical_query") {
      const result = await evaluateObjectiveQueryCriterion({ tenantId: params.tenantId, workId: params.workId, request: criterion.request, assertion: criterion.assertion,
        loopId: params.loopId, criterionIndex: index, renderAnswer: Boolean(standaloneRead),
        executionKey: `objective:${params.loopId}:step:${params.stepNumber}:success:criterion:${index}` });
      if (result.queryExecutionId) queryExecutionIds.push(result.queryExecutionId);
      add(index, criterion, result);
    } else if (criterion.kind === "private_equity_truth") {
      add(index, criterion, await privateEquityTruthCriterion({ tenantId: params.tenantId, criterion }));
    } else if (criterion.kind === "private_equity_ic_preparation") {
      add(index, criterion, await privateEquityIcPreparationCriterion({ tenantId: params.tenantId, workId: params.workId, dealId: criterion.dealId, requireScenario: criterion.requireScenario }));
    } else if (criterion.kind === "private_equity_ic_deck_draft") {
      add(index, criterion, await privateEquityIcDeckCriterion({ tenantId: params.tenantId, workId: params.workId, dealId: criterion.dealId }));
    } else if (criterion.kind === "private_equity_underwriting_scenario") {
      add(index, criterion, await privateEquityUnderwritingScenarioCriterion({ tenantId: params.tenantId, workId: params.workId, ...criterion }));
    } else if (criterion.kind === "matched_wait") {
      const waits = [...new Map(matchedWaits
        .filter(row => !criterion.eventType || row.expectedEventType === criterion.eventType)
        .map(row => [row.matchedEventId, row])).values()];
      add(index, criterion, { satisfied: waits.length >= criterion.minimumCount, basis: `${waits.length} distinct matched events satisfy the required event outcome; minimum ${criterion.minimumCount}.`, evidenceRefs: waits.flatMap((row) => [{ type: "work_event_wait", id: row.id }, ...(row.matchedEventId ? [{ type: "integration_event", id: row.matchedEventId }] : [])]) });
    } else if (criterion.kind === "delegation_state") {
      const rows = params.inspection.delegations.filter((row) => delegationReached(row, criterion.requiredStatus));
      add(index, criterion, { satisfied: rows.length >= criterion.minimumCount, basis: `${rows.length} delegations reached ${criterion.requiredStatus}; minimum ${criterion.minimumCount}.`, evidenceRefs: rows.map((row) => ({ type: "delegation", id: row.id })) });
    } else if (criterion.kind === "computer_run_state") {
      const rows = params.inspection.computerRuns.filter((row) => row.status === criterion.requiredStatus && (!criterion.evidenceRequired || Boolean(row.evidence?.length)));
      add(index, criterion, { satisfied: rows.length >= criterion.minimumCount, basis: `${rows.length} governed computer runs reached verified success; minimum ${criterion.minimumCount}.`, evidenceRefs: rows.map((row) => ({ type: "computer_run", id: row.id })) });
    } else if (criterion.kind === "independently_attributed_net_profit") {
      const target = profitTarget(params.condition.statement);
      const ref = target && await (await import("./profit-records")).verifyProfitObjective(
        params.tenantId, params.workId, params.loopId, target).catch(() => null);
      add(index, criterion, { satisfied: Boolean(ref),
        basis: ref ? "Current independent attribution covers the matched reporting period, perimeter and all incremental costs."
          : "Independent finance and causal evidence for the accepted net profit target is unavailable.",
        evidenceRefs: ref ? [{ type: "s7_economic_assessment", id: ref }] : [] });
    } else if (criterion.kind === "verified_public_search") {
      add(index, criterion, await checkWebResearch({ ...params, statement: params.condition.statement }));
    } else if (criterion.kind === "decision_evidence") {
      const accepted = evidence.filter((item) => criterion.accepted.includes(item.kind));
      const checked: ObjectiveSuccessCriterionResult[] = [];
      const sources = new Set<string>();
      const verified: ObjectiveSuccessCriterionResult[] = [];
      for (const item of accepted) {
        const row = checks.get(item) ?? await validateEvidence(item, evidence.indexOf(item));
        checks.set(item, row);
        checked.push(row);
        const source = evidenceSource(item);
        if (row.satisfied && !sources.has(source)) {
          sources.add(source);
          verified.push(row);
        }
      }
      add(index, criterion, { satisfied: verified.length >= criterion.minimumCount, basis: `${verified.length} completion evidence items were deterministically verified; minimum ${criterion.minimumCount}.`, evidenceRefs: verified.flatMap((row) => row.evidenceRefs), observed: checked.map((row,i) => {
        const item = accepted[i];
        const data = row.observed;
        return { satisfied: row.satisfied, basis: row.basis,
          ...(item?.kind === "canonical_query" && item.request.intent === "reviewed_analysis_v1" && row.satisfied &&
            data && typeof data === "object" && "spokenSummary" in data ? {analysisSummary:data.spokenSummary} : {}) };
      }) });
    } else {
      add(index, criterion, { satisfied: false, basis: criterion.reason, evidenceRefs: [] });
    }
  }
  if (rebateReadback) {
    results.push({
      index: params.condition.criteria.length, kind: "decision_evidence",
      satisfied: rebateReadback.code === "portfolio_rebate_readback_verified",
      basis: "An exact independent vendor-credit readback is required for this portfolio rebate Objective.",
      evidenceRefs: rebateReadback.effectId ? [{ type: "business_effect", id: rebateReadback.effectId }] : [],
      observed: rebateReadback,
    });
  }
  // Continue gathering independent attribution before requesting final manual
  // review. Both requirements remain unsatisfied until their own proof exists.
  const awaitingAttribution = results.some(row => row.kind === "independently_attributed_net_profit" && !row.satisfied);
  const blocked = params.condition.criteria.some((criterion, index) =>
    criterion.kind === "manual_verification" && !results[index]?.satisfied
    && !(awaitingAttribution && isProfitGate(criterion)));
  return {
    version: 1,
    state: results.every((row) => row.satisfied) ? "verified" : blocked ? "blocked" : "unsatisfied",
    checkedAt: new Date().toISOString(),
    conditionHash: objectiveConditionHash(params.condition),
    results,
    evidence,
    queryExecutionIds,
  };
}

/** Server-owned discriminator. The public success-condition input cannot
 * mint it, and the general planner cannot satisfy the manual criterion. */
export function economicSuccessCondition(wording: string, workInputId: string, intent: Intent,
  explicit?: ObjectiveSuccessCondition): ObjectiveSuccessCondition {
  return parseObjectiveSuccessCondition({
    version: 1, mode: "all", source: "objective_first_policy", statement: wording,
    economic: { version: 1, kind: "independently_attributable", workInputId,
      ledgerVersion: "s7-field-test-net-profit-v1", intent },
    criteria: [
      { kind: "no_open_execution" }, { kind: "all_objective_effects_verified", minimumCount: 0 },
      { kind: "manual_verification", reason: "Require current independent finance and causal review against the original mandate and matched baseline." },
      ...(explicit?.criteria ?? []),
    ],
  });
}

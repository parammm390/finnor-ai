import type { DomainAction, OperatingInteractionContext } from "@finnor/shared-types";
import type { PlanGraph } from "@finnor/planning";
import type { OperationalQueryDecision } from "./fast-read-lane";
import { isConsequentialAction } from "./compiler";
import { INFORMATIONAL_QUESTION, REQUESTED_WORK, businessParameterChangeClauses, hasRequestedBusinessEffect, isDocumentFinancialReviewQuestion, isReadOnlyConversationQuestion, isSuppliedAnalysisQuestion, textInterpretationInstruction } from "./conversation-intent";
import { ATOMIC_VERB } from "./instruction-effects";
import { exactGrowthAndExitRequest } from "./objective-success";

export const INSTRUCTION_ROUTING_POLICY_VERSION = 1 as const;

export type InstructionExecutionModel = "QUERY" | "ATOMIC_EFFECT" | "OBJECTIVE" | "CONVERSATION";

export interface InstructionRouteDecision {
  version: typeof INSTRUCTION_ROUTING_POLICY_VERSION;
  route: InstructionExecutionModel;
  reasonCodes: string[];
  queryDecision?: OperationalQueryDecision;
}

const OBJECTIVE_SIGNALS = [
  /\b(?:and then|then|after|before|once|until|unless|if|when|whenever)\b/i,
  /\b(?:ensure|make sure|own (?:this|it)|take care of|handle|resolve|unstuck|coordinate|arrange|oversee)\b/i,
  /\b(?:wait|reply|respond|response|acknowledg|approval|approve|deadline|follow up later)\b/i,
  /\b(?:delegate|handoff|hand off|team|vendor|external party|deal party)\b.*\b(?:complete|finish|respond|confirm|accept)\b/i,
  /\b(?:recover|retry|replan|fallback|compensat|escalat|outage|failure)\b/i,
  /\b(?:across|multi[- ]?step|workflow|browser|computer)\b/i,
];

const DIRECT_TARGET = /(?:\b[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}\b|\+\d{8,15}\b|\b[^\s@]+@[^\s@]+\.[^\s@]+\b)/i;
const NAMED_TARGET = /\b(?:to|for|on)\s+(?:the\s+)?[\p{L}\d][\p{L}\d'’&.-]*(?:\s+[\p{L}\d][\p{L}\d'’&.-]*){0,5}\s*$/iu;
const PREPARED_EFFECT = /\b(?:this|that|already[- ]prepared|exact)\b.*\b(?:message|task|document|finding|risk|condition|record)\b/i;
const DELEGATED_WORK_REQUEST = /(?:^|[.!?;,\n]\s*|\b(?:and(?: then)?|then|also)\s+)(?:(?:please|can you|could you|would you|will you|i (?:need|want) you to)\s+)*(?:research|investigate|monitor|track|audit|recheck|verify|check|build|handle|ensure|make sure|keep (?:checking|watching)|wait|follow up|recover|retry|replan|escalate|use (?:the )?browser)\b/i;
const QUESTION_OBJECTIVE_LANGUAGE = [
  /\b(?:and then|then|after|before|once|until|unless|if|whenever)\b/i,
  ...OBJECTIVE_SIGNALS.slice(1),
];

function isLightweightInformationalQuestion(instruction: string, decision: OperationalQueryDecision): boolean {
  if (REQUESTED_WORK.test(instruction.trim())) return false;
  if (decision.route === "planner" && (decision.reason === "mutation_or_advice" || decision.reason === "external_or_ambiguous")) return false;
  const value = instruction.replace(/\s+/g, " ").trim();
  return INFORMATIONAL_QUESTION.test(value) && !QUESTION_OBJECTIVE_LANGUAGE.some((signal) => signal.test(value));
}

function exactContextTarget(context: OperatingInteractionContext | Record<string, unknown> | undefined): boolean {
  if (!context || typeof context !== "object" || Array.isArray(context)) return false;
  const row = context as Record<string, unknown>;
  const selected = Array.isArray(row.selectedEntities) ? row.selectedEntities : [];
  return selected.length === 1 || Boolean(row.focusedEntity) || typeof row.dealId === "string" || typeof row.partyId === "string";
}

function strictAtomicCandidate(instruction: string, context?: OperatingInteractionContext | Record<string, unknown>): boolean {
  const value = instruction.replace(/\s+/g, " ").trim();
  if (!ATOMIC_VERB.test(value)) return false;
  if (OBJECTIVE_SIGNALS.some((signal) => signal.test(value))) return false;
  if (/\s(?:and|&)\s/i.test(value) || /[;\n]/.test(value)) return false;
  return exactContextTarget(context) || DIRECT_TARGET.test(value) || NAMED_TARGET.test(value) || PREPARED_EFFECT.test(value);
}

/** The one business-level intake policy. The Operational Query Plane interpreter
 * supplies the typed read candidate; this policy owns the final execution model. */
export function classifyInstructionRoute(input: {
  instruction: string;
  fastReadDecision: OperationalQueryDecision;
  activeContext?: OperatingInteractionContext | Record<string, unknown>;
  conversational?: boolean;
}): InstructionRouteDecision {
  if (input.conversational) return { version: 1, route: "CONVERSATION", reasonCodes: ["non_business_conversation"] };
  const afterInterpretation = textInterpretationInstruction(input.instruction);
  if (isDocumentFinancialReviewQuestion(input.instruction)) return { version: 1, route: "CONVERSATION", reasonCodes: ["document_financial_review"] };
  if (businessParameterChangeClauses(input.instruction).length) {
    return { version: 1, route: "OBJECTIVE", reasonCodes: [exactGrowthAndExitRequest(input.instruction) ? "exact_underwriting_scenario" : "business_parameter_change"] };
  }
  if (afterInterpretation !== undefined) {
    const continuation = afterInterpretation.replace(/^(?:[.!?;,\s]|\b(?:and|then|also)\b)+/i, "");
    return continuation
      ? { version: 1, route: "OBJECTIVE", reasonCodes: ["business_work_detected"] }
      : { version: 1, route: "CONVERSATION", reasonCodes: ["pasted_text_interpretation"] };
  }
  if (isSuppliedAnalysisQuestion(input.instruction)) return { version: 1, route: "CONVERSATION", reasonCodes: ["supplied_conditional_analysis"] };
  const requestedEffect = hasRequestedBusinessEffect(input.instruction);
  if (!requestedEffect && input.fastReadDecision.route === "fast_read") {
    return { version: 1, route: "QUERY", reasonCodes: ["deterministic_canonical_read"], queryDecision: input.fastReadDecision };
  }
  if (!requestedEffect && isReadOnlyConversationQuestion(input.instruction)) {
    return { version: 1, route: "CONVERSATION", reasonCodes: ["private_conversation_recall"] };
  }
  // A plain informational question outside the typed business-read grammar is
  // still not an objective. Keep it on the lightweight answer lane; business
  // terms, mutations, and external/research requests remain fail-closed.
  const delegatedWork = DELEGATED_WORK_REQUEST.test(input.instruction);
  if (!requestedEffect && !delegatedWork && isLightweightInformationalQuestion(input.instruction, input.fastReadDecision)) {
    return { version: 1, route: "CONVERSATION", reasonCodes: ["lightweight_informational_question"] };
  }
  if (strictAtomicCandidate(input.instruction, input.activeContext)) {
    return { version: 1, route: "ATOMIC_EFFECT", reasonCodes: ["strict_single_effect_candidate"] };
  }
  const readRequiresPlanning = input.fastReadDecision.route === "planner"
    && ["mutation_or_advice", "external_or_ambiguous"].includes(input.fastReadDecision.reason);
  if (requestedEffect || readRequiresPlanning || delegatedWork || REQUESTED_WORK.test(input.instruction.trim())) {
    const objectiveSignals = OBJECTIVE_SIGNALS.flatMap((signal, index) => signal.test(input.instruction) ? [`objective_signal_${index + 1}`] : []);
    return { version: 1, route: "OBJECTIVE", reasonCodes: objectiveSignals.length ? objectiveSignals : ["business_work_detected"] };
  }
  return { version: 1, route: "CONVERSATION", reasonCodes: ["no_executable_intent"] };
}

const CONTINUATION_ACTION = /(?:workflow|delegate|handoff|hand_off|computer_task|clarification|manual_step)/i;

/** A strict atomic candidate is revalidated against the actual typed plan. This is
 * still the same routing policy, and fails toward Objective when the plan reveals a
 * dependency, workflow, read action, or other continuation requirement. */
export function finalizeInstructionRoute(
  preliminary: InstructionRouteDecision,
  actions: DomainAction[],
): InstructionRouteDecision {
  if (preliminary.route !== "ATOMIC_EFFECT") return preliminary;
  const action = actions[0];
  const dependencyCount = Array.isArray((action as DomainAction & { dependsOn?: unknown[] }).dependsOn)
    ? ((action as DomainAction & { dependsOn?: unknown[] }).dependsOn?.length ?? 0)
    : 0;
  const atomic = actions.length === 1
    && Boolean(action)
    && dependencyCount === 0
    && action!.compiledGraph?.kind === "single_action"
    && !CONTINUATION_ACTION.test(action!.actionType)
    && isConsequentialAction(action!.actionType, action!.payload);
  return atomic
    ? { ...preliminary, reasonCodes: [...preliminary.reasonCodes, "one_independent_effect_set"] }
    : { version: 1, route: "OBJECTIVE", reasonCodes: ["atomic_candidate_rejected_by_typed_plan"] };
}

/** Canonical P6 route refinement. Check nodes are completion coverage, not extra
 * effects; query/wait nodes or any action dependency make the Work an Objective. */
export function finalizeInstructionRouteFromPlan(
  preliminary: InstructionRouteDecision,
  graph: PlanGraph | null | undefined,
): InstructionRouteDecision {
  if (preliminary.route !== "ATOMIC_EFFECT") return preliminary;
  const actions = graph?.nodes.filter((node) => node.kind === "action") ?? [];
  const hasContinuation = graph?.nodes.some((node) => node.kind === "query" || node.kind === "wait") ?? true;
  const action = actions[0];
  const atomic = Boolean(graph)
    && actions.length === 1
    && !hasContinuation
    && action?.dependsOn.length === 0
    && !CONTINUATION_ACTION.test(action?.actionType ?? "")
    && Boolean(action && isConsequentialAction(action.actionType, action.payload));
  return atomic
    ? { ...preliminary, reasonCodes: [...preliminary.reasonCodes, "one_independent_effect_set"] }
    : { version: 1, route: "OBJECTIVE", reasonCodes: ["atomic_candidate_rejected_by_compiled_plan"] };
}

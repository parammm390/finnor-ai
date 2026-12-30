import { createHash } from "node:crypto";
import type {
  LearningMetricSlice,
  LearningObservation,
  LearningOutcomeClass,
  LearningProposedChange,
} from "./contracts";
import { MIN_ROUTING_SAMPLE_SIZE } from "./eligibility";

export interface OutcomeAttributionFacts {
  verifiedCompletion?: boolean;
  userCancelled?: boolean;
  humanRejected?: boolean;
  humanCorrected?: boolean;
  authorityDenied?: boolean;
  schemaOrCompileRejected?: boolean;
  providerUnavailable?: boolean;
  externalFailure?: boolean;
  staleWorldOrReplan?: boolean;
  timedOut?: boolean;
  businessOutcomeFailed?: boolean;
  planningFailed?: boolean;
  recovered?: boolean;
}

/** Ordered, deterministic attribution. Ambiguous/self-authored opinions remain unknown. */
export function attributeLearningOutcome(facts: OutcomeAttributionFacts): LearningOutcomeClass {
  if (facts.verifiedCompletion) return "verified_completion";
  if (facts.userCancelled) return "user_cancellation";
  if (facts.humanRejected) return "human_rejection";
  if (facts.humanCorrected) return "human_correction";
  if (facts.authorityDenied) return "authority_denial";
  if (facts.schemaOrCompileRejected) return "schema_compile_rejection";
  if (facts.providerUnavailable) return "provider_outage";
  if (facts.externalFailure) return "external_failure";
  if (facts.staleWorldOrReplan) return "stale_world_replan";
  if (facts.timedOut) return "timeout";
  if (facts.businessOutcomeFailed) return "business_outcome_failure";
  if (facts.planningFailed) return "agent_planning_failure";
  if (facts.recovered) return "recovery";
  return "unknown";
}

function percentile(sorted: number[], percentileValue: number): number | null {
  if (sorted.length === 0) return null;
  return sorted[Math.min(sorted.length - 1, Math.floor(percentileValue * sorted.length))] ?? null;
}

type MetricObservation = Pick<LearningObservation,
  "agentProfileId" | "agentRevisionId" | "capability" | "nodeKind" | "contextClass" |
  "verified" | "sourceRefs" | "outcomeClass" | "measuredMetrics"
>;

function metricKey(observation: MetricObservation): string {
  return [observation.agentProfileId, observation.agentRevisionId, observation.capability, observation.nodeKind, observation.contextClass].join("\u001f");
}

const QUALITY_FAILURES = new Set<LearningOutcomeClass>([
  "agent_planning_failure", "schema_compile_rejection", "business_outcome_failure", "timeout", "unknown",
]);
const QUALITY_EXCLUDED = new Set<LearningOutcomeClass>([
  "provider_outage", "external_failure", "authority_denial", "human_rejection", "human_correction", "stale_world_replan", "user_cancellation", "recovery",
]);

export function computeLearningMetrics(observations: readonly MetricObservation[]): LearningMetricSlice[] {
  const groups = new Map<string, MetricObservation[]>();
  for (const observation of observations) {
    if (!observation.verified || observation.sourceRefs.length === 0) continue;
    const key = metricKey(observation);
    const group = groups.get(key);
    if (group) group.push(observation);
    else groups.set(key, [observation]);
  }
  const metrics = [...groups.values()].map((rows): LearningMetricSlice => {
    const first = rows[0]!;
    let completions = 0, qualityFailures = 0, humanRejections = 0, humanCorrections = 0;
    let providerOutages = 0, externalFailures = 0, replans = 0, recoveries = 0;
    let knownCostUsd: number | null = null;
    const latencies: number[] = [];
    for (const { outcomeClass, measuredMetrics } of rows) {
      if (outcomeClass === "verified_completion") completions++;
      else if (QUALITY_FAILURES.has(outcomeClass)) qualityFailures++;
      else if (outcomeClass === "human_rejection") humanRejections++;
      else if (outcomeClass === "human_correction") humanCorrections++;
      else if (outcomeClass === "provider_outage") providerOutages++;
      else if (outcomeClass === "external_failure") externalFailures++;
      else if (outcomeClass === "stale_world_replan") replans++;
      else if (outcomeClass === "recovery") recoveries++;
      replans += measuredMetrics.replans ?? 0;
      recoveries += measuredMetrics.recoveries ?? 0;
      const { latencyMs, knownCostUsd: cost } = measuredMetrics;
      if (typeof latencyMs === "number" && Number.isFinite(latencyMs) && latencyMs >= 0) latencies.push(latencyMs);
      if (typeof cost === "number" && Number.isFinite(cost) && cost >= 0) knownCostUsd = (knownCostUsd ?? 0) + cost;
    }
    latencies.sort((a, b) => a - b);
    const qualityAttempts = completions + qualityFailures;
    const sampleState = qualityAttempts >= MIN_ROUTING_SAMPLE_SIZE ? "KNOWN" : "UNKNOWN";
    return {
      agentProfileId: first.agentProfileId,
      agentRevisionId: first.agentRevisionId,
      capability: first.capability,
      nodeKind: first.nodeKind,
      contextClass: first.contextClass,
      attemptCount: rows.length,
      verifiedCompletionCount: completions,
      qualityAttemptCount: qualityAttempts,
      qualityFailureCount: qualityFailures,
      humanRejectionCount: humanRejections,
      humanCorrectionCount: humanCorrections,
      providerOutageCount: providerOutages,
      externalFailureCount: externalFailures,
      replanCount: replans,
      recoveryCount: recoveries,
      medianLatencyMs: percentile(latencies, 0.5),
      p95LatencyMs: percentile(latencies, 0.95),
      knownCostUsd,
      sampleState,
      verifiedCompletionRate: sampleState === "KNOWN" ? completions / qualityAttempts : null,
      qualityFailureRate: sampleState === "KNOWN" ? qualityFailures / qualityAttempts : null,
      humanRejectionRate: rows.length >= MIN_ROUTING_SAMPLE_SIZE ? humanRejections / rows.length : null,
    };
  });
  // Compute each sort key once rather than rebuilding it for every comparison.
  return metrics.map(metric => ({
    metric, key: [metric.agentRevisionId, metric.capability, metric.nodeKind, metric.contextClass].join(":"),
  })).sort((a, b) => a.key.localeCompare(b.key)).map(item => item.metric);
}

const FORBIDDEN_GUIDANCE_KEYS = /(?:authority|policy|human.?only|vote|attest|approve|schema|compiler|evidence|business.?effect|recovery.?guarantee|source.?truth|code|prompt|database)/i;

export function assertSafeLearningChange(change: LearningProposedChange): void {
  const serialized = JSON.stringify(change);
  if (FORBIDDEN_GUIDANCE_KEYS.test(serialized)) throw new Error("Learning proposal attempts to modify a hard authority, truth, or compiler boundary");
  if (change.class === "routing_preference_adjustment" && (!Number.isFinite(change.weight) || change.weight < -0.25 || change.weight > 0.25)) {
    throw new Error("Routing preference adjustment must stay within the bounded [-0.25, 0.25] soft range");
  }
  if (change.class === "soft_planning_hint_update" && (!/^[a-z0-9_.-]{1,80}$/i.test(change.hintKey) || change.hint.length > 500)) {
    throw new Error("Soft planning hint is outside its bounded contract");
  }
}

export function proposalChangeForMetric(metric: LearningMetricSlice): LearningProposedChange | null {
  if (metric.sampleState !== "KNOWN" || metric.qualityAttemptCount < MIN_ROUTING_SAMPLE_SIZE) return null;
  if ((metric.qualityFailureRate ?? 0) >= 0.4) {
    return { class: "capability_quality_warning", capability: metric.capability, warning: `Verified quality failures are ${metric.qualityFailureCount}/${metric.qualityAttemptCount} for this exact revision and context.` };
  }
  if ((metric.verifiedCompletionRate ?? 0) >= 0.9 && metric.qualityAttemptCount >= 10) {
    return { class: "routing_preference_adjustment", capability: metric.capability, adjustment: "prefer", weight: 0.1 };
  }
  return null;
}

export function learningObservationHash(value: Omit<LearningObservation, "id" | "observationHash">): string {
  const canonical = (input: unknown): string => {
    if (input === null || typeof input !== "object") return JSON.stringify(input);
    if (Array.isArray(input)) return `[${input.map(canonical).join(",")}]`;
    const row = input as Record<string, unknown>;
    return `{${Object.keys(row).sort().map((key) => `${JSON.stringify(key)}:${canonical(row[key])}`).join(",")}}`;
  };
  return `sha256:${createHash("sha256").update(canonical(value)).digest("hex")}`;
}

export function isQualityExcluded(outcomeClass: LearningOutcomeClass): boolean {
  return QUALITY_EXCLUDED.has(outcomeClass);
}

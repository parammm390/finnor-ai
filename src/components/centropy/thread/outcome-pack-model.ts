import type { InstallationReadinessStage, OutcomePackId } from "../../../../finnor-os/packages/shared-types/src/outcome-packs"

import { dealChecks, dealMissionGap, type DealMissionCheck } from "../../../../finnor-os/packages/shared-types/src/deal-mission"
export { dealChecks, dealMissionGap, type DealMissionCheck }

export const INSTALLATION_STAGE_LABELS: Record<InstallationReadinessStage, string> = {
  not_configured: "Not configured",
  preflight_blocked: "Preflight blocked",
  preview_ready: "Preview ready (unaccepted)",
  shadow_verified: "Shadow verified (unaccepted)",
  awaiting_reviewer_acceptance: "Awaiting reviewer acceptance",
  ready_first_result_accepted: "First result accepted",
}

export function formatInstallationStage(stage: InstallationReadinessStage): string {
  return INSTALLATION_STAGE_LABELS[stage]
}

export function isInstallationStageAccepted(stage: InstallationReadinessStage): boolean {
  return stage === "ready_first_result_accepted"
}

export function buildReviewerReceiptPayload(params: {
  packId: OutcomePackId
  runId: string
  outcome: "accepted" | "rejected"
  note: string
  expectedTemplateFingerprint?: string
}) {
  const note = params.note.trim()
  if (!note || note.length > 2_000) {
    throw new Error("Provide a reviewer note between 1 and 2,000 characters")
  }
  return {
    packId: params.packId,
    runId: params.runId,
    outcome: params.outcome,
    note,
    ...(params.expectedTemplateFingerprint ? { expectedTemplateFingerprint: params.expectedTemplateFingerprint } : {}),
  }
}

/** A constrained general mission: the user names the objective and selects one canonical Deal check. */
export function buildGeneralDealMissionInput(params: { dealId: string; mode: "shadow" | "approval" | "autopilot"; objective: string; check: DealMissionCheck }) {
  const objective = params.objective.trim()
  if (!objective || objective.length > 10_000) throw new Error("State a bounded objective of at most 10,000 characters")
  const gap = dealMissionGap(objective,params.check)
  if (gap) throw Error(gap)
  const assertion = params.check === "closing_readiness"
    ? { path: ["eligible"], operator: "eq" as const, expected: true }
    : { path: ["rows", 0], operator: "not_exists" as const }
  return {
    mode: params.mode,
    objective,
    subjectRefs: [{ entityType: "pe_deal", entityId: params.dealId }],
    successCondition: {
      version: 1,
      statement: objective,
      mode: "all" as const,
      source: "explicit" as const,
      criteria: [
        { kind: "no_open_execution" as const },
        { kind: "all_objective_effects_verified" as const, minimumCount: 0 },
        { kind: "canonical_query" as const, request: { intent: params.check, dealId: params.dealId }, assertion },
        { kind: "decision_evidence" as const, minimumCount: 1, accepted: ["canonical_query" as const, "business_effect" as const, "matched_event" as const, "delegation" as const, "computer_run" as const] },
      ],
    },
  }
}

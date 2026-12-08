import { createHash } from "node:crypto";
import {
  INSTALLATION_TEMPLATE_CONTRACT_VERSION,
  OUTCOME_PACK_IDS,
  type InstallationActorRole,
  type InstallationFailurePreflightCheck,
  type InstallationPermissionPreflightCheck,
  type InstallationPreflightReport,
  type InstallationPreviewPlan,
  type InstallationReadinessStage,
  type InstallationReviewerReceipt,
  type InstallationSourcePreflightCheck,
  type InstallationTemplateContract,
  type InstallationTemplateSourceRequirement,
  type OutcomePackAutonomyMode,
  type OutcomePackId,
  type TenantContext,
} from "@finnor/shared-types";
import {
  MAX_HIGH_EGRESS_ROWS,
  authProfiles,
  canReadEmployeeWork,
  decisionReceipts,
  outcomePackRuns,
  readableEmployeeWorkIds,
  reconciliationCases,
  tenantIntegrations,
  tenantOutcomePackSettings,
  withTenant,
  workObjectiveLoops,
} from "@finnor/db";
import { and, desc, eq, inArray, like } from "drizzle-orm";
import { OUTCOME_PACK_DEFINITIONS, outcomePackFingerprint } from "./outcome-packs";

const USABLE_CONNECTION_STATUSES = new Set(["active", "degraded"]);
const BLOCKING_RECONCILIATION_TYPES = ["external_drift", "mapping_ambiguous", "stale_source", "auth_failure"] as const;
const REVIEWER_RECEIPT_KIND = "installation_reviewer_receipt" as const;

export class InstallationTemplateError extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly status = 400,
  ) {
    super(message);
    this.name = "InstallationTemplateError";
  }
}

function canonicalJson(value: unknown): string {
  if (value === undefined) return "null";
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  const row = value as Record<string, unknown>;
  return `{${Object.keys(row)
    .filter((key) => row[key] !== undefined)
    .sort()
    .map((key) => `${JSON.stringify(key)}:${canonicalJson(row[key])}`)
    .join(",")}}`;
}

function sha256(value: unknown): string {
  return createHash("sha256").update(canonicalJson(value)).digest("hex");
}

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function scopeSatisfied(requiredScope: string, grantedScopes: readonly string[]): boolean {
  const normalizedRequired = requiredScope.trim().toLowerCase();
  return grantedScopes.some((scope) => {
    const normalized = scope.trim().toLowerCase();
    return normalized === normalizedRequired || normalized.endsWith(`/${normalizedRequired}`);
  });
}

type TemplateBody = Omit<InstallationTemplateContract, "templateFingerprint">;

function buildTemplateContract(body: TemplateBody): InstallationTemplateContract {
  return {
    ...body,
    templateFingerprint: sha256(body),
  };
}

const COMMON_ROLLBACK_POLICY: InstallationTemplateContract["rollbackPolicy"] = {
  pauseBehavior: "Disabling the template pauses active runs and suspends active grants without deleting historical receipts.",
  revokeBehavior: "Revoking a connection or grant blocks all new dispatches immediately; template definitions remain untouched.",
  inFlightEffectRule: "Already-dispatched external effects must be reconciled against their destination before any retry.",
  historicalReceiptsPreserved: true,
};

function createDealTemplate(params: {
  packId: Exclude<OutcomePackId, "general_operator_objective">;
  responsibilitySummary: string;
  requiredSources: InstallationTemplateSourceRequirement[];
  sampleInput: InstallationTemplateContract["sampleInput"];
  expectedOutput: InstallationTemplateContract["expectedOutput"];
  runBudget: InstallationTemplateContract["runBudget"];
  reviewerAcceptanceCriteria: string[];
  escalationRule: string;
}): InstallationTemplateContract {
  const pack = OUTCOME_PACK_DEFINITIONS[params.packId];
  return buildTemplateContract({
    contractVersion: INSTALLATION_TEMPLATE_CONTRACT_VERSION,
    templateVersion: 1,
    packId: params.packId,
    packVersion: pack.version,
    packFingerprint: outcomePackFingerprint(pack),
    title: pack.title,
    responsibilitySummary: params.responsibilitySummary,
    requiresDealBinding: true,
    requiredSources: params.requiredSources,
    humanPermissions: {
      requesterRoles: ["owner", "participant"],
      reviewerRoles: ["owner"],
      effectApproverRoles: ["owner"],
      requireIndependentReviewer: true,
      visibilityBoundary: "A source connection makes records accessible to the system while individual users only see deals and outputs within their own tenant and work rights.",
    },
    sampleInput: params.sampleInput,
    knownFailureChecks: [
      {
        code: "pack_enabled",
        label: "Template enabled for tenant",
        severity: "blocker",
        remediation: "Enable this Outcome Pack in tenant operator controls before starting work.",
      },
      {
        code: "sources_verified",
        label: "Required sources connected, fresh, and scoped",
        severity: "blocker",
        remediation: "Connect and verify each required source with all declared scopes and fresh sync state.",
      },
      {
        code: "no_open_reconciliation",
        label: "No open source reconciliation conflicts",
        severity: "blocker",
        remediation: "Resolve open external_drift, mapping_ambiguous, stale_source, or auth_failure reconciliation cases.",
      },
      {
        code: "deal_bound",
        label: "Single unambiguous deal selected",
        severity: "blocker",
        remediation: "Select one exact active PE deal before previewing or starting this responsibility.",
      },
      {
        code: "actor_permitted",
        label: "Requester authorized for template",
        severity: "blocker",
        remediation: "Use an authorized workspace role to request this responsibility.",
      },
      {
        code: "independent_reviewer_receipt",
        label: "First real result accepted by an independent reviewer",
        severity: "warning",
        remediation: "Run a verified real execution and record an independent named reviewer acceptance receipt.",
      },
    ],
    expectedOutput: params.expectedOutput,
    runBudget: params.runBudget,
    reviewerContract: {
      roleDescription: "Named workspace owner independent of the run initiator",
      acceptanceCriteria: params.reviewerAcceptanceCriteria,
      forbidsSimulatedResults: true,
      requiresCurrentRightsCheck: true,
      requireIndependentReviewer: true,
    },
    deadlinePolicy: {
      defaultWindowMinutes: params.runBudget.defaultDeadlineMinutes,
      escalationRule: params.escalationRule,
      missedDeadlineCountsAsMiss: true,
    },
    rollbackPolicy: COMMON_ROLLBACK_POLICY,
    separatesConfigurationFromGrants: true,
  });
}

export const INSTALLATION_TEMPLATE_CONTRACTS: Record<OutcomePackId, InstallationTemplateContract> = {
  deal_to_verified_closing_readiness: createDealTemplate({
    packId: "deal_to_verified_closing_readiness",
    responsibilitySummary: "Keep one exact deal ready to close by surfacing blocking conditions, owners, and canonical closing readiness.",
    requiredSources: [
      {
        capability: "private_equity_source",
        label: "Private equity deal & closing ledger",
        required: true,
        acceptedModes: ["real", "sandbox"],
        maxSourceLagMs: 300_000,
        requiredScopes: ["pe:deals:read", "pe:closing:read"],
        readPurpose: "Read deal closing conditions, critical dependencies, and canonical closing-readiness status.",
        writesExternal: false,
      },
    ],
    sampleInput: {
      kind: "restricted_sample",
      label: "Single-deal closing readiness preview (non-certifying)",
      description: "Previews the closing-readiness query and blocker list on one selected deal without mutating deal state or counting toward installation readiness.",
      reads: ["Scoped deal record", "Verified closing-condition propositions", "Open critical dependencies"],
      produces: ["Closing-readiness status summary", "Blocking condition list with owners and source refs"],
      visibleTo: ["Assigned deal participants (scoped read)", "Named workspace owner reviewer"],
      requiresApprovalFor: ["Closing waivers", "Deal-state mutations", "External stakeholder notifications"],
      countsTowardReadiness: false,
    },
    expectedOutput: {
      primaryArtifact: "Verified closing-readiness dossier with exact blocking conditions and owners",
      canonicalQueryIntent: "closing_readiness",
      verificationRule: "closing_readiness.eligible is true and no UNKNOWN, STALE, CONFLICTING, UNCERTAIN, or CONTRADICTED truth remains.",
      completionProofRequired: true,
    },
    runBudget: {
      maxSteps: 24,
      maxActions: 6,
      maxQueries: 20,
      maxPlannerFailures: 3,
      maxConsecutiveNoProgress: 3,
      defaultDeadlineMinutes: 60,
    },
    reviewerAcceptanceCriteria: [
      "Every blocking closing condition cites a current canonical source record.",
      "No unverified, stale, or contradicted proposition is marked ready.",
      "The run is a real execution on authorized deal data, not a simulated preview.",
    ],
    escalationRule: "Escalate to the deal lead and workspace owner when a closing blocker remains open past the 60-minute window.",
  }),

  deal_request_resolution: createDealTemplate({
    packId: "deal_request_resolution",
    responsibilitySummary: "Track open diligence requests on one exact deal and verify matched inbound exhibits before closing a request.",
    requiredSources: [
      {
        capability: "private_equity_source",
        label: "Private equity diligence request ledger",
        required: true,
        acceptedModes: ["real", "sandbox"],
        maxSourceLagMs: 300_000,
        requiredScopes: ["pe:deals:read", "pe:requests:read"],
        readPurpose: "Read open diligence requests, exhibit matches, and request resolution status.",
        writesExternal: false,
      },
      {
        capability: "communications",
        label: "Authorized follow-up communications",
        required: false,
        acceptedModes: ["real", "sandbox"],
        maxSourceLagMs: 300_000,
        requiredScopes: ["gmail.send"],
        readPurpose: "Prepare and dispatch owner-approved follow-ups for overdue diligence requests.",
        writesExternal: true,
      },
    ],
    sampleInput: {
      kind: "restricted_sample",
      label: "Single-deal open diligence requests preview (non-certifying)",
      description: "Previews open diligence requests and draft follow-up boundaries for one deal without sending external messages or counting toward readiness.",
      reads: ["Scoped deal record", "Open diligence requests", "Matched inbound exhibit metadata"],
      produces: ["Scoped open-request queue", "Prepared follow-up drafts requiring explicit human approval"],
      visibleTo: ["Assigned deal participants (scoped read)", "Named workspace owner reviewer"],
      requiresApprovalFor: ["All external communications", "Closing or waiving a diligence request"],
      countsTowardReadiness: false,
    },
    expectedOutput: {
      primaryArtifact: "Verified diligence request resolution log with matched exhibit evidence",
      canonicalQueryIntent: "open_requests",
      verificationRule: "open_requests returns no rows for the certified scope; a sent message alone never fulfills a request.",
      completionProofRequired: true,
    },
    runBudget: {
      maxSteps: 32,
      maxActions: 8,
      maxQueries: 25,
      maxPlannerFailures: 3,
      maxConsecutiveNoProgress: 3,
      defaultDeadlineMinutes: 120,
    },
    reviewerAcceptanceCriteria: [
      "Each resolved request cites a matched inbound exhibit with entity and version.",
      "No external message was dispatched without explicit human approval.",
      "The run is a real execution on authorized deal data, not a simulated preview.",
    ],
    escalationRule: "Escalate unresolved diligence requests to the assigned reviewer before the 120-minute cutoff.",
  }),

  critical_deal_dependency_resolution: createDealTemplate({
    packId: "critical_deal_dependency_resolution",
    responsibilitySummary: "Surface unresolved critical deal dependencies, their owners, and the next permitted step until canonical truth confirms resolution.",
    requiredSources: [
      {
        capability: "private_equity_source",
        label: "Private equity dependency graph",
        required: true,
        acceptedModes: ["real", "sandbox"],
        maxSourceLagMs: 300_000,
        requiredScopes: ["pe:deals:read", "pe:dependencies:read"],
        readPurpose: "Read critical deal dependencies, linked work owners, and canonical resolution status.",
        writesExternal: false,
      },
    ],
    sampleInput: {
      kind: "restricted_sample",
      label: "Single-deal critical dependencies preview (non-certifying)",
      description: "Previews unresolved critical dependencies and owner assignments on one deal without altering commitments or counting toward readiness.",
      reads: ["Scoped deal record", "Critical dependency graph", "Linked Work ownership"],
      produces: ["Critical blocker map with owners", "Next permissible action per unresolved dependency"],
      visibleTo: ["Assigned deal participants (scoped read)", "Named workspace owner reviewer"],
      requiresApprovalFor: ["Assignment changes", "External escalations", "Dependency waivers"],
      countsTowardReadiness: false,
    },
    expectedOutput: {
      primaryArtifact: "Verified critical-dependency resolution receipt re-read from canonical truth",
      canonicalQueryIntent: "critical_dependencies",
      verificationRule: "critical_dependencies returns no unresolved rows and resolution is re-read from canonical truth.",
      completionProofRequired: true,
    },
    runBudget: {
      maxSteps: 24,
      maxActions: 6,
      maxQueries: 20,
      maxPlannerFailures: 3,
      maxConsecutiveNoProgress: 3,
      defaultDeadlineMinutes: 90,
    },
    reviewerAcceptanceCriteria: [
      "Every resolved dependency is verified from canonical truth rather than a reminder or chat message.",
      "Any dependency cycle or missing authority is surfaced as an explicit blocker.",
      "The run is a real execution on authorized deal data, not a simulated preview.",
    ],
    escalationRule: "Escalate overdue or cyclic critical dependencies to the workspace owner after 90 minutes.",
  }),

  general_operator_objective: buildTemplateContract({
    contractVersion: INSTALLATION_TEMPLATE_CONTRACT_VERSION,
    templateVersion: 1,
    packId: "general_operator_objective",
    packVersion: OUTCOME_PACK_DEFINITIONS.general_operator_objective.version,
    packFingerprint: outcomePackFingerprint("general_operator_objective"),
    title: OUTCOME_PACK_DEFINITIONS.general_operator_objective.title,
    responsibilitySummary: "Run a custom bounded objective against one explicit subject and canonical completion condition.",
    requiresDealBinding: false,
    requiredSources: [],
    humanPermissions: {
      requesterRoles: ["owner", "participant"],
      reviewerRoles: ["owner"],
      effectApproverRoles: ["owner"],
      requireIndependentReviewer: true,
      visibilityBoundary: "Custom objectives remain scoped to the caller's authorized subject refs and never inherit broader source rights.",
    },
    sampleInput: {
      kind: "labeled_fixture",
      label: "Custom bounded objective preview (labeled fixture, non-certifying)",
      description: "Validates the stated objective, subject ref, and canonical completion check before starting live Work. Never counts toward readiness.",
      reads: ["Declared canonical subject ref", "Selected canonical completion query"],
      produces: ["Explicitly bound objective contract", "Verification receipt against the persisted completion condition"],
      visibleTo: ["Objective initiator", "Named workspace owner reviewer"],
      requiresApprovalFor: ["All operational, financial, and external side effects"],
      countsTowardReadiness: false,
    },
    knownFailureChecks: [
      {
        code: "pack_enabled",
        label: "Template enabled for tenant",
        severity: "blocker",
        remediation: "Enable this Outcome Pack in tenant operator controls before starting work.",
      },
      {
        code: "no_open_reconciliation",
        label: "No open source reconciliation conflicts",
        severity: "blocker",
        remediation: "Resolve open reconciliation conflicts before activating custom operator objectives.",
      },
      {
        code: "actor_permitted",
        label: "Requester authorized for template",
        severity: "blocker",
        remediation: "Use an authorized workspace role to request this responsibility.",
      },
      {
        code: "independent_reviewer_receipt",
        label: "First real result accepted by an independent reviewer",
        severity: "warning",
        remediation: "Complete a verified real run and record an independent named reviewer acceptance receipt.",
      },
    ],
    expectedOutput: {
      primaryArtifact: "Verified custom objective receipt against its persisted canonical condition",
      canonicalQueryIntent: null,
      verificationRule: "The persisted explicit success condition passes without weakening; model-authored prose never substitutes for canonical evidence.",
      completionProofRequired: true,
    },
    runBudget: {
      maxSteps: 20,
      maxActions: 5,
      maxQueries: 15,
      maxPlannerFailures: 3,
      maxConsecutiveNoProgress: 3,
      defaultDeadlineMinutes: 60,
    },
    reviewerContract: {
      roleDescription: "Named workspace owner independent of the run initiator",
      acceptanceCriteria: [
        "The objective stayed within its declared subject ref and explicit completion check.",
        "Completion proof is backed by canonical evidence, not model prose.",
        "The run is a real execution, not a simulated preview.",
      ],
      forbidsSimulatedResults: true,
      requiresCurrentRightsCheck: true,
      requireIndependentReviewer: true,
    },
    deadlinePolicy: {
      defaultWindowMinutes: 60,
      escalationRule: "Escalate to the workspace owner if the custom objective remains unverified past its deadline.",
      missedDeadlineCountsAsMiss: true,
    },
    rollbackPolicy: COMMON_ROLLBACK_POLICY,
    separatesConfigurationFromGrants: true,
  }),
};

export function getInstallationTemplate(packId: OutcomePackId): InstallationTemplateContract {
  const template = INSTALLATION_TEMPLATE_CONTRACTS[packId];
  if (!template) throw new InstallationTemplateError("unknown_template", `Unknown installation template: ${packId}`, 404);
  return template;
}

export function installationTemplateFingerprint(pack: InstallationTemplateContract | OutcomePackId): string {
  const template = typeof pack === "string" ? getInstallationTemplate(pack) : pack;
  return template.templateFingerprint;
}

export interface InstallationIntegrationSnapshot {
  capability: string;
  mode: string;
  outcomePacks: string[];
  health: string;
  syncStatus: string;
  freshnessState: string;
  reconciliationStatus: string;
  sourceLagMs: number | null;
  unresolvedConflicts: number;
  syncScopes: string[];
  authProfileId: string | null;
}

export interface InstallationAuthProfileSnapshot {
  id: string;
  authProfileRef: string;
  status: string;
  connectionStatus: string;
  requiredScopes: string[];
  grantedScopes: string[];
  tokenExpiresAt: Date | null;
}

export interface InstallationRunSnapshot {
  id: string;
  workId: string;
  packId: string;
  packVersion: number;
  mode: OutcomePackAutonomyMode;
  status: string;
  certificationFingerprint: string;
  finalVerification: unknown;
  input: unknown;
  initiatorEmployeeId?: string | null;
  createdAt: Date;
  completedAt: Date | null;
}

export interface InstallationPreflightSnapshot {
  actor: {
    role: InstallationActorRole;
    employeeId: string | null;
  };
  dealId: string | null;
  setting: {
    enabled: boolean;
  };
  integrations: InstallationIntegrationSnapshot[];
  authProfiles: InstallationAuthProfileSnapshot[];
  openReconciliationCount: number;
  runs: InstallationRunSnapshot[];
  reviewerReceipts: InstallationReviewerReceipt[];
  now?: Date;
}

function isVerifiedRun(run: InstallationRunSnapshot): boolean {
  return run.status === "completed" && asRecord(run.finalVerification).state === "verified";
}

function isSimulatedRunInput(input: unknown): boolean {
  const row = asRecord(input);
  return row.simulated === true || row.fixture === true || row.preview === true;
}

function extractRunDealId(input: unknown): string | null {
  const row = asRecord(input);
  if (typeof row.dealId === "string" && row.dealId.length > 0) return row.dealId;
  if (Array.isArray(row.subjectRefs)) {
    for (const ref of row.subjectRefs) {
      const record = asRecord(ref);
      if (record.entityType === "pe_deal" && typeof record.entityId === "string" && record.entityId.length > 0) {
        return record.entityId;
      }
    }
  }
  return null;
}

function evaluateSourceCheck(
  requirement: InstallationTemplateSourceRequirement,
  packId: OutcomePackId,
  integrations: readonly InstallationIntegrationSnapshot[],
  profiles: readonly InstallationAuthProfileSnapshot[],
  now: Date,
): InstallationSourcePreflightCheck {
  const integration = integrations.find((item) => item.capability === requirement.capability);
  if (!integration) {
    return {
      capability: requirement.capability,
      label: requirement.label,
      required: requirement.required,
      status: requirement.required ? "missing" : "warning",
      configured: false,
      boundToPack: false,
      mode: null,
      connectionStatus: null,
      freshnessState: null,
      sourceLagMs: null,
      missingScopes: [...requirement.requiredScopes],
      reasonCodes: ["SOURCE_NOT_CONFIGURED"],
      remediation: `Connect ${requirement.label} (${requirement.capability}) with scopes: ${requirement.requiredScopes.join(", ") || "default"}.`,
    };
  }

  const reasons: string[] = [];
  const boundToPack = integration.outcomePacks.includes(packId);
  if (!boundToPack) reasons.push("SOURCE_NOT_BOUND_TO_TEMPLATE");
  if (!requirement.acceptedModes.includes(integration.mode as "real" | "sandbox")) reasons.push("SOURCE_MODE_INELIGIBLE");
  if (integration.health !== "ok") reasons.push("SOURCE_UNHEALTHY");
  if (integration.syncStatus !== "synced") reasons.push("SOURCE_NOT_SYNCED");
  if (integration.freshnessState !== "fresh") reasons.push("SOURCE_STALE");
  if (integration.reconciliationStatus !== "healthy") reasons.push("SOURCE_RECONCILIATION_DEGRADED");
  if (integration.unresolvedConflicts > 0) reasons.push("SOURCE_UNRESOLVED_CONFLICTS");
  if (
    requirement.maxSourceLagMs !== null
    && (integration.sourceLagMs === null || integration.sourceLagMs > requirement.maxSourceLagMs)
  ) {
    reasons.push("SOURCE_LAG_EXCEEDED");
  }

  const linkedProfile = integration.authProfileId
    ? profiles.find((profile) => profile.id === integration.authProfileId) ?? null
    : null;
  let connectionStatus: string | null = linkedProfile?.connectionStatus ?? null;
  if (integration.authProfileId && !linkedProfile) {
    reasons.push("CONNECTION_PROFILE_MISSING");
  } else if (linkedProfile) {
    if (linkedProfile.status !== "active" || !USABLE_CONNECTION_STATUSES.has(linkedProfile.connectionStatus)) {
      reasons.push(`CONNECTION_NOT_USABLE:${linkedProfile.connectionStatus}`);
    }
    if (linkedProfile.tokenExpiresAt && linkedProfile.tokenExpiresAt <= now) {
      reasons.push("CONNECTION_TOKEN_EXPIRED");
      connectionStatus = "expired";
    }
  }

  const effectiveScopes = [
    ...integration.syncScopes,
    ...(linkedProfile ? linkedProfile.grantedScopes : []),
  ];
  const missingScopes = requirement.requiredScopes.filter((scope) => !scopeSatisfied(scope, effectiveScopes));
  if (missingScopes.length > 0) reasons.push("CONNECTION_SCOPE_MISSING");

  const status: InstallationSourcePreflightCheck["status"] = reasons.length === 0
    ? "ready"
    : requirement.required
      ? "blocked"
      : "warning";

  const remediationParts: string[] = [];
  if (!boundToPack) remediationParts.push(`Bind ${requirement.capability} to ${packId}`);
  if (reasons.includes("SOURCE_MODE_INELIGIBLE")) remediationParts.push(`Switch ${requirement.capability} from ${integration.mode} to ${requirement.acceptedModes.join(" or ")}`);
  if (missingScopes.length > 0) remediationParts.push(`Grant missing scopes: ${missingScopes.join(", ")}`);
  if (reasons.some((code) => code.startsWith("CONNECTION_NOT_USABLE") || code === "CONNECTION_TOKEN_EXPIRED" || code === "CONNECTION_PROFILE_MISSING")) {
    remediationParts.push(`Reconnect and verify auth profile health for ${requirement.capability}`);
  }
  if (reasons.some((code) => ["SOURCE_UNHEALTHY", "SOURCE_NOT_SYNCED", "SOURCE_STALE", "SOURCE_RECONCILIATION_DEGRADED", "SOURCE_UNRESOLVED_CONFLICTS", "SOURCE_LAG_EXCEEDED"].includes(code))) {
    remediationParts.push(`Sync and reconcile ${requirement.capability} until fresh and healthy`);
  }

  return {
    capability: requirement.capability,
    label: requirement.label,
    required: requirement.required,
    status,
    configured: true,
    boundToPack,
    mode: integration.mode,
    connectionStatus,
    freshnessState: integration.freshnessState,
    sourceLagMs: integration.sourceLagMs,
    missingScopes,
    reasonCodes: reasons,
    remediation: remediationParts.length > 0 ? `${remediationParts.join("; ")}.` : null,
  };
}

/** Pure, deterministic preflight & readiness evaluator over a point-in-time snapshot. */
export function evaluateInstallationPreflightFromSnapshot(
  template: InstallationTemplateContract,
  snapshot: InstallationPreflightSnapshot,
): InstallationPreflightReport {
  const now = snapshot.now ?? new Date();
  const sourceChecks = template.requiredSources.map((requirement) =>
    evaluateSourceCheck(requirement, template.packId, snapshot.integrations, snapshot.authProfiles, now),
  );

  const canRequest = template.humanPermissions.requesterRoles.includes(snapshot.actor.role);
  const canReview = template.humanPermissions.reviewerRoles.includes(snapshot.actor.role) && Boolean(snapshot.actor.employeeId);
  const canApproveEffects = template.humanPermissions.effectApproverRoles.includes(snapshot.actor.role) && Boolean(snapshot.actor.employeeId);
  const permissionReasons: string[] = [];
  if (!canRequest) permissionReasons.push("ACTOR_ROLE_CANNOT_REQUEST");
  if (!canReview) permissionReasons.push(snapshot.actor.employeeId ? "ACTOR_ROLE_CANNOT_REVIEW" : "CANONICAL_EMPLOYEE_REQUIRED_FOR_REVIEW");

  const permissionCheck: InstallationPermissionPreflightCheck = {
    actorRole: snapshot.actor.role,
    actorEmployeeId: snapshot.actor.employeeId,
    canRequest,
    canReview,
    canApproveEffects,
    requireIndependentReviewer: template.humanPermissions.requireIndependentReviewer,
    reasonCodes: permissionReasons,
    visibilityBoundary: template.humanPermissions.visibilityBoundary,
  };

  const matchesDeal = (dealId: string | null): boolean => !snapshot.dealId || dealId === snapshot.dealId;
  const realRuns = snapshot.runs.filter(
    (run) =>
      run.packId === template.packId
      && run.packVersion === template.packVersion
      && !isSimulatedRunInput(run.input)
      && matchesDeal(extractRunDealId(run.input)),
  );
  const verifiedShadowRuns = realRuns.filter((run) => run.mode === "shadow" && isVerifiedRun(run));
  const verifiedRealRuns = realRuns.filter((run) => run.mode !== "shadow" && isVerifiedRun(run));

  const scopedReceipts = snapshot.reviewerReceipts.filter(
    (receipt) =>
      receipt.packId === template.packId
      && receipt.packVersion === template.packVersion
      && matchesDeal(receipt.dealId),
  );
  const validAcceptedReceipts = scopedReceipts.filter(
    (receipt) =>
      receipt.templateFingerprint === template.templateFingerprint
      && receipt.outcome === "accepted"
      && receipt.simulated === false,
  );
  const rejectedReceipts = scopedReceipts.filter((receipt) => receipt.outcome === "rejected");
  const latestReviewerReceipt = scopedReceipts
    .slice()
    .sort((a, b) => b.acceptedAt.localeCompare(a.acceptedAt))[0] ?? null;

  const firstAcceptedReceipt = validAcceptedReceipts
    .slice()
    .sort((a, b) => a.acceptedAt.localeCompare(b.acceptedAt))[0] ?? null;
  let kickoffToFirstAcceptedMinutes: number | null = null;
  if (firstAcceptedReceipt?.kickoffAt) {
    const kickoffMs = Date.parse(firstAcceptedReceipt.kickoffAt);
    const acceptedMs = Date.parse(firstAcceptedReceipt.acceptedAt);
    if (Number.isFinite(kickoffMs) && Number.isFinite(acceptedMs) && acceptedMs >= kickoffMs) {
      kickoffToFirstAcceptedMinutes = Math.round(((acceptedMs - kickoffMs) / 60_000) * 100) / 100;
    }
  }

  const requiredSourceChecks = sourceChecks.filter((check) => check.required);
  const sourcesVerified = requiredSourceChecks.every((check) => check.status === "ready");
  const dealBound = !template.requiresDealBinding || Boolean(snapshot.dealId);

  const failureChecks: InstallationFailurePreflightCheck[] = template.knownFailureChecks.map((check) => {
    switch (check.code) {
      case "pack_enabled":
        return {
          ...check,
          passed: snapshot.setting.enabled,
          detail: snapshot.setting.enabled ? "Template is enabled for this tenant." : "Template is currently disabled by operator control.",
          remediation: snapshot.setting.enabled ? null : check.remediation,
        };
      case "sources_verified":
        return {
          ...check,
          passed: sourcesVerified,
          detail: sourcesVerified
            ? "All required sources are connected, bound, fresh, and scoped."
            : `Missing or unhealthy required sources: ${requiredSourceChecks.filter((item) => item.status !== "ready").map((item) => `${item.capability} (${item.reasonCodes.join(", ")})`).join("; ")}.`,
          remediation: sourcesVerified ? null : check.remediation,
        };
      case "no_open_reconciliation":
        return {
          ...check,
          passed: snapshot.openReconciliationCount === 0,
          detail: snapshot.openReconciliationCount === 0
            ? "No open source reconciliation conflicts."
            : `${snapshot.openReconciliationCount} open reconciliation conflict(s) block verified execution.`,
          remediation: snapshot.openReconciliationCount === 0 ? null : check.remediation,
        };
      case "deal_bound":
        return {
          ...check,
          passed: dealBound,
          detail: dealBound ? `Scoped to deal ${snapshot.dealId ?? "custom subject"}.` : "No active PE deal selected.",
          remediation: dealBound ? null : check.remediation,
        };
      case "actor_permitted":
        return {
          ...check,
          passed: canRequest,
          detail: canRequest ? `Role ${snapshot.actor.role} may request this responsibility.` : `Role ${snapshot.actor.role} is not permitted to request this responsibility.`,
          remediation: canRequest ? null : check.remediation,
        };
      case "independent_reviewer_receipt":
        return {
          ...check,
          passed: validAcceptedReceipts.length > 0,
          detail: validAcceptedReceipts.length > 0
            ? `Accepted by reviewer ${validAcceptedReceipts[0]!.reviewerEmployeeId} on real run ${validAcceptedReceipts[0]!.runId}.`
            : "Awaiting an independent named reviewer's acceptance receipt on a verified real run.",
          remediation: validAcceptedReceipts.length > 0 ? null : check.remediation,
        };
      default:
        return {
          ...check,
          passed: true,
          detail: "Check registered.",
          remediation: null,
        };
    }
  });

  const missingItems: string[] = [];
  for (const source of requiredSourceChecks) {
    if (source.status !== "ready") {
      const scopeDetail = source.missingScopes.length > 0 ? ` (missing scopes: ${source.missingScopes.join(", ")})` : "";
      missingItems.push(`${source.label}: ${source.reasonCodes.join(", ")}${scopeDetail}`);
    }
  }
  for (const check of failureChecks) {
    if (!check.passed && check.code !== "sources_verified") {
      missingItems.push(`${check.label}: ${check.detail}`);
    }
  }

  const anyRequiredMissing = requiredSourceChecks.some((check) => !check.configured);
  const anyBlockerFailed = failureChecks.some((check) => check.severity === "blocker" && !check.passed);

  let stage: InstallationReadinessStage;
  if (anyRequiredMissing) {
    stage = "not_configured";
  } else if (anyBlockerFailed) {
    stage = "preflight_blocked";
  } else if (validAcceptedReceipts.length > 0) {
    stage = "ready_first_result_accepted";
  } else if (verifiedRealRuns.length > 0) {
    stage = "awaiting_reviewer_acceptance";
  } else if (verifiedShadowRuns.length > 0) {
    stage = "shadow_verified";
  } else {
    stage = "preview_ready";
  }

  const reviewableRuns = template.humanPermissions.requireIndependentReviewer && snapshot.actor.employeeId
    ? verifiedRealRuns.filter((run) => run.initiatorEmployeeId !== snapshot.actor.employeeId)
    : verifiedRealRuns;
  const eligibleReviewRunId = reviewableRuns
    .slice()
    .sort((a, b) => (b.completedAt?.getTime() ?? b.createdAt.getTime()) - (a.completedAt?.getTime() ?? a.createdAt.getTime()))[0]?.id ?? null;

  const preview: InstallationPreviewPlan = {
    mode: template.sampleInput.kind,
    countsTowardReadiness: false,
    label: template.sampleInput.label,
    description: template.sampleInput.description,
    dealId: snapshot.dealId,
    reads: [...template.sampleInput.reads],
    produces: [...template.sampleInput.produces],
    visibleTo: [...template.sampleInput.visibleTo],
    requiresApprovalFor: [...template.sampleInput.requiresApprovalFor],
    runBudget: { ...template.runBudget },
    rollbackSummary: `${template.rollbackPolicy.pauseBehavior} ${template.rollbackPolicy.revokeBehavior}`,
    blockedByPreflight: anyRequiredMissing || anyBlockerFailed,
    missingItems: [...missingItems],
  };

  return {
    packId: template.packId,
    packVersion: template.packVersion,
    templateVersion: template.templateVersion,
    templateFingerprint: template.templateFingerprint,
    stage,
    readyForActivation: stage === "ready_first_result_accepted",
    missingItems,
    sourceChecks,
    permissionCheck,
    failureChecks,
    preview,
    latestReviewerReceipt,
    eligibleReviewRunId,
    metrics: {
      acceptedRealResultsCount: validAcceptedReceipts.length,
      rejectedReviewCount: rejectedReceipts.length,
      verifiedShadowRunsCount: verifiedShadowRuns.length,
      verifiedRealRunsCount: verifiedRealRuns.length,
      simulatedPreviewsExcludedFromReadiness: true,
      kickoffToFirstAcceptedMinutes,
    },
    evaluatedAt: now.toISOString(),
  };
}

function parseReviewerReceiptRow(row: typeof decisionReceipts.$inferSelect): InstallationReviewerReceipt | null {
  const verification = asRecord(row.verification);
  if (verification.kind !== REVIEWER_RECEIPT_KIND) return null;
  const approval = asRecord(row.approval);
  const packId = verification.packId;
  if (typeof packId !== "string" || !(OUTCOME_PACK_IDS as readonly string[]).includes(packId)) return null;
  const outcome = approval.outcome === "accepted" || approval.outcome === "rejected" ? approval.outcome : null;
  const reviewerEmployeeId = typeof approval.reviewerEmployeeId === "string" ? approval.reviewerEmployeeId : null;
  const reviewerRole = approval.reviewerRole === "owner" || approval.reviewerRole === "participant" ? approval.reviewerRole : null;
  const runId = typeof verification.runId === "string" ? verification.runId : null;
  const templateFingerprint = typeof verification.templateFingerprint === "string" ? verification.templateFingerprint : null;
  const evidenceDigest = typeof verification.evidenceDigest === "string" ? verification.evidenceDigest : null;
  const runMode = verification.runMode === "shadow" || verification.runMode === "approval" || verification.runMode === "autopilot"
    ? verification.runMode
    : null;
  if (!outcome || !reviewerEmployeeId || !reviewerRole || !runId || !templateFingerprint || !evidenceDigest || !runMode || !row.workId) {
    return null;
  }
  if (verification.simulated !== false) return null;
  return {
    receiptId: row.id,
    packId: packId as OutcomePackId,
    packVersion: typeof verification.packVersion === "number" ? verification.packVersion : 1,
    templateVersion: typeof verification.templateVersion === "number" ? verification.templateVersion : 1,
    templateFingerprint,
    runId,
    workId: row.workId,
    dealId: typeof verification.dealId === "string" ? verification.dealId : null,
    outcome,
    reviewerEmployeeId,
    reviewerRole,
    reviewerAuthorityRevision: typeof approval.reviewerAuthorityRevision === "number" ? approval.reviewerAuthorityRevision : null,
    runMode,
    simulated: false,
    evidenceDigest,
    note: typeof approval.note === "string" ? approval.note : "",
    kickoffAt: typeof verification.kickoffAt === "string" ? verification.kickoffAt : null,
    acceptedAt: (row.finalizedAt ?? row.createdAt).toISOString(),
  };
}

/** Evaluate live installation preflight for one template using existing tenant integrations, auth profiles, and receipts. */
export async function evaluateInstallationPreflight(
  ctx: TenantContext,
  packId: OutcomePackId,
  options: { dealId?: string | null } = {},
): Promise<InstallationPreflightReport> {
  const template = getInstallationTemplate(packId);
  const requiredCapabilities = template.requiredSources.map((source) => source.capability);
  const reconciliationCapabilities = requiredCapabilities.length > 0
    ? requiredCapabilities
    : options.dealId
      ? ["private_equity_source"]
      : [];
  const correlationPrefix = `${REVIEWER_RECEIPT_KIND}:${packId}:%`;

  const actorEmployeeId = ctx.employeeId ?? (/^[0-9a-f-]{36}$/i.test(ctx.userId) ? ctx.userId : null);

  const snapshot = await withTenant(ctx.tenantId, async (db) => {
    const [settingRows, integrationRows, runRows, receiptRows] = await Promise.all([
      db.select({ enabled: tenantOutcomePackSettings.enabled })
        .from(tenantOutcomePackSettings)
        .where(and(eq(tenantOutcomePackSettings.tenantId, ctx.tenantId), eq(tenantOutcomePackSettings.packId, packId)))
        .limit(1),
      reconciliationCapabilities.length === 0
        ? Promise.resolve([])
        : db.select().from(tenantIntegrations).where(and(
          eq(tenantIntegrations.tenantId, ctx.tenantId),
          inArray(tenantIntegrations.capability, reconciliationCapabilities as Array<typeof tenantIntegrations.$inferSelect.capability>),
        )),
      db.select({
        id: outcomePackRuns.id,
        workId: outcomePackRuns.workId,
        packId: outcomePackRuns.packId,
        packVersion: outcomePackRuns.packVersion,
        mode: outcomePackRuns.mode,
        status: outcomePackRuns.status,
        certificationFingerprint: outcomePackRuns.certificationFingerprint,
        finalVerification: outcomePackRuns.finalVerification,
        input: outcomePackRuns.input,
        initiatorEmployeeId: workObjectiveLoops.createdBy,
        createdAt: outcomePackRuns.createdAt,
        completedAt: outcomePackRuns.completedAt,
      }).from(outcomePackRuns)
        .leftJoin(workObjectiveLoops, eq(outcomePackRuns.objectiveLoopId, workObjectiveLoops.id))
        .where(and(
          eq(outcomePackRuns.tenantId, ctx.tenantId),
          eq(outcomePackRuns.packId, packId),
          eq(outcomePackRuns.packVersion, template.packVersion),
        )).orderBy(desc(outcomePackRuns.createdAt)).limit(MAX_HIGH_EGRESS_ROWS),
      db.select().from(decisionReceipts).where(and(
        eq(decisionReceipts.tenantId, ctx.tenantId),
        like(decisionReceipts.correlationId, correlationPrefix),
      )).orderBy(desc(decisionReceipts.createdAt)).limit(MAX_HIGH_EGRESS_ROWS),
    ]);

    const integrationIds = integrationRows.map((row) => row.id);
    const authProfileIds = integrationRows
      .map((row) => row.authProfileId)
      .filter((id): id is string => typeof id === "string" && id.length > 0);
    const [reconciliationRows, profileRows] = await Promise.all([
      integrationIds.length === 0
        ? Promise.resolve([])
        : db.select({ id: reconciliationCases.id }).from(reconciliationCases).where(and(
          eq(reconciliationCases.tenantId, ctx.tenantId),
          eq(reconciliationCases.status, "open"),
          inArray(reconciliationCases.integrationId, integrationIds),
          inArray(reconciliationCases.caseType, [...BLOCKING_RECONCILIATION_TYPES]),
        )).limit(MAX_HIGH_EGRESS_ROWS),
      authProfileIds.length === 0
        ? Promise.resolve([])
        : db.select({
          id: authProfiles.id,
          authProfileRef: authProfiles.authProfileRef,
          status: authProfiles.status,
          connectionStatus: authProfiles.connectionStatus,
          requiredScopes: authProfiles.requiredScopes,
          grantedScopes: authProfiles.grantedScopes,
          tokenExpiresAt: authProfiles.tokenExpiresAt,
        }).from(authProfiles).where(and(
          eq(authProfiles.tenantId, ctx.tenantId),
          inArray(authProfiles.id, authProfileIds),
        )),
    ]);

    return {
      setting: settingRows[0] ?? { enabled: true },
      integrations: integrationRows,
      authProfiles: profileRows,
      openReconciliationCount: reconciliationRows.length,
      runs: runRows,
      reviewerReceipts: receiptRows.map(parseReviewerReceiptRow).filter((item): item is InstallationReviewerReceipt => item !== null),
    };
  });

  const requestedDealId = options.dealId ?? null;
  const dealScopedRuns = requestedDealId
    ? snapshot.runs.filter((run) => extractRunDealId(run.input) === requestedDealId)
    : snapshot.runs;
  const dealScopedReceipts = requestedDealId
    ? snapshot.reviewerReceipts.filter((receipt) => receipt.dealId === requestedDealId)
    : snapshot.reviewerReceipts;

  const candidateWorkIds = [
    ...new Set([
      ...dealScopedRuns.map((run) => run.workId),
      ...dealScopedReceipts.map((receipt) => receipt.workId),
    ]),
  ];
  const visibleWorkIds = new Set<string>();
  if (actorEmployeeId && candidateWorkIds.length > 0) {
    for (let offset = 0; offset < candidateWorkIds.length; offset += 100) {
      const chunk = candidateWorkIds.slice(offset, offset + 100);
      const readable = await readableEmployeeWorkIds(ctx.tenantId, chunk, actorEmployeeId);
      for (const id of readable) visibleWorkIds.add(id);
    }
  }
  const visibleRuns = dealScopedRuns.filter((run) => visibleWorkIds.has(run.workId));
  const visibleReceipts = dealScopedReceipts.filter((receipt) => visibleWorkIds.has(receipt.workId));

  return evaluateInstallationPreflightFromSnapshot(template, {
    actor: {
      role: ctx.role,
      employeeId: actorEmployeeId,
    },
    dealId: options.dealId ?? null,
    setting: snapshot.setting,
    integrations: snapshot.integrations,
    authProfiles: snapshot.authProfiles,
    openReconciliationCount: snapshot.openReconciliationCount,
    runs: visibleRuns,
    reviewerReceipts: visibleReceipts,
  });
}

export interface ReviewerReceiptValidationInput {
  template: InstallationTemplateContract;
  reviewer: {
    role: InstallationActorRole;
    employeeId: string | null;
    authorityRevision: number | null;
  };
  run: InstallationRunSnapshot | null;
  runInitiatorEmployeeId: string | null;
  outcome: "accepted" | "rejected";
  expectedTemplateFingerprint?: string;
}

/** Pure validation for recording an independent reviewer receipt on a real run. */
export function validateInstallationReviewerReceipt(input: ReviewerReceiptValidationInput): { evidenceDigest: string; dealId: string | null } {
  if (!input.template.humanPermissions.reviewerRoles.includes(input.reviewer.role)) {
    throw new InstallationTemplateError("reviewer_role_forbidden", "Only an eligible reviewer role can record an installation acceptance receipt", 403);
  }
  if (!input.reviewer.employeeId) {
    throw new InstallationTemplateError("canonical_reviewer_required", "A canonical employee identity is required to sign a reviewer receipt", 403);
  }
  if (input.expectedTemplateFingerprint && input.expectedTemplateFingerprint !== input.template.templateFingerprint) {
    throw new InstallationTemplateError("template_fingerprint_mismatch", "The installation template changed since preflight. Refresh preflight before signing.", 409);
  }
  if (!input.run) {
    throw new InstallationTemplateError("run_not_found", "Outcome Pack run was not found for this tenant and template", 404);
  }
  if (input.run.packId !== input.template.packId || input.run.packVersion !== input.template.packVersion) {
    throw new InstallationTemplateError("run_template_mismatch", "Run does not match this template version", 409);
  }
  if (isSimulatedRunInput(input.run.input)) {
    throw new InstallationTemplateError("simulated_result_forbidden", "Simulated or fixture previews cannot earn installation readiness", 409);
  }
  if (input.outcome === "accepted") {
    if (input.run.mode === "shadow") {
      throw new InstallationTemplateError("shadow_run_cannot_earn_readiness", "Shadow runs validate hypothetical effects; accept a verified real run to earn installation readiness", 409);
    }
    if (!isVerifiedRun(input.run)) {
      throw new InstallationTemplateError("run_not_verified", "Only a completed run with verified completion proof can be accepted for installation readiness", 409);
    }
  }
  if (
    input.template.humanPermissions.requireIndependentReviewer
    && input.runInitiatorEmployeeId
    && input.runInitiatorEmployeeId === input.reviewer.employeeId
  ) {
    throw new InstallationTemplateError("independent_reviewer_required", "An independent reviewer other than the run initiator must sign installation acceptance", 403);
  }

  const dealId = extractRunDealId(input.run.input);
  const evidenceDigest = sha256({
    packId: input.template.packId,
    packVersion: input.template.packVersion,
    templateFingerprint: input.template.templateFingerprint,
    runId: input.run.id,
    workId: input.run.workId,
    mode: input.run.mode,
    status: input.run.status,
    finalVerification: input.run.finalVerification ?? null,
    dealId,
  });
  return { evidenceDigest, dealId };
}

/** Persist an immutable independent reviewer receipt in canonical decision_receipts. */
export async function recordInstallationReviewerReceipt(params: {
  ctx: TenantContext;
  packId: OutcomePackId;
  runId: string;
  outcome: "accepted" | "rejected";
  note: string;
  expectedTemplateFingerprint?: string;
  kickoffAt?: string;
}): Promise<InstallationReviewerReceipt> {
  const template = getInstallationTemplate(params.packId);
  const reviewerEmployeeId = params.ctx.employeeId ?? (/^[0-9a-f-]{36}$/i.test(params.ctx.userId) ? params.ctx.userId : null);

  const run = await withTenant(params.ctx.tenantId, async (db) => {
    const [row] = await db.select({
      id: outcomePackRuns.id,
      workId: outcomePackRuns.workId,
      packId: outcomePackRuns.packId,
      packVersion: outcomePackRuns.packVersion,
      mode: outcomePackRuns.mode,
      status: outcomePackRuns.status,
      certificationFingerprint: outcomePackRuns.certificationFingerprint,
      finalVerification: outcomePackRuns.finalVerification,
      input: outcomePackRuns.input,
      initiatorEmployeeId: workObjectiveLoops.createdBy,
      createdAt: outcomePackRuns.createdAt,
      completedAt: outcomePackRuns.completedAt,
    }).from(outcomePackRuns)
      .leftJoin(workObjectiveLoops, eq(outcomePackRuns.objectiveLoopId, workObjectiveLoops.id))
      .where(and(
        eq(outcomePackRuns.tenantId, params.ctx.tenantId),
        eq(outcomePackRuns.id, params.runId),
        eq(outcomePackRuns.packId, params.packId),
      )).limit(1);
    return row ?? null;
  });

  const visibleRun = run && reviewerEmployeeId && await canReadEmployeeWork(params.ctx.tenantId, run.workId, reviewerEmployeeId)
    ? run
    : null;

  const validated = validateInstallationReviewerReceipt({
    template,
    reviewer: {
      role: params.ctx.role,
      employeeId: reviewerEmployeeId,
      authorityRevision: params.ctx.authorityRevision ?? null,
    },
    run: visibleRun,
    runInitiatorEmployeeId: visibleRun?.initiatorEmployeeId ?? null,
    outcome: params.outcome,
    expectedTemplateFingerprint: params.expectedTemplateFingerprint,
  });

  return withTenant(params.ctx.tenantId, async (db) => {
    const acceptedAt = new Date();
    const correlationId = `${REVIEWER_RECEIPT_KIND}:${template.packId}:${visibleRun!.id}`;
    const [inserted] = await db.insert(decisionReceipts).values({
      tenantId: params.ctx.tenantId,
      workId: visibleRun!.workId,
      objective: `Installation reviewer ${params.outcome} for ${template.title} (run ${visibleRun!.id})`,
      evidence: [
        {
          kind: REVIEWER_RECEIPT_KIND,
          runId: visibleRun!.id,
          workId: visibleRun!.workId,
          evidenceDigest: validated.evidenceDigest,
          templateFingerprint: template.templateFingerprint,
        },
      ],
      policyApplied: {
        kind: REVIEWER_RECEIPT_KIND,
        packId: template.packId,
        packVersion: template.packVersion,
        templateVersion: template.templateVersion,
        separatesConfigurationFromGrants: true,
      },
      riskTier: "low",
      proposedAction: {
        kind: REVIEWER_RECEIPT_KIND,
        outcome: params.outcome,
        runId: visibleRun!.id,
      },
      approval: {
        required: true,
        outcome: params.outcome,
        reviewerEmployeeId: reviewerEmployeeId!,
        reviewerRole: params.ctx.role,
        reviewerAuthorityRevision: params.ctx.authorityRevision ?? null,
        note: params.note,
        recordedAt: acceptedAt.toISOString(),
      },
      expectedResult: {
        readinessStage: params.outcome === "accepted" ? "ready_first_result_accepted" : "awaiting_reviewer_acceptance",
      },
      actualResult: {
        outcome: params.outcome,
        evidenceDigest: validated.evidenceDigest,
        simulated: false,
      },
      correlationId,
      intendedEffectHash: template.templateFingerprint,
      authorizedEffectHash: validated.evidenceDigest,
      verification: {
        kind: REVIEWER_RECEIPT_KIND,
        packId: template.packId,
        packVersion: template.packVersion,
        templateVersion: template.templateVersion,
        templateFingerprint: template.templateFingerprint,
        runId: visibleRun!.id,
        dealId: validated.dealId,
        runMode: visibleRun!.mode,
        simulated: false,
        evidenceDigest: validated.evidenceDigest,
        kickoffAt: params.kickoffAt ?? null,
      },
      finalizedAt: acceptedAt,
    }).returning({ id: decisionReceipts.id });

    if (!inserted) {
      throw new InstallationTemplateError("receipt_persistence_failed", "Reviewer receipt could not be persisted", 500);
    }

    return {
      receiptId: inserted.id,
      packId: template.packId,
      packVersion: template.packVersion,
      templateVersion: template.templateVersion,
      templateFingerprint: template.templateFingerprint,
      runId: visibleRun!.id,
      workId: visibleRun!.workId,
      dealId: validated.dealId,
      outcome: params.outcome,
      reviewerEmployeeId: reviewerEmployeeId!,
      reviewerRole: params.ctx.role,
      reviewerAuthorityRevision: params.ctx.authorityRevision ?? null,
      runMode: visibleRun!.mode,
      simulated: false,
      evidenceDigest: validated.evidenceDigest,
      note: params.note,
      kickoffAt: params.kickoffAt ?? null,
      acceptedAt: acceptedAt.toISOString(),
    };
  });
}

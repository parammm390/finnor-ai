import { describe, expect, it } from "vitest";
import {
  INSTALLATION_TEMPLATE_CONTRACT_VERSION,
  OUTCOME_PACK_IDS,
  type InstallationReviewerReceipt,
} from "@finnor/shared-types";
import {
  INSTALLATION_TEMPLATE_CONTRACTS,
  InstallationTemplateError,
  evaluateInstallationPreflightFromSnapshot,
  getInstallationTemplate,
  installationTemplateFingerprint,
  validateInstallationReviewerReceipt,
  type InstallationPreflightSnapshot,
  type InstallationRunSnapshot,
} from "@finnor/orchestration";
import { RecordInstallationReviewerReceiptSchema } from "@finnor/policy-schema";

const DEAL_ID = "11111111-1111-4111-8111-111111111111";
const PROFILE_ID = "22222222-2222-4222-8222-222222222222";
const INITIATOR_ID = "33333333-3333-4333-8333-333333333333";
const REVIEWER_ID = "44444444-4444-4444-8444-444444444444";
const RUN_ID = "55555555-5555-4555-8555-555555555555";
const WORK_ID = "66666666-6666-4666-8666-666666666666";
const NOW = new Date("2026-12-08T12:00:00.000Z");

function healthySnapshot(overrides: Partial<InstallationPreflightSnapshot> = {}): InstallationPreflightSnapshot {
  return {
    actor: { role: "owner", employeeId: REVIEWER_ID },
    dealId: DEAL_ID,
    setting: { enabled: true },
    integrations: [
      {
        capability: "private_equity_source",
        mode: "real",
        outcomePacks: ["deal_to_verified_closing_readiness", "deal_request_resolution", "critical_deal_dependency_resolution"],
        health: "ok",
        syncStatus: "synced",
        freshnessState: "fresh",
        reconciliationStatus: "healthy",
        sourceLagMs: 12_000,
        unresolvedConflicts: 0,
        syncScopes: ["pe:deals:read", "pe:closing:read", "pe:requests:read", "pe:dependencies:read"],
        authProfileId: PROFILE_ID,
      },
    ],
    authProfiles: [
      {
        id: PROFILE_ID,
        authProfileRef: "pe-ledger-prod",
        status: "active",
        connectionStatus: "active",
        requiredScopes: ["pe:deals:read", "pe:closing:read"],
        grantedScopes: ["pe:deals:read", "pe:closing:read"],
        tokenExpiresAt: new Date("2026-12-09T12:00:00.000Z"),
      },
    ],
    openReconciliationCount: 0,
    runs: [],
    reviewerReceipts: [],
    now: NOW,
    ...overrides,
  };
}

function realVerifiedRun(overrides: Partial<InstallationRunSnapshot> = {}): InstallationRunSnapshot {
  return {
    id: RUN_ID,
    workId: WORK_ID,
    packId: "deal_to_verified_closing_readiness",
    packVersion: 1,
    mode: "approval",
    status: "completed",
    certificationFingerprint: "a".repeat(64),
    finalVerification: { state: "verified" },
    input: { dealId: DEAL_ID, mode: "approval" },
    createdAt: new Date("2026-12-08T11:20:00.000Z"),
    completedAt: new Date("2026-12-08T11:35:00.000Z"),
    ...overrides,
  };
}

describe("Installation template contracts and preflight", () => {
  it("defines versioned, fingerprinted responsibility contracts for all active Outcome Packs", () => {
    const fingerprints = new Set<string>();
    for (const packId of OUTCOME_PACK_IDS) {
      const template = getInstallationTemplate(packId);
      expect(template.contractVersion).toBe(INSTALLATION_TEMPLATE_CONTRACT_VERSION);
      expect(template.templateVersion).toBe(1);
      expect(template.templateFingerprint).toMatch(/^[0-9a-f]{64}$/);
      expect(template.templateFingerprint).toBe(installationTemplateFingerprint(packId));
      expect(template.separatesConfigurationFromGrants).toBe(true);
      expect(template.sampleInput.countsTowardReadiness).toBe(false);
      expect(template.reviewerContract.forbidsSimulatedResults).toBe(true);
      expect(template.reviewerContract.requiresCurrentRightsCheck).toBe(true);
      expect(template.rollbackPolicy.historicalReceiptsPreserved).toBe(true);
      expect(template.runBudget.maxSteps).toBeGreaterThan(0);
      expect(template.deadlinePolicy.defaultWindowMinutes).toBeGreaterThan(0);
      fingerprints.add(template.templateFingerprint);
    }
    expect(fingerprints.size).toBe(OUTCOME_PACK_IDS.length);
  });

  it("identifies exact missing source, scope, connection expiry, and reconciliation blockers in preflight", () => {
    const template = INSTALLATION_TEMPLATE_CONTRACTS.deal_to_verified_closing_readiness;

    const unconfigured = evaluateInstallationPreflightFromSnapshot(template, healthySnapshot({ integrations: [], authProfiles: [] }));
    expect(unconfigured.stage).toBe("not_configured");
    expect(unconfigured.readyForActivation).toBe(false);
    expect(unconfigured.sourceChecks[0]?.status).toBe("missing");
    expect(unconfigured.sourceChecks[0]?.reasonCodes).toContain("SOURCE_NOT_CONFIGURED");
    expect(unconfigured.sourceChecks[0]?.missingScopes).toEqual(["pe:deals:read", "pe:closing:read"]);

    const missingScopeAndExpired = evaluateInstallationPreflightFromSnapshot(template, healthySnapshot({
      integrations: [
        {
          capability: "private_equity_source",
          mode: "real",
          outcomePacks: ["deal_to_verified_closing_readiness"],
          health: "ok",
          syncStatus: "synced",
          freshnessState: "fresh",
          reconciliationStatus: "healthy",
          sourceLagMs: 5_000,
          unresolvedConflicts: 0,
          syncScopes: ["pe:deals:read"],
          authProfileId: PROFILE_ID,
        },
      ],
      authProfiles: [
        {
          id: PROFILE_ID,
          authProfileRef: "pe-ledger-prod",
          status: "active",
          connectionStatus: "active",
          requiredScopes: ["pe:deals:read", "pe:closing:read"],
          grantedScopes: ["pe:deals:read"],
          tokenExpiresAt: new Date("2026-12-08T11:00:00.000Z"),
        },
      ],
      openReconciliationCount: 2,
    }));
    expect(missingScopeAndExpired.stage).toBe("preflight_blocked");
    expect(missingScopeAndExpired.readyForActivation).toBe(false);
    expect(missingScopeAndExpired.sourceChecks[0]?.missingScopes).toEqual(["pe:closing:read"]);
    expect(missingScopeAndExpired.sourceChecks[0]?.reasonCodes).toContain("CONNECTION_SCOPE_MISSING");
    expect(missingScopeAndExpired.sourceChecks[0]?.reasonCodes).toContain("CONNECTION_TOKEN_EXPIRED");
    expect(missingScopeAndExpired.missingItems.some((item) => item.includes("pe:closing:read"))).toBe(true);
    expect(missingScopeAndExpired.missingItems.some((item) => item.includes("reconciliation"))).toBe(true);
  });

  it("never treats connected accounts, simulated previews, or shadow runs as accepted installation readiness", () => {
    const template = INSTALLATION_TEMPLATE_CONTRACTS.deal_to_verified_closing_readiness;

    const connectedOnly = evaluateInstallationPreflightFromSnapshot(template, healthySnapshot());
    expect(connectedOnly.stage).toBe("preview_ready");
    expect(connectedOnly.readyForActivation).toBe(false);
    expect(connectedOnly.preview.countsTowardReadiness).toBe(false);
    expect(connectedOnly.metrics.simulatedPreviewsExcludedFromReadiness).toBe(true);

    const simulatedRunOnly = evaluateInstallationPreflightFromSnapshot(template, healthySnapshot({
      runs: [realVerifiedRun({ input: { dealId: DEAL_ID, mode: "approval", simulated: true } })],
    }));
    expect(simulatedRunOnly.stage).toBe("preview_ready");
    expect(simulatedRunOnly.eligibleReviewRunId).toBeNull();
    expect(simulatedRunOnly.metrics.verifiedRealRunsCount).toBe(0);

    const unverifiedShadowProposal = evaluateInstallationPreflightFromSnapshot(template, healthySnapshot({
      runs: [realVerifiedRun({ mode: "shadow", status: "shadow_recorded", finalVerification: null })],
    }));
    expect(unverifiedShadowProposal.stage).toBe("preview_ready");
    expect(unverifiedShadowProposal.metrics.verifiedShadowRunsCount).toBe(0);

    const shadowRunOnly = evaluateInstallationPreflightFromSnapshot(template, healthySnapshot({
      runs: [realVerifiedRun({ mode: "shadow", status: "completed", finalVerification: { state: "verified" } })],
    }));
    expect(shadowRunOnly.stage).toBe("shadow_verified");
    expect(shadowRunOnly.readyForActivation).toBe(false);
    expect(shadowRunOnly.eligibleReviewRunId).toBeNull();
    expect(shadowRunOnly.metrics.verifiedShadowRunsCount).toBe(1);
  });

  it("scopes runs and receipts to the selected deal and skips self-initiated runs when picking eligibleReviewRunId", () => {
    const template = INSTALLATION_TEMPLATE_CONTRACTS.deal_to_verified_closing_readiness;
    const otherDealId = "88888888-8888-4888-8888-888888888888";
    const earlierRunId = "99999999-9999-4999-8999-999999999999";

    const otherDealRun = realVerifiedRun({
      id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
      input: { dealId: otherDealId, mode: "approval" },
      initiatorEmployeeId: INITIATOR_ID,
    });
    const otherDealReceipt: InstallationReviewerReceipt = {
      receiptId: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
      packId: template.packId,
      packVersion: template.packVersion,
      templateVersion: template.templateVersion,
      templateFingerprint: template.templateFingerprint,
      runId: otherDealRun.id,
      workId: WORK_ID,
      dealId: otherDealId,
      outcome: "accepted",
      reviewerEmployeeId: REVIEWER_ID,
      reviewerRole: "owner",
      reviewerAuthorityRevision: 1,
      runMode: "approval",
      simulated: false,
      evidenceDigest: "b".repeat(64),
      note: "Accepted on another deal.",
      kickoffAt: null,
      acceptedAt: "2026-12-08T11:50:00.000Z",
    };

    const crossDealCheck = evaluateInstallationPreflightFromSnapshot(template, healthySnapshot({
      dealId: DEAL_ID,
      runs: [otherDealRun],
      reviewerReceipts: [otherDealReceipt],
    }));
    expect(crossDealCheck.stage).toBe("preview_ready");
    expect(crossDealCheck.readyForActivation).toBe(false);
    expect(crossDealCheck.eligibleReviewRunId).toBeNull();
    expect(crossDealCheck.latestReviewerReceipt).toBeNull();

    const newestSelfRun = realVerifiedRun({
      id: RUN_ID,
      initiatorEmployeeId: REVIEWER_ID,
      completedAt: new Date("2026-12-08T11:55:00.000Z"),
    });
    const earlierOtherRun = realVerifiedRun({
      id: earlierRunId,
      initiatorEmployeeId: INITIATOR_ID,
      completedAt: new Date("2026-12-08T11:40:00.000Z"),
    });
    const independentSelection = evaluateInstallationPreflightFromSnapshot(template, healthySnapshot({
      actor: { role: "owner", employeeId: REVIEWER_ID },
      dealId: DEAL_ID,
      runs: [newestSelfRun, earlierOtherRun],
    }));
    expect(independentSelection.stage).toBe("awaiting_reviewer_acceptance");
    expect(independentSelection.eligibleReviewRunId).toBe(earlierRunId);

    const customTemplate = INSTALLATION_TEMPLATE_CONTRACTS.general_operator_objective;
    const customDealRun = realVerifiedRun({
      id: "cccccccc-cccc-4ccc-8ccc-cccccccccccc",
      packId: "general_operator_objective",
      initiatorEmployeeId: INITIATOR_ID,
      input: {
        mode: "approval",
        objective: "Confirm closing readiness for this deal",
        subjectRefs: [{ entityType: "pe_deal", entityId: DEAL_ID }],
      },
    });
    const customPreflight = evaluateInstallationPreflightFromSnapshot(customTemplate, healthySnapshot({
      actor: { role: "owner", employeeId: REVIEWER_ID },
      dealId: DEAL_ID,
      runs: [customDealRun],
    }));
    expect(customPreflight.stage).toBe("awaiting_reviewer_acceptance");
    expect(customPreflight.eligibleReviewRunId).toBe(customDealRun.id);
    const customValidated = validateInstallationReviewerReceipt({
      template: customTemplate,
      reviewer: { role: "owner", employeeId: REVIEWER_ID, authorityRevision: 1 },
      run: customDealRun,
      runInitiatorEmployeeId: INITIATOR_ID,
      outcome: "accepted",
    });
    expect(customValidated.dealId).toBe(DEAL_ID);
  });

  it("advances to ready_first_result_accepted only after an independent reviewer accepts a verified real run", () => {
    const template = INSTALLATION_TEMPLATE_CONTRACTS.deal_to_verified_closing_readiness;
    const run = realVerifiedRun();

    const awaiting = evaluateInstallationPreflightFromSnapshot(template, healthySnapshot({ runs: [run] }));
    expect(awaiting.stage).toBe("awaiting_reviewer_acceptance");
    expect(awaiting.readyForActivation).toBe(false);
    expect(awaiting.eligibleReviewRunId).toBe(RUN_ID);

    const validated = validateInstallationReviewerReceipt({
      template,
      reviewer: { role: "owner", employeeId: REVIEWER_ID, authorityRevision: 3 },
      run,
      runInitiatorEmployeeId: INITIATOR_ID,
      outcome: "accepted",
      expectedTemplateFingerprint: template.templateFingerprint,
    });
    expect(validated.evidenceDigest).toMatch(/^[0-9a-f]{64}$/);
    expect(validated.dealId).toBe(DEAL_ID);

    const receipt: InstallationReviewerReceipt = {
      receiptId: "77777777-7777-4777-8777-777777777777",
      packId: template.packId,
      packVersion: template.packVersion,
      templateVersion: template.templateVersion,
      templateFingerprint: template.templateFingerprint,
      runId: RUN_ID,
      workId: WORK_ID,
      dealId: DEAL_ID,
      outcome: "accepted",
      reviewerEmployeeId: REVIEWER_ID,
      reviewerRole: "owner",
      reviewerAuthorityRevision: 3,
      runMode: "approval",
      simulated: false,
      evidenceDigest: validated.evidenceDigest,
      note: "Verified closing blockers against canonical deal ledger.",
      kickoffAt: "2026-12-08T11:00:00.000Z",
      acceptedAt: "2026-12-08T11:45:00.000Z",
    };

    const accepted = evaluateInstallationPreflightFromSnapshot(template, healthySnapshot({
      runs: [run],
      reviewerReceipts: [receipt],
    }));
    expect(accepted.stage).toBe("ready_first_result_accepted");
    expect(accepted.readyForActivation).toBe(true);
    expect(accepted.metrics.acceptedRealResultsCount).toBe(1);
    expect(accepted.metrics.kickoffToFirstAcceptedMinutes).toBe(45);
  });

  it("rejects self-review, non-owner reviewers, simulated runs, shadow runs, and template drift", () => {
    const template = INSTALLATION_TEMPLATE_CONTRACTS.deal_to_verified_closing_readiness;
    const run = realVerifiedRun();

    expect(() => validateInstallationReviewerReceipt({
      template,
      reviewer: { role: "owner", employeeId: INITIATOR_ID, authorityRevision: 1 },
      run,
      runInitiatorEmployeeId: INITIATOR_ID,
      outcome: "accepted",
    })).toThrowError(InstallationTemplateError);

    expect(() => validateInstallationReviewerReceipt({
      template,
      reviewer: { role: "participant", employeeId: REVIEWER_ID, authorityRevision: 1 },
      run,
      runInitiatorEmployeeId: INITIATOR_ID,
      outcome: "accepted",
    })).toThrowError(/eligible reviewer role/);

    expect(() => validateInstallationReviewerReceipt({
      template,
      reviewer: { role: "owner", employeeId: REVIEWER_ID, authorityRevision: 1 },
      run: realVerifiedRun({ input: { dealId: DEAL_ID, simulated: true } }),
      runInitiatorEmployeeId: INITIATOR_ID,
      outcome: "accepted",
    })).toThrowError(/Simulated or fixture previews/);

    expect(() => validateInstallationReviewerReceipt({
      template,
      reviewer: { role: "owner", employeeId: REVIEWER_ID, authorityRevision: 1 },
      run: realVerifiedRun({ mode: "shadow", status: "shadow_recorded" }),
      runInitiatorEmployeeId: INITIATOR_ID,
      outcome: "accepted",
    })).toThrowError(/Shadow runs/);

    expect(() => validateInstallationReviewerReceipt({
      template,
      reviewer: { role: "owner", employeeId: REVIEWER_ID, authorityRevision: 1 },
      run,
      runInitiatorEmployeeId: INITIATOR_ID,
      outcome: "accepted",
      expectedTemplateFingerprint: "0".repeat(64),
    })).toThrowError(/template changed/);

    const parsed = RecordInstallationReviewerReceiptSchema.safeParse({
      packId: "deal_to_verified_closing_readiness",
      runId: RUN_ID,
      outcome: "accepted",
      note: "Verified canonical closing readiness.",
      expectedTemplateFingerprint: template.templateFingerprint,
    });
    expect(parsed.success).toBe(true);
  });
});

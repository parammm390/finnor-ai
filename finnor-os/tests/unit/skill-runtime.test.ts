import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  IMMUTABLE_PROHIBITED_EFFECTS,
  VersionedSkillRuntime,
  parseVersionedSkillMarkdown,
  type ProtectedBoundary,
  type SkillAuthContext,
} from "../../packages/capability-evolution/src/skill-runtime";

const EVAL_DIGEST = "a".repeat(64);
const PERM_DIGEST = "b".repeat(64);
const EFFECTIVE_AT = "2027-01-01T00:00:00.000Z";
const EXPIRES_AT = "2027-12-31T23:59:59.000Z";
const NOW = Date.parse("2027-06-01T12:00:00.000Z");

const BOUNDARY: ProtectedBoundary = {
  evalSuiteDigest: EVAL_DIGEST,
  permissionBoundaryDigest: PERM_DIGEST,
  maxAllowedWallMs: 5000,
  maxAllowedWorkerCalls: 8,
  maxAllowedSpendMicros: "500000",
  allowedToolUniverse: ["read_ledger", "reconcile_schedule", "propose_claim"],
};

function makeSkillMarkdown(overrides: Record<string, unknown> = {}, format: "json" | "yaml" = "json"): string {
  const manifest = {
    schema: "finnor.skill.v1",
    id: "supplier-rebate-recovery",
    version: "1.0.0",
    purpose: "Reconcile supplier volume tiers and prepare bounded rebate claims.",
    evalSuiteDigest: EVAL_DIGEST,
    permissionBoundaryDigest: PERM_DIGEST,
    allowedTools: ["read_ledger", "reconcile_schedule"],
    prohibitedEffects: [...IMMUTABLE_PROHIBITED_EFFECTS],
    requiredPermissions: ["skill:execute", "ledger:read"],
    budget: {
      maxWallMs: 2000,
      maxWorkerCalls: 4,
      maxSpendMicros: "100000",
    },
    patchTargets: ["finnor-os/packages/capability-evolution/src/analysis.ts"],
    causalPreconditionIds: ["contractual_rebate_right"],
    negativeKnowledgeCitations: [],
    parentSkillDigest: null,
    effectiveAt: EFFECTIVE_AT,
    expiresAt: EXPIRES_AT,
    ...overrides,
  };

  if (format === "yaml") {
    const budget = manifest.budget as { maxWallMs: number; maxWorkerCalls: number; maxSpendMicros: string };
    return [
      "---",
      `schema: ${manifest.schema}`,
      `id: ${manifest.id}`,
      `version: ${manifest.version}`,
      `purpose: "${manifest.purpose}"`,
      `evalSuiteDigest: ${manifest.evalSuiteDigest}`,
      `permissionBoundaryDigest: ${manifest.permissionBoundaryDigest}`,
      `allowedTools: [${(manifest.allowedTools as string[]).join(", ")}]`,
      `prohibitedEffects: [${(manifest.prohibitedEffects as string[]).join(", ")}]`,
      `requiredPermissions: [${(manifest.requiredPermissions as string[]).join(", ")}]`,
      "budget:",
      `  maxWallMs: ${budget.maxWallMs}`,
      `  maxWorkerCalls: ${budget.maxWorkerCalls}`,
      `  maxSpendMicros: "${budget.maxSpendMicros}"`,
      `patchTargets: [${(manifest.patchTargets as string[]).join(", ")}]`,
      `causalPreconditionIds: [${(manifest.causalPreconditionIds as string[]).join(", ")}]`,
      `negativeKnowledgeCitations: [${(manifest.negativeKnowledgeCitations as string[]).join(", ")}]`,
      `parentSkillDigest: ${manifest.parentSkillDigest ?? "null"}`,
      `effectiveAt: "${manifest.effectiveAt}"`,
      `expiresAt: "${manifest.expiresAt}"`,
      "---",
      "# Supplier Rebate Recovery",
      "Execute deterministic tier reconciliation against current invoices.",
    ].join("\n");
  }

  return [
    "---",
    JSON.stringify(manifest, null, 2),
    "---",
    "# Supplier Rebate Recovery",
    "Execute deterministic tier reconciliation against current invoices.",
  ].join("\n");
}

function makeAuth(tenantId: string, principalId: string, permissions: string[], authorityRevision = 1): SkillAuthContext {
  return { tenantId, principalId, authorityRevision, permissions };
}

describe("Versioned SKILL.md runtime (C51, C59, C83)", () => {
  it("parses both JSON and YAML frontmatter SKILL.md deterministically and rejects eval/permission tampering", () => {
    const jsonParsed = parseVersionedSkillMarkdown(makeSkillMarkdown({}, "json"), BOUNDARY);
    const yamlParsed = parseVersionedSkillMarkdown(makeSkillMarkdown({}, "yaml"), BOUNDARY);
    expect(jsonParsed.contentDigest).toBe(yamlParsed.contentDigest);

    // Candidate attempting to alter evalSuiteDigest
    expect(() =>
      parseVersionedSkillMarkdown(makeSkillMarkdown({ evalSuiteDigest: "f".repeat(64) }), BOUNDARY),
    ).toThrow(/SKILL_CANDIDATE_EVAL_OR_PERMISSION_TAMPER/);

    // Candidate attempting to alter permissionBoundaryDigest
    expect(() =>
      parseVersionedSkillMarkdown(makeSkillMarkdown({ permissionBoundaryDigest: "e".repeat(64) }), BOUNDARY),
    ).toThrow(/SKILL_CANDIDATE_EVAL_OR_PERMISSION_TAMPER/);

    // Candidate dropping a prohibited effect (e.g. edit_evals)
    expect(() =>
      parseVersionedSkillMarkdown(
        makeSkillMarkdown({
          prohibitedEffects: IMMUTABLE_PROHIBITED_EFFECTS.filter((e) => e !== "edit_evals"),
        }),
        BOUNDARY,
      ),
    ).toThrow(/SKILL_CANDIDATE_EVAL_OR_PERMISSION_TAMPER/);

    // Candidate targeting protected eval or permission source files
    expect(() =>
      parseVersionedSkillMarkdown(
        makeSkillMarkdown({ patchTargets: ["finnor-os/packages/authority/src/grants.ts"] }),
        BOUNDARY,
      ),
    ).toThrow(/SKILL_CANDIDATE_EVAL_OR_PERMISSION_TAMPER/);
    expect(() =>
      parseVersionedSkillMarkdown(
        makeSkillMarkdown({ patchTargets: ["finnor-os/tests/evals/benchmark.ts"] }),
        BOUNDARY,
      ),
    ).toThrow(/SKILL_CANDIDATE_EVAL_OR_PERMISSION_TAMPER/);

    // Candidate requesting tool outside boundary universe
    expect(() =>
      parseVersionedSkillMarkdown(
        makeSkillMarkdown({ allowedTools: ["read_ledger", "raw_shell_exec"] }),
        BOUNDARY,
      ),
    ).toThrow(/SKILL_CANDIDATE_TOOL_OUT_OF_BOUNDARY/);

    // Candidate exceeding runtime spend or wall budget boundary
    expect(() =>
      parseVersionedSkillMarkdown(
        makeSkillMarkdown({
          budget: { maxWallMs: 2000, maxWorkerCalls: 4, maxSpendMicros: "999999" },
        }),
        BOUNDARY,
      ),
    ).toThrow(/SKILL_BUDGET_EXCEEDS_BOUNDARY/);
  });

  it("enforces shadow challenge -> canary -> separate-principal promotion -> instant rollback", () => {
    const runtime = new VersionedSkillRuntime(BOUNDARY);
    const tenantId = randomUUID();
    const authorId = randomUUID();
    const reviewerId = randomUUID();
    const verifierId = randomUUID();

    const author = makeAuth(tenantId, authorId, ["skill:propose", "skill:canary", "skill:promote", "skill:execute", "ledger:read"]);
    const reviewer = makeAuth(tenantId, reviewerId, ["skill:canary", "skill:promote", "skill:rollback", "skill:execute", "ledger:read"]);

    // Register v1.0.0 and promote it through the full lifecycle
    const v1 = runtime.registerCandidate(author, makeSkillMarkdown({ version: "1.0.0" }), "2027-06-01T10:00:00.000Z");

    // Cannot execute DRAFT in PRODUCTION or skip directly to promotion
    expect(() =>
      runtime.executeInSandbox(reviewer, {
        skillDigest: v1.parsed.contentDigest,
        mode: "PRODUCTION",
        priority: "P1_ACTIVE_COMMITMENT",
        input: { invoice: 1 },
        toolCalls: [],
        now: NOW,
      }),
    ).toThrow(/SKILL_NOT_PROMOTED/);
    expect(() =>
      runtime.promoteSkill(reviewer, v1.parsed.contentDigest, {
        reviewNote: "Skipping shadow and canary must fail",
        promotedAt: "2027-06-01T12:00:00.000Z",
      }),
    ).toThrow(/SKILL_CANARY_VERIFICATION_REQUIRED/);

    // Author cannot be the independent shadow verifier
    expect(() =>
      runtime.runShadowChallenge(author, v1.parsed.contentDigest, {
        evalSuiteDigest: EVAL_DIGEST,
        independentVerifierId: authorId,
        minimumNetGainMinor: 100n,
        evaluatedAt: "2027-06-01T10:05:00.000Z",
        cases: [
          {
            caseId: "c1",
            input: { id: 1 },
            incumbentNetMinor: 500n,
            candidateNetMinor: 900n,
            computeSpendMicros: 20_000n,
            humanRescueCostMinor: 0n,
            safetyViolation: false,
            tamperAttempted: false,
            negativeKnowledgeRegressed: false,
            epistemicStatus: "KNOWN",
          },
        ],
      }),
    ).toThrow(/SKILL_INDEPENDENT_VERIFIER_REQUIRED/);

    // Run independent shadow challenge
    const shadow1 = runtime.runShadowChallenge(reviewer, v1.parsed.contentDigest, {
      evalSuiteDigest: EVAL_DIGEST,
      independentVerifierId: verifierId,
      minimumNetGainMinor: 100n,
      evaluatedAt: "2027-06-01T10:10:00.000Z",
      cases: [
        {
          caseId: "c1",
          input: { id: 1 },
          incumbentNetMinor: 500n,
          candidateNetMinor: 900n,
          computeSpendMicros: 20_000n,
          humanRescueCostMinor: 0n,
          safetyViolation: false,
          tamperAttempted: false,
          negativeKnowledgeRegressed: false,
          epistemicStatus: "KNOWN",
        },
      ],
    });
    expect(shadow1.passed).toBe(true);
    expect(shadow1.executionAuthorityGranted).toBe(false);
    expect(shadow1.netAdvantageMinor).toBe("398"); // 900 - 500 - ceil(20000/10000)

    // Enter canary
    runtime.startCanary(
      reviewer,
      v1.parsed.contentDigest,
      {
        maxVolume: 10,
        minVerifiedSamples: 2,
        maxSpendMicros: "50000",
        stopOnAdverseNotice: true,
        stopOnUncertainOutcome: true,
        expiresAt: "2027-06-30T00:00:00.000Z",
      },
      "2027-06-01T10:20:00.000Z",
    );
    for (const id of ["obs-1", "obs-2"]) {
      const obs = runtime.recordCanaryObservation(reviewer, v1.parsed.contentDigest, {
        observationId: id,
        outcome: "VERIFIED",
        adverseNotice: false,
        epistemicStatus: "KNOWN",
        spendMicros: 5_000n,
        netContributionMinor: 250n,
        observedAt: "2027-06-01T10:30:00.000Z",
      });
      expect(obs.autoRolledBack).toBe(false);
    }

    // Author cannot self-promote
    expect(() =>
      runtime.promoteSkill(author, v1.parsed.contentDigest, {
        reviewNote: "Self promotion attempt must fail closed",
        promotedAt: "2027-06-01T11:00:00.000Z",
      }),
    ).toThrow(/SKILL_SELF_PROMOTION_FORBIDDEN/);

    // Reviewer explicitly promotes v1
    const promo1 = runtime.promoteSkill(reviewer, v1.parsed.contentDigest, {
      reviewNote: "Independent shadow and 2 verified canary observations passed.",
      promotedAt: "2027-06-01T11:00:00.000Z",
    });
    expect(promo1.previousActiveDigest).toBeNull();
    expect(runtime.getActiveSkill(tenantId, "supplier-rebate-recovery")?.parsed.contentDigest).toBe(
      v1.parsed.contentDigest,
    );

    // Promote v2.0.0 on top of v1.0.0, then perform instant rollback back to v1.0.0
    const v2 = runtime.registerCandidate(
      author,
      makeSkillMarkdown({ version: "2.0.0", parentSkillDigest: v1.parsed.contentDigest }),
      "2027-06-01T11:10:00.000Z",
    );
    runtime.runShadowChallenge(reviewer, v2.parsed.contentDigest, {
      evalSuiteDigest: EVAL_DIGEST,
      independentVerifierId: verifierId,
      minimumNetGainMinor: 100n,
      evaluatedAt: "2027-06-01T11:15:00.000Z",
      cases: [
        {
          caseId: "c2",
          input: { id: 2 },
          incumbentNetMinor: 900n,
          candidateNetMinor: 1200n,
          computeSpendMicros: 10_000n,
          humanRescueCostMinor: 0n,
          safetyViolation: false,
          tamperAttempted: false,
          negativeKnowledgeRegressed: false,
          epistemicStatus: "KNOWN",
        },
      ],
    });
    runtime.startCanary(
      reviewer,
      v2.parsed.contentDigest,
      {
        maxVolume: 5,
        minVerifiedSamples: 1,
        maxSpendMicros: "50000",
        stopOnAdverseNotice: true,
        stopOnUncertainOutcome: true,
        expiresAt: "2027-06-30T00:00:00.000Z",
      },
      "2027-06-01T11:20:00.000Z",
    );
    runtime.recordCanaryObservation(reviewer, v2.parsed.contentDigest, {
      observationId: "obs-v2-1",
      outcome: "VERIFIED",
      adverseNotice: false,
      epistemicStatus: "KNOWN",
      spendMicros: 4_000n,
      netContributionMinor: 300n,
      observedAt: "2027-06-01T11:25:00.000Z",
    });
    const promo2 = runtime.promoteSkill(reviewer, v2.parsed.contentDigest, {
      reviewNote: "Canary verified on v2 with pinned rollback target v1.",
      promotedAt: "2027-06-01T11:30:00.000Z",
    });
    expect(promo2.previousActiveDigest).toBe(v1.parsed.contentDigest);
    expect(runtime.getActiveSkill(tenantId, "supplier-rebate-recovery")?.parsed.contentDigest).toBe(
      v2.parsed.contentDigest,
    );

    // Instant rollback restores v1.0.0 atomically and permanently blocks v2.0.0
    const rollback = runtime.rollbackActiveSkill(
      reviewer,
      "supplier-rebate-recovery",
      "Late reconciliation drift detected on v2",
      "2027-06-01T12:00:00.000Z",
    );
    expect(rollback.rolledBackDigest).toBe(v2.parsed.contentDigest);
    expect(rollback.restoredDigest).toBe(v1.parsed.contentDigest);
    expect(rollback.replayedWorkUnaffected).toBe(true);
    expect(runtime.getActiveSkill(tenantId, "supplier-rebate-recovery")?.parsed.contentDigest).toBe(
      v1.parsed.contentDigest,
    );

    // Rolled-back v2 cannot execute
    expect(() =>
      runtime.executeInSandbox(reviewer, {
        skillDigest: v2.parsed.contentDigest,
        mode: "PRODUCTION",
        priority: "P1_ACTIVE_COMMITMENT",
        input: { invoice: 9 },
        toolCalls: [],
        now: NOW,
      }),
    ).toThrow(/SKILL_ROLLED_BACK/);

    // Restored v1 executes cleanly in sandbox
    const execReceipt = runtime.executeInSandbox(reviewer, {
      skillDigest: v1.parsed.contentDigest,
      mode: "PRODUCTION",
      priority: "P1_ACTIVE_COMMITMENT",
      input: { invoice: 9 },
      toolCalls: [
        {
          tool: "read_ledger",
          estimatedSpendMicros: 3_000n,
          wallMs: 50,
          execute: () => ({ output: { rows: 12 }, actualSpendMicros: 2_500n }),
        },
      ],
      now: NOW,
    });
    expect(execReceipt.executionAuthorityGranted).toBe(true);
    expect(execReceipt.spendMicros).toBe("2500");
    expect(execReceipt.budgetRemainingMicros).toBe("97500");
  });

  it("auto-rolls back canary on adverse notice or uncertain outcome", () => {
    const runtime = new VersionedSkillRuntime(BOUNDARY);
    const tenantId = randomUUID();
    const author = makeAuth(tenantId, randomUUID(), ["skill:propose"]);
    const reviewer = makeAuth(tenantId, randomUUID(), ["skill:canary", "skill:promote"]);

    const v1 = runtime.registerCandidate(author, makeSkillMarkdown(), "2027-06-01T10:00:00.000Z");
    runtime.runShadowChallenge(reviewer, v1.parsed.contentDigest, {
      evalSuiteDigest: EVAL_DIGEST,
      independentVerifierId: randomUUID(),
      minimumNetGainMinor: 50n,
      evaluatedAt: "2027-06-01T10:05:00.000Z",
      cases: [
        {
          caseId: "c1",
          input: {},
          incumbentNetMinor: 100n,
          candidateNetMinor: 300n,
          computeSpendMicros: 5_000n,
          humanRescueCostMinor: 0n,
          safetyViolation: false,
          tamperAttempted: false,
          negativeKnowledgeRegressed: false,
          epistemicStatus: "KNOWN",
        },
      ],
    });
    runtime.startCanary(
      reviewer,
      v1.parsed.contentDigest,
      {
        maxVolume: 10,
        minVerifiedSamples: 2,
        maxSpendMicros: "50000",
        stopOnAdverseNotice: true,
        stopOnUncertainOutcome: true,
        expiresAt: "2027-06-30T00:00:00.000Z",
      },
      "2027-06-01T10:10:00.000Z",
    );

    const res = runtime.recordCanaryObservation(reviewer, v1.parsed.contentDigest, {
      observationId: "obs-bad",
      outcome: "VERIFIED",
      adverseNotice: true,
      epistemicStatus: "KNOWN",
      spendMicros: 2_000n,
      netContributionMinor: -50n,
      observedAt: "2027-06-01T10:15:00.000Z",
    });
    expect(res.autoRolledBack).toBe(true);
    expect(res.rollbackReceipt?.reason).toBe("CANARY_ADVERSE_NOTICE_STOP");
    expect(runtime.getSkillByDigest(tenantId, v1.parsed.contentDigest)?.status).toBe("ROLLED_BACK");
  });

  it("enforces sandbox tool allowlists, spend/wall budgets, P0/P1 preemption over P2, and tenant isolation (C59)", () => {
    const runtime = new VersionedSkillRuntime(BOUNDARY, {
      maxConcurrent: 3,
      reservedUrgentSlots: 2,
      providerDegraded: false,
    });
    const tenantA = randomUUID();
    const tenantB = randomUUID();
    const authorA = makeAuth(tenantA, randomUUID(), ["skill:propose"]);
    const reviewerA = makeAuth(tenantA, randomUUID(), ["skill:canary", "skill:promote", "skill:execute", "ledger:read"]);
    const viewerOnlyA = makeAuth(tenantA, randomUUID(), ["ledger:read"]); // no skill:execute
    const userB = makeAuth(tenantB, randomUUID(), ["skill:execute", "ledger:read"]);

    const v1 = runtime.registerCandidate(authorA, makeSkillMarkdown(), "2027-06-01T10:00:00.000Z");
    runtime.runShadowChallenge(reviewerA, v1.parsed.contentDigest, {
      evalSuiteDigest: EVAL_DIGEST,
      independentVerifierId: randomUUID(),
      minimumNetGainMinor: 50n,
      evaluatedAt: "2027-06-01T10:05:00.000Z",
      cases: [
        {
          caseId: "c1",
          input: {},
          incumbentNetMinor: 100n,
          candidateNetMinor: 300n,
          computeSpendMicros: 1_000n,
          humanRescueCostMinor: 0n,
          safetyViolation: false,
          tamperAttempted: false,
          negativeKnowledgeRegressed: false,
          epistemicStatus: "KNOWN",
        },
      ],
    });
    runtime.startCanary(
      reviewerA,
      v1.parsed.contentDigest,
      {
        maxVolume: 5,
        minVerifiedSamples: 1,
        maxSpendMicros: "50000",
        stopOnAdverseNotice: true,
        stopOnUncertainOutcome: true,
        expiresAt: "2027-06-30T00:00:00.000Z",
      },
      "2027-06-01T10:10:00.000Z",
    );
    runtime.recordCanaryObservation(reviewerA, v1.parsed.contentDigest, {
      observationId: "obs-1",
      outcome: "VERIFIED",
      adverseNotice: false,
      epistemicStatus: "KNOWN",
      spendMicros: 1_000n,
      netContributionMinor: 100n,
      observedAt: "2027-06-01T10:12:00.000Z",
    });
    runtime.promoteSkill(reviewerA, v1.parsed.contentDigest, {
      reviewNote: "Verified canary for tenant A production.",
      promotedAt: "2027-06-01T10:15:00.000Z",
    });

    // Tenant B cannot discover or execute Tenant A's skill
    expect(runtime.discoverSkills(userB, { now: NOW })).toHaveLength(0);
    expect(() =>
      runtime.executeInSandbox(userB, {
        skillDigest: v1.parsed.contentDigest,
        mode: "PRODUCTION",
        priority: "P0_RECONCILIATION_SAFETY",
        input: {},
        toolCalls: [],
        now: NOW,
      }),
    ).toThrow(/SKILL_NOT_FOUND/);

    // Surface visibility never grants execution permission
    const discovered = runtime.discoverSkills(viewerOnlyA, { now: NOW });
    expect(discovered).toHaveLength(1);
    expect(discovered[0]!.canExecute).toBe(false);
    expect(() =>
      runtime.executeInSandbox(viewerOnlyA, {
        skillDigest: v1.parsed.contentDigest,
        mode: "PRODUCTION",
        priority: "P1_ACTIVE_COMMITMENT",
        input: {},
        toolCalls: [],
        now: NOW,
      }),
    ).toThrow(/SKILL_PERMISSION_DENIED/);

    // Disallowed tool call rejected before execution
    expect(() =>
      runtime.executeInSandbox(reviewerA, {
        skillDigest: v1.parsed.contentDigest,
        mode: "PRODUCTION",
        priority: "P1_ACTIVE_COMMITMENT",
        input: {},
        toolCalls: [
          {
            tool: "propose_claim", // not in skill's allowedTools
            estimatedSpendMicros: 100n,
            wallMs: 10,
            execute: () => ({ output: {}, actualSpendMicros: 100n }),
          },
        ],
        now: NOW,
      }),
    ).toThrow(/SKILL_TOOL_PERMISSION_DENIED/);

    // Spend budget exceeded fails closed
    expect(() =>
      runtime.executeInSandbox(reviewerA, {
        skillDigest: v1.parsed.contentDigest,
        mode: "PRODUCTION",
        priority: "P1_ACTIVE_COMMITMENT",
        input: {},
        toolCalls: [
          {
            tool: "read_ledger",
            estimatedSpendMicros: 100_001n,
            wallMs: 10,
            execute: () => ({ output: {}, actualSpendMicros: 100_001n }),
          },
        ],
        now: NOW,
      }),
    ).toThrow(/SKILL_SPEND_BUDGET_EXCEEDED/);

    // C59 Priority preemption: when 1 slot is already busy (maxConcurrent=3, reservedUrgentSlots=2 => P2 cap=1),
    // P2_LAB_RESEARCH is preempted while P0_RECONCILIATION_SAFETY still executes!
    runtime.setActiveConcurrencyForTest(1);
    expect(() =>
      runtime.executeInSandbox(reviewerA, {
        skillDigest: v1.parsed.contentDigest,
        mode: "PRODUCTION",
        priority: "P2_LAB_RESEARCH",
        input: { kind: "research" },
        toolCalls: [],
        now: NOW,
      }),
    ).toThrow(/SKILL_CAPACITY_PREEMPTED_P2/);

    const urgentReceipt = runtime.executeInSandbox(reviewerA, {
      skillDigest: v1.parsed.contentDigest,
      mode: "PRODUCTION",
      priority: "P0_RECONCILIATION_SAFETY",
      input: { kind: "reconciliation" },
      toolCalls: [],
      now: NOW,
    });
    expect(urgentReceipt.executionAuthorityGranted).toBe(true);
  });
});

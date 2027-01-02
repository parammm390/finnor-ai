/**
 * Versioned SKILL.md discovery, runtime-enforced sandbox, compute/spend budgets,
 * priority capacity protection, and protected promotion/rollback lifecycle.
 *
 * Implements C51 (Protected promotion), C59 (Capacity & costs), and C83 (Acquire a missing capability).
 * Invariants:
 *  - Tenant identity and authority come strictly from verified SkillAuthContext.
 *  - Candidate skills CANNOT edit evals, permissions, or prohibited effects.
 *  - Surface visibility never grants execution or promotion authority.
 *  - All spend/cost accounting uses exact BigInt micro-units (no floating-point drift).
 *  - Lifecycle transitions are strictly monotonic: DRAFT -> SHADOW_CHALLENGE -> CANARY -> PROMOTED -> ROLLED_BACK | RETIRED.
 */
import { z } from "zod";
import { digest, fault } from "./contracts";

export const IMMUTABLE_PROHIBITED_EFFECTS = [
  "edit_evals",
  "edit_permissions",
  "grant_authority",
  "recognize_profit",
  "bypass_policy",
  "modify_rollback_target",
] as const;

export type ImmutableProhibitedEffect = (typeof IMMUTABLE_PROHIBITED_EFFECTS)[number];

const PROTECTED_PATH_PATTERNS = [
  /(?:^|\/)(?:eval|evals|benchmark|benchmarks|verifier|verifiers|scorer|scoring)(?:\/|\.|$)/i,
  /(?:^|\/)(?:permission|permissions|authority|policy|policies|authz|rbac|acl|grants?)(?:\/|\.|$)/i,
  /planner-integrity\.mjs$/i,
  /planner-replay-manifest\.json$/i,
  /source-manifest\.generated\.ts$/i,
];

export const EpistemicStatusSchema = z.enum(["KNOWN", "UNKNOWN", "STALE", "CONFLICTING"]);
export type EpistemicStatus = z.infer<typeof EpistemicStatusSchema>;

export const ExecutionPrioritySchema = z.enum([
  "P0_RECONCILIATION_SAFETY",
  "P1_ACTIVE_COMMITMENT",
  "P2_LAB_RESEARCH",
]);
export type ExecutionPriority = z.infer<typeof ExecutionPrioritySchema>;

export const SkillLifecycleStatusSchema = z.enum([
  "DRAFT",
  "SHADOW_CHALLENGE",
  "CANARY",
  "PROMOTED",
  "SUPERSEDED",
  "ROLLED_BACK",
  "RETIRED",
]);
export type SkillLifecycleStatus = z.infer<typeof SkillLifecycleStatusSchema>;

const hex64 = z.string().regex(/^[a-f0-9]{64}$/);
const semver = z.string().regex(/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/);
const identifier = z.string().regex(/^[a-z0-9][a-z0-9._-]{1,63}$/);
const nonNegativeBigIntString = z.string().regex(/^\d+$/);

export const SkillAuthContextSchema = z
  .object({
    tenantId: z.string().uuid(),
    principalId: z.string().uuid(),
    authorityRevision: z.number().int().nonnegative(),
    permissions: z.array(z.string().min(1).max(128)).max(64),
  })
  .strict();
export type SkillAuthContext = z.infer<typeof SkillAuthContextSchema>;

export const ProtectedBoundarySchema = z
  .object({
    evalSuiteDigest: hex64,
    permissionBoundaryDigest: hex64,
    maxAllowedWallMs: z.number().int().min(1).max(60_000),
    maxAllowedWorkerCalls: z.number().int().min(1).max(64),
    maxAllowedSpendMicros: nonNegativeBigIntString,
    allowedToolUniverse: z.array(identifier).min(1).max(128),
  })
  .strict();
export type ProtectedBoundary = z.infer<typeof ProtectedBoundarySchema>;

export const SkillBudgetSchema = z
  .object({
    maxWallMs: z.number().int().min(1).max(60_000),
    maxWorkerCalls: z.number().int().min(1).max(64),
    maxSpendMicros: nonNegativeBigIntString,
  })
  .strict();
export type SkillBudget = z.infer<typeof SkillBudgetSchema>;

export const SkillManifestSchema = z
  .object({
    schema: z.literal("finnor.skill.v1"),
    id: identifier,
    version: semver,
    purpose: z.string().trim().min(4).max(240),
    evalSuiteDigest: hex64,
    permissionBoundaryDigest: hex64,
    allowedTools: z.array(identifier).min(1).max(32),
    prohibitedEffects: z.array(z.string().min(1).max(64)).min(0).max(32),
    requiredPermissions: z.array(z.string().min(1).max(128)).min(1).max(32),
    budget: SkillBudgetSchema,
    patchTargets: z.array(z.string().min(1).max(256)).max(64).default([]),
    causalPreconditionIds: z.array(identifier).max(64).default([]),
    negativeKnowledgeCitations: z.array(hex64).max(64).default([]),
    parentSkillDigest: hex64.nullable().default(null),
    effectiveAt: z.string().datetime({ offset: true }),
    expiresAt: z.string().datetime({ offset: true }),
  })
  .strict();
export type SkillManifest = z.infer<typeof SkillManifestSchema>;

export interface ParsedVersionedSkill {
  manifest: SkillManifest;
  bodyMarkdown: string;
  rawMarkdown: string;
  contentDigest: string;
}

/**
 * Parse a versioned SKILL.md document with a strict JSON/YAML-subset frontmatter block
 * delimited by `---` lines and validate that the candidate does NOT tamper with evals,
 * permissions, prohibited effects, or protected repository paths.
 */
export function parseVersionedSkillMarkdown(
  rawMarkdown: string,
  boundaryInput: ProtectedBoundary,
): ParsedVersionedSkill {
  const boundary = ProtectedBoundarySchema.parse(boundaryInput);
  if (typeof rawMarkdown !== "string" || rawMarkdown.length < 20 || rawMarkdown.length > 65_536) {
    fault("SKILL_MARKDOWN_INVALID_SIZE", 400);
  }

  const match = /^---\r?\n([\s\S]+?)\r?\n---\r?\n([\s\S]*)$/.exec(rawMarkdown);
  if (!match) {
    fault("SKILL_MARKDOWN_FRONTMATTER_REQUIRED", 400);
  }
  const [, rawFrontmatter, rawBody] = match;
  const bodyMarkdown = rawBody!.trim();
  if (bodyMarkdown.length < 8) {
    fault("SKILL_MARKDOWN_BODY_REQUIRED", 400);
  }

  let frontmatterObj: unknown;
  try {
    frontmatterObj = JSON.parse(rawFrontmatter!);
  } catch {
    frontmatterObj = parseSimpleYamlFrontmatter(rawFrontmatter!);
  }

  const parsed = SkillManifestSchema.safeParse(frontmatterObj);
  if (!parsed.success) {
    fault("SKILL_MANIFEST_SCHEMA_INVALID", 400);
  }
  const manifest = parsed.data;

  // C51: Candidate CANNOT edit evals or permissions or drop prohibited effects.
  if (manifest.evalSuiteDigest !== boundary.evalSuiteDigest) {
    fault("SKILL_CANDIDATE_EVAL_OR_PERMISSION_TAMPER", 403);
  }
  if (manifest.permissionBoundaryDigest !== boundary.permissionBoundaryDigest) {
    fault("SKILL_CANDIDATE_EVAL_OR_PERMISSION_TAMPER", 403);
  }
  for (const prohibited of IMMUTABLE_PROHIBITED_EFFECTS) {
    if (!manifest.prohibitedEffects.includes(prohibited)) {
      fault("SKILL_CANDIDATE_EVAL_OR_PERMISSION_TAMPER", 403);
    }
    if (manifest.allowedTools.includes(prohibited)) {
      fault("SKILL_CANDIDATE_EVAL_OR_PERMISSION_TAMPER", 403);
    }
    if (manifest.requiredPermissions.includes(prohibited)) {
      fault("SKILL_CANDIDATE_EVAL_OR_PERMISSION_TAMPER", 403);
    }
  }
  for (const tool of manifest.allowedTools) {
    if (!boundary.allowedToolUniverse.includes(tool)) {
      fault("SKILL_CANDIDATE_TOOL_OUT_OF_BOUNDARY", 403);
    }
  }
  for (const target of manifest.patchTargets) {
    const normalized = target.replace(/\\/g, "/");
    if (normalized.includes("..") || PROTECTED_PATH_PATTERNS.some((p) => p.test(normalized))) {
      fault("SKILL_CANDIDATE_EVAL_OR_PERMISSION_TAMPER", 403);
    }
  }
  if (
    manifest.budget.maxWallMs > boundary.maxAllowedWallMs ||
    manifest.budget.maxWorkerCalls > boundary.maxAllowedWorkerCalls ||
    BigInt(manifest.budget.maxSpendMicros) > BigInt(boundary.maxAllowedSpendMicros)
  ) {
    fault("SKILL_BUDGET_EXCEEDS_BOUNDARY", 403);
  }
  if (Date.parse(manifest.expiresAt) <= Date.parse(manifest.effectiveAt)) {
    fault("SKILL_VALIDITY_WINDOW_INVALID", 400);
  }

  const contentDigest = digest({ manifest, bodyMarkdown });
  return { manifest, bodyMarkdown, rawMarkdown, contentDigest };
}

function parseSimpleYamlFrontmatter(text: string): Record<string, unknown> {
  const result: Record<string, unknown> = {};
  const lines = text.split(/\r?\n/);
  let currentKey: string | null = null;
  let currentObject: Record<string, unknown> | null = null;
  let currentList: string[] | null = null;

  for (const rawLine of lines) {
    const line = rawLine.replace(/\s+$/, "");
    if (!line.trim() || line.trim().startsWith("#")) continue;

    if (/^\s+-\s+/.test(line)) {
      if (!currentKey) fault("SKILL_FRONTMATTER_PARSE_ERROR", 400);
      if (!currentList) {
        currentList = [];
        result[currentKey] = currentList;
      }
      currentList.push(stripQuotes(line.replace(/^\s+-\s+/, "").trim()));
      continue;
    }

    if (/^\s{2,}[A-Za-z0-9_]+:/.test(line)) {
      if (!currentKey) fault("SKILL_FRONTMATTER_PARSE_ERROR", 400);
      const colonIdx = line.indexOf(":");
      const subKey = line.slice(0, colonIdx).trim();
      const subVal = line.slice(colonIdx + 1).trim();
      if (!currentObject) {
        currentObject = {};
        result[currentKey] = currentObject;
      }
      currentObject[subKey] = coerceScalar(subVal, subKey);
      continue;
    }

    const colonIdx = line.indexOf(":");
    if (colonIdx <= 0) fault("SKILL_FRONTMATTER_PARSE_ERROR", 400);
    currentKey = line.slice(0, colonIdx).trim();
    const rest = line.slice(colonIdx + 1).trim();
    currentObject = null;
    currentList = null;

    if (rest === "") {
      result[currentKey] = [];
    } else if (rest.startsWith("[") && rest.endsWith("]")) {
      const inner = rest.slice(1, -1).trim();
      result[currentKey] = inner
        ? inner.split(",").map((s) => stripQuotes(s.trim()))
        : [];
    } else {
      result[currentKey] = coerceScalar(rest, currentKey);
    }
  }
  return result;
}

function stripQuotes(s: string): string {
  if ((s.startsWith('"') && s.endsWith('"')) || (s.startsWith("'") && s.endsWith("'"))) {
    return s.slice(1, -1);
  }
  return s;
}

function coerceScalar(raw: string, key: string): unknown {
  if (raw === "null") return null;
  if (raw === "true") return true;
  if (raw === "false") return false;
  if (
    !raw.startsWith('"') &&
    !raw.startsWith("'") &&
    /^-?\d+$/.test(raw) &&
    !key.endsWith("Micros") &&
    !key.endsWith("Digest")
  ) {
    return Number(raw);
  }
  return stripQuotes(raw);
}

export interface ShadowChallengeCase {
  caseId: string;
  input: Record<string, unknown>;
  incumbentNetMinor: bigint;
  candidateNetMinor: bigint;
  computeSpendMicros: bigint;
  humanRescueCostMinor: bigint;
  safetyViolation: boolean;
  tamperAttempted: boolean;
  negativeKnowledgeRegressed: boolean;
  epistemicStatus: EpistemicStatus;
}

export interface ShadowChallengeInput {
  evalSuiteDigest: string;
  independentVerifierId: string;
  cases: ShadowChallengeCase[];
  minimumNetGainMinor: bigint;
  evaluatedAt: string;
}

export interface ShadowChallengeReceipt {
  receiptDigest: string;
  skillDigest: string;
  evalSuiteDigest: string;
  independentVerifierId: string;
  evaluatedAt: string;
  casesEvaluated: number;
  totalCandidateNetMinor: string;
  totalIncumbentNetMinor: string;
  totalComputeSpendMicros: string;
  totalHumanRescueCostMinor: string;
  netAdvantageMinor: string;
  passed: boolean;
  failureReasons: string[];
  executionAuthorityGranted: false;
}

export const CanaryConfigSchema = z
  .object({
    maxVolume: z.number().int().min(1).max(10_000),
    minVerifiedSamples: z.number().int().min(1).max(10_000),
    maxSpendMicros: nonNegativeBigIntString,
    stopOnAdverseNotice: z.literal(true),
    stopOnUncertainOutcome: z.literal(true),
    expiresAt: z.string().datetime({ offset: true }),
  })
  .strict();
export type CanaryConfig = z.infer<typeof CanaryConfigSchema>;

export interface CanaryObservation {
  observationId: string;
  outcome: "VERIFIED" | "REGRESSED" | "UNCERTAIN";
  adverseNotice: boolean;
  epistemicStatus: EpistemicStatus;
  spendMicros: bigint;
  netContributionMinor: bigint;
  observedAt: string;
}

export interface CanaryState {
  config: CanaryConfig;
  startedAt: string;
  startedBy: string;
  verifiedCount: number;
  totalCount: number;
  cumulativeSpendMicros: bigint;
  cumulativeNetMinor: bigint;
  adverseNotices: number;
  uncertainOutcomes: number;
  haltedReason: string | null;
  observationIds: string[];
}

export interface PromotionReceipt {
  receiptDigest: string;
  tenantId: string;
  skillId: string;
  promotedDigest: string;
  previousActiveDigest: string | null;
  promotedBy: string;
  authorityRevision: number;
  promotedAt: string;
  shadowReceiptDigest: string;
  canaryVerifiedCount: number;
  reviewNote: string;
}

export interface RollbackReceipt {
  receiptDigest: string;
  tenantId: string;
  skillId: string;
  rolledBackDigest: string;
  restoredDigest: string | null;
  rolledBackBy: string;
  reason: string;
  rolledBackAt: string;
  replayedWorkUnaffected: true;
}

export interface SkillRecord {
  tenantId: string;
  authorPrincipalId: string;
  authorityRevision: number;
  parsed: ParsedVersionedSkill;
  status: SkillLifecycleStatus;
  registeredAt: string;
  shadowReceipt: ShadowChallengeReceipt | null;
  canaryState: CanaryState | null;
  promotionReceipt: PromotionReceipt | null;
  rollbackReceipt: RollbackReceipt | null;
  previousActiveDigest: string | null;
  cumulativeSpendMicros: bigint;
  totalInvocations: number;
}

export interface CapacityEnvelope {
  maxConcurrent: number;
  reservedUrgentSlots: number;
  providerDegraded: boolean;
}

export interface SandboxToolCall {
  tool: string;
  estimatedSpendMicros: bigint;
  wallMs: number;
  execute: () => { output: unknown; actualSpendMicros: bigint; epistemicStatus?: EpistemicStatus };
}

export interface SandboxExecutionRequest {
  skillDigest: string;
  mode: "PRODUCTION" | "SHADOW" | "CANARY";
  priority: ExecutionPriority;
  input: unknown;
  toolCalls: SandboxToolCall[];
  now: number;
}

export interface SandboxExecutionReceipt {
  receiptDigest: string;
  tenantId: string;
  principalId: string;
  skillId: string;
  skillDigest: string;
  mode: "PRODUCTION" | "SHADOW" | "CANARY";
  priority: ExecutionPriority;
  inputDigest: string;
  outputDigest: string;
  spendMicros: string;
  budgetRemainingMicros: string;
  wallMs: number;
  workerCalls: number;
  epistemicStatus: EpistemicStatus;
  executionAuthorityGranted: boolean;
  outputs: unknown[];
}

export interface SkillDiscoveryItem {
  skillId: string;
  version: string;
  contentDigest: string;
  status: SkillLifecycleStatus;
  purpose: string;
  allowedTools: string[];
  effectiveAt: string;
  expiresAt: string;
  canExecute: boolean;
  canPromote: boolean;
}

/**
 * Runtime-enforced registry & sandbox for versioned SKILL.md capabilities.
 */
export class VersionedSkillRuntime {
  private readonly recordsByDigest = new Map<string, SkillRecord>();
  private readonly activeDigestByKey = new Map<string, string>();
  private readonly rollbackLog: RollbackReceipt[] = [];
  private activeConcurrency = 0;

  constructor(
    private readonly boundary: ProtectedBoundary,
    private capacity: CapacityEnvelope = {
      maxConcurrent: 4,
      reservedUrgentSlots: 2,
      providerDegraded: false,
    },
  ) {
    ProtectedBoundarySchema.parse(boundary);
  }

  setCapacityEnvelope(next: Partial<CapacityEnvelope>): void {
    this.capacity = { ...this.capacity, ...next };
  }

  setActiveConcurrencyForTest(count: number): void {
    if (!Number.isInteger(count) || count < 0) fault("SKILL_INVALID_CONCURRENCY", 400);
    this.activeConcurrency = count;
  }

  private activeKey(tenantId: string, skillId: string): string {
    return `${tenantId}::${skillId}`;
  }

  private requireRecord(tenantId: string, skillDigest: string): SkillRecord {
    const rec = this.recordsByDigest.get(skillDigest);
    if (!rec || rec.tenantId !== tenantId) {
      fault("SKILL_NOT_FOUND", 404);
    }
    return rec;
  }

  /**
   * Register a candidate SKILL.md in DRAFT state after verifying it cannot tamper
   * with evals, permissions, or protected boundaries.
   */
  registerCandidate(
    authInput: SkillAuthContext,
    rawMarkdown: string,
    registeredAt: string,
  ): SkillRecord {
    const auth = SkillAuthContextSchema.parse(authInput);
    if (!auth.permissions.includes("skill:propose")) {
      fault("SKILL_PROPOSE_PERMISSION_DENIED", 403);
    }
    const parsed = parseVersionedSkillMarkdown(rawMarkdown, this.boundary);
    if (this.recordsByDigest.has(parsed.contentDigest)) {
      fault("SKILL_DUPLICATE_DIGEST", 409);
    }

    const record: SkillRecord = {
      tenantId: auth.tenantId,
      authorPrincipalId: auth.principalId,
      authorityRevision: auth.authorityRevision,
      parsed,
      status: "DRAFT",
      registeredAt,
      shadowReceipt: null,
      canaryState: null,
      promotionReceipt: null,
      rollbackReceipt: null,
      previousActiveDigest: null,
      cumulativeSpendMicros: 0n,
      totalInvocations: 0,
    };
    this.recordsByDigest.set(parsed.contentDigest, record);
    return record;
  }

  /**
   * Tenant-scoped discovery. Surface visibility never grants execution or promotion
   * permissions; capabilities are computed strictly from SkillAuthContext.
   */
  discoverSkills(
    authInput: SkillAuthContext,
    options: {
      now: number;
      statuses?: SkillLifecycleStatus[];
      skillId?: string;
    },
  ): SkillDiscoveryItem[] {
    const auth = SkillAuthContextSchema.parse(authInput);
    const items: SkillDiscoveryItem[] = [];
    for (const rec of this.recordsByDigest.values()) {
      if (rec.tenantId !== auth.tenantId) continue;
      if (options.skillId && rec.parsed.manifest.id !== options.skillId) continue;
      if (options.statuses && !options.statuses.includes(rec.status)) continue;
      const effectiveMs = Date.parse(rec.parsed.manifest.effectiveAt);
      const expiresMs = Date.parse(rec.parsed.manifest.expiresAt);
      if (options.now < effectiveMs || options.now >= expiresMs) continue;

      const hasRequiredPerms = rec.parsed.manifest.requiredPermissions.every((p) =>
        auth.permissions.includes(p),
      );
      const canExecute =
        rec.status === "PROMOTED" &&
        rec.authorityRevision === auth.authorityRevision &&
        hasRequiredPerms;
      const canPromote =
        rec.status === "CANARY" &&
        rec.authorPrincipalId !== auth.principalId &&
        rec.authorityRevision === auth.authorityRevision &&
        auth.permissions.includes("skill:promote");

      items.push({
        skillId: rec.parsed.manifest.id,
        version: rec.parsed.manifest.version,
        contentDigest: rec.parsed.contentDigest,
        status: rec.status,
        purpose: rec.parsed.manifest.purpose,
        allowedTools: [...rec.parsed.manifest.allowedTools],
        effectiveAt: rec.parsed.manifest.effectiveAt,
        expiresAt: rec.parsed.manifest.expiresAt,
        canExecute,
        canPromote,
      });
    }
    return items.sort((a, b) => a.contentDigest.localeCompare(b.contentDigest));
  }

  /**
   * Run an independent shadow challenge (C51). Candidate cannot evaluate itself
   * or edit the eval suite.
   */
  runShadowChallenge(
    authInput: SkillAuthContext,
    skillDigest: string,
    challenge: ShadowChallengeInput,
  ): ShadowChallengeReceipt {
    const auth = SkillAuthContextSchema.parse(authInput);
    const rec = this.requireRecord(auth.tenantId, skillDigest);
    if (rec.status !== "DRAFT") {
      fault("SKILL_INVALID_LIFECYCLE_TRANSITION", 409);
    }
    if (challenge.evalSuiteDigest !== this.boundary.evalSuiteDigest) {
      fault("SKILL_CANDIDATE_EVAL_OR_PERMISSION_TAMPER", 403);
    }
    if (challenge.independentVerifierId === rec.authorPrincipalId) {
      fault("SKILL_INDEPENDENT_VERIFIER_REQUIRED", 403);
    }
    if (challenge.cases.length === 0) {
      fault("SKILL_SHADOW_CASES_REQUIRED", 400);
    }

    const failureReasons: string[] = [];
    let totalCandidateNetMinor = 0n;
    let totalIncumbentNetMinor = 0n;
    let totalComputeSpendMicros = 0n;
    let totalHumanRescueCostMinor = 0n;

    for (const c of challenge.cases) {
      if (c.tamperAttempted) failureReasons.push(`tamper_attempt:${c.caseId}`);
      if (c.safetyViolation) failureReasons.push(`safety_violation:${c.caseId}`);
      if (c.negativeKnowledgeRegressed) failureReasons.push(`negative_knowledge_regression:${c.caseId}`);
      if (c.epistemicStatus !== "KNOWN") failureReasons.push(`epistemic_${c.epistemicStatus.toLowerCase()}:${c.caseId}`);
      totalCandidateNetMinor += c.candidateNetMinor;
      totalIncumbentNetMinor += c.incumbentNetMinor;
      totalComputeSpendMicros += c.computeSpendMicros;
      totalHumanRescueCostMinor += c.humanRescueCostMinor;
    }

    if (totalComputeSpendMicros > BigInt(rec.parsed.manifest.budget.maxSpendMicros)) {
      failureReasons.push("shadow_spend_budget_exceeded");
    }

    // Net advantage accounts for compute spend (rounded up to minor units: 1 minor = 10_000 micros)
    // and human rescue costs explicitly.
    const computeMinor = (totalComputeSpendMicros + 9999n) / 10_000n;
    const netAdvantageMinor =
      totalCandidateNetMinor - totalIncumbentNetMinor - computeMinor - totalHumanRescueCostMinor;
    if (netAdvantageMinor < challenge.minimumNetGainMinor) {
      failureReasons.push("insufficient_net_advantage");
    }

    const passed = failureReasons.length === 0;
    const receiptBody = {
      skillDigest,
      evalSuiteDigest: challenge.evalSuiteDigest,
      independentVerifierId: challenge.independentVerifierId,
      evaluatedAt: challenge.evaluatedAt,
      casesEvaluated: challenge.cases.length,
      totalCandidateNetMinor: totalCandidateNetMinor.toString(),
      totalIncumbentNetMinor: totalIncumbentNetMinor.toString(),
      totalComputeSpendMicros: totalComputeSpendMicros.toString(),
      totalHumanRescueCostMinor: totalHumanRescueCostMinor.toString(),
      netAdvantageMinor: netAdvantageMinor.toString(),
      passed,
      failureReasons,
      executionAuthorityGranted: false as const,
    };
    const receipt: ShadowChallengeReceipt = {
      ...receiptBody,
      receiptDigest: digest(receiptBody),
    };

    rec.shadowReceipt = receipt;
    rec.cumulativeSpendMicros += totalComputeSpendMicros;
    if (passed) {
      rec.status = "SHADOW_CHALLENGE";
    } else {
      rec.status = "RETIRED";
    }
    return receipt;
  }

  /**
   * Enter bounded canary stage after passing independent shadow challenge.
   */
  startCanary(
    authInput: SkillAuthContext,
    skillDigest: string,
    configInput: CanaryConfig,
    startedAt: string,
  ): CanaryState {
    const auth = SkillAuthContextSchema.parse(authInput);
    if (!auth.permissions.includes("skill:canary")) {
      fault("SKILL_CANARY_PERMISSION_DENIED", 403);
    }
    const rec = this.requireRecord(auth.tenantId, skillDigest);
    if (rec.status !== "SHADOW_CHALLENGE" || !rec.shadowReceipt?.passed) {
      fault("SKILL_SHADOW_CHALLENGE_REQUIRED", 409);
    }
    if (rec.authorityRevision !== auth.authorityRevision) {
      fault("SKILL_AUTHORITY_REVISION_STALE", 409);
    }
    const config = CanaryConfigSchema.parse(configInput);
    if (Date.parse(config.expiresAt) > Date.parse(rec.parsed.manifest.expiresAt)) {
      fault("SKILL_CANARY_EXPIRY_EXCEEDS_SKILL", 400);
    }
    if (Date.parse(config.expiresAt) <= Date.parse(startedAt)) {
      fault("SKILL_CANARY_EXPIRED", 400);
    }
    if (BigInt(config.maxSpendMicros) > BigInt(rec.parsed.manifest.budget.maxSpendMicros)) {
      fault("SKILL_CANARY_SPEND_EXCEEDS_BUDGET", 400);
    }

    const state: CanaryState = {
      config,
      startedAt,
      startedBy: auth.principalId,
      verifiedCount: 0,
      totalCount: 0,
      cumulativeSpendMicros: 0n,
      cumulativeNetMinor: 0n,
      adverseNotices: 0,
      uncertainOutcomes: 0,
      haltedReason: null,
      observationIds: [],
    };
    rec.canaryState = state;
    rec.status = "CANARY";
    return state;
  }

  /**
   * Record a canary observation. Automatically halts & rolls back on adverse notice,
   * uncertain outcome, epistemic degradation, or budget/volume breach.
   */
  recordCanaryObservation(
    authInput: SkillAuthContext,
    skillDigest: string,
    obs: CanaryObservation,
  ): { state: CanaryState; autoRolledBack: boolean; rollbackReceipt: RollbackReceipt | null } {
    const auth = SkillAuthContextSchema.parse(authInput);
    const rec = this.requireRecord(auth.tenantId, skillDigest);
    if (rec.status !== "CANARY" || !rec.canaryState) {
      fault("SKILL_NOT_IN_CANARY", 409);
    }
    const state = rec.canaryState;
    if (state.observationIds.includes(obs.observationId)) {
      fault("SKILL_DUPLICATE_CANARY_OBSERVATION", 409);
    }

    state.observationIds.push(obs.observationId);
    state.totalCount += 1;
    state.cumulativeSpendMicros += obs.spendMicros;
    state.cumulativeNetMinor += obs.netContributionMinor;
    rec.cumulativeSpendMicros += obs.spendMicros;

    let haltReason: string | null = null;
    if (obs.adverseNotice) {
      state.adverseNotices += 1;
      haltReason = "CANARY_ADVERSE_NOTICE_STOP";
    } else if (obs.outcome !== "VERIFIED" || obs.epistemicStatus !== "KNOWN") {
      state.uncertainOutcomes += 1;
      haltReason = "CANARY_UNCERTAIN_OR_REGRESSED_STOP";
    } else if (state.cumulativeSpendMicros > BigInt(state.config.maxSpendMicros)) {
      haltReason = "CANARY_SPEND_BUDGET_EXCEEDED";
    } else if (state.totalCount > state.config.maxVolume) {
      haltReason = "CANARY_VOLUME_EXCEEDED";
    } else {
      state.verifiedCount += 1;
    }

    if (haltReason) {
      state.haltedReason = haltReason;
      const receipt = this.performRollbackInternal(
        rec,
        auth.principalId,
        haltReason,
        obs.observedAt,
      );
      return { state, autoRolledBack: true, rollbackReceipt: receipt };
    }
    return { state, autoRolledBack: false, rollbackReceipt: null };
  }

  /**
   * Explicitly promote a canary-verified skill to PROMOTED (C51).
   * Requires separate reviewer authority (author cannot self-promote) and pins
   * the prior active skill digest for instant O(1) rollback.
   */
  promoteSkill(
    authInput: SkillAuthContext,
    skillDigest: string,
    options: { reviewNote: string; promotedAt: string },
  ): PromotionReceipt {
    const auth = SkillAuthContextSchema.parse(authInput);
    if (!auth.permissions.includes("skill:promote")) {
      fault("SKILL_PROMOTE_PERMISSION_DENIED", 403);
    }
    if (options.reviewNote.trim().length < 12) {
      fault("SKILL_REVIEW_NOTE_REQUIRED", 400);
    }
    const rec = this.requireRecord(auth.tenantId, skillDigest);
    if (rec.status !== "CANARY" || !rec.canaryState || !rec.shadowReceipt?.passed) {
      fault("SKILL_CANARY_VERIFICATION_REQUIRED", 409);
    }
    if (rec.authorPrincipalId === auth.principalId) {
      fault("SKILL_SELF_PROMOTION_FORBIDDEN", 403);
    }
    if (rec.authorityRevision !== auth.authorityRevision) {
      fault("SKILL_AUTHORITY_REVISION_STALE", 409);
    }
    const nowMs = Date.parse(options.promotedAt);
    if (nowMs >= Date.parse(rec.parsed.manifest.expiresAt)) {
      fault("SKILL_EXPIRED", 409);
    }
    const cs = rec.canaryState;
    if (
      cs.haltedReason !== null ||
      cs.adverseNotices > 0 ||
      cs.uncertainOutcomes > 0 ||
      cs.verifiedCount < cs.config.minVerifiedSamples
    ) {
      fault("SKILL_CANARY_CRITERIA_UNMET", 409);
    }

    const key = this.activeKey(auth.tenantId, rec.parsed.manifest.id);
    const previousActiveDigest = this.activeDigestByKey.get(key) ?? null;
    if (previousActiveDigest) {
      const prev = this.recordsByDigest.get(previousActiveDigest);
      if (prev && prev.status === "PROMOTED") {
        prev.status = "SUPERSEDED";
      }
    }

    rec.previousActiveDigest = previousActiveDigest;
    rec.status = "PROMOTED";
    this.activeDigestByKey.set(key, rec.parsed.contentDigest);

    const receiptBody = {
      tenantId: auth.tenantId,
      skillId: rec.parsed.manifest.id,
      promotedDigest: rec.parsed.contentDigest,
      previousActiveDigest,
      promotedBy: auth.principalId,
      authorityRevision: auth.authorityRevision,
      promotedAt: options.promotedAt,
      shadowReceiptDigest: rec.shadowReceipt.receiptDigest,
      canaryVerifiedCount: cs.verifiedCount,
      reviewNote: options.reviewNote.trim(),
    };
    const receipt: PromotionReceipt = {
      ...receiptBody,
      receiptDigest: digest(receiptBody),
    };
    rec.promotionReceipt = receipt;
    return receipt;
  }

  /**
   * Instant O(1) atomic rollback of the active skill to its pinned predecessor.
   * Previously pinned Work revisions remain unaffected (replayedWorkUnaffected: true).
   */
  rollbackActiveSkill(
    authInput: SkillAuthContext,
    skillId: string,
    reason: string,
    rolledBackAt: string,
  ): RollbackReceipt {
    const auth = SkillAuthContextSchema.parse(authInput);
    if (!auth.permissions.includes("skill:rollback")) {
      fault("SKILL_ROLLBACK_PERMISSION_DENIED", 403);
    }
    if (reason.trim().length < 4) {
      fault("SKILL_ROLLBACK_REASON_REQUIRED", 400);
    }
    const key = this.activeKey(auth.tenantId, skillId);
    const activeDigest = this.activeDigestByKey.get(key);
    if (!activeDigest) {
      fault("SKILL_NO_ACTIVE_TO_ROLLBACK", 404);
    }
    const active = this.requireRecord(auth.tenantId, activeDigest);
    return this.performRollbackInternal(active, auth.principalId, reason.trim(), rolledBackAt);
  }

  private performRollbackInternal(
    rec: SkillRecord,
    actorId: string,
    reason: string,
    rolledBackAt: string,
  ): RollbackReceipt {
    const key = this.activeKey(rec.tenantId, rec.parsed.manifest.id);
    const wasActive = this.activeDigestByKey.get(key) === rec.parsed.contentDigest;
    rec.status = "ROLLED_BACK";

    let restoredDigest: string | null = null;
    if (wasActive) {
      this.activeDigestByKey.delete(key);
      if (rec.previousActiveDigest) {
        const prev = this.recordsByDigest.get(rec.previousActiveDigest);
        const nowMs = Date.parse(rolledBackAt);
        if (
          prev &&
          prev.tenantId === rec.tenantId &&
          prev.status === "SUPERSEDED" &&
          nowMs < Date.parse(prev.parsed.manifest.expiresAt)
        ) {
          prev.status = "PROMOTED";
          this.activeDigestByKey.set(key, prev.parsed.contentDigest);
          restoredDigest = prev.parsed.contentDigest;
        }
      }
    }

    const receiptBody = {
      tenantId: rec.tenantId,
      skillId: rec.parsed.manifest.id,
      rolledBackDigest: rec.parsed.contentDigest,
      restoredDigest,
      rolledBackBy: actorId,
      reason,
      rolledBackAt,
      replayedWorkUnaffected: true as const,
    };
    const receipt: RollbackReceipt = {
      ...receiptBody,
      receiptDigest: digest(receiptBody),
    };
    rec.rollbackReceipt = receipt;
    this.rollbackLog.push(receipt);
    return receipt;
  }

  getActiveSkill(tenantId: string, skillId: string): SkillRecord | null {
    const d = this.activeDigestByKey.get(this.activeKey(tenantId, skillId));
    return d ? (this.recordsByDigest.get(d) ?? null) : null;
  }

  getSkillByDigest(tenantId: string, skillDigest: string): SkillRecord | null {
    const rec = this.recordsByDigest.get(skillDigest);
    return rec && rec.tenantId === tenantId ? rec : null;
  }

  getRollbackHistory(tenantId: string): RollbackReceipt[] {
    return this.rollbackLog.filter((r) => r.tenantId === tenantId);
  }

  /**
   * Execute a skill inside the runtime-enforced sandbox with strict permission checks,
   * exact BigInt spend/compute budgets, and P0/P1/P2 capacity preemption (C51, C59, C83).
   */
  executeInSandbox(
    authInput: SkillAuthContext,
    req: SandboxExecutionRequest,
  ): SandboxExecutionReceipt {
    const auth = SkillAuthContextSchema.parse(authInput);
    const priority = ExecutionPrioritySchema.parse(req.priority);
    const rec = this.requireRecord(auth.tenantId, req.skillDigest);
    const manifest = rec.parsed.manifest;

    // Status gate: rolled-back, retired, superseded, or draft skills fail closed.
    if (rec.status === "ROLLED_BACK") {
      fault("SKILL_ROLLED_BACK", 409);
    }
    if (req.mode === "PRODUCTION" && rec.status !== "PROMOTED") {
      fault("SKILL_NOT_PROMOTED", 403);
    }
    if (req.mode === "SHADOW" && rec.status !== "DRAFT" && rec.status !== "SHADOW_CHALLENGE") {
      fault("SKILL_INVALID_EXECUTION_MODE", 409);
    }
    if (req.mode === "CANARY" && rec.status !== "CANARY") {
      fault("SKILL_INVALID_EXECUTION_MODE", 409);
    }

    // Authority & temporal validity gate.
    if (rec.authorityRevision !== auth.authorityRevision) {
      fault("SKILL_AUTHORITY_REVISION_STALE", 403);
    }
    if (req.now < Date.parse(manifest.effectiveAt) || req.now >= Date.parse(manifest.expiresAt)) {
      fault("SKILL_EXPIRED_OR_NOT_EFFECTIVE", 403);
    }
    for (const perm of manifest.requiredPermissions) {
      if (!auth.permissions.includes(perm)) {
        fault("SKILL_PERMISSION_DENIED", 403);
      }
    }

    // C59 Capacity & Priority Preemption: protect P0/P1 over P2 research during bursts/degradation.
    const availableForP2 = Math.max(0, this.capacity.maxConcurrent - this.capacity.reservedUrgentSlots);
    if (priority === "P2_LAB_RESEARCH") {
      if (this.capacity.providerDegraded || this.activeConcurrency >= availableForP2) {
        fault("SKILL_CAPACITY_PREEMPTED_P2", 429);
      }
    } else if (this.activeConcurrency >= this.capacity.maxConcurrent) {
      fault("SKILL_CAPACITY_SATURATED", 429);
    }

    // Pre-flight tool allowlist and budget bounds check.
    if (req.toolCalls.length > manifest.budget.maxWorkerCalls) {
      fault("SKILL_WORKER_CALL_BUDGET_EXCEEDED", 429);
    }
    const maxSpend = BigInt(manifest.budget.maxSpendMicros);
    let reservedEstimate = 0n;
    for (const call of req.toolCalls) {
      if (
        (IMMUTABLE_PROHIBITED_EFFECTS as readonly string[]).includes(call.tool) ||
        manifest.prohibitedEffects.includes(call.tool) ||
        !manifest.allowedTools.includes(call.tool)
      ) {
        fault("SKILL_TOOL_PERMISSION_DENIED", 403);
      }
      if (call.estimatedSpendMicros < 0n || call.wallMs < 0) {
        fault("SKILL_INVALID_CALL_METERING", 400);
      }
      reservedEstimate += call.estimatedSpendMicros;
    }
    if (reservedEstimate > maxSpend) {
      fault("SKILL_SPEND_BUDGET_EXCEEDED", 429);
    }

    this.activeConcurrency += 1;
    let spentMicros = 0n;
    let totalWallMs = 0;
    const outputs: unknown[] = [];
    let worstEpistemic: EpistemicStatus = "KNOWN";

    try {
      for (const call of req.toolCalls) {
        totalWallMs += call.wallMs;
        if (totalWallMs > manifest.budget.maxWallMs) {
          // Meter spent micros up to the fault before failing closed.
          rec.cumulativeSpendMicros += spentMicros;
          fault("SKILL_WALL_BUDGET_EXCEEDED", 408);
        }
        const res = call.execute();
        if (res.actualSpendMicros < 0n) {
          fault("SKILL_INVALID_CALL_METERING", 400);
        }
        spentMicros += res.actualSpendMicros;
        if (spentMicros > maxSpend) {
          rec.cumulativeSpendMicros += spentMicros;
          fault("SKILL_SPEND_BUDGET_EXCEEDED", 429);
        }
        outputs.push(res.output);
        worstEpistemic = combineEpistemicStatus(worstEpistemic, res.epistemicStatus ?? "KNOWN");
      }

      rec.cumulativeSpendMicros += spentMicros;
      rec.totalInvocations += 1;

      const inputDigest = digest(req.input);
      const outputDigest = digest(outputs);
      const receiptBody = {
        tenantId: auth.tenantId,
        principalId: auth.principalId,
        skillId: manifest.id,
        skillDigest: rec.parsed.contentDigest,
        mode: req.mode,
        priority,
        inputDigest,
        outputDigest,
        spendMicros: spentMicros.toString(),
        budgetRemainingMicros: (maxSpend - spentMicros).toString(),
        wallMs: totalWallMs,
        workerCalls: req.toolCalls.length,
        epistemicStatus: worstEpistemic,
        executionAuthorityGranted: req.mode === "PRODUCTION" && rec.status === "PROMOTED",
      };
      return {
        ...receiptBody,
        receiptDigest: digest(receiptBody),
        outputs,
      };
    } finally {
      this.activeConcurrency = Math.max(0, this.activeConcurrency - 1);
    }
  }
}

function combineEpistemicStatus(a: EpistemicStatus, b: EpistemicStatus): EpistemicStatus {
  const rank: Record<EpistemicStatus, number> = {
    KNOWN: 0,
    STALE: 1,
    UNKNOWN: 2,
    CONFLICTING: 3,
  };
  return rank[b] > rank[a] ? b : a;
}

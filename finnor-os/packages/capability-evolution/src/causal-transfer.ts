/**
 * Negative Knowledge Phylogenetic Archive & Cross-Company Causal Transfer / Rejection Gate.
 *
 * Implements:
 *  - C13 (Transfer and rejection): transfer a permitted method to an unfamiliar second business
 *    when causal preconditions hold; deterministically REJECT on a near-copy where a causal
 *    precondition or selection diagram condition fails.
 *  - C48 (Negative knowledge): retain failed hypotheses and disproved beliefs with full causal
 *    preconditions, demonstrate later decision changes, and withhold credit for speculative avoided loss.
 *  - C72 (Cause of error): single-factor ablation + interaction testing; remain UNCERTAIN when
 *    causes are inseparable.
 *  - C73 (Generate and defeat improvements): require candidate proposals to cite and not regress
 *    historical negative-knowledge entries.
 */
import { z } from "zod";
import { digest, fault } from "./contracts";
import { EpistemicStatusSchema, type EpistemicStatus } from "./skill-runtime";

const hex64 = z.string().regex(/^[a-f0-9]{64}$/);
const identifier = z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/);
const signedBigIntString = z.string().regex(/^-?\d+$/);

export const CausalVariableRoleSchema = z.enum([
  "treatment",
  "outcome",
  "mediator",
  "confounder",
  "instrument",
]);
export type CausalVariableRole = z.infer<typeof CausalVariableRoleSchema>;

export const CausalVariableSchema = z
  .object({
    name: identifier,
    quantity: identifier,
    unit: identifier,
    role: CausalVariableRoleSchema,
    domainMin: z.number().int().optional(),
    domainMax: z.number().int().optional(),
  })
  .strict();
export type CausalVariable = z.infer<typeof CausalVariableSchema>;

export const CausalEdgeSchema = z
  .object({
    fromQuantity: identifier,
    toQuantity: identifier,
    sign: z.enum(["positive", "negative", "nonlinear"]),
  })
  .strict();
export type CausalEdge = z.infer<typeof CausalEdgeSchema>;

export const SelectionNodeSchema = z
  .object({
    id: identifier,
    targetQuantity: identifier,
    shiftKind: z.enum([
      "POPULATION_SHIFT",
      "MECHANISM_SHIFT",
      "INCENTIVE_SHIFT",
      "CAPACITY_SHIFT",
    ]),
    adjustableViaQuantities: z.array(identifier).max(16),
  })
  .strict();
export type SelectionNode = z.infer<typeof SelectionNodeSchema>;

export const CausalPredicateSchema = z.discriminatedUnion("kind", [
  z
    .object({
      kind: z.literal("boolean_equals"),
      key: identifier,
      expected: z.boolean(),
    })
    .strict(),
  z
    .object({
      kind: z.literal("enum_in"),
      key: identifier,
      allowed: z.array(z.string().min(1).max(64)).min(1).max(16),
    })
    .strict(),
  z
    .object({
      kind: z.literal("int_range"),
      key: identifier,
      min: z.number().int(),
      max: z.number().int(),
    })
    .strict(),
  z
    .object({
      kind: z.literal("incentive_aligned"),
      actor: identifier,
      direction: z.enum(["positive", "negative"]),
    })
    .strict(),
]);
export type CausalPredicate = z.infer<typeof CausalPredicateSchema>;

export const CausalPreconditionSchema = z
  .object({
    id: identifier,
    description: z.string().trim().min(4).max(240),
    predicate: CausalPredicateSchema,
  })
  .strict();
export type CausalPrecondition = z.infer<typeof CausalPreconditionSchema>;

export const ConformalCalibrationSchema = z
  .object({
    calibrationDigest: hex64,
    alphaBps: z.number().int().min(1).max(5000),
    quantileThresholdBps: z.number().int().min(0).max(10_000_000),
    featureQuantities: z.array(identifier).min(1).max(16),
    centroidScaled: z.array(z.number().int()).min(1).max(16),
    scaleInvBps: z.array(z.number().int().min(1).max(1_000_000)).min(1).max(16),
  })
  .strict()
  .refine(
    (c) =>
      c.featureQuantities.length === c.centroidScaled.length &&
      c.featureQuantities.length === c.scaleInvBps.length,
    "Conformal calibration vectors must have equal length",
  );
export type ConformalCalibration = z.infer<typeof ConformalCalibrationSchema>;

export const FailureModeSchema = z.enum([
  "CAUSAL_PRECONDITION_VIOLATED",
  "CONFOUNDED_BY_SELECTION",
  "INCENTIVE_MISMATCH",
  "CAPACITY_BOTTLENECK",
  "INSTRUMENT_BIAS",
  "REGRESSION_ON_HOLDOUT",
  "BUDGET_OVERRUN",
  "ADVERSE_EFFECT",
]);
export type FailureMode = z.infer<typeof FailureModeSchema>;

export interface SingleFactorAblationInput {
  baselineErrorMinor: bigint;
  factors: Array<{
    factor: string;
    residualAfterRemovingMinor: bigint;
  }>;
  jointResidualMinor: bigint;
  dominanceThresholdBps?: number;
}

export interface AblationDiagnosis {
  classification: "DOMINANT_FACTOR" | "UNCERTAIN_INSEPARABLE" | "NO_ERROR";
  dominantFactor: string | null;
  factorContributions: Array<{
    factor: string;
    isolatedReductionMinor: string;
    shareBps: number;
  }>;
  interactionMinor: string;
  uncertaintyReason: string | null;
}

/**
 * C72 (Cause of error): Replay a miss changing one factor at a time, then test
 * joint interactions. Remain UNCERTAIN_INSEPARABLE where causes cannot be separated.
 */
export function diagnoseCausalError(input: SingleFactorAblationInput): AblationDiagnosis {
  const baseline = input.baselineErrorMinor < 0n ? -input.baselineErrorMinor : input.baselineErrorMinor;
  if (baseline === 0n) {
    return {
      classification: "NO_ERROR",
      dominantFactor: null,
      factorContributions: input.factors.map((f) => ({
        factor: f.factor,
        isolatedReductionMinor: "0",
        shareBps: 0,
      })),
      interactionMinor: "0",
      uncertaintyReason: null,
    };
  }

  const dominanceThresholdBps = input.dominanceThresholdBps ?? 7000;
  const contributions = input.factors.map((f) => {
    const residual = f.residualAfterRemovingMinor < 0n ? -f.residualAfterRemovingMinor : f.residualAfterRemovingMinor;
    const reduction = baseline - residual;
    const shareBps = Number((reduction * 10000n) / baseline);
    return {
      factor: f.factor,
      reduction,
      isolatedReductionMinor: reduction.toString(),
      shareBps,
    };
  });

  const sumSingleReductions = contributions.reduce((acc, c) => acc + c.reduction, 0n);
  const jointResidual = input.jointResidualMinor < 0n ? -input.jointResidualMinor : input.jointResidualMinor;
  const jointReduction = baseline - jointResidual;
  // Interaction = joint reduction minus sum of isolated single-factor reductions.
  const interaction = jointReduction - sumSingleReductions;
  const absInteraction = interaction < 0n ? -interaction : interaction;
  const interactionShareBps = Number((absInteraction * 10000n) / baseline);

  const sorted = [...contributions].sort((a, b) =>
    b.reduction > a.reduction ? 1 : b.reduction < a.reduction ? -1 : a.factor.localeCompare(b.factor),
  );
  const top = sorted[0];
  const runnerUp = sorted[1];

  // If interaction dominates (>25% of baseline error) or two factors are close / non-dominant,
  // remain explicitly UNCERTAIN_INSEPARABLE rather than guessing.
  const interactionDominates = interactionShareBps > 2500;
  const topIsDominant =
    top !== undefined &&
    top.shareBps >= dominanceThresholdBps &&
    (!runnerUp || top.shareBps - runnerUp.shareBps >= 2500);

  if (!topIsDominant || interactionDominates) {
    const reason = interactionDominates
      ? `strong_factor_interaction_${interactionShareBps}bps`
      : "no_single_factor_isolates_error";
    return {
      classification: "UNCERTAIN_INSEPARABLE",
      dominantFactor: null,
      factorContributions: contributions.map(({ factor, isolatedReductionMinor, shareBps }) => ({
        factor,
        isolatedReductionMinor,
        shareBps,
      })),
      interactionMinor: interaction.toString(),
      uncertaintyReason: reason,
    };
  }

  return {
    classification: "DOMINANT_FACTOR",
    dominantFactor: top.factor,
    factorContributions: contributions.map(({ factor, isolatedReductionMinor, shareBps }) => ({
      factor,
      isolatedReductionMinor,
      shareBps,
    })),
    interactionMinor: interaction.toString(),
    uncertaintyReason: null,
  };
}

export interface DecisionChangeRecord {
  changeDigest: string;
  decisionRef: string;
  priorAction: string;
  revisedAction: string;
  changedAt: string;
}

export interface NegativeKnowledgeInput {
  tenantId: string;
  sourceCompanyId: string;
  hypothesisKey: string;
  parentEntryDigest: string | null;
  originalBelief: {
    statement: string;
    predictedDeltaMinor: string;
  };
  observedDeltaMinor: string;
  disproofEvidenceDigest: string;
  failureMode: FailureMode;
  violatedPreconditions: string[];
  causalPreconditions: CausalPrecondition[];
  ablationDiagnosis: AblationDiagnosis;
  effectiveAt: string;
  learnedAt: string;
  epistemicStatus: EpistemicStatus;
}

export interface NegativeKnowledgeEntry {
  contentDigest: string;
  tenantId: string;
  sourceCompanyId: string;
  hypothesisKey: string;
  parentEntryDigest: string | null;
  originalBelief: {
    statement: string;
    predictedDeltaMinor: string;
  };
  observedDeltaMinor: string;
  disproofEvidenceDigest: string;
  failureMode: FailureMode;
  violatedPreconditions: string[];
  causalPreconditions: CausalPrecondition[];
  ablationDiagnosis: AblationDiagnosis;
  effectiveAt: string;
  learnedAt: string;
  epistemicStatus: EpistemicStatus;
  /** C48: Withhold credit for speculative avoided loss. Always literally "0". */
  speculativeAvoidedLossCreditMinor: "0";
  decisionChanges: DecisionChangeRecord[];
}

export interface CandidateProposalCheck {
  hypothesisKey: string;
  citedNegativeKnowledgeDigests: string[];
  addressedPreconditions: string[];
  regressionResults: Array<{
    negativeKnowledgeDigest: string;
    passed: boolean;
  }>;
}

export interface ProposalValidationResult {
  allowed: boolean;
  reasonCodes: string[];
  uncitedPriorFailures: string[];
  regressedEntries: string[];
}

/**
 * Append-only phylogenetic archive of failed hypotheses, disproved beliefs, and
 * retired methods (C48, C72, C73).
 */
export class NegativeKnowledgeArchive {
  private readonly entriesByDigest = new Map<string, NegativeKnowledgeEntry>();

  recordDisprovedBelief(input: NegativeKnowledgeInput): NegativeKnowledgeEntry {
    z.string().uuid().parse(input.tenantId);
    identifier.parse(input.sourceCompanyId);
    identifier.parse(input.hypothesisKey);
    hex64.parse(input.disproofEvidenceDigest);
    FailureModeSchema.parse(input.failureMode);
    EpistemicStatusSchema.parse(input.epistemicStatus);
    signedBigIntString.parse(input.originalBelief.predictedDeltaMinor);
    signedBigIntString.parse(input.observedDeltaMinor);
    z.array(CausalPreconditionSchema).parse(input.causalPreconditions);

    if (input.parentEntryDigest !== null) {
      hex64.parse(input.parentEntryDigest);
      const parent = this.entriesByDigest.get(input.parentEntryDigest);
      if (!parent || parent.tenantId !== input.tenantId) {
        fault("NEGATIVE_KNOWLEDGE_PARENT_NOT_FOUND", 404);
      }
    }

    const body = {
      tenantId: input.tenantId,
      sourceCompanyId: input.sourceCompanyId,
      hypothesisKey: input.hypothesisKey,
      parentEntryDigest: input.parentEntryDigest,
      originalBelief: { ...input.originalBelief },
      observedDeltaMinor: input.observedDeltaMinor,
      disproofEvidenceDigest: input.disproofEvidenceDigest,
      failureMode: input.failureMode,
      violatedPreconditions: [...input.violatedPreconditions].sort(),
      causalPreconditions: input.causalPreconditions,
      ablationDiagnosis: input.ablationDiagnosis,
      effectiveAt: input.effectiveAt,
      learnedAt: input.learnedAt,
      epistemicStatus: input.epistemicStatus,
      speculativeAvoidedLossCreditMinor: "0" as const,
    };
    const contentDigest = digest(body);
    if (this.entriesByDigest.has(contentDigest)) {
      return this.entriesByDigest.get(contentDigest)!;
    }

    const entry: NegativeKnowledgeEntry = {
      ...body,
      contentDigest,
      decisionChanges: [],
    };
    this.entriesByDigest.set(contentDigest, entry);
    return entry;
  }

  /**
   * C48: Record verifiable proof that a later decision actually changed because of
   * this retained negative-knowledge entry.
   */
  recordDecisionChange(
    tenantId: string,
    entryDigest: string,
    decisionRef: string,
    priorAction: string,
    revisedAction: string,
    changedAt: string,
  ): DecisionChangeRecord {
    const entry = this.entriesByDigest.get(entryDigest);
    if (!entry || entry.tenantId !== tenantId) {
      fault("NEGATIVE_KNOWLEDGE_NOT_FOUND", 404);
    }
    if (priorAction === revisedAction) {
      fault("NEGATIVE_KNOWLEDGE_NO_DECISION_CHANGE", 400);
    }
    const body = { entryDigest, decisionRef, priorAction, revisedAction, changedAt };
    const record: DecisionChangeRecord = {
      ...body,
      changeDigest: digest(body),
    };
    entry.decisionChanges.push(record);
    return record;
  }

  getEntry(tenantId: string, contentDigest: string): NegativeKnowledgeEntry | null {
    const e = this.entriesByDigest.get(contentDigest);
    return e && e.tenantId === tenantId ? e : null;
  }

  findByHypothesis(tenantId: string, hypothesisKey: string): NegativeKnowledgeEntry[] {
    const results: NegativeKnowledgeEntry[] = [];
    for (const e of this.entriesByDigest.values()) {
      if (e.tenantId === tenantId && e.hypothesisKey === hypothesisKey) {
        results.push(e);
      }
    }
    return results.sort((a, b) => a.contentDigest.localeCompare(b.contentDigest));
  }

  listForTenant(tenantId: string): NegativeKnowledgeEntry[] {
    const results: NegativeKnowledgeEntry[] = [];
    for (const e of this.entriesByDigest.values()) {
      if (e.tenantId === tenantId) results.push(e);
    }
    return results.sort((a, b) => a.contentDigest.localeCompare(b.contentDigest));
  }

  /**
   * Validate a new LAB proposal against retained negative knowledge (C48, C73).
   * Prevents repeating disproved hypotheses without structural fixes and blocks regressions.
   */
  validateCandidateProposal(
    tenantId: string,
    proposal: CandidateProposalCheck,
  ): ProposalValidationResult {
    const priorEntries = this.findByHypothesis(tenantId, proposal.hypothesisKey);
    const reasonCodes: string[] = [];
    const uncitedPriorFailures: string[] = [];
    const regressedEntries: string[] = [];

    for (const entry of priorEntries) {
      if (!proposal.citedNegativeKnowledgeDigests.includes(entry.contentDigest)) {
        uncitedPriorFailures.push(entry.contentDigest);
      } else {
        // Must explicitly address at least every violated precondition from the cited failure.
        const missingFixes = entry.violatedPreconditions.filter(
          (p) => !proposal.addressedPreconditions.includes(p),
        );
        if (missingFixes.length > 0) {
          reasonCodes.push(`UNADDRESSED_PRECONDITIONS:${entry.contentDigest}:${missingFixes.join(",")}`);
        }
      }
      const reg = proposal.regressionResults.find(
        (r) => r.negativeKnowledgeDigest === entry.contentDigest,
      );
      if (!reg || !reg.passed) {
        regressedEntries.push(entry.contentDigest);
      }
    }

    if (uncitedPriorFailures.length > 0) {
      reasonCodes.push("NEGATIVE_KNOWLEDGE_REPEAT_FAILURE");
    }
    if (regressedEntries.length > 0) {
      reasonCodes.push("NEGATIVE_KNOWLEDGE_REGRESSION");
    }

    return {
      allowed: reasonCodes.length === 0,
      reasonCodes,
      uncitedPriorFailures,
      regressedEntries,
    };
  }
}

export const TransferableMethodSchema = z
  .object({
    methodId: identifier,
    hypothesisKey: identifier,
    version: z.string().min(1).max(32),
    sourceTenantId: z.string().uuid(),
    sourceCompanyId: identifier,
    provenanceDigest: hex64,
    mechanismDigest: hex64,
    purpose: identifier,
    variables: z.array(CausalVariableSchema).min(2).max(16),
    requiredEdges: z.array(CausalEdgeSchema).min(1).max(32),
    preconditions: z.array(CausalPreconditionSchema).min(1).max(32),
    conformalCalibration: ConformalCalibrationSchema,
    expiresAt: z.string().datetime({ offset: true }),
  })
  .strict();
export type TransferableMethod = z.infer<typeof TransferableMethodSchema>;

export interface BiTemporalFact<T> {
  value: T;
  effectiveAt: string;
  learnedAt: string;
  epistemicStatus: EpistemicStatus;
}

export interface TargetObservedVariable {
  name: string;
  quantity: string;
  unit: string;
  role: CausalVariableRole;
  epistemicStatus: EpistemicStatus;
}

export interface TargetBusinessProfile {
  tenantId: string;
  companyId: string;
  purpose: string;
  rightsVerified: boolean;
  effectiveAt: string;
  observedVariables: TargetObservedVariable[];
  causalEdges: CausalEdge[];
  selectionNodes: SelectionNode[];
  invariants: Record<string, BiTemporalFact<boolean | string | number>>;
  incentives: Record<string, BiTemporalFact<"positive" | "negative">>;
  featureVectorScaled: Record<string, BiTemporalFact<number>>;
}

export interface TransferDecisionReceipt {
  transferDigest: string;
  methodId: string;
  sourceCompanyId: string;
  targetCompanyId: string;
  targetTenantId: string;
  decision: "PERMITTED_FOR_SHADOW_TRIAL" | "REJECTED";
  reasonCodes: string[];
  alignedVariables: Array<{
    sourceName: string;
    targetName: string;
    quantity: string;
    unit: string;
    role: CausalVariableRole;
  }>;
  verifiedPreconditions: string[];
  failedPreconditions: Array<{ id: string; reason: string }>;
  selectionShiftConflicts: Array<{ selectionNodeId: string; targetQuantity: string; reason: string }>;
  negativeKnowledgeBlocks: string[];
  conformalDistanceBps: number | null;
  conformalThresholdBps: number;
  evaluatedAt: string;
  /** Transferring a method only authorizes shadow trial, never direct execution. */
  executionAuthorityGranted: false;
}

/**
 * C13 (Transfer and rejection): Evaluate whether a learned method can be transferred
 * to an unfamiliar second business.
 *
 * - Aligns variables by causal quantity + unit + role (independent of column names).
 * - Verifies Bareinboim-Pearl selection diagram transportability (S-nodes).
 * - Verifies every causal precondition invariant with KNOWN epistemic status.
 * - Cross-checks the negative-knowledge archive and records decision changes on block.
 * - Enforces conformal calibration support (abstains/rejects out-of-distribution targets).
 * - Deterministically REJECTS near-copy businesses where any causal precondition fails.
 */
export function evaluateCausalTransfer(
  methodInput: TransferableMethod,
  target: TargetBusinessProfile,
  archive: NegativeKnowledgeArchive,
  options: { now: number; evaluatedAt: string },
): TransferDecisionReceipt {
  const method = TransferableMethodSchema.parse(methodInput);
  z.string().uuid().parse(target.tenantId);
  identifier.parse(target.companyId);

  const reasonCodes = new Set<string>();
  const alignedVariables: TransferDecisionReceipt["alignedVariables"] = [];
  const verifiedPreconditions: string[] = [];
  const failedPreconditions: Array<{ id: string; reason: string }> = [];
  const selectionShiftConflicts: Array<{
    selectionNodeId: string;
    targetQuantity: string;
    reason: string;
  }> = [];
  const negativeKnowledgeBlocks: string[] = [];

  // 1. Authorization, distinct target company, expiry, and purpose check.
  if (!target.rightsVerified) {
    reasonCodes.add("TRANSFER_RIGHTS_UNVERIFIED");
  }
  if (options.now >= Date.parse(method.expiresAt)) {
    reasonCodes.add("TRANSFER_METHOD_EXPIRED");
  }
  if (target.companyId === method.sourceCompanyId) {
    reasonCodes.add("TRANSFER_REQUIRES_DISTINCT_TARGET_COMPANY");
  }
  if (target.purpose !== method.purpose) {
    reasonCodes.add("TRANSFER_PURPOSE_MISMATCH");
  }

  // 2. Structural variable alignment by causal quantity + unit + role (NOT column name).
  const targetVarByQuantity = new Map<string, TargetObservedVariable>();
  for (const v of target.observedVariables) {
    targetVarByQuantity.set(v.quantity, v);
  }
  for (const srcVar of method.variables) {
    const match = target.observedVariables.find(
      (tv) => tv.quantity === srcVar.quantity && tv.unit === srcVar.unit && tv.role === srcVar.role,
    );
    if (!match) {
      reasonCodes.add("TRANSFER_VARIABLE_ALIGNMENT_FAILED");
      failedPreconditions.push({
        id: `var:${srcVar.quantity}`,
        reason: `missing_or_mismatched_variable(${srcVar.quantity},${srcVar.unit},${srcVar.role})`,
      });
      continue;
    }
    if (match.epistemicStatus !== "KNOWN") {
      reasonCodes.add("TRANSFER_EPISTEMIC_GAP");
      failedPreconditions.push({
        id: `var:${srcVar.quantity}`,
        reason: `variable_epistemic_${match.epistemicStatus}`,
      });
      continue;
    }
    alignedVariables.push({
      sourceName: srcVar.name,
      targetName: match.name,
      quantity: srcVar.quantity,
      unit: srcVar.unit,
      role: srcVar.role,
    });
  }

  // 3. Causal DAG edge verification.
  for (const reqEdge of method.requiredEdges) {
    const found = target.causalEdges.find(
      (e) =>
        e.fromQuantity === reqEdge.fromQuantity &&
        e.toQuantity === reqEdge.toQuantity &&
        e.sign === reqEdge.sign,
    );
    if (!found) {
      reasonCodes.add("CAUSAL_GRAPH_EDGE_MISMATCH");
      failedPreconditions.push({
        id: `edge:${reqEdge.fromQuantity}->${reqEdge.toQuantity}`,
        reason: `missing_or_flipped_edge(${reqEdge.sign})`,
      });
    }
  }

  // 4. Bareinboim-Pearl Selection Diagram (S-node) transportability gate.
  const requiredQuantities = new Set(method.variables.map((v) => v.quantity));
  const outcomeAndMediatorQuantities = new Set(
    method.variables
      .filter((v) => v.role === "outcome" || v.role === "mediator")
      .map((v) => v.quantity),
  );
  for (const sNode of target.selectionNodes) {
    SelectionNodeSchema.parse(sNode);
    if (!requiredQuantities.has(sNode.targetQuantity)) continue;

    if (
      sNode.shiftKind !== "POPULATION_SHIFT" &&
      (outcomeAndMediatorQuantities.has(sNode.targetQuantity) ||
        sNode.adjustableViaQuantities.length === 0)
    ) {
      reasonCodes.add("NON_TRANSPORTABLE_SELECTION_SHIFT");
      selectionShiftConflicts.push({
        selectionNodeId: sNode.id,
        targetQuantity: sNode.targetQuantity,
        reason: `unadjustable_${sNode.shiftKind.toLowerCase()}`,
      });
      continue;
    }

    // Even a population shift requires all adjustment quantities to be observed and KNOWN.
    const unobservableAdjusters = sNode.adjustableViaQuantities.filter((q) => {
      const tv = targetVarByQuantity.get(q);
      return !tv || tv.epistemicStatus !== "KNOWN";
    });
    if (sNode.adjustableViaQuantities.length === 0 || unobservableAdjusters.length > 0) {
      reasonCodes.add("NON_TRANSPORTABLE_SELECTION_SHIFT");
      selectionShiftConflicts.push({
        selectionNodeId: sNode.id,
        targetQuantity: sNode.targetQuantity,
        reason: `adjustment_set_unavailable(${unobservableAdjusters.join(",") || "empty"})`,
      });
    }
  }

  // 5. Falsifiable Causal Preconditions check (with bi-temporal KNOWN requirement).
  for (const pre of method.preconditions) {
    const check = evaluatePredicate(pre.predicate, target);
    if (check.ok) {
      verifiedPreconditions.push(pre.id);
    } else {
      reasonCodes.add(check.epistemicGap ? "TRANSFER_EPISTEMIC_GAP" : "CAUSAL_PRECONDITION_FAILED");
      failedPreconditions.push({ id: pre.id, reason: check.reason });
    }
  }

  // 6. Negative-Knowledge Archive cross-check (C48):
  // If a retained disproved belief for this hypothesisKey failed due to preconditions that
  // are NOT verified on the target (or matches target's failed preconditions), block transfer
  // and record the decision change in the archive!
  const priorFailures = archive.findByHypothesis(target.tenantId, method.hypothesisKey);
  const failedPreconditionIds = new Set(failedPreconditions.map((f) => f.id));
  for (const entry of priorFailures) {
    const overlappingViolations = entry.violatedPreconditions.filter(
      (vp) => failedPreconditionIds.has(vp) || !verifiedPreconditions.includes(vp),
    );
    if (overlappingViolations.length > 0) {
      reasonCodes.add("NEGATIVE_KNOWLEDGE_CONTRAINDICATED");
      negativeKnowledgeBlocks.push(entry.contentDigest);
      archive.recordDecisionChange(
        target.tenantId,
        entry.contentDigest,
        `transfer:${method.methodId}:${target.companyId}`,
        "PERMIT_TRANSFER",
        "REJECT_TRANSFER",
        options.evaluatedAt,
      );
    }
  }

  // 7. Conformal Calibration support check (exact integer L1 scaled distance in bps).
  let conformalDistanceBps: number | null = 0;
  const cal = method.conformalCalibration;
  for (let i = 0; i < cal.featureQuantities.length; i++) {
    const q = cal.featureQuantities[i]!;
    const fact = target.featureVectorScaled[q];
    if (!fact || fact.epistemicStatus !== "KNOWN") {
      conformalDistanceBps = null;
      reasonCodes.add("TRANSFER_EPISTEMIC_GAP");
      failedPreconditions.push({
        id: `conformal:${q}`,
        reason: fact ? `feature_epistemic_${fact.epistemicStatus}` : "feature_missing",
      });
      break;
    }
    const diff = Math.abs(fact.value - cal.centroidScaled[i]!);
    conformalDistanceBps += diff * cal.scaleInvBps[i]!;
  }
  if (conformalDistanceBps !== null && conformalDistanceBps > cal.quantileThresholdBps) {
    reasonCodes.add("CONFORMAL_ABSTENTION_OUT_OF_SUPPORT");
  }

  const decision = reasonCodes.size === 0 ? "PERMITTED_FOR_SHADOW_TRIAL" : "REJECTED";
  const body = {
    methodId: method.methodId,
    sourceCompanyId: method.sourceCompanyId,
    targetCompanyId: target.companyId,
    targetTenantId: target.tenantId,
    decision,
    reasonCodes: [...reasonCodes].sort(),
    alignedVariables,
    verifiedPreconditions,
    failedPreconditions,
    selectionShiftConflicts,
    negativeKnowledgeBlocks,
    conformalDistanceBps,
    conformalThresholdBps: cal.quantileThresholdBps,
    evaluatedAt: options.evaluatedAt,
    executionAuthorityGranted: false as const,
  } as const;

  return {
    ...body,
    transferDigest: digest(body),
  };
}

function evaluatePredicate(
  predicate: CausalPredicate,
  target: TargetBusinessProfile,
): { ok: boolean; epistemicGap: boolean; reason: string } {
  if (predicate.kind === "incentive_aligned") {
    const fact = target.incentives[predicate.actor];
    if (!fact) {
      return { ok: false, epistemicGap: true, reason: `missing_incentive(${predicate.actor})` };
    }
    if (fact.epistemicStatus !== "KNOWN") {
      return {
        ok: false,
        epistemicGap: true,
        reason: `incentive_epistemic_${fact.epistemicStatus}(${predicate.actor})`,
      };
    }
    if (fact.value !== predicate.direction) {
      return {
        ok: false,
        epistemicGap: false,
        reason: `incentive_mismatch(${predicate.actor}:expected=${predicate.direction},actual=${fact.value})`,
      };
    }
    return { ok: true, epistemicGap: false, reason: "ok" };
  }

  const fact = target.invariants[predicate.key];
  if (!fact) {
    return { ok: false, epistemicGap: true, reason: `missing_invariant(${predicate.key})` };
  }
  if (fact.epistemicStatus !== "KNOWN") {
    return {
      ok: false,
      epistemicGap: true,
      reason: `invariant_epistemic_${fact.epistemicStatus}(${predicate.key})`,
    };
  }

  if (predicate.kind === "boolean_equals") {
    if (fact.value !== predicate.expected) {
      return {
        ok: false,
        epistemicGap: false,
        reason: `boolean_mismatch(${predicate.key}:expected=${String(predicate.expected)},actual=${String(fact.value)})`,
      };
    }
    return { ok: true, epistemicGap: false, reason: "ok" };
  }

  if (predicate.kind === "enum_in") {
    if (typeof fact.value !== "string" || !predicate.allowed.includes(fact.value)) {
      return {
        ok: false,
        epistemicGap: false,
        reason: `enum_mismatch(${predicate.key}:actual=${String(fact.value)})`,
      };
    }
    return { ok: true, epistemicGap: false, reason: "ok" };
  }

  if (predicate.kind === "int_range") {
    if (typeof fact.value !== "number" || !Number.isInteger(fact.value)) {
      return { ok: false, epistemicGap: false, reason: `non_integer(${predicate.key})` };
    }
    if (fact.value < predicate.min || fact.value > predicate.max) {
      return {
        ok: false,
        epistemicGap: false,
        reason: `out_of_range(${predicate.key}:${fact.value} not in [${predicate.min},${predicate.max}])`,
      };
    }
    return { ok: true, epistemicGap: false, reason: "ok" };
  }

  return { ok: false, epistemicGap: false, reason: "unknown_predicate" };
}

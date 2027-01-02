import { MeterComparison } from "./meter-comparison";
import { ProductionComparison } from "./production-comparison";
import { RepairReview, RepairRule } from "./repair-rule";
import { z } from "zod";
import { MissionEvidence } from "./mission-evidence";
import type { TenantContext } from "./index";
import type { EconomicRef } from "./economic-attribution";
import type { FieldTestReconciliationResult } from "./field-test-attribution";
import type { PeWorldRootRef } from "./private-equity";
import { MandateIntent, ProgrammeReferences, StatementReferences, DutyReferences, Amount, MissionActivity, Instant, LedgerRef, MandateV1, MoneyRange, Root, type AcceptedMandate } from "./mandate-v1";

export const MISSION_EVENT_VERSION = 1 as const;
const key = z.string().min(1).max(512);
const uuid = z.string().uuid();
const digest = z.string().regex(/^[0-9a-f]{64}$/);
export type Activity = z.infer<typeof MissionActivity>;
export const MissionPolicy = z.object({
  version: z.literal(1), epoch: z.number().int().positive(), inputId: uuid, instruction: z.string().min(1).max(10000),
  requirements: MandateIntent.shape.requirements,
  frozen: z.array(MissionActivity).max(6),
}).strict();
export type MissionPolicyState = z.infer<typeof MissionPolicy>;
const CapacityFlexibility = z.object({
  incrementalCeiling: Amount, movesCompared: z.number().int().min(0).max(72),
  candidates: z.array(z.object({ buyer: uuid, fromDay: z.number().int().positive(),
    toDay: z.number().int().positive() }).strict()).max(72),
}).strict();
export const CapacityDecision = z.object({
  version: z.literal(1), source: key, choice: z.enum(["act","test","permission","hold"]),
  fallback: Amount, fallbackBuyers: z.array(uuid), usesBackup: z.boolean(),
  ifAccepted: Amount, acceptedBuyers: z.array(uuid), ifRejected: Amount, expected: Amount.nullable(),
  flexibility: CapacityFlexibility.optional(),
  internal: z.object({ contribution: Amount, buyers: z.array(uuid), flexibility: CapacityFlexibility }).strict().optional(),
  testBuyer: uuid.optional(), rationale: key, exposure: Amount, contactAllowed: z.boolean(),
}).strict();
export type CapacityComparison = z.infer<typeof CapacityDecision>;
export const MissionSource = z.object({
  tenantId: uuid, principalId: uuid, workId: uuid, loopId: uuid, workInputId: uuid,
  registration: LedgerRef, assessment: LedgerRef,
}).strict();
export type FinanceSource = z.infer<typeof MissionSource>;
/** An optional reader can identify a record. It cannot supply an amount or
 * authorize a close. The controller resolves the current ledger independently. */
export type FinanceRead = (ctx: TenantContext, mandate: Readonly<AcceptedMandate>) => Promise<FinanceSource | null>;
export interface FinanceAssessment {
  source: FinanceSource;
  reconciliation: FieldTestReconciliationResult;
  registration: EconomicRef;
  supplementary?: Partial<z.infer<typeof MissionMeasures>>;
}
export const MissionMeasures = z.object({
  verifiedOperatingProfit: MoneyRange.nullable(), netProfit: MoneyRange.nullable(),
  programmeProfitLower: Amount.optional(), lifecycleCashLower: Amount.optional(), laterRefunds: Amount.optional(),
  incrementalCash: MoneyRange.optional(), minimumUnrestrictedCash: Amount.optional(),
  collectedCash: MoneyRange.nullable(), ownerDistributions: MoneyRange.nullable(),
  recognizedGrossBenefit: MoneyRange.nullable(), postings: MoneyRange.nullable(), projected: MoneyRange.nullable(),
  incrementalCosts: MoneyRange.nullable(), gap: Amount.nullable(),
  programme: ProgrammeReferences.optional(), operatingStatement: StatementReferences.optional(),
  distributionStatement: StatementReferences.optional(), obligationStatement: DutyReferences.optional(),
  financialExceptions: z.array(key).max(12).optional(),
}).strict();
export const Proposal = z.object({
  activity: MissionActivity.optional(), key, lever: key, experiment: key, exposure: key,
  production: ProductionComparison.optional(),
  meter: MeterComparison.optional(),
  deliveryTest: z.strictObject({
    version: z.literal(1), sourceId: uuid, sourceVersion: uuid, contentHash: digest,
    program: z.array(z.tuple([z.int().min(1).max(96), z.int().min(1).max(255)])).min(1).max(3),
    reviewedParent: z.string().regex(/^sha256:[a-f0-9]{64}$/).optional(),
    trials: z.int().positive().max(8), probes: z.int().nonnegative().max(2048),
  }).optional(),
  estimate: z.object({ contribution: Amount, incrementalCost: Amount }).strict().optional(),
  projectedNet: Amount.nullable(), cashRequired: Amount.nullable(),
  source: key, objections: z.array(key).max(16),
  expiresAt: Instant.optional(), leadTimeMs: z.number().int().nonnegative().optional(),
  // Bits address the same input's ordered roster, never worker IDs or grants.
  posts: z.array(z.int().min(0).max(4294967295)).max(8).optional(),
  occupied: z.int().min(0).max(4294967295).optional(), unavailable: z.literal(true).optional(),
  resourceRefs: z.array(digest).max(16).optional(), requiredRefs: z.array(digest).max(16).optional(),
  // Forecast sensitivity. Indexes refer to the same immutable revision's proposals.
  allocation: z.object({
    foregoneNet: Amount, alternativeNet: Amount, alternative: z.array(z.number().int().min(0).max(63)).max(64),
    latestStartAt: Instant.optional(),
    placement: z.array(z.int().min(0).max(31)).max(8).optional(),
    // Present only when a larger outcome has not been ruled out.
    ceiling: Amount.optional(), alternativeCeiling: Amount.optional(),
    commonLoss: Amount.optional(), sharedEstimates: z.int().min(2).max(64).optional(),
  }).strict().optional(),
}).strict();
export const Investigation = z.object({
  kind: z.enum(["observe", "propose", "challenge", "investigate", "review", "recover", "learn", "invent", "paused", "cancelled", "complete"]),
  reason: key, dueAt: Instant.nullable(), root: Root.nullable(), activity: MissionActivity.optional(),
  ownerId: uuid.optional(), expiresAt: Instant.optional(), proposalKey: key.optional(),
}).strict();
/** Each missing fact has its own accountable observation. The same native
 * controller wake inspects all of them, including on a material signal. */
export const EvidenceRequirement = z.object({
  missing: key, source: z.enum(["operating_profile", "field_ledger", "authority", "owner_instruction"]),
  ownerId: uuid, expiresAt: Instant, successor: z.literal("observe"),
}).strict();
export type Requirement = z.infer<typeof EvidenceRequirement>;
export const ResearchEvidence = z.object({
  meterReading: digest.optional(),
  volume: z.strictObject({
    committed: z.int().positive(), additional: z.int().positive(), threshold: z.int().positive(), firstEligible: z.int().positive(),
    versions: z.array(uuid).min(4).max(5), deadline: Instant, gain: Amount, cost: Amount, standalone: Amount,
    contribution: Amount, net: Amount,
  }).optional(),
  sourceId: uuid, versionId: uuid, contentHash: digest, topics: z.array(key).max(4), repair: RepairReview.extend({
    continuation: z.array(RepairRule).min(1).max(2).optional(),
    secondUse: z.strictObject({
      continuation: z.array(RepairRule).min(1).max(2), groups: z.int().min(2).max(64),
      alternatives: z.array(z.int().min(2).max(65)).min(2).max(64),
    }).optional(),
  }).optional(),
}).strict();
export type ResearchSignal = z.infer<typeof ResearchEvidence>;
/** An investigation is a set of conditional forecasts, never an authorization
 * or a completion proof. Keys resolve only within this immutable revision. */
export const InvestigationFinding = z.object({
  key, downside: Amount.nullable(), breakEvenBps: z.number().int().min(0).max(10000).nullable(),
  switchBps: z.number().int().min(0).max(10000).nullable(), nextEvidence: key,
}).strict();
export const InvestigationGroup = z.object({
  keys: z.array(key).max(64), latestStartAt: Instant, fallback: key,
  status: z.enum(["pending", "checked", "unassigned"]),
  testStaffing: z.literal(true).optional(),
  vacancy: z.strictObject({
    index: z.int().min(0).max(63), post: z.int().min(0).max(7), qualified: z.int().min(0).max(32),
    plan: z.array(z.int().min(0).max(63)).min(1).max(64), startBy: Instant,
    net: Amount, toTie: Amount, freeCash: Amount,
  }).optional(),
  substitute: z.array(z.number().int().min(0).max(63)).max(64).optional(),
  substituteCeiling: Amount.optional(), substituteNet: Amount.optional(), exposedNet: Amount.optional(),
  stepId: uuid.optional(), findings: z.array(InvestigationFinding).max(64).optional(),
}).strict();
export const MissionOrganization = z.object({
  readId: uuid, ownerId: uuid, generation: z.number().int().positive(), evidenceDigest: digest,
  mode: z.enum(["pooled", "parallel", "delegated"]), missingVerifierDigest: digest.optional(), reason: key, groups: z.array(InvestigationGroup).min(1).max(64),
}).strict();
export type Organization = z.infer<typeof MissionOrganization>;
export const ReportingPerimeter = z.strictObject({
  includedEntityIds: z.array(uuid).min(1).max(64),
  excludedEntityIds: z.array(uuid).max(64),
  consolidationBasis: z.string().trim().min(1).max(256).optional(),
}).refine(scope => {
  const all = [...scope.includedEntityIds, ...scope.excludedEntityIds].map(id => id.toLowerCase());
  return new Set(all).size === all.length;
}, "Companies must be unique and cannot be both included and excluded.");

export const ReviseReportingPerimeter = z.strictObject({
  ...ReportingPerimeter.shape, expectedRevision: z.int().positive().optional(),
}).refine(scope => ReportingPerimeter.safeParse({
  includedEntityIds: scope.includedEntityIds, excludedEntityIds: scope.excludedEntityIds,
  consolidationBasis: scope.consolidationBasis,
}).success, "Companies must be unique and cannot be both included and excluded.");

export const MissionRevision = z.object({
  version: z.literal(MISSION_EVENT_VERSION), mandate: MandateV1, revision: z.number().int().positive(),
  generation: z.number().int().positive(), ownerId: uuid,
  reporting_perimeter: ReportingPerimeter.optional(),
  perEntityFinance: z.strictObject({ companyId: uuid, netProfit: MoneyRange.nullable() }).optional(),
  holdBaseline: z.strictObject({
    incrementalProfit: z.literal("0"), baselineProfit: Amount.nullable(), opportunityCost: Amount.nullable(),
  }).optional(),
  organization: MissionOrganization.optional(),
  missingRead: z.object({ failedStepId: uuid, staffingDigest: digest }).strict().optional(),
  policy: MissionPolicy.optional(), capacity: CapacityDecision.optional(),
  evidenceSequence: z.number().int().nonnegative().optional(),
  authorityRevision: z.number().int().nonnegative().optional(),
  incident: z.object({ version: z.literal(1), stepId: uuid, reason: z.enum(["read_failed","evidence_changed","disputed"]),
    evidenceDigest: digest.nullable(), generation: z.number().int().positive() }).strict().optional(),
  decisionRead: z.object({ activity: MissionActivity, proposalKey: key, executionId: uuid, stepId: uuid,
    policyEpoch: z.number().int().positive(), observed: key,
    pricing: z.object({ source: key, breakEvenRealizationBps: z.number().int().min(0).max(10000),
      downsideIfNoUplift: Amount, holdings: z.number().int().nonnegative(), observations: z.number().int().nonnegative(),
      nextEvidence: key }).strict().optional(),
  }).strict().optional(),
  event: z.enum(["accepted", "observed", "proposed", "challenged", "read", "failure", "recovery", "learning", "invention",
    "review", "verified", "withdrawn", "interrupt", "continue", "redirect", "cancel"]),
  observedAt: Instant, evidenceDigest: digest.nullable(), source: MissionSource.nullable(),
  unknowns: z.array(key).max(64), measures: MissionMeasures, proposals: z.array(Proposal).max(64),
  selected: z.array(key).max(64), uncovered: Amount.nullable(), bindingConstraint: key.nullable(),
  lesson: z.object({ stepId: uuid, observationId: uuid.nullable(), reservedMicros: z.number().int().nonnegative(),
    recommendation: key }).strict().optional(),
  fund: z.object({ id: uuid, version: z.number().int().positive(), baseCurrency: z.string().regex(/^[A-Z]{3}$/) }).strict().nullable().default(null),
  fieldEvidence: MissionEvidence.optional(),
  research: z.array(ResearchEvidence).max(8).default([]),
  method: z.object({ file: z.literal("SKILL.md"), version: z.literal(1), status: z.literal("draft"),
    // Digests and version IDs only. Rebuild from current authorized originals.
    comparison: z.object({ registration: digest, validation: uuid.nullable(), replication: uuid.nullable(), predictor: digest,
      supportedMargin: digest.optional() }).strict().optional(),
    content: z.string().max(4096), digest: z.string().regex(/^sha256:[a-f0-9]{64}$/) }).strict().optional(),
  stress: z.object({ version: z.literal(1), scenario: z.literal("largest_exposure_lost"),
    contribution: Amount, afterLoss: Amount, remaining: Amount.nullable() }).strict().optional(),
  evidenceDuties: z.array(EvidenceRequirement).max(64).optional(),
  readId: uuid.nullable(), next: Investigation, pending: z.array(Investigation).max(8),
}).strict().superRefine((r, ctx) => {
  const m = r.mandate, s = r.source;
  if (r.perEntityFinance && (!r.reporting_perimeter?.includedEntityIds.includes(r.perEntityFinance.companyId) ||
      r.perEntityFinance.companyId !== m.basis?.companyId || r.measures.netProfit !== null))
    ctx.addIssue({ code: "custom", message: "Unbound per-company finance" });
  if (r.organization) {
    const o = r.organization, keys = o.groups.flatMap(g => g.keys);
    if (o.readId !== r.readId || o.ownerId !== r.ownerId || o.generation !== r.generation ||
        o.evidenceDigest !== r.evidenceDigest || new Set(keys).size !== keys.length ||
        keys.length !== r.selected.length || keys.some(k => !r.selected.includes(k)) ||
        o.groups.some(g => !g.keys.length && (!g.testStaffing || r.selected.length !== 0 ||
          o.groups.length !== 1 || o.mode === "parallel" || !r.proposals.some(p => p.posts?.length) ||
          g.substitute !== undefined || g.substituteNet !== undefined || g.exposedNet !== undefined ||
          g.substituteCeiling !== undefined || (g.vacancy && (g.vacancy.net !== g.vacancy.toTie ||
            g.latestStartAt !== g.vacancy.startBy)))) ||
        o.groups.some(g => g.vacancy && (!g.testStaffing || g.status !== "checked" ||
          !g.vacancy.plan.includes(g.vacancy.index) || g.vacancy.plan.some(i => !r.proposals[i]) ||
          r.proposals[g.vacancy.index]?.posts?.[g.vacancy.post] === undefined ||
          Date.parse(g.vacancy.startBy) > Date.parse(m.grant.controllerDeadline))) ||
        o.groups.some(g => Date.parse(g.latestStartAt) > Date.parse(m.grant.controllerDeadline) ||
          (g.status === "checked" ? !g.stepId || g.findings?.length !== g.keys.length ||
            g.findings.some((f,i) => f.key !== g.keys[i]) : g.findings || g.stepId)))
      ctx.addIssue({ code: "custom", message: "Unbound investigation group" });
  }
  if (r.policy && r.policy.epoch > r.generation) ctx.addIssue({ code: "custom", message: "Future policy" });
  if (r.decisionRead && (r.readId !== r.decisionRead.executionId ||
      r.decisionRead.policyEpoch !== (r.policy?.epoch ?? 1) || (r.decisionRead.pricing && r.decisionRead.activity !== "pricing")))
    ctx.addIssue({ code: "custom", message: "Unbound investigation" });
  if ([r.next,...r.pending].some(d => (d.ownerId && d.ownerId !== r.ownerId) ||
      (d.expiresAt && Date.parse(d.expiresAt)>Date.parse(m.grant.controllerDeadline))))
    ctx.addIssue({ code: "custom", message: "Duty extends beyond its owner or deadline" });
  if (r.evidenceDuties && (r.evidenceDuties.length !== r.unknowns.length ||
      r.evidenceDuties.some((d, index) => d.missing !== r.unknowns[index] || d.ownerId !== r.ownerId ||
        Date.parse(d.expiresAt) > Date.parse(m.grant.controllerDeadline))))
    ctx.addIssue({ code: "custom", message: "Unbound evidence duty" });
  if (r.fund && (m.root?.entityType !== "pe_fund" || m.root.entityId !== r.fund.id))
    ctx.addIssue({ code: "custom", message: "Unbound fund" });
  if (s && (s.tenantId !== m.tenantId || s.principalId !== r.ownerId || s.workId !== m.workId ||
      s.loopId !== m.loopId || s.workInputId !== m.workInputId || s.registration.id !== m.basis?.ledger?.id ||
      s.registration.id === s.assessment.id)) ctx.addIssue({ code: "custom", message: "Unbound mandate source" });
  const a = r.measures;
  if (!s && (a.netProfit || a.postings || a.collectedCash || a.verifiedOperatingProfit || a.ownerDistributions))
    ctx.addIssue({ code: "custom", message: "Missing finance assessment" });
  if ((!s && a.obligationStatement) || Boolean(a.verifiedOperatingProfit) !== Boolean(a.operatingStatement) ||
      Boolean(a.ownerDistributions) !== Boolean(a.distributionStatement) ||
      Boolean(a.postings || a.collectedCash || a.incrementalCash || a.minimumUnrestrictedCash ||
        a.programmeProfitLower || a.lifecycleCashLower || a.laterRefunds || a.financialExceptions) !== Boolean(a.programme) ||
      (a.programme && a.programme.assessment.id !== s?.assessment.id))
    ctx.addIssue({ code: "custom", message: "Missing or mismatched measure source" });
});
export type MandateRevision = z.infer<typeof MissionRevision>;
export type StrategyProposal = z.infer<typeof Proposal>;
export type EvidenceDuty = z.infer<typeof Investigation>;
export type MissionQuery = { intent: "pe_world_state"; root: PeWorldRootRef };
export interface MissionInspection {
  evidenceDigest: string;
  current: MandateRevision;
  finance: FinanceAssessment | null;
}
export type MissionDecision = { outcome: "continue" | "waiting" | "blocked" | "completed" | "cancelled" }
  | { outcome: "dispatch"; review: "recover" | "learn" | "invent" | null; request: MissionQuery; evidenceDigest: string; activity?: Activity; reviewGroups?: number[] };

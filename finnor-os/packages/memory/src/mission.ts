import { z } from "zod";
import type { PeWorldRootRef } from "@finnor/shared-types";

const text = z.string().trim().min(1).max(800);
const instant = z.iso.datetime({ offset: true });
const source = z.strictObject({ documentId: z.uuid(), versionId: z.uuid() });
const proof = z.strictObject({
  planRevisionId: z.uuid(), type: z.enum(["business_effect", "work_query_execution"]), id: z.uuid(),
});
const common = {
  subject: z.string().trim().min(1).max(160), statement: text,
  purpose: z.enum(["planning", "learning", "planning_and_learning"]),
  decisionAt: instant, effectiveAt: instant.optional(), expiresAt: instant, supersedes: z.uuid().optional(),
  sources: z.array(source).min(1).max(8).refine(refs => new Set(refs.map(s => s.documentId)).size === refs.length),
  // A proposed observation is a read, never a tool invocation or spending authority.
  discriminate: z.strictObject({
    kind: z.literal("source_read"),
    field: z.string().trim().regex(/^[\p{L}\p{N}][\p{L}\p{N} _-]{0,79}$/u),
    estimatedReadCostCents: z.int().nonnegative(),
  }).optional(),
};

export const MissionNoteSchema = z.discriminatedUnion("kind", [
  z.strictObject({ ...common, kind: z.literal("verified_observation"), proof,
    statement: z.enum(["The independent read matched the selected business root.", "The independent readback confirmed the recorded effect."]),
  }).refine(n => n.statement === (n.proof.type === "work_query_execution"
    ? "The independent read matched the selected business root." : "The independent readback confirmed the recorded effect.")),
  z.strictObject({ ...common, kind: z.literal("inference"), reversibleIf: text }),
  z.strictObject({ ...common, kind: z.literal("rejected_alternative"), rationale: text, reversibleIf: text }),
  z.strictObject({ ...common, kind: z.literal("negative_result"), rationale: text }),
  z.strictObject({ ...common, kind: z.literal("obligation"), purpose: z.literal("planning"),
    dueAt: instant, expiresAt: z.null(), basisVersionId: z.uuid().optional(), demandVersionId: z.uuid().optional() })
    .refine(n => [n.basisVersionId, n.demandVersionId].every(id => !id || n.sources.some(source => source.versionId === id))),
  z.strictObject({ ...common, kind: z.literal("lesson"), proof, rationale: text, conditions: text,
    rejectedAlternative: text, strategy: text, suggestedTool: z.string().regex(/^[a-z][a-z0-9_:.~-]{0,119}$/) }),
]);
export type MissionNote = z.infer<typeof MissionNoteSchema>;
export type MissionSource = z.infer<typeof source>;
export interface MissionEvidence {
  id: string;
  entity: PeWorldRootRef;
  observer: string;
  knownAt: string;
  inputId: string;
  reviewedBy?: string;
  note: MissionNote;
}
export interface EconomicCommitment {
  metric: "incremental_net_profit" | null;
  target: string | null;
  multiplier: string | null;
  currency: string | null;
  period: { kind: "rolling_months" | "next_financial_year" | "unresolved"; start: string | null; endExclusive: string | null };
  proof: "unavailable";
  unprovenTarget: string | null;
  missingBasis: string[];
  reviewedBasis?: {
    source: MissionSource; reviewedBy: string; currency: string;
    liquidityFloorMinor?: string; spendingCeilingMinor?: string;
    ledgerVersions: Record<string, string>;
  };
  executionAuthorityGranted: false;
}
export interface MissionCommitment {
  economic?: EconomicCommitment;
  kind: "original_commitment";
  inputId: string;
  originalInput: string;
  acceptedAt: string;
  observer: string | null;
  entity: PeWorldRootRef | null;
  deadlineAt: string | null;
}
export interface CapacityFacts {
  recordId: string;
  demandSource: MissionSource;
  quoteSource: MissionSource;
  demandReviewId: string;
  quoteReviewId: string;
  opportunityId: string;
  currency: "USD";
  firstBuyerId: string;
  secondBuyerId: string;
  dayOneSlots: number;
  dayTwoSlots: number;
  firstSlots: number;
  secondSlots: number;
  firstContributionMinor: number;
  secondContributionMinor: number;
  dayTwoDiscountMinor: number;
  testCostMinor: number;
  acceptanceBps: number;
  fallbackSurvives: "yes";
  dueAt: string;
  quote: { status: "withdrawn" } | {
    status: "available"; slots: number; priceMinor: number; charge: "on_use"; expiresAt: string;
  };
  mayProposeTest: boolean;
}

export interface CapacityDecision {
  kind: "projected_contribution";
  calculationVersion: 1;
  backupPriceLimitMinor: number | null;
  recommendation: "act" | "test" | "request_permission";
  strongestRejected: "act" | "test";
  immediate: "both" | "both_with_backup" | "first" | "second";
  immediateMinor: number;
  testExpectedMinor: number;
  advantageMinor: number;
  currency: "USD";
  reason: string;
  reversal: string;
  nextDuty: string;
  dueAt: string;
  verifiedCash: null;
  verifiedIncrementalProfit: null;
  executionAuthorityGranted: false;
}

export interface MissionDecisionReceipt {
  planId: string;
  inputId: string;
  observer: string;
  decidedAt: string;
  facts: CapacityFacts;
  decision: CapacityDecision;
}
export interface MissionRecall {
  capacity?: CapacityFacts;
  // These are read-side explanations only. Historical decisions are never
  // part of a model's proposal input, permissions or executable plan graph.
  decisions?: MissionDecisionReceipt[];
  explanation?: {
    previous?: string;
    change?: string;
    assessment: string;
    reversal: string;
    nextDuty: string;
    dueAt: string;
    asKnownAt: string;
    historical: boolean;
  };
  asKnownAt?: string;
  commitment: MissionCommitment;
  obligations: MissionEvidence[];
  evidence: MissionGroup[];
}
export interface MissionGroup {
  accounts: MissionEvidence[];
  disagreement?: { impact: string; leastCostObservation: string; estimatedReadCostCents: number | null };
}

export function asksForDecisionHistory(decision: string) {
  return /\b(?:why|rationale|reconsider|rejected|reversal|what changed|recommending|no longer recommend)\b/i.test(decision);
}

/** Call only over current, entitled rows. Rank and trim complete disagreements
 * as a unit. A still-live minority account cannot disappear by losing a top-k. */
export function selectMissionEvidence(rows: MissionEvidence[], decision: string, byteBudget: number) {
  const terms = (text: string) => new Set(text.toLowerCase().match(/[\p{L}\p{N}_-]{3,80}/gu) ?? []);
  const query = terms(decision);
  const why = asksForDecisionHistory(decision);
  const groups = new Map<string, MissionEvidence[]>();
  for (const row of rows) {
    const key = row.note.subject.toLowerCase();
    const group = groups.get(key) ?? [];
    group.push(row);
    groups.set(key, group);
  }
  const ranked = Array.from(groups.values()).flatMap(accounts => {
    accounts.sort((a, b) => b.knownAt.localeCompare(a.knownAt) || a.id.localeCompare(b.id));
    const group: MissionGroup = { accounts };
    const claims = accounts.filter(a => a.note.kind === "verified_observation" || a.note.kind === "inference");
    if (new Set(claims.map(a => a.note.statement)).size > 1) {
      group.accounts = claims;
      const [check] = claims.flatMap(a => a.note.discriminate ?? [])
        .sort((a, b) => a.estimatedReadCostCents - b.estimatedReadCostCents || a.field.localeCompare(b.field));
      group.disagreement = { impact: "Withhold reliance on this value until the accounts reconcile.",
        leastCostObservation: check ? "Read " + check.field : "Compare the current signed source versions for this subject",
        estimatedReadCostCents: check?.estimatedReadCostCents ?? null };
    }
    const matches = Array.from(terms(accounts.map(a => a.note.subject + " " + a.note.statement).join(" ")))
      .filter(term => query.has(term)).length;
    const rationale = why && accounts.some(({ note }) => ["lesson", "rejected_alternative", "negative_result", "inference"].includes(note.kind));
    const priority = matches + Number(rationale);
    const optional = group.disagreement && accounts.filter(a => !claims.includes(a));
    return [{ group, matches: priority }, ...(optional?.length ? [{ group: { accounts: optional } as MissionGroup, matches: priority }] : [])];
  }).sort((a, b) => Number(!!b.group.disagreement) - Number(!!a.group.disagreement) || b.matches - a.matches
    || b.group.accounts[0]!.knownAt.localeCompare(a.group.accounts[0]!.knownAt)
    || a.group.accounts[0]!.id.localeCompare(b.group.accounts[0]!.id));
  let remaining = Number.isSafeInteger(byteBudget) ? byteBudget - 2 : 0;
  const evidence: MissionGroup[] = [];
  for (const { group, matches } of ranked) {
    if (!matches && !group.disagreement) continue;
    // byteBudget is for optional material only. The actual model packer
    // must fit every dispute together with the mandate, or refuse the call.
    if (group.disagreement) { evidence.push(group); continue; }
    const size = Buffer.byteLength(JSON.stringify(group)) + Number(evidence.length > 0);
    if (size > remaining) continue;
    remaining -= size;
    evidence.push(group);
  }
  return evidence;
}

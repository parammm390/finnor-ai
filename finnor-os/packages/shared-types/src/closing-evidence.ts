import { z } from "zod";

// A bounded display projection for an already authorized closing read. Strip
// unrelated columns at every level. No raw programme, owner, model, source
// payload, eligibility calculation or execution key belongs in the thread.
const id = z.uuid();
const text = z.string().max(8_000);
const at = z.iso.datetime({ offset: true });
const condition = z.object({ id, state: z.string(), condition: text, reason: text.nullish() });
const item = z.object({ id, state: z.string(), item: text });
const endpoint = z.object({ entityType: z.string().min(1).max(100), entityId: id });
const dependency = z.object({ dependencyId: id, blocker: endpoint, blocked: endpoint });
export const ClosingEvidenceSchema = z.object({
  kind: z.literal("operational_query_result"),
  intent: z.literal("closing_readiness"),
  status: z.literal("ok"),
  source: z.object({ kind: z.literal("canonical_postgres") }),
  execution: z.object({ id, workId: id, workInputId: id, status: z.literal("succeeded") }),
  asOf: at, dealId: id, dealName: text.optional(), targetClosingAt: at.nullish(),
  eligible: z.boolean(), coverage: z.object({
    limited: z.boolean(), risks: z.int().nonnegative().optional(), warnings: z.int().nonnegative().optional(),
    findings: z.int().nonnegative().optional(), dependencies: z.int().nonnegative().optional(),
  }).optional(),
  verifiedClosing: z.object({ status: z.string().max(100) }),
  truncated: z.boolean(), count: z.number().int().nonnegative(),
  page: z.object({ returned: z.number().int().nonnegative(), hasMore: z.boolean(), truncated: z.boolean() }),
  blockingConditions: z.array(condition).max(100), failedConditions: z.array(condition).max(100),
  unverifiedClosingItems: z.array(item).max(100),
  invalidWaivers: z.array(z.object({ id, condition: text })).max(100).optional(),
  integrityErrors: z.array(text).max(100).optional(),
  blockingDependencies: z.array(dependency).max(100).optional(),
  criticalDependencies: z.array(dependency.extend({ resolved: z.boolean(),
    blockerLabel: text.nullish(), blockedLabel: text.nullish(), blockerDueAt: at.nullish(), blockedDueAt: at.nullish(),
  })).max(100).optional(),
  relevantDealRisks: z.array(z.object({
    id, dealId: id, statement: text, severity: z.string(), response: text.nullish(), findingRefs: z.array(id).max(100),
  })).max(100),
  relevantFindings: z.array(z.object({ id, dealId: id, statement: text })).max(100),
  // Retain the decision needed to interpret eligibility. Omit the private
  // acquisition options and unrelated decisions from the thread.
  decisionReadiness: z.array(z.object({
    decisionId: text, decisionType: z.string(), ready: z.boolean(), unresolvedPropositionIds: z.array(text),
  })).max(100).transform(rows => rows.filter(row => row.decisionType === "deal_close")).optional(),
  epistemicWarnings: z.array(z.object({ predicate: text, status: text, reason: text })).max(100),
}).refine(record => record.page.returned === record.count &&
  record.relevantDealRisks.every(row => row.dealId === record.dealId) &&
  record.relevantFindings.every(row => row.dealId === record.dealId));

export type ClosingEvidence = z.infer<typeof ClosingEvidenceSchema>;

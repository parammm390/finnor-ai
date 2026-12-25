import { z } from "zod";

// A bounded display projection for an already authorized closing read. Strip
// unrelated columns at every level. No raw programme, owner, model, source
// payload, eligibility calculation or execution key belongs in the thread.
const id = z.uuid();
const text = z.string().max(8_000);
const at = z.iso.datetime({ offset: true });
const condition = z.object({ id, state: z.string(), condition: text });
const item = z.object({ id, state: z.string(), item: text });
export const ClosingEvidenceSchema = z.object({
  kind: z.literal("operational_query_result"),
  intent: z.literal("closing_readiness"),
  status: z.literal("ok"),
  source: z.object({ kind: z.literal("canonical_postgres") }),
  execution: z.object({ id, workId: id, workInputId: id, status: z.literal("succeeded") }),
  asOf: at, dealId: id, dealName: text.optional(), targetClosingAt: at.nullish(),
  eligible: z.boolean(), coverage: z.object({ limited: z.boolean() }).optional(),
  verifiedClosing: z.object({ status: z.string().max(100) }),
  truncated: z.boolean(), count: z.number().int().nonnegative(),
  page: z.object({ returned: z.number().int().nonnegative(), hasMore: z.boolean(), truncated: z.boolean() }),
  blockingConditions: z.array(condition).max(50), failedConditions: z.array(condition).max(50),
  unverifiedClosingItems: z.array(item).max(50),
  relevantDealRisks: z.array(z.object({
    id, dealId: id, statement: text, severity: z.string(), response: text.nullish(), findingRefs: z.array(id).max(100),
  })).max(50),
  relevantFindings: z.array(z.object({ id, dealId: id, statement: text })).max(50),
  epistemicWarnings: z.array(z.object({ predicate: text, status: text, reason: text })).max(100),
}).refine(record => record.page.returned === record.count &&
  record.relevantDealRisks.every(row => row.dealId === record.dealId) &&
  record.relevantFindings.every(row => row.dealId === record.dealId));

export type ClosingEvidence = z.infer<typeof ClosingEvidenceSchema>;

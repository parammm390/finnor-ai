import { z } from "zod";

// One forecast snapshot, whole units, USD cents. IDs are local labels within the
// submission, never references that permit another tenant or record to be read.
const id = z.string().regex(/^[A-Za-z0-9_-]{1,48}$/);
const units = z.number().int().min(1).max(30);
const cents = z.number().int().min(0).max(10_000_000);
const day = z.number().int().min(0).max(30);
const instant = z.string().datetime({ offset: true }).refine(t => !/\.\d{4}/.test(t) && Number.isFinite(Date.parse(t)));
const lot = z.object({
  id, sku: id, site: id, units, held: z.number().int().min(0).max(30), unitCostCents: cents, readyDay: day,
}).strict().refine(row => row.held <= row.units, "Protected units exceed stock");
const lane = z.object({
  id, from: id, to: id, days: day, unitCostCents: cents, capacity: units,
}).strict();
const request = z.object({
  id, sku: id, destination: id, units, unitPriceCents: cents, dueDay: day, splitAllowed: z.boolean(),
}).strict();
function unique(rows: { id: string }[]) {
  return new Set(rows.map(row => row.id)).size === rows.length;
}
export const FulfillmentFacts = z.object({
  source: z.string().trim().min(1).max(256), currency: z.literal("USD"), asOf: instant,
  lots: z.array(lot).min(1).max(10).refine(unique, "Duplicate lot"),
  lanes: z.array(lane).min(1).max(12).refine(unique, "Duplicate lane"),
  requests: z.array(request).min(1).max(8).refine(unique, "Duplicate request"),
}).strict();
export type FulfillmentFacts = z.infer<typeof FulfillmentFacts>;

export const Allocation = z.object({ requestId: id, lotId: id, laneId: id, units }).strict();
export type Allocation = z.infer<typeof Allocation>;
const amount = z.number().int().min(0).max(Number.MAX_SAFE_INTEGER);
export const FulfillmentReview = z.object({
  source: z.string().min(1).max(256), asOf: instant, currency: z.literal("USD"),
  status: z.enum(["candidate", "no_gain", "incomplete"]),
  exhaustive: z.boolean(), plan: z.array(Allocation).max(240),
  revenueCents: amount, costCents: amount, contributionCents: amount,
  spendLimitCents: amount, searchSteps: amount,
  // Best alternative if splitting is forbidden, when both searches finished.
  singleSourceCents: amount.nullable(),
  executionAuthorityGranted: z.literal(false), verifiedProfit: z.null(), verifiedCash: z.null(),
}).strict();
export type FulfillmentReview = z.infer<typeof FulfillmentReview>;

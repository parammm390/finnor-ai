import { z } from "zod";
import { Amount, Instant } from "./mandate-v1";

const label = z.string().regex(/^[a-zA-Z][a-zA-Z0-9_.-]{0,31}$/);
const units = z.int().nonnegative().max(16_000_000_000);
const ids = z.array(label).max(9);
const lot = z.strictObject({
  refs: ids.min(1), at: Instant, low: units, high: units, cost: Amount,
});
const plan = z.strictObject({
  lots: z.array(lot).max(9), unchanged: ids, avoidable: Amount, expense: Amount,
  net: Amount, singleNet: Amount,
});
const prediction = z.strictObject({
  units, rules: z.array(z.string().min(1).max(160)).min(1).max(32), plan,
});
/** Prospective meter check. The conditional schedules are never postings.
 * Only the observed branch may be compared with the existing portfolio. */
export const MeterComparison = z.strictObject({
  versions: z.array(z.uuid()).length(3), bills: z.int().min(4).max(32),
  formulas: z.int().positive(), tested: z.int().min(1).max(496), ticket: label,
  sample: z.array(z.strictObject({ number: label, line:z.int().min(1).max(16) })).length(2).optional(),
  predictions: z.array(prediction).min(1).max(32), incumbent: Amount.optional(),
  result: z.strictObject({
    executionId: z.uuid(), status: z.enum(["consistent", "refuted", "unconfirmed"]),
    version: z.uuid().optional(), units: units.optional(),
  }).optional(),
});
export type MeterReview = z.infer<typeof MeterComparison>;
export type ServicePlan = z.infer<typeof plan>;

import { z } from "zod";
import { Amount, Instant } from "./mandate-v1";

const identifiers = z.array(z.string().min(1).max(64)).max(32);
const plan = z.strictObject({
  batches: identifiers, orders: identifiers, terms: identifiers,
  proceeds: Amount, costs: Amount, outlay: Amount, net: Amount,
  firstUse: Instant.nullable(), collectBy: Instant.nullable(),
});

// Attached only to an internally derived proposal. This is deliberately absent
// from MissionProfile and RecordMissionEvidence. None of these are receipts.
export const ProductionComparison = z.strictObject({
  versions: z.array(z.uuid()).min(1).max(8),
  expires: Instant, complete: z.boolean(), visited: z.int().nonnegative(),
  direct: plan, immediate: plan, alternative: plan, preferred: plan,
  threshold: z.strictObject({
    sku: z.string().min(1).max(64), units: z.int().positive(),
    ifShort: plan, atRisk: Amount,
  }).optional(),
  wait: z.strictObject({
    term: z.string().min(1).max(64), cost: Amount, passBps: z.int().min(0).max(10000),
    decisionAt: Instant, ifAccepted: plan, ifRefused: plan,
    delayLoss: Amount, expected: Amount, preferred: z.boolean(),
  }).optional(),
  excluded: identifiers, blockedInputs: identifiers,
  contradictedBy: z.uuid().optional(),
});
export type ProductionReview = z.infer<typeof ProductionComparison>;

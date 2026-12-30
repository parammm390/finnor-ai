import { z } from "zod";
import { Amount, Instant } from "./mandate-v1";

const identifiers = z.array(z.string().min(1).max(64)).max(32);
const directPayment = z.strictObject({
  total: Amount, discount: Amount, ownPayment: Amount,
  legs: z.array(z.strictObject({ order: z.string().max(64), buyer: z.string().max(64), amount: Amount,
    discount: Amount, readyAt: Instant })).min(1).max(32),
});
const plan = z.strictObject({
  batches: identifiers, orders: identifiers, terms: identifiers,
  proceeds: Amount, costs: Amount, outlay: Amount, net: Amount,
  firstUse: Instant.nullable(), collectBy: Instant.nullable(),
});

// Attached only to an internally derived proposal. This is deliberately absent
// from MissionProfile and RecordMissionEvidence. None of these are receipts.
export const ProductionComparison = z.strictObject({
  versions: z.array(z.uuid()).min(1).max(8),
  checks: z.array(z.strictObject({
    target: z.enum(["job","exchange"]), id: z.string().min(1).max(64),
    source: z.uuid(), forVersion: z.uuid(), observation: z.uuid().optional(),
    key: z.string().min(1).max(64), unit: z.string().min(1).max(64),
    minimum: Amount.optional(), maximum: Amount.optional(), lower: Amount.optional(), upper: Amount.optional(),
    status: z.enum(["met","outside","uncertain","unavailable"]),
  })).max(256).optional(),
  expires: Instant, complete: z.boolean(), visited: z.int().nonnegative(),
  incumbent: z.strictObject({ net: Amount, selected: z.array(z.string().max(512)).max(64) }).optional(),
  rights: z.array(z.strictObject({
    id: z.string().max(64), fee: Amount, without: Amount, displaced: identifiers,
    economicLimit: Amount, fundingLimit: Amount,
  })).max(32),
  flows: z.array(z.strictObject({
    batch: z.string().max(64), sku: z.string().max(64), quantity: z.int(), at: Instant,
  })).max(128),
  direct: plan, immediate: plan, alternative: plan, preferred: plan,
  requiredStock: z.array(z.strictObject({ sku: z.string().max(64), units: z.int().positive() })).max(64).optional(),
  shortfalls: z.array(z.strictObject({
    sku: z.string().max(64), units: z.int().positive(), observed: z.int().nonnegative(),
  })).max(64).optional(),
  threshold: z.strictObject({
    sku: z.string().min(1).max(64), units: z.int().positive(),
    ifShort: plan, atRisk: Amount,
    contingent: z.strictObject({ term: z.string().max(64), expected: Amount }).optional(),
  }).optional(),
  exchange: z.strictObject({
    digest: z.string().regex(/^[a-f0-9]{64}$/),
    stage: z.enum(["check", "draft"]), term: z.string().max(64), batch: z.string().max(64),
    party: z.string().max(64).optional(), inspector: z.string().max(64).optional(),
    until: Instant, at: Instant, gross: Amount, cash: Amount, face: Amount, offset: Amount,
    payable: Amount, premium: Amount, fee: Amount, maxExtra: Amount, conditionalNet: Amount,
    // Amounts above cover the entire package. A dated bilateral package
    // gives each entry its own instant. Otherwise all share the outer at.
    releases: z.array(z.strictObject({
      at: Instant.optional(), term: z.string().max(64), batch: z.string().max(64), party: z.string().max(64), inspector: z.string().max(64),
      orders: identifiers, face: Amount, payable: Amount, offset: Amount, fee: Amount, premium: Amount,
      directPayment: directPayment.optional(),
    })).min(2).max(32).optional(),
    // Mutually exclusive replacements on the very same schedule and margin.
    substitutes: z.array(z.strictObject({ orders: identifiers, offset: Amount, cash: Amount,
      payable: Amount, remaining: Amount, directPayment: directPayment.optional() })).min(1).max(32).optional(),
    directPayment: directPayment.optional(),
    diligence: z.strictObject({
      cost: Amount, failureCost: Amount, by: Instant, passBps: z.int().min(0).max(10000),
      onFailure: Amount, fallbackCash: Amount, expectedNet: Amount,
    }).optional(),
    versus: Amount, remaining: Amount, orders: identifiers, schedule: plan,
    lots: z.array(z.strictObject({ order: z.string().max(64), sku: z.string().max(64),
      additional: z.array(z.strictObject({ sku: z.string().max(64), units: z.int().positive() })).min(1).max(8).optional(),
      units: z.int().positive(), by: Instant, face: Amount })).min(1).max(32),
    requiredStock: z.array(z.strictObject({ sku: z.string().max(64), units: z.int().positive() })).max(64),
  }).optional(),
  exchangeSearch: z.strictObject({ visited: z.int().nonnegative(), complete: z.boolean() }).optional(),
  inputSearch: z.strictObject({ visited: z.int().nonnegative(), complete: z.boolean() }).optional(),
  missingBuyer: z.strictObject({
    sku: z.string().max(64), units: z.int().positive(), availableAt: Instant, decideBefore: Instant,
    batch: z.string().max(64), orders: identifiers, beforeSale: Amount, netToTie: Amount, availableOutlay: Amount,
  }).optional(),
  missingInput: z.strictObject({
    sku: z.string().max(64), extra: z.int().positive(), by: Instant,
    orders: identifiers, batches: identifiers, beforeRemedy: Amount,
    costToTie: Amount, availableOutlay: Amount,
  }).optional(),
  otherCheck: z.strictObject({
    term: z.string().min(1).max(64), decisionAt: Instant, cost: Amount, expected: Amount, outlay: Amount,
    ifAccepted: plan, ifRefused: plan,
  }).optional(),
  joint: z.strictObject({
    terms: identifiers.length(2), rates: z.array(z.int().min(0).max(10000)).length(2),
    overlap: z.array(z.int().min(0).max(10000)).length(2), decisionAt: Instant, cost: Amount,
    lower: Amount, upper: Amount, fallback: Amount, common: plan,
    // Both fees are reserved up front. These are cumulative commitments
    // through the later answer, conditioned solely on the earlier reply.
    later: z.strictObject({ decisionAt: Instant, afterRefusal: plan, afterAcceptance: plan }).optional(),
    neither: plan, first: plan, second: plan, both: plan,
  }).optional(),
  wait: z.strictObject({
    term: z.string().min(1).max(64), cost: Amount, passBps: z.int().min(0).max(10000),
    decisionAt: Instant, ifAccepted: plan, ifRefused: plan,
    delayLoss: Amount, expected: Amount, preferred: z.boolean(),
    // Old revisions contain only an all-or-nothing wait.
    common: plan.optional(), stopAll: Amount.optional(), refusalAfterCheck: Amount.optional(),
    minimumPassBps: z.int().min(0).max(10000).nullable().optional(),
  }).optional(),
  excluded: identifiers, blockedInputs: identifiers,
  contradictedBy: z.uuid().optional(),
  observedLimit: z.int().nonnegative().optional(),
  reconsideredAfter: z.uuid().optional(),
});
export type ProductionReview = z.infer<typeof ProductionComparison>;

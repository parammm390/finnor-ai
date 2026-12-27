import { z } from "zod";

// Source facts only. An inclusive calendar day has no local timezone. All
// contributions are before the explicit incremental costs in this document.
const day = z.iso.date().refine((d) => !d.startsWith("0000-"));
const key = z.string().regex(/^[A-Za-z][A-Za-z0-9_-]{0,23}$/);
const amount = z.number().int().min(0).max(1_000_000_000_000);
const units = z.number().int().positive().max(1000000);
const interval = z
  .object({ from: day, through: day })
  .strict()
  .refine((w) => w.from <= w.through);
const windows = z.array(interval).min(1).max(12);
const economics = { id: key, contributionMinor: amount, costMinor: amount };
const header = { schema: z.literal("finnor.decision-facts.v1"), currency: z.string().regex(/^[A-Z]{3}$/) };
const options = z
  .object({
    ...header,
    horizon: interval,
    choices: z
      .array(z.object({ ...economics, requirements: windows, durationDays: z.number().int().min(1).max(731) }).strict())
      .min(2)
      .max(12),
  })
  .strict();
const information = z
  .object({
    ...header,
    capacity: z
      .array(z.object({ day, units: units.or(z.literal(0)) }).strict())
      .min(2)
      .max(14),
    backup: z.object({ day, units, costMinor: amount }).strict().nullable(),
    orders: z
      .array(z.object({ ...economics, units, day, requirements: windows.optional() }).strict())
      .min(1)
      .max(8),
    test: z
      .object({
        orderId: key,
        alternativeDay: day,
        probabilityBps: z.number().int().min(0).max(10000),
        costMinor: amount,
        discountMinor: amount,
        fallbackSurvives: z.literal(true),
        contactId: z.uuid(),
      })
      .strict(),
  })
  .strict();
// A vector is positional in the listed resource order. No cost can be
// silently omitted by supplying a short vector or a duplicate resource.
const quantity = z.number().int().min(0).max(100_000_000);
const portfolio = z
  .object({
    ...header,
    day,
    resources: z
      .array(z.object({ id: key, units: quantity }).strict())
      .min(1)
      .max(8),
    projects: z
      .array(
        z.object({ ...economics, uses: z.array(quantity).min(1).max(8), requirements: windows.optional() }).strict(),
      )
      .min(2)
      .max(16),
  })
  .strict();
// Each state describes a joint realization, including the signals observed in it.
// Thus signals need not be independent or perfectly predictive of returns.
// Contributions are signed and ordered by states. Missing costs, loss tolerance
// or probability mass must never be replaced with optimistic defaults.
const weight = z.number().int().positive().max(10000);
const signed = z.number().int().min(-1_000_000_000_000).max(1_000_000_000_000);
const scenarios = z
  .object({
    ...header,
    day,
    cashLimitMinor: amount,
    floorMinor: signed.max(0),
    states: z
      .array(z.object({ id: key, weightBps: weight }).strict())
      .min(2)
      .max(10),
    strategies: z
      .array(
        z
          .object({
            id: key,
            costMinor: amount,
            expiresOn: day,
            contributionMinor: z.array(signed).min(2).max(10),
          })
          .strict(),
      )
      .min(1)
      .max(10),
    probes: z
      .array(
        z
          .object({
            id: key,
            feeMinor: amount,
            delayDays: z.number().int().min(0).max(730),
            yes: z.array(key).max(10),
          })
          .strict(),
      )
      .min(1)
      .max(4),
  })
  .strict();
export type ScenarioFacts = z.infer<typeof scenarios>;
export const CapacityReserve = z.object({ id: key, units: quantity.positive() }).strict();
export type CapacityReserve = z.infer<typeof CapacityReserve>;
export const DecisionFacts = z.union([options, information, portfolio, scenarios]).superRefine((x, ctx) => {
  const issue = () =>
    ctx.addIssue({ code: "custom", message: "Duplicate identifiers, incomplete dates or unsupported horizon" });
  if ("states" in x) {
    const states = new Set(x.states.map((v) => v.id));
    const names = [...x.strategies, ...x.probes].map((v) => v.id.toLowerCase());
    if (
      states.size !== x.states.length ||
      x.states.reduce((sum, s) => sum + s.weightBps, 0) !== 10000 ||
      names.length !== new Set(names).size ||
      x.strategies.some((a) => a.contributionMinor.length !== states.size) ||
      x.probes.some((p) => new Set(p.yes).size !== p.yes.length || p.yes.some((k) => !states.has(k)))
    )
      issue();
    return;
  }
  const ids = ("choices" in x ? x.choices : "orders" in x ? x.orders : x.projects).map((v) => v.id);
  if (new Set(ids).size !== ids.length) issue();
  if ("projects" in x) {
    if (
      new Set(x.resources.map((r) => r.id)).size !== x.resources.length ||
      x.projects.some((p) => p.uses.length !== x.resources.length)
    )
      issue();
  } else if ("choices" in x) {
    if (Date.parse(x.horizon.through) - Date.parse(x.horizon.from) > 730 * 86400000) issue();
  } else {
    const days = new Set(x.capacity.map((v) => v.day));
    const subject = x.orders.find((o) => o.id === x.test.orderId);
    if (
      !subject ||
      subject.day === x.test.alternativeDay ||
      !days.has(x.test.alternativeDay) ||
      x.capacity.length !== days.size ||
      (x.backup && !days.has(x.backup.day)) ||
      x.orders.some((o) => !days.has(o.day))
    )
      issue();
  }
});
export type DecisionFacts = z.infer<typeof DecisionFacts>;

// Bound only by the runtime from a verified finance profile. This schema
// deliberately does not appear in the uploaded DecisionFacts contract.
export const DecisionLimits = z
  .object({
    horizon: interval,
    availableMinor: z.string().regex(/^\d{1,27}$/),
    reserved: z.array(key).max(18),
  })
  .strict();
export type DecisionLimits = z.infer<typeof DecisionLimits>;

const integer = z.string().regex(/^-?\d{1,20}$/);
const plan = z
  .object({
    selected: z.array(key).max(16),
    netMinor: integer,
    usesBackup: z.boolean(),
  })
  .strict();
const fraction = z.object({ numerator: integer, denominator: z.literal(10000) }).strict();
export const DecisionResult = z
  .object({
    recommendation: z.enum(["ACT", "ABSTAIN", "TEST", "REQUEST_AUTHORITY"]),
    currency: header.currency,
    bestNow: plan,
    outlayMinor: integer.optional(),
    contingency: z
      .object({ fallback: plan, lostMinor: integer, slackDays: z.number().int().min(0).max(730) })
      .strict()
      .optional(),
    allocation: z
      .object({
        day,
        protected: CapacityReserve.optional(),
        runnerUp: plan.nullable(),
        remaining: z
          .array(z.object({ id: key, units: quantity }).strict())
          .min(1)
          .max(8),
        expansion: z
          .object({
            resource: key,
            extra: z.number().int().positive().max(1_600_000_000),
            proposal: plan,
            upsideBeforeFeeMinor: integer,
          })
          .strict()
          .nullable(),
      })
      .strict()
      .optional(),
    strongestRejected: z
      .object({
        id: key,
        netMinor: integer,
        latestStart: day,
        earliestEnd: day,
        requiredDays: z.number().int().min(1).max(731),
        reason: z.enum(["NO_COMMON_WINDOW", "INSUFFICIENT_DURATION", "DOMINATED", "RESERVED", "SPEND_LIMIT"]),
      })
      .strict()
      .nullable(),
    window: interval.nullable(),
    testBlocked: z.enum(["RESERVED", "OUTSIDE_PERIOD", "FALLBACK_AT_RISK"]).optional(),
    test: z
      .object({
        orderId: key,
        alternativeDay: day,
        discountMinor: amount,
        accepted: plan,
        declined: plan,
        expectedMinor: fraction,
        improvementMinor: fraction,
        costMinor: amount,
        probabilityBps: information.shape.test.shape.probabilityBps,
        contactEligible: z.boolean(),
        breakEven: z.object({ numerator: integer, denominator: integer }).strict().nullable(),
      })
      .strict()
      .nullable(),
    verifiedCashMinor: z.null(),
    recognizedProfitMinor: z.null(),
  })
  .strict();
export type DecisionResult = z.infer<typeof DecisionResult>;

// A path is the sequence of observations, never a hidden scenario. Scores
// are in minor units times unconditional probability mass in basis points.
const move = z.object({ kind: z.enum(["ACT", "TEST", "ABSTAIN"]), id: key.nullable(), score: integer }).strict();
export const PolicyResult = z
  .object({
    currency: header.currency,
    now: move,
    oneTest: move,
    rival: move.nullable(),
    perfectScore: integer,
    nodes: z
      .array(
        move.extend({
          path: z.string().regex(/^[YN]{0,4}$/),
          day,
          weightBps: weight,
          costMinor: amount,
          fallback: key.nullable().optional(),
          gain: integer.optional(),
        }),
      )
      .min(1)
      .max(19),
    downside: z.object({ state: key, netMinor: integer }).strict(),
    peakMinor: integer,
    cashLimitMinor: amount,
    floorMinor: signed.max(0),
    lossBps: z.number().int().min(0).max(10000),
    reversal: z
      .object({
        to: key,
        shiftBps: z.number().int().min(0).max(10000),
        from: z.array(z.object({ id: key, bps: weight }).strict()).max(9),
      })
      .strict()
      .nullable(),
    blocked: z
      .array(
        z
          .object({
            id: key,
            reason: z.enum(["RESERVED", "EXPIRED", "CASH", "DOWNSIDE", "NO_INFORMATION", "NO_SAFE_BRANCH"]),
          })
          .strict(),
      )
      .max(14),
    verifiedCashMinor: z.null(),
    recognizedProfitMinor: z.null(),
  })
  .strict();
export type PolicyResult = z.infer<typeof PolicyResult>;

import {DecisionFacts} from "../../shared-types/src/decision";
import { z } from "zod";
import { unquotedInstruction } from "./conversation-intent";
import { readMandateAmount } from "./mandate-intake";

// Monetary amounts are decimal major units. Do not infer USD from '$'.
const words = ["zero", "one", "two", "three", "four", "five", "six", "seven", "eight", "nine", "ten", "eleven", "twelve"];
export function profitTarget(statement: string) {
  const text = unquotedInstruction(statement).trim().replace(/\s+/g, " ");
  // Both amount-first and metric-first mandates share one decimal grammar.
  // Parse a copy only. The original Work instruction remains the obligation.
  const metric = "(?:additional|incremental) net profit";
  const amount = /(?:(USD|CAD|AUD|EUR|GBP) ?|\$)((?:\d{1,3}(?:,\d{3}){1,4}|\d{1,15})(?:\.\d{1,2})?)\s*(k|m|b|t|thousand|million|billion|trillion)?\b/.source;
  const match = new RegExp("^(?:please )?(?:generate|earn|achieve|deliver|produce|target|pursue|reach) (?:an? )?" +
    amount + "(?: in)? " + metric + "\\b", "i").exec(text) ??
    new RegExp("^(?:please )?(?:increase|grow|raise|improve) " + metric + " by " + amount + "(?= |[.!?]?$)", "i").exec(text);
  // Keep the narrow eligibility grammar for this two-decimal planner.
  // Resolve the value from the whole instruction, including contradictions.
  if (!match) return null;
  const { target, currency } = readMandateAmount(text);
  if (!target || (currency && !["USD", "CAD", "AUD", "EUR", "GBP"].includes(currency))) return null;
  const [whole, fraction = ""] = target.split(".");
  if (fraction.length > 2) return null;
  const minor = BigInt(whole!) * 100n + BigInt(fraction.padEnd(2, "0"));
  const rolling = /\b(?:over|during|for|in|within) (?:the )?next ([a-z]+|\d{1,3}) months?\b/i.exec(text)?.[1]?.toLowerCase();
  const count = rolling && (/^\d+$/.test(rolling) ? Number(rolling) : words.indexOf(rolling));
  const fiscal = /\bnext (?:financial|fiscal) year\b/i.test(text);
  return { statement, metric: "INCREMENTAL_NET_PROFIT_AFTER_ALL_COSTS" as const, targetMinor: minor.toString(),
    currency, portfolio: /\bportfolio\b/i.test(text),
    period: count && count > 0 && !fiscal ? { kind: "rolling" as const, months: count }
      : fiscal && !rolling ? { kind: "next_fiscal" as const } : { kind: "unresolved" as const } };
}
export type ProfitTarget = NonNullable<ReturnType<typeof profitTarget>>;
export function rollingEnd(target: ProfitTarget, acceptedAt: Date) {
  if (target.period.kind !== "rolling") return;
  const end = new Date(acceptedAt);
  end.setUTCDate(1);
  end.setUTCMonth(end.getUTCMonth() + target.period.months);
  const last = new Date(end);
  last.setUTCMonth(end.getUTCMonth() + 1, 0);
  end.setUTCDate(Math.min(acceptedAt.getUTCDate(), last.getUTCDate()));
  return end;
}

const money = z.string().regex(/^(0|[1-9]\d{0,26})$/);
const id = z.string().regex(/^[A-Za-z0-9_-]{1,64}$/);
const instant = z.string().datetime({ offset: true });
// A current operating profile can narrow planning. It cannot grant authority,
// validate an external effect, or turn forecasts into recognized value.
export const ProfitBasis = z.object({
  schema: z.literal("finnor.profit-planning.v1"), ownerId: z.uuid(), expiresAt: instant, asOf: instant,
  mandateId: z.string().min(1).max(512).nullable(), reportingEntityId: id, scope: z.enum(["portfolio", "entity"]),
  currency: z.string().regex(/^[A-Z]{3}$/), nextFiscalYear: z.object({ start: instant, end: instant }).strict().nullable(),
  baselineNetProfitMinor: z.string().regex(/^-?\d{1,26}$/), comparator: z.literal("MATCHED_BUSINESS_AS_USUAL"),
  incrementalCosts: z.literal("ALL_INCLUDING_PROGRAMME_AND_REVERSALS"),
  cashMinor: money, liquidityFloorMinor: money, commitments: z.array(z.object({ dueAt: instant, amountMinor: money }).strict()).max(128),
  approvalLimitMinor: money, reservedDecisions: z.array(id).max(64),
  // Optional source facts for a read-only investigation. Its result can
  // never be added to the baseline or substituted for attribution evidence.
  opportunity: DecisionFacts.optional(),
  // Each alternative is a whole feasible programme, never an additive child result.
  alternatives: z.array(z.object({ id, additionalEarningsMinor: money, incrementalCostMinor: money,
    peakCashRequiredMinor: money, decision: id }).strict()).max(32),
  investigations: z.array(z.object({ id, costMicros: z.number().int().nonnegative().safe(),
    root: z.object({ entityType: z.enum(["pe_fund", "external_organization", "pe_deal"]), entityId: z.uuid() }).strict(),
    constraint: z.enum(["liquidity", "authority", "opportunity_set"]) }).strict()).max(16),
}).strict().refine(basis => [basis.investigations, basis.alternatives].every(items =>
  new Set(items.map(item => item.id)).size === items.length), "Duplicate programme or investigation identifier");
export type ProfitBasis = z.infer<typeof ProfitBasis>;

export function compareProgrammes(target: ProfitTarget, basis: ProfitBasis) {
  const reserve = basis.commitments.reduce((total, c) => total + BigInt(c.amountMinor), BigInt(basis.liquidityFloorMinor));
  const available = BigInt(basis.cashMinor) - reserve;
  let best = 0n, bestId: string | null = null, excluded = 0n;
  let constraint: "liquidity" | "authority" | "opportunity_set" = available < 0n ? "liquidity" : "opportunity_set";
  for (const option of basis.alternatives) {
    const net = BigInt(option.additionalEarningsMinor) - BigInt(option.incrementalCostMinor);
    const peak = BigInt(option.peakCashRequiredMinor);
    const blocked = peak > available ? "liquidity" :
      peak > BigInt(basis.approvalLimitMinor) || BigInt(option.incrementalCostMinor) > BigInt(basis.approvalLimitMinor) || basis.reservedDecisions.includes(option.decision) ? "authority" : null;
    if (blocked && net > excluded) { excluded = net; constraint = blocked; }
    if (!blocked && net > best) { best = net; bestId = option.id; }
  }
  const gap = BigInt(target.targetMinor) - best;
  return { bestId, projectedNetMinor: best.toString(), projectedGapMinor: (gap > 0n ? gap : 0n).toString(),
    bindingConstraint: excluded > best || available < 0n ? constraint : "opportunity_set" as const,
    recognizedProfitMinor: null, proof: "PROJECTION_ONLY" as const };
}

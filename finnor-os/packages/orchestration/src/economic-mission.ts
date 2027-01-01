import type { EconomicCommitment } from "@finnor/memory";
import type { ObjectiveSuccessCondition } from "@finnor/shared-types";
import { unquotedInstruction } from "./conversation-intent";
import { addMonths, readMandateAmount, readMandateHorizon } from "./mandate-intake";

function period(text: string, accepted: Date): EconomicCommitment["period"] {
  const { horizon, months } = readMandateHorizon(text);
  if (horizon === "rolling_months" && months) {
    return { kind: "rolling_months", start: accepted.toISOString(), endExclusive: addMonths(accepted, months).toISOString() };
  }
  return { kind: horizon === "next_fiscal_year" ? "next_financial_year" : "unresolved", start: null, endExclusive: null };
}

function acceptsDelegation(text: string, money: ReturnType<typeof readMandateAmount>) {
  if (/^(?:please\s+)?(?:generate|produce|make|deliver|add)\s+(?:(?:an?|the|our|my)\s+)?(?:chart|model|report|forecast|projection|graph|summary|analysis|slide|table|plan|estimate|presentation)\b/i.test(text)) return false;
  if (/^(?:please\s+)?make\s+.{0,60}\b(?:payment|transfer|offer|investment|deposit)\b/i.test(text)) return false;
  return /^(?:(?:please|can you|could you|i want you to)\s+)*(?:generate|achieve|earn|pursue|target|increase|deliver|grow|add|make|reach|produce)\b/i.test(text)
    && (/\bnet profits?\b|\d+\s*(?:×|x\b)\s*(?:ambition|goal|target|improvement|growth|$)/i.test(text) ||
      (money.mentioned && (/\b(?:ambition|goal|target)\b/i.test(text) || Boolean(money.scaled && money.atEnd))));
}

export function isEconomicDelegation(input: string) {
  const text = unquotedInstruction(input).trim().replace(/\s+/g, " ");
  return acceptsDelegation(text, readMandateAmount(text));
}

/** Describe the mandate, never a realization. No reporting basis is inferred
 * from an incidental selected deal, a currency symbol or an LLM memory. */
export function economicCommitment(input: string, accepted: Date): EconomicCommitment | undefined {
  const text = unquotedInstruction(input).trim().replace(/\s+/g, " ");
  const money = readMandateAmount(text);
  if (!acceptsDelegation(text, money)) return;
  // Keep the modifier when the amount separates it from the metric.
  const metric = !/\boperating profits?\b/i.test(text) &&
    (money.qualifiesNetProfit || /\b(?:additional|incremental|extra)\s+net profits?\b|\b(?:increase|grow|add)\b.*\bnet profits?\b/i.test(text))
    ? "incremental_net_profit" as const : null;
  const target = money.target;
  const multiplier = /\b([1-9]\d*(?:\.\d+)?)\s*(?:×|x\b)/i.exec(text)?.[1] ?? null;
  const window = period(text, accepted);
  return { metric, target, multiplier, currency: money.currency, period: window,
    proof: "unavailable", unprovenTarget: target, executionAuthorityGranted: false,
    missingBasis: [...(!metric ? ["metric"] : []), ...(!target && !multiplier ? ["target"] : []),
      ...(!window.start ? [window.kind === "next_financial_year" ? "fiscal_calendar" : "period"] : []),
      ...(!money.currency ? ["reporting_currency"] : []), "reporting_perimeter", "matched_baseline", "comparator",
      "incremental_costs", "liquidity_floor", "dated_commitments", "approval_limits", "reserved_decisions"] };
}

const profitGate = "Require independently attributable incremental net profit for the accepted perimeter and period against the declared matched baseline and comparator, net of incremental costs and reversals. Verify liquidity, obligations and authority. A child result, signed contract, posted credit, financing inflow, collection or projection cannot establish profit. For an ambition, first declare its metric and matched baseline.";

export function isProfitGate(criterion: ObjectiveSuccessCondition["criteria"][number]) {
  return criterion.kind === "manual_verification" && criterion.reason === profitGate;
}

/** No child, read or effect proof can discharge a portfolio-level mandate.
 * Only a separately verified outcome can replace this unresolved criterion. */
export function guardEconomicSuccess(input: string, condition: ObjectiveSuccessCondition, prior?: ObjectiveSuccessCondition): ObjectiveSuccessCondition {
  const guarded = (value?: ObjectiveSuccessCondition) => value?.criteria.some(isProfitGate);
  if (guarded(condition) || (!isEconomicDelegation(input) && !guarded(prior))) return condition;
  return { ...condition, criteria: [...condition.criteria, { kind: "manual_verification", reason: profitGate }] };
}

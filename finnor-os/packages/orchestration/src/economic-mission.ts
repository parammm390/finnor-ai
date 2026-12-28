import type { EconomicCommitment } from "@finnor/memory";
import type { ObjectiveSuccessCondition } from "@finnor/shared-types";
import { unquotedInstruction } from "./conversation-intent";

const words = ["one", "two", "three", "four", "five", "six", "seven", "eight", "nine", "ten", "eleven", "twelve"];
const scales: Record<string, number> = { k: 3, thousand: 3, m: 6, million: 6, b: 9, billion: 9, t: 12, trillion: 12 };

function monetaryTarget(text: string) {
  const amounts = [...text.matchAll(/(\$|€|£|\b(?:USD|EUR|GBP|CAD|AUD|NZD|JPY|CHF)\b)\s*(\d{1,30}(?:,\d{3})*(?:\.\d{1,12})?)\s*(thousand|million|billion|trillion|[kmbt])?\b/gi)];
  if (amounts.length !== 1) return null;
  const [, mark, number, scale] = amounts[0]!;
  const [whole, decimal = ""] = number!.replaceAll(",", "").split(".");
  const places = scales[scale?.toLowerCase() ?? ""] ?? 0;
  const units = BigInt(whole! + decimal.padEnd(places, "0")).toString();
  const fraction = decimal.slice(places).replace(/0+$/, "");
  return { amount: units + (fraction ? "." + fraction : ""), currency: mark === "$" ? null : mark === "€" ? "EUR" : mark === "£" ? "GBP" : mark!.toUpperCase() };
}

function period(text: string, accepted: Date): EconomicCommitment["period"] {
  const durations = [...text.matchAll(/\b(?:next|coming|over|for|within)\s+([a-z]+|[1-9]\d{0,2})[ -]months?\b/gi)];
  const fiscal = /\bnext (?:financial|fiscal) year\b/i.test(text);
  const unit = durations[0]?.[1]?.toLowerCase() ?? "";
  const months = Number(unit) || words.indexOf(unit) + 1;
  if (!fiscal && durations.length === 1 && months > 0) {
    const end = new Date(accepted);
    end.setUTCDate(1);
    end.setUTCMonth(end.getUTCMonth() + months + 1, 0);
    end.setUTCDate(Math.min(accepted.getUTCDate(), end.getUTCDate()));
    return { kind: "rolling_months", start: accepted.toISOString(), endExclusive: end.toISOString() };
  }
  return { kind: fiscal && !durations.length ? "next_financial_year" : "unresolved", start: null, endExclusive: null };
}

export function isEconomicDelegation(input: string) {
  const text = unquotedInstruction(input).trim();
  if (/^(?:please\s+)?(?:generate|produce|make|deliver|add)\s+(?:(?:an?|the|our|my)\s+)?(?:chart|model|report|forecast|projection|graph|summary|analysis|slide|table|plan|estimate|presentation)\b/i.test(text)) return false;
  if (/^(?:please\s+)?make\s+.{0,60}\b(?:payment|transfer|offer|investment|deposit)\b/i.test(text)) return false;
  return /^(?:(?:please|can you|could you|i want you to)\s+)*(?:generate|achieve|earn|pursue|target|increase|deliver|grow|add|make|reach|produce)\b/i.test(text)
    && /\bnet profit\b|\b(?:thousand|million|billion|trillion)[- ]dollar (?:ambition|goal|target)\b|\d+\s*(?:×|x\b)\s*(?:ambition|goal|target|improvement|growth|$)|\b(?:goal|ambition|target)\b.*\$\d|\$\d[\d.,]*\s*(?:[kmbt]|thousand|million|billion|trillion)\b(?:\s+(?:ambition|goal|target)|[.!]?$)/i.test(text);
}

/** Describe the mandate, never a realization. No reporting basis is inferred
 * from an incidental selected deal, a currency symbol or an LLM memory. */
export function economicCommitment(input: string, accepted: Date): EconomicCommitment | undefined {
  if (!isEconomicDelegation(input)) return;
  const text = unquotedInstruction(input).replace(/\s+/g, " ");
  const money = monetaryTarget(text);
  // Keep the modifier when the amount separates it from the metric.
  const qualified = money && /\b(?:additional|incremental|extra)\s+(?:[$€£]|[A-Z]{3}\s+)\s*[\d,.]+\s*(?:thousand|million|billion|trillion|[kmbt])?\s+(?:in\s+)?net profit\b/i.test(text);
  const metric = qualified || /\b(?:additional|incremental|extra)\s+net profit\b|\b(?:increase|grow|add)\b.*\bnet profit\b/i.test(text)
    ? "incremental_net_profit" as const : null;
  const scale = /\b(?:a |one )?(thousand|million|billion|trillion)[- ]dollar\b/i.exec(text)?.[1];
  const target = money?.amount ?? (scale && !/\d/.test(text) ? "1" + "0".repeat(scales[scale.toLowerCase()]!) : null);
  const multiplier = /\b([1-9]\d*(?:\.\d+)?)\s*(?:×|x\b)/i.exec(text)?.[1] ?? null;
  const window = period(text, accepted);
  return { metric, target, multiplier, currency: money?.currency ?? null, period: window,
    proof: "unavailable", unprovenTarget: target, executionAuthorityGranted: false,
    missingBasis: [...(!metric ? ["metric"] : []), ...(!target && !multiplier ? ["target"] : []),
      ...(!window.start ? [window.kind === "next_financial_year" ? "fiscal_calendar" : "period"] : []),
      ...(!money?.currency ? ["reporting_currency"] : []), "reporting_perimeter", "matched_baseline", "comparator",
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

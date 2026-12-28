import type { admitMissionCompute } from "@finnor/orchestration";

type Quote = ReturnType<typeof admitMissionCompute>;
function amount(value: Quote["fallback"]["value"]) {
  const [whole, fraction] = value.display.replace(/^-/, "").split(".");
  const sign = value.display.startsWith("-") ? "−" : "";
  const currency = value.unit === "USD" ? "$" : value.unit + " ";
  const exact = (10n ** 12n) % BigInt(value.denominator) === 0n;
  return (exact ? "" : "≈") + sign + currency + BigInt(whole!).toLocaleString("en-US")
    + (fraction ? "." + fraction : "");
}
const label = (v: string) => v.replace(/[\p{Cc}\p{Cf}]/gu, "").slice(0,80);
const period = (v: string) => label(v).replace(/^d(\d+)$/i, "day $1");
function assignment(plan: Quote["fallback"]) {
  const schedule = plan.selected.map(x => label(x.opportunity) + " on " + period(x.period)).join(", ") || "decline";
  return schedule + (plan.backup.length ? " with backup on " + plan.backup.map(period).join(", ") : " without backup");
}
function percentage(probability: string) {
  const [whole, fraction = ""] = probability.split(".");
  const scale = 10n ** BigInt(fraction.length);
  const p = BigInt(whole! + fraction) * 100n;
  const extra = (p % scale).toString().padStart(fraction.length,"0").replace(/0+$/, "");
  return String(p / scale) + (extra ? "." + extra : "") + "%";
}

/** Keep the exact branch receipts in the structured response and render the
 * decisive comparison in the same owner conversation. */
export function missionSummary(q: Quote): string {
  const { fallback } = q;
  const focus = q.permissionFor ?? q.selected ?? q.strongestRejected;
  const quote = q.estimates.find(r => r.id === focus);
  const message = [
    Object.hasOwn(q.parent.evidenceVersions,"development") ? "Development scenario." : "Conditional estimate.",
    "The best option now is " + assignment(fallback) + " for " + amount(fallback.value) + ".",
  ];
  if (quote?.marginal && quote.gross && quote.expected && quote.totalCost) {
    const method = label(quote.kind.replaceAll("_", " "));
    message.push(q.permissionFor ? "The " + method + " needs permission before proceeding."
      : q.selected ? "The " + method + " is worth pursuing." : "Keep the current option and skip the " + method + ".");
    message.push("The information is worth " + amount(quote.gross) + " before " + amount(quote.totalCost)
      + " in costs. Expected value after costs is " + amount(quote.expected) + ", a change of " + amount(quote.marginal) + ".");
    if (quote.branches.length <= 4) message.push(...quote.branches.map(b =>
      "If the outcome is “" + label(b.observation) + "” (" + percentage(b.probability!) + "), "
        + assignment(b.choice) + " yields " + amount(b.choice.value) + " before costs."));
    if (BigInt(quote.marginal.numerator) > 0n) message.push("Keep the fallback if additional waiting loss reaches "
      + amount(quote.marginal) + ".");
    if (quote.breakEven) {
      const p = quote.breakEven.probability;
      if (BigInt(p.numerator) >= 0n && BigInt(p.numerator) < BigInt(p.denominator))
        message.push("The probability of “" + label(quote.breakEven.observation) + "” must exceed "
          + p.numerator + "/" + p.denominator + " to improve on the fallback.");
    }
    if (quote.downside && BigInt(quote.downside.numerator) < 0n) message.push("Worst change is " + amount(quote.downside) + ".");
  } else {
    message.push("Retain the current option. No additional investigation has a demonstrated positive net value.");
  }
  if (!q.modelRequired) message.push("No additional model call is needed.");
  message.push("Verified cash is unknown. This estimate grants no spending or contact authority.");
  return message.join(" ");
}

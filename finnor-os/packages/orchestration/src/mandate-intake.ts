import { isSuppliedEdit, unquotedInstruction } from "./conversation-intent";
import { MandateIntent, type Intent, type ReportingBasis } from "../../shared-types/src/mandate-v1";

// Same 12 decimal places as the field ledger. Do not price a large portfolio
// using binary floats or lose the cost of a small reversal in the target.
const unit = 10n ** 12n;
export function fixed(amount: string) {
  const [whole, part = ""] = amount.replace(/^-/, "").split(".");
  return (amount.startsWith("-") ? -1n : 1n) * (BigInt(whole!) * unit + BigInt(part.padEnd(12, "0")));
}
export function decimal(n: bigint) {
  const magnitude = n < 0n ? -n : n;
  const tail = (magnitude % unit).toString().padStart(12, "0").replace(/0+$/, "");
  return (n < 0n ? "-" : "") + (magnitude / unit).toString() + (tail ? "." + tail : "");
}

const scales: Record<string, bigint> = { k: 1000n, thousand: 1000n, m: 1000000n, million: 1000000n,
  b: 1000000000n, bn: 1000000000n, billion: 1000000000n, t: 1000000000000n, trillion: 1000000000000n };
const words = "zero one two three four five six seven eight nine ten eleven twelve".split(" ");

export function economicIntent(instruction: string): Intent | null {
  if (isSuppliedEdit(instruction)) return null;
  const text = unquotedInstruction(instruction).trim().replace(/\s+/g, " ");
  const profit = /\b(net|operating) profits?\b/i.exec(text);
  const ambition = /\b(?:ambition|aspiration|target|goal)\b/i.test(text);
  const multiple = /\b(\d+(?:\.\d+)?)\s*[x×](?!\w)/i.exec(text);
  const money = [...text.matchAll(/(?:\$|\b(USD|EUR|GBP|CAD|AUD|JPY|INR|CHF)\s*)(\d{1,3}(?:,\d{3})+|\d+)(\.\d{1,12})?(?![.,]\d)\s*(thousand|million|billion|trillion|bn|[kmbt])?\b/gi)];
  const spelled = /\b(?:a |one |the )?(million|billion|trillion)[- ]dollar\b/i.exec(text);
  if (!profit && !(ambition && (money.length || spelled || multiple))) return null;
  if (/^(?:do not|don't|never|what|why|explain|estimate|calculate|compare|forecast|model|report|inspect|read|show|how|is|would|summari[sz]e)\b/i.test(text)) return null;
  if (!/^(?:(?:please|can you|could you|i want you to|we need to) )*(?:generate|earn|increase|ensure|grow|create|deliver|achieve|pursue|make|produce|add|drive|target|maximize|raise|reach|realize|secure|improve|obtain|boost|build|\$\d|USD\s*\d)/i.test(text) && !ambition) return null;
  if (!money.length && !multiple && !spelled && !/\b(?:additional|attributable|incremental)\b/i.test(text)) return null;
  const match = money.length === 1 && !spelled && !/[-−]\s*$/.test(text.slice(0, money[0]!.index)) ? money[0] : null;
  const target = match ? decimal(fixed(match[2]!.replaceAll(",", "") + (match[3] ?? "")) *
    (scales[match[4]?.toLowerCase() ?? ""] ?? 1n))
    : !money.length && spelled ? scales[spelled[1]!.toLowerCase()]!.toString() : null;
  const fiscal = /\bnext (?:financial|fiscal) year\b/i.test(text);
  const relative = /\b(?:next|coming) (\d+|one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve)[ -](months?|years?)\b/i.exec(text);
  const count = relative ? Number(relative[1]) || words.indexOf(relative[1]!.toLowerCase()) : 0;
  const months = count * (/year/i.test(relative?.[2] ?? "") ? 12 : 1);
  const rolling = !fiscal && months > 0 && months <= 120;
  return MandateIntent.parse({
    metric: !profit ? "unspecified" : profit[1]!.toLowerCase() === "net" ? "incremental_net_profit" : "incremental_operating_profit",
    currency: match?.[1]?.toUpperCase() ?? null,
    target: target && target !== "0" && target.length <= 48 ? target : null,
    multiple: multiple && multiple[1]!.length <= 48 && /^\d+(?:\.\d{1,12})?$/.test(multiple[1]!) &&
      /[1-9]/.test(multiple[1]!) ? multiple[1] : null,
    horizon: fiscal && !relative ? "next_fiscal_year" : rolling ? "rolling_months" : "unspecified",
    months: rolling ? months : null,
  });
}

export function addMonths(date: Date, months: number) {
  const result = new Date(date);
  result.setUTCMonth(result.getUTCMonth() + months, 1);
  const end = new Date(result);
  end.setUTCMonth(result.getUTCMonth() + 1, 0);
  result.setUTCDate(Math.min(date.getUTCDate(), end.getUTCDate()));
  return result;
}

export function resolvePeriod(intent: Intent, acceptedAt: Date, fiscalYears?: ReportingBasis["fiscalYears"]) {
  if (intent.horizon === "rolling_months" && intent.months)
    return { startAt: acceptedAt.toISOString(), endAt: addMonths(acceptedAt, intent.months).toISOString() };
  if (intent.horizon !== "next_fiscal_year" || !fiscalYears) return null;
  const years = [...fiscalYears].sort((a, b) => Date.parse(a.startAt) - Date.parse(b.startAt));
  const index = years.findIndex(y => Date.parse(y.startAt) <= +acceptedAt && +acceptedAt < Date.parse(y.endAt));
  if (index < 0 || years.some((y, i) => i > 0 && Date.parse(years[i - 1]!.endAt) !== Date.parse(y.startAt))) return null;
  return years[index + 1] ?? null;
}

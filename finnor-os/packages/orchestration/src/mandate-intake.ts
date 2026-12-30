import { isSuppliedEdit, unquotedInstruction } from "./conversation-intent";
import { deliveryProof, MandateIntent, type Intent, type ReportingBasis } from "../../shared-types/src/mandate-v1";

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

// These missing closing observations do not prevent a scoped investigation.
export const proofDuties = {
  deliveries: deliveryProof,
  collections: "independently verified cash collections from the bank and ledger",
  incremental: "incremental cash against the registered ledger baseline",
  liquidity: "dated ledger proof of unrestricted cash through settlement",
  obligations: "independent finance and performance review of outstanding obligations",
};

// A waiver names a particular proof. Match only a known object with
// explicit boundaries. Never let a negated verb turn off a whole clause.
// The immutable instruction remains the source for future interpretations.
const waiverObject = [
  /(?:(?:a|an|the|our|any|some) )?/.source,
  /(?:(?:positive|incremental|additional|new|net|actual|independent|extra|further|advance|upfront|initial|immediate|minimum|bank|gross|separate|verified|direct) ){0,4}/.source,
  /(?:cash (?:collections?|verification|received|collected|floor|reserves?|balances?|buffers?|deposits?|receipts?)|verification of cash|collections?|receipts?|remittances?|deposits?|payments?|cash|liquidity|solvency)/.source,
  /(?: (?:targets?|goals?|objectives?|thresholds?|requirements?|tests?))?/.source,
].join("");
const knownWaiver = new RegExp("^" + waiverObject + "$");
const optionalWaiver = new RegExp(/\b/.source + waiverObject +
  / (?:is |are )?(?:optional|unnecessary|not (?:required|necessary|needed))\b/.source, "g");
const absentTarget = new RegExp(/\bno /.source + waiverObject +
  / (?:(?:is|are) )?(?:required|needed|necessary)\b/.source, "g");

// A receipt can be measured at zero. A stated lower bound is different.
// Read both subject-first and amount-first forms without treating a bank
// balance, a positive profit or a bare reporting request as a cash target.
const amountSubject = /\b(?:cash(?: (?:receipts?|collections?|received|collected))?|collections?|receipts?|remittances?|payments? received|bank deposits?|funds received|money received)/.source;
const positivePredicate = / (?:(?:always|be|remain|stay|strictly|turn|kept) ){0,4}(?:positive|(?:exceed|above|over|greater than|more than) (?:zero|0(?![.\d])))\b/.source;
const mandatoryAmount = new RegExp(amountSubject +
  / (?:must|shall|needs? to|has to|have to|(?:is|are) required to)/.source + positivePredicate);
const optionalAmount = new RegExp(amountSubject +
  / (?:needs? not|needn't|(?:does|do) not (?:have|need) to|(?:is|are) not required to)/.source + positivePredicate, "g");
const forbiddenAmount = new RegExp(amountSubject + / (?:must|shall) not/.source + positivePredicate, "g");

// Find the end of the negative instruction independently of which nouns
// the reader understands. The next predicate may be a separate obligation.
const negativeProof = [
  /\b(?:do not|don't|never) (?:require|verify|check|measure|need)\b/.source,
  /(.*?)/.source,
  /(?=$|[,.:]| (?:while|and|with|without|as|when|although|even|though|unless|provided|if|but|yet|because|so|however|whereas|despite|instead|still|then|except|plus|must|shall|always|continue|ensure|maintain|keep|stay|remain|meet|honou?r|preserve|protect|reconcile|verify|check|measure|require|pay|confirm|obtain|comply|satisfy|prove)\b)/.source,
].join("");
function scopeCashWaivers(input: string) {
  let unresolved = false;
  const clause = input.replace(optionalAmount, " ").replace(absentTarget, " ")
    .replace(forbiddenAmount, () => {
      // An upper bound needs a different proof from a lower bound.
      unresolved = true;
      return " ";
    }).replace(new RegExp(negativeProof, "g"), (_, object: string) => {
      // Never present a negated amount to the positive target reader.
      // An unrecognized object still requires review before settlement.
      if (!knownWaiver.test(object.trim())) unresolved = true;
      return " ";
    }).replace(optionalWaiver, " ").trim();
  return { clause, unresolved };
}

// This exception affects only the interpretation of a *new* instruction.
// It never clears a previous restriction. In particular, "do not verify"
// can prohibit a read, even if settlement no longer needs that evidence.
const proofException = new RegExp(/\b(?:do not|don't) (?:require|need) /.source + waiverObject + /\b/.source);
const continuingDuty = [
  /(?:(?:we|you|the company|the business|it) )?(?:(?:must|shall|still|always|also) ){0,2}/.source,
  "(?:" + /(?:remain|stay|remaining|staying|be) (?:solvent|financially stable)|keep(?:ing)? (?:us|the business|the company|it) solvent/.source + "|",
  /(?:maintain|maintaining|preserve|preserving|protect|protecting|ensure|ensuring|keep|keeping) (?:our |the )?(?:liquidity|solvency|financial stability|cash (?:reserves?|buffers?|balances?|floor))/.source + "|",
  /(?:meet|honou?r|uphold|satisfy|fulfill?) (?:all |our |existing ){0,2}(?:obligations?|commitments?|covenants?)/.source + ")",
].join("");
const link = /(?:, ?|,? (?:and|but|while|while we|although|though|even if|even though|provided|provided that|yet|with) )/.source;
const dutyAndWaiver = new RegExp("^(?:" + continuingDuty + link +
  "(?:we |you )?waiver|waiver" + link + continuingDuty + ")$");

export function onlyProofException(input: string) {
  const text = input.toLowerCase().replace(/’/g, "'").trim().replace(/\s+/g, " ").replace(/^please /, "");
  const match = proofException.exec(text);
  if (!match || !/\b(?:cash|collections?|receipts?)\b/.test(match[0])) return false;
  const rest = text.replace(proofException, "waiver");
  return rest === "waiver" || dutyAndWaiver.test(rest);
}

// For collected cash the settlement test already compares the lower
// amount with later refunds. Keep a recognized placement of this same
// qualifier from interrupting the financial subject and predicate.
const refundQualifier = /\b(?:net of|after(?: deducting| subtracting| accounting for)?) (?:(?:all|later|any|subsequent|customer) ){0,3}refunds?\b/.source;
const refundPlacement = new RegExp(
  "\\( *" + refundQualifier + " *\\)|, *" + refundQualifier + " *,|" + refundQualifier, "g");
const interruptedCondition = new RegExp(amountSubject +
  /[^;!.?]{0,150}\b(?:must|shall|has to|have to|needs? to)\b[^;!.?]{0,100}\b(?:positive|exceed|greater than|above)\b/.source);

// Keep proof of collection separate from the amount of profit. A request to
// measure cash can be met by an independently established zero. A request to
// collect cash cannot. Re-read old mandates from their immutable wording.
export function economicRequirements(wording: string): NonNullable<Intent["requirements"]> {
  const text = unquotedInstruction(wording).toLowerCase().replace(/’/g, "'").replace(/\s+/g, " ")
    .replace(/\b(?:bank credits?|funds credited|settled funds|cleared funds|bank deposits?|payments? received|money received|funds received|remittances?)\b/g, "cash received");
  // A negative cash target can coexist with a duty to verify cash.
  // Scope waivers to one clause and preserve separate affirmative duties.
  const clauses = text.split(/(?<!\d)\.|\.(?!\d)|[;!?]|,?\s+(?:but|yet|however)\s+|,?\s+and\s+(?=(?:independently |also )?(?:verify|obtain|ensure|confirm|require|collect|protect|preserve|comply|honou?r)\b)/);
  let collections = false, positive = false, incremental = false, liquidity = false, obligations = false;
  let unbound = false;
  for (const input of clauses) {
    const { clause, unresolved } = scopeCashWaivers(
      input.replace(refundPlacement, " ").replace(/\s+/g, " ").trim());
    unbound ||= unresolved;
    const money = /\b(?:cash|collections?|receipts?)\b/.test(clause);
    const check = /\b(?:verif\w*|proof|prove|confirm\w*|evidence|reconcil\w*|audit\w*|certif\w*|measure\w*|report|show|demonstrate|substantiate|validate|track|document|independent\w*|received|collect\w*|reali[sz]ed|require\w*)\b/.test(clause);
    const liquid = /\b(?:liquidity|solvency|solvent|financial stability|financially stable|cash (?:floor|reserves?|balances?|buffers?)|meet payroll|pay debts as they fall due)\b/.test(clause);
    const duty = /\b(?:obligations?|commitments?|covenants?|liabilities|undertakings?|warrant(?:y|ies)|guarantees?|service levels?|meet payroll|pay debts as they fall due)\b/.test(clause);
    const conditional = /\b(?:until|unless|only (?:after|if|when|once|upon)|before (?:closure|closing|completion|finishing|marking)|conditional on|subject to|provided that|must also|(?:complete|finish|close|done) (?:when|once|after|requires|upon))\b/.test(clause);
    liquidity ||= liquid;
    obligations ||= duty;
    // A percentage needs a denominator. A cash-flow condition needs
    // outflows too. A collections read, even a positive one, proves
    // neither. Separate qualifications even within a profit sentence.
    const parts = clause.split(/\s+(?:with|while|plus|and|subject to|provided that)\s+|,\s+/);
    if (parts.some(part =>
        /\b(?:cash|cashflows?|receipts?|collections?|invoices?|payments?)\b/.test(part) &&
        (/(?:\d\s*%|\b(?:percent(?:age)?|per cent|ratio|fraction|majority|half|in full|fully)\b)/.test(part) ||
          /\b(?:cash[ -]?flows?|cash conversion|free cash|cash generation|cash burn)\b/.test(part) ||
          (!/\bprofits?\b/.test(part) &&
            /\b(?:at least|no less than|as much as|equal to|greater than the|exceeds? the)\b/.test(part))))) unbound = true;
    const requiresPositive = mandatoryAmount.test(clause);
    if (!requiresPositive && interruptedCondition.test(clause)) unbound = true;
    if (requiresPositive || (money && (check || conditional) && (!liquid || /\b(?:collected|received|reali[sz]ed|collections?|receipts?|remittances?|credited|settled|cleared)\b/.test(clause)))) {
      const causal = /\b(?:incremental|additional|attributable) (?:net )?(?:cash|collections?|receipts?)\b/.test(clause);
      incremental ||= causal;
      collections ||= !causal || /\b(?:cash collected|collected cash|receipts?)\b/.test(clause);
      if (/\b(?:exceed(?:s|ing)?|above|over|greater than|more than) (?:zero|0)\b/.test(clause)) positive = true;
      // A numeric or comparative floor above simple positivity needs
      // independent proof even if the same clause mentions a profit goal.
      if (/\b(?:at least|no less than|as much as|equal to|in full|fully|exceeds? the|greater than the)\b/.test(clause) &&
          !/\b(?:net|operating) profits?\b/.test(clause)) unbound = true;
      positive ||= requiresPositive || /\b(?:positive|nonzero|non-zero|collect|receive|paid|(?:has been|is|was|must be) (?:collected|received)|cash comes in)\b/.test(clause);
    }
    // Unsupported qualifiers must never silently disappear into a net-profit
    // target or into a weaker requirement to measure cash.
    if ((!money && !liquid && !duty && !/\b(?:profit|cost|authority|budget|decisions?)\b/.test(clause) &&
          /\b(?:require[ds]?|must|verify|ensure|prove|obtain|compulsory|mandatory)\b/.test(clause)) ||
        (conditional && !money && !liquid && !duty) ||
        (conditional && /\b(?:and|or)\b/.test(clause.split(/until|unless|only (?:after|if|when|once)/).at(-1)!)) ||
        (money && /\b(?:in full|fully|at least|more than|no less than|all (?:cash|invoices|receipts))\b|\d+\s*%/.test(clause) && !/\bprofits?\b/.test(clause)) ||
        /\b(?:sign[- ]?off|approv\w*|warrant\w*|acceptance|quality|delivery|consent|certificat\w*|board resolution)\b/.test(clause) &&
          /\b(?:obtain|require\w*|ensure|verify|must|confirm|before|until|only|honou?r|uphold|fulfill?|meet|maintain|satisfy|secure)\b/.test(clause))
      unbound = true;
  }
  return { collections, positive, incremental, liquidity, obligations, unbound };
}

/** Single source for the monetary value of an unquoted, whitespace-normalized
 * instruction. Eligibility, authorization and posting remain separate checks. */
export function readMandateAmount(text: string) {
  // Normalize a trailing currency only when the amount is not already
  // prefixed. Keep the original wording as the authority for contradictions.
  const priced = text.replace(/(?<![\w.,$€£])(\d{1,3}(?:,\d{3})+|\d+)(\.\d{1,12})?(\s*(?:thousand|million|billion|trillion|bn|[kmbt]))?\s+(USD|EUR|GBP|CAD|AUD|JPY|INR|CHF|NZD|HKD|SGD)\b/gi,
    (raw, n, fraction, scale, code, offset) => /(?:[$€£]|\b(?:USD|EUR|GBP|CAD|AUD|JPY|INR|CHF|NZD|HKD|SGD))\s*$/i.test(text.slice(0, offset))
      ? raw : code + " " + n + (fraction ?? "") + (scale ?? ""));
  const money = [...priced.matchAll(/(?:(?:\b(USD|EUR|GBP|CAD|AUD|JPY|INR|CHF|NZD|HKD|SGD)\s*\$?)|[$€£])\s*(\d{1,3}(?:,\d{3})+|\d+)(\.\d{1,12})?(?![.,]\d)\s*(thousand|million|billion|trillion|bn|[kmbt])?\b/gi)];
  const spelled = /\b(?:a |one |the )?(million|billion|trillion)[- ]dollar\b/i.exec(text);
  const match = money.length === 1 && !spelled && !/[-−]\s*$/.test(priced.slice(0, money[0]!.index)) ? money[0] : null;
  const currencies = new Set([...text.matchAll(/\b(?:USD|EUR|GBP|CAD|AUD|JPY|INR|CHF|NZD|HKD|SGD)\b|€|£/gi)]
    .map(([symbol]) => symbol === "€" ? "EUR" : symbol === "£" ? "GBP" : symbol.toUpperCase()));
  for (const item of money) if (item[1]) currencies.add(item[1].toUpperCase());
  const currency = currencies.size === 1 ? [...currencies][0]! : null;
  const inconsistent = currencies.size > 1 || /\b(?:EUR|GBP|JPY|INR|CHF)\s*\$/i.test(text) || Boolean(text.includes("$") && currency && !["USD","CAD","AUD","NZD","HKD","SGD"].includes(currency));
  const target = inconsistent ? null : match ? decimal(fixed(match[2]!.replaceAll(",", "") + (match[3] ?? "")) *
    (scales[match[4]?.toLowerCase() ?? ""] ?? 1n))
    : !money.length && spelled ? scales[spelled[1]!.toLowerCase()]!.toString() : null;
  return {
    mentioned: Boolean(money.length || spelled),
    currency: inconsistent ? null : currency,
    target: target && target !== "0" && target.length <= 48 ? target : null,
  };
}

export function economicIntent(instruction: string): Intent | null {
  if (isSuppliedEdit(instruction)) return null;
  const text = unquotedInstruction(instruction).trim().replace(/\s+/g, " ");
  const profit = /\b(net|operating) profits?\b/i.exec(text);
  const ambition = /\b(?:ambition|aspiration|target|goal)\b/i.test(text);
  const multiple = /\b(\d+(?:\.\d+)?)\s*[x×](?!\w)/i.exec(text);
  const amount = readMandateAmount(text);
  if (!profit && !(ambition && (amount.mentioned || multiple))) return null;
  if (/^(?:do not|don't|never|what|why|explain|estimate|calculate|compare|forecast|model|report|inspect|read|show|how|is|would|summari[sz]e)\b/i.test(text)) return null;
  if (!/^(?:(?:please|can you|could you|i want you to|we need to) )*(?:generate|earn|increase|ensure|grow|create|deliver|achieve|pursue|make|produce|add|drive|target|maximize|raise|reach|realize|secure|improve|obtain|boost|build|\$\d|USD\s*\d)/i.test(text) && !ambition) return null;
  if (!amount.mentioned && !multiple && !/\b(?:additional|attributable|incremental)\b/i.test(text)) return null;
  const fiscal = /\bnext (?:financial|fiscal) year\b/i.test(text);
  const periods = [...text.matchAll(/\b(?:next|coming) (\d+|one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve)[ -](months?|years?)\b/gi)];
  const relative = periods[0];
  const count = relative ? Number(relative[1]) || words.indexOf(relative[1]!.toLowerCase()) : 0;
  const months = count * (/year/i.test(relative?.[2] ?? "") ? 12 : 1);
  const rolling = periods.length === 1 && !fiscal && months > 0 && months <= 120;
  return MandateIntent.parse({
    requirements: economicRequirements(instruction),
    metric: !profit ? "unspecified" : profit[1]!.toLowerCase() === "net" ? "incremental_net_profit" : "incremental_operating_profit",
    currency: amount.currency,
    target: amount.target,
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

import { isSuppliedEdit, unquotedInstruction } from "./conversation-intent";
import { deliveryProof, MandateIntent, type Intent, type ReportingBasis } from "../../shared-types/src/mandate-v1";
import type { MissionPolicyState } from "../../shared-types/src/mission-ports";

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

const scales = new Map(Object.entries({
  k: 10n ** 3n, thousand: 10n ** 3n,
  lakh: 10n ** 5n, lakhs: 10n ** 5n, lac: 10n ** 5n, lacs: 10n ** 5n,
  m: 10n ** 6n, million: 10n ** 6n, crore: 10n ** 7n, crores: 10n ** 7n, cr: 10n ** 7n,
  b: 10n ** 9n, bn: 10n ** 9n, billion: 10n ** 9n, t: 10n ** 12n, trillion: 10n ** 12n,
}));
const smallNumbers = "zero one two three four five six seven eight nine ten eleven twelve thirteen fourteen fifteen sixteen seventeen eighteen nineteen".split(" ");
const tens = new Map("twenty thirty forty fifty sixty seventy eighty ninety".split(" ").map((word, i) => [word, BigInt(i + 2) * 10n]));
const cardinals = new Map(smallNumbers.map((word, i) => [word, BigInt(i)]));
const wordScales = [...scales.keys()].filter(scale => scale.length > 2);
const scalePattern = [...scales.keys()].sort((a, b) => b.length - a.length).join("|");
const trailingScale = new RegExp("(?:\\d|[ -])(?:" + scalePattern + ")$", "i");
const codePattern = /\b(?:USD|EUR|GBP|INR|CAD|AUD|NZD|JPY|CHF|HKD|SGD)\b/.source;
const currencyPattern = codePattern + "|[$€£₹]";
const currencySymbols = new Map([["€", "EUR"], ["£", "GBP"], ["₹", "INR"]]);
const dollarCodes = new Set(["USD", "CAD", "AUD", "NZD", "HKD", "SGD"]);
const horizontalSpace = /[^\S\r\n]/.source;
const cardinalWord = "(?:" + [...cardinals.keys(), ...tens.keys(), "hundred", ...wordScales].join("|") + ")\\b";
const numberWords = "(?:(?:a|the)[ -]+(?=(?:hundred|" + wordScales.join("|") + ")\\b))?" +
  cardinalWord + "(?:[ -]+(?:and[ -]+)?" + cardinalWord + ")*";
const numericAmount = /\d+(?:(?:,[^\S\r\n]*|[^\S\r\n]+)\d+)*(?:\.\d+)?(?![.,][^\S\r\n]*\d)/.source;
const scaledAmount = numericAmount + horizontalSpace + "*(?:" + scalePattern + ")\\b";
const scaledSeparator = /[^\S\r\n]+(?:and[^\S\r\n]+)?(?=\d)/i;
const denomination = "(?:" + currencyPattern + ")";
const markers = "(?:" + denomination + horizontalSpace + "*)+";
const countedUnit = /^\s+(?:subscribers?|users?|customers?|units?|employees?|seats?|accounts?|orders?|transactions?|items?|people|visitors?|members?)\b/i;
const compoundEnd = "(?=" + horizontalSpace + "*(?:$|[^\\w\\s]|" + denomination +
  "|(?:dollars?|in|of|additional|incremental|extra|attributable|net|operating|profit|over|during|for|within|by|from|on|against|baseline|base|and|or|while|with)\\b(?!-)))";
const amountPattern = new RegExp(
  "(?<![\\w.,])(?<prefix>" + markers + ")?(?<sign>[+\\-−]" + horizontalSpace + "*)?(?<body>" +
  scaledAmount + "(?:" + scaledSeparator.source + scaledAmount + ")+" + compoundEnd + "|" +
  scaledAmount + "|" + numericAmount + "|" + numberWords + ")(?!\\w|[.,]\\d)" +
  "(?<suffix>(?:" + horizontalSpace + "*" + denomination + ")+|[ -]+dollars?\\b)?", "gi",
);

function cardinal(input: string): bigint | null {
  const tokens = input.toLowerCase().split(/[ -]+/);
  const underHundred = (parts: string[]) => {
    if (parts.length === 1) return cardinals.get(parts[0]!) ?? tens.get(parts[0]!) ?? null;
    const tensValue = tens.get(parts[0]!);
    const ones = cardinals.get(parts[1]!);
    return parts.length === 2 && tensValue !== undefined && ones && ones < 10n ? tensValue + ones : null;
  };
  const group = (parts: string[]) => {
    if (parts[1] !== "hundred") return underHundred(parts);
    const head = parts[0] === "a" || parts[0] === "the" ? 1n : cardinals.get(parts[0]!);
    if (!head || head > 9n) return null;
    const rest = parts.slice(parts[2] === "and" ? 3 : 2);
    if (!rest.length) return parts.length === 2 ? head * 100n : null;
    const tail = underHundred(rest);
    return tail !== null ? head * 100n + tail : null;
  };
  let total = 0n, previousScale: bigint | undefined, start = 0;
  for (const [i, word] of tokens.entries()) {
    if (!wordScales.includes(word)) continue;
    const scale = scales.get(word)!;
    if (previousScale !== undefined && scale >= previousScale) return null;
    const parts = tokens.slice(previousScale && tokens[start] === "and" ? start + 1 : start, i);
    const count = i === 0 || (i === 1 && (parts[0] === "a" || parts[0] === "the")) ? 1n : group(parts);
    if (!count) return null;
    total += count * scale;
    previousScale = scale;
    start = i + 1;
  }
  if (start === tokens.length) return total;
  const tail = group(tokens.slice(previousScale && tokens[start] === "and" ? start + 1 : start));
  return tail !== null && (previousScale === undefined || tail < previousScale) ? total + tail : null;
}

function amountTicks(body: string): bigint | null {
  if (!/^\d/.test(body)) {
    const n = cardinal(body);
    return n === null ? null : n * unit;
  }
  const components = body.split(new RegExp("(?<=[a-z])" + scaledSeparator.source, "i"));
  if (components.length > 1) {
    let total = 0n;
    let previousScale: bigint | undefined;
    for (const component of components) {
      const scale = scales.get(/[a-z]+$/i.exec(component)?.[0].toLowerCase() ?? "");
      const ticks = amountTicks(component);
      if (!scale || ticks === null || (previousScale !== undefined && scale >= previousScale)) return null;
      total += ticks;
      previousScale = scale;
    }
    return total;
  }
  const match = /^(\d+(?:(?:,|[^\S\r\n]+)\d+)*)(\.\d{1,12})?\s*([a-z]+)?$/i.exec(body);
  if (!match) return null;
  const [, whole, fraction = "", scale] = match;
  const grouped = whole!.replace(/[^\S\r\n]+/g, " ");
  if (!/^(?:\d+|\d{1,3}(?:,\d{3})+|\d{1,2}(?:,\d{2})+,\d{3}|\d{1,3}(?: \d{3})+|\d{1,2}(?: \d{2})+ \d{3})$/.test(grouped)) return null;
  const digits = grouped.replace(/[, ]/g, "").replace(/^0+(?=\d)/, "");
  return digits.length <= 48 ? fixed(digits + fraction) * (scales.get(scale?.toLowerCase() ?? "") ?? 1n) : null;
}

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

function bareAmount(before: string, after: string) {
  if (!before.trim() && !after.trim()) return true;
  if (/^\s+(?:(?:in|of)\s+)?(?:(?:additional|incremental|extra|attributable)\s+)?(?:net|operating) profits?\b/i.test(after)) return true;
  if (/\b(?:net|operating) profits?\s+(?:by|to|of)\s*$/i.test(before)) return true;
  return /\b(?:generate|earn|achieve|deliver|produce|target|reach|increase|grow|raise|improve|obtain|by|to)\s+(?:(?:an?|additional|incremental|extra)\s+)*$/i.test(before) &&
    /^\s+(?:or|and|to)\s+(?:[$€£₹]|\d|[A-Z]{3}\b)/i.test(after);
}

function isBaselineAmount(before: string, after: string) {
  return /\b(?:baseline|base|(?:current|existing)(?:\s+(?:(?:annual|monthly)\s+)?(?:baseline|base|revenues?|sales|(?:(?:net|operating)\s+)?profits?))?)\s*(?:of|is|at|:|=)?\s*(?:(?:an?|the)\s+)?$/i.test(before) ||
    /^\s+(?:(?:annual|monthly)\s+)?(?:baseline|base)\b/i.test(after) ||
    /\bfrom\s+(?:(?:an?|the)\s+)?$/i.test(before);
}

/** Eligibility, authorization and posting are separate from interpretation. */
export function readMandateAmount(text: string) {
  const tokens = [...text.matchAll(new RegExp(currencyPattern, "gi"))].map(([symbol]) => symbol);
  const currencies = new Set(tokens.filter(symbol => symbol !== "$").map(symbol => currencySymbols.get(symbol) ?? symbol.toUpperCase()));
  const denomination = currencies.size === 1 ? [...currencies][0]! : null;
  const candidates = [...text.matchAll(amountPattern)].flatMap(match => {
    const { prefix, sign, body, suffix } = match.groups!;
    const before = text.slice(0, match.index);
    const after = text.slice(match.index + match[0].length);
    if (/^\s*(?:[%×]|(?:percent|bps|x)\b)/i.test(after) || isBaselineAmount(before, after) || countedUnit.test(after)) return [];
    if (!prefix && !suffix && !bareAmount(before, after)) return [];
    const ticks = /^[-−]/.test(sign ?? "") || /[-−]\s*$/.test(before) ? null : amountTicks(body!);
    return [{ ticks, before, after, body: body!, dollars: /dollars?$/i.test(suffix ?? "") }];
  });
  const currencyConflict = currencies.size > 1 || Boolean(denomination && !dollarCodes.has(denomination) &&
    (tokens.includes("$") || candidates.some(candidate => candidate.dollars)));
  const selected = candidates.length === 1 ? candidates[0] : undefined;
  const ticks = selected?.ticks;
  const normalized = ticks ? decimal(ticks) : null;
  const normalizedAmount = normalized && normalized.length <= 48 ? normalized : null;
  const currency = currencyConflict ? null : denomination;
  const minorUnit = currency === "JPY" ? unit : unit / 100n;
  return {
    mentioned: candidates.length > 0,
    currency,
    currencyConflict,
    normalizedAmount,
    target: currencyConflict ? null : normalizedAmount,
    minorUnits: currency && normalizedAmount && ticks && ticks % minorUnit === 0n ? (ticks / minorUnit).toString() : null,
    scaled: Boolean(selected && (trailingScale.test(selected.body) || scales.has(selected.body.toLowerCase()))),
    atEnd: Boolean(selected && /^[.!?]?$/.test(selected.after.trim())),
    qualifiesNetProfit: Boolean(selected &&
      /\b(?:additional|incremental|extra)\s*$/i.test(selected.before) && /^\s+(?:in\s+)?net profits?\b/i.test(selected.after)),
  };
}

export function readMandateHorizon(text: string): Pick<Intent, "horizon" | "months"> {
  const duration = new RegExp("\\b(?:(?:over|during|for|in|within)\\s+(?:the\\s+)?(?:(?:next|coming)\\s+)?|(?:next|coming)\\s+)" +
    "(\\d+|" + numberWords + ")[ -]+(months?|years?)\\b", "gi");
  const periods = [...text.matchAll(duration)];
  const fiscal = /\bnext (?:financial|fiscal) year\b/i.test(text);
  const relative = periods.length === 1 ? periods[0] : undefined;
  if (relative && !fiscal) {
    const count = /^\d+$/.test(relative[1]!) ? BigInt(relative[1]!) : cardinal(relative[1]!);
    const months = count === null ? 0n : count * (/^year/i.test(relative[2]!) ? 12n : 1n);
    if (months > 0n && months <= 120n) return { horizon: "rolling_months", months: Number(months) };
  }
  return { horizon: fiscal && !periods.length ? "next_fiscal_year" : "unspecified", months: null };
}

function parseEconomicIntent(instruction: string) {
  if (isSuppliedEdit(instruction)) return null;
  const text = unquotedInstruction(instruction).trim().replace(/\s+/g, " ");
  if (/^(?:(?:please|can you|could you|i want you to|we need to) )*(?:generate|create|prepare|build|produce|make|deliver) (?:(?!(?:and|or|then|for|on|about|against|with|while|by|over|during)\b)[\w.$€£₹,-]+ )*(?:forecast|report|analysis)\b/i.test(text)) return null;
  const metrics = new Set([...text.matchAll(/\b(net|operating) profits?\b/gi)].map(match => match[1]!.toLowerCase()));
  const ambition = /\b(?:ambition|aspiration|target|goal)\b/i.test(text);
  const multiple = /\b(\d+(?:\.\d+)?)\s*[x×](?!\w)/i.exec(text);
  const relativeProfit = /\b(?:net|operating) profits?\s+(?:by|to)\s+\d+(?:\.\d+)?\s*(?:%|percent\b|bps\b)/i.test(text);
  const amount = readMandateAmount(text);
  if (!metrics.size && !(ambition && (amount.mentioned || multiple))) return null;
  if (/^(?:do not|don't|never|what|why|explain|estimate|calculate|compare|forecast|model|report|inspect|read|show|how|is|would|summari[sz]e)\b/i.test(text)) return null;
  if (!new RegExp("^(?:(?:please|can you|could you|i want you to|we need to) )*(?:\\b(?:generate|earn|increase|ensure|grow|create|deliver|achieve|pursue|make|produce|add|drive|target|maximize|raise|reach|realize|secure|improve|obtain|boost|build)\\b|" + denomination + ")", "i").test(text) && !ambition) return null;
  if (!amount.mentioned && !multiple && !relativeProfit && !/\b(?:additional|attributable|incremental)\b/i.test(text)) return null;
  const intent = MandateIntent.parse({
    requirements: economicRequirements(instruction),
    metric: metrics.size !== 1 ? "unspecified" : metrics.has("net") ? "incremental_net_profit" : "incremental_operating_profit",
    currency: amount.currency,
    target: amount.target,
    multiple: multiple && multiple[1]!.length <= 48 && /^\d+(?:\.\d{1,12})?$/.test(multiple[1]!) &&
      /[1-9]/.test(multiple[1]!) ? multiple[1] : null,
    ...readMandateHorizon(text),
  });
  return { intent, amount };
}

export function economicIntent(instruction: string): Intent | null {
  return parseEconomicIntent(instruction)?.intent ?? null;
}

type IntentSlice = "amount" | "currency" | "horizon" | "metric" | "requirements" | "exclusions";
type IntentPolicy = Pick<MissionPolicyState, "epoch" | "frozen" | "requirements">;
export interface CommandersIntent {
  rawInstruction: string;
  normalizedAmount: string | null;
  minorUnits: string | null;
  currency: Intent["currency"];
  metric: Intent["metric"];
  multiple: Intent["multiple"];
  horizon: Pick<Intent, "horizon" | "months">;
  requirements: Intent["requirements"];
  exclusions: readonly MissionPolicyState["frozen"][number][] | null;
  authority: { executionAuthorityGranted: false };
  revisionEpoch: number | null;
  pausedSlices: readonly IntentSlice[];
}

export function parseCommandersIntent(instruction: string, options?: { policy?: IntentPolicy }): CommandersIntent | null {
  const parsed = parseEconomicIntent(instruction);
  if (!parsed) return null;
  const { intent, amount } = parsed;
  const policy = options?.policy;
  const pausedSlices: IntentSlice[] = [];
  if (!amount.normalizedAmount && !intent.multiple) pausedSlices.push("amount");
  if (!intent.currency) pausedSlices.push("currency");
  if (intent.horizon === "unspecified") pausedSlices.push("horizon");
  if (intent.metric === "unspecified") pausedSlices.push("metric");
  const requirements = policy?.requirements ?? intent.requirements;
  if (requirements?.unbound) pausedSlices.push("requirements");
  if (policy?.frozen.includes("other")) pausedSlices.push("exclusions");
  return {
    rawInstruction: instruction,
    normalizedAmount: amount.normalizedAmount,
    minorUnits: amount.minorUnits,
    currency: intent.currency,
    metric: intent.metric,
    multiple: intent.multiple,
    horizon: { horizon: intent.horizon, months: intent.months },
    requirements,
    exclusions: policy ? [...policy.frozen] : null,
    authority: { executionAuthorityGranted: false },
    revisionEpoch: policy?.epoch ?? null,
    pausedSlices,
  };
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

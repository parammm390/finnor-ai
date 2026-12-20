import { DocumentValuationAssumptionsSchema, type DocumentValuationAssumptions } from "@finnor/shared-types";

// Accept only a complete, self-contained request. A trailing instruction or an
// ambiguous range must go through normal routing with its original context.
export function sequenceReply(instruction: string): string | null {
  const text = instruction.trim().replace(/\s+/g, " ").replace(/[.!?]+$/, "");
  const request = /^(?:please )?(?:(?:can|could|would) you (?:please )?)?(?:write(?: out)?|list|print|show(?: me)?|recite|type|count)(?: the)? (.+)$/i.exec(text);
  if (!request) return null;
  const subject = request[1]!;
  if (/^(?:english )?alphabet$/i.test(subject)) return "ABCDEFGHIJKLMNOPQRSTUVWXYZ";
  const range = /^(?:(?:letters|numbers) )?(?:from )?([a-z]{1,26}|[0-9]{1,4}) *(?:to|through|till|until|[-–]) *([a-z]|[0-9]{1,4})$/i.exec(subject);
  if (!range) return null;
  const [, start, end] = range;
  if (!start || !end) return null;
  if (/^\d+$/.test(start) && /^\d+$/.test(end)) {
    if (/^letters /i.test(subject)) return null;
    const count = Number(end) - Number(start) + 1;
    return count > 0 && count <= 100 ? Array.from({ length: count }, (_, i) => Number(start) + i).join(", ") : null;
  }
  if (/^numbers /i.test(subject) || !/^[a-z]+$/i.test(start) || !/^[a-z]$/i.test(end)) return null;
  const alphabet = /^[A-Z]/.test(start) ? "ABCDEFGHIJKLMNOPQRSTUVWXYZ" : "abcdefghijklmnopqrstuvwxyz";
  const from = alphabet.indexOf(start[0]!);
  const through = alphabet.toLowerCase().indexOf(end.toLowerCase());
  const result = alphabet.slice(from, through + 1);
  return result.startsWith(start) ? result : null;
}

export function standaloneWritingRequest(instruction: string): boolean {
  const text = instruction.trim().replace(/\s+/g, " ");
  if (text.length > 500 || hasRequestedBusinessEffect(text)) return false;
  // Unquoted continuations, business references and destinations retain their own routing.
  return /^(?:please )?(?:(?:can|could|would) you (?:please )?)?(?:write|compose|tell me) (?:a |an )?(?:short |funny |brief )?(?:poem|haiku|joke|story|limerick|riddle)(?: (?:about|on) [\p{L}0-9 '’-]+)?[.!?]*$/iu.test(text)
    && !/\b(?:then|also|and|send|share|publish|post|email|upload|save|schedule|run|execute|using|from|our|my|this|that|deal|deals|client|portfolio|company|memo|report|records|document|diligence|closing|revenue|ebitda)\b/i.test(text);
}

export function isStandaloneText(instruction: string): boolean {
  return sequenceReply(instruction) !== null || standaloneWritingRequest(instruction);
}

export const INFORMATIONAL_QUESTION = /^(?:(?:please\s+)?(?:how|what|which|where|when|who|is|are|do|does|did|can|could|would)\b|(?:please\s+)?(?:tell me|show(?:\s+me)?|pull\s+up|find|get|give me|list|summarize|explain)\b)|\?\s*$/i;
export const REQUESTED_WORK = /^(?:please\s+)?(?:can|could|would|will)\s+you\s+(?:please\s+)?(?:finish|complete|draft|share|assign|schedule|reschedule|continue|resume|prepare|build|analyze|review|calculate|reconcile|compare|create|update|delete|remove|send|email|call|approve|pay|execute|run|start)\b/i;

const QUOTED_TEXT = /"(?:\\.|[^"\\])*"|“[^”]*”|‘[^’]*’|```[\s\S]*?```|`[^`]*`|(?<!\w)'(?:\\.|[^'\\])*'(?!\w)/g;

// Only evaluate a complete arithmetic question. The token limit also bounds
// recursion depth and the size of any intermediate exact decimal.
export function exactArithmeticAnswer(instruction: string): string | undefined {
  if (instruction.length > 256) return;
  const match = /^(?:please\s+)?(?:calculate|what\s+is)\s+([0-9.+−×*()\s-]+?)[.?!]?(?:\s+(?:reply with the number only|return only the number|just the number(?:,? please)?)[.!]?)?$/i.exec(instruction.trim());
  if (!match) return;
  const tokens = match[1]!.replaceAll("−", "-").replaceAll("×", "*").match(/\d+(?:\.\d+)?|\S/g);
  if (!tokens || tokens.length > 64 || !tokens.some(t => /^[+*-]$/.test(t))) return;
  type Decimal = { units: bigint; scale: number };
  let cursor = 0;
  function atom(): Decimal | undefined {
    const sign = tokens?.[cursor] === "-" ? -1n : 1n;
    if (tokens?.[cursor] === "-" || tokens?.[cursor] === "+") cursor++;
    const token = tokens?.[cursor++];
    if (token === "(") {
      const value = expression();
      if (!value || tokens?.[cursor++] !== ")") return;
      return { ...value, units: sign * value.units };
    }
    if (!token || !/^\d{1,18}(?:\.\d{1,12})?$/.test(token)) return;
    return { units: sign * BigInt(token.replace(".", "")), scale: token.split(".")[1]?.length ?? 0 };
  }
  function expression(minimum = 1): Decimal | undefined {
    let left = atom();
    while (left) {
      const op = tokens?.[cursor];
      const priority = op === "*" ? 2 : op === "+" || op === "-" ? 1 : 0;
      if (priority < minimum) break;
      cursor++;
      const right = expression(priority + 1);
      if (!right) return;
      if (op === "*") {
        left = { units: left.units * right.units, scale: left.scale + right.scale };
      } else {
        const scale: number = Math.max(left.scale, right.scale);
        const align = (value: Decimal) => value.units * 10n ** BigInt(scale - value.scale);
        left = { units: align(left) + (op === "-" ? -1n : 1n) * align(right), scale };
      }
    }
    return left;
  }
  const result = expression();
  if (!result || cursor !== tokens.length) return;
  if (!result.scale) return String(result.units);
  const digits = String(result.units).replace("-", "").padStart(result.scale + 1, "0");
  const fraction = digits.slice(-result.scale).replace(/0+$/, "");
  return (result.units < 0n ? "-" : "") + digits.slice(0, -result.scale) + (fraction ? "." + fraction : "");
}

function unquotedInstruction(instruction: string): string {
  return instruction.replace(QUOTED_TEXT, " ");
}

const BUSINESS_PARAMETER = "(?:growth(?:\\s+rate)?|(?:entry|exit)(?:\\s+multiple)?|leverage|(?:ebitda\\s+)?margin|discount\\s+rate|interest\\s+rate)";
const PARAMETER_VALUE = "[+-]?\\d+(?:\\.\\d+)?\\s*(?:%|x\\b|bps\\b|basis\\s+points\\b)";
const PARAMETER_CHANGE = new RegExp(
  `\\b${BUSINESS_PARAMETER}\\s+(?:(?:up|down)\\s+(?:by\\s+)?|at\\s+|to\\s+|by\\s+|=\\s*)${PARAMETER_VALUE}|^(?:lower|reduce|cut|raise|increase|decrease)\\s+(?:the\\s+)?(?:revenue\\s+)?${BUSINESS_PARAMETER}\\s+(?:by\\s+)?${PARAMETER_VALUE}|^run\\s+(?:the\\s+)?(?:revenue\\s+)?growth(?:\\s+rate)?\\s+[-−]\\s*\\d{1,5}\\s*(?:bps|basis\\s+points)\\b`,
  "i",
);

// Route supplied wording before consulting business context or a semantic classifier.
// A pasted block belongs to the edit. A new command outside a quote does not.
export function isSuppliedEdit(instruction: string): boolean {
  const text = instruction.trim();
  const quote = text.matchAll(QUOTED_TEXT).next().value;
  const boundary = text.search(/[:\r\n]|\s[–—-]\s/u);
  const quoted = quote && (boundary < 0 || quote.index < boundary || !text.slice(boundary + 1, quote.index).trim());
  if (!quoted && (boundary < 0 || !text.slice(boundary + 1).trim())) return false;
  const outside = quoted ? text.replace(QUOTED_TEXT, " this ") : text.slice(0, boundary);
  const request = outside.trim().replace(/^(?:please\s+)?(?:(?:can|could|would|will)\s+you\s+(?:please\s+)?)?(?:help me\s+)?/i, "");
  const edit = /^(?:re-?write|rephrase|reword|polish|edit|proofread|soften|shorten|simplify|translate|tighten|clean up|improve)\b/i;
  const style = /^(?:make|turn)\s+(?:this|that|the following|my|the)\b.*\b(?:sound|read|tone|polite|professional|formal|concise|clearer|shorter|friendly|warmer|softer|abrupt|direct|courteous|diplomatic|wording|language|email|note|message)\b/i;
  return (edit.test(request) || style.test(request)) && !hasRequestedBusinessEffect(request);
}

export function textInterpretationInstruction(instruction: string): string | undefined {
  const unquoted = instruction.replace(QUOTED_TEXT, quote => " ".repeat(quote.length));
  const prefix = /^\s*(?:please\s+)?(?:(?:can|could|would|will)\s+you\s+(?:please\s+)?)?(?:summari[sz]e|rephrase|translate|explain)\b[^:.!?;\r\n]*:/i.exec(unquoted);
  if (!prefix) return undefined;
  const content = instruction.slice(prefix[0].length).trimStart();
  const quote = content.matchAll(QUOTED_TEXT).next().value;
  return quote?.index === 0 ? unquotedInstruction(content.slice(quote[0].length)).trim() : "";
}

export function hasTextInterpretationClause(instruction: string): boolean {
  return /(?:^|[.!?;,\n]|\b(?:and|then|also)\b)\s*(?:please\s+)?(?:(?:can|could|would|will)\s+you\s+(?:please\s+)?)?(?:summari[sz]e|rephrase|translate|explain)\b/i.test(unquotedInstruction(instruction));
}

const BASE_MODEL = "(?:the\\s+)?(?:base (?:case|run)|(?:existing|current) model)";
const PRESERVATION_STATE = "(?:unchanged|intact|as[ -]is)";
const BASE_MODEL_SAFEGUARD = new RegExp(
  `\\b(?:without changing ${BASE_MODEL}|(?:keep(?:ing)?|preserv(?:e|ing)) ${BASE_MODEL}(?: ${PRESERVATION_STATE})?|${BASE_MODEL} (?:must |should |will )?(?:stay|remain|(?:is |be )?kept) ${PRESERVATION_STATE})(?=\\s*(?:[.!?,;]|$|\\b(?:and|then|but)\\b))`,
  "gi",
);

export function negatesUnderwritingParameterChange(instruction: string): boolean {
  const value = (textInterpretationInstruction(instruction) ?? unquotedInstruction(instruction)).replace(/\s+/g, " ");
  return value.split(/[.!?](?=\s|$)|;/).some(clause => {
    const change = clause.replace(BASE_MODEL_SAFEGUARD, "");
    return /\b(?:growth|exit)\b/i.test(change)
      && /\b(?:no|not|never|avoid|without|instead of|rather than|except|skip|unchanged|\w+n['’]t)\b/i.test(change);
  });
}

export function businessParameterChangeClauses(instruction: string): string[] {
  return (textInterpretationInstruction(instruction) ?? unquotedInstruction(instruction))
    .split(/[.!?](?=\s|$)|[;\n]|\b(?:and\s+then|then)\s+|\band\s+(?=(?:lower|reduce|cut|raise|increase|decrease)\b)/i)
    .map(clause => clause.trim().replace(/^(?:and\s+|also\s+)?(?:please\s+)?(?:(?:can|could|would|will)\s+you\s+(?:please\s+)?)?/i, ""))
    .filter(clause => !INFORMATIONAL_QUESTION.test(clause.replace(/\?$/, ""))
      && !/^(?:why|if|assum(?:e|ing)|rephrase|translate|analy[sz]e|assess|compare|evaluate|identify|quantify|rank|recommend|separate|prove)\b/i.test(clause)
      && !(clause && isSuppliedAnalysisQuestion(clause))
      && PARAMETER_CHANGE.test(clause));
}

function hasUnclassifiedAnalysisContinuation(value: string): boolean {
  if (!/\b(?:hypothetical|synthetic|supplied|given|following|assume|assuming|example)\b/i.test(value)) return false;
  const clauses = value.split(/(?:[.!?](?=\s|$)|;|\r?\n|,|\b(?:and(?: then)?|then|also|now|but)\s+)/i).slice(1);
  const scenario = /\b(?:hypothetical|synthetic)\b/i.test(value) && /\bexplanation only\b/i.test(value);
  for (const clause of clauses) {
    const text = clause.trim().replace(/^(?:(?:and|or|please)\s+)+/i, "");
    if (!text || /^(?:do\s+not|don['’]t|never)\b/i.test(text)) continue;
    // A passive qualification of the supplied data is not an instruction to verify it.
    if (/^(?:has|have|had)\s+(?:not\s+)?been\s+(?:independently\s+)?(?:verified|confirmed|audited|validated|reviewed|checked)$/i.test(text)) continue;
    if (/^(?:i|we)\s+(?:have(?:\s+not)?|haven['’]t|did(?:\s+not)?|didn['’]t)\s+(?:supplied|provided|included|specified)\b/i.test(text)) continue;
    if (/^(?:what|how|which|show|explain|calculate|compute|compare|analy[sz]e|assess|evaluate|estimate|apply|preserve|separate|identify|quantify|rank|state|note|include|list|consider)\b/i.test(text)) continue;
    if (/^(?:[+−-]?\d|[$€£]|USD\b|EUR\b|GBP\b|INR\b|JPY\b|CAD\b|AUD\b|CHF\b|SGD\b|HKD\b|CNY\b|AED\b|FY\d)/i.test(text)) continue;
    if (/^(?:a|an|the|this|these|those|both|all|each|same|neither|no|not|other|source|case|company|period|currency|unit|net|debt|fees?|transaction|entry|exit|multiple|equity|enterprise|sponsor|cash|total|revenue|EBITDA|margin|leverage|liabilities|funding|rollover|adjustments?|explanation|assumptions?|conditions?|financial|hypothetical|synthetic|supplied|unresolved|given|with|without|for)\b/i.test(text)) continue;
    if (scenario && /^(?:pay|receive)\b/i.test(text)) continue;
    return true;
  }
  return false;
}

export function hasRequestedBusinessEffect(instruction: string): boolean {
  const value = unquotedInstruction(instruction);
  const effects = value.matchAll(/(?:^|[.!?;:,\n]\s*|\b(?:and(?: then)?|then|also|now|but)\s+)(?:(?:please|however)\s+|(?:can|could|would|will)\s+you\s+|(?:I want|I'd like)\s+you\s+to\s+)*(?<verb>send|email|text|message|notify|call|create|record|update|set|delete|remove|cancel|approve|reject|pay|execute|finish|complete|draft|prepare|share|assign|schedule|reschedule|resolve|mark|waive|close|open|submit|publish|save|upload|export|attach|start|run|continue|resume)\b/gi);
  return [...effects].some(match => {
    // "Show activity for run, start and launch events" describes event names.
    // A comma within that noun list is not a new imperative to start Work.
    const prefix = value.slice(0, match.index);
    const suffix = value.slice(match.index + match[0].length);
    const namedEventList = /\b(?:for|about|of|between)\s+(?:run|start|launch)\s*$/i.test(prefix)
      && /^\s+and\s+(?:run|start|launch)(?:\s+events?)?\s*[?.!]?\s*$/i.test(suffix);
    if (namedEventList) return false;
    const scenarioCashFlow = match.groups?.verb?.toLowerCase() === "pay" && value[match.index] === ":"
      && /\b(?:example|scenario|case|cash flows?)\s*$/i.test(value.slice(0, match.index))
      && /\b(?:hypothetical|synthetic)\b/i.test(value) && /\bexplanation only\b/i.test(value);
    return !scenarioCashFlow;
  }) || hasUnclassifiedAnalysisContinuation(value);
}

/** Supplied examples are conditional analysis. Selecting a Deal adds context, not an execution request. */
export function isSuppliedAnalysisQuestion(instruction: string): boolean {
  const value = unquotedInstruction(instruction).replace(/\s+/g, " ").trim()
    .replace(/^(?:please\s+)?(?:(?:can|could|would|will)\s+you\s+)?(?:please\s+)?/i, "");
  return !hasRequestedBusinessEffect(instruction)
    && /^(?:what|how|which|explain|show|calculate|compute|compare|analy[sz]e|assess|evaluate|estimate)\b/i.test(value)
    && /\b(?:hypothetical|synthetic|supplied|given|following|assume|assuming|example)\b/i.test(value)
    && !/\b(?:search|look up|fetch|retrieve|latest|current market)\b/i.test(value);
}

export function isSuppliedFinancialCalculation(instruction: string): boolean {
  return isSuppliedAnalysisQuestion(instruction) && /\d/.test(instruction);
}

type DocumentReviewRequest = { kind: "comparison" } | { kind: "valuation"; assumptions: DocumentValuationAssumptions } | { kind: "invalid_valuation" };
const moneyScale = { thousand: "1000", million: "1000000", billion: "1000000000" } as const;
const magnitude = "[+-]?(?:\\d{1,3}(?:,\\d{3}){1,3}|\\d{1,12})(?:\\.\\d{1,4})?";
const financing = new RegExp(
  `^assume (?<debtCurrency>[A-Z]{3}) (?<debt>${magnitude})(?: (?<debtScale>thousand|million|billion))? net debt and (?<feeCurrency>[A-Z]{3}) (?<fees>${magnitude})(?: (?<feeScale>thousand|million|billion))? transaction fees,? with all equity funded by the sponsor and no rollover or other funding[.!]?$`, "i",
);

const money = `[A-Z]{3} ${magnitude}(?: (?:thousand|million|billion))?`;
const partialFinancing = new RegExp(
  `^assume (?:${money} net debt(?: and ${money} transaction fees)?|${money} transaction fees)[.!]?$`, "i",
);

export function parseDocumentReviewRequest(instruction: string): DocumentReviewRequest | null {
  const value = instruction.replace(/\s+/g, " ").trim();
  const forecast = /^(?:please )?compare FY ?(?<year>20\d{2}) adjusted EBITDA forecasts on PDF pages (?<first>\d{1,4}) and (?<second>\d{1,4}) of "(?<title>[^"\r\n]{1,240})" at (?<multiple>[+-]?\d+(?:\.\d+)?)\s*[x×] EV\/EBITDA,? treating \$ as (?<currency>[A-Z]{3})[.!?]?$/i.exec(value)?.groups;
  if (forecast) {
    const assumptions = DocumentValuationAssumptionsSchema.safeParse({
      entryMultiple: forecast.multiple,
      forecast: {
        title: forecast.title, pages: [Number(forecast.first), Number(forecast.second)],
        year: Number(forecast.year), dollarCurrency: forecast.currency?.toUpperCase(),
      },
    });
    return assumptions.success ? { kind: "valuation", assumptions: assumptions.data } : { kind: "invalid_valuation" };
  }
  if (/^(?:please )?(?:(?:identify|find|show)(?: me)? (?:the )?(?:conflicting financial (?:figures|numbers)|financial discrepancies)|which financial (?:figures|numbers) (?:conflict|disagree)) (?:across|in|between) (?:(?:this|the) (?:deal|company)['’]s|(?:these|the)) (?:source )?documents[?.!]?(?: (?:show both values and their sources|cite the source for each figure|include both values and their sources)\.?)?$/i.test(value)) {
    return { kind: "comparison" };
  }
  const [question, fundingClause, ...extra] = value.split(/ (?=assume )/i);
  if (!question || extra.length) return null;
  const valuation = /^(?:please )?(?:what is|show(?: me)?|quantify) (?:the )?valuation impact of (?:the )?conflicting EBITDA (?:across|in|between) (?:(?:this|the) (?:deal|company)['’]s|(?:these|the)) (?:source )?documents(?: for the year ended (?<yearEnd>\d{4}-\d{2}-\d{2}))?(?: at (?<multiple>[+-]?\d+(?:\.\d+)?)\s*[x×](?: EV\/EBITDA)?)?[?.!]?$/i.exec(question)?.groups;
  if (!valuation) return null;
  const supplied = fundingClause ? financing.exec(fundingClause)?.groups : undefined;
  if (fundingClause && !supplied && !partialFinancing.test(fundingClause)) return null;
  if (supplied && supplied.debtCurrency?.toUpperCase() !== supplied.feeCurrency?.toUpperCase()) return { kind: "invalid_valuation" };
  const scale = (word: string | undefined) => {
    const normalized = word?.toLowerCase();
    return normalized === "thousand" || normalized === "million" || normalized === "billion" ? moneyScale[normalized] : "1";
  };
  const assumptions = DocumentValuationAssumptionsSchema.safeParse({
    entryMultiple: valuation.multiple,
    periodEnd: valuation.yearEnd,
    ...(supplied ? { funding: {
      currency: supplied.debtCurrency?.toUpperCase(),
      netDebt: { magnitude: supplied.debt?.replaceAll(",", ""), scale: scale(supplied.debtScale) },
      fees: { magnitude: supplied.fees?.replaceAll(",", ""), scale: scale(supplied.feeScale) },
    } } : {}),
  });
  return assumptions.success ? { kind: "valuation", assumptions: assumptions.data } : { kind: "invalid_valuation" };
}

export function isDocumentFinancialReviewQuestion(instruction: string): boolean {
  return parseDocumentReviewRequest(instruction) !== null;
}

export function isReadOnlyConversationQuestion(instruction: string): boolean {
  const value = instruction.replace(/"(?:\\.|[^"\\])*"|“[^”]*”|‘[^’]*’|`[^`]*`|(?<!\w)'(?:\\.|[^'\\])*'(?!\w)/g, " ").replace(/\s+/g, " ").trim();
  if (REQUESTED_WORK.test(value)) return false;
  if (!INFORMATIONAL_QUESTION.test(value)) return false;
  if (value.split(/(?<=[.!?;])\s+/).slice(1).some(hasRequestedBusinessEffect)) return false;
  if (/\b(?:and(?: then)?|then|also|now|please|(?:can|could|would) you)\s+(?:send|email|call|create|update|delete|approve|pay|execute|finish|complete|draft|share|assign|schedule|continue|resume)\b/i.test(value)) return false;
  if (/^(?:please\s+)?(?:what\s+(?:is\s+your\s+(?:understanding|interpretation)|do\s+you\s+(?:understand|remember))\s+(?:of|about|from)\b|(?:summarize|rephrase|translate|explain)\s+(?:this|the\s+(?:note|statement|message|passage))\b)/i.test(value)) return true;
  return /\b(?:did|have)\s+(?:i|we)\s+(?:say|tell|mention|specify|ask|discuss|establish|agree|decide)\b/i.test(value)
    || (/^(?:what|which|when|where|who)\b/i.test(value)
      && /\b(?:earlier|previously|remember|recall|last time|in this (?:chat|conversation)|we discussed)\b/i.test(value));
}

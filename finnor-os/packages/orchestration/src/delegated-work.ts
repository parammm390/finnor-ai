import { profitTarget, rollingEnd } from "./profit-objective";
import { isSuppliedEdit, textInterpretationInstruction, unquotedInstruction } from "./conversation-intent";

const timing = /^(?:(?:for|over|during) (?:the )?(?:(?:next|coming) )?\d+[ -](?:minutes?|hours?|days?|weeks?)|(?:each|every) (?:business )?(?:morning|day|week|month|monday|tuesday|wednesday|thursday|friday|saturday|sunday)|daily|weekly|monthly)\b[,]?\s*/i;
const imperative = /^(?:(?:please|can you|could you|would you|will you|i (?:need|want) you to|i['’]d like you to|continue to|start|keep)\s+)*(?:monitor(?:ing)?|watch(?:ing)?|track(?:ing)?|keep (?:an eye on|tabs on|checking|looking (?:out )?for)|stay on top of|keep (?:me|us) (?:posted|updated) (?:on|about)|follow up on|own|take (?:ownership of|responsibility for))\s+\S/i;
const notification = /^(?:(?:please|(?:can|could|would|will) you)\s+)*(?:let me know|(?:notify|alert|tell|ping|warn) (?:me|us)|flag|escalate|bring (?:me|us))\b/i;
const trigger = /\b(?:if|when|whenever|once|as soon as|until|changes?|changed|updates?|revisions?|breach(?:es)?|exceptions?|overdue|new|late)\b/i;

/** Only commands outside quoted material can entrust future work. A present-tense
 * factual question, a pasted example or a negated instruction is not a watch. */
export function requestsMonitoring(instruction: string): boolean {
  if (isSuppliedEdit(instruction)) return false;
  const outside = textInterpretationInstruction(instruction) ?? unquotedInstruction(instruction);
  const text = outside.trim().replace(/[ \t]+/g, " ");
  if (/^(?:what (?:is|does)|how (?:can|do|would|should)|(?:can|could) you (?:explain|describe)|(?:please )?(?:explain|summari[sz]e|translate|rewrite|define))\b[^.!?\n]*:/i.test(text)) return false;
  return text.split(/(?:[.!?;\n]+|\b(?:and then|then|also)\b)\s*/i).some(sentence => {
    const clause = sentence.trim();
    const request = clause.replace(timing, "");
    if (!/\b(?:do not|don't|don’t|never|explain|how to|whether to|should we|what does)\b/i.test(clause)
      && clause.split(/\band\s+/i).slice(1).some(part => imperative.test(part))) return true;
    if (imperative.test(request)) return true;
    if (clause !== request && /^(?:please )?(?:check|review|compare|verify|reconcile|report|inspect|scan|flag|look (?:out )?for|identify|find|pursue|recover|manage|investigate)\b/i.test(request)) return true;
    if (notification.test(request) && trigger.test(request)
      && !/\b(?:what|who|which|how|whether)\b|\b(?:already|yesterday|last (?:week|month)|changed|happened)\b/i.test(request)) return true;
    const condition = /^(?:if|when|whenever|once|as soon as)\b[^,]+,\s*(.+)$/i.exec(request);
    return Boolean(condition && (notification.test(condition[1]!) || imperative.test(condition[1]!)));
  });
}

/** An execution horizon is distinct from a forecast period or a historical lookback. */
export function requestedDeadline(instruction: string, acceptedAt: Date): Date | undefined {
  const target = profitTarget(instruction);
  if (target) return rollingEnd(target, acceptedAt);
  const text = unquotedInstruction(instruction).replace(/\s+/g, " ");
  const durations = [...text.matchAll(/\b(?:for|over|during) (?:the )?(?:next |coming )?([1-9]\d{0,3})[ -](minutes?|hours?|days?|weeks?)\b/gi)];
  if (durations.length !== 1) return;
  const [, count, unit] = durations[0]!;
  if (!requestsMonitoring(instruction)) return;
  const minutes = /^week/i.test(unit!) ? 10_080 : /^day/i.test(unit!) ? 1_440 : /^hour/i.test(unit!) ? 60 : 1;
  return new Date(acceptedAt.getTime() + Number(count) * minutes * 60_000);
}

export function restrictsPublicResearch(instruction: string): boolean {
  const text = unquotedInstruction(instruction).replace(/\s+/g, " ");
  return /\b(?:private|confidential|internal[- ]only|(?:our|the) internal (?:records|data|sources|documents|files|systems)|(?:use|consult|search|check) (?:only )?(?:our|the) (?:files|records|documents)(?: only)?|(?:only|exclusively) (?:from |in )?(?:our |the )?(?:files|records|documents)|(?:use|search|consult) (?:only )?(?:internal|uploaded|attached|selected) (?:records|data|sources|files|documents|workbooks?)|internal (?:records|data|sources|documents|files) only|only (?:use |consult )?(?:our |the )?(?:internal|uploaded|attached|selected)|no (?:public |external |online |web )?(?:search(?:es)?|browsing|internet|web|external (?:sources|tools))|(?:never|do not|don['’]t|without) (?:use |using |consult |consulting |search |searching |browse |browsing )?(?:the )?(?:web|internet|public (?:sources?|search)|external (?:sources?|tools?)))\b/i.test(text.replace(/\bprivate[- ]equity\b/gi, ""));
}

export function requestsDocumentWatch(instruction: string): boolean {
  const text = unquotedInstruction(instruction);
  return requestsMonitoring(instruction) && /\b(?:workbook|file|spreadsheet|document|sheet|xlsx|pdf)\b/i.test(text)
    && /\b(?:revision[s]?|changes?|updates?|revised|updated|edits?|amendments?|new versions?)\b/i.test(text);
}

/** Recurring record reads only. A deadline is never proof of an event, an
 * outcome or an approval. More specific schedules belong to the planner. */
export function recordReviewInterval(instruction: string): number | undefined {
  if (!requestsMonitoring(instruction) || requestsDocumentWatch(instruction)) return;
  const text = unquotedInstruction(instruction).replace(/\s+/g, " ");
  if (/\b(?:whenever|once|as soon as|if|when|until|weekdays?|business days?|morning|afternoon|evening|at \d|monthly|hourly|real[- ]time|continuously|immediately|friday|saturday|sunday|monday|tuesday|wednesday|thursday|send|email|notify|call|pay|publish|post|approve|recover|pursue|execute|transfer|draft|reply|delegate|purchase|order|web|internet|public|browser|computer|workbook|document|file|spreadsheet|sheet|pdf)\b/i.test(text)) return;
  const explicit = [...text.matchAll(/\b(daily|weekly|every (?:([1-9]\d{0,2}) )?(minute|hour|day|week)s?)\b/gi)];
  if (explicit.length > 1 || (!explicit.length && /\b(?:every|each)\b/i.test(text))) return;
  const unit = explicit[0]?.[3]?.toLowerCase() ?? explicit[0]?.[1]?.toLowerCase();
  if (unit === "minute") return Number(explicit[0]![2] ?? 1) * 60_000;
  if (unit === "hour") return Number(explicit[0]![2] ?? 1) * 3_600_000;
  if (unit === "day" || unit === "daily") return Number(explicit[0]![2] ?? 1) * 86_400_000;
  // A bounded multi-week watch without a finer cadence gets one read per week.
  if (unit === "weekly" || unit === "week" || /\b(?:for|over|during) (?:the )?(?:next |coming )?[1-9]\d{0,3}[ -]weeks\b/i.test(text)) {
    return Number(explicit[0]?.[2] ?? 1) * 7 * 86_400_000;
  }
}

/** A bounded improvement mandate is Work even when the classifier is offline.
 * Classifying the imperative conveys no authority to spend or to contact anyone. */
export function requestsProfitMandate(instruction: string): boolean {
  if (isSuppliedEdit(instruction) || textInterpretationInstruction(instruction) !== undefined) return false;
  const text = unquotedInstruction(instruction).trim().replace(/\s+/g, " ");
  return /^(?:please )?(?:increase|grow|raise|improve) (?:our |the )?(?:incremental )?(?:net |operating )?profit by (?:[$€£]|USD )?\d[\d,]*(?:\.\d+)?(?:%|[kmbt]| (?:thousand|million|billion|trillion))? (?:over|within|in) (?:the )?(?:next )?(?:\d+|one|two|three|six|twelve) (?:days?|weeks?|months?|quarters?|years?)(?:[.!]|$)/i.test(text);
}

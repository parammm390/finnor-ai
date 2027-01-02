import { dealQuestion, parseWorkspaceDealQuestion } from "./workspace-questions";

export type DealIntent = "closing_readiness" | "critical_dependencies" | "open_requests"
  | "open_findings" | "open_deal_risks" | "deal_context" | "deal_workstreams";
export type DealFormat = "memo" | "deck";
export type DealTurn = { intent: DealIntent; reference?: string; formats: DealFormat[] };

const subjects: [DealIntent, RegExp][] = [
  ["closing_readiness", /^(?:(?:current|open|required|outstanding) )?(?:(?:deal )?closing readiness|readiness to close|closing (?:checklist|status|conditions|blockers)|blockers to closing)$/i],
  ["critical_dependencies", /^(?:(?:open|critical|unresolved) )?dependenc(?:y|ies)$/i],
  ["open_requests", /^(?:(?:open|outstanding|pending|unanswered) )?(?:diligence |evidence )?requests?$/i],
  ["open_findings", /^(?:open )?(?:diligence )?findings?$/i],
  ["open_deal_risks", /^(?:open )?(?:deal )?risks?$/i],
  ["deal_context", /^(?:deal )?(?:context|overview|status|summary)$/i],
  ["deal_workstreams", /^(?:deal )?workstreams?$/i],
];
const deliverable = /^(?:a |an |the )?(?:(?:draft|closing|closing readiness|powerpoint|word) )*(memo(?:randum)?|brief|deck|slides?|slide deck|presentation|pptx?|powerpoint|docx)$/i;

export function dealReadSubject(subject: string): DealIntent | null {
  const intent = subjects.find(([, pattern]) => pattern.test(subject))?.[0];
  return intent && (intent !== "deal_context" || /^deal /i.test(subject)) ? intent : null;
}

function turn(intent: DealIntent, reference?: string, formats: DealFormat[] = []): DealTurn | null {
  const name = reference?.trim().replace(/^["“]|["”]$/g, "");
  if (!name || /^(?:the )?(?:this|that|the|our|selected|current) (?:deal|transaction|acquisition)$|^(?:this|it|that)$/i.test(name))
    return { intent, formats };
  // The entire remaining phrase must resolve to a single name, code, target or UUID.
  if (!/^["“].+["”]$/.test(reference ?? "") &&
      /\b(?:with|without|including|include|by|using|since|before|after|as of|and (?:its|our|their|show|what|how|why|draft|prepare|explain|rank|compare|assess|list|evaluate|recommend|review|the|open)|valuation|leverage|ebitda|downside|recommendation)\b/i.test(name)) return null;
  if (name.length > 180 || !/^[\p{L}\p{N}][\p{L}\p{N} &.,'’()_/-]*$/u.test(name)) return null;
  return { intent, reference: name, formats };
}

/** Only complete, read-only requests. A presentation here is a private rendering
 * of one closing snapshot. Sending, filing, editing or scheduling is separate. */
export function parseDealTurn(raw: string, scope: "standalone" | "closing" = "standalone"): DealTurn | null {
  if (raw.length > 600) return null;
  const text = raw.trim().replace(/^you\s+\d{1,2}:\d\d(?:\s*(?:am|pm))?\s+/i, "")
    .replace(/\s+/g, " ").replace(/[.!?]+$/, "").replace(/’/g, "'");
  const example = dealQuestion(text);
  if (example) return turn(example);
  if (/\b(?:send|share|email|publish|post|upload|save|change|approve|waive|mark|verify|update|assign|schedule|monitor|track|then|notify|delete|sign|submit|execute|pay|wait|until|instead|wire|transfer|forward|distribute|negotiate|commit|buy|sell)\b/i.test(text)) return null;
  // A question and its private renderings can share one read. Parse the two
  // clauses independently. Never consume a second goal or change the subject.
  const pair = text.split(/(?:[?!.]+\s+|,?\s+and\s+)(?=(?:please )?(?:draft|prepare|create|make|build|generate|write|export)\b)/i);
  if (pair.length > 1) {
    if (pair.length !== 2) return null;
    const question = singleRequest(pair[0]!);
    const files = singleRequest(pair[1]!, true);
    if (question?.intent !== "closing_readiness" || question.formats.length || !files?.formats.length ||
        (files.reference && files.reference.toLowerCase() !== question.reference?.toLowerCase())) return null;
    return { ...question, formats: files.formats };
  }
  return singleRequest(text, scope === "closing");
}

function singleRequest(text: string, closingContext = false): DealTurn | null {
  const request = text.replace(/^(?:please[, ]+)?(?:(?:could|would|can|will) you (?:please )?)?/i, "");
  const draft = /^(?:(?:b+uild|create|draft|write|generate|make|give|prepare|put together|produce|export)(?: me)? |i (?:need|want) |turn (?:this|that|it|this deal) into )(.+)$/i.exec(request);
  if (draft) {
    const [objects, ...names] = draft[1]!.replace(/ for me\b[!.]*/i, "").split(/ (?:for|on|about|from) /i);
    const parts = objects!.split(/\s*(?:\band\b|[+&,])\s*/i);
    // A file format says nothing about the decision. A neutral "draft it"
    // can inherit closing only from the paired question or a checked reply.
    if (names.length <= 1 && parts.length <= 2 && parts.every(part => deliverable.test(part))
        && (closingContext || /\bclosing\b/i.test(objects!))) {
      const formats = parts.map<DealFormat>(part => /\b(?:memo(?:randum)?|brief|docx)$/i.test(part) ? "memo" : "deck");
      return turn("closing_readiness", names[0], [...new Set(formats)]);
    }
  }
  if (/^(?:recheck (?:closing readiness|the closing conditions)|what(?:'s| is) (?:still )?(?:left|outstanding) (?:before|to) clos(?:e|ing)|what (?:do we need|would it take) to close)$/i.test(request))
    return turn("closing_readiness");
  const ready = /^(?:is (.+?) ready to close|can (?:we )?close (.+?)|what (?:do we (?:still )?need|would it take) to close (.+?)|what(?:'s| is) (?:still )?(?:blocking|holding up|preventing) (.+?) from closing|what(?:'s| is) (?:still )?(?:blocking|holding up) (?:the )?(?:close|closing)(?: (?:for|on|of) (.+?))?)$/i.exec(request);
  if (ready) return turn("closing_readiness", ready.slice(1).find(Boolean));
  if (/^(?:can we close|are we ready to close|what(?:'s| is) (?:still )?(?:blocking|holding up) (?:this|the|our) deal|what (?:do we )?still need to close)$/i.test(request))
    return turn("closing_readiness");
  if (/^why (?:is|are) (?:this|the|our) (?:deal|acquisition|transaction) blocked$/i.test(request))
    return turn("closing_readiness");
  const workspaceQuestion = parseWorkspaceDealQuestion(request);
  if (workspaceQuestion) return turn(workspaceQuestion.intent, workspaceQuestion.reference);
  const query = request.replace(/^(?:what(?:'s| is| are)|which are|how is|show(?: me)?|give me|list|review|check|summarize|tell me about|pull up) (?:the )?/i, "");
  const match = /^(.+?)(?: (?:for|of|on|in) (.+))?$/.exec(query);
  if (!match) return null;
  const intent = dealReadSubject(match[1]!);
  return intent ? turn(intent, match[2]) : null;
}

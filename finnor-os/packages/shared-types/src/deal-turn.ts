import { dealQuestion } from "./workspace-questions";

export type DealIntent = "closing_readiness" | "critical_dependencies" | "open_requests"
  | "open_findings" | "open_deal_risks" | "deal_context" | "deal_workstreams";
export type DealFormat = "memo" | "deck";
export type DealTurn = { intent: DealIntent; reference?: string; formats: DealFormat[] };

const subjects: [DealIntent, RegExp][] = [
  ["closing_readiness", /^(?:(?:current|open|required|outstanding) )?(?:closing readiness|readiness to close|closing (?:checklist|status|conditions|blockers)|blockers to closing)$/i],
  ["critical_dependencies", /^(?:(?:open|critical|unresolved) )?dependencies$/i],
  ["open_requests", /^(?:(?:open|outstanding|pending|unanswered) )?(?:diligence |evidence )?requests$/i],
  ["open_findings", /^(?:open )?(?:diligence )?findings$/i],
  ["open_deal_risks", /^(?:open )?(?:deal )?risks$/i],
  ["deal_context", /^(?:deal )?(?:context|overview|status|summary)$/i],
  ["deal_workstreams", /^(?:deal )?workstreams$/i],
];
const deliverable = /^(?:a |an |the )?(?:(?:draft|closing|deal|investment|ic|committee|investment committee|powerpoint|word) )*(memo(?:randum)?|brief|deck|slides?|slide deck|presentation|pptx?|powerpoint|docx)$/i;

function turn(intent: DealIntent, reference?: string, formats: DealFormat[] = []): DealTurn | null {
  const name = reference?.trim().replace(/^["“]|["”]$/g, "");
  if (!name || /^(?:the )?(?:this|that|the|our|selected|current) (?:deal|transaction|acquisition)$|^(?:this|it|that)$/i.test(name))
    return { intent, formats };
  // The entire remaining phrase must resolve to a single name, code, target or UUID.
  if (name.length > 180 || !/^[\p{L}\p{N}][\p{L}\p{N} &.,'’()_/-]*$/u.test(name)) return null;
  return { intent, reference: name, formats };
}

/** Only complete, read-only requests. A presentation here is a private rendering
 * of one closing snapshot. Sending, filing, editing or scheduling is separate. */
export function parseDealTurn(raw: string): DealTurn | null {
  if (raw.length > 600) return null;
  const text = raw.trim().replace(/^you\s+\d{1,2}:\d\d(?:\s*(?:am|pm))?\s+/i, "")
    .replace(/\s+/g, " ").replace(/[.!?]+$/, "").replace(/’/g, "'");
  const example = dealQuestion(text);
  if (example) return turn(example);
  if (/\b(?:send|share|email|publish|post|upload|save|change|approve|waive|mark|verify|update|assign|schedule|monitor|track|then|notify|delete|sign|submit|execute|pay|wait|until|instead)\b/i.test(text)) return null;
  const request = text.replace(/^(?:please[, ]+)?(?:(?:could|would|can|will) you (?:please )?)?/i, "");
  const draft = /^(?:(?:b+uild|create|draft|write|generate|make|give|prepare|put together|produce|export)(?: me)? |i (?:need|want) |turn (?:this|that|it|this deal) into )(.+)$/i.exec(request);
  if (draft) {
    const [objects, ...names] = draft[1]!.replace(/ for me\b[!.]*/i, "").split(/ (?:for|on|about|from) /i);
    const parts = objects!.split(/\s*(?:\band\b|[+&,])\s*/i);
    if (names.length <= 1 && parts.length <= 2 && parts.every(part => deliverable.test(part))) {
      const formats = parts.map<DealFormat>(part => /\b(?:memo(?:randum)?|brief|docx)$/i.test(part) ? "memo" : "deck");
      return turn("closing_readiness", names[0], [...new Set(formats)]);
    }
  }
  const ready = /^(?:is (.+?) ready to close|can (?:we )?close (.+?)|what(?:'s| is) (?:still )?(?:blocking|holding up|preventing) (.+?) from closing|what(?:'s| is) (?:still )?blocking (?:the )?(?:close|closing)(?: (?:for|on|of) (.+?))?)$/i.exec(request);
  if (ready) return turn("closing_readiness", ready.slice(1).find(Boolean));
  if (/^(?:can we close|are we ready to close|what(?:'s| is) (?:still )?(?:blocking|holding up) (?:this|the|our) deal|what (?:do we )?still need to close)$/i.test(request))
    return turn("closing_readiness");
  const query = request.replace(/^(?:what(?:'s| is| are)|which are|how is|show(?: me)?|give me|list|review|check|summarize|tell me about|pull up) (?:the )?/i, "");
  const match = /^(.+?)(?: (?:for|of|on|in) (.+))?$/.exec(query);
  if (!match) return null;
  const intent = subjects.find(([, pattern]) => pattern.test(match[1]!))?.[0];
  if (!intent || (intent === "deal_context" && !/^deal /i.test(match[1]!))) return null;
  return turn(intent, match[2]);
}

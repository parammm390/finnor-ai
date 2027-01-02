export const MISSING_MONITOR_SCOPE = "Monitoring has not started. Choose a deal or use Redirect to enter its exact name or ID.";

// The composer and intake use the same examples. A selection is only a hint,
// the API still resolves and authorizes the exact deal before executing a read.
export const workspaceExamples = {
  closing_readiness: "Review the current closing conditions and show me what can still block the deal.",
  open_requests: "Which diligence requests still need evidence, and what would satisfy each one?",
  critical_dependencies: "Find the dependencies holding up this deal. Show the owner and source for each.",
  objective_help: "Help me define a bounded objective and the evidence that would verify completion.",
} as const;

const readIntents = ["closing_readiness", "open_requests", "critical_dependencies"] as const;
type WorkspaceDealIntent = (typeof readIntents)[number];
export type WorkspaceDealQuestion = { intent: WorkspaceDealIntent; reference?: string };

function normalize(text: string) {
  return text.trim().replace(/\s+/g, " ").replace(/[?!.]+$/, "").toLowerCase();
}

function unscopedDealQuestion(text: string): WorkspaceDealIntent | null {
  const question = normalize(text);
  for (const intent of readIntents) {
    if (question === normalize(workspaceExamples[intent])) return intent;
  }
  if (/^(?:which|what) (?:open )?(?:diligence )?requests (?:still )?need (?:evidence|a response)$/.test(question)
    || /^(?:show|list)(?: me)? (?:the )?(?:open |outstanding )?diligence requests(?: for this deal)?$/.test(question)) return "open_requests";
  if (/^(?:what(?:'s| is) (?:still )?(?:blocking|holding up) (?:this |the )?(?:closing|close)|what (?:still )?blocks closing|(?:show|list)(?: me)? (?:the )?(?:current |open )?closing conditions)$/.test(question)) return "closing_readiness";
  if (/^(?:which|what) dependencies (?:are )?(?:blocking|holding up) (?:this|the) deal$/.test(question)) return "critical_dependencies";
  return null;
}

const namedQuestions: readonly [WorkspaceDealIntent, RegExp][] = [
  ["closing_readiness", /^what(?:['’]s| is) (?:still )?(?:blocking|stopping|preventing|holding up) (.+?) from closing$/i],
  ["closing_readiness", /^what(?:['’]s| is) (?:still )?(?:blocking|holding up) (?:the )?(?:close|closing) (?:for|on|of) (.+)$/i],
  ["closing_readiness", /^why (?:hasn['’]t|has not) (.+?) closed(?: yet)?$/i],
  ["closing_readiness", /^what (?:still )?blocks closing (?:for|on|of) (.+)$/i],
  ["closing_readiness", /^is (.+?) ready to close$/i],
  ["open_requests", /^(?:what|which) diligence items? (?:are )?(?:still )?missing (?:for|on|in) (.+)$/i],
  ["open_requests", /^(?:what|which) (?:diligence )?requests (?:are )?(?:still )?open (?:for|on|in) (.+)$/i],
  ["critical_dependencies", /^(?:what|which) (?:critical )?dependencies (?:are )?(?:still )?(?:blocking|holding up) (.+)$/i],
  ["critical_dependencies", /^what(?:['’]s| is) (?:still )?holding up (.+)$/i],
];
const actionOrCompound = /\b(?:send|share|email|publish|post|upload|save|change|approve|waive|mark|update|assign|schedule|monitor|track|then|notify|delete|sign|submit|execute|pay|wait|until|instead|wire|transfer|forward|distribute|negotiate|commit|buy|sell|close (?:this|the) deal|and (?:show|list|review|summarize|create|make|draft|complete|file|what|why|how))\b/i;

/** A reference is text for the existing exact-name resolver, never an access grant. */
export function parseWorkspaceDealQuestion(raw: string): WorkspaceDealQuestion | null {
  if (raw.length > 600) return null;
  const question = raw.trim().replace(/\s+/g, " ").replace(/[?!.]+$/, "");
  const local = unscopedDealQuestion(question.replace(/’/g, "'"));
  if (local) return { intent: local };
  for (const [intent, pattern] of namedQuestions) {
    const match = pattern.exec(question);
    if (!match) continue;
    const reference = match[1]!.trim().replace(/^["“]|["”]$/g, "");
    if (/^(?:(?:the )?(?:this|that|the|our|selected|current) (?:deal|transaction|acquisition)|this|it|that)$/i.test(reference)) {
      const legacy = intent === "critical_dependencies" && /^what(?:['’]s| is) (?:still )?holding up (?:this|the|our) deal$/i.test(question);
      return { intent: legacy ? "closing_readiness" : intent };
    }
    if (reference.length > 180 || actionOrCompound.test(reference) ||
        !/^[\p{L}\p{N}][\p{L}\p{N} &.,'’()_/-]*$/u.test(reference)) return null;
    return { intent, reference };
  }
  return null;
}

export function dealQuestion(text: string): WorkspaceDealIntent | null {
  const turn = parseWorkspaceDealQuestion(text);
  return turn && !turn.reference ? turn.intent : null;
}

// Match a complete navigational request, never an arbitrary "find", follow-up
// action, URL, or transcript. Nothing is fetched or sent to a search service.
export function musicSearchTerm(text: string) {
  const question = text.trim().replace(/\s+/g, " ");
  const match = /^(?:please )?(?:help me )?(?:find|show me|look up|give me a link (?:to|for)) (?:a |the )?([\p{L}\d][\p{L}\d '&’-]{0,80}?) (?:songs?|music|tracks?|albums?)(?:\s*[!.?,]+\s*(?:gimme|give me|show me) (?:a |the )?link(?: for it)?)?[!.?]*$/iu.exec(question);
  if (!match || /\b(?:send|share|post|email|text|upload|buy|delete|create|schedule|approve|pay|then|confidential|private|client|deal)\b/i.test(match[1]!)) return null;
  return match[1]!.trim();
}

export function asksForDeals(text: string) {
  return /^(?:(?:which|what) deals (?:do (?:i|we|you) have|can i (?:see|access)|are (?:available|in (?:this|my|our) workspace))|(?:show|list)(?: me)? (?:all )?(?:(?:my|our|the|available) )?deals)$/.test(normalize(text));
}

export function workspaceHelp(text: string) {
  if (asksForDeals(text)) return "Open the deal list to see the deals available to you. Choose one to ask about its open requests or closing conditions.";
  if (dealQuestion(text)) return "Choose a deal first so I can check its records. Your question is still here.";
  if (normalize(text) === normalize(workspaceExamples.objective_help)) {
    return "What needs to change, for which deal, and by when? Name the record that would prove it. For example, ask the deal lead to resolve open requests by Friday and verify each required deliverable against the accepted version. You can review the objective and permissions before starting a mission.";
  }
  if (/^(?:when (?:do i have|is)|what time is|when's|what's) my next (?:meet|meeting|appointment|calendar event)$/.test(normalize(text))) {
    return "I can’t verify your next meeting from this chat. Check your calendar directly or review the calendar sources in Settings. A connected account alone doesn’t confirm a meeting time.";
  }
  const term = musicSearchTerm(text);
  return term ? "Which track by “" + term + "” did you mean? You can search YouTube for that artist. I haven’t verified a specific recording." : null;
}

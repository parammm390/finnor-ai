export const MISSING_MONITOR_SCOPE = "Monitoring has not started. Choose a deal or use Redirect to enter its exact name or ID.";

// The composer and intake use the same examples. A selection is only a hint,
// the API still resolves and authorizes the exact deal before executing a read.
export const workspaceExamples = {
  closing_readiness: "Review the current closing conditions and show me what can still block the deal.",
  open_requests: "Which diligence requests still need evidence, and what would satisfy each one?",
  critical_dependencies: "Find the dependencies holding up this deal. Show the owner and source for each.",
  objective_help: "Help me define a bounded objective and the evidence that would verify completion.",
} as const;

function normalize(text: string) {
  return text.trim().replace(/\s+/g, " ").replace(/[?!.]+$/, "").toLowerCase();
}

export function dealQuestion(text: string) {
  const question = normalize(text);
  for (const intent of ["closing_readiness", "open_requests", "critical_dependencies"] as const) {
    if (question === normalize(workspaceExamples[intent])) return intent;
  }
  if (/^(?:which|what) (?:open )?(?:diligence )?requests (?:still )?need (?:evidence|a response)$/.test(question)
    || /^(?:show|list)(?: me)? (?:the )?(?:open |outstanding )?diligence requests(?: for this deal)?$/.test(question)) return "open_requests";
  if (/^(?:what(?:'s| is) (?:still )?blocking (?:this |the )?(?:closing|close)|(?:show|list)(?: me)? (?:the )?(?:current |open )?closing conditions)$/.test(question)) return "closing_readiness";
  if (/^(?:which|what) dependencies (?:are )?(?:blocking|holding up) (?:this|the) deal$/.test(question)) return "critical_dependencies";
  return null;
}

// Match a complete navigational request, never an arbitrary "find", follow-up
// action, URL, or transcript. Nothing is fetched or sent to a search service.
export function musicSearchTerm(text: string) {
  const question = text.trim().replace(/\s+/g, " ");
  const match = /^(?:please )?(?:help me )?(?:find|show me|look up|give me a link (?:to|for)) (?:a |the )?([\p{L}\d][\p{L}\d '&’-]{0,80}?) (?:songs?|music|tracks?|albums?)(?:\s*[!.?,]+\s*(?:gimme|give me|show me) (?:a |the )?link(?: for it)?)?[!.?]*$/iu.exec(question);
  if (!match || /\b(?:send|share|post|email|text|upload|buy|delete|create|schedule|approve|pay|then|confidential|private|client|deal)\b/i.test(match[1]!)) return null;
  return match[1]!.trim();
}

export function asksForCapitalReview(text: string) {
  return /^(?:what (?:have we learned|did we learn) from (?:our|the) last 100 decisions(?: that should (?:fundamentally )?change how we deploy our next (?:billion dollars|\$1 ?b(?:illion)?))?|(?:show|review) (?:our|the) last 100 (?:investment )?decisions)$/.test(normalize(text));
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

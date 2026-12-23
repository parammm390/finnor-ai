// Generated from finnor-os via tests/native/export-conversation.cjs.
function standaloneGreetingLocale(instruction) {
  const value = instruction.trim().replace(/\s+/g, " ").normalize("NFC");
  if (value.length > 500) return null;
  if (/^(?:h(?:ol|oll)a{1,6})[!.?,\s]*$/i.test(value)) return "es";
  if (/^ol[aá][!.?,\s]*$/i.test(value)) return "pt";
  if (/^(?:hi|hello|h{1,4}e{1,3}y{1,6}a{0,8}|hiya|yo|good\s+(?:morning|afternoon|evening))[!.?,\s]*$/i.test(value)) return "en";
  return null;
}
function legacyGreetingReply(instruction) {
  const locale = standaloneGreetingLocale(instruction);
  if (!locale) return null;
  return {
    en: "Hi! How can I help?",
    es: "\xA1Hola! \xBFEn qu\xE9 puedo ayudarte?",
    pt: "Ol\xE1! Como posso ajudar?"
  }[locale];
}
const SOCIAL_TURN = /^(?:thanks?|thank\s+you|how\s+are\s+you|who\s+are\s+you|are\s+you\s+there|help)[!.?,\s]*$/i;
const CAPABILITY_TURN = /^(?:what(?: all)? can you (?:do|handle)(?: for me)?|what(?: all)? can you help me accomplish|what(?: all)? do you (?:do|handle|support)|how can you help(?: me)?|what can i ask(?: you)?|what are you able to do|help me accomplish)(?: across my business| for private equity| in detail)?$/i;
const CAPABILITY_LIST = /^(?:(?:(?:show|give)(?: me)? )?(?:the )?full capability list|(?:list|show|explain)(?: me)? (?:all (?:of )?)?(?:your|finnor'?s|centropy'?s) (?:capabilities|features)|what are your (?:capabilities|features)|(?:tell|show) me everything you can do)$/i;
const REFINEMENT_WORDS = new Set("no actually please tell show give me like all the things precise thing be more specific list of them detail details in exactly everything each one and explain elaborate further every capability capabilities".split(" "));
const REFINEMENT_SUBJECT = /\b(?:all|everything|every|precise|specific|detail|details|elaborate|capability|capabilities)\b/i;
function normalizedTurn(instruction) {
  return instruction.trim().replace(/\s+/g, " ");
}
function capabilityText(instruction) {
  return instruction.replace(/^(?:hi|hello|hey|hiya|yo)[,!?\s]+/i, "").replace(/[!.?,]+$/, "").trim();
}
function isCapabilityQuestion(instruction) {
  const value = capabilityText(instruction);
  return CAPABILITY_TURN.test(value.replace(/^tell me\s+/i, "")) || CAPABILITY_LIST.test(value);
}
function isCapabilityRefinement(instruction) {
  const value = instruction.toLowerCase().replace(/\ba[l]{3,}\b/g, "all").replace(/\bna+h+\b/g, "no");
  const words = value.replace(/[!.?,]+/g, " ").trim().split(/\s+/);
  return REFINEMENT_SUBJECT.test(value) && words.every((word) => REFINEMENT_WORDS.has(word));
}
function classifyConversationTurn(instruction, options = {}) {
  const value = normalizedTurn(instruction);
  if (!value || value.length > 500) return null;
  if (standaloneGreetingLocale(value) !== null || SOCIAL_TURN.test(value)) return "social";
  if (isCapabilityQuestion(value)) return "capability_discovery";
  if (!isCapabilityRefinement(value)) return null;
  const context = options.conversationContext;
  const current = context?.exactRecentMessages.find((message) => message.role === "user" && message.instructionId === options.instructionId);
  if (!context || !current) return null;
  const preceding = context.exactRecentMessages.filter((message) => message.role === "user" && message.threadId === current.threadId && message.sequence < current.sequence).sort((a, b) => b.sequence - a.sequence);
  for (const message of preceding) {
    const previous = normalizedTurn(message.originalText);
    if (isCapabilityQuestion(previous)) return "capability_discovery";
    if (!isCapabilityRefinement(previous)) break;
  }
  return null;
}
export {
  classifyConversationTurn,
  legacyGreetingReply,
  standaloneGreetingLocale
};

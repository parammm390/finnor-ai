// Preference for an existing, visible economic objective. Neither a new
// instruction nor an effect can be admitted through this read vocabulary.
const topics = {
  since: /\b(?:since yesterday|since the start of yesterday|yesterday(?:'s)? (?:progress|changes|update))\b/,
  capability: /(?:\b(?:tenfold|ten times|10 times|10x)\b|10×)/,
  competition: /\b(?:competitors?|competition|rivals?)\b/,
  refuted: /\b(?:disprov\w*|refut\w*|falsif\w*|pro(?:ve|ved|ven) wrong|ruled out|abandon\w*|invalidat\w*|strateg\w+ (?:failed|changed))\b/,
  inventions: /\b(?:invent\w*|experiments?|prototypes?|hypotheses|designing|developing|building|testing)\b/,
  decisions: /\b(?:decisions?|choices?|trade-?offs?|alternatives?|prioriti\w+|cost of delay|at stake|decide|chose|choose|chosen|selected|reject\w*|pick\w*|plan change\w*)\b/,
  blockers: /\b(?:block\w*|obstacles?|prevent\w*|constraints?|holding us back|stand\w* in the way|bottlenecks?|missing|stopping us)\b/,
  earnings: /\b(?:earn\w*|made|money|profit\w*|cash|costs?|gain\w*|attribut\w*|target gap)\b/,
  discovery: /\b(?:discover\w*|learn\w*|found|find\w*|uncover\w*|new evidence|what's new|what is new)\b/,
  summary: /\b(?:mandate|objective|progress|strategy|update on our goal)\b/,
};
export type MandateQuestion = keyof typeof topics | "challenge" | "clarify";

export function mandateQuestion(raw: string): MandateQuestion | null {
  if (raw.length > 320) return null;
  const text = raw.trim().toLowerCase().replace(/’/g, "'").replace(/[.!?]+$/, "").replace(/\s+/g, " ")
    .replace(/^please[, ]+/, "")
    .replace(/(strategy|plan|priorities|decision) change$/, "$1 changed")
    .replace(/(profit|earnings|money|cash) and (profit|earnings|money|cash)/, "$1 $2");
  if (!/^(?:what|why|which|when|where|who|how|did|is|are|have|can|could|would|will|show|explain|trace|challenge|summari[sz]e|tell me|give me|recheck|i (?:challenge|dispute))\b/.test(text)
      || /[;"]|\.\s|\b(?:send|email|post|write|draft|schedule|run|approve|authorize|execute|buy|sell|pay|transfer|assign|freeze|stop|pause|cancel|delete|replace|change|edit|generate|call|then|instead|publish|recruit|waive|set|also|hire|spend|refund|contact|wire|deploy)\b/.test(text)
      || /\b(?:this deal|that deal|my account|my salary|salary|other (?:company|fund|mandate|objective)|last year|next year|next quarter|last quarter|revenue|stock|ebitda|closing|diligence)\b/.test(text)) return null;
  if (/\b(?:and|or)\b|[!?]/.test(text) && Object.values(topics).some(t => t.test(text))) return "clarify";
  if (/^(?:why|where|how|explain|trace|challenge|i (?:challenge|dispute)|recheck)\b/.test(text) &&
      /\b(?:number|figure|amount|calculation|calculated|source|breakdown)\b|\d/.test(text) && !topics.capability.test(text)) return "challenge";
  return (Object.keys(topics) as (keyof typeof topics)[]).find(k => topics[k].test(text)) ?? null;
}

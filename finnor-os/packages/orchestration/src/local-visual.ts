import { VisualReplySchema, type VisualReplyData } from "../../shared-types/src/interactive-visual"

export type VisualRequest = { local?: VisualReplyData }

// Only route a self-contained illustration. Check the whole instruction,
// including any work requested before a trailing "visualize it".
export function visualRequest(input: string): VisualRequest | undefined {
  const brief = input.trim()
  const match = /^(?:(?:can|could|would|will) you )?(?:please\s+)?(\/visual|visuali[sz]e(?: for me)?|(?:make|create|build|draw|show|generate)(?: me)? (?:an? )?interactive)\s+([\s\S]+)$/i.exec(brief)
  const subject = match?.[2]?.trim()
  if (subject && /^(?:my |the |our )?(?:bots|bot swarm|swarm)[.!?]*$/i.test(subject)) return { local: { source: "swarm" } }
  if (/\b(?:our|my|current|live|latest|actual|this deal|deal|deals|pipeline|approvals?|inbox|diligence|closing|evidence|portfolio|database|retrieve|send|publish|approve|execute|schedule|transfer|export|install|delete)\b/i.test(brief)) return
  if (!match || !subject) {
    if (/\b(?:not|never|don['’]t|without|no|avoid|skip)\s+(?:(?:a|an|any|please|just|to)\s+)?(?:visuali[sz]\w*|interactive|sliders?|show|make|include|add)\b/i.test(brief)) return
    if (/\b(?:fetch|look up|email|share|save|connect|upload|download|remove|assign|watch|monitor|remind|attachments?|files?|spreadsheet|previous|above|bots?|swarm|ticket|queue)\b/i.test(brief)) return
    const illustration = /(?:[.,;:!?\n]\s*|\b(?:please|and|then|also|can you|could you|would you)\s+)visuali[sz]e\b/i
    const interactive = /\b(?:include|add|give me|show me|with|make|build|create|using)\s+(?:(?:an?|the|some|two|one|interactive|working|simple|small|adjustable)\s+)*(?:sliders?|interactive\b|(?:example|model|demo|simulation) I can (?:play with|adjust|interact with))\b/i
    const explore = /\b(?:let me|where I can|as I)\s+(?:change|vary|adjust|drag|tweak|scrub|move)\b/i
    const sensitivity = /^(?:how (?:does|would) (?:changing|varying|increasing|decreasing|doubling|halving)\b[^?]*\baffect\b|what (?:happens|would happen) to [^?]*\bif I (?:double|halve|increase|decrease|vary|adjust)\b)/i
    if (illustration.test(brief) || interactive.test(brief) || explore.test(brief) || sensitivity.test(brief)) return {}
    return
  }

  // /visual always requests a new composition. Only plain, literal series
  // can use the offline readers. Never answer a creative brief from a catalog.
  if (!/^visuali[sz]e$/i.test(match[1]!)) return {}
  const parts = subject.replace(/^(?:compare|steps|sequence|list|timeline|items)\s*:\s*/i, "").split(/\s*(?:,|\n|→|->)\s*/)
  if (parts.some(part => !/^[\p{L}\p{N}._+-]+(?:\s*[:=]\s*-?\d+(?:\.\d+)?)?$/u.test(part))) return {}
  const numeric = parts.map(part => /^([^:=]{1,48}?)\s*[:=]\s*(-?\d+(?:\.\d+)?)$/.exec(part))
  if (numeric.length > 1 && numeric.every(n => n)) {
    const items = numeric.map(n => ({ label: n![1]!, value: Number(n![2]), detail: n![1]! + " · " + n![2] }))
    const local = VisualReplySchema.safeParse({ source: "supplied", document: { version: 1, pages: [
      { mode: "compare", title: "Side by side", items, tone: "sky" },
    ] } })
    if (local.success) return { local: local.data }
  }
  if (parts.length > 1 && /(?:→|->)|^(?:steps|sequence|list|timeline|items)\s*:/i.test(subject)) {
    const items = parts.map((part, i) => ({ label: part, detail: "Step " + (i + 1) + " of " + parts.length }))
    const local = VisualReplySchema.safeParse({ source: "supplied", document: { version: 1, pages: [
      { mode: "sequence", title: "Step by step", items, tone: "lime" },
    ] } })
    if (local.success) return { local: local.data }
  }
  return {}
}

export function visualCaption(reply: VisualReplyData) {
  if (reply.source === "swarm") return "Here’s your swarm. Choose a bot to follow its work."
  if (reply.document.version === 2) return reply.document.description
  const page = reply.document.pages[0]!
  const hint = { deck: "Pick a tile to reveal its story.", sequence: "Scrub through the steps or play the sequence.",
    compare: "Choose a value to compare it with the others.", constellation: "Spin the collection or pick an item.",
    quiz: "Choose an answer to reveal the explanation." }
  return page.title + " · " + hint[page.mode]
}

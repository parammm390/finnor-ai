import { VisualReplySchema, type VisualReplyData } from "../../shared-types/src/interactive-visual"

export type VisualRequest = { local?: VisualReplyData }

// Conservatively route standalone creative requests. Business reads,
// follow-ups and side effects still go through the operating kernel.
export function visualRequest(input: string): VisualRequest | undefined {
  const match = /^(?:(?:can|could|would|will) you )?(?:please\s+)?(\/visual|visuali[sz]e(?: for me)?|(?:make|create|build|draw|show|generate)(?: me)? (?:an? )?interactive)\s+([\s\S]+)$/i.exec(input.trim())
  if (!match) return
  const subject = match[2]!.trim()
  if (/^(?:my |the |our )?(?:bots|bot swarm|swarm)[.!?]*$/i.test(subject)) return { local: { source: "swarm" } }
  if (/\b(?:our|my|current|live|latest|actual|this deal|deal|deals|pipeline|approvals?|inbox|diligence|closing|evidence|portfolio|database|retrieve|send|publish|approve|execute|schedule|transfer|export|install|delete)\b/i.test(subject)) return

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

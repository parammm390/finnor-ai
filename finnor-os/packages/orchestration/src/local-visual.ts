import { VisualReplySchema, type VisualReplyData } from "../../shared-types/src/interactive-visual"

// Optional offline material, rendered through exactly the same document
// language as generated and user-supplied material.
const alphabet = [
  ["🍎", "Apple", "Fell on Newton once. Still puts ‘invented gravity’ on its résumé."],
  ["🍌", "Banana", "Ordered a green suit. Showed up yellow. Went brown during the meeting."],
  ["🌵", "Cactus", "Really wants a hug. The legal team has concerns."],
  ["🦆", "Duck", "Pays every restaurant bill by pointing at its face."],
  ["🥚", "Egg", "Booked a spa day. It was a boiling misunderstanding."],
  ["🐸", "Frog", "Started a podcast. Every episode is about that one time it was a tadpole."],
  ["👻", "Ghost", "Became a window cleaner to be seen through professionally."],
  ["🦛", "Hippo", "Always clicks ‘accept all cookies.’ Deeply disappointed so far."],
  ["🧊", "Ice cube", "Walked into a sauna with a five-year plan."],
  ["🪼", "Jellyfish", "No brain. No inbox. Has achieved work–life balance."],
  ["🦘", "Kangaroo", "Carries a tiny roommate who has never once offered rent."],
  ["🍋", "Lemon", "Life gave it a human. Now what?"],
  ["🌙", "Moon", "Works nights. Changes shape. Blames it on a phase."],
  ["🍜", "Noodles", "Tried to send a straight answer. Got tangled in the details."],
  ["🐙", "Octopus", "Eight sleeves. One arm stuck. Everyone please remain calm."],
  ["🐧", "Penguin", "Wears a tuxedo to go fishing. Has standards."],
  ["👑", "Queen", "Moves in any direction. Still asks the horse for directions."],
  ["🤖", "Robot", "Got a CAPTCHA wrong. Taking the afternoon off to think."],
  ["🐌", "Snail", "Said ‘on my way’ last March. Technically correct."],
  ["🌮", "Taco", "Has a hard shell and spills everything under mild pressure."],
  ["☂️", "Umbrella", "Works one day a month and lives rent-free on a train."],
  ["🌋", "Volcano", "Bottled things up for 900 years. Then sent one very long email."],
  ["🐋", "Whale", "Records ocean sounds to help the ocean fall asleep."],
  ["🩻", "X-ray", "Saw right through the magician. Kept quiet for the kids."],
  ["🪀", "Yo-yo", "Quit three times today. Keeps coming back."],
  ["🦓", "Zebra", "Asked for a barcode tattoo. The artist just handed over a mirror."],
]

export type VisualRequest = { local?: VisualReplyData }

// Conservatively route standalone creative requests. Business reads,
// follow-ups and side effects still go through the operating kernel.
export function visualRequest(input: string): VisualRequest | undefined {
  const match = /^(?:please\s+)?(?:\/visual|visuali[sz]e|(?:make|create|build|draw)(?: me)? an? interactive (?:visuali[sz]ation|chart|diagram|quiz|deck)(?: of| about| for| on)?)\s+([\s\S]+)$/i.exec(input.trim())
  if (!match) return
  const subject = match[1]!.trim()
  if (/^(?:my |the |our )?(?:bots|bot swarm|swarm)[.!?]*$/i.test(subject)) return { local: { source: "swarm" } }
  if (/\b(?:our|my|current|live|latest|actual|this deal|deal|deals|pipeline|approvals?|inbox|diligence|closing|evidence|portfolio|database|retrieve|send|publish|approve|execute|schedule|transfer|export|install|delete)\b/i.test(subject)) return

  if (/^(?:the )?(?:a\s*(?:to|[-–—])\s*z|alphabet)(?:\s+(?:(?:in )?a )?(?:(?:very|really|super) )*(?:funny|silly|hilarious|playful|ridiculous|chaotic)(?: way| manner)?)?[.!?]*$/i.test(subject)) {
    const items = alphabet.map(([glyph, word, line], index) => ({
      label: String.fromCharCode(65 + index), detail: word + " — " + line, glyph,
    }))
    return { local: { source: "library", document: { version: 1,
      pages: [{ mode: "deck", tone: "apricot", title: "The alphabet after hours", items }] } } }
  }
  const parts = subject.replace(/^(?:compare|steps|sequence|list|timeline|items)\s*:\s*/i, "").split(/\s*(?:,|\n|→|->)\s*/)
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
  const page = reply.document.pages[0]!
  const hint = { deck: "Pick a tile to reveal its story.", sequence: "Scrub through the steps or play the sequence.",
    compare: "Choose a value to compare it with the others.", constellation: "Spin the collection or pick an item.",
    quiz: "Choose an answer to reveal the explanation." }
  return page.title + " · " + hint[page.mode]
}

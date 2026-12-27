import { publicSearchPreview } from "./public-search-intent"

export type SourceReview = {
  tool: "search" | "browser" | "python" | "pdf"
  text: string
  input: string
}

// These are local previews. Only the reviewed field is sent, by its own form.
// Never infer permission to disclose a deal from the surrounding conversation.
export function previewSource(raw: string): SourceReview | null {
  const text = raw.trim()
  if (!text || text.length > 20000) return null
  const url = /^(?:(?:please\s+)?(?:open|read|browse|summarize|check)(?: (?:the|this))?(?: (?:page|link|url))?[: ]+)?(https:\/\/[^\s?#@\\]+)$/i.exec(text)?.[1]
  if (url && url.length <= 2048) {
    try {
      const page = new URL(url)
      if (page.port || page.username || page.password || !page.hostname.includes(".")) return null
      return { tool: "browser", input: url, text }
    } catch { return null }
  }
  const code = /^(?:(?:please )?(?:run|execute)(?: this)?(?: python)?[:\s]+)?```(?:python|py)\s*\n([\s\S]+)\n```$/i.exec(text)?.[1]
    ?? /^(?:please )?(?:run|execute) python(?: code)?\s*:\s*([\s\S]+)$/i.exec(text)?.[1]
  if (code && !code.includes("```")) return { tool: "python", input: code, text }
  const question = /^(?:ask (?:a |the |this )?pdf|according to (?:the |this )?pdf|in (?:the |this )?pdf)[:,]\s*(.+)$/i.exec(text)?.[1]
  if (question && question.length <= 10000) return { tool: "pdf", input: question, text }
  return publicSearchPreview(text) ? { tool: "search", input: text, text } : null
}

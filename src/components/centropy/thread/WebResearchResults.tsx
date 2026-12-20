import { z } from "zod"
import type { WorkAggregateView } from "../product/contracts"

export const researchSource = z.object({
  title: z.string().trim().min(1),
  url: z.string().url().refine(value => {
    try {
      const url = new URL(value)
      return ["https:", "http:"].includes(url.protocol) && !url.username && !url.password
    } catch { return false }
  }),
  evidenceKind: z.literal("WEB"),
  provider: z.enum(["parallel", "exa", "firecrawl"]),
  citationId: z.string().min(1),
})
const result = z.object({
  status: z.literal("success"),
  output: z.object({
    spokenSummary: z.string().trim().min(1),
    verification: z.object({ status: z.enum(["verified", "partial"]), verified: z.number().int().positive() }),
    citations: z.array(researchSource).min(1).max(10),
  }),
})

export function readResearch(work: Pick<WorkAggregateView, "read" | "actions" | "receipts" | "inputs">) {
  if (!work.read?.complete || work.inputs?.length !== 1) return []
  const completed = new Set(work.actions.filter(a => a.actionType === "search_web" && a.status === "completed").map(a => a.id))
  return work.receipts.flatMap(receipt => {
    if (!receipt.finalizedAt || receipt.failure || !receipt.domainActionId || !completed.has(receipt.domainActionId)) return []
    const parsed = result.safeParse(receipt.actualResult)
    if (!parsed.success || parsed.data.output.verification.verified !== parsed.data.output.citations.length) return []
    return [{ id: receipt.id, ...parsed.data.output }]
  })
}

export function WebResearchResults({ work }: { work: WorkAggregateView }) {
  return <>{readResearch(work).map(({ id, spokenSummary, citations }) =>
    <article className="ct-turn" data-role="assistant" key={id} aria-label="Public research">
      <strong>Public research</strong>
      <ResearchAnswer spokenSummary={spokenSummary} citations={citations} />
    </article>)}</>
}

export function ResearchAnswer({ spokenSummary, citations }: { spokenSummary: string; citations: z.infer<typeof researchSource>[] }) {
  return <>
      <p style={{ whiteSpace: "pre-wrap" }}>{spokenSummary}</p>
      {citations.length > 0 && <ol>{citations.map((citation, i) => <li key={citation.citationId + i}>
        <a className="ct-turn__link" href={citation.url} target="_blank" rel="noopener noreferrer">{citation.title} · {new URL(citation.url).hostname}</a>
      </li>)}</ol>}
  </>
}

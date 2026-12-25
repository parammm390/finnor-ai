"use client"

import { Download, FileText, Presentation } from "lucide-react"
import { useState } from "react"
import { centropyDownload, centropyGet, CentropyApiError } from "../lib/api"
import { usePrivateRequestScope } from "../lib/use-private-request-scope"
import type { DealFormat } from "../../../../finnor-os/packages/shared-types/src/deal-turn"

export function DealDownloads({ workId, input, formats, asOf, executionId, onUnavailable }: {
  workId: string
  input: string
  formats: DealFormat[]
  asOf: string
  executionId?: string
  onUnavailable: () => void
}) {
  const { key, isCurrent, allowed } = usePrivateRequestScope("closing:" + workId + "/" + input)
  const [loading, setLoading] = useState<DealFormat | null>(null)
  const [error, setError] = useState(false)
  const [expanded, setExpanded] = useState(false)
  async function download(format: DealFormat) {
    if (loading || !isCurrent(key)) return
    const filename = "Closing-" + input.slice(0, 8) + (format === "memo" ? ".docx" : ".pptx")
    setLoading(format)
    setError(false)
    try {
      await centropyDownload(`works/${workId}`, filename, { export: "deal-" + format, input }, {
        isCurrent: () => isCurrent(key),
        beforePublication: async signal => {
          const current = await centropyGet<{ input: string; execution: string }>(`works/${workId}`, { export: "deal-access", input }, signal)
          if (current.input !== input || (executionId && current.execution !== executionId))
            throw new CentropyApiError("Closing snapshot changed.", 409, false)
        },
      })
    } catch (cause) {
      if (!isCurrent(key)) return
      if (cause instanceof CentropyApiError && [401, 403, 404, 409].includes(cause.status)) onUnavailable()
      else setError(true)
    } finally {
      if (isCurrent(key)) setLoading(null)
    }
  }
  const choices: DealFormat[] = expanded ? ["memo", "deck"] : formats
  return <>
    {formats.length < 2 && !expanded && <button type="button" className="ct-turn__link"
      disabled={!allowed || !!loading} onClick={() => setExpanded(true)}>
      {formats.length ? "Show both formats" : "Get memo and deck"} <Download size={14} aria-hidden />
    </button>}
    {choices.length > 0 && <div className="ct-closing-files" role="group" aria-label="Closing drafts">
    {expanded && <small>From this answer · <time dateTime={asOf}>{new Date(asOf).toLocaleString()}</time> · No new search</small>}
    {choices.map(format => {
      const memo = format === "memo"
      const Icon = memo ? FileText : Presentation
      return <button key={format} type="button" disabled={!allowed || !!loading}
        aria-label={memo ? "Download memo" : "Download deck"} onClick={() => void download(format)}>
        <Icon size={19} aria-hidden />
        <span>{memo ? "Closing memo" : "Closing deck"}<small>{loading === format ? "Preparing…" : memo ? "Word · DOCX" : "PowerPoint · PPTX"}</small></span>
        <Download size={15} aria-hidden />
      </button>
    })}
    {error && <p role="alert">The file couldn’t be verified. Please retry the download.</p>}
    </div>}
  </>
}

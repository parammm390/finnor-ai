"use client"

import { useEffect, useState } from "react"
import { z } from "zod"
import { centropyGet } from "../lib/api"
import { userMessage } from "../lib/user-message"

const Page = z.object({
  sourceScopes: z.array(z.object({
    sourceScopeId: z.string().uuid(), sourceKind: z.string(), enabled: z.boolean(),
    freshness: z.object({ state: z.string(), lastSuccessfulSyncAt: z.string().nullable() }),
  })),
  nextCursor: z.string().nullable(),
})

// A configured Graph scope is not evidence of a person's availability.
export function CalendarSources() {
  const [snapshot, setSnapshot] = useState<z.infer<typeof Page> | null>(null)
  const [error, setError] = useState("")
  const [revision, setRevision] = useState(0)
  useEffect(() => {
    let live = true
    async function read() {
      const scopes: z.infer<typeof Page>["sourceScopes"] = []
      let cursor: string | null = null
      for (let page = 0; page < 5 && live; page++) {
        const result = Page.parse(await centropyGet<unknown>("integrations/microsoft-graph/source-scopes", {
          limit: "100", includeDisabled: "true", ...(cursor ? { cursor } : {}),
        }))
        scopes.push(...result.sourceScopes.filter(item => item.sourceKind === "outlook_calendar_view"))
        cursor = result.nextCursor
        if (!cursor) break
      }
      if (live) setSnapshot({ sourceScopes: scopes, nextCursor: cursor })
    }
    void read().catch(cause => { if (live) setError(userMessage(cause, "Calendar sources could not be verified.")) })
    return () => { live = false }
  }, [revision])
  return <section className="ct-calendar" aria-label="Calendar connections">
    <h4>Outlook Calendar</h4>
    {error ? <p role="alert">{error}</p> : !snapshot ? <p role="status">Checking calendar connections…</p> :
      snapshot.sourceScopes.length ? snapshot.sourceScopes.map(item => <p key={item.sourceScopeId}><span className="ct-facts"><span>{item.enabled ? item.freshness.state.replaceAll("_", " ") : "Disabled"}</span><span>{item.freshness.lastSuccessfulSyncAt
          ? `Last synced ${new Date(item.freshness.lastSuccessfulSyncAt).toLocaleString()}` : "No successful sync recorded"}</span></span></p>)
        : <p>No calendar source appeared in the accessible records.</p>}
    {snapshot?.nextCursor && <p>Only the first 500 sources were checked.</p>}
    <p>These are workspace connections. Chat cannot verify your next meeting from these settings.</p>
    <button type="button" onClick={() => { setSnapshot(null); setError(""); setRevision(n => n + 1) }}>Check again</button>
  </section>
}

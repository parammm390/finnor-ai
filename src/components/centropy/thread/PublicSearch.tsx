"use client"

import { useEffect, useRef, useState } from "react"
import { z } from "zod"
import { centropyGet, centropyPost } from "../lib/api"
import { userMessage } from "../lib/user-message"
import { ResearchAnswer, researchSource } from "./WebResearchResults"

const identity = z.object({ id: z.string().uuid(), kind: z.literal("public_search") })
const history = z.object({ runs: z.array(identity).max(1) })
const response = z.object({ run: identity.extend({
  request: z.object({ kind: z.literal("public_search"), query: z.string().trim().min(2).max(400) }),
  status: z.enum(["QUEUED", "RUNNING", "WAITING_PROVIDER", "SUCCEEDED", "FAILED", "UNKNOWN", "CANCELLED"]),
  result: z.unknown(), failureCode: z.string().nullable(),
}) })
type Run = z.infer<typeof response>["run"]
const active = (run: Run | null) => !!run && ["QUEUED", "RUNNING", "WAITING_PROVIDER"].includes(run.status)
const receipt = z.object({
  schema: z.literal("finnor.public-search.v1"),
  spokenSummary: z.string().trim().min(1),
  verification: z.object({
    status: z.enum(["verified", "partial", "unavailable", "not_attempted"]),
    verified: z.number().int().nonnegative(),
  }),
  citations: z.array(researchSource).max(5),
  relevance: z.discriminatedUnion("status", [
    z.object({ status: z.literal("ranked"), citationId: z.string().min(1), model: z.string() }),
    z.object({ status: z.literal("unavailable") }), z.object({ status: z.literal("insufficient_sources") }),
  ]).optional(),
})

export function publicAnswer(value: unknown) {
  const parsed = receipt.safeParse(value)
  if (!parsed.success) return null
  const { verification, citations } = parsed.data
  if (verification.verified !== citations.length) return null
  if (verification.status === "unavailable" || verification.status === "not_attempted")
    return citations.length === 0 ? { ...parsed.data, spokenSummary: verification.status === "not_attempted"
      ? "No results found. Try different search terms."
      : "No pages could be verified. Try a more specific question or include the publisher." } : null
  return citations.length ? parsed.data : null
}

async function readSearch(id: string, signal: AbortSignal) {
  const { run } = response.parse(await centropyGet("capabilities/runs/" + id, undefined, signal))
  if (run.id !== id) throw new Error("Unexpected search")
  return run
}

export function PublicSearch({ review, onAccepted, onDelegate }: {
  review: { text: string } | null
  onAccepted: (query: string) => void
  onDelegate?: () => void
}) {
  const [rankSources, setRankSources] = useState(false)
  const [query, setQuery] = useState("")
  const [run, setRun] = useState<Run | null>(null)
  const [busy, setBusy] = useState(false)
  const [notice, setNotice] = useState("")
  const [refresh, setRefresh] = useState(0)
  const intent = useRef<{ query: string; key: string } | null>(null)
  const controller = useRef<AbortController | null>(null)
  useEffect(() => () => controller.current?.abort(), [])
  const pending = active(run)
  const locked = busy || pending
  const unsure = run?.status === "UNKNOWN"
  const seen = useRef<typeof review>(null)
  const field = useRef<HTMLInputElement>(null)
  useEffect(() => {
    if (!review || locked || seen.current === review) return
    seen.current = review
    setQuery(review.text)
    setNotice("")
    field.current?.focus()
  }, [review, locked])
  const search = query.trim()
  async function request(latest: boolean) {
    if (controller.current || pending) return
    const control = new AbortController()
    controller.current = control
    setBusy(true)
    setNotice("")
    try {
      let next: Run
      if (latest) {
        const { runs } = history.parse(await centropyGet("capabilities/runs", { kind: "public_search", limit: "1" }, control.signal))
        if (!runs[0]) {
          if (!control.signal.aborted) setNotice("No searches saved yet.")
          return
        }
        next = await readSearch(runs[0].id, control.signal)
      } else {
        const signature = JSON.stringify([search, rankSources])
        if (intent.current?.query !== signature) intent.current = { query: signature, key: crypto.randomUUID() }
        next = response.parse(await centropyPost("capabilities/runs", {
          kind: "public_search", query: search, ...(rankSources ? { rankSources: true } : {}), timeoutMs: 90000, idempotencyKey: intent.current.key,
        }, control.signal)).run
        if (next.request.query !== search) throw new Error("Unexpected search")
        intent.current = null
      }
      if (!control.signal.aborted) {
        setQuery(next.request.query)
        setRun(next)
        if (!latest) onAccepted(next.request.query)
      }
    } catch (error) {
      if (!control.signal.aborted) setNotice(userMessage(error, latest ? "Could not load your last search." :
        "Search submission unconfirmed. Retry the same question to reuse this request."))
    } finally {
      controller.current = null
      if (!control.signal.aborted) setBusy(false)
    }
  }

  useEffect(() => {
    if (!run || !active(run)) return
    const control = new AbortController()
    const stop = Date.now() + 95000
    let timer: ReturnType<typeof setTimeout>
    async function check(current: Run) {
      try {
        const next = await readSearch(current.id, control.signal)
        if (next.request.query !== current.request.query) throw new Error("Unexpected search")
        if (control.signal.aborted) return
        if (!active(next)) { setRun(next); return }
        if (Date.now() >= stop) { setNotice("Still waiting for results. Check again to resume."); return }
        timer = setTimeout(() => void check(current), 2000)
      } catch {
        if (!control.signal.aborted) setNotice("Status unavailable. Check again without sending a new request.")
      }
    }
    timer = setTimeout(() => void check(run), 1250)
    return () => { clearTimeout(timer); control.abort() }
  }, [run, refresh])

  const answer = run?.status === "SUCCEEDED" ? publicAnswer(run.result) : null
  const canSearch = !locked && search.length >= 2 && search.length <= 400 && !(unsure && search === run?.request.query)
  return <section className="ct-source-diagnostics ct-public" aria-label="Search the public web">
    <form onSubmit={event => { event.preventDefault(); if (canSearch) void request(false) }}>
      <label htmlFor="ct-public-query">Public question</label>
      <input ref={field} id="ct-public-query" type="search" autoComplete="off" value={query} disabled={locked}
        placeholder="Ask about a company, market or public source" maxLength={400}
        onChange={event => setQuery(event.currentTarget.value)} aria-describedby="ct-public-scope" />
      <small id="ct-public-scope">Only this question goes to web search. Leave out confidential details. Searches use workspace credits.</small>
      <label><input type="checkbox" style={{ width: "auto" }} checked={rankSources} disabled={locked}
        onChange={event => setRankSources(event.currentTarget.checked)} /> Compare the question with public source titles using Voyage</label>
      <div className="ct-public-actions">
        <button type="submit" disabled={!canSearch}>Search the web</button>
        {review && onDelegate && search === review.text && <button type="button" disabled={locked} onClick={onDelegate}>Send through Work instead</button>}
        <button type="button" disabled={locked} onClick={() => void request(true)}>Load last search</button>
      </div>
    </form>
    {notice && <p role="alert">{notice}</p>}
    {busy && <p role="status">Loading search…</p>}
    {run && !busy && <article aria-live="polite">
      <strong>{run.request.query}</strong>
      {answer ? <ResearchAnswer {...answer} /> : pending ? <p>Searching and checking sources…</p> :
        unsure ? <p>Search outcome unknown. Load the last search before retrying.</p> :
        run.status === "SUCCEEDED" ? <p>Could not verify the saved sources.</p> :
        <p>{run.failureCode === "PUBLIC_SEARCH_REQUIRES_WORKSPACE_REVIEW" ? "This workspace requires a review. Submit the question through Work." :
          run.status === "CANCELLED" ? "Search cancelled." : "Search failed. Try again or check the search connection."}</p>}
      {pending && notice && <button type="button" onClick={() => { setNotice(""); setRefresh(n => n + 1) }}>Check again</button>}
    </article>}
  </section>
}

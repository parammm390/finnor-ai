"use client"

import { useSourceReview, type ReviewProps } from "./use-source-review"

import { useEffect, useRef, useState } from "react"
import { z } from "zod"
import { CentropyApiError, centropyGet, centropyPost, uploadResearchPdf } from "../lib/api"
import { userMessage } from "../lib/user-message"
import { AssistantReplyText } from "./AgentMotion"

const source = z.object({ documentId: z.string().uuid(), versionId: z.string().uuid(), sha256: z.string().regex(/^[a-f0-9]{64}$/) })
const summary = z.object({ id: z.string().uuid(), kind: z.enum(["public_browser", "pageindex_index", "pageindex_retrieve"]) })
const response = z.object({ run: summary.extend({
  status: z.enum(["QUEUED", "RUNNING", "WAITING_PROVIDER", "SUCCEEDED", "FAILED", "UNKNOWN", "CANCELLED"]),
  deadlineAt: z.string().datetime({ offset: true }), failureCode: z.string().nullable(),
  sources: z.array(source), result: z.unknown(),
  request: z.object({ idempotencyKey: z.string(), url: z.string().optional(), indexRunIds: z.array(z.string()).optional(), question: z.string().optional() }),
}) })
type Run = z.infer<typeof response>["run"]
type Kind = Run["kind"]
const active = (run: Run | null) => !!run && ["QUEUED", "RUNNING", "WAITING_PROVIDER"].includes(run.status)
const savedStatus = (id: string) => `Check the status of saved run ${id} before retrying.`
const unavailableCode = (code: unknown) => typeof code === "string" &&
  /^(?:PUBLIC_BROWSER_DISABLED|(?:PUBLIC_BROWSER|STEEL|PAGEINDEX(?:_INDEX|_RETRIEVE)?)_NOT_CONFIGURED)$/.test(code)
const retryWhenAvailable = "Research that depends on this provider is paused. Retry when service is available, or continue with authorized workspace reads."
const providerName = (kind: Kind) => kind === "public_browser" ? "browser provider" : "PDF research provider"
const problem = (run: Run) => run.status === "UNKNOWN" ? "The provider did not confirm the outcome. " + savedStatus(run.id)
  : run.failureCode === "PROVIDER_DAILY_SUBMISSION_LIMIT" ? "This workspace has used its daily allowance. The provider did not receive another request."
  : unavailableCode(run.failureCode) ? `The ${providerName(run.kind)} is unavailable. ${retryWhenAvailable}`
  : run.kind === "public_browser" && run.failureCode?.startsWith("STEEL_")
    ? "The browser closed without a verified page. " + (run.failureCode === "STEEL_RESPONSE_FAILED"
      ? "Use a direct link to an approved HTML page without a redirect." : "The session could not read the page.")
  : run.status === "CANCELLED" ? "Request cancelled." : "This run failed. " + (run.failureCode ?? "Check the provider connection.")

function requestProblem(cause: unknown, kind: Kind, savedId: string | undefined, submitting: boolean) {
  const code = cause instanceof CentropyApiError && cause.details && typeof cause.details === "object" && "code" in cause.details
    ? cause.details.code : undefined
  if (unavailableCode(code) || cause instanceof CentropyApiError && cause.retryable) {
    const state = savedId ? savedStatus(savedId) : submitting
      ? "No saved run could be confirmed for this request." : "Could not load any saved run."
    const service = unavailableCode(code) ? `The ${providerName(kind)} is unavailable.` : `Could not reach or confirm a response from the ${providerName(kind)}.`
    return `${state} ${service} ${retryWhenAvailable}`
  }
  return userMessage(cause, savedId ? `Could not refresh the run. ${savedStatus(savedId)}` : submitting
    ? "No saved run could be confirmed. Review the request and retry, or continue with authorized workspace reads."
    : "Could not load any saved run. Try again when the research service is available.")
}
const safeUrl = z.string().url().refine(value => {
  try { const url = new URL(value); return url.protocol === "https:" && !url.username && !url.password && !url.port }
  catch { return false }
})
const page = z.object({ schema: z.literal("finnor.public-browser.v1"), released: z.literal(true), url: safeUrl,
  title: z.string(), heading: z.string(), text: z.string().min(1), links: z.array(z.object({ label: z.string(), url: safeUrl })).max(40) })
const indexed = z.object({ schema: z.literal("finnor.pageindex-evidence.v1"), kind: z.literal("pageindex_index"),
  remoteDocumentId: z.string().min(1), remoteDocumentName: z.string().min(1).optional() })
const identifier = z.string().min(1).max(1024).optional()
const pageNumber = z.number().int().min(1).max(100_000)
const providerCitation = z.object({
  doc_id: identifier, document_id: identifier, document: identifier, filename: identifier, block_id: identifier,
  page: pageNumber.optional(), page_index: pageNumber.optional(),
})
const answer = z.object({ schema: z.literal("finnor.pageindex-evidence.v1"), kind: z.literal("pageindex_retrieve"),
  question: z.string(), results: z.array(z.object({ indexRunId: z.string().uuid(), source, remoteDocumentId: z.string(),
    research: z.object({ choices: z.array(z.object({ message: z.object({ content: z.string().trim().min(1) }) })).min(1) }),
    anchors: z.array(z.object({ pageStart: pageNumber, citationTag: z.string().optional(), source,
      providerCitation: providerCitation.optional() })) })).length(1) })

async function read(kind: Kind, id: string, signal: AbortSignal) {
  const { run } = response.parse(await centropyGet("capabilities/runs/" + id, undefined, signal))
  if (run.kind !== kind || run.id !== id) throw new Error("Unexpected saved run.")
  return run
}

function useRun(kind: Kind) {
  const [run, set] = useState<Run | null>(null)
  const [notice, note] = useState("")
  const [busy, setBusy] = useState(false)
  const lock = useRef<AbortController | null>(null)
  const intent = useRef<{ input: File | string; id: string } | null>(null)
  useEffect(() => () => lock.current?.abort(), [])
  const pending = active(run)
  useEffect(() => {
    if (!run || !active(run) || notice) return
    const control = new AbortController()
    const timer = setTimeout(() => {
      void read(kind, run.id, control.signal).then(value => {
        if (control.signal.aborted) return
        set(value)
        if (active(value) && Date.parse(value.deadlineAt) + 15_000 < Date.now())
          note("The run is overdue. " + savedStatus(value.id))
      }).catch(cause => { if (!control.signal.aborted) note(requestProblem(cause, kind, run.id, false)) })
    }, 3000)
    return () => { clearTimeout(timer); control.abort() }
  }, [kind, run, notice])
  async function start(input?: File | string, body?: Record<string, unknown>) {
    if (lock.current || (pending && !notice)) return
    const control = new AbortController()
    lock.current = control
    setBusy(true)
    note("")
    let savedId: string | undefined
    try {
      let next: Run
      if (input === undefined) {
        savedId = pending || run?.status === "UNKNOWN" ? run?.id : undefined
        if (!savedId) {
          const result = z.object({ runs: z.array(summary).max(1) }).parse(await centropyGet("capabilities/runs", { kind, limit: "1" }, control.signal))
          savedId = result.runs[0]?.id
        }
        if (!savedId) { note("No saved run yet."); return }
        next = await read(kind, savedId, control.signal)
      } else {
        if (intent.current?.input !== input) intent.current = { input, id: crypto.randomUUID() }
        const key = intent.current.id
        if (typeof input === "string") {
          next = response.parse(await centropyPost("capabilities/runs", { ...body, kind, idempotencyKey: key, timeoutMs: 120000 }, control.signal)).run
          if (next.request.idempotencyKey !== key) throw new Error("Unexpected request.")
        } else {
          const { response: result, sha256 } = await uploadResearchPdf(input, key, control.signal)
          next = response.parse(result).run
          if (next.sources.length !== 1 || next.sources[0]?.sha256 !== sha256 || next.request.idempotencyKey !== "pdf:" + key)
            throw new Error("Could not verify this PDF version.")
        }
        if (next.kind !== kind) throw new Error("Unexpected tool.")
        intent.current = null
      }
      if (!control.signal.aborted) { set(next); return next }
    } catch (cause) {
      if (!control.signal.aborted) note(requestProblem(cause, kind, savedId, input !== undefined))
    } finally {
      lock.current = null
      if (!control.signal.aborted) setBusy(false)
    }
  }
  return { run, notice, busy, pending, locked: busy || pending, start, reset: () => { set(null); note("") } }
}

function Saved({ task, label }: { task: ReturnType<typeof useRun>; label: string }) {
  return <button type="button" disabled={task.busy || task.pending && !task.notice} onClick={() => void task.start()}>
    {task.pending || task.run?.status === "UNKNOWN" ? "Check status" : label}
  </button>
}

function Status({ task, message }: { task: ReturnType<typeof useRun>; message: string }) {
  return task.notice ? <p role="alert">{task.notice}</p> : task.busy || task.pending ? <p role="status">{message}</p>
    : task.run && task.run.status !== "SUCCEEDED" ? <p role="alert">{problem(task.run)}</p> : null
}

export function BrowserDesk({ review, onAccepted }: ReviewProps = {}) {
  const task = useRun("public_browser")
  const [url, edit] = useState("")
  useSourceReview(review, task.locked || task.run?.status === "UNKNOWN", edit, "ct-browser-url")
  const { run } = task
  const result = run?.status === "SUCCEEDED" ? page.safeParse(run.result) : null
  const valid = result?.success && run?.request.url && safeUrl.safeParse(run.request.url).success &&
    new URL(run.request.url).href === result.data.url ? result.data : null
  return <section className="ct-source-diagnostics ct-public" aria-label="Read a public page">
    <form onSubmit={e => { e.preventDefault(); if (url.trim()) void task.start(url.trim(), { url: url.trim() }).then(saved => { if (saved?.request.url === url.trim()) onAccepted?.(url.trim()) }) }}>
      <label htmlFor="ct-browser-url">Public page URL</label>
      <input id="ct-browser-url" type="url" autoComplete="off" required maxLength={2048} value={url} disabled={task.locked}
        placeholder="https://www.iana.org/help/example-domains" onChange={event => edit(event.currentTarget.value)} />
      <small>Only the link goes to the browser. Use a supported public HTTPS page without a query string. No sign-in or scripts. Uses workspace credits.</small>
      <details><summary>Supported sources</summary><small>IANA, RFC Editor, example.com, example.org, example.net, SEC, Federal Reserve, BLS, BEA, BIS, ECB, World Bank, IMF, Bank of England, RBI, GOV.UK, UK legislation, W3C, MDN, English Wikipedia, Investor.gov, CBO and FRED.</small></details>
      <div className="ct-public-actions">
        <button type="submit" disabled={task.locked || !url.trim() || run?.status === "UNKNOWN" && url.trim() === run.request.url}>Read page</button>
        <Saved task={task} label="Load last page" />
      </div>
    </form>
    <Status task={task} message="Reading the page in an isolated browser…" />
    {valid ? <article aria-live="polite">
      <strong>{valid.heading || valid.title}</strong><p><span className="ct-facts"><span>{valid.url}</span><span>Browser closed</span></span></p>
      <p style={{ whiteSpace: "pre-wrap" }}>{valid.text}</p>
      {!!valid.links.length && <details open><summary>Links on this page</summary>
        <ul>{valid.links.map((link, i) => <li key={i}><span className="ct-facts"><span>{link.label}</span><span>{link.url}</span></span></li>)}</ul></details>}
    </article> : result && <p role="alert">Could not verify the saved page.</p>}
  </section>
}

type PdfSource = z.infer<typeof source>
function sameSource(a: PdfSource, b: PdfSource) {
  return a.documentId === b.documentId && a.versionId === b.versionId && a.sha256 === b.sha256
}

export function pdfAnswer(index: Run, chat: Run) {
  const doc = indexed.safeParse(index.result), data = answer.safeParse(chat.result)
  if (index.status !== "SUCCEEDED" || chat.status !== "SUCCEEDED" || !doc.success || !data.success ||
      index.sources.length !== 1 || chat.sources.length !== 1 || data.data.question !== chat.request.question ||
      chat.request.indexRunIds?.length !== 1 || chat.request.indexRunIds[0] !== index.id) return null
  const item = data.data.results[0]!, pdf = index.sources[0]!
  if (item.indexRunId !== index.id || doc.data.remoteDocumentId !== item.remoteDocumentId ||
      ![chat.sources[0]!, item.source, ...item.anchors.map(a => a.source)].every(s => sameSource(s, pdf))) return null
  // PageIndex usually returns structured citations. Only its fallback uses literal tags.
  const verifiedTags = new Map<string, number>()
  const names = new Set([item.remoteDocumentId, ...(doc.data.remoteDocumentName ? [doc.data.remoteDocumentName] : [])])
  for (const { pageStart, providerCitation: citation, citationTag } of item.anchors) {
    if (!citation) {
      if (citationTag) verifiedTags.set(citationTag, pageStart)
      continue
    }
    const ids = [citation.doc_id, citation.document_id].filter(id => id !== undefined)
    const files = [citation.document, citation.filename].filter(name => name !== undefined)
    const pages = [citation.page, citation.page_index].filter(n => n !== undefined)
    if ((!ids.length && !files.length) || ids.some(id => id !== item.remoteDocumentId) || files.some(name => !names.has(name)) ||
        !pages.length || pages.some(n => n !== pageStart)) return null
    for (const name of names) {
      const prefix = `<doc=${name};page=${pageStart}`
      verifiedTags.set(prefix + ">", pageStart)
      if (citation.block_id) verifiedTags.set(`${prefix};block=${citation.block_id}>`, pageStart)
    }
  }
  const text = item.research.choices[0]!.message.content.replace(/<doc=[^;>]+;page=(\d+)(?:;block=[^;>]+)?>/g,
    (tag, page) => verifiedTags.get(tag) === Number(page) ? `(page ${Number(page)})` : "(unverified reference)")
  return { text, pages: [...new Set(item.anchors.map(a => a.pageStart))] }
}

export function PdfDesk({ review, onAccepted }: ReviewProps = {}) {
  const index = useRun("pageindex_index"), chat = useRun("pageindex_retrieve")
  const [file, select] = useState<File | null>(null)
  const [question, ask] = useState("")
  useSourceReview(review, index.locked || chat.locked || chat.run?.status === "UNKNOWN", ask, "ct-research-question")
  const ready = index.run?.status === "SUCCEEDED" && index.run.sources.length === 1 && indexed.safeParse(index.run.result).success
  const result = ready && index.run && chat.run?.status === "SUCCEEDED" ? pdfAnswer(index.run, chat.run) : null
  return <section className="ct-source-diagnostics ct-public" aria-label="Research a PDF">
    <form onSubmit={e => { e.preventDefault(); if (file) { chat.reset(); void index.start(file) } }}>
      <label htmlFor="ct-research-pdf">Research PDF</label>
      <input id="ct-research-pdf" type="file" accept=".pdf,application/pdf" disabled={index.locked || chat.locked}
        onChange={event => { select(event.currentTarget.files?.[0] ?? null); index.reset(); chat.reset() }} />
      <small>Finnor saves a copy. Indexing sends the PDF to PageIndex. Asking sends the question. Use only approved material. Up to 10 MiB. Uses workspace credits.</small>
      <div className="ct-public-actions">
        <button type="submit" disabled={!file || index.locked || chat.locked || ready || index.run?.status === "UNKNOWN"}>Index PDF</button>
        <button type="button" disabled={chat.locked || index.busy || index.pending && !index.notice}
          onClick={() => { chat.reset(); void index.start() }}>{index.pending || index.run?.status === "UNKNOWN" ? "Check status" : "Load last PDF"}</button>
      </div>
    </form>
    <Status task={index} message="Indexing the PDF…" />
    <form onSubmit={e => { e.preventDefault(); if (ready && index.run && question.trim())
      void chat.start(JSON.stringify([index.run.id, question.trim()]), { indexRunIds: [index.run.id], question: question.trim() }).then(saved => { if (saved?.request.question === question.trim()) onAccepted?.(question.trim()) }) }}>
      {ready && index.run && <strong><span className="ct-facts"><span>Indexed PDF</span><span>SHA-256 {index.run.sources[0]!.sha256.slice(0, 12)}</span></span></strong>}
      <label htmlFor="ct-research-question">Question for this PDF</label>
      <input id="ct-research-question" value={question} disabled={chat.locked || index.locked} maxLength={10000}
        onChange={e => ask(e.currentTarget.value)} placeholder="Which page supports the revenue figure?" />
      <div className="ct-public-actions">
        <button type="submit" disabled={!ready || !question.trim() || chat.locked || index.locked || chat.run?.status === "UNKNOWN" && chat.run.request.question === question.trim()}>Ask PDF</button>
        {ready && <Saved task={chat} label="Load last PDF answer" />}
      </div>
    </form>
    <Status task={chat} message="Checking the indexed document…" />
    {result ? <article aria-live="polite">
      <strong>{chat.run?.request.question}</strong><AssistantReplyText text={result.text} arriving={false} />
      <p>{result.pages.length ? "Source pages " + result.pages.join(", ") : "PageIndex returned no verifiable page references."}</p>
    </article> : chat.run?.status === "SUCCEEDED" && <p role="alert">The saved answer does not match this PDF version.</p>}
  </section>
}

"use client"

import { useEffect, useState } from "react"
import { z } from "zod"
import { centropyGet } from "../lib/api"
import type { Citation } from "./decision-review"

const metaSchema = z.object({
  documentId: z.string().uuid(), document: z.object({ id: z.string().uuid(), title: z.string() }),
  version: z.object({ id: z.string().uuid() }), semantic: z.object({ kind: z.string(), semanticHash: z.string() }),
})
const pageSchema = z.object({
  semanticHash: z.string(), kind: z.string(), total: z.literal(1), offset: z.literal(0),
  nodes: z.array(z.object({ id: z.string(), hash: z.string(), part: z.string(), kind: z.string(),
    data: z.record(z.string(), z.unknown()) })).length(1),
})

export async function readCitation(ref: Citation, signal: AbortSignal) {
  const { documentId, documentVersionId: versionId, anchorId, anchorHash } = ref
  const [meta, page] = await Promise.all([
    centropyGet(`documents/${documentId}/artifact`, { versionId }, signal).then(value => metaSchema.parse(value)),
    centropyGet(`documents/${documentId}/artifact/ir/${versionId}`, { id: anchorId, limit: "2" }, signal).then(value => pageSchema.parse(value)),
  ])
  const node = page.nodes[0]
  if (meta.documentId !== documentId || meta.document.id !== documentId || meta.version.id !== versionId
    || page.kind !== meta.semantic.kind || page.semanticHash !== meta.semantic.semanticHash
    || !node || node.id !== anchorId || node.hash !== anchorHash) throw new Error("Citation mismatch")
  return { title: meta.document.title, node }
}

export function CitationReader({ citation, live }: { citation: Citation; live?: () => boolean }) {
  const [result, set] = useState<Awaited<ReturnType<typeof readCitation>> | null | undefined>()
  useEffect(() => {
    const request = new AbortController()
    void readCitation(citation, request.signal).then(value => {
      if (!request.signal.aborted) set(!live || live() ? value : null)
    }).catch(() => { if (!request.signal.aborted) set(null) })
    return () => request.abort()
  }, [citation, live])
  if (result === undefined) return <p role="status">Checking the cited version and anchor…</p>
  if (!result) return <p role="alert">The exact citation could not be verified. No other version was opened.</p>
  const { node, title } = result
  const content = ["sheetId", "address", "text", "value", "formula", "cachedValue", "numberFormat"].flatMap(key => {
    const value = node.data[key]
    return ["string", "number", "boolean"].includes(typeof value) ? [{ key, text: String(value) }] : []
  })
  return <article aria-label="Verified citation">
    <strong>{title}</strong>
    <p>{citation.context} · {node.kind} · {node.part}</p>
    {content.length ? <dl>{content.map(row => <div key={row.key}><dt>{row.key}</dt><dd>{row.text}</dd></div>)}</dl>
      : <p>The cited node has no readable text or value.</p>}
    <p>{citation.historical ? "Earlier or unconfirmed head" : "Current at review"} · {citation.documentVersionId}</p>
    <code>{node.id} · {node.hash}</code>
  </article>
}

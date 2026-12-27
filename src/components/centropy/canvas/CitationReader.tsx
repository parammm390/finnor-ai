"use client"

import { useEffect, useState } from "react"
import { z } from "zod"
import { centropyGet } from "../lib/api"
import type { Citation } from "./decision-review"

const digest = z.string().regex(/^[0-9a-f]{64}$/)
const source = z.object({
  documentId: z.uuid(), versionId: z.uuid(), title: z.string(),
  byteSha256: digest, semanticHash: digest, kind: z.string(),
  node: z.object({ id: z.string(), part: z.string(), hash: digest, kind: z.string(), data: z.record(z.string(), z.unknown()) }),
})
type Evidence = z.infer<typeof source>

// OOXML hashes the canonical JSON of the node data. Recompute from the actual
// payload before rendering, even when the returned hash matches the reference.
function canonical(value: unknown): string {
  if (Array.isArray(value)) return "[" + value.map(canonical).join(",") + "]"
  if (value !== null && typeof value === "object") {
    const record = value as Record<string, unknown>
    return "{" + Object.keys(record).sort().map(key => JSON.stringify(key) + ":" + canonical(record[key])).join(",") + "}"
  }
  if (typeof value === "number" && !Number.isFinite(value)) throw new Error("Invalid numeric literal")
  return JSON.stringify(value)
}

async function readAnchor(documentId: string, versionId: string, byteSha256: string, anchorId: string, signal: AbortSignal) {
  signal.throwIfAborted()
  if (!z.uuid().safeParse(documentId).success || !z.uuid().safeParse(versionId).success ||
    !digest.safeParse(byteSha256).success || !anchorId) throw new Error("Incomplete evidence identity")
  const data = source.parse(await centropyGet(`documents/${documentId}/artifact`,
    { versionId, view: "citation", anchorId }, signal))
  signal.throwIfAborted()
  const bytes = new TextEncoder().encode(canonical(data.node.data))
  const hash = await crypto.subtle.digest("SHA-256", bytes)
  const actual = Array.from(new Uint8Array(hash), byte => byte.toString(16).padStart(2, "0")).join("")
  if (signal.aborted || data.documentId !== documentId || data.versionId !== versionId ||
    data.byteSha256 !== byteSha256 || data.node.id !== anchorId || data.node.hash !== actual) throw new Error("Citation mismatch")
  return data
}

export async function readCitation(ref: Citation, signal: AbortSignal) {
  if (!digest.safeParse(ref.anchorHash).success) throw new Error("Missing anchor hash")
  const result = await readAnchor(ref.documentId, ref.documentVersionId, ref.byteSha256, ref.anchorId, signal)
  if (result.node.hash !== ref.anchorHash) throw new Error("Unverified citation")
  return result
}

function cellOf(source: Evidence) {
  const { node, kind } = source
  const { sheetId, sheet, address } = node.data
  if ((kind !== "xlsx" && kind !== "xlsm") || node.kind !== "cell" || typeof sheet !== "string" ||
    typeof sheetId !== "string" || typeof address !== "string" || !sheet || !sheetId || !address ||
    node.id !== "cell:" + sheetId + "!" + address) return null
  return { sheet, sheetId, address }
}

export async function readComparison(ref: Citation, earlier: Evidence, signal: AbortSignal) {
  const earlierCell = cellOf(earlier)
  const pin = ref.comparison
  if (!pin || !ref.historical || !earlierCell || pin.versionId === ref.documentVersionId ||
    earlier.versionId !== ref.documentVersionId || earlier.documentId !== ref.documentId ||
    earlier.byteSha256 !== ref.byteSha256 || earlier.node.hash !== ref.anchorHash || earlier.node.id !== ref.anchorId) {
    throw new Error("No comparable source")
  }
  const result = await readAnchor(ref.documentId, pin.versionId, pin.byteSha256, ref.anchorId, signal)
  const next = cellOf(result)
  if ((pin.anchorHash && result.node.hash !== pin.anchorHash) || !next || next.sheet !== earlierCell.sheet || next.sheetId !== earlierCell.sheetId ||
    next.address !== earlierCell.address || result.node.part !== earlier.node.part || earlier.kind !== result.kind) {
    throw new Error("The worksheet or cell changed")
  }
  return result
}

function EvidenceValue({ evidence, label }: { evidence: Evidence; label: string }) {
  const { node } = evidence
  const fields = [
    ["value", "Value"], ["text", "Text"], ["formula", "Formula"], ["cached", "Cached result"],
    ["cachedValue", "Cached result"], ["calculation", "Calculation"], ["numberFormatCode", "Number format"],
    ["numberFormat", "Number format"],
  ].flatMap(([key, name]) => {
    const value = node.data[key]
    return ["string", "number", "boolean"].includes(typeof value) ? [{ key, name, text: String(value) }] : []
  })
  return <section className="ct-citation__version" aria-label={label}>
    <h4>{label}</h4>
    <small>Version …{evidence.versionId.slice(-8)}</small>
    {fields.length ? <dl>{fields.map(field => <div key={field.key}><dt>{field.name}</dt>
      <dd>{field.text === "" ? "Empty string" : field.text}</dd></div>)}</dl> : <p>No readable text or value in this node.</p>}
    {node.data.formula != null && <p>Cached results may be stale. No recalculation was performed here.</p>}
    <details><summary>Source details</summary>
      <p>Version <code>{evidence.versionId}</code></p>
      <p>Document <code>{evidence.byteSha256}</code></p>
      <p><span className="ct-facts"><span>{node.part}</span><span>{node.id}</span></span></p>
      <p>Anchor <code>{node.hash}</code></p>
    </details>
  </section>
}

function Comparison({ citation, earlier, live }: { citation: Citation; earlier: Evidence; live?: () => boolean }) {
  const [result, set] = useState<Evidence | null>()
  useEffect(() => {
    const request = new AbortController()
    if (live && !live()) return
    void readComparison(citation, earlier, request.signal).then(data => {
      if (!request.signal.aborted) set(!live || live() ? data : null)
    }).catch(() => { if (!request.signal.aborted) set(null) })
    return () => request.abort()
  }, [citation, earlier, live])
  if (result === undefined) return <p role="status">Checking the replacement cell…</p>
  if (!result) return <p role="alert">The replacement cell could not be verified. Only the earlier citation is shown.</p>
  return <EvidenceValue evidence={result} label="Replacement at review" />
}

export function CitationReader({ citation, live }: { citation: Citation; live?: () => boolean }) {
  const [result, set] = useState<Evidence | null>()
  const [compare, show] = useState(false)
  useEffect(() => {
    const request = new AbortController()
    if (live && !live()) return
    void readCitation(citation, request.signal).then(value => {
      if (!request.signal.aborted) set(!live || live() ? value : null)
    }).catch(() => { if (!request.signal.aborted) set(null) })
    return () => request.abort()
  }, [citation, live])
  if (result === undefined) return <p role="status">Checking the cited version and anchor…</p>
  if (!result) return <p role="alert">The exact citation could not be verified. No other version was opened.</p>
  const cell = cellOf(result)
  const canCompare = citation.historical && citation.comparison && cell
  return <article aria-label="Verified citation">
    <strong>{result.title}</strong>
    <p><span className="ct-facts"><span>{citation.context}</span><span>{cell ? cell.sheet + " " + cell.address : result.node.kind}</span></span></p>
    {canCompare && <button type="button" aria-expanded={compare} onClick={() => {
      if (!live || live()) show(value => !value)
    }}>{compare ? "Hide comparison" : "Compare the same cell"}</button>}
    <div className="ct-citation__values">
      <EvidenceValue evidence={result} label={citation.historical ? "Earlier citation" : "Current at review"} />
      {canCompare && compare && <Comparison earlier={result} citation={citation} live={live} />}
    </div>
    {canCompare && compare && <p>Both values come from the same worksheet and cell address. Any earlier vote still applies only to its original evidence.</p>}
  </article>
}

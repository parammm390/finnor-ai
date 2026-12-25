"use client"

import { lazy, Suspense, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react"
import { ArrowRight } from "lucide-react"
import { centropyGet } from "@/components/centropy/lib/api"
import type { EditableSlideText } from "./ArtifactPresentationEditor"
import { ArtifactSpreadsheetEditor } from "./ArtifactSpreadsheetEditor"
import { ArtifactLocationSchema, ArtifactWindowSchema, sameArtifactIdentity, validArtifactWindow, type ArtifactInspectionPlan, type ArtifactNode, type ArtifactWindow } from "./artifact-inspection-contract"
import { InspectionWindow, saveInspectionPosition, useInspectionWindows, type InspectionPage } from "./InspectionWindow"
import { userMessage } from "../lib/user-message"

const ArtifactDocumentEditor = lazy(() => import("./ArtifactDocumentEditor").then(module => ({ default: module.ArtifactDocumentEditor })))
const ArtifactPresentationEditor = lazy(() => import("./ArtifactPresentationEditor").then(module => ({ default: module.ArtifactPresentationEditor })))

const A1 = /^\$?[A-Z]{1,3}\$?[1-9]\d{0,6}(?::\$?[A-Z]{1,3}\$?[1-9]\d{0,6})?$/i
const decodePage = ({ section, range, offset, total, nodes }: ArtifactWindow): InspectionPage<ArtifactNode> =>
  ({ section, range, offset, total, records: nodes })

function scalar(value: unknown): string {
  return typeof value === "string" || typeof value === "number" || typeof value === "boolean"
    ? String(value) : value == null ? "Not recorded" : "Structured value"
}

export function artifactPositionKey(principalId: string, documentId: string, versionId: string) {
  return `centropy:artifact-window:${principalId}:${documentId}:${versionId}`
}

export function ArtifactInspection({
  plan, kind, principalId, pinnedVersionId, readOnly, isCurrent, onVersionCreated, children,
}: {
  plan: ArtifactInspectionPlan; kind: string; principalId: string; pinnedVersionId?: string;
  readOnly: boolean; isCurrent: () => boolean; onVersionCreated: (versionId: string) => void;
  children: (anchors: ArtifactNode[], locate: (id: string, hash: string) => void) => ReactNode;
}) {
  const { documentId, versionId, semanticHash, sections, windowSize } = plan
  const readPinnedVersion = (query: Record<string, string>, signal: AbortSignal) =>
    centropyGet<unknown>(`documents/${documentId}/artifact/ir/${versionId}`, query, signal)
  const windows = useInspectionWindows(decodePage(plan.first), windowSize, isCurrent, async (location, signal) => {
    const result = ArtifactWindowSchema.parse(await readPinnedVersion({
      view: "window", semanticHash, section: location.section, range: location.range, offset: String(location.offset),
    }, signal))
    if (!validArtifactWindow(plan, result)) throw new Error("The content did not match the pinned artifact version.")
    return decodePage(result)
  })
  const { page, show } = windows
  const selected = sections.find(section => section.id === page.section)!
  const workbook = kind === "xlsx" || kind === "xlsm"
  const selectable = sections.filter(section => section.kind === (workbook ? "worksheet" : "slide"))
  const [range, setRange] = useState(plan.first.range)
  const [rangeError, setRangeError] = useState<string | null>(null)
  const [finding, setFinding] = useState(false)
  const [findError, setFindError] = useState<string | null>(null)
  const [target, setTarget] = useState<{ section: string; ordinal: number } | null>(null)
  const findRequest = useRef<AbortController | null>(null)
  const positionKey = artifactPositionKey(principalId, documentId, versionId)

  useEffect(() => { saveInspectionPosition(positionKey, semanticHash, page) }, [page, positionKey, semanticHash])
  useEffect(() => () => findRequest.current?.abort(), [])
  useLayoutEffect(() => {
    if (target && target.section === page.section && !page.range &&
        target.ordinal >= page.offset && target.ordinal < page.offset + page.records.length) setTarget(null)
  }, [page, target])

  function open(section: string, exactRange = "") {
    findRequest.current?.abort()
    setFinding(false)
    setFindError(null)
    setRange(exactRange)
    setRangeError(null)
    setTarget(null)
    show({ section, range: exactRange, offset: 0 })
  }

  function locate(id: string, hash: string) {
    if (!isCurrent()) return
    findRequest.current?.abort()
    const controller = new AbortController()
    findRequest.current = controller
    setFinding(true)
    setFindError(null)
    const current = () => !controller.signal.aborted && isCurrent()
    void readPinnedVersion({ view: "locate", semanticHash, anchorId: id, anchorHash: hash }, controller.signal).then(raw => {
      if (!current()) return
      const result = ArtifactLocationSchema.parse(raw)
      if (result.anchorId !== id || result.anchorHash !== hash || !sameArtifactIdentity(plan, result) ||
          !sections.some(section => section.id === result.section && result.ordinal < section.total)) {
        throw new Error("The citation did not match this artifact version.")
      }
      setRange("")
      setRangeError(null)
      setTarget(result)
      show({ section: result.section, range: "", offset: Math.floor(result.ordinal / windowSize) * windowSize })
    }).catch(cause => { if (current()) setFindError(userMessage(cause, "The exact citation could not be located.")) })
      .finally(() => { if (current()) setFinding(false) })
  }

  function versionCreated(nextVersionId: string) {
    if (!isCurrent()) return
    // Carry coordinates forward. The next version must supply its own hashes.
    saveInspectionPosition(artifactPositionKey(principalId, documentId, nextVersionId), "", page)
    onVersionCreated(nextVersionId)
  }

  const position = (index: number) => ({ "data-inspection-ordinal": page.offset + index, tabIndex: -1 })
  const cells = page.records.flatMap(node => node.kind === "cell" && typeof node.data.sheetId === "string" && typeof node.data.address === "string"
    ? [{ id: node.id, hash: node.hash, sheetId: node.data.sheetId, address: node.data.address, value: node.data.value,
      formula: typeof node.data.formula === "string" ? node.data.formula : null }] : [])
  const paragraphs = page.records.flatMap(node => node.kind === "paragraph" && node.data.editable === true && typeof node.data.text === "string"
    ? [{ id: node.id, hash: node.hash, text: node.data.text }] : [])
  const shapes: EditableSlideText[] = page.records.flatMap(node => (node.kind === "shape" || node.kind === "tableCell") && node.data.editable === true && typeof node.data.text === "string" && node.data.text.trim()
    ? [{ id: node.id, hash: node.hash, kind: node.kind, text: node.data.text,
      name: typeof node.data.name === "string" && node.data.name.trim() ? node.data.name : node.kind === "tableCell" ? "Table cell" : "Text shape" }] : [])
  const heading = selected.kind === "anchors" ? selected.title : workbook ? "Workbook" : kind === "pptx" ? "Presentation slides" : selected.title

  return <>
    <section className="ct-artifact__section">
      <h3>{heading}</h3>
      {selectable.length > 8 ? <label>{workbook ? "Worksheet" : "Slide"} <select value={selected.id} onChange={event => open(event.target.value)}>
        {selected.kind === "anchors" ? <option value="anchors">Semantic anchors</option> : null}
        {selectable.map(section => <option key={section.id} value={section.id}>{section.title}</option>)}
      </select></label> : selectable.length ? <div className="ct-artifact__nav">{selectable.map(section =>
        <button type="button" key={section.id} aria-pressed={selected.id === section.id} onClick={() => open(section.id)}>{section.title}</button>
      )}</div> : null}
      {sections.length > 1 ? <div className="ct-artifact__nav">
        <button type="button" aria-pressed={selected.kind === "anchors"} onClick={() => open(selected.kind === "anchors" ? sections.find(section => section.kind !== "anchors")!.id : "anchors")}>
          {selected.kind === "anchors" ? "Back to artifact content" : "Browse all semantic anchors"}
        </button>
      </div> : null}
      {selected.kind === "worksheet" ? <>
        <form className="ct-artifact__range" onSubmit={event => {
          event.preventDefault()
          const value = range.trim().toUpperCase()
          if (!A1.test(value)) { setRangeError("Enter an A1 cell or range such as A1:D20."); return }
          open(selected.id, value)
        }}>
          <label>Inspect exact range<input value={range} onChange={event => { setRange(event.target.value); setRangeError(null) }} maxLength={32} placeholder="A1:D20" /></label>
          <button type="submit">Read range <ArrowRight size={13} /></button>
          {page.range ? <button type="button" onClick={() => open(selected.id)}>Show full worksheet</button> : null}
        </form>
        {rangeError ? <p role="alert" className="ct-artifact__error-text">{rangeError}</p> : null}
        {page.range ? <p>Exact range {page.range}</p> : null}
      </> : null}
      {finding ? <p role="status">Locating the exact citation…</p> : null}
      {findError ? <p role="alert">{findError}</p> : null}
      <InspectionWindow window={windows} label={`${selected.title} inspection window`} focusOrdinal={target?.section === selected.id && !page.range ? target.ordinal : null}>
        {selected.kind === "worksheet" ? <div className="ct-artifact__cells" role="table" aria-label="Recorded worksheet cells" aria-rowcount={page.total + 1}>
          <div role="row" aria-rowindex={1}><strong role="columnheader">Cell</strong><strong role="columnheader">Stored value or formula</strong></div>
          {page.records.map((cell, index) => <div role="row" aria-rowindex={page.offset + index + 2} key={`${cell.id}:${index}`} {...position(index)}>
            <span role="cell">{scalar(cell.data.address)}</span><span role="cell">{cell.data.formula != null
              ? `=${scalar(cell.data.formula)} cached ${scalar(cell.data.cached)} ${scalar(cell.data.calculation)}` : scalar(cell.data.value)}</span>
          </div>)}
        </div> : selected.kind === "slide" ? <div className="ct-artifact__slide">
          <span>{selected.title.toUpperCase()}</span>{page.records.length ? page.records.map((node, index) => <p key={node.id} {...position(index)}>{scalar(node.data.text)}</p>) : <p>No text shapes are recorded for this slide.</p>}
        </div> : selected.kind === "document" ? <div className="ct-artifact__document">
          {page.records.map((node, index) => <p key={`${node.id}:${index}`} data-style={scalar(node.data.style)} {...position(index)}>{scalar(node.data.text)}</p>)}
        </div> : selected.kind === "pdf" ? <div className="ct-artifact__document">
          {page.records.map((node, index) => <section key={node.id} {...position(index)}><h4>Page {scalar(node.data.page)}</h4><p>{String(node.data.text || node.data.status || "No text recorded")}</p></section>)}
        </div> : <ul>{page.records.map((node, index) => <li key={`${node.id}:${index}`} {...position(index)}><span className="ct-facts"><span>{node.kind}</span><span>{node.id}</span></span></li>)}</ul>}
      </InspectionWindow>
    </section>
    {!readOnly && selected.kind === "worksheet" ? <ArtifactSpreadsheetEditor key={selected.id} documentId={documentId} versionId={versionId} cells={cells} onVersionCreated={versionCreated} /> : null}
    {!readOnly && selected.kind === "document" ? <Suspense fallback={<p role="status">Opening the document editor…</p>}><ArtifactDocumentEditor documentId={documentId} versionId={versionId} pinnedVersionId={pinnedVersionId} paragraphs={paragraphs} onVersionCreated={versionCreated} /></Suspense> : null}
    {!readOnly && selected.kind === "slide" ? <Suspense fallback={<p role="status">Opening the slide editor…</p>}><ArtifactPresentationEditor key={selected.id} documentId={documentId} versionId={versionId} pinnedVersionId={pinnedVersionId} slideLabel={selected.title} textNodes={shapes} onVersionCreated={versionCreated} /></Suspense> : null}
    {children(page.records, locate)}
  </>
}

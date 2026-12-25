"use client"

import Link from "next/link"
import { lazy, Suspense, useCallback, useEffect, useRef, useState, type ReactNode } from "react"
import { ArrowLeft, Download, FileText, GitCompareArrows, RefreshCw } from "lucide-react"
import { z } from "zod"
import { centropyDownload, centropyGet, uploadWorkFile } from "@/components/centropy/lib/api"
import type { IcWorkspace } from "@/components/centropy/product/contracts"
import { ArtifactGovernanceDesk } from "./ArtifactGovernanceDesk"
import { ArtifactInspection, artifactPositionKey } from "./ArtifactInspection"
import { ArtifactPlanSchema, sameArtifactIdentity, validArtifactWindow } from "./artifact-inspection-contract"
import { readInspectionPosition } from "./InspectionWindow"
import { useCentropyAuth } from "../lib/centropy-auth"
import { userMessage } from "../lib/user-message"
import { usePrivateRequestScope } from "../lib/use-private-request-scope"

const DocumentCapabilityDesk = lazy(() => import("./DocumentCapabilityDesk").then(module => ({ default: module.DocumentCapabilityDesk })))
const ArtifactRecordControls = lazy(() => import("./ArtifactRecordControls").then(module => ({ default: module.ArtifactRecordControls })))
const ArtifactPublicationDesk = lazy(() => import("./ArtifactPublicationDesk").then(module => ({ default: module.ArtifactPublicationDesk })))
const ArtifactIcHandoff = lazy(() => import("./ArtifactIcHandoff").then(module => ({ default: module.ArtifactIcHandoff })))
const ArtifactPacketPrep = lazy(() => import("./ArtifactPacketPrep").then(module => ({ default: module.ArtifactPacketPrep })))

const UUID = z.string().uuid()
const RowSchema = z.object({ id: UUID }).passthrough()
const ArtifactMetaSchema = z.object({
  documentId: UUID,
  document: z.object({ id: UUID, title: z.string() }).passthrough(),
  version: RowSchema,
  versions: z.array(RowSchema),
  semantic: z.object({ kind: z.string(), semanticHash: z.string(), nodeCount: z.number().int().nonnegative(), warnings: z.array(z.string()), calculationStatus: z.string() }).passthrough(),
  inspection: ArtifactPlanSchema,
  comments: z.array(z.record(z.string(), z.unknown())), reviews: z.array(z.record(z.string(), z.unknown())),
  bindings: z.array(z.record(z.string(), z.unknown())), lineage: z.array(z.record(z.string(), z.unknown())),
  publications: z.array(z.record(z.string(), z.unknown())), providerCreations: z.array(z.record(z.string(), z.unknown())),
}).passthrough()
const DiffSchema = z.object({ left: UUID, right: UUID, changes: z.array(z.object({ id: z.string(), kind: z.string() }).passthrough()) }).passthrough()
const PinnedProjectionSchema = z.object({
  documentId: UUID, documentVersionId: UUID, documentTitle: z.string(),
  versionOrdinal: z.number().int().optional(), format: z.string().optional(),
  parseStatus: z.string().nullable().optional(), fidelityStatus: z.string().nullable().optional(),
  calculationStatus: z.string().nullable().optional(), reviewState: z.string().nullable().optional(),
  citationCount: z.number().int().nonnegative().optional(), sizeBytes: z.number().int().nonnegative().optional(),
  createdAt: z.string().optional(),
}).passthrough()

type ArtifactMeta = z.infer<typeof ArtifactMetaSchema>
type Diff = z.infer<typeof DiffSchema>
type ArtifactState = { meta: ArtifactMeta | null; error: string | null; loading: boolean }
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i
function field(value: unknown, key: string): string | null { const data = value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : null; const raw = data?.[key] ?? data?.[key.replace(/[A-Z]/g, (letter) => `_${letter.toLowerCase()}`)]; return typeof raw === "string" && raw.trim() ? raw : null }
const label = (value: string) => value.replace(/([a-z0-9])([A-Z])/g, "$1 $2").replaceAll("_", " ").toLowerCase()

type ArtifactCanvasProps = { uploadScope?: { workId: string; inputId: string }; linkedWork?: { id: string; initialInstruction: string } | null; documentId: string; initialVersionId: string; pinnedVersionId?: string; readOnly?: boolean; pinnedProjection?: Record<string, unknown>; ic?: IcWorkspace | null; icReady?: boolean; isWorkDeck?: boolean; onIcRefresh?: () => void; onSelectIcCase?: (id: string) => void; onClose: () => void; onVersionChange?: (versionId: string) => void }

export function ArtifactCanvas(props: ArtifactCanvasProps) {
  const [selection, setSelection] = useState({ documentId: props.documentId, initialVersionId: props.initialVersionId, versionId: props.initialVersionId })
  const versionId = selection.documentId === props.documentId && selection.initialVersionId === props.initialVersionId ? selection.versionId : props.initialVersionId
  const { session } = useCentropyAuth()
  const scope = usePrivateRequestScope(`artifact:${props.documentId}:${versionId}:${props.uploadScope?.workId ?? ""}:${props.uploadScope?.inputId ?? ""}`)
  return <ArtifactVersion key={scope.key} {...props} versionId={versionId} principalId={session?.user.id ?? ""} scope={scope} onSelectVersion={(nextVersionId) => {
    setSelection({ documentId: props.documentId, initialVersionId: props.initialVersionId, versionId: nextVersionId })
    props.onVersionChange?.(nextVersionId)
  }} />
}

function ArtifactVersion({ uploadScope, linkedWork, documentId, pinnedVersionId, pinnedProjection, readOnly = false, ic, icReady, isWorkDeck, onIcRefresh, onSelectIcCase, onClose, versionId, principalId, scope, onSelectVersion }: ArtifactCanvasProps & {
  versionId: string; principalId: string; scope: ReturnType<typeof usePrivateRequestScope>; onSelectVersion: (versionId: string) => void
}) {
  const [state, setState] = useState<ArtifactState>({ meta: null, error: null, loading: true })
  const [compareId, setCompareId] = useState("")
  const [diff, setDiff] = useState<Diff | null>(null)
  const [diffError, setDiffError] = useState<string | null>(null)
  const [diffLoading, setDiffLoading] = useState(false)
  const [downloading, setDownloading] = useState(false)
  const [downloadError, setDownloadError] = useState<string | null>(null)

  const diffRequest = useRef(0)
  const { key: scopeKey, allowed: scopeAllowed, isCurrent: scopeIsCurrent } = scope
  const isCurrent = () => scopeIsCurrent(scopeKey)

  const [uploading, setUploading] = useState(false)
  async function upload(file: File) {
    if (uploading || !isCurrent() || !uploadScope || readOnly || pinnedVersionId || !state.meta) return
    setUploading(true)
    setDownloadError(null)
    try {
      const next = await uploadWorkFile({...uploadScope,documentId,expectedHead:versionId},file,isCurrent)
      if (isCurrent()) onSelectVersion(next)
    } catch (error) {
      if (isCurrent()) setDownloadError(userMessage(error,"Refresh this Work and verify the current document version before retrying."))
    } finally { if (isCurrent()) setUploading(false) }
  }

  async function download() {
    if (!isCurrent() || !state.meta || downloading) return
    setDownloading(true); setDownloadError(null)
    try {
      await centropyDownload(`documents/${documentId}`, `${state.meta.document.title.replace(/\.[a-z0-9]+$/i, "")}.${state.meta.semantic.kind}`, { versionId }, { isCurrent })
    } catch (cause) { if (isCurrent()) setDownloadError(userMessage(cause, "Artifact download unavailable")) }
    finally { if (isCurrent()) setDownloading(false) }
  }

  useEffect(() => {
    if (!scopeAllowed) { setState({ meta: null, error: "The private workspace is unavailable.", loading: false }); return }
    if (!UUID_PATTERN.test(documentId) || !UUID_PATTERN.test(versionId)) { setState({ meta: null, error: "The document or version identifier is invalid.", loading: false }); return }
    const controller = new AbortController()
    const current = () => !controller.signal.aborted && scopeIsCurrent(scopeKey)
    const saved = readInspectionPosition(artifactPositionKey(principalId, documentId, versionId))
    const params: Record<string, string> = saved ? {
      section: saved.section, range: saved.range, offset: String(saved.offset), semanticHash: saved.revision,
    } : {}
    setState({ meta: null, error: null, loading: true })
    void centropyGet<unknown>(`documents/${documentId}/artifact`, { versionId, view: "inspection", ...params }, controller.signal)
      .then(raw => {
        if (!current()) return
        const meta = ArtifactMetaSchema.parse(raw)
        if (meta.documentId !== documentId || meta.document.id !== documentId || meta.version.id !== versionId || !meta.versions.some(version => version.id === versionId) ||
            !sameArtifactIdentity({ documentId: meta.documentId, versionId, semanticHash: meta.semantic.semanticHash }, meta.inspection) ||
            !validArtifactWindow(meta.inspection, meta.inspection.first)) {
          throw new Error("Artifact metadata and semantic content did not match the pinned document version.")
        }
        setState({ meta, error: null, loading: false })
      })
      .catch(cause => { if (current()) setState({ meta: null, error: userMessage(cause, "Artifact read unavailable"), loading: false }) })
    return () => controller.abort()
  }, [documentId, principalId, versionId, scopeKey, scopeAllowed, scopeIsCurrent])

  const meta = state.meta
  const focusDraftTitle = useCallback((node: HTMLHeadingElement | null) => node?.focus(), [])
  const selectedVersionReady = meta?.version.id === versionId
  const pinned = PinnedProjectionSchema.safeParse(pinnedProjection)
  const fallback = pinnedVersionId && pinned.success && pinned.data.documentId === documentId && pinned.data.documentVersionId === pinnedVersionId ? pinned.data : null
  function selectVersion(nextVersionId: string) {
    if (isCurrent()) onSelectVersion(nextVersionId)
  }

  async function compareVersions() {
    if (!isCurrent() || !compareId || !UUID_PATTERN.test(compareId) || !meta?.versions.some((version) => version.id === compareId) || compareId === versionId) return
    const request = ++diffRequest.current
    const current = () => isCurrent() && request === diffRequest.current
    setDiffLoading(true); setDiffError(null); setDiff(null)
    try {
      const result = DiffSchema.parse(await centropyGet<unknown>(`documents/${documentId}/artifact/diff`, { left: compareId, right: versionId }))
      if (!current()) return
      if (result.left !== compareId || result.right !== versionId) throw new Error("Artifact diff returned a different version pair.")
      setDiff(result)
    } catch (cause) { if (current()) setDiffError(userMessage(cause, "Diff unavailable")) }
    finally { if (current()) setDiffLoading(false) }
  }

  return <div className="ct-artifact">
    {!readOnly && <ArtifactDisclosure summary="Document intelligence extraction and analysis">
      <DocumentCapabilityDesk documentId={documentId} versionId={versionId} />
    </ArtifactDisclosure>}
    <header><button type="button" onClick={onClose}><ArrowLeft size={16} /> Back to Investigation Canvas</button><span>ARTIFACT / EXACT VERSION</span><button type="button" disabled={downloading || !selectedVersionReady} onClick={() => void download()}><Download size={16} /> {downloading ? "Downloading…" : "Download exact version"}</button><button type="button" onClick={() => scope.invalidate()} aria-label="Refresh artifact"><RefreshCw size={16} /></button></header>
    {uploadScope && selectedVersionReady && !readOnly && !pinnedVersionId && meta && ["xlsx","pptx","docx"].includes(meta.semantic.kind) &&
      <label>{uploading ? "Verifying file…" : "Upload the next version for this Work"}
        <input type="file" accept={"." + meta.semantic.kind} disabled={uploading} onChange={event => {
          const file = event.target.files?.[0]
          event.target.value = ""
          if (file) void upload(file)
        }} />
      </label>}
    {downloadError ? <p role="alert" className="ct-artifact__error-text">{downloadError}</p> : null}
    {state.loading ? <p role="status">Reading the persisted artifact and semantic content…</p> : null}
    {!state.loading && meta && !selectedVersionReady ? <p role="status">Loading the selected exact version…</p> : null}
    {state.error ? <div className="ct-artifact__error" role="alert"><h2>Artifact content unavailable</h2><p>{state.error}</p><button type="button" onClick={() => scope.invalidate()}>Retry Artifact OS read</button></div> : null}
    {state.error && fallback ? <section className="ct-artifact__fallback"><p role="status">Some records are unavailable.</p><h2>{fallback.documentTitle}</h2><p>The IC service verifies this exact document version. Artifact content, anchors, and editing cannot be shown until the Artifact OS read succeeds.</p><dl><div><dt>Document</dt><dd>{fallback.documentId}</dd></div><div><dt>Version</dt><dd>{fallback.documentVersionId}</dd></div>{fallback.versionOrdinal ? <div><dt>Ordinal</dt><dd>{fallback.versionOrdinal}</dd></div> : null}{fallback.format ? <div><dt>Format</dt><dd>{fallback.format.toUpperCase()}</dd></div> : null}{fallback.parseStatus ? <div><dt>Parse</dt><dd>{label(fallback.parseStatus)}</dd></div> : null}{fallback.fidelityStatus ? <div><dt>Fidelity</dt><dd>{label(fallback.fidelityStatus)}</dd></div> : null}{fallback.calculationStatus ? <div><dt>Calculation</dt><dd>{label(fallback.calculationStatus)}</dd></div> : null}{fallback.reviewState ? <div><dt>Review</dt><dd>{label(fallback.reviewState)}</dd></div> : null}</dl></section> : null}
    {meta && selectedVersionReady ? <>
      <div className="ct-artifact__intro"><span>{meta.semantic.calculationStatus.replaceAll("_", " ")}</span><h2 ref={linkedWork ? focusDraftTitle : undefined} tabIndex={linkedWork ? -1 : undefined}>{meta.document.title}</h2>
        {linkedWork && <p>Work <Link href={`/centropy/desk/work?workId=${linkedWork.id}`} prefetch={false}>{linkedWork.initialInstruction}</Link></p>}<p><span className="ct-facts"><span>Document {documentId}</span><span>version {versionId}</span></span></p></div>
      <div className="ct-artifact__meta"><span>{meta.semantic.nodeCount} semantic nodes</span><span>{meta.versions.length} versions</span><span>{meta.comments.length} comments</span><span>{meta.bindings.length} bindings</span><span>{meta.reviews.length} reviews</span><span>{meta.publications.length} replacement publications</span><span>{meta.providerCreations.length} provider creations</span></div>
      <section className="ct-artifact__section"><div className="ct-artifact__section-head"><h3>Version</h3><select aria-label="Artifact version" value={versionId} onChange={(event) => selectVersion(event.target.value)}>{meta.versions.map((version) => <option key={version.id} value={version.id}>{pinnedVersionId && version.id === pinnedVersionId ? "IC pinned " : ""}{version.id.slice(0, 8)}{field(version, "createdAt") ? ` ${new Date(field(version, "createdAt")!).toLocaleDateString()}` : ""}</option>)}</select></div>{pinnedVersionId && versionId !== pinnedVersionId ? <p className="ct-artifact__caveat">You are inspecting another version. The IC case remains pinned to {pinnedVersionId}.</p> : !pinnedVersionId ? <p className="ct-artifact__caveat">This draft is not pinned to an IC decision. The current URL reopens this exact version after refresh.</p> : null}</section>
      <ArtifactInspection plan={meta.inspection} kind={meta.semantic.kind} principalId={principalId}
        pinnedVersionId={pinnedVersionId} readOnly={readOnly} isCurrent={isCurrent} onVersionCreated={selectVersion}>
        {(anchors, locate) => <>
          {meta.versions.length > 1 ? <section className="ct-artifact__section"><h3>Version difference</h3><div className="ct-artifact__range"><select aria-label="Compare with version" value={compareId} onChange={(event) => { diffRequest.current += 1; setCompareId(event.target.value); setDiff(null); setDiffError(null); setDiffLoading(false) }}><option value="">Choose an earlier version</option>{meta.versions.filter((version) => version.id !== versionId).map((version) => <option key={version.id} value={version.id}>{version.id.slice(0, 8)}</option>)}</select><button type="button" disabled={!compareId || diffLoading} onClick={() => void compareVersions()}><GitCompareArrows size={14} /> {diffLoading ? "Comparing…" : "Compare"}</button></div>{diffError ? <p role="alert" className="ct-artifact__error-text">{diffError}</p> : null}{diff ? <div className="ct-artifact__diff"><p>{diff.changes.length} recorded semantic change{diff.changes.length === 1 ? "" : "s"}</p>{diff.changes.slice(0, 100).map((change) => <p key={change.id}><span className="ct-facts"><span>{label(change.kind)}</span><span>{change.id}</span></span></p>)}{diff.changes.length > 100 ? <p>Showing the first 100 changes.</p> : null}</div> : null}</section> : null}
          {!readOnly && <>
            <ArtifactGovernanceDesk key={`governance:${versionId}`} documentId={documentId} versionId={versionId} pinnedVersionId={pinnedVersionId} anchors={anchors} commentCount={meta.comments.length} reviewCount={meta.reviews.length} onRecorded={() => { if (isCurrent()) scope.invalidate() }} />
            <ArtifactDisclosure className="ct-artifact__section" summary="Manage exact artifact records">
              <ArtifactRecordControls documentId={documentId} versionId={versionId} kind={meta.semantic.kind} anchors={anchors} />
            </ArtifactDisclosure>
            {!pinnedVersionId && meta.semantic.kind === "pptx" ? <Suspense fallback={<p role="status">Opening deck publication…</p>}><ArtifactPublicationDesk key={`publication:${versionId}`} documentId={documentId} versionId={versionId} semanticHash={meta.semantic.semanticHash} title={meta.document.title} dealId={ic?.case.dealId ?? null} reviews={meta.reviews} providerCreations={meta.providerCreations} onRecorded={() => { if (isCurrent()) scope.invalidate() }} onVersionChange={selectVersion} /></Suspense> : null}
            {!pinnedVersionId && meta.semantic.kind === "pptx" && onIcRefresh ? <Suspense fallback={<p role="status">Opening the IC handoff…</p>}><ArtifactIcHandoff key={`handoff:${versionId}`} documentId={documentId} versionId={versionId} format={meta.semantic.kind} reviews={meta.reviews} bindingCount={meta.bindings.length} publications={meta.publications} providerCreations={meta.providerCreations} ic={ic ?? null} writable={Boolean(icReady)} onIcRefresh={onIcRefresh} onSelectIcCase={onSelectIcCase} /></Suspense> : null}
            {!pinnedVersionId && isWorkDeck && ic && icReady ? (
              <Suspense fallback={<p role="status">Opening artifact packet preparation…</p>}>
                <ArtifactPacketPrep
                  key={`${ic.case.id}:${ic.case.version}:${versionId}`}
                  caseId={ic.case.id}
                  caseVersion={ic.case.version}
                  documentId={documentId}
                  versionId={versionId}
                  onOpenDeck={selectVersion}
                />
              </Suspense>
            ) : null}
          </>}
          <section className="ct-artifact__section"><h3>Governance and provenance</h3><div className="ct-artifact__governance"><div><strong><span className="ct-facts"><span>Comments</span><span>{meta.comments.length}</span></span></strong>{meta.comments.map((comment, index) => <p key={field(comment, "id") ?? index}>
            <ArtifactCitation anchor={field(comment, "anchorId")} hash={field(comment, "anchorHash")} onLocate={locate} /> {field(comment, "body") ?? "Comment unavailable"}
          </p>)}</div><div><strong><span className="ct-facts"><span>Bindings</span><span>{meta.bindings.length}</span></span></strong>{meta.bindings.map((binding, index) => <p key={field(binding, "id") ?? index}>
            <ArtifactCitation anchor={field(binding, "anchorId")} hash={field(binding, "anchorHash")} onLocate={locate} /> → {field(binding, "targetKind") ?? "Target unavailable"} {field(binding, "targetId") ?? ""}
          </p>)}</div><div><strong><span className="ct-facts"><span>Reviews</span><span>{meta.reviews.length}</span></span></strong>{meta.reviews.map((review, index) => <p key={field(review, "id") ?? index}>{label(field(review, "state") ?? "state unavailable")}</p>)}</div><div><strong><span className="ct-facts"><span>Replacement publications</span><span>{meta.publications.length}</span></span></strong>{meta.publications.map((publication, index) => <p key={field(publication, "id") ?? index}>{label(field(publication, "status") ?? "status unavailable")}</p>)}</div><div><strong><span className="ct-facts"><span>Provider file creations</span><span>{meta.providerCreations.length}</span></span></strong>{meta.providerCreations.map((creation, index) => <p key={field(creation, "id") ?? index}><span className="ct-facts"><span>{label(field(creation, "status") ?? "status unavailable")}</span><span>{field(creation, "fileName") ?? "Name unavailable"}</span></span></p>)}</div><div><strong><span className="ct-facts"><span>Lineage</span><span>{meta.lineage.length}</span></span></strong>{meta.lineage.map((line, index) => <p key={field(line, "id") ?? index}>{label(field(line, "relation") ?? "relation unavailable")}</p>)}</div></div></section>
        </>}
      </ArtifactInspection>
      {meta.semantic.warnings.length ? <section className="ct-artifact__section ct-artifact__warnings"><h3>Parse and fidelity notes</h3>{meta.semantic.warnings.map((warning) => <p key={warning}>{warning.replaceAll("_", " ")}</p>)}</section> : null}
    </> : null}
  </div>
}

function ArtifactCitation({ anchor, hash, onLocate }: { anchor: string | null; hash: string | null; onLocate: (id: string, hash: string) => void }) {
  return anchor && hash
    ? <button className="ct-artifact__citation" type="button" onClick={() => onLocate(anchor, hash)}>{anchor}</button>
    : <>{anchor ?? "Anchor unavailable"}</>
}

function ArtifactDisclosure({ summary, children, className }: { summary: string; children: ReactNode; className?: string }) {
  const [visited, setVisited] = useState(false)
  return <details className={className} onToggle={event => { if (event.currentTarget.open) setVisited(true) }}>
    <summary>{summary}</summary>
    {visited ? <Suspense fallback={<p role="status">Opening controls for this version…</p>}>{children}</Suspense> : null}
  </details>
}

"use client"

import { useState } from "react"
import { z } from "zod"
import { centropyDownload, centropyGet, centropyPost } from "../lib/api"
import { userMessage } from "../lib/user-message"

const uuid = z.string().uuid()
const version = z.object({ documentId: uuid, versionId: uuid })
const Queue = z.array(z.object({
  basis: z.object({ caseVersion: z.number().int(), workId: uuid, workbook: version, deck: version }),
  editIds: z.array(uuid),
}))
const Packet = z.object({
  workbook: version.optional(), deck: version.optional(),
  outcomes: z.array(z.object({ id: uuid, status: z.enum(["included", "conflict"]), code: z.string().optional() })),
})
const conflictMessage: Record<string, string> = {
  STALE_ANCHOR: "Source changed",
  OVERLAPPING_EDIT_SET: "Overlaps an included edit",
  CITED_ANCHOR_REQUIRES_REVIEW: "Cited change requires source review",
  AUTHOR_AUTHORITY_ENDED: "Author access ended",
}

export function ArtifactPacketPrep({ caseId, caseVersion, documentId, versionId, onOpenDeck }: {
  caseId: string; caseVersion: number; documentId: string; versionId: string; onOpenDeck: (versionId: string) => void;
}) {
  const [queue, setQueue] = useState<z.infer<typeof Queue> | null>(null)
  const [index, setIndex] = useState(0)
  const [packet, setPacket] = useState<z.infer<typeof Packet> | null>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const selected = queue?.[index]

  async function load() {
    setBusy(true)
    setError(null)
    try {
      const staged = await centropyGet<unknown>(`private-equity/ic/cases/${caseId}/artifact-packet`, { caseVersion: String(caseVersion), deckDocumentId: documentId, deckVersionId: versionId })
      setQueue(Queue.parse(staged))
      setIndex(0)
    } catch (cause) { setError(userMessage(cause, "Staged edits could not be loaded")) }
    finally { setBusy(false) }
  }

  async function prepare() {
    if (!selected) return
    setBusy(true)
    setError(null)
    try {
      const result = await centropyPost<unknown>(`private-equity/ic/cases/${caseId}/artifact-packet`, { action: "compose", basis: selected.basis, editIds: selected.editIds })
      setPacket(Packet.parse(result))
    } catch (cause) { setError(userMessage(cause, "The packet could not be verified")) }
    finally { setBusy(false) }
  }

  async function downloadWorkbook() {
    const workbook = packet?.workbook
    if (!workbook) return
    try {
      await centropyDownload(`documents/${workbook.documentId}`, "IC workbook", { versionId: workbook.versionId })
    } catch (cause) { setError(userMessage(cause, "The paired workbook is unavailable")) }
  }

  const conflicts = packet?.outcomes.filter((edit) => edit.status === "conflict") ?? []
  return <section className="ct-artifact__section" aria-label="IC packet preparation">
    <h3>Staged packet edits</h3>
    {!packet ? <>
      <button type="button" disabled={busy} onClick={() => void load()}>{queue ? "Refresh staged edits" : "Load staged edits"}</button>
      {queue?.length === 0 ? <p role="status">There are no staged edits for this exact Work deck.</p> : null}
      {selected ? <>
        <label>Workbook version<select value={index} disabled={busy} onChange={(event) => setIndex(Number(event.target.value))}>
          {queue?.map((group, item) => <option key={group.basis.workbook.versionId} value={item}>{group.basis.workbook.versionId} {group.editIds.length} edit sets</option>)}
        </select></label>
        <p>Prepare {selected.editIds.length} edit sets in staging order for one exact workbook and deck review.</p>
        <button type="button" disabled={busy} onClick={() => void prepare()}>Prepare packet</button>
      </> : null}
    </> : <>
      <p role="status">{packet.outcomes.length - conflicts.length} edit sets included. {conflicts.length} require attention.</p>
      {conflicts.length ? <ul>{conflicts.map((edit) => <li key={edit.id}><span className="ct-facts"><span>{conflictMessage[edit.code ?? ""] ?? "Edit requires attention"}</span><span>{edit.id}</span></span></li>)}</ul> : null}
      {packet.workbook ? <button type="button" onClick={() => void downloadWorkbook()}>Download exact paired workbook</button> : null}
      {packet.deck ? <button type="button" onClick={() => onOpenDeck(packet.deck!.versionId)}>Open deck for exact review</button> : null}
    </>}
    {error ? <p role="alert">{error}</p> : null}
  </section>
}

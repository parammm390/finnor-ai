"use client"

import { useEffect, useRef, useState } from "react"
import { ArrowRight, Search, X } from "lucide-react"
import { useCompanyBrainRoots } from "../pe/use-pe-data"
import type { PeWorldRootRef } from "../pe/contracts"

export function DealPicker({ onSelect, onClose, description }: {
  onSelect: (deal: PeWorldRootRef, label: string) => void
  description?: string
  onClose: () => void
}) {
  const dialog = useRef<HTMLDialogElement>(null)
  const [filter, setFilter] = useState("")
  const [query, setQuery] = useState("")
  const roots = useCompanyBrainRoots(query, "pe_deal")
  useEffect(() => {
    const element = dialog.current
    const previous = document.activeElement
    element?.showModal()
    return () => {
      element?.close()
      if (previous instanceof HTMLElement) previous.focus({ preventScroll: true })
    }
  }, [])
  useEffect(() => {
    const timer = setTimeout(() => setQuery(filter.trim()), 180)
    return () => clearTimeout(timer)
  }, [filter])
  const pending = query !== filter.trim() || roots.status === "loading" || roots.status === "idle"
  const deals = (roots.data ?? []).flatMap(item => item.rootRefs
    .filter(root => root.entityType === "pe_deal" && item.ref.type === "pe_deal" && root.entityId === item.ref.id)
    .map(root => ({ root, label: item.label, state: item.state })))
  return <dialog ref={dialog} className="ct-picker" aria-labelledby="ct-picker-title" onCancel={event => { event.preventDefault(); onClose() }}>
    <header><h2 id="ct-picker-title">Choose a deal</h2><button type="button" aria-label="Close deal picker" onClick={onClose}><X size={18} /></button></header>
    <p>{description ?? "Choose the records to check. You can review your question before sending."}</p>
    <label><Search size={17} /><input type="search" autoFocus maxLength={240} aria-label="Search deals" placeholder="Search by deal name or ID" value={filter} onChange={e => setFilter(e.target.value)} /></label>
    {pending ? <p role="status">Looking up deals…</p>
      : roots.error ? <p role="alert">{roots.error} <button type="button" onClick={roots.reload}>Try again</button></p>
      : deals.length ? <ul>{deals.map(({ root, label, state }) =>
        <li key={root.entityId}><button type="button" onClick={() => onSelect(root, label)}>
          <span>{label}<small><span className="ct-facts"><span>{state?.replaceAll("_", " ")}</span><span>{root.entityId.slice(0, 8)}</span></span></small></span><ArrowRight size={17} />
        </button></li>)}</ul>
      : <p role="status">{query ? "No accessible deal matched that search." : "No deals in the recent records. Search by name or ask the deal lead for access."}</p>}
    {roots.data && roots.data.length >= 50 && <p>Showing deals from the first 50 matches. Refine your search for older records.</p>}
  </dialog>
}

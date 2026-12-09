"use client"

import { useEffect, useId, useLayoutEffect, useRef, useState, type ReactNode } from "react"
import { userMessage } from "../lib/user-message"

export type InspectionLocation = { section: string; range: string; offset: number }
export type InspectionPage<T> = InspectionLocation & { total: number; records: T[] }

const CACHE_LIMIT = 384 * 1024
const MAX_ADDITIONAL_WINDOWS = 2
const pageKey = ({ section, range, offset }: InspectionLocation) => JSON.stringify([section, range, offset])
const wireBytes = (value: unknown) => new TextEncoder().encode(JSON.stringify(value)).byteLength

export function readInspectionPosition(key: string): (InspectionLocation & { revision: string }) | null {
  try {
    const saved = JSON.parse(sessionStorage.getItem(key) ?? "null")
    return saved && typeof saved.section === "string" && typeof saved.range === "string" &&
      Number.isSafeInteger(saved.offset) && saved.offset >= 0 && typeof saved.revision === "string" ? saved : null
  } catch { return null }
}

export function saveInspectionPosition(key: string, revision: string, { section, range, offset }: InspectionLocation) {
  try { sessionStorage.setItem(key, JSON.stringify({ revision, section, range, offset })) }
  catch { /* Private browsing may disable storage. The current read still works. */ }
}

export function useInspectionWindows<T>(first: InspectionPage<T>, size: number, isCurrent: () => boolean,
  load: (location: InspectionLocation, signal: AbortSignal) => Promise<InspectionPage<T>>) {
  const [page, setPage] = useState(first)
  const [pending, setPending] = useState<InspectionLocation | null>(null)
  const [failure, setFailure] = useState<{ location: InspectionLocation; message: string } | null>(null)
  const request = useRef<AbortController | null>(null)
  const cache = useRef(new Map<string, { page: InspectionPage<T>; bytes: number }>())
  const cacheBytes = useRef(0)
  const [firstBytes] = useState(() => wireBytes(first))

  function remember(next: InspectionPage<T>) {
    const bytes = wireBytes(next)
    if (bytes + firstBytes > CACHE_LIMIT) {
      cache.current.clear()
      cacheBytes.current = 0
      return
    }
    const key = pageKey(next)
    const previous = cache.current.get(key)
    if (previous) {
      cacheBytes.current -= previous.bytes
      cache.current.delete(key)
    }
    while (cache.current.size >= MAX_ADDITIONAL_WINDOWS || firstBytes + cacheBytes.current + bytes > CACHE_LIMIT) {
      const earliest = cache.current.keys().next().value!
      cacheBytes.current -= cache.current.get(earliest)!.bytes
      cache.current.delete(earliest)
    }
    cache.current.set(key, { page: next, bytes })
    cacheBytes.current += bytes
  }

  useEffect(() => () => request.current?.abort(), [])

  function show(location: InspectionLocation) {
    if (!isCurrent()) return
    request.current?.abort()
    request.current = null
    setFailure(null)
    const key = pageKey(location)
    const hit = cache.current.get(key)
    if (hit || key === pageKey(first) || key === pageKey(page)) {
      if (hit) {
        cache.current.delete(key)
        cache.current.set(key, hit)
        setPage(hit.page)
      } else if (key === pageKey(first)) setPage(first)
      setPending(null)
      return
    }

    const controller = new AbortController()
    request.current = controller
    setPending(location)
    const current = () => !controller.signal.aborted && isCurrent()
    void load(location, controller.signal).then(next => {
      if (!current()) return
      if (pageKey(next) !== key || next.records.length !== Math.min(size, next.total - next.offset)) {
        throw new Error("The response did not match the requested inspection window.")
      }
      remember(next)
      setPage(next)
    }).catch(cause => {
      if (current()) setFailure({ location, message: userMessage(cause, "The requested window is unavailable.") })
    }).finally(() => {
      if (current()) {
        request.current = null
        setPending(null)
      }
    })
  }

  return { page, size, pending, failure, show, cacheBytes: firstBytes + cacheBytes.current, cachedWindows: 1 + cache.current.size }
}

export function InspectionWindow<T>({
  window, label, children, viewportId, focusOrdinal,
}: {
  window: ReturnType<typeof useInspectionWindows<T>>
  label: string
  children: ReactNode
  viewportId?: string
  focusOrdinal?: number | null
}) {
  const { page, size, pending, failure, show, cacheBytes, cachedWindows } = window
  const [ordinal, setOrdinal] = useState("")
  const [jump, setJump] = useState<{ ordinal: number; section: string; range: string } | null>(null)
  const [jumpError, setJumpError] = useState(false)
  const generatedId = useId()
  const id = viewportId ?? generatedId
  const viewport = useRef<HTMLDivElement>(null)
  const direction = useRef<"previous" | "next">("next")
  const lastWheel = useRef(0)
  const last = Math.max(0, Math.ceil(page.total / size) - 1) * size
  const pageStart = page.total ? page.offset + 1 : 0
  const pageEnd = page.offset + page.records.length
  const displayedKey = pageKey(page)
  const target = focusOrdinal ?? (jump?.section === page.section && jump.range === page.range ? jump.ordinal : null)

  useLayoutEffect(() => {
    const element = viewport.current
    if (!element) return
    element.scrollTop = direction.current === "previous" ? element.scrollHeight : 0
    direction.current = "next"
  }, [displayedKey])

  useLayoutEffect(() => {
    if (target == null || target < page.offset || target >= pageEnd) return
    const row = viewport.current?.querySelector<HTMLElement>(`[data-inspection-ordinal="${target}"]`)
    row?.focus({ preventScroll: true })
    row?.scrollIntoView({ block: "nearest" })
    setJump(null)
  }, [target, page.offset, pageEnd, displayedKey])

  function move(offset: number, fromScroll = false) {
    setJump(null)
    if (offset < 0 || offset > last || offset === page.offset || pending) return
    direction.current = fromScroll && offset < page.offset ? "previous" : "next"
    if (viewport.current && viewport.current !== document.activeElement && viewport.current.contains(document.activeElement)) {
      viewport.current.focus({ preventScroll: true })
    }
    show({ section: page.section, range: page.range, offset })
  }

  return <div className="ct-inspection">
    {page.total > size ? <div className="ct-inspection__navigation">
      <button type="button" aria-controls={id} aria-disabled={page.offset === 0 || !!pending} onClick={() => move(page.offset - size)}>Previous window</button>
      <button type="button" aria-controls={id} aria-disabled={page.offset === last || !!pending} onClick={() => move(page.offset + size)}>Next window</button>
      <form onSubmit={event => {
        event.preventDefault()
        const number = Number(ordinal)
        if (!Number.isSafeInteger(number) || number < 1 || number > page.total) { setJumpError(true); return }
        setJumpError(false)
        setJump({ ordinal: number - 1, section: page.section, range: page.range })
        show({ section: page.section, range: page.range, offset: Math.floor((number - 1) / size) * size })
      }}>
        <label>Jump to record<input value={ordinal} onChange={event => { setOrdinal(event.target.value); setJumpError(false) }} inputMode="numeric" maxLength={10} /></label>
        <button type="submit" aria-controls={id}>Go</button>
      </form>
      {jumpError ? <p role="alert">Enter a record number from 1 to {page.total}.</p> : null}
    </div> : null}
    <p className="ct-inspection__status" role="status">
      {page.total ? `Showing ${pageStart}–${pageEnd} of ${page.total} records.` : "No records in this window."}
      {pending ? " Reading the requested window…" : ""}
    </p>
    {failure ? <div className="ct-inspection__error" role="alert">{failure.message} <button type="button" onClick={() => { viewport.current?.focus({ preventScroll: true }); show(failure.location) }}>Retry window</button></div> : null}
    <div id={id} ref={viewport} className="ct-inspection__viewport" role="region" aria-label={label}
      aria-busy={!!pending} tabIndex={0} data-cached-windows={cachedWindows} data-window-cache-bytes={cacheBytes}
      onKeyDown={event => {
        if (event.target !== event.currentTarget && !(event.target as HTMLElement).matches("[data-inspection-ordinal]")) return
        const element = event.currentTarget
        const atStart = element.scrollTop <= 1
        const atEnd = element.scrollHeight - element.scrollTop - element.clientHeight <= 1
        if (event.key === "Home") { event.preventDefault(); if (page.offset) move(0); else element.scrollTop = 0 }
        if (event.key === "End") { event.preventDefault(); if (page.offset < last) move(last); else element.scrollTop = element.scrollHeight }
        if (["ArrowDown", "PageDown"].includes(event.key) && atEnd && page.offset < last) { event.preventDefault(); move(page.offset + size, true) }
        if (["ArrowUp", "PageUp"].includes(event.key) && atStart && page.offset > 0) { event.preventDefault(); move(page.offset - size, true) }
      }}
      onWheel={event => {
        const { scrollTop, scrollHeight, clientHeight } = event.currentTarget
        if (pending || Math.abs(event.deltaY) < Math.abs(event.deltaX) || performance.now() - lastWheel.current < 300) return
        const next = scrollHeight - scrollTop - clientHeight <= 1 && event.deltaY > 0 && page.offset < last
        const previous = scrollTop <= 1 && event.deltaY < 0 && page.offset > 0
        if (next || previous) {
          lastWheel.current = performance.now()
          move(page.offset + (next ? size : -size), true)
        }
      }}
    >{children}</div>
  </div>
}

"use client"

import { useCallback, useLayoutEffect, useRef, useState, type RefObject } from "react"

export type ReadingPosition =
  | { kind: "latest" }
  | { kind: "turn"; id: string; sequence: number; inset: number; top: number }
  | { kind: "offset"; top: number }

function readingPosition(viewport: HTMLElement): ReadingPosition {
  const { scrollHeight, scrollTop, clientHeight } = viewport
  if (scrollHeight - clientHeight - scrollTop <= 42) return { kind: "latest" }
  const top = viewport.getBoundingClientRect().top
  const turns = viewport.querySelectorAll<HTMLElement>("[data-turn-id]")
  let lo = 0
  let hi = turns.length
  while (lo < hi) {
    const mid = Math.floor((lo + hi) / 2)
    if (turns[mid].getBoundingClientRect().bottom <= top) lo = mid + 1
    else hi = mid
  }
  const turn = turns[lo]
  const id = turn?.dataset.turnId
  return id ? { kind: "turn", id, sequence: Number(turn.dataset.turnSequence), inset: turn.getBoundingClientRect().top - top, top: scrollTop }
    : { kind: "offset", top: scrollTop }
}

export function useThreadViewport({
  threadId, loaded, firstTurn, lastTurn, pendingId, positions,
}: {
  threadId: string | null
  loaded: boolean
  firstTurn?: string
  lastTurn?: string
  pendingId?: string
  positions: RefObject<Map<string, ReadingPosition>>
}) {
  const viewport = useRef<HTMLDivElement>(null)
  const content = useRef<HTMLDivElement>(null)
  const previousPending = useRef<{ threadId: string; id?: string } | null>(null)
  const scrollLayout = useRef<{
    threadId: string
    width: number
    height: number
    scrollHeight: number
    scrollTop: number
  } | null>(null)
  const [awayFromLatest, setAwayFromLatest] = useState<string | null>(null)

  const remember = useCallback(() => {
    const element = viewport.current
    if (!threadId || !loaded || !element?.clientHeight) return
    const position = readingPosition(element)
    positions.current.set(threadId, position)
    setAwayFromLatest(position.kind === "latest" ? null : threadId)
  }, [threadId, loaded, positions])

  function onScroll() {
    const element = viewport.current
    const last = scrollLayout.current
    // A layout change can clamp scrollTop before the resize observer restores the
    // anchor. The restoration can also emit scroll without a change in reading intent.
    if (element && last?.threadId === threadId) {
      if (element.clientWidth !== last.width || element.clientHeight !== last.height
        || element.scrollHeight !== last.scrollHeight || element.scrollTop === last.scrollTop) return
      last.scrollTop = element.scrollTop
    }
    remember()
  }

  useLayoutEffect(() => {
    const element = viewport.current
    const body = content.current
    if (!threadId || !loaded || !element || !body) return
    if (pendingId && (previousPending.current?.threadId !== threadId || previousPending.current.id !== pendingId)) {
      positions.current.set(threadId, { kind: "latest" })
    }
    previousPending.current = { threadId, id: pendingId }

    function restore(element: HTMLElement, threadId: string) {
      if (!element.clientHeight) return
      const position = positions.current.get(threadId)
      if (!position || position.kind === "latest") {
        // Keep the verdict visible on tall replies. Scrolling down and
        // explicit "latest" navigation remain under the reader's control.
        const newest = !pendingId && lastTurn ? element.querySelector<HTMLElement>(`[data-turn-id="${CSS.escape(lastTurn)}"]`) : null
        const top = newest && newest.dataset.role === "assistant"
          ? element.scrollTop + newest.getBoundingClientRect().top - element.getBoundingClientRect().top - 10
          : element.scrollHeight
        element.scrollTop = Math.min(element.scrollHeight - element.clientHeight, top)
      } else if (position.kind === "turn") {
        const anchor = element.querySelector<HTMLElement>(`[data-turn-id="${CSS.escape(position.id)}"]`)
        if (anchor) element.scrollTop += anchor.getBoundingClientRect().top - element.getBoundingClientRect().top - position.inset
        else element.scrollTop = position.top
      } else element.scrollTop = position.top
      scrollLayout.current = {
        threadId, width: element.clientWidth, height: element.clientHeight,
        scrollHeight: element.scrollHeight, scrollTop: element.scrollTop,
      }
      setAwayFromLatest(readingPosition(element).kind === "latest" ? null : threadId)
    }

    restore(element, threadId)
    const observer = new ResizeObserver(() => restore(element, threadId))
    observer.observe(element)
    observer.observe(body)
    return () => observer.disconnect()
  }, [threadId, loaded, firstTurn, lastTurn, pendingId, positions])

  function goToLatest() {
    const element = viewport.current
    if (!element) return
    element.focus({ preventScroll: true })
    element.scrollTo({
      top: element.scrollHeight,
      behavior: window.matchMedia("(prefers-reduced-motion: reduce)").matches ? "instant" : "smooth",
    })
  }
  return { viewport, content, remember, onScroll, goToLatest, showLatest: loaded && !!threadId && awayFromLatest === threadId }
}

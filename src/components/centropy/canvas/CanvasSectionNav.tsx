"use client"

import { useLayoutEffect, useRef, useState } from "react"
import { changeView } from "../shell/workspace-view"

export interface CanvasSection {
  id: string
  title: string
  type: string
}

export function canvasSectionDomId(id: string): string {
  return "canvas-" + id.replaceAll(":", "-")
}

export function CanvasSectionNav({ sections, requested, scope }: { scope: string; sections: CanvasSection[]; requested: string | null }) {
  const nav = useRef<HTMLElement>(null)
  const [active, setActive] = useState("")
  const ids = JSON.stringify(sections.map(section => section.id))
  const target = sections.find(section => section.id === requested)?.id
  const previous = useRef<string | undefined>(undefined)

  // Restore an explicit selection once, even if its block arrives after the
  // shell. Background refreshes and passive scrolling must not add history.
  useLayoutEffect(() => {
    const canvas = nav.current?.closest<HTMLElement>(".ct-canvas")
    if (!canvas) return
    if (target) {
      document.getElementById(canvasSectionDomId(target))?.scrollIntoView({ block: "start", behavior: "instant" })
    } else if (previous.current && !requested) {
      canvas.scrollTop = 0
    }
    previous.current = target
  }, [target, requested])

  useLayoutEffect(() => {
    const canvas = nav.current?.closest<HTMLElement>(".ct-canvas")
    if (!canvas) return
    const order: string[] = JSON.parse(ids)
    let frame = 0
    const update = () => {
      frame = 0
      if (!canvas.clientHeight || !nav.current) return
      const edge = nav.current.getBoundingClientRect().bottom + 40
      let current = ""
      for (const id of order) {
        const block = document.getElementById(canvasSectionDomId(id))
        if (block && block.getBoundingClientRect().top <= edge) current = id
      }
      setActive(current)
    }
    const schedule = () => { if (!frame) frame = requestAnimationFrame(update) }
    update()
    canvas.addEventListener("scroll", schedule, { passive: true })
    const resize = new ResizeObserver(schedule)
    resize.observe(canvas)
    return () => {
      canvas.removeEventListener("scroll", schedule)
      resize.disconnect()
      cancelAnimationFrame(frame)
    }
  }, [ids])

  if (sections.length < 2) return null
  return <nav ref={nav} className="ct-canvas-nav" aria-label="Canvas sections">
    <select aria-label="Canvas section" value={active && target === active ? active : ""} onChange={event => {
      const section = sections.find(item => item.id === event.target.value)
      if (!section) return
      setActive(section.id)
      changeView({ section: scope + section.id, pane: "canvas" })
      if (section.id === target) document.getElementById(canvasSectionDomId(section.id))?.scrollIntoView({ block: "start" })
    }}>
      <option value="" disabled>Go to section</option>
      {sections.map(section => <option key={section.id} value={section.id}>{section.title}</option>)}
    </select>
  </nav>
}

"use client"

import { useEffect, useRef, useState } from "react"
import { ArrowLeft, BarChart3, BriefcaseBusiness, CirclePlay, Code2, Orbit, Shapes, WandSparkles, FileSearch, Globe2, Link2, Plus } from "lucide-react"
import type { SourceReview } from "./source-intent"

const tools = [
  { id: "pdf", label: "Ask about a PDF", Icon: FileSearch },
  { id: "search", label: "Research a topic", Icon: Globe2 },
  { id: "browser", label: "Read a web page", Icon: Link2 },
  { id: "python", label: "Run Python", Icon: Code2 },
] as const

export function SourcePicker({ select, chooseDeal, hasDeal, visualize }: {
  visualize?: (text: string) => void
  select: (tool: SourceReview["tool"]) => void
  chooseDeal: () => void
  hasDeal: boolean
}) {
  const [open, setOpen] = useState(false)
  const [studio, setStudio] = useState(false)
  function insert(text: string) {
    setOpen(false)
    visualize?.(text)
  }
  const box = useRef<HTMLDivElement>(null)
  const trigger = useRef<HTMLButtonElement>(null)
  useEffect(() => {
    if (!open) return
    const dismiss = (e: Event) => {
      if (e.target instanceof Node && !box.current?.contains(e.target)) setOpen(false)
    }
    document.addEventListener("pointerdown", dismiss)
    document.addEventListener("focusin", dismiss)
    return () => {
      document.removeEventListener("pointerdown", dismiss)
      document.removeEventListener("focusin", dismiss)
    }
  }, [open])
  return <div ref={box} className="ct-source-picker" onKeyDown={event => {
    if (event.key === "Escape" && open) { event.preventDefault(); setOpen(false); trigger.current?.focus() }
  }}>
    <button type="button" ref={trigger} aria-label="Add a source or tool" title="Add a source or tool" aria-expanded={open}
      onClick={() => { setStudio(false); setOpen(!open) }}><Plus size={18} aria-hidden /></button>
    {open && <div role="group" aria-label="Sources and tools">
      {studio && visualize ? <>
        <button type="button" onClick={() => setStudio(false)}><ArrowLeft size={16}/>All tools</button>
        <button type="button" onClick={() => insert("Visualize my bots")}><Orbit size={16}/>My bot swarm</button>
        <button type="button" onClick={() => insert("Visualize A to Z in a very funny way")}><Shapes size={16}/>A playful alphabet</button>
        <button type="button" onClick={() => insert("Visualize East: 8, West: 13, North: 5")}><BarChart3 size={16}/>Compare values</button>
        <button type="button" onClick={() => insert("Visualize Draft → Review → Sign → Archive")}><CirclePlay size={16}/>Walk through steps</button>
        <button type="button" onClick={() => insert("/visual ")}><WandSparkles size={16}/>Your own idea</button>
      </> : <>
      <button type="button" onClick={() => { setOpen(false); chooseDeal() }}><BriefcaseBusiness size={16} />{hasDeal ? "Change deal" : "Choose a deal"}</button>
      {visualize && <button type="button" onClick={() => setStudio(true)}><Shapes size={16}/>Create a visual</button>}
      {tools.map(({ id, label, Icon }) => <button key={id} type="button"
        onClick={() => { setOpen(false); select(id) }}><Icon size={16} />{label}</button>)}
      </>}
    </div>}
  </div>
}

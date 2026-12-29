"use client"

import { Maximize2, Minimize2, RotateCcw } from "lucide-react"
import { useEffect, useRef, useState, type PointerEvent, type ReactNode } from "react"
import type { VisualProgramData } from "../../../../finnor-os/packages/shared-types/src/interactive-visual"
import { mountVisual, type VisualPanel } from "./visual-runtime"

export function ProgramReply({ scene, children }: { scene: VisualProgramData; children: ReactNode }) {
  const [wide, setWide] = useState(false)
  const [version, reset] = useState(0)
  // A polling refresh can recreate the parsed object. Only restart the VM
  // when the saved content changes or the reader explicitly resets it.
  const serialized = JSON.stringify(scene)
  return <div className="ct-visual" role="region" aria-label={scene.title} data-wide={wide || undefined}
    onKeyDown={event => { if (event.key === "Escape") setWide(false) }}>
    <div className="ct-visual__body">
      <header>
        <span>AI visual</span>
        <b>{scene.title}</b>
        <button type="button" aria-label="Restart visual" onClick={() => reset(n => n + 1)}><RotateCcw size={15}/></button>
        <button type="button" aria-label={wide ? "Shrink visual" : "Expand visual"} onClick={() => setWide(!wide)}>
          {wide ? <Minimize2 size={16}/> : <Maximize2 size={16}/>}
        </button>
      </header>
      <Stage key={version + serialized} scene={scene} serialized={serialized}>{children}</Stage>
    </div>
  </div>
}

function Stage({ scene, serialized, children }: { scene: VisualProgramData; serialized: string; children: ReactNode }) {
  const canvas = useRef<HTMLCanvasElement>(null)
  const machine = useRef<ReturnType<typeof mountVisual> | null>(null)
  const [panel, display] = useState<VisualPanel | "failed">()

  useEffect(() => {
    const current = mountVisual(canvas.current!, serialized, display)
    machine.current = current
    return () => {
      current.stop()
      machine.current = null
    }
  }, [serialized])

  function pointer(event: PointerEvent<HTMLCanvasElement>, type: "down" | "move" | "up" | "leave") {
    if (!event.isPrimary) return
    const target = event.currentTarget
    if (type === "down") {
      target.setPointerCapture(event.pointerId)
      target.focus({ preventScroll: true })
    }
    const box = target.getBoundingClientRect()
    machine.current?.send({ type, x: event.clientX - box.left, y: event.clientY - box.top,
      down: type === "down" || (type === "move" && target.hasPointerCapture(event.pointerId)) })
  }

  if (panel === "failed") return <>
    <div className="ct-program__notice" role="alert">This visual couldn’t run. Restart it or ask for a new version.</div>
    {children}
  </>
  return <>
    <div className="ct-program__stage" data-empty={panel?.hasArt === false || undefined} style={{ backgroundColor: scene.background }}>
      {!panel && <span role="status">Opening visual…</span>}
      <canvas ref={canvas} tabIndex={0} aria-label={scene.description}
        onPointerDown={event => pointer(event, "down")} onPointerMove={event => pointer(event, "move")}
        onPointerUp={event => pointer(event, "up")} onPointerLeave={event => pointer(event, "leave")}
        onPointerCancel={event => pointer(event, "leave")}
        onKeyDown={event => {
          if (event.altKey || event.ctrlKey || event.metaKey || !/^(?:[a-zA-Z]|Arrow(?:Left|Right|Up|Down))$/.test(event.key)) return
          event.preventDefault()
          event.stopPropagation()
          machine.current?.send({ type: "key", key: event.key })
        }}/>
    </div>
    {panel?.caption && <div className="ct-program__caption" aria-live="polite" aria-atomic="true">
      <b>{panel.caption.title}</b><span>{panel.caption.detail}</span>
    </div>}
    {!!panel?.controls.length && <div className="ct-program__controls">
      {panel.controls.map(c => c.type === "button"
        ? <button key={c.id} type="button" aria-pressed={c.active}
          onClick={() => machine.current?.send({ type: "button", id: c.id })}>{c.label}</button>
        : <label key={c.id}>
          <span>{c.label}</span><output>{Number(c.value.toPrecision(6))}</output>
          <input aria-label={c.label} type="range" min={c.min} max={c.max} step={c.step} value={c.value}
            onChange={event => machine.current?.send({ type: "slider", id: c.id, value: event.currentTarget.valueAsNumber })}/>
        </label>)}
    </div>}
  </>
}

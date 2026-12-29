"use client"

import { ChevronsRight, Pause, Play } from "lucide-react"
import { useEffect, useRef, useState } from "react"
import { instructionEventDisplay, type InstructionEvent } from "../product/instruction-event-model"
import "./run-track.css"

const palette = ["#a8a8ab", "#86cbbb", "#b4a1fa", "#eba36c", "#83bdf3", "#e69bb2"]

// X is recorded sequence, never predicted duration. Group by exact action ID.
// Branches share a recording axis, not a presumed dependency relationship.
export function projectTrack(events: InstructionEvent[]) {
  const lanes = new Map<string, number>()
  return events.map((event, i) => {
    const action = event.payload.scope !== "instruction" && typeof event.payload.actionId === "string" ? event.payload.actionId : ""
    if (action && !lanes.has(action)) lanes.set(action, lanes.size + 1)
    const lane = action ? lanes.get(action)! : 0
    return { ...instructionEventDisplay(event), event, lane, color: lane ? palette[1 + (lane - 1) % (palette.length - 1)] : palette[0],
      x: 20 + i * 46, y: 18 + lane * 32 }
  })
}

export function RunTrack({ events, finished }: { events: InstructionEvent[]; finished: boolean }) {
  const [cursor, seek] = useState<number | null>(null)
  const [playing, play] = useState(false)
  const scroll = useRef<HTMLDivElement>(null)
  const nodes = projectTrack(events)
  const end = nodes.length - 1
  const index = cursor === null ? end : Math.max(0, nodes.findIndex(p => p.event.seq >= cursor))
  const selected = nodes[index]
  const height = 18 + Math.max(...nodes.map(node => node.y))
  const width = nodes[end].x + 20
  const tracks = new Map<number, typeof nodes>()
  for (const node of nodes) {
    if (!tracks.has(node.lane)) tracks.set(node.lane, [])
    tracks.get(node.lane)!.push(node)
  }
  const next = nodes[index + 1]?.event.seq
  useEffect(() => {
    if (!playing) return
    const timer = window.setTimeout(() => {
      seek(next ?? null)
      if (!next) play(false)
    }, 850)
    return () => clearTimeout(timer)
  }, [next, playing])
  useEffect(() => {
    const area = scroll.current
    if (area) area.scrollTo({ left: selected.x - area.clientWidth / 2, top: selected.y - area.clientHeight / 2,
      behavior: matchMedia("(prefers-reduced-motion: reduce)").matches ? "instant" : "smooth" })
  }, [selected.x, selected.y])
  function select(i: number) {
    seek(i === end ? null : nodes[i].event.seq)
    play(false)
  }
  return <div className="ct-run" role="group" aria-label="Instruction playback">
    <div ref={scroll} className="ct-run__window">
      <div style={{ width, height }}>
        <svg width={width} height={height} aria-hidden>
          <line x1={6} x2={width - 6} y1={18} y2={18} stroke="#535356" strokeDasharray="2 4" />
          {[...tracks].map(([lane, points]) => {
            const first = points[0], last = points[points.length - 1]
            const closed = ["verified", "completed", "cancelled", "failed"].includes(last.event.phase)
            const branch = lane ? "M" + (first.x - 19) + ",18 C" + first.x + ",18 " + (first.x - 19) + "," + first.y + " " + first.x + "," + first.y : "M" + first.x + ",18"
            const merge = lane && closed ? " C" + (last.x + 19) + "," + last.y + " " + last.x + ",18 " + (last.x + 19) + ",18" : ""
            return <path key={lane} d={branch + " H" + last.x + merge} stroke={first.color} strokeWidth={1.6}
              opacity={selected.lane === lane ? 1 : .42} fill="none" />
          })}
        </svg>
        {nodes.map(({ event, x, y, title, color, tone }, i) => <button type="button" key={event.seq}
          style={{ left: x, top: y, color: tone === "failure" ? "#fe988b" : color }} title={title}
          aria-label={"Event " + event.seq + ", " + title} aria-pressed={i === index} onClick={() => select(i)}><i /></button>)}
      </div>
    </div>
    <div className="ct-run__transport">
      <button type="button" aria-label={playing ? "Pause playback" : "Replay events"} onClick={() => {
        if (!playing && index === end) seek(nodes[0].event.seq)
        play(!playing)
      }}>{playing ? <Pause size={14}/> : <Play size={14}/>}</button>
      <input aria-label="Instruction event" type="range" min={0} max={end} value={index}
        aria-valuetext={"Event " + selected.event.seq + ", " + selected.title} onChange={e => select(Number(e.target.value))}/>
      <button type="button" onClick={() => select(end)} aria-label="Follow latest event" aria-pressed={cursor === null}>
        {finished ? "End" : "Latest"}<ChevronsRight size={14}/>
      </button>
    </div>
    <div className="ct-run__detail">
      <span>#{selected.event.seq} · {selected.lane ? "Action " + selected.lane : "Instruction"}</span>
      <strong>{selected.title}</strong>
      {selected.detail && <p>{selected.detail}</p>}
    </div>
  </div>
}

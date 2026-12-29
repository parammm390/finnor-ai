"use client"

import { ArrowLeft, ArrowUpRight, ChevronLeft, ChevronRight, Columns3, Maximize2, Minimize2, Orbit, ScanFace } from "lucide-react"
import Link from "next/link"
import { useLayoutEffect, useRef, useState, type CSSProperties, type PointerEvent } from "react"
import { animateField, arrange, satellite, type FieldActor, type Gesture, type Point } from "./choreography"
import { botFinishes, botScale, type BotCasing } from "./bot-profiles"
import type { SwarmProps } from "./BotSwarm"
import { inFlight, type SwarmGroup, type SwarmTask } from "./swarm-model"
import { Sprite } from "./Sprite"
import { investigationTitle } from "../thread/thread-contract"
import "./field.css"

type Performer = FieldActor & {
  shape: BotCasing | "hub"; color: string; name: string; state: string
  label: string; caption?: string; action: () => void; detail?: string
}
type Props = Pick<SwarmProps, "appearance" | "onOpen" | "hrefFor"> & {
  groups: SwarmGroup[]; templates: boolean; projection?: string; choose: (id: string) => void
  activity: (group: SwarmGroup) => { state: string; label: string }
}
const describe = ({ assignment }: SwarmTask) => assignment.capability.replace(/^(query|action|check|wait):/, "").replaceAll("_", " ")
const workTitle = (task: SwarmTask) => investigationTitle(task.thread.title) || task.thread.activeDeal?.label || describe(task)

export function SwarmField({ groups, templates, projection, choose, onOpen, hrefFor, activity, appearance }: Props) {
  const viewport = useRef<HTMLDivElement>(null)
  const stage = useRef<HTMLDivElement>(null)
  const memory = useRef<Parameters<typeof animateField>[3]>(new Map())
  const pointer = useRef<{ at: Point | null; hold: Gesture | null }>({ at: null, hold: null })
  const suppress = useRef(false)
  const [bounds, measure] = useState({ width: 0, height: 0 })
  const [focused, focus] = useState("")
  const [hovered, hover] = useState("")
  const [rows, align] = useState(false)
  const [gathered, gather] = useState(false)
  const [large, expand] = useState(false)
  const [reduce, setReduce] = useState(false)
  const selected = groups.find(g => g.profile.slug === focused)
  const tasks = selected?.tasks ?? []
  const still = appearance.paused || reduce
  const targets = selected ? tasks : groups
  const layout = arrange(targets.length, bounds.width || 640, bounds.height, rows)
  const cast = gathered ? arrange(0, bounds.width || 640, bounds.height, false) : layout
  const hub = selected && !tasks.length ? { ...cast.hub, size: Math.min(172, bounds.width * .39) } : cast.hub
  const active = groups.filter(g => g.tasks.some(inFlight)).length
  const total = groups.reduce((sum, g) => sum + g.tasks.length, 0)
  const completed = groups.reduce((sum, g) => sum + g.tasks.filter(t => t.assignment.state === "completed").length, 0)
  const titles = new Set<string>()
  const repeated = new Set<string>()
  for (const task of tasks) {
    const title = workTitle(task)
    if (titles.has(title)) repeated.add(title)
    titles.add(title)
  }
  const intro = gathered ? "Release the swarm" : "Gather the swarm"
  const actors: Performer[] = [{
    key: "hub", name: selected ? "Back to swarm" : intro, state: gathered || hovered === "hub" || (total > 0 && completed === total) ? "happy" : "quiet",
    action: () => { viewport.current?.scrollTo(0, 0); if (selected) select(""); else gather(!gathered) }, color: "#f6f3ec", shape: "hub", spot: hub, label: "", hidden: !!selected,
  }]
  function select(key: string) {
    focus(key)
    hover("")
    gather(false)
    viewport.current?.scrollTo(0, 0)
    requestAnimationFrame(() => stage.current?.querySelector<HTMLButtonElement>('[data-actor]:not([disabled])')?.focus({ preventScroll: true }))
  }

  groups.forEach((group, i) => {
    const { profile } = group
    const look = appearance.appearance(profile)
    const { state, label } = activity(group)
    const key = profile.slug
    const hero = group === selected
    const seat = selected ? hub : layout.seats[i]
    const color = botFinishes[look.finish]
    const size = seat.size * botScale(profile) * (templates && !layout.dense ? 1.15 : 1)
    const hidden = gathered || (!!selected && !hero)
    actors.push({
      key, color, shape: look.casing, state, name: profile.name, spot: { ...seat, size },
      hidden, moving: state === "working", label: templates || hero || !group.tasks.length && profile.name === label ? "" : label + (group.tasks.length ? " · " + group.tasks.length : ""),
      action: () => hero || templates ? choose(key) : select(key),
      detail: profile.responsibility,
    })
    const visible = hero ? group.tasks : group.tasks.slice(0, layout.dense ? 4 : 8)
    visible.forEach((task, j) => {
      const { assignment: a, thread } = task
      const spot = hero ? cast.seats[j] : satellite(seat, size, j, visible.length)
      const job = describe(task)
      const title = workTitle(task)
      const repeat = repeated.has(title)
      actors.push({ key: "work:" + a.id, color, shape: look.casing, state: a.state, name: task.specialist,
        caption: repeat ? job.charAt(0).toUpperCase() + job.slice(1) : title,
        detail: title.toLowerCase() === job.toLowerCase() ? title : title + " · " + job, label: a.state,
        hidden, parent: hero ? undefined : key, moving: inFlight(task), spot,
        action: () => onOpen(thread.id, thread, a.workId) })
    })
  })
  const current = actors.find(a => a.key === hovered && !a.hidden && a.key !== "hub")
  useLayoutEffect(() => {
    const media = window.matchMedia("(prefers-reduced-motion: reduce)")
    const sync = () => setReduce(media.matches)
    sync()
    media.addEventListener("change", sync)
    const observer = new ResizeObserver(([entry]) => {
      const { width, height } = entry.contentRect
      measure({ width, height })
    })
    observer.observe(viewport.current!)
    return () => { observer.disconnect(); media.removeEventListener("change", sync) }
  }, [])
  useLayoutEffect(() => {
    if (bounds.width) return animateField(stage.current!, actors, still, memory.current, pointer.current, hovered)
  })
  function locate(event: PointerEvent) {
    const box = stage.current!.getBoundingClientRect()
    return { x: event.clientX - box.left, y: event.clientY - box.top }
  }
  function finish() {
    if (pointer.current.hold?.moved) { suppress.current = true; hover("") }
    pointer.current.hold = null
  }
  function cycle(delta: number) {
    const i = selected ? groups.indexOf(selected) : -1
    select(groups[(i + delta + groups.length) % groups.length].profile.slug)
  }
  const style = (actor: Performer) => ({
    "--ink": actor.color, "--size": actor.spot.size + "px", "--caption": actor.spot.width + "px",
  }) as CSSProperties
  return <section aria-label="Swarm" className="ct-field" data-large={large || undefined} data-still={still || undefined}
    data-dense={layout.dense || undefined} data-detail={!!selected || undefined}
    onKeyDown={e => {
      if (e.key === "Escape") {
        if (selected || gathered) select("")
        else expand(false)
      }
      if (selected && (e.key === "ArrowLeft" || e.key === "ArrowRight")) cycle(e.key === "ArrowLeft" ? -1 : 1)
    }}>
    <div className="ct-field__heads">
      {selected ? <button onClick={() => select("")}><ArrowLeft size={15}/>All bots</button> : templates ?
        <h2>Create your first bot</h2> : <span aria-live="polite">{total > 0 && !projection ? <i style={{ "--progress": (completed / total * 360) + "deg" } as CSSProperties}/> : null}{projection || (total
          ? completed + " of " + total + " assignments complete" : "No linked assignments")}</span>}
      <div>
        {(!selected || tasks.length > 0) && <button aria-pressed={rows} title={rows ? "Orbit" : "Align in rows"} aria-label={rows ? "Orbit" : "Align in rows"}
          onClick={() => { align(!rows); gather(false) }}>{rows ? <Orbit size={17}/> : <Columns3 size={16}/>}</button>}
        <button aria-label={large ? "Exit focus mode" : "Focus mode"} title={large ? "Exit focus mode" : "Focus mode"}
          onClick={() => expand(!large)}>{large ? <Minimize2 size={16}/> : <Maximize2 size={16}/>}</button>
      </div>
    </div>
    <div className="ct-field__viewport" ref={viewport}>
      <div className="ct-field__stage" ref={stage} style={{ height: cast.height, visibility: bounds.width ? "visible" : "hidden" }}
        onPointerMove={e => {
          const at = locate(e)
          const { hold } = pointer.current
          if (hold && hold.pointerId !== e.pointerId) return
          pointer.current.at = at
          if (hold && Math.hypot(at.x - hold.from.x, at.y - hold.from.y) > 5) hold.moved = true
        }} onPointerLeave={() => { pointer.current.at = null; hover("") }}
        onPointerCancel={finish} onPointerUp={finish} onLostPointerCapture={finish}>
        <canvas className="ct-field__links" data-links="" aria-hidden />
        {actors.map((a, i) => <button type="button" key={a.key} data-actor={a.key} className="ct-actor"
          aria-label={[a.name, a.label, a.parent || selected && i > 0 ? a.detail : null].filter(Boolean).join(" · ")}
          data-small={!!a.parent || undefined} data-muted={!!current && (current.parent || current.key) !== (a.parent || a.key) && !a.hidden && i > 0 && a.key !== focused || undefined}
          data-state={a.state} data-hub={!i || undefined}
          disabled={a.hidden} aria-hidden={a.hidden} style={style(a)}
          onPointerDown={e => {
            if (e.button || !e.isPrimary) return
            suppress.current = false
            const from = locate(e)
            const p = memory.current.get(a.key) ?? a.spot
            pointer.current.hold = { id: a.key, from, offset: { x: p.x - from.x, y: p.y - from.y }, moved: false, pointerId: e.pointerId, trail: [] }
            e.currentTarget.setPointerCapture(e.pointerId)
          }} onFocus={e => { if (e.currentTarget.matches(":focus-visible")) hover(a.key) }}
          onBlur={() => hover("")} onPointerMove={() => { if (!pointer.current.hold && a.key !== hovered) hover(a.key) }} onPointerLeave={() => hover("")}
          onClick={e => { if (!e.detail || !suppress.current) { hover(""); a.action() } }}>
          <Sprite shape={a.shape} color={a.color} mood={a.state} small={!!a.parent} />
          {!a.parent && i > 0 && a.key !== selected?.profile.slug && <span><b>{a.caption ?? a.name}</b>{a.label && <small>{a.label}</small>}</span>}
        </button>)}
      </div>
    </div>
    <footer>
      {selected && groups.length > 1 && <button aria-label="Previous bot" onClick={() => cycle(-1)}><ChevronLeft size={17}/></button>}
      <div>
        <strong>{current && current.key !== focused ? current.name + (current.label ? " · " + current.label : "")
          : selected ? selected.profile.name : gathered ? "Together" : templates ? "Choose a bot to customize" : active ? active + (active === 1 ? " bot working" : " bots working") : "Your swarm"}</strong>
        <p>{current?.detail || (selected ? tasks.length ? "Choose an assignment to open its conversation" : selected.profile.responsibility
          : gathered ? "Tap the center to release your bots" : "Choose a bot or drag the center to lead the swarm")}</p>
        {selected && <div className="ct-field__actions">
          <button onClick={() => choose(focused)}><ScanFace size={15}/>Details</button>
          {!selected.profile.saved?.archived && <Link href={hrefFor(selected.profile)}>Message <ArrowUpRight size={14}/></Link>}
        </div>}
      </div>
      {selected && groups.length > 1 && <button aria-label="Next bot" onClick={() => cycle(1)}><ChevronRight size={17}/></button>}
    </footer>
  </section>
}

import { bot, bridge, clamp, core, curve, dist, ease, halo, palette, route, type Point } from "./swarm-art"
import { inFlight, type SwarmGroup } from "./swarm-model"
import type { BotAppearance } from "./bot-profiles"

type Team = SwarmGroup & { look: BotAppearance }
export const visibleTasks = 6
const center = () => ({ x: 0, y: 0 })

function gaze(from: Point, to: Point) {
  const scale = Math.max(70, dist(from, to))
  return { x: (to.x - from.x) / scale, y: (to.y - from.y) / scale }
}

function blink(time: number, every: number) {
  return Math.max(0, 1 - Math.abs(time % (every / 1000) - .12) / .09)
}

function place(element: HTMLElement, pos: Point) {
  element.style.transform = `translate3d(${Math.round(pos.x)}px, ${Math.round(pos.y)}px, 0) translate(-50%, -50%)`
}

// The canvas is decorative. Real links and buttons track every body, including
// individual assignments, so keyboard, touch and mouse share the same actions.
export function mountSwarm(stage: HTMLElement, canvas: HTMLCanvasElement) {
  const pen = canvas.getContext("2d")
  if (!pen) { stage.dataset.fallback = "true"; return }
  const hub = stage.querySelector<HTMLElement>("[data-hub]")!
  const reduced = matchMedia("(prefers-reduced-motion: reduce)")
  const nodes = new Map<string, { pos: Point; speed: Point; focus: number; born: number }>()
  const arrivals = new Map<string, number>()
  let groups: ReturnType<typeof bind>[] = []
  let paused = false, seen = true, frame = 0, last = 0, time = 0, hubFocus = 0
  let w = 0, h = 0
  let cursor: Point | null = null
  let drag: { id: number; link: HTMLElement; start: Point; offset: Point; moved: boolean } | null = null
  let suppress: HTMLElement | null = null
  const still = () => paused || reduced.matches

  function bind(group: Team, index: number) {
    const link = stage.querySelector<HTMLElement>(`[data-leader="${index}"]`)!
    const tasks = group.tasks.slice(0, visibleTasks).map((task, i) => {
      const key = task.assignment.id
      if (!arrivals.has(key)) arrivals.set(key, time + i * .055)
      return {
        button: stage.querySelector<HTMLElement>(`[data-satellite="${index}-${i}"]`)!,
        born: arrivals.get(key)!, task,
      }
    })
    const more = stage.querySelector<HTMLElement>(`[data-more="${index}"]`)
    return { link, tasks, more, profile: group.profile, colors: palette(group.look), active: group.tasks.some(inFlight) }
  }

  function request() {
    if (frame || !seen || document.hidden || !w || !h) return
    frame = requestAnimationFrame(render)
  }
  function resize() {
    w = stage.clientWidth
    h = stage.clientHeight
    const dpr = Math.min(window.devicePixelRatio || 1, 2)
    canvas.width = Math.round(w * dpr)
    canvas.height = Math.round(h * dpr)
    pen!.setTransform(dpr, 0, 0, dpr, 0, 0)
    request()
  }

  function render(now: number) {
    frame = 0
    if (!seen || document.hidden || !w || !h || !groups.length) return
    const dt = Math.min(.032, (now - last) / 1000)
    last = now
    const fixed = still()
    if (!fixed) time += dt
    const c = pen!
    const size = clamp(Math.min(w * .166, h * .166), 44, 100)
    const radius = size * .6
    const mid = { x: w / 2, y: h * .46 }
    const spacing = clamp(size * .76, 42, 76)
    const compact = w < 550
    const anchorX = Math.min(w * .275, 370)
    const anchorY = Math.min(h * .255, 235)
    c.clearRect(0, 0, w, h)
    place(hub, mid)
    hub.style.setProperty("--radius", radius + "px")
    hubFocus += (Number(hub.matches(":hover, :focus-visible")) - hubFocus) * (fixed ? 1 : dt * 12)

    const bodies = groups.map(({ link, profile, colors, active, more }, i) => {
      const angle = (i + .5) * Math.PI * 2 / groups.length
      const spread = groups.length === 4 ? Math.SQRT2 : 1
      const home = {
        x: mid.x - Math.cos(angle) * anchorX * spread,
        y: mid.y - Math.sin(angle) * anchorY * spread,
      }
      const key = profile.packId
      const node = nodes.get(key) ?? { pos: { ...mid }, speed: center(), focus: 0, born: time + .06 * i }
      nodes.set(key, node)
      if (fixed) node.born = time - 1
      const held = drag?.link === link && drag.moved
      const focus = held || link.matches(":hover, :focus-visible")
      node.focus += (Number(focus) - node.focus) * (fixed ? 1 : dt * 13)
      const phase = time * 1.52 + i * 3.8
      const target = held && cursor && drag ? {
        x: clamp(cursor.x - drag.offset.x, 70, w - 70),
        y: clamp(cursor.y - drag.offset.y, size, h - spacing - 40),
      } : {
        x: home.x + Math.cos(phase * .66) * (fixed ? 0 : 5),
        y: home.y + Math.sin(phase) * (fixed ? 0 : 5),
      }
      for (const axis of ["x", "y"] as const) {
        if (fixed || held) {
          node.pos[axis] = target[axis]
          node.speed[axis] = 0
        } else if (time >= node.born) {
          node.speed[axis] += ((target[axis] - node.pos[axis]) * 155 - node.speed[axis] * 19) * dt
          node.pos[axis] += node.speed[axis] * dt
        }
      }
      const split = fixed ? 1 : ease(clamp((time - node.born) * 3, 0, 1))
      const pos = node.pos
      const path = curve(mid, pos, i % 2 ? 1 : -1)
      c.globalAlpha = active || focus ? 1 : .68
      route(c, path, colors.color, size / 75, time, i, active && !fixed)
      c.globalAlpha = 1
      if (split < 1) bridge(c, mid, pos, radius, size * .38, "#fcfbf6")
      const anchor = held || dist(home, pos) > 10 ? pos : home
      place(link, anchor)
      if (more) place(more, { x: anchor.x + size * .41, y: anchor.y + size * .37 })
      link.style.setProperty("--extent", spacing + "px")
      link.style.opacity = String(split)
      return { pos, split, phase, node, anchor }
    })

    groups.forEach(({ colors, profile, tasks }, i) => {
      const { pos, phase, node, split, anchor } = bodies[i]
      const focus = node.focus
      const tilt = Math.sin(phase * .71) * .12 - .05 + clamp(node.speed.x / 1800, -.35, .35)
      halo(c, pos, size * .47, colors.color, time, i, focus)
      for (const [j, { task, button, born }] of tasks.entries()) {
        const step = tasks.length > 1 ? j / (tasks.length - 1) - .5 : (i % 2 ? .4 : -.4)
        const base = -Math.PI * .5 + step * Math.min(4, tasks.length * .76)
        const angle = base + Math.sin(phase + j) * .055
        const f = fixed ? 1 : ease(clamp((time - born) * 2.4, 0, 1))
        const offset = size * (compact ? .96 : 1.11) * f
        const point = { x: pos.x + Math.cos(angle) * offset, y: pos.y + Math.sin(angle) * offset * .87 }
        const hover = button.matches(":hover, :focus-visible")
        const scale = hover ? .52 : .39
        if (f < 1) bridge(c, pos, point, size * .39, size * .15, colors.color)
        c.globalAlpha = inFlight(task) || hover ? 1 : .68
        bot(c, colors, point, size * scale, tilt + step * .5, gaze(point, cursor ?? pos),
          blink(time + j, profile.blinkEvery), hover || task.assignment.state === "completed", f, 0, colors.color)
        c.globalAlpha = 1
        place(button, { x: anchor.x + Math.cos(base) * offset, y: anchor.y + Math.sin(base) * offset * .87 })
      }
      bot(c, colors, pos, size * (1 + .12 * focus), tilt, gaze(pos, cursor ?? mid),
        blink(time + i, profile.blinkEvery), focus > .65, split, .018 * Math.sin(phase * 1.8) + focus * .036)
    })
    core(c, mid, radius * (1 + hubFocus * .05), groups.map(group => group.colors.color),
      gaze(mid, cursor ?? mid), blink(time, 4250), time, hubFocus)
    if (!fixed) request()
  }

  function pointer(event: PointerEvent) {
    const rect = stage.getBoundingClientRect()
    return { x: event.clientX - rect.left, y: event.clientY - rect.top }
  }
  function down(event: PointerEvent) {
    suppress = null
    if (event.button || !event.isPrimary || !(event.target instanceof Element)) return
    const link = event.target.closest<HTMLElement>("[data-leader]")
    if (!link) return
    const pos = nodes.get(groups[Number(link.dataset.leader)].profile.packId)?.pos
    if (!pos) return
    const start = pointer(event)
    drag = { id: event.pointerId, start, link, moved: false, offset: { x: start.x - pos.x, y: start.y - pos.y } }
    link.setPointerCapture(event.pointerId)
  }
  function move(event: PointerEvent) {
    if (!event.isPrimary) return
    cursor = pointer(event)
    if (drag && drag.id === event.pointerId && dist(drag.start, cursor) > 6) drag.moved = true
    request()
  }
  function up(event: PointerEvent) {
    if (drag?.id !== event.pointerId) return
    if (drag.moved) suppress = drag.link
    drag = null
    if (event.pointerType !== "mouse") cursor = null
    request()
  }
  function click(event: MouseEvent) {
    if (suppress && event.detail && event.target instanceof Node && suppress.contains(event.target)) {
      event.preventDefault()
      event.stopPropagation()
    }
    suppress = null
  }
  const listeners = new AbortController()
  const signal = listeners.signal
  stage.addEventListener("pointerdown", down, { signal })
  stage.addEventListener("pointermove", move, { signal })
  stage.addEventListener("lostpointercapture", up, { signal })
  stage.addEventListener("pointerup", up, { signal })
  stage.addEventListener("pointercancel", up, { signal })
  stage.addEventListener("pointerleave", () => { if (!drag) cursor = null; request() }, { signal })
  stage.addEventListener("click", click, { signal, capture: true })
  stage.addEventListener("focusin", request, { signal })
  stage.addEventListener("focusout", request, { signal })
  document.addEventListener("visibilitychange", request, { signal })
  reduced.addEventListener("change", request, { signal })
  const bounds = new ResizeObserver(resize)
  bounds.observe(stage)
  const visibility = new IntersectionObserver(([entry]) => { seen = entry.isIntersecting; request() })
  visibility.observe(stage)
  resize()
  return {
    update(teams: Team[], stop: boolean) {
      paused = stop
      const ids = new Set(teams.flatMap(team => team.tasks.map(task => task.assignment.id)))
      for (const id of arrivals.keys()) if (!ids.has(id)) arrivals.delete(id)
      groups = teams.map(bind)
      if (paused) for (const { tasks } of groups) for (const task of tasks) arrivals.set(task.task.assignment.id, time - 1)
      request()
    },
    dispose() {
      listeners.abort()
      bounds.disconnect()
      visibility.disconnect()
      cancelAnimationFrame(frame)
    },
  }
}

// Positions are in CSS pixels. Each keyed performer keeps its velocity when
// work changes, the container resizes or the user changes the arrangement.
export type Spot = { x: number; y: number; size: number; width: number }
export type Cast = { hub: Spot; seats: Spot[]; height: number; dense: boolean }
export type Point = { x: number; y: number }

export function arrange(count: number, width: number, available: number, rows: boolean): Cast {
  const narrow = width < 510
  const columns = Math.max(2, Math.floor(width / (narrow ? 118 : 155)))
  const dense = count > (narrow ? 4 : 8)
  const grid = rows || dense || (narrow && count > 2)
  const limit = Math.min(count, columns, Math.ceil(Math.sqrt(count * width / Math.max(available, 360))))
  const cols = count ? Math.ceil(count / Math.ceil(count / limit)) : 1
  const lines = Math.ceil(count / Math.max(1, cols))
  const height = grid ? Math.max(available, 132 + lines * (dense ? 122 : 146)) : Math.max(available, 440)
  const cx = width / 2
  const cy = grid ? 57 : height / 2 - 12
  const hub = { x: cx, y: cy, size: grid ? 69 : Math.min(114, width * .19, height * .19), width: 100 }
  const seats = Array.from({ length: count }, (_, i) => {
    if (grid) {
      const row = Math.floor(i / cols)
      const n = Math.min(cols, count - row * cols)
      const cell = Math.min(width / cols, 240)
      return { x: cx + (i % cols - (n - 1) / 2) * cell, y: 112 + (row + .5) * (height - 112) / lines - 14,
        size: dense ? 42 : 53, width: cell - 10 }
    }
    const a = (i + (count % 2 === 0 && count !== 2 ? .5 : 0)) * 2 * Math.PI / count - (count === 2 ? Math.PI : Math.PI / 2)
    const rx = Math.min(width * .35, width / 2 - 90, height * .69)
    const ry = Math.min(height * .346, cy - 61, height - cy - 94)
    return { x: cx + Math.cos(a) * rx, y: cy + Math.sin(a) * ry,
      size: Math.max(43, Math.min(77, height * .124, width / (count >= 7 ? 13 : 10))), width: Math.min(194, width / (count > 5 ? 4 : 3) - 8) }
  })
  return { hub, seats, height, dense }
}

type Particle = Point & { vx: number; vy: number; delay: number }
export function step(p: Particle, target: Point, dt: number, immediate: boolean) {
  if (immediate) {
    p.x = target.x
    p.y = target.y
    p.vx = p.vy = p.delay = 0
    return
  }
  if (p.delay > 0) { const wait = Math.min(dt, p.delay); p.delay -= wait; dt -= wait }
  // Damped spring, bounded substeps so a backgrounded tab cannot explode.
  while (dt > 0) {
    const t = Math.min(dt, .008)
    p.vx += (225 * (target.x - p.x) - 24 * p.vx) * t
    p.vy += (225 * (target.y - p.y) - 24 * p.vy) * t
    p.x += p.vx * t
    p.y += p.vy * t
    dt -= t
  }
}

export type FieldActor = { key: string; spot: Spot; parent?: string; moving?: boolean; hidden: boolean }
export type Gesture = { id: string; from: Point; offset: Point; moved: boolean; pointerId: number }

export function animateField(stage: HTMLElement, actors: FieldActor[], still: boolean, memory: Map<string, Particle>,
  pointer: { at: Point | null; hold: Gesture | null }) {
  const start = performance.now()
  const hub = actors[0].spot
  const ids = new Set(actors.map(a => a.key))
  for (const key of memory.keys()) if (!ids.has(key)) memory.delete(key)
  const figures = Array.from(stage.querySelectorAll<HTMLElement>("[data-actor]"))
  const links = Array.from(stage.querySelectorAll<SVGPathElement>("path[data-link]"))
  const gaze = figures.map(node => node.querySelector<SVGGElement>("[data-eyes]")!)
  const positions = actors.map(({ key, parent }, i) => {
    const origin = memory.get(parent || "") || hub
    const p = memory.get(key) ?? { x: origin.x, y: origin.y, vx: 0, vy: 0, delay: Math.min(i * .021, .31) }
    memory.set(key, p)
    return p
  })
  let frame = 0
  let previous = start
  function tick(now: number) {
    const dt = Math.min(.7, (now - previous) / 1000)
    previous = now
    const { at, hold } = pointer
    let unsettled = false
    const pulling = hold?.id === "hub" && hold.moved && at && !still
    stage.toggleAttribute("data-pulling", !!pulling)
    actors.forEach(({ key, spot, parent, hidden, moving }, i) => {
      const origin = parent && memory.get(parent)
      const p = positions[i]
      const target = { x: spot.x, y: spot.y }
      const parentActor = parent && byKey.get(parent)
      if (origin && parentActor) {
        target.x += origin.x - parentActor.spot.x
        target.y += origin.y - parentActor.spot.y
      }
      const held = hold?.id === key && hold.moved && at
      if (held) {
        target.x = Math.max(32, Math.min(stage.clientWidth - 32, at.x + hold.offset.x))
        target.y = Math.max(32, Math.min(stage.clientHeight - 45, at.y + hold.offset.y))
      } else if (pulling && i && !parent && !hidden) {
        const leader = positions[0]
        const orbit = (now - start) / 1400 + i * 2.39996
        const scale = Math.min(.78, .34 + Math.sqrt(i) * .075)
        const r = hub.size * .58 + Math.sqrt(i) * 22
        target.x = leader.x + r * Math.cos(orbit) * scale
        target.y = leader.y + r * Math.sin(orbit) * scale
      } else if (at && !still && !hidden && i && !parent) {
        // Sweep the pointer through the swarm. Neighboring faces part gently.
        const dx = target.x - at.x, dy = target.y - at.y
        const dist = Math.hypot(dx, dy)
        const strength = (hold?.moved ? .46 : .14) * Math.max(0, 1 - dist / 154) * Math.min(1, Math.max(0, (dist - 32) / 35))
        target.x += dx * strength
        target.y += dy * strength
      }
      step(p, target, dt, still || Boolean(held))
      const turning = !still && !held ? Math.max(-.34, Math.min(.34, p.vx * .00048)) : 0
      const delta = Math.hypot(p.x - target.x, p.y - target.y)
      if (delta > .08 || Math.abs(p.vx) + Math.abs(p.vy) > 1) unsettled = true
      if (i && !parent) figures[i].toggleAttribute("data-travel", delta > 28)
      // Keep the hub above the school while dragging, then spring home.
      const sx = Math.min(.22, Math.abs(turning))
      const drift = !still && moving ? Math.sin(now * .0026 + i * 1.5) * 2.3 : 0
      const y = p.y
      figures[i].style.transform = "translate3d(" + p.x.toFixed(2) + "px," + y.toFixed(2) + "px,0) translate(-50%,-50%)"
      const glyph = figures[i].firstElementChild as SVGSVGElement
      glyph.style.transform = "translateY(" + drift.toFixed(2) + "px) rotate(" + turning.toFixed(3) + "rad) scale(" + (1 + sx) + "," + (1 - sx) + ")"
      if (gaze[i]) {
        const look = at || (origin || positions[0])
        const dx = look.x - p.x, dy = look.y - p.y
        const factor = 8 / Math.max(86, Math.hypot(dx, dy))
        const blink = !still && visibleMotion && (now + i * 1417) % (4200 + i % 6 * 227) < 112
        gaze[i].style.transform = "translate(" + (dx * factor) + "px," + (dy * factor) + "px) scaleY(" + (blink ? .14 : 1) + ")"
      }
      if (i) {
        const from = origin || positions[0]
        const x = (from.x + p.x) / 2
        links[i - 1].setAttribute("d", "M" + from.x + "," + from.y + " C" + x + "," + from.y + " " + x + "," + y + " " + p.x + "," + y)
      }
    })
    frame = !still && (unsettled || visibleMotion || !!pulling) ? requestAnimationFrame(tick) : 0
  }
  const byKey = new Map(actors.map(a => [a.key, a]))
  const visibleMotion = actors.some(a => !a.hidden && a.moving)
  function wake() { if (!frame) frame = requestAnimationFrame(tick) }
  tick(start)
  stage.addEventListener("pointermove", wake)
  stage.addEventListener("pointerleave", wake)
  stage.addEventListener("lostpointercapture", wake)
  return () => {
    cancelAnimationFrame(frame)
    stage.removeEventListener("pointermove", wake)
    stage.removeEventListener("pointerleave", wake)
    stage.removeEventListener("lostpointercapture", wake)
  }
}

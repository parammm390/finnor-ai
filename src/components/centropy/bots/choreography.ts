// Every bot and assignment owns one persistent position. Layout changes supply
// destinations, so a resize or a work update can interrupt a gesture cleanly.
export type Spot = { x: number; y: number; size: number; width: number }
export type Cast = { hub: Spot; seats: Spot[]; height: number; dense: boolean }
export type Point = { x: number; y: number }

export function arrange(count: number, width: number, available: number, rows: boolean): Cast {
  const dense = count > (width < 570 ? 6 : 8)
  const grid = rows || dense || (width < 540 && count > 2) || (width < 760 && count > 6)
  const center = width / 2
  if (!grid || !count) {
    const height = Math.max(available, count >= 7 ? 494 : 364)
    const cy = height / 2 - 10
    const hub = { x: center, y: cy, size: Math.min(141, width * .218, height * .218), width: 100 }
    const size = Math.max(40, Math.min(92, height * .139, width / (count > 6 ? 13 : 9)))
    const rx = Math.min(width * .34, width / 2 - size * 1.35, height * .795)
    const ry = Math.min(height * .365, cy - size * 1.15, height - cy - size * .61 - 52)
    const seats = Array.from({ length: count }, (_, i) => {
      const angle = Math.PI * 2 * (i + (count > 2 && count % 2 === 0 ? .5 : 0)) / count - (count <= 2 ? Math.PI : Math.PI / 2)
      const x = center + Math.cos(angle) * rx
      return { x, y: cy + Math.sin(angle) * ry, size,
        width: Math.min(206, width / (count > 5 ? 4 : 3) - 8, x * 2 - 1, (width - x) * 2 - 1) }
    })
    return { hub, seats, height, dense }
  }

  // A centered clearing in a staggered school keeps the leader within reach
  // on a phone. Explicit rows reserve a rail above the group.
  const minimum = dense ? 122 : 151
  const capacity = Math.max(2, Math.floor(width / (width < 570 ? 118 : dense ? 123 : 152)))
  const fit = Math.max(1, Math.floor((available - 99) / minimum))
  const ideal = Math.ceil(Math.sqrt(count * width / Math.max(available, 340)))
  const columns = Math.max(1, Math.min(capacity, count, Math.max(ideal, Math.ceil(count / fit))))
  const lines = Math.ceil(count / columns)
  const pocket = !rows && count > 2 && Math.floor(lines / 2) * minimum + 96 <= available
  const gap = pocket ? 96 : 99
  const height = Math.max(available, gap + lines * minimum)
  const pitch = (height - gap) / Math.max(lines, 1)
  const split = pocket ? Math.floor(lines / 2) : 0
  const hub = { x: center, y: split * pitch + gap / 2, size: pocket ? 84 : 72, width: 96 }
  const size = dense ? 42 : 52
  const seats = Array.from({ length: count }, (_, i) => {
    const row = Math.floor(i / columns)
    const n = Math.min(columns, count - row * columns)
    const cell = Math.min(width / (columns + (pocket ? .2 : 0)), 242)
    const shift = pocket && columns > 2 && n > 1 ? row % 2 ? .095 : -.095 : 0
    const x = center + (i % columns - (n - 1) / 2 + shift) * cell
    return { x, y: (row + .5) * pitch + (row >= split ? gap : 0) - (dense ? 10 : 14), size, width: cell - 6 }
  })
  return { hub, seats, height, dense }
}

// Distribute a team's assignments around the open part of its silhouette.
// Alternating radius gives each member its own breathing room and leaves the
// label below clear. Positions depend only on the team's data, never the clock.
export function satellite(seat: Spot, size: number, index: number, count: number): Spot {
  const a = -Math.PI * .5 + (count < 2 ? .62 : (index / (count - 1) - .5) * Math.min(4.06, .92 * (count - 1)))
  const radius = Math.min(seat.width * .445, seat.size * 1.02, size * (.91 + .1 * Math.cos(index * 3.47)) + 4)
  return { x: seat.x + radius * Math.cos(a), y: seat.y + radius * .88 * Math.sin(a) - 3,
    size: Math.max(16, size * (.36 + .043 * Math.sin(5 * index + 1))), width: 0 }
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
  while (dt > 0) {
    const t = Math.min(dt, .008)
    p.vx += (225 * (target.x - p.x) - 24 * p.vx) * t
    p.vy += (225 * (target.y - p.y) - 24 * p.vy) * t
    p.x += p.vx * t
    p.y += p.vy * t
    dt -= t
  }
}

export type FieldActor = { key: string; spot: Spot; parent?: string; moving?: boolean; hidden: boolean; color: string; state: string }
export type Gesture = { id: string; from: Point; offset: Point; moved: boolean; pointerId: number; trail: Point[] }
type Body = Particle & { scale: number; hidden: boolean; gaze: Point; state: string; impulse: number; arc: number }
const clamp = (v: number, min: number, max: number) => Math.min(max, Math.max(min, v))
const distance = (a: Point, b: Point) => Math.hypot(a.x - b.x, a.y - b.y)
const mix = (a: number, b: number, amount: number) => a + (b - a) * amount
const shift = (p: Point) => "translate3d(" + p.x.toFixed(2) + "px," + p.y.toFixed(2) + "px,0)"

// Insert samples by travel distance, not event rate. A fast swipe on a touch
// screen carries the same number of followers as a slow mouse movement.
export function follow(trail: Point[], leader: Point, count: number) {
  const last = trail[0]
  if (!last) trail.push({ ...leader })
  else {
    const length = distance(last, leader)
    for (let d = 9; d <= length; d += 9) {
      trail.unshift({ x: last.x + (leader.x - last.x) / length * d, y: last.y + (leader.y - last.y) / length * d })
    }
  }
  if (trail.length > count) trail.length = count
}

function connect(ctx: CanvasRenderingContext2D, from: Point, to: Point, color: string, focus: boolean, flowing: boolean, phase: number) {
  const x = (from.x + to.x) / 2
  ctx.beginPath()
  ctx.moveTo(from.x, from.y)
  ctx.bezierCurveTo(x, from.y, x, to.y, to.x, to.y)
  ctx.strokeStyle = color
  ctx.lineWidth = focus ? 1.5 : 1
  ctx.setLineDash(focus ? [] : [1.3, 5.5])
  ctx.globalAlpha = focus ? .49 : flowing ? .28 : .14
  ctx.stroke()
  if (flowing) {
    const t = phase % 1
    const px = x + (from.x - x) * (1 - t) ** 3 + (to.x - x) * t ** 3
    const py = mix(from.y, to.y, t * t * (3 - 2 * t))
    ctx.globalAlpha = focus ? .97 : .72
    ctx.fillStyle = color
    ctx.beginPath()
    ctx.arc(px, py, focus ? 3.1 : 2, 0, 2 * Math.PI)
    ctx.fill()
  }
}

// Join two departing surfaces at their tangent points. The neck of the
// connection thins with distance, then breaks before the cluster settles.
function bridge(ctx: CanvasRenderingContext2D, hub: Point, p: Point, r: number, tip: number) {
  const length = distance(hub, p)
  const amount = clamp(1 - (length - r) / (tip * 3 + 36), 0, 1)
  if (!amount || length <= r * .78) return
  const h = Math.min(r * .62, tip * 1.48) * Math.sqrt(amount)
  const throat = Math.sqrt(r * r - h * h) - 1
  const mid = mix(throat, length, .43)
  ctx.save()
  ctx.translate(hub.x, hub.y)
  ctx.rotate(Math.atan2(p.y - hub.y, p.x - hub.x))
  ctx.fillStyle = "#eeeeed"
  ctx.globalAlpha = Math.min(1, 2 * amount)
  ctx.beginPath()
  ctx.moveTo(throat, -h)
  ctx.bezierCurveTo(mid, -h * .1, mid, 0, length, -h * .6)
  ctx.lineTo(length, h * .6)
  ctx.bezierCurveTo(mid, 0, mid, h * .1, throat, h)
  ctx.fill()
  ctx.restore()
}

export function animateField(stage: HTMLElement, actors: FieldActor[], still: boolean, memory: Map<string, Body>,
  pointer: { at: Point | null; hold: Gesture | null }, hovered: string) {
  const start = performance.now()
  const byKey = new Map(actors.map(a => [a.key, a]))
  const hub = actors[0].spot
  const width = stage.clientWidth, height = stage.clientHeight
  const canvas = stage.querySelector<HTMLCanvasElement>("canvas[data-links]")!
  const context = canvas.getContext("2d")
  const pixelRatio = Math.min(devicePixelRatio, 2, Math.sqrt(3500000 / (width * height)), 8192 / height)
  if (context && (context.canvas.width !== Math.round(width * pixelRatio) || context.canvas.height !== Math.round(height * pixelRatio))) {
    context.canvas.width = Math.round(width * pixelRatio)
    context.canvas.height = Math.round(height * pixelRatio)
    context.scale(pixelRatio, pixelRatio)
    context.lineCap = "round"
  }
  for (const key of memory.keys()) if (!byKey.has(key)) memory.delete(key)
  const figures = Array.from(stage.querySelectorAll<HTMLElement>("[data-actor]"))
  const gaze = figures.map(node => node.querySelector<SVGGElement>("[data-eyes]")!)
  const glyph = figures.map(node => node.firstElementChild as HTMLElement)
  const team = byKey.get(hovered)?.parent || hovered
  const gathered = actors.length > 1 && actors.slice(1).every(a => a.hidden)
  const positions = actors.map(({ key, parent, hidden, state, spot }, i) => {
    const origin = memory.get(parent || "hub") || hub
    const existing = memory.get(key)
    const entering = !existing || existing.hidden !== hidden
    const p: Body = existing ?? { x: origin.x, y: origin.y, vx: 0, vy: 0, delay: 0,
      scale: i ? .14 : .82, hidden, gaze: { x: 0, y: 0 }, state, impulse: 0, arc: 0 }
    if (i && entering) {
      p.delay = hidden ? .44 * (1 - i / actors.length) : (parent ? .096 : 0) + .46 * i / actors.length
      p.arc = Math.min(1, distance(p, spot) / 160)
    }
    if (p.state !== state && !hidden) p.impulse = 1
    p.state = state
    p.hidden = hidden
    memory.set(key, p)
    return p
  })
  const lead = positions[0]
  const active = actors.some(a => !a.hidden && a.moving)
  const showRoutes = actors.filter(a => !a.hidden && !a.parent).length <= 9 && hub.y > 60
  let frame = 0
  let previous = start
  let visible = true
  function tick(now: number) {
    const dt = Math.max(0, Math.min(.6, (now - previous) / 1000))
    previous = now
    const { at, hold } = pointer
    const pulling = hold?.id === "hub" && hold.moved && at && !still
    const ease = still ? 1 : 1 - Math.exp(-dt * 14)
    let unsettled = false
    let slot = 0
    const trail = pulling ? hold.trail : []
    stage.toggleAttribute("data-pulling", !!pulling)
    context?.clearRect(0, 0, width, height)
    actors.forEach(({ key, spot, parent, hidden, moving, color, state }, i) => {
      const p = positions[i]
      const origin = parent ? memory.get(parent)! : lead
      const target = { x: spot.x, y: spot.y }
      const matches = team === (parent || key)
      const held = hold?.id === key && hold.moved && at
      let size = i || !gathered ? 1 : 1.22
      if (hidden && i) {
        target.x = lead.x
        target.y = lead.y
        size = clamp((distance(p, lead) - hub.size * .21) / 128, 0, .86)
      } else if (hidden) {
        size = 0
      } else if (held) {
        target.x = at.x + hold.offset.x
        target.y = at.y + hold.offset.y
        if (pulling) size = .77
      } else if (pulling && i) {
        // Different weights in one continuous train. Curl the unsampled tail
        // around the last point until the pointer has travelled far enough.
        slot += parent ? 2 : 4
        const d = Math.min(slot, 145)
        const tail = trail[Math.min(d, trail.length - 1)] || lead
        const free = Math.max(0, slot - trail.length + 1)
        const a = free * .375 + now * .00055
        const r = free ? 36 + Math.sqrt(free) * 9 : 0
        target.x = tail.x + Math.cos(a) * r
        target.y = tail.y + Math.sin(a) * r
        size = parent ? .83 : .56
      } else if (parent) {
        const seat = byKey.get(parent)!.spot
        const spread = matches && !still ? 1.095 : 1
        target.x = origin.x + (spot.x - seat.x) * spread
        target.y = origin.y + (spot.y - seat.y) * spread
      } else if (at && !still && !hidden && i && !matches) {
        const length = distance(target, at)
        const push = (hold?.moved ? .51 : .24) * clamp(1 - length / 203, 0, 1) * clamp((length - 34) / 50, 0, 1)
        target.x += (target.x - at.x) * push
        target.y += (target.y - at.y) * push
      }
      if (held || pulling || parent) {
        const margin = spot.size * size / 2 + 2
        target.x = clamp(target.x, margin, width - margin)
        target.y = clamp(target.y, margin, height - margin)
      }
      // A tangential impulse gives splitting and rejoining opposite arcs.
      if (p.arc && p.delay <= dt && !still) {
        const kick = (hidden ? -5.6 : 6.8) * p.arc
        p.vx += (target.y - p.y) * kick
        p.vy -= (target.x - p.x) * kick
        p.arc = 0
      }
      step(p, target, dt, still || !!held)
      if (i === 0 && pulling) follow(trail, p, 146)
      const delta = distance(p, target)
      const speed = Math.hypot(p.vx, p.vy)
      const travelling = delta > 18 || p.delay > 0 || speed > 285
      if (p.delay <= 0 || still) p.scale = mix(p.scale, size, ease)
      if (still) p.arc = p.impulse = 0
      p.impulse = Math.max(0, p.impulse - dt * 1.85)
      const beat = Math.sin(p.impulse * Math.PI) * p.impulse
      if (delta > .04 || speed > .5 || p.delay || p.impulse || Math.abs(size - p.scale) > .002) unsettled = true
      const node = figures[i]
      if (!parent && i) node.toggleAttribute("data-travel", travelling || !!held)
      const gone = hidden && (still || p.scale < .04)
      node.style.visibility = gone ? "hidden" : ""
      if (gone) return
      node.style.transform = shift(delta > .06 || speed > .5 ? p : target) + " translate(-50%,-50%)"
      if (i) node.toggleAttribute("data-fusing", !still && !pulling && !held && travelling && (hidden || distance(lead, p) < hub.size * .99))
      const turn = clamp(p.vx * .00036, -.48, .48)
      const drift = !still && moving && !travelling && !held && !pulling ? Math.sin(now * .002 + i * 1.5) * (parent ? 2.7 : 1.6) : 0
      const squash = clamp(speed * .00013, 0, .22)
      const scale = p.scale + .16 * beat
      glyph[i].style.transform = "translateY(" + (drift - beat * 8).toFixed(2) + "px) rotate(" + turn.toFixed(3) +
        "rad) scale(" + (scale * (1 + squash)).toFixed(3) + "," + (scale * (1 - squash)).toFixed(3) + ")"
      const look = !still && at || origin
      const f = (i ? 7.6 : 13) / Math.max(80, distance(p, look))
      const dx = (look.x - p.x) * f, dy = (look.y - p.y) * f
      p.gaze.x = mix(p.gaze.x, dx, ease)
      p.gaze.y = mix(p.gaze.y, dy, ease)
      if (Math.abs(p.gaze.x - dx) + Math.abs(p.gaze.y - dy) > .05) unsettled = true
      const blink = !still && active && (now + i * 1417) % (4340 + i % 6 * 227) < 98
      const expression = "translate(" + p.gaze.x.toFixed(2) + " " + p.gaze.y.toFixed(2) + ") scale(1 " + (blink ? .09 : 1) + ")"
      if (gaze[i].getAttribute("transform") !== expression) gaze[i].setAttribute("transform", expression)
      if (!context || !i || hidden && !gathered) return
      if (!still && !pulling && travelling && !actors[0].hidden && distance(lead, p) < hub.size * 1.14) {
        bridge(context, lead, p, hub.size * lead.scale * .47, spot.size * scale * .38)
      } else if (pulling || travelling && speed > 390) {
        const point = pulling ? positions[i - 1] : { x: p.x - p.vx * .043, y: p.y - p.vy * .043 }
        if (distance(p, point) < 130) {
          context.globalAlpha = pulling ? .45 : .22
          context.strokeStyle = color
          context.lineWidth = Math.min(17, spot.size * scale * .46)
          context.setLineDash([])
          context.beginPath()
          context.moveTo(point.x, point.y)
          context.lineTo(p.x, p.y)
          context.stroke()
        }
      } else if (!hidden && !travelling && (matches || !parent && showRoutes && state !== "quiet" && (!team || team === "hub"))) {
        connect(context, origin, p, color, matches, !still && !!moving, now / 2700 + i * .382)
      }
    })
    frame = !still && visible && (unsettled || active || !!pulling) ? requestAnimationFrame(tick) : 0
  }
  function wake() { if (visible && !frame && !still) frame = requestAnimationFrame(tick) }
  const observer = new IntersectionObserver(([entry]) => { visible = entry.isIntersecting; wake() })
  observer.observe(stage)
  tick(start)
  const events = ["pointermove", "pointerleave", "lostpointercapture", "pointerup", "pointercancel"]
  events.forEach(event => stage.addEventListener(event, wake))
  return () => {
    observer.disconnect()
    cancelAnimationFrame(frame)
    events.forEach(event => stage.removeEventListener(event, wake))
  }
}

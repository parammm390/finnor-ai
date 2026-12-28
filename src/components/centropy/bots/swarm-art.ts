import type { BotAppearance, BotFinish } from "./bot-profiles"

type Species = { shape: keyof typeof shapes; high: string; color: string; low: string }
const silhouettes = { keel: "square", dial: "flower", sill: "pill", crown: "star" } as const
const finishes: Record<BotFinish, [string, string, string]> = {
  glacier: ["#8bdfff", "#55abff", "#3472ef"],
  iris: ["#e7beff", "#c191ff", "#9468fa"],
  jade: ["#8af7ce", "#32dcac", "#19bc9b"],
  amber: ["#fff18c", "#ffd342", "#ffac39"],
  copper: ["#ffc78a", "#ff9468", "#f8664f"],
  orchid: ["#ffb0e0", "#ff7fbf", "#ff58ac"],
  graphite: ["#b9c5dd", "#8c9bb9", "#69748d"],
  silver: ["#ffffff", "#d5dce3", "#94a8bd"],
}

export function palette(look: BotAppearance): Species {
  const [high, color, low] = finishes[look.finish]
  return { high, color, low, shape: silhouettes[look.casing] }
}

export type Point = { x: number; y: number }
const TAU = Math.PI * 2
export const clamp = (n: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, n))
export const ease = (p: number) => p * p * (3 - 2 * p)
const mix = (a: number, b: number, t: number) => a + (b - a) * t
const lerp = (a: Point, b: Point, t: number) => ({x: mix(a.x, b.x, t), y: mix(a.y, b.y, t)})
export const dist = (a: Point, b: Point) => Math.hypot(a.x - b.x, a.y - b.y)
const polar = (origin: Point, angle: number, r: number) => ({
  x: origin.x + r * Math.cos(angle), y: origin.y + r * Math.sin(angle),
})

function petals(count: number, inner: number, rounding: number) {
  const pts = Array.from({length: 2 * count}, (_, i) =>
    polar({x: 0, y: 0}, Math.PI * (i / count - .5), i % 2 ? inner : 54))
  const xy = ({ x, y }: Point) => x.toFixed(2) + " " + y.toFixed(2)
  return pts.map((p, i) => {
    const r = i % 2 ? .17 : rounding
    return (i === 0 ? "M" : "L") + xy(lerp(p, pts.at(i - 1)!, r)) +
      "Q" + xy(p) + " " + xy(lerp(p, pts[(i + 1) % pts.length], r))
  }).join("") + "Z"
}

const shapes = {
  flower: "M0 -32C23 -64 65 -22 33 0C65 24 23 64 0 33C-23 64 -65 24 -33 0C-65 -22 -23 -64 0 -32Z",
  star: petals(9, 34, .41),
  square: "M-24 -43H24Q44 -43 44 -23V23Q44 43 24 43H-24Q-44 43 -44 23V-23Q-44 -43 -24 -43Z",
  pill: "M-23 -30H23A30 30 0 0 1 23 30H-23A30 30 0 0 1 -23 -30Z",
}
type Curve = [Point, Point, Point, Point]
export function curve(a: Point, b: Point, flip: number): Curve {
  const v = {x: b.x - a.x, y: b.y - a.y}
  const turn = flip * .228
  return [a,
    {x: a.x + v.x * .36 - v.y * turn, y: a.y + v.y * .36 + v.x * turn},
    {x: a.x + v.x * .66 + v.y * turn, y: a.y + v.y * .66 - v.x * turn}, b]
}

function along([a, b, c, d]: Curve, t: number): Point {
  const u = 1 - t
  return {
    x: a.x*u**3 + 3*b.x*t*u*u + 3*c.x*t*t*u + d.x*t**3,
    y: a.y*u**3 + 3*b.y*t*u*u + 3*c.y*t*t*u + d.y*t**3,
  }
}

type Brush = CanvasRenderingContext2D
const paths = new Map<string, Path2D>()
function disc(c: Brush, x: number, y: number, radius: number, color: string) {
  c.beginPath()
  c.arc(x, y, radius, 0, TAU)
  c.fillStyle = color
  c.fill()
}

function glow(c: Brush, pos: Point, size: number, color: string, alpha: number) {
  const brush = c.createRadialGradient(pos.x, pos.y, 0, pos.x, pos.y, size)
  brush.addColorStop(0, color)
  brush.addColorStop(1, color + "00")
  c.save()
  c.globalAlpha *= alpha
  c.fillStyle = brush
  c.fillRect(pos.x - size, pos.y - size, size * 2, size * 2)
  c.restore()
}

function star(c: Brush, x: number, y: number, r: number, color: string) {
  c.beginPath()
  c.moveTo(x, y - r)
  c.quadraticCurveTo(x + r * .2, y - r * .15, x + r, y)
  c.quadraticCurveTo(x + r * .2, y + r * .15, x, y + r)
  c.quadraticCurveTo(x - r * .2, y + r * .15, x - r, y)
  c.quadraticCurveTo(x - r * .2, y - r * .15, x, y - r)
  c.fillStyle = color
  c.fill()
}

function eyes(c: Brush, gaze: Point, blink: number, happy: boolean, core = false, ink = "#141319") {
  c.save()
  c.translate(gaze.x * (core ? 13 : 8), gaze.y * (core ? 10 : 6))
  c.scale(1, 1 - blink * .91)
  c.fillStyle = c.strokeStyle = ink
  const spread = core ? 11.5 : 13
  for (const dx of [-spread, spread]) {
    c.beginPath()
    if (happy) {
      c.lineWidth = core ? 4.5 : 6
      c.lineCap = "round"
      c.moveTo(dx - 5.5, 1.5)
      c.quadraticCurveTo(dx, -8, dx + 5.5, 1.5)
      c.stroke()
    } else {
      const width = core ? 11 : 12.5, height = core ? 18 : 16
      c.roundRect(dx - width / 2, -height / 2, width, height, width / 2)
      c.fill()
    }
  }
  c.restore()
}

export function bot(c: Brush, species: Species, pos: Point, size: number, angle: number,
  gaze: Point, blink: number, happy: boolean, split: number, stretch: number, ink = "#faf9f3") {
  const { shape, high, low } = species
  let outline = paths.get(shape)
  if (!outline) {
    outline = new Path2D(shapes[shape])
    paths.set(shape, outline)
  }
  c.save()
  c.translate(pos.x, pos.y)
  c.rotate(angle)
  c.scale(size * (1 + stretch) / 100, size * (1 - stretch) / 100)
  if (split < .55) disc(c, 0, 0, 40 * (1 - split / .55), ink)
  const gradient = c.createLinearGradient(-23, -36, 20, 49)
  gradient.addColorStop(0, high)
  gradient.addColorStop(.6, species.color)
  gradient.addColorStop(1, low)
  c.fillStyle = gradient
  c.globalAlpha *= split
  c.fill(outline)
  eyes(c, gaze, blink, happy)
  c.restore()
}

// A pair of tangent curves forms the fluid neck as two bodies part.
export function bridge(c: Brush, a: Point, b: Point, ar: number, br: number, color: string) {
  const gap = dist(a, b)
  if (gap < ar * .7 || gap > ar + br * 3.2) return
  const angle = Math.atan2(b.y - a.y, b.x - a.x)
  const f = clamp((gap - ar - br) / (br * 2.2), 0, 1)
  const s = Math.asin(Math.min(.95, br / ar)) * 1.65 * (1 - f * .8)
  const t = Math.PI * (.68 - f * .6)
  const p = polar(a, angle + s, ar), q = polar(b, angle + Math.PI - t, br)
  const r = polar(b, angle - Math.PI + t, br), u = polar(a, angle - s, ar)
  const k = dist(p, q) * .49
  const p1 = polar(p, angle + s - Math.PI / 2, k)
  const q1 = polar(q, angle + Math.PI * .5 + Math.PI - t, k)
  const r1 = polar(r, angle + Math.PI / 2 + t - Math.PI, k * -1)
  const u1 = polar(u, angle - s + Math.PI / 2, k)
  c.fillStyle = color
  c.beginPath()
  c.moveTo(p.x, p.y)
  c.bezierCurveTo(p1.x, p1.y, q1.x, q1.y, q.x, q.y)
  c.lineTo(r.x, r.y)
  c.bezierCurveTo(r1.x, r1.y, u1.x, u1.y, u.x, u.y)
  c.closePath()
  c.fill()
}

export function route(c: Brush, path: Curve, tint: string, scale: number, time: number,
  index: number, active: boolean) {
  const [a, b, d, e] = path
  const len = dist(a, e)
  if (len < 135 * scale) return
  const factor = clamp(scale, .63, 1.55)
  const grad = c.createLinearGradient(a.x, a.y, e.x, e.y)
  grad.addColorStop(0, tint + "00")
  grad.addColorStop(.25, tint + "66")
  grad.addColorStop(.67, tint + "cd")
  grad.addColorStop(1, tint + "00")
  c.save()
  c.lineCap = "round"
  c.setLineDash([2.8 * factor, 6.6 * factor])
  c.lineDashOffset = active ? -time * 11 : 0
  c.lineWidth = 1.55 * factor
  c.strokeStyle = grad
  c.beginPath()
  c.moveTo(a.x, a.y)
  c.bezierCurveTo(b.x, b.y, d.x, d.y, e.x, e.y)
  c.stroke()
  c.setLineDash([])
  if (active) {
    const alpha = c.globalAlpha
    const start = Math.min(.43, 77 * scale / len)
    for (let i = 0; i < 2; i++) {
      const f = (time * (.26 + index * .014) + index * .31 + i * .5) % 1
      const fade = Math.min(1, Math.sin(f * Math.PI) * 2)
      const t = mix(start, .9, f)
      const p = along(path, t), tail = along(path, Math.max(0, t - 23 * scale / len))
      c.globalAlpha = fade * alpha
      const trail = c.createLinearGradient(p.x, p.y, tail.x, tail.y)
      trail.addColorStop(0, tint)
      trail.addColorStop(1, tint + "00")
      c.strokeStyle = trail
      c.lineWidth = 2.6 * factor
      c.beginPath()
      c.moveTo(tail.x, tail.y)
      c.lineTo(p.x, p.y)
      c.stroke()
      glow(c, p, 12 * factor, tint, .32)
      disc(c, p.x, p.y, factor * 3.1, tint)
      disc(c, p.x, p.y, factor * 1.45, "#ffffffa1")
    }
  }
  c.restore()
}

export function halo(c: Brush, pos: Point, radius: number, tint: string, time: number, index: number, focus: number) {
  glow(c, pos, radius * 2.9, tint, .09 + focus * .09)
  for (let i = 0; i < 12; i++) {
    const phase = index * 4 + i * 1.9
    const point = polar(pos, phase + .1 * Math.sin(time + phase), radius * (1.62 + i % 4 * .28))
    if (point.y > pos.y + radius * .98) continue
    if (i % 4 === 0) star(c, point.x, point.y, radius * (.115 + .038 * Math.sin(phase + time * 2)), tint)
    else disc(c, point.x, point.y, 1.45 + .5 * Math.sin(phase + time), tint + "87")
  }
}

export function core(c: Brush, pos: Point, radius: number, colors: string[], gaze: Point, blink: number, time: number, focus: number) {
  glow(c, pos, radius * 2.55, "#fffdf9", .11 + .09 * focus)
  c.save()
  c.translate(pos.x, pos.y)
  const ring = radius * 1.31
  const step = TAU / colors.length
  colors.forEach((color, index) => {
    const start = time * .15 + step * index - Math.PI
    c.lineWidth = 1.5
    c.strokeStyle = color + "70"
    c.beginPath()
    c.arc(0, 0, ring, start, start + step - .15)
    c.stroke()
    disc(c, Math.cos(start) * ring, Math.sin(start) * ring, radius * .065, color)
  })
  const squash = Math.sin(time * 2.36) * .014 + focus * .047
  c.scale(1 + squash, 1 - squash)
  disc(c, 0, 0, radius, "#fcfbf6")
  c.scale(radius / 50, radius / 50)
  eyes(c, gaze, blink, focus > .68, true)
  c.restore()
}

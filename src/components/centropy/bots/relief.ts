// A small software light pass shared by the swarm and the letterpress in chat.
// Bake a mask just once. Animation only translates the finished surfaces.
import type { BotCasing } from "./bot-profiles"

export type Shell = BotCasing | "hub"
export type Stamp = { shape: Shell } | { text: string }
const atlas = new Map<string, HTMLCanvasElement>()

function silhouette(c: CanvasRenderingContext2D, stamp: Stamp, side: number) {
  c.fillStyle = "#fff"
  c.save()
  c.scale(side / 100, side / 100)
  if ("text" in stamp) {
    c.font = "1000 100px Arial, sans-serif"
    const m = c.measureText(stamp.text)
    const w = m.actualBoundingBoxLeft + m.actualBoundingBoxRight
    const h = m.actualBoundingBoxAscent + m.actualBoundingBoxDescent
    const s = 81 / Math.max(w, h, 1)
    c.translate(50, 50)
    c.scale(s, s)
    c.lineJoin = "round"
    c.lineWidth = stamp.text.length === 1 ? 7 : 3
    c.strokeStyle = "white"
    const x = -w / 2 + m.actualBoundingBoxLeft, y = m.actualBoundingBoxAscent - h / 2
    c.fillText(stamp.text, x, y)
    c.strokeText(stamp.text, x, y)
  } else {
    const { shape } = stamp
    if (shape === "keel") c.fill(new Path2D("M34 15Q50 -8 66 15L94 66Q107 94 77 94H23Q-7 94 6 66Z"))
    else if (shape === "orbit") c.fill(new Path2D("M33 10 Q50 -5 67 10L91 34Q105 50 91 66L67 90Q50 105 33 90L9 66Q-5 50 9 34Z"))
    else {
      c.beginPath()
      if (shape === "hub") c.arc(50, 50, 48, 0, 2 * Math.PI)
      if (shape === "sill") c.roundRect(1, 20, 98, 60, 30)
      if (shape === "relay") c.roundRect(6, 5, 88, 90, 24)
      if (shape === "dial" || shape === "crown") {
        const n = shape === "dial" ? 9 : 4
        c.translate(50, 50)
        c.rotate(n === 4 ? Math.PI / 4 : 0)
        c.arc(0, 0, n === 4 ? 32 : 36, 0, Math.PI * 2)
        for (let i = 0; i < n; i++) {
          c.rotate(2 * Math.PI / n)
          c.moveTo(0, -32)
          c.arc(0, n === 4 ? -29 : -38, n === 4 ? 27 : 10.8, 0, 2 * Math.PI)
        }
      }
      c.fill()
    }
  }
  c.restore()
}

// Two chamfer sweeps find the distance inside any silhouette, including the
// counters of letters. Round the shoulder and soften the medial ridges.
function profile(pixels: Uint8ClampedArray, n: number, bevel: number) {
  const d = new Float32Array(n * n)
  for (let i = 0; i < d.length; i++) d[i] = pixels[4 * i + 3] === 255 ? n : pixels[4 * i + 3] / 255
  for (const step of [1, -1]) {
    const row = step * n
    for (let i = step === 1 ? n : d.length - n - 1; i >= n && i < d.length - n; i += step) {
      if (d[i]) d[i] = Math.min(d[i], d[i - step] + 1, d[i - row] + 1,
        d[i - row - step] + Math.SQRT2, d[i - row + step] + Math.SQRT2)
    }
  }
  for (let i = 0; i < d.length; i++) {
    const edge = Math.max(0, bevel - d[i])
    d[i] = Math.sqrt(bevel * bevel - edge * edge) + .09 * d[i]
  }
  const buffer = new Float32Array(d.length)
  for (let j = 0; j < 3; j++) {
    for (let i = n; i < d.length - n; i++) buffer[i] = (d[i - 1] + d[i + 1] + 2 * d[i]) / 4
    for (let i = n; i < d.length - n; i++) d[i] = (buffer[i - n] + buffer[i + n] + 2 * buffer[i]) / 4
  }
  return d
}

function bake(stamp: Stamp, color: string, n: number) {
  const canvas = document.createElement("canvas")
  canvas.width = canvas.height = n
  const c = canvas.getContext("2d", { willReadFrequently: true })
  if (!c || typeof Path2D === "undefined" || typeof c.roundRect !== "function") return
  silhouette(c, stamp, n)
  const image = c.getImageData(0, 0, n, n)
  const pixels = image.data
  const hub = "shape" in stamp && stamp.shape === "hub"
  const depth = profile(pixels, n, n * (hub ? .48 : "text" in stamp ? .15 : stamp.shape === "dial" ? .135 : .235))
  const rgb = [1, 3, 5].map(i => parseInt(color.slice(i, i + 2), 16))
  const neutral = Math.max(...rgb) - Math.min(...rgb) < 30
  const mid = (Math.max(...rgb) + Math.min(...rgb)) / 2
  const ink = rgb.map(x => neutral ? x : Math.max(22, Math.min(252, mid + (x - mid) * 1.65 + 10)))
  let seed = 42
  for (let i = n; i < depth.length - n; i++) {
    if (!pixels[i * 4 + 3]) continue
    const u = ((i % n + .5) / n - .5) / .48
    const v = ((Math.floor(i / n) + .5) / n - .5) / .48
    const sphere = Math.sqrt(Math.max(.001, 1 - u * u - v * v))
    const x = hub ? u / sphere : (depth[i - 1] - depth[i + 1]) * .48
    const y = hub ? v / sphere : (depth[i - n] - depth[i + n]) * .48
    const z = 1 / Math.sqrt(1 + x * x + y * y)
    const key = (.86 - .25 * x - .45 * y) * z
    const diffuse = .69 + .34 * key + .12 * (.055 - v)
    const softbox = Math.pow(Math.max(0, (.84 - .24 * x - .48 * y) * z), 15)
    const edge = (1 - z) ** 3
    const rim = Math.max(0, (.18 + .8 * x + .56 * y) * z) ** 8
    seed = Math.imul(seed, 1664525) + 1013904223 | 0
    const grain = (seed / 4294967296) * (hub ? 7 : 14)
    for (let k = 0; k < 3; k++) {
      const light = ink[k] * diffuse + (k === 2 ? 17 : 4) * (1 - key)
      pixels[4 * i + k] = light + (255 - light) * (softbox * .52 + edge * .54 + rim * .45) + grain
    }
  }
  c.putImageData(image, 0, 0)
  return canvas
}

export function faceGeometry(shape: Shell) {
  return { y: shape === "keel" ? 60 : 48, spread: shape === "keel" ? 12 : shape === "hub" || shape === "sill" ? 15 : 14 }
}

export function relief(stamp: Stamp, color: string, n: number) {
  const key = JSON.stringify([stamp, color, n])
  const sprite = atlas.get(key) ?? bake(stamp, color, n)
  if (!sprite) return
  if (atlas.size >= 48 && !atlas.has(key)) atlas.delete(atlas.keys().next().value!)
  atlas.set(key, sprite)
  return sprite
}

export function printRelief(node: HTMLCanvasElement, stamp: Stamp, color: string, n: number) {
  const sprite = relief(stamp, color, n)
  const context = node.getContext("2d")
  if (!context || !sprite) return
  node.width = node.height = n
  context.drawImage(sprite, 0, 0)
  node.dataset.painted = ""
}

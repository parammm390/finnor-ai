import type { BotCasing } from "./bot-profiles"
import { faceGeometry, relief } from "./relief"

type Point = { x: number; y: number }
export type Outfit = { casing: BotCasing; color: string }
type Pose = {
  gaze: Point
  tilt: Point
  drag: Point
  lid: number
  tension: number
  turn: number
  stage: boolean
  previous?: Outfit
  fade: number
}

// Match the swarm at every size, including editor swatches, thread icons and
// the draggable portrait. Only the pose and the eyes need to be drawn again.
export function paintBot(ctx: CanvasRenderingContext2D, width: number, height: number, outfit: Outfit, pose: Pose) {
  ctx.clearRect(0, 0, width, height)
  if (!width || !height) return
  const { tilt, drag, tension, turn, stage, gaze, lid, fade, previous } = pose
  const shape = outfit.casing
  const icon = Math.min(width, height) <= 50
  const side = icon ? 88 : stage ? 320 : 192
  const scale = Math.min(width, height) / (icon ? 100 : stage ? 130 : 116)
  const shell = relief({ shape }, outfit.color, side)
  if (!shell) return
  const { spread, y } = faceGeometry(shape)
  ctx.save()
  ctx.translate(width / 2, height / 2)
  ctx.scale(scale, scale)
  if (!icon) {
    ctx.save()
    ctx.translate(drag.x * .31, shape === "sill" ? 37 : 48)
    ctx.scale(1, .19)
    const shadow = ctx.createRadialGradient(0, 0, 0, 0, 0, 47)
    shadow.addColorStop(0, "rgb(0 0 0 / .5)")
    shadow.addColorStop(1, "transparent")
    ctx.fillStyle = shadow
    ctx.fillRect(-47, -47, 94, 94)
    ctx.restore()
  }
  ctx.translate(drag.x * .42 + tilt.x * 4, drag.y * .41 + tilt.y * 3 - tension * 3)
  ctx.rotate(tilt.x * .12 + drag.x * .004)
  ctx.transform(1 - turn * .93 - Math.abs(tilt.x) * .082, tilt.y * .052, -tilt.x * .08, 1 - tension * .075, 0, 0)
  if (previous) {
    const from = relief({ shape }, previous.color, side)
    if (from) ctx.drawImage(from, -50, -50, 100, 100)
    ctx.globalAlpha = fade
  }
  ctx.drawImage(shell, -50, -50, 100, 100)
  ctx.globalAlpha = 1
  ctx.translate(gaze.x * 8, y - 50 + gaze.y * 7)
  ctx.scale(1, lid)
  for (const x of [-spread, spread]) {
    ctx.fillStyle = "#14131b"
    ctx.beginPath()
    ctx.ellipse(x, 0, icon ? 6.9 : 5.8, icon ? 9 : 7.65, 0, 0, Math.PI * 2)
    ctx.fill()
    if (icon) continue
    ctx.fillStyle = "#fbfdffdc"
    ctx.beginPath()
    ctx.ellipse(x - 1.75, -3.1, 1.35, 1.6, 0, 0, Math.PI * 2)
    ctx.fill()
  }
  ctx.restore()
}

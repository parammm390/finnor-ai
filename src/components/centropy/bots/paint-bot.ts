import type { BotCasing } from "./bot-profiles"

type Point = { x: number; y: number }
export type RGB = readonly [number, number, number]
type Pose = {
  gaze: Point
  tilt: Point
  drag: Point
  lid: number
  tension: number
  turn: number
  stage: boolean
}
type CasingGeometry = {
  silhouette: string
  visor: [number, number, number, number, number]
  bolts: Array<[number, number]>
  engraving: string
  eyes: { width: number; height: number; spacing: number; radius: number }
  material: { depth: number; sheen: number; edge: number }
}

const casings: Record<BotCasing, CasingGeometry> = {
  keel: {
    silhouette: 'M36 39 Q41 22 62 22 H154 Q173 22 181 36 L203 66 Q207 72 206 84 L200 125 Q199 137 184 146 L151 160 H58 Q42 160 31 148 L15 126 Q11 121 12 108 L16 67 Q17 55 36 39Z',
    visor: [35, 60, 150, 71, 27], bolts: [[53, 38], [165, 39], [42, 137], [175, 135]],
    engraving: 'M24 78 L22 100 M28 79 L26 101 M190 86 L189 110 M194 85 L193 109 M66 148 H148',
    eyes: { width: 32, height: 36, spacing: 46, radius: 10 },
    material: { depth: 12, sheen: .71, edge: .46 },
  },
  dial: {
    silhouette: 'M69 12 H135 Q160 14 177 39 L191 68 V111 Q188 137 168 149 L142 165 H80 Q58 163 44 146 L32 126 Q25 116 25 95 V59 Q25 34 53 20Z',
    visor: [47, 48, 121, 86, 37], bolts: [[66, 37], [151, 37], [66, 143], [151, 143]],
    engraving: 'M46 51 Q36 62 36 79 V100 Q36 115 46 125 M168 51 Q180 65 180 79 V100 Q180 115 168 125 M90 151 H124',
    eyes: { width: 43, height: 45, spacing: 0, radius: 15 },
    material: { depth: 16, sheen: .84, edge: .61 },
  },
  sill: {
    silhouette: 'M21 47 Q23 29 42 29 H139 L156 42 H188 Q202 42 205 61 L212 112 Q214 139 186 148 H57 L29 140 Q10 134 10 113Z',
    visor: [32, 58, 151, 67, 24], bolts: [[35, 43], [188, 56], [34, 124], [190, 131]],
    engraving: 'M48 39 H135 L147 49 M50 134 H84 L92 140 H123 L131 134 H171 M196 72 L201 103',
    eyes: { width: 35, height: 31, spacing: 49, radius: 12 },
    material: { depth: 9, sheen: .56, edge: .32 },
  },
  orbit: {
    silhouette: 'M108 9 C162 9 191 52 191 97 C191 142 155 169 111 169 C56 169 26 141 26 91 C26 42 65 9 108 9Z',
    visor: [45, 54, 128, 81, 40], bolts: [[76, 31], [141, 31], [83, 148], [136, 148]],
    engraving: 'M50 61 Q64 24 110 25 Q155 24 169 61 M89 155 H127 M34 87 V103 M183 87 V103',
    eyes: { width: 19, height: 42, spacing: 47, radius: 9 },
    material: { depth: 15, sheen: .69, edge: .4 },
  },
  relay: {
    silhouette: 'M48 35 H166 Q199 35 205 62 L213 105 Q214 145 168 145 H50 Q9 145 8 114 L13 66 Q17 35 48 35Z',
    visor: [27, 57, 164, 66, 32], bolts: [[38, 49], [174, 49], [42, 132], [174, 132]],
    engraving: 'M19 93 V110 M203 90 V108 M80 45 H138 M84 134 H137',
    eyes: { width: 26, height: 25, spacing: 62, radius: 12 },
    material: { depth: 10, sheen: .67, edge: .46 },
  },
  crown: {
    silhouette: 'M34 48 Q49 28 74 23 L116 17 Q131 14 150 28 L181 53 Q195 64 194 81 L199 112 Q199 134 177 145 L137 161 H73 Q51 161 33 142 L17 116 Q11 106 15 91Z',
    visor: [38, 54, 137, 79, 29], bolts: [[63, 39], [150, 44], [45, 128], [167, 132]],
    engraving: 'M30 76 L52 51 M173 61 L187 81 M58 142 L77 150 H134 L156 140 M94 32 L118 26 L134 32',
    eyes: { width: 49, height: 39, spacing: 0, radius: 12 },
    material: { depth: 14, sheen: .9, edge: .56 },
  },
}

const shells = new Map<BotCasing, Path2D>()
const engravings = new Map<BotCasing, Path2D>()
let grain: Path2D | undefined
let lensDots: Path2D | undefined

function tone(color: RGB, towardWhite = 0, opacity = 1) {
  const end = towardWhite < 0 ? 0 : 255
  return `rgb(${color.map(channel => Math.round(channel + (end - channel) * Math.abs(towardWhite))).join(" ")} / ${opacity})`
}

function rounded(ctx: CanvasRenderingContext2D, x: number, y: number, width: number, height: number, radius: number) {
  ctx.beginPath()
  ctx.roundRect(x, y, width, height, Math.min(radius, height / 2))
}

function glow(ctx: CanvasRenderingContext2D, x: number, y: number, width: number, height: number, ink: string) {
  ctx.save()
  ctx.translate(x, y)
  ctx.scale(width, height)
  const gradient = ctx.createRadialGradient(0, 0, 0, 0, 0, 1)
  gradient.addColorStop(0, ink)
  gradient.addColorStop(1, "transparent")
  ctx.fillStyle = gradient
  ctx.fillRect(-1, -1, 2, 2)
  ctx.restore()
}

function paintGlass(ctx: CanvasRenderingContext2D, geometry: CasingGeometry, signal: RGB, { gaze, tilt, lid, tension }: Pose, detail: boolean) {
  const [x, y, width, height, radius] = geometry.visor
  const { eyes } = geometry
  rounded(ctx, x - 4, y - 4, width + 8, height + 8, radius + 4)
  const seal = ctx.createLinearGradient(x, y - 6, x + width, y + height)
  seal.addColorStop(0, "#141519")
  seal.addColorStop(.53, "#393838")
  seal.addColorStop(1, "#0a0d10")
  ctx.fillStyle = seal
  ctx.fill()
  ctx.strokeStyle = 'rgb(255 255 255 / .22)'
  ctx.lineWidth = 1.2
  ctx.stroke()

  const glass = ctx.createLinearGradient(x, y, x, y + height)
  glass.addColorStop(0, tone(signal, -.75))
  glass.addColorStop(.21, '#090e14')
  glass.addColorStop(.64, '#030508')
  glass.addColorStop(1, tone(signal, -.77))
  rounded(ctx, x, y, width, height, radius)
  ctx.fillStyle = glass
  ctx.fill()
  ctx.save()
  ctx.clip()
  if (detail) glow(ctx, x + width * (.48 + gaze.x * .075), y + height * .72, width * .50, height * .54, tone(signal, -.15, .18))

  const eyeWidth = eyes.width - Math.abs(gaze.x) * 2
  const eyeLeft = x + width / 2 - eyeWidth / 2 + gaze.x * 15
  for (const side of eyes.spacing ? [-eyes.spacing / 2, eyes.spacing / 2] : [0]) {
    const eyeHeight = Math.max(3, eyes.height * lid * (1 - tension * .13 + side * tilt.x * .002))
    const eyeTop = y + height / 2 - eyeHeight / 2 + gaze.y * 9
    rounded(ctx, eyeLeft + side, eyeTop, eyeWidth, eyeHeight, eyes.radius)
    ctx.save()
    ctx.shadowColor = tone(signal, 0, .67 + .23 * tension)
    ctx.shadowBlur = 2 + tension * 3
    const emitter = ctx.createLinearGradient(0, eyeTop, 0, eyeTop + eyeHeight)
    emitter.addColorStop(0, tone(signal, .29))
    emitter.addColorStop(.41, tone(signal, .94))
    emitter.addColorStop(.77, tone(signal, .64))
    emitter.addColorStop(1, tone(signal, .21))
    ctx.fillStyle = emitter
    ctx.fill()
    ctx.restore()
    if (detail) {
      if (!lensDots) {
        lensDots = new Path2D()
        for (let row = 1; row < 49; row += 2.9) {
          for (let col = 1; col < 51; col += 2.9) lensDots.rect(col, row, .73, .73)
        }
      }
      ctx.save()
      ctx.clip()
      ctx.translate(eyeLeft + side, eyeTop)
      ctx.fillStyle = tone(signal, -.53, .34)
      ctx.fill(lensDots)
      ctx.restore()
    }
  }

  const shine = ctx.createLinearGradient(x + tilt.x * 24, y, x + width * .72, y + height * .76)
  shine.addColorStop(0, tone(signal, .85, .34))
  shine.addColorStop(.8, tone(signal, .7, .018))
  ctx.beginPath()
  ctx.moveTo(x, y)
  ctx.lineTo(x + width * (.94 - tilt.x * .07), y)
  ctx.quadraticCurveTo(x + width * .66, y + height * (.11 + tilt.y * .15), x, y + height * .7)
  ctx.closePath()
  ctx.fillStyle = shine
  ctx.fill()
  if (detail) {
    const sweep = ctx.createLinearGradient(x, y, x + width, y + height)
    sweep.addColorStop(0, tone(signal, .95, .24))
    sweep.addColorStop(.7, tone(signal, .95, 0))
    ctx.beginPath()
    ctx.moveTo(x + 13, y + 7)
    ctx.quadraticCurveTo(x + width * .54, y + 1 + tilt.y * 5, x + width - 15, y + 9)
    ctx.strokeStyle = sweep
    ctx.lineWidth = 1.8
    ctx.stroke()
  }
  ctx.restore()

  ctx.strokeStyle = tone(signal, .67, .27)
  ctx.lineWidth = .8
  rounded(ctx, x + 2, y + 2, width - 4, height - 4, radius - 2)
  ctx.stroke()
}

export function paintBot(
  ctx: CanvasRenderingContext2D, width: number, height: number,
  casing: BotCasing, enamelColor: RGB, signal: RGB, pose: Pose,
) {
  ctx.clearRect(0, 0, width, height)
  if (!width || !height) return
  const geometry = casings[casing]
  const { tilt, drag, tension, turn, stage } = pose
  const scale = Math.min(width / (stage ? 284 : 254), height / (stage ? 220 : 196))
  const { depth, edge, sheen } = geometry.material
  let shell = shells.get(casing)
  if (!shell) {
    shell = new Path2D(geometry.silhouette)
    shells.set(casing, shell)
  }
  ctx.save()
  ctx.translate(width / 2, height / 2 - (stage ? 4 : 0))
  ctx.scale(scale, scale)
  glow(ctx, drag.x * .53 + 6, 78 + drag.y * .3, 103 - tension * 12, 14, "rgb(0 0 0 / .77)")

  ctx.translate(drag.x, drag.y - tension * 3)
  ctx.rotate(tilt.x * .105 + drag.x * .0034)
  ctx.transform(1 - turn * .42 - Math.abs(tilt.x) * .09, tilt.y * .073, -tilt.x * .19, 1 - tension * .065, tilt.x * 11, tilt.y * 6)
  ctx.translate(-110, -91)

  const sideX = depth * (.38 - tilt.x * .64) + turn * depth
  const sideY = depth * (.55 - tilt.y * .39)
  for (const [offset, light] of [[1, -.77], [.80, -.60], [.58, -.45], [.28, -.29]]) {
    ctx.save()
    ctx.translate(sideX * offset, sideY * offset)
    ctx.fillStyle = tone(enamelColor, light)
    ctx.fill(shell)
    if (offset === .8) {
      ctx.strokeStyle = tone(enamelColor, edge, .42)
      ctx.lineWidth = 1.35
      ctx.stroke(shell)
    }
    ctx.restore()
  }

  const enamel = ctx.createLinearGradient(32 + tilt.x * 37, 9 - tilt.y * 29, 157, 171)
  enamel.addColorStop(0, tone(enamelColor, sheen * .56))
  enamel.addColorStop(.32, tone(enamelColor, sheen * .19))
  enamel.addColorStop(.64, tone(enamelColor, -.05))
  enamel.addColorStop(1, tone(enamelColor, -.52))
  ctx.fillStyle = enamel
  ctx.fill(shell)
  ctx.save()
  ctx.clip(shell)
  const lightX = 65 + tilt.x * 65 - drag.x * .3
  const lightY = 6 + tilt.y * 36
  const light = ctx.createRadialGradient(lightX, lightY, 3, lightX, lightY, 136)
  light.addColorStop(0, tone(enamelColor, .93, sheen * .42))
  light.addColorStop(1, tone(enamelColor, .89, 0))
  ctx.fillStyle = light
  ctx.fillRect(0, 0, 220, 180)
  if (scale > .25) {
    if (!grain) {
      grain = new Path2D()
      for (let i = 0; i < 220; i++) grain.rect((i * 211) % 221, (i * 113) % 181, .8, .8)
    }
    ctx.fillStyle = "rgb(255 255 255 / .14)"
    ctx.fill(grain)
    let engraving = engravings.get(casing)
    if (!engraving) {
      engraving = new Path2D(geometry.engraving)
      engravings.set(casing, engraving)
    }
    ctx.lineWidth = 1.2
    ctx.strokeStyle = tone(enamelColor, -.7, .27)
    ctx.stroke(engraving)
    ctx.save()
    ctx.translate(0, .95)
    ctx.strokeStyle = tone(enamelColor, .74, .33)
    ctx.stroke(engraving)
    ctx.restore()
  }
  const rim = ctx.createLinearGradient(20 + tilt.x * 24, 8, 196, 165)
  rim.addColorStop(0, tone(enamelColor, .95, .92))
  rim.addColorStop(.34, tone(enamelColor, .6, .56))
  rim.addColorStop(.67, tone(enamelColor, -.71, .44))
  rim.addColorStop(1, tone(enamelColor, .78, edge))
  ctx.strokeStyle = rim
  ctx.lineWidth = 3.3
  ctx.stroke(shell)
  ctx.restore()

  for (const [x, y] of geometry.bolts) {
    ctx.beginPath()
    ctx.arc(x, y, 4, 0, Math.PI * 2)
    ctx.fillStyle = tone(enamelColor, -.67)
    ctx.fill()
    ctx.strokeStyle = tone(enamelColor, .37)
    ctx.lineWidth = .85
    ctx.stroke()
    ctx.beginPath()
    ctx.moveTo(x - 1.7, y - 1)
    ctx.lineTo(x + 1.7, y + 1)
    ctx.strokeStyle = 'rgb(0 0 0 / .58)'
    ctx.stroke()
  }

  paintGlass(ctx, geometry, signal, pose, scale > .25)
  const [x, y, visorWidth] = geometry.visor
  const barX = x + visorWidth / 2 - 13
  rounded(ctx, barX - 2, y - 14, 30, 7, 3)
  ctx.fillStyle = tone(enamelColor, -.41)
  ctx.fill()
  rounded(ctx, barX, y - 12, 26, 2.8, 1.4)
  ctx.shadowColor = tone(signal, .41)
  ctx.shadowBlur = 2 + 2 * tension
  ctx.fillStyle = tone(signal, .79)
  ctx.fill()
  ctx.restore()
}

import { botFinishes, type BotAppearance, type BotCasing, type BotProfile } from "./bot-profiles"
import { paintBot, type RGB } from "./paint-bot"

export type PortraitMode = "icon" | "tile" | "stage"

type Axis = { value: number; goal: number; speed: number }
type Outfit = { casing: BotCasing; enamel: RGB; signal: RGB }
type Gesture = { id: number; x: number; y: number; dragged: boolean }

const axis = (): Axis => ({ value: 0, goal: 0, speed: 0 })
const clamp = (value: number, limit = 1) => Math.max(-limit, Math.min(limit, value))
const mix = (a: number, b: number, t: number) => a + (b - a) * t
const color = (hex: string): RGB => [Number.parseInt(hex.slice(1, 3), 16), Number.parseInt(hex.slice(3, 5), 16), Number.parseInt(hex.slice(5, 7), 16)]
const mixColor = (a: RGB, b: RGB, t: number): RGB => [mix(a[0], b[0], t), mix(a[1], b[1], t), mix(a[2], b[2], t)]
const response: Record<BotCasing, { body: number; eye: number; pull: number }> = {
  orbit: { body: 15, eye: 29, pull: 24 },
  relay: { body: 17, eye: 30, pull: 19 },
  keel: { body: 16, eye: 34, pull: 30 },
  dial: { body: 21, eye: 38, pull: 23 },
  sill: { body: 14, eye: 28, pull: 27 },
  crown: { body: 18, eye: 31, pull: 33 },
}
const arrows: Partial<Record<string, readonly [number, number]>> = {
  ArrowLeft: [-.46, 0], ArrowRight: [.46, 0], ArrowUp: [0, -.46], ArrowDown: [0, .46],
}

function spring(axis: Axis, frequency: number, damping: number, dt: number) {
  const displacement = axis.value - axis.goal
  const decay = frequency * damping
  const oscillation = frequency * Math.sqrt(1 - damping * damping)
  const falloff = Math.exp(-decay * dt)
  const phase = oscillation * dt
  const cos = Math.cos(phase)
  const sin = Math.sin(phase)
  const slope = (axis.speed + decay * displacement) / oscillation
  const offset = displacement * cos + slope * sin
  axis.value = axis.goal + falloff * offset
  axis.speed = falloff * (oscillation * (slope * cos - displacement * sin) - decay * offset)
  if (Math.abs(axis.value - axis.goal) + Math.abs(axis.speed) < .002) {
    axis.value = axis.goal
    axis.speed = 0
  }
}

export function mountBotPortrait(element: HTMLCanvasElement, mode: PortraitMode) {
  const surface = element.parentElement
  const ctx = element.getContext("2d")
  if (!surface || !ctx || typeof Path2D === "undefined" || typeof ctx.roundRect !== "function") return
  const target = mode === "tile" ? surface.parentElement ?? surface : surface
  const media = window.matchMedia("(prefers-reduced-motion: reduce)")
  const events = new AbortController()
  const listener = { signal: events.signal }
  const [eyeX, eyeY, turnX, turnY, pullX, pullY, press] = Array.from({ length: 7 }, axis)
  const axes = [eyeX, eyeY, turnX, turnY, pullX, pullY, press]
  let width = 0
  let height = 0
  let visible = true
  let paused = false
  let engaged = false
  let frame = 0
  let idleTimer = 0
  let beat = 0
  let lastFrame = 0
  let blinkAt = -Infinity
  let idleGlanceAt = -Infinity
  let gesture: Gesture | null = null
  let suppressClickUntil = 0
  let outfit: Outfit | null = null
  let change: { from: Outfit; to: Outfit; at: number } | null = null
  let lastAppearance: BotAppearance | null = null
  let identity: BotProfile | null = null

  const canMove = () => mode !== "icon" && !media.matches && !paused && visible && !document.hidden
  const wake = () => { if (canMove() && !frame) frame = requestAnimationFrame(tick) }

  function draw(now = performance.now()) {
    if (!outfit || !width || !height || !ctx || !surface) return
    let turn = 0
    if (change) {
      const progress = Math.max(0, Math.min(1, (now - change.at) / 300))
      const t = 1 - (1 - progress) ** 3
      outfit = {
        casing: progress < .44 ? change.from.casing : change.to.casing,
        enamel: mixColor(change.from.enamel, change.to.enamel, t),
        signal: mixColor(change.from.signal, change.to.signal, t),
      }
      if (change.from.casing !== change.to.casing) turn = Math.sin(progress * Math.PI)
      if (progress === 1) change = null
    }
    const blinkPhase = Math.min(1, (now - blinkAt) / 220)
    const closing = Math.min(1, blinkPhase * 3.1)
    const reopening = Math.max(0, (blinkPhase - .32) / .68)
    const lid = 1 - .94 * (closing * (1 - reopening) ** 2)
    const idlePhase = Math.min(1, (now - idleGlanceAt) / 800)
    const glance = Math.sin(idlePhase * Math.PI) * (engaged ? 0 : (beat % 2 ? -.21 : .26))
    paintBot(ctx, width, height, outfit.casing, outfit.enamel, outfit.signal, {
      gaze: { x: eyeX.value + glance, y: eyeY.value - Math.abs(glance) * .37 },
      tilt: { x: turnX.value + glance * .44, y: turnY.value },
      drag: { x: pullX.value, y: pullY.value },
      lid: lid * (1 - turn * .68),
      tension: Math.max(0, press.value),
      turn,
      stage: mode === "stage",
    })
    surface.dataset.ready = "true"
  }

  function tick(now: number) {
    frame = 0
    if (!canMove() || !outfit) return
    const dt = lastFrame ? Math.min(.032, (now - lastFrame) / 1000) : 1 / 60
    lastFrame = now
    const weight = response[outfit.casing]
    spring(eyeX, weight.eye, .88, dt)
    spring(eyeY, weight.eye, .88, dt)
    spring(turnX, weight.body, .78, dt)
    spring(turnY, weight.body, .82, dt)
    spring(pullX, gesture ? 34 : weight.body, gesture ? .92 : .73, dt)
    spring(pullY, gesture ? 34 : weight.body, gesture ? .92 : .78, dt)
    spring(press, 29, .72, dt)
    draw(now)
    if (change || now - blinkAt < 220 || now - idleGlanceAt < 800 || axes.some(axis => axis.value !== axis.goal || axis.speed)) wake()
    else lastFrame = 0
  }

  function scheduleBlink(first = false) {
    window.clearTimeout(idleTimer)
    if (!canMove() || !identity || mode === "tile") return
    idleTimer = window.setTimeout(() => {
      beat += 1
      blinkAt = performance.now()
      if (!engaged && beat % 3 === 0) idleGlanceAt = blinkAt
      wake()
      scheduleBlink()
    }, first ? identity.blinkEvery * .67 : identity.blinkEvery + ((beat * 317) % 910) - 360)
  }

  function resize() {
    if (!ctx) return
    const dpr = Math.min(window.devicePixelRatio || 1, 2)
    width = element.clientWidth
    height = element.clientHeight
    element.width = Math.round(width * dpr)
    element.height = Math.round(height * dpr)
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0)
    draw()
  }

  function look(x: number, y: number) {
    eyeX.goal = x
    eyeY.goal = y
    turnX.goal = x * .74
    turnY.goal = y * .68
    wake()
  }

  function rest() {
    engaged = false
    look(0, 0)
  }

  function move(event: PointerEvent) {
    if (!surface || (gesture && gesture.id !== event.pointerId)) return
    if (gesture) {
      const dx = event.clientX - gesture.x
      const dy = event.clientY - gesture.y
      gesture.dragged ||= Math.hypot(dx, dy) > (event.pointerType === "touch" ? 9 : 6)
      if (gesture.dragged && canMove()) {
        surface.dataset.grabbed = "true"
        const travel = mode === "stage" && outfit ? response[outfit.casing].pull : 10
        pullX.goal = travel * Math.tanh(dx / 85)
        pullY.goal = travel * .7 * Math.tanh(dy / 70)
        if (mode === "stage" && event.pointerType === "pen") press.goal = .37 + event.pressure * .72
      }
    }
    if (!canMove()) return
    const rect = surface.getBoundingClientRect()
    if (!rect.width || !rect.height) return
    engaged = true
    look(clamp((event.clientX - rect.left) / rect.width * 2 - 1), clamp((event.clientY - rect.top) / rect.height * 2 - 1))
  }

  function down(event: PointerEvent) {
    if (gesture || event.button !== 0 || !event.isPrimary || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return
    suppressClickUntil = 0
    gesture = { id: event.pointerId, x: event.clientX, y: event.clientY, dragged: false }
    target.setPointerCapture(event.pointerId)
    if (canMove()) {
      press.value = Math.max(.17, press.value)
      press.goal = 1
    }
    move(event)
  }

  function release(event: PointerEvent) {
    if (!gesture || gesture.id !== event.pointerId) return
    if (gesture.dragged) suppressClickUntil = performance.now() + 500
    gesture = null
    if (surface) delete surface.dataset.grabbed
    if (target.hasPointerCapture(event.pointerId)) target.releasePointerCapture(event.pointerId)
    pullX.goal = pullY.goal = press.goal = 0
    pullX.speed = clamp(pullX.speed, 95)
    pullY.speed = clamp(pullY.speed, 70)
    // Outside releases and native scroll cancellation return the portrait to its rest pose.
    const targetBounds = target.getBoundingClientRect()
    if (event.type === "pointerup" && event.pointerType === "mouse" && event.clientX >= targetBounds.left
      && event.clientX <= targetBounds.right && event.clientY >= targetBounds.top && event.clientY <= targetBounds.bottom) move(event)
    else rest()
    wake()
  }

  function click(event: MouseEvent) {
    if (event.detail && performance.now() < suppressClickUntil) {
      suppressClickUntil = 0
      event.preventDefault()
      event.stopPropagation()
      return
    }
    if (mode === "stage" && canMove()) {
      blinkAt = performance.now()
      wake()
    }
  }

  function keyboard(event: KeyboardEvent) {
    const edit = arrows[event.key]
    if (!edit || mode !== "stage" || !canMove()) return
    event.preventDefault()
    engaged = true
    look(clamp(eyeX.goal + edit[0]), clamp(eyeY.goal + edit[1]))
  }

  function syncMotion() {
    if (!canMove()) {
      window.clearTimeout(idleTimer)
      cancelAnimationFrame(frame)
      frame = lastFrame = 0
      blinkAt = idleGlanceAt = -Infinity
      for (const axis of axes) axis.value = axis.goal = axis.speed = 0
      if (change) outfit = change.to
      change = null
      draw()
      return
    }
    scheduleBlink(true)
    wake()
  }

  const size = new ResizeObserver(resize)
  size.observe(element)
  resize()
  const intersection = mode === "icon" ? null : new IntersectionObserver(([entry]) => {
    visible = entry.isIntersecting
    syncMotion()
  })
  intersection?.observe(surface)
  if (mode !== "icon") {
    media.addEventListener("change", syncMotion, listener)
    document.addEventListener("visibilitychange", syncMotion, listener)
    target.addEventListener("pointermove", move, listener)
    target.addEventListener("pointerdown", down, listener)
    target.addEventListener("pointerleave", () => { if (!gesture) rest() }, listener)
    target.addEventListener("pointerup", release, listener)
    target.addEventListener("pointercancel", release, listener)
    target.addEventListener("lostpointercapture", release, listener)
    target.addEventListener("click", click, { ...listener, capture: true })
    target.addEventListener("dragstart", event => { if (gesture) event.preventDefault() }, listener)
    target.addEventListener("keydown", keyboard, listener)
    target.addEventListener("blur", rest, listener)
  }

  return {
    update(profile: BotProfile, appearance: BotAppearance, freeze: boolean) {
      const subjectChanged = identity?.slug !== profile.slug
      const changed = subjectChanged || lastAppearance?.casing !== appearance.casing || lastAppearance?.finish !== appearance.finish
      const pauseChanged = paused !== freeze
      identity = profile
      paused = freeze
      if (subjectChanged) {
        const pointer = gesture
        gesture = null
        if (pointer && target.hasPointerCapture(pointer.id)) target.releasePointerCapture(pointer.id)
        delete surface.dataset.grabbed
        pullX.goal = pullY.goal = press.goal = 0
        rest()
      }
      if (changed) {
        const next = { casing: appearance.casing, enamel: color(botFinishes[appearance.finish]), signal: color(botFinishes[profile.appearance.finish]) }
        if (outfit && canMove()) change = { from: outfit, to: next, at: performance.now() }
        else { outfit = next; change = null }
        lastAppearance = appearance
      }
      if (pauseChanged || subjectChanged) syncMotion()
      else if (changed && canMove()) wake()
      else if (changed) draw()
    },
    dispose() {
      events.abort()
      if (gesture && target.hasPointerCapture(gesture.id)) target.releasePointerCapture(gesture.id)
      delete surface.dataset.grabbed
      size.disconnect()
      intersection?.disconnect()
      cancelAnimationFrame(frame)
      window.clearTimeout(idleTimer)
    },
  }
}

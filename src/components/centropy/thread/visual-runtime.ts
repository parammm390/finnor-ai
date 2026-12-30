import type { VisualFrame, WorkerResult } from "./visual.worker"

export type VisualInput =
  | { type: "key"; key: string }
  | { type: "down" | "move" | "up" | "leave"; x: number; y: number; down: boolean }
  | { type: "button"; id: string }
  | { type: "slider" | "select"; id: string; value: number }
  | { type: "start" | "resize" | "tick" }

export type VisualPanel = Pick<VisualFrame, "controls" | "caption" | "metrics" | "explanation"> & { hasArt: boolean }

function draw(canvas: HTMLCanvasElement, frame: VisualFrame, w: number, h: number) {
  const scale = Math.min(window.devicePixelRatio || 1, 2)
  if (canvas.width !== Math.round(w * scale)) canvas.width = Math.round(w * scale)
  if (canvas.height !== Math.round(h * scale)) canvas.height = Math.round(h * scale)
  const pen = canvas.getContext("2d")
  if (!pen) throw new Error("canvas")
  pen.setTransform(scale, 0, 0, scale, 0, 0)
  pen.clearRect(0, 0, w, h)
  for (const mark of frame.draw) {
    pen.beginPath()
    if (mark.op === "text") {
      pen.font = mark.weight + " " + mark.size + "px system-ui, sans-serif"
      pen.fillStyle = mark.color
      pen.textAlign = mark.align
      pen.textBaseline = "middle"
      pen.fillText(mark.value, mark.x, mark.y, w)
    } else if (mark.op === "line" || mark.op === "arc") {
      pen.lineWidth = mark.width
      pen.strokeStyle = mark.color
      pen.lineCap = "round"
      if (mark.op === "arc") pen.arc(mark.x, mark.y, mark.r, mark.start, mark.end)
      else {
        pen.moveTo(mark.x, mark.y)
        pen.lineTo(mark.x2, mark.y2)
      }
      pen.stroke()
    } else {
      pen.fillStyle = mark.color
      if (mark.op === "rect") pen.roundRect(mark.x, mark.y, mark.w, mark.h, mark.r)
      else if (mark.op === "polygon") {
        for (const [x, y] of mark.points) pen.lineTo(x, y)
        pen.closePath()
      } else pen.arc(mark.x, mark.y, mark.r, 0, Math.PI * 2)
      pen.fill()
    }
  }
}

export function mountVisual(canvas: HTMLCanvasElement, serialized: string,
  display: (panel: VisualPanel | "failed") => void) {
  const reduce = window.matchMedia("(prefers-reduced-motion: reduce)")
  const queue: VisualInput[] = []
  let pointer = { x: 0, y: 0, down: false }
  let worker: Worker | undefined
  let visible = false, busy = false, closed = false, animating = false
  let w = 0, h = 0, last = 0, time = 0, timer = 0, raf = 0
  let previousPanel = ""

  function stop() {
    closed = true
    window.clearTimeout(timer)
    cancelAnimationFrame(raf)
    worker?.terminate()
    resize.disconnect()
    intersection.disconnect()
    reduce.removeEventListener("change", refresh)
    document.removeEventListener("visibilitychange", refresh)
  }
  function fail() {
    if (closed) return
    stop()
    display("failed")
  }

  function receive({ data }: MessageEvent<WorkerResult>) {
    window.clearTimeout(timer)
    if (closed) return
    if ("failed" in data) return fail()
    try {
      draw(canvas, data.frame, w, h)
      const { controls, caption, metrics, explanation, animate } = data.frame
      const panel = { controls, caption, metrics, explanation, hasArt: data.frame.draw.length > 0 }
      const encoded = JSON.stringify(panel)
      if (previousPanel !== encoded) display(panel)
      previousPanel = encoded
      busy = false
      animating = animate
      pump()
    } catch {
      fail()
    }
  }

  // Limit the worker to one outstanding call. Coalesce continuous gestures
  // while preserving discrete input and the order of pointer transitions.
  function send(input: VisualInput) {
    if (closed) return
    const tail = queue.at(-1)
    if (input.type === tail?.type && (input.type === "move" || input.type === "resize" ||
      (input.type === "slider" && tail.type === "slider" && input.id === tail.id))) queue.pop()
    if (queue.length >= 64) return fail()
    queue.push(input)
    pump()
  }

  function pump() {
    if (closed || busy || !visible || document.hidden || !canvas.clientWidth) return
    cancelAnimationFrame(raf)
    if (worker && !queue.length) {
      if (animating && !reduce.matches) raf = requestAnimationFrame(() => send({ type: "tick" }))
      return
    }
    const first = !worker
    try {
      if (!worker) {
        worker = new Worker(new URL("./visual.worker.ts", import.meta.url), { type: "module" })
        worker.onmessage = receive
        worker.onerror = fail
        worker.onmessageerror = fail
      }
      const input = first ? { type: "start" } : queue.shift()!
      if ("x" in input) pointer = { x: input.x, y: input.y, down: input.down }
      const now = performance.now()
      const dt = last ? Math.min((now - last) / 1000, .1) : 0
      time += dt
      last = now
      w = canvas.clientWidth
      h = canvas.clientHeight
      const event = { ...pointer, ...input, w, h, time, dt, motion: !reduce.matches }
      busy = true
      timer = window.setTimeout(fail, first ? 15000 : 3000)
      worker.postMessage(first ? { doc: JSON.parse(serialized), event } : { event })
    } catch {
      fail()
    }
  }

  function refresh() {
    last = 0
    if (worker) send({ type: "resize" })
    else pump()
  }
  const intersection = new IntersectionObserver(entries => {
    visible = entries[entries.length - 1].isIntersecting
    if (visible) refresh()
    else cancelAnimationFrame(raf)
  })
  const resize = new ResizeObserver(() => {
    if (canvas.clientWidth !== w || canvas.clientHeight !== h) refresh()
  })
  // Control-only frames collapse the drawing surface. Their buttons must
  // still be able to trigger the first frame with artwork.
  intersection.observe(canvas.closest(".ct-visual__body") ?? canvas)
  resize.observe(canvas)
  reduce.addEventListener("change", refresh)
  document.addEventListener("visibilitychange", refresh)
  return { send, stop }
}

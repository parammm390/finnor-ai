"use client"

import { ArrowLeft, ArrowRight, Check, Dices, Maximize2, Minimize2, Pause, Play, RotateCcw, ArrowDownWideNarrow } from "lucide-react"
import { useEffect, useLayoutEffect, useRef, useState, type CSSProperties, type PointerEvent } from "react"
import type { PageSpec, VisualReplyData } from "../../../../finnor-os/packages/shared-types/src/interactive-visual"
import { printRelief } from "../bots/relief"
import { ProgramReply } from "./ProgramReply"
import "./visual-reply.css"

type Document = Exclude<VisualReplyData, { source: "swarm" }>["document"]
type Props = { document: Document; source: "library" | "generated" | "supplied" | "python" }
type SceneProps = { page: PageSpec; index: number; pick: (index: number) => void }
const sourceText = { library: "Centropy", generated: "AI illustration", supplied: "Your input", python: "Python output" }
const number = (n: number) => n.toLocaleString(undefined, { maximumSignificantDigits: 8 })

export default function VisualReply({ document, source }: Props) {
  if (document.version === 2) return source === "generated" ? <ProgramReply scene={document}>
    {document.items.length > 1 && <details className="ct-program__reader">
      <summary>Browse {document.items.length} generated items</summary>
      <Scene page={{ title: document.title, mode: "deck", tone: "apricot", items: document.items }} />
    </details>}
  </ProgramReply> : null
  return <PagedReply document={document} source={source} />
}

function PagedReply({ document, source }: { document: Extract<Document, { version: 1 }>; source: Props["source"] }) {
  const [at, setAt] = useState(0)
  const [wide, setWide] = useState(false)
  const root = useRef<HTMLDivElement>(null)
  const page = document.pages[at] ?? document.pages[0]
  return <div className="ct-visual" ref={root} data-tone={page.tone} data-wide={wide || undefined}
    role="region" aria-label={page.title} onKeyDown={e => { if (e.key === "Escape") setWide(false) }}>
    <div className="ct-visual__body">
      <header>
        <span>{sourceText[source]}</span>
        <b>{page.title}</b>
        <button type="button" aria-label={wide ? "Shrink visual" : "Expand visual"} onClick={() => setWide(!wide)}>
          {wide ? <Minimize2 size={16}/> : <Maximize2 size={16}/>}
        </button>
      </header>
      {document.pages.length > 1 && <nav aria-label="Visual chapters">{document.pages.map((p, i) =>
        <button type="button" key={i} aria-pressed={i === at} onClick={() => setAt(i)}>{p.title}</button>)}</nav>}
      <Scene page={page} key={at + page.title + page.items.length} />
    </div>
  </div>
}

function Scene({ page }: { page: PageSpec }) {
  const { items, mode, unit } = page
  const [index, setIndex] = useState(0)
  const [playing, play] = useState(false)
  const [answers, answer] = useState<Record<number, number>>({})
  const [seen, visit] = useState(() => new Set([0]))
  const n = items.length
  const card = items[index]
  const quiz = mode === "quiz"
  const chosen = answers[index]
  const next = (direction: number) => (index + direction + n) % n
  function pick(i: number) {
    play(false)
    setIndex(i)
    visit(ids => new Set(ids).add(i))
  }
  function surprise() {
    let pool = items.map((_, i) => i).filter(i => !seen.has(i))
    if (!pool.length) pool = items.map((_, i) => i).filter(i => i !== index)
    const [draw] = crypto.getRandomValues(new Uint32Array(1))
    pick(pool[draw % pool.length])
  }
  useEffect(() => {
    if (!playing) return
    const timer = setTimeout(() => {
      if (index + 1 === n) play(false)
      else { setIndex(index + 1); visit(ids => new Set(ids).add(index + 1)) }
    }, mode === "sequence" ? 1750 : 3200)
    return () => clearTimeout(timer)
  }, [index, playing, n, mode])
  const start = useRef<number | null>(null)
  const part = { page, index, pick }
  const letters = mode === "deck" && items.every(item => /^[a-z0-9]$/i.test(item.label))
  const ink = letters ? colors[index % colors.length] : tones[page.tone]
  const preview = (node: HTMLElement, x: number, y: number) => {
    node.style.setProperty("--pointer-x", String(x))
    node.style.setProperty("--pointer-y", String(y))
  }
  const playLabel = playing ? "Pause" : "Play"
  return <div className="ct-scene" data-mode={mode}
    style={{ "--tone": ink } as CSSProperties} tabIndex={0} onKeyDown={e => {
    if ((e.target as HTMLElement).tagName === "INPUT" || e.ctrlKey || e.metaKey || e.altKey) return
    if (letters && e.key.length === 1) {
      const i = items.findIndex(item => item.label.toUpperCase() === e.key.toUpperCase())
      if (i !== -1) { e.preventDefault(); e.stopPropagation(); pick(i) }
    }
    if (["ArrowLeft", "ArrowRight", "Home", "End"].includes(e.key)) {
      e.preventDefault()
      e.stopPropagation()
      pick(e.key === "Home" ? 0 : e.key === "End" ? n - 1 : next(e.key === "ArrowLeft" ? -1 : 1))
    }
  }}>
    <div className="ct-scene__hero" data-mode={mode}
      onPointerMove={e => {
        const box = e.currentTarget.getBoundingClientRect()
        preview(e.currentTarget, (e.clientX - box.left) / box.width - .5, (e.clientY - box.top) / box.height - .5)
      }}
      onPointerLeave={e => preview(e.currentTarget, 0, 0)}
      onPointerDown={e => { start.current = e.clientX; e.currentTarget.setPointerCapture(e.pointerId) }}
      onPointerCancel={() => { start.current = null }}
      onPointerUp={e => {
        if (start.current !== null && Math.abs(e.clientX - start.current) > 45) pick(next(e.clientX > start.current ? -1 : 1))
        start.current = null
      }}>
      <Illustration page={page} index={index} chosen={chosen} ink={ink}/>
    </div>
    {mode === "deck" && <Deck {...part} seen={seen}/>}
    {mode === "sequence" && <Sequence {...part}/>}
    {mode === "constellation" && <Constellation {...part}/>}
    {mode === "compare" && <Compare {...part}/>}
    {quiz && <div className="ct-scene__quiz">
      {card.choices!.map((choice, i) => <button key={i} type="button" disabled={chosen !== undefined}
        data-result={chosen === undefined ? undefined : i === card.correct ? "right" : i === chosen ? "wrong" : ""}
        onClick={() => answer({ ...answers, [index]: i })}>
        <span>{String.fromCharCode(65 + i)}</span>{choice}{chosen !== undefined && i === card.correct && <Check aria-label="Correct" size={14}/>}
      </button>)}
      <output>{Object.keys(answers).length} of {n} answered · {items.filter((c, i) => c.correct === answers[i]).length} correct</output>
    </div>}
    <footer>
      <button type="button" aria-label="Previous" title="Previous" onClick={() => pick(next(-1))}><ArrowLeft size={17}/></button>
      <span aria-label="Position">{index + 1} / {n}</span>
      <button type="button" aria-label="Next" title="Next" onClick={() => pick(next(1))}><ArrowRight size={17}/></button>
      <div className="ct-scene__meter" aria-hidden>{items.map((_,i) =>
        <i key={i} data-on={quiz ? answers[i] !== undefined : seen.has(i)} data-now={i === index}/>)}</div>
      {quiz ? <button type="button" onClick={() => { answer({}); pick(0) }}><RotateCcw size={15}/>Restart</button> : <>
        <button type="button" onClick={surprise}><Dices size={16}/>Random</button>
        <button type="button" title={playLabel} aria-label={playLabel} onClick={() => {
          if (!playing && index === n - 1) pick(0)
          play(!playing)
        }}>{playing ? <Pause size={15}/> : <Play size={15}/>}</button>
      </>}
    </footer>
  </div>
}

const colors = ["#f2af6b", "#a4a0fe", "#73cbb0", "#df88bb", "#74baf2", "#ddc353"]
const tones = { apricot: "#f2af6b", sky: "#74baf2", lime: "#a9d87f", iris: "#aba1fa", rose: "#ed92a5" }

function Letter({ text, ink }: { text: string; ink: string }) {
  const canvas = useRef<HTMLCanvasElement>(null)
  useLayoutEffect(() => {
    printRelief(canvas.current!, { text }, ink, 304)
  }, [text, ink])
  return <canvas ref={canvas}>{text}</canvas>
}

type Item = PageSpec["items"][number]
function Illustration({ page, index, chosen, ink }: { page: PageSpec; index: number; chosen?: number; ink: string }) {
  const { mode, items, unit } = page
  const card = items[index]
  const quiz = mode === "quiz"
  const key = mode === "deck" && /^[a-z0-9]$/i.test(card.label)
  const stamp = key ? card.label : quiz ? chosen === undefined ? "?" : chosen === card.correct ? "✓" : "×" : String(index + 1).padStart(2, "0")
  const word = key && card.detail.indexOf(" — ") > 0 ? card.detail.split(" — ", 1)[0] : ""
  const compare = mode === "compare"
  const headline = compare ? number(card.value!) + (unit ? " " + unit : "") : quiz || mode === "sequence" ? card.label : word || card.detail
  const caption = quiz ? (chosen === undefined ? "" : card.detail) : compare && card.detail === card.label + " · " + card.value ? "" :
    mode === "sequence" || compare ? card.detail : word ? card.detail.slice(word.length + 3) : ""
  return <>
    <div className="ct-scene__glyph" aria-hidden>
      <div className="ct-scene__stamp" key={index + stamp}>
        {compare ? <MiniChart items={items} index={index}/> : !key && card.glyph && !quiz ?
          <span data-long={card.glyph.length > 5 || undefined}>{card.glyph}</span> : <Letter text={stamp} ink={ink}/>}
        {key && card.glyph && <i data-long={card.glyph.length > 5 || undefined}>{card.glyph}</i>}
      </div>
    </div>
    <div className="ct-scene__copy" aria-live="polite" aria-atomic="true">
      <div key={index}>
        {(!word || card.lane) && <small>{quiz ? "Question " + (index + 1) : mode === "sequence" ? card.lane : card.label}</small>}
        <strong>{headline}</strong>
        {caption && <p>{caption}</p>}
      </div>
    </div>
  </>
}

function MiniChart({ items, index }: { items: Item[]; index: number }) {
  const values = items.map(item => item.value!)
  const min = Math.min(0, ...values), span = Math.max(0, ...values) - min || 1
  return <div className="ct-scene__mini">
    {values.map((value, i) => <i key={i} data-selected={i === index} style={{
      bottom: ((Math.min(value, 0) - min) / span * 100) + "%",
      height: "max(2px, " + (Math.abs(value) / span * 100) + "%)",
    }}/>)}
  </div>
}

// Keep the button's hit area stationary as neighboring keycaps rise. One
// pointer pass covers mouse, pen and touch without rerendering the whole deck.
function Deck({ page: { items }, index, pick, seen }: SceneProps & { seen: Set<number> }) {
  const keys = useRef<HTMLDivElement>(null)
  const short = items.every(x => x.label.length <= 3)
  const hold = useRef<number | null>(null)
  function lift(target: EventTarget | null) {
    const over = (target as Element | null)?.closest("button")
    const children = keys.current!.querySelectorAll("button")
    for (const el of children) {
      const near = over && Math.abs(el.offsetTop - over.offsetTop) < 2 &&
        Math.abs(el.offsetLeft - over.offsetLeft) < el.offsetWidth * 1.35
      const value = el === over ? "1" : near ? ".38" : "0"
      if (el.style.getPropertyValue("--lift") !== value) el.style.setProperty("--lift", value)
    }
  }
  return <div ref={keys} className="ct-scene__deck" data-short={short}
    onPointerMove={e => {
      if (hold.current === null) return
      const hit = document.elementFromPoint(e.clientX, e.clientY)?.closest("button")
      if (!hit || !keys.current?.contains(hit)) return
      const i = Number(hit.dataset.index)
      if (hold.current !== i) { hold.current = i; lift(hit); pick(i) }
    }}
    onPointerLeave={() => lift(null)} onPointerUp={() => { hold.current = null }}
    onPointerCancel={() => { hold.current = null; lift(null) }}>
    {items.map((item, i) => <button type="button" key={i} aria-label={item.label} aria-pressed={index === i} data-seen={seen.has(i)}
      data-index={i} onPointerEnter={e => lift(e.currentTarget)} onPointerDown={e => {
        if (e.isPrimary && !e.button) { hold.current = i; e.currentTarget.setPointerCapture(e.pointerId) }
      }} onLostPointerCapture={() => { hold.current = null }}
      onClick={e => { if (!e.detail || e.currentTarget.contains(document.elementFromPoint(e.clientX, e.clientY))) pick(i) }}>
      <i><b>{item.label}</b>{item.glyph && <span aria-hidden data-long={item.glyph.length > 5 || undefined}>{item.glyph}</span>}</i>
    </button>)}
  </div>
}

function Sequence({ page: { items }, index, pick }: SceneProps) {
  const lanes = [...new Set(items.map(item => item.lane))]
  const point = (i: number) => ({ x: 73 + 138 * i, y: 28 + 64 * lanes.indexOf(items[i].lane) })
  const rail = useRef<HTMLDivElement>(null)
  const { x, y } = point(index)
  useEffect(() => {
    const node = rail.current
    if (node) node.scrollTo({ top: y - node.clientHeight / 2, left: x - node.clientWidth / 2, behavior: window.matchMedia("(prefers-reduced-motion: reduce)").matches ? "instant" : "smooth" })
  }, [x, y])
  return <>
    <div ref={rail} className="ct-scene__rail">
      <div style={{ width: items.length * 138 + 10, height: lanes.length * 64 + 12 }}>
        <svg width="100%" height="100%" aria-hidden>
          {items.slice(1).map((_, i) => {
            const p = point(i), q = point(i + 1)
            const d = "M" + p.x + " " + p.y + "C" + (p.x + 80) + " " + p.y + " " + (q.x - 80) + " " + q.y + " " + q.x + " " + q.y
            return <path data-passed={i < index} key={i} d={d} stroke={i < index ? "var(--tone)" : "#4c4b4d"} strokeWidth={2} fill="none" />
          })}
        </svg>
        {items.map((item, i) => <button type="button" key={i} data-passed={i < index} aria-pressed={index === i} title={item.label} onClick={() => pick(i)}
          style={{ left: point(i).x, top: point(i).y }}><b>{item.glyph || i + 1}</b><span>{item.label}</span></button>)}
      </div>
    </div>
    <input type="range" min={0} max={items.length - 1} value={index} aria-label="Step" onChange={e => pick(Number(e.target.value))}/>
  </>
}

function Compare({ page: { items }, pick, index }: SceneProps) {
  const [sort, toggle] = useState(false)
  const bars = useRef<HTMLDivElement>(null)
  const before = useRef<Map<Element, number>>(new Map())
  useLayoutEffect(() => {
    for (const [node, y] of before.current) {
      const offset = y - node.getBoundingClientRect().y
      if (offset) node.animate([{ transform: "translateY(" + offset + "px)" }, { transform: "none" }],
        { duration: 440, easing: "cubic-bezier(.22,.84,.26,1.05)" })
    }
    before.current.clear()
  }, [sort])
  function rank() {
    if (!matchMedia("(prefers-reduced-motion: reduce)").matches) {
      for (const row of Array.from(bars.current!.children)) before.current.set(row, row.getBoundingClientRect().y)
    }
    toggle(!sort)
  }
  const values = items.map(item => item.value!)
  const min = Math.min(0, ...values), span = Math.max(0, ...values) - min || 1
  const order = items.map((_, i) => i)
  if (sort) order.sort((i, j) => values[j] - values[i])
  return <div className="ct-scene__compare">
    <button type="button" onClick={rank} aria-pressed={sort}><ArrowDownWideNarrow size={16}/> {sort ? "Original order" : "Rank"}</button>
    <div ref={bars}>{order.map(i => {
      const change = values[i] - values[index]
      return <button type="button" key={i} onClick={() => pick(i)} aria-pressed={index === i}>
        <span>{items[i].label}</span>
        <i><b style={{ left: (Math.min(values[i], 0) - min) / span * 100 + "%", width: Math.abs(values[i]) / span * 100 + "%" }} /></i>
        <span>{number(values[i])}<small>{i === index ? "Baseline" : (change > 0 ? "+" : "") + number(change)}</small></span>
      </button>
    })}</div>
  </div>
}

function Constellation({ page: { items }, index, pick }: SceneProps) {
  const [angle, spin] = useState(0)
  const drag = useRef<{ x: number; angle: number } | null>(null)
  const n = items.length
  const move = (e: PointerEvent) => {
    if (!drag.current) return
    e.currentTarget.setAttribute("data-spinning", "")
    spin(drag.current.angle + (e.clientX - drag.current.x) / 84)
  }
  return <div className="ct-scene__orbit" onPointerDown={e => {
    if ((e.target as HTMLElement).closest("button")) return
    drag.current = { x: e.clientX, angle }
    e.currentTarget.setPointerCapture(e.pointerId)
  }} onPointerMove={move} onLostPointerCapture={e => {
    e.currentTarget.removeAttribute("data-spinning")
    drag.current = null
    spin(0)
    pick((index - Math.round(angle * n / (Math.PI * 2)) % n + n) % n)
  }}>
    {items.map((item, i) => {
      const a = angle + Math.PI * 2 * (i - index) / n
      const d = (Math.cos(a) + 1) / 2
      const style = { left: (50 + Math.sin(a) * 41) + "%", top: (18 + d * 58) + "%",
        opacity: .36 + d * .64, zIndex: Math.round(100 * d), transform: "translate(-50%,-50%) scale(" + (.55 + d * .52) + ")" } as CSSProperties
      return <button type="button" style={style} aria-label={item.label} aria-pressed={i === index} title={item.label}
        onClick={() => { spin(0); pick(i) }} key={i}>{item.glyph || item.label.slice(0, 2)}</button>
    })}
  </div>
}

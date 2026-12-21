"use client"

import { useEffect, useRef, useState, type ReactNode } from "react"
import {
  Play,
  Pause,
  RotateCcw,
  Maximize,
  Minimize,
  X,
  ChevronLeft,
  ChevronRight,
  FileDown,
  Files,
  Download,
  Check,
} from "lucide-react"
import { chapters, duration, frame, draftMemo, sources, demonstration } from "./northstar.mjs"
import { Growth, Difference, Scenario, Memo, Findings, Evidence, Source } from "./Exhibits"
import s from "./Film.module.css"

type Props = {
  close: () => void
  quiet?: boolean
  action: ReactNode
  ask?: (percent: number) => ReactNode
  memo?: (text: string) => ReactNode
}
const stamp = (time: number) => "0:" + String(Math.floor(time / 1000)).padStart(2, "0")
const speeds = [1, 1.5, 2, 0.75]
const steps = [
  "Compared FY24 and FY25",
  "Matched the reporting period",
  "Grouped two Atlas accounts",
  "Reviewed closing conditions",
]

function DownloadMemo({ text }: { text: string }) {
  return (
    <a
      download="Project-Northstar-draft.txt"
      href={
        "data:text/plain;charset=utf-8," +
        encodeURIComponent(
          text +
            "\n\n" +
            sources.map((row) => "[" + row.id + "] " + row.name + "\n" + row.content).join("\n\n"),
        )
      }
    >
      <Download size={15} />
      Download memo
    </a>
  )
}
function Brand() {
  return (
    <span className={s.wordmark}>
      <svg viewBox="0 0 32 32" fill="currentColor" aria-hidden="true">
        <path d="M4 3h26l-6 6H4zm0 9h18l-6 6H4zm0 9h9L4 30z" />
      </svg>
      Finnor AI
    </span>
  )
}

// Use the media clock for both transport and choreography. Scrubbing also
// seeks reveals. Only the clock labels and chapter changes require a render.
function useClock(quiet: boolean) {
  const node = useRef<HTMLDivElement>(null)
  const time = useRef(0)
  const scrub = useRef<HTMLInputElement>(null)
  const [inspectMode, inspect] = useState(false)
  const last = useRef({ index: 0, second: 0, preview: 0 })
  const [moment, display] = useState({ index: 0, second: 0, preview: 0 })
  const [speed, setSpeed] = useState(1)
  const [still, reduce] = useState(
    () =>
      quiet ||
      (typeof window !== "undefined" && window.matchMedia("(prefers-reduced-motion: reduce)").matches),
  )
  const [playing, play] = useState(!still)
  const done = moment.second === duration / 1000
  function paint(ms: number, manual = false) {
    const { time: value, index, elapsed } = frame(ms)
    const second = Math.floor(value / 1000)
    time.current = value
    const style = node.current?.style
    if (style) {
      style.setProperty("--elapsed", elapsed + "ms")
      style.setProperty("--progress", (value / duration) * 100 + "%")
    }
    if (scrub.current) scrub.current.value = String(value)
    const preview = demonstration(value)
    if (last.current.index !== index || last.current.second !== second || last.current.preview !== preview) {
      if (index !== last.current.index && !manual) inspect(false)
      last.current = { index, second, preview }
      display(last.current)
    }
    if (value === duration) play(false)
  }
  function seek(ms: number) {
    play(false)
    inspect(true)
    paint(ms, true)
  }
  function jump(n: number) {
    if (n < 0 || n >= chapters.length) return
    seek(chapters[n].start)
    node.current?.scrollTo({ top: 0 })
  }
  function toggle() {
    if (done) paint(0)
    if (done) inspect(false)
    play(!playing)
  }
  useEffect(() => {
    const query = window.matchMedia("(prefers-reduced-motion: reduce)")
    function respect() {
      reduce(quiet || query.matches)
      if (quiet || query.matches) play(false)
    }
    const hide = () => {
      if (document.hidden) play(false)
    }
    query.addEventListener("change", respect)
    document.addEventListener("visibilitychange", hide)
    return () => {
      query.removeEventListener("change", respect)
      document.removeEventListener("visibilitychange", hide)
    }
  }, [quiet])
  useEffect(() => {
    if (!playing) return
    const from = performance.now(),
      offset = time.current
    let raf = 0
    function tick(now: number) {
      paint(offset + Math.max(0, now - from) * speed)
      if (time.current < duration) raf = requestAnimationFrame(tick)
    }
    raf = requestAnimationFrame(tick)
    return () => cancelAnimationFrame(raf)
  }, [playing, speed])
  return {
    node,
    scrub,
    time,
    playing,
    play,
    inspectMode,
    inspect,
    speed,
    setSpeed,
    done,
    still,
    seek,
    toggle,
    jump,
    ...moment,
  }
}

export default function Film({ quiet = false, close, action, ask, memo }: Props) {
  const clock = useClock(quiet)
  const { node, index: i, playing, done, speed, play, jump, toggle, still } = clock
  const [chosen, change] = useState<number | null>(null)
  const percent = chosen ?? (i === 2 && !clock.inspectMode && !still ? clock.preview : 25)
  const [source, setSource] = useState(0)
  const [question, setQuestion] = useState(false)
  const dialog = useRef<HTMLDialogElement>(null)
  const [full, setFull] = useState(false)
  const [canExpand, enableExpand] = useState(false)
  const chapter = chapters[i]
  const pause = () => {
    if (i === 2) change(percent)
    play(false)
    clock.inspect(true)
  }
  function open(n: number | null) {
    pause()
    setQuestion(n === null)
    if (n !== null) setSource(n)
    dialog.current?.showModal()
  }
  const exitPanel = () => dialog.current?.close()
  useEffect(() => {
    const update = () => setFull(document.fullscreenElement === node.current)
    enableExpand(!!document.fullscreenEnabled)
    document.addEventListener("fullscreenchange", update)
    return () => document.removeEventListener("fullscreenchange", update)
  }, [node])
  async function expand() {
    try {
      if (full) await document.exitFullscreen()
      else await node.current?.requestFullscreen()
    } catch {
      enableExpand(false)
    }
  }
  useEffect(() => {
    function shortcut(e: KeyboardEvent) {
      if (dialog.current?.open || e.metaKey || e.altKey || e.ctrlKey || e.defaultPrevented) return
      if (e.key === "Escape") {
        if (!document.fullscreenElement) {
          e.preventDefault()
          close()
        }
        return
      }
      if ((e.target as HTMLElement)?.closest("textarea,select,input,[contenteditable=true]")) return
      if (e.key === "ArrowLeft" || e.key === "ArrowRight") {
        e.preventDefault()
        clock.seek(clock.time.current + (e.key === "ArrowRight" ? 5000 : -5000))
      } else if (
        e.key.toLowerCase() === "k" ||
        (e.code === "Space" && !(e.target as HTMLElement)?.closest("button,a"))
      ) {
        e.preventDefault()
        toggle()
      }
    }
    window.addEventListener("keydown", shortcut)
    return () => window.removeEventListener("keydown", shortcut)
  })
  const text = draftMemo(percent)
  return (
    <div
      ref={node}
      className={s.film}
      data-still={still || clock.inspectMode}
      role="region"
      aria-label="Project Northstar product tour"
    >
      <div className={s.sky} aria-hidden="true" />
      <div className={s.stage}>
        <div className={s.bar}>
          <Brand />
          <span className={s.subtitle}>Meet Centropy</span>
          <div className={s.link}>{action}</div>
          <button type="button" className={s.exit} aria-label="Close tour" onClick={close}>
            <X size={20} />
          </button>
        </div>
        <div className={s.middle}>
          <h1 key={i} className={s.question} aria-live={playing ? "off" : "polite"}>
            {chapter.question}
          </h1>
          <div className={s.glass}>
            <div className={s.window}>
              <div className={s.title}>
                <svg width="21" height="21" viewBox="0 0 32 32" fill="currentColor" aria-hidden="true">
                  <path
                    fillRule="evenodd"
                    d="M14 2a2.86 2.86 0 0 1 4 0l12 12a2.86 2.86 0 0 1 0 4L18 30a2.86 2.86 0 0 1-4 0L2 18a2.86 2.86 0 0 1 0-4ZM16 7 7 16l9 9 9-9ZM16 11l5 5-5 5-5-5Z"
                  />
                </svg>
                <strong>Project Northstar</strong>
                <span>Fictional deal</span>
                <button
                  type="button"
                  aria-label="Inspect all seven sources"
                  onClick={() => open(chapter.cites[0])}
                >
                  <Files size={16} /> <span>All files</span> (7)
                </button>
              </div>
              <div className={s.body}>
                <div className={s.analysis}>
                  <div className={s.assistant}>
                    <i aria-hidden="true" />
                    Centropy
                  </div>
                  <div className={s.finding} key={i}>
                    <div className={s.verified}>
                      <Check size={15} />
                      {steps[i]}
                    </div>
                    <Findings i={i} percent={percent} />
                  </div>
                </div>
                <div className={s.output} key={i}>
                  {i === 0 ? (
                    <Growth />
                  ) : i === 1 ? (
                    <Difference inspect={open} />
                  ) : i === 2 ? (
                    <Scenario percent={percent} change={change} pause={pause} />
                  ) : (
                    <Memo inspect={open} percent={percent} />
                  )}
                </div>
              </div>
              <div className={s.dock}>
                <div className={s.citations}>
                  <span>Sources</span>
                  {chapter.cites.map((n) => (
                    <Source n={n} key={n} inspect={open} />
                  ))}
                </div>
                <button type="button" className={s.mobileSource} onClick={() => open(chapter.cites[0])}>
                  <Files size={15} />
                  View sources
                </button>
                {i === 3 ? (
                  <div className={s.draft} onClick={pause}>
                    {memo ? memo(text) : <DownloadMemo text={text} />}
                  </div>
                ) : ask ? (
                  <button type="button" className={s.ask} onClick={() => open(null)}>
                    Ask Centropy
                  </button>
                ) : (
                  <button type="button" className={s.ask} onClick={() => jump(3)}>
                    <FileDown size={15} />
                    See memo
                  </button>
                )}
              </div>
            </div>
          </div>
        </div>
        <div className={s.transport} role="group" aria-label="Playback">
          <div className={s.progress}>
            <div aria-hidden="true" className={s.rail}>
              <i />
              {chapters.slice(1).map((c) => (
                <b key={c.name} style={{ left: (100 * c.start) / duration + "%" }} />
              ))}
            </div>
            <input
              type="range"
              max={duration}
              min={0}
              step={100}
              ref={clock.scrub}
              defaultValue={0}
              aria-label="Seek through tour"
              aria-valuetext={chapter.name + " · " + stamp(clock.second * 1000)}
              onChange={(e) => clock.seek(+e.currentTarget.value)}
            />
          </div>
          <div className={s.controls}>
            <button
              className={s.play}
              type="button"
              aria-label={done ? "Replay" : playing ? "Pause" : "Play"}
              onClick={toggle}
            >
              {done ? (
                <RotateCcw size={20} />
              ) : playing ? (
                <Pause size={19} fill="currentColor" />
              ) : (
                <Play size={18} fill="currentColor" />
              )}
            </button>
            <span className={s.time}>
              {stamp(clock.second * 1000)} <span>/ {stamp(duration)}</span>
            </span>
            <div className={s.chapters}>
              {chapters.map(({ name }, n) => (
                <button
                  type="button"
                  key={name}
                  aria-current={i === n ? "step" : undefined}
                  onClick={() => jump(n)}
                >
                  {name}
                </button>
              ))}
            </div>
            <span className={s.mobileChapter}>{chapter.name}</span>
            <button
              className={s.rate}
              type="button"
              aria-label={"Playback speed " + speed + " times"}
              onClick={() => clock.setSpeed(speeds[(speeds.indexOf(speed) + 1) % speeds.length])}
            >
              {speed}×
            </button>
            <button
              className={s.icon}
              type="button"
              aria-label="Previous chapter"
              onClick={() => jump(i - 1)}
              disabled={!i}
            >
              <ChevronLeft size={21} />
            </button>
            <button
              className={s.icon}
              type="button"
              aria-label="Next chapter"
              onClick={() => jump(i + 1)}
              disabled={i === chapters.length - 1}
            >
              <ChevronRight size={21} />
            </button>
            {canExpand && (
              <button
                className={s.expand}
                type="button"
                aria-label={full ? "Exit fullscreen" : "Fullscreen"}
                onClick={expand}
              >
                {full ? <Minimize size={19} /> : <Maximize size={19} />}
              </button>
            )}
          </div>
        </div>
      </div>
      <dialog
        className={s.inspect}
        ref={dialog}
        aria-label={question ? "Ask Centropy" : "Northstar sources"}
        onClick={(e) => {
          if (e.target === e.currentTarget) exitPanel()
        }}
      >
        <div>
          {question ? (
            <>
              <div className={s.inspectHead}>
                Ask Centropy
                <button className={s.icon} aria-label="Close question" onClick={exitPanel}>
                  <X size={20} />
                </button>
              </div>
              {ask?.(percent)}
            </>
          ) : (
            <Evidence id={source} select={setSource} close={exitPanel} />
          )}
        </div>
      </dialog>
    </div>
  )
}

"use client"

import { motion, useReducedMotion, useSpring, useTransform, type HTMLMotionProps } from "framer-motion"
import { ArrowUp } from "lucide-react"
import { useEffect, useLayoutEffect, useRef, useState, type RefObject } from "react"
import styles from "./PromptBoxMotion.module.css"

// DesignBookmark Prompt Box coefficients. Each spring drives one part of the composer.
const fieldSpring = { stiffness: 420, damping: 34, mass: 1 }
const statusSpring = { stiffness: 380, damping: 30, mass: 1 }
const buttonSpring = { stiffness: 520, damping: 30, mass: 1 }
const minHeight = 62
const maxHeight = 176

export type PromptRunStatus = {
  id: string
  label: string
  tone: "active" | "waiting" | "done" | "failed"
}

function fitField(field: HTMLTextAreaElement) {
  const before = field.style.height
  const scrollTop = field.scrollTop
  const configuredMinimum = Number.parseFloat(getComputedStyle(field).getPropertyValue("--ct-prompt-min-height"))
  const minimum = Number.isFinite(configuredMinimum) ? configuredMinimum : minHeight
  field.style.height = "0px"
  const next = Math.min(maxHeight, Math.max(minimum, field.scrollHeight))
  field.style.height = before
  field.scrollTop = scrollTop
  field.style.overflowY = next === maxHeight ? "auto" : "hidden"
  return next
}

export function PromptField({ fieldRef, value, ...props }: Omit<HTMLMotionProps<"textarea">, "ref" | "rows" | "value" | "style"> & {
  fieldRef: RefObject<HTMLTextAreaElement | null>
  value: string
}) {
  const reduced = useReducedMotion()
  const height = useSpring(minHeight, fieldSpring)
  const initial = useRef(true)

  useLayoutEffect(() => {
    const field = fieldRef.current
    if (!field) return
    const next = fitField(field)
    if (reduced || initial.current) height.jump(next)
    else height.set(next)
    initial.current = false
  }, [fieldRef, height, reduced, value])

  useEffect(() => {
    const field = fieldRef.current
    if (!field) return
    let width = field.clientWidth
    const fit = () => {
      const next = fitField(field)
      if (reduced) height.jump(next)
      else height.set(next)
    }
    const resize = new ResizeObserver(() => {
      if (field.clientWidth === width) return
      width = field.clientWidth
      fit()
    })
    resize.observe(field)
    let current = true
    void document.fonts.ready.then(() => { if (current) fit() })
    return () => { current = false; resize.disconnect() }
  }, [fieldRef, height, reduced])

  return <motion.textarea {...props} ref={fieldRef} className={styles.field} rows={1} value={value} style={{ height }} data-prompt-field />
}

export function PromptStatusLine({ status }: { status: PromptRunStatus | null }) {
  const reduce = useReducedMotion()
  const height = useSpring(0, statusSpring)
  const opacity = useTransform(height, [0, 30], [0, 1])
  const [display, setDisplay] = useState<{ label: string; tone: PromptRunStatus["tone"] } | null>(null)
  const [announce, setAnnounce] = useState("")
  const seen = useRef<string | null>(null)
  const { id, label, tone } = status ?? {}

  useEffect(() => {
    const move = (target: number) => reduce ? height.jump(target) : height.set(target)
    if (!id || !tone || !label) { move(0); setAnnounce(""); seen.current = null; return }
    const terminal = tone === "done" || tone === "failed"
    if (terminal && seen.current !== id) { move(0); setAnnounce(""); return }
    seen.current = id
    setDisplay({ label, tone })
    setAnnounce(label)
    move(30)
    if (terminal) {
      const timer = window.setTimeout(() => { move(0); setAnnounce("") }, 1600)
      return () => window.clearTimeout(timer)
    }
  }, [height, id, label, reduce, tone])

  return <>
    <motion.div className={styles.status} data-tone={display?.tone} style={{ height, opacity }} data-prompt-status aria-hidden="true">
      <span className={styles.statusDot} />
      <span className={styles.statusLabel}>{display?.label}</span>
    </motion.div>
    <span className="ct-visually-hidden" role="status" aria-atomic="true">{announce}</span>
  </>
}

export function PromptSendButton({ disabled, stop }: {
  disabled: boolean
  stop?: { requested: boolean; run: () => void }
}) {
  const reduce = useReducedMotion()
  const mix = useSpring(0, buttonSpring)
  const arrowScale = useTransform(mix, [0, 1], [1, 0])
  const rotate = useTransform(mix, [0, 1.2], [0, 108])
  const stopScale = useTransform(mix, [0, 1.2], [0, 1.2])
  const stopping = Boolean(stop)
  useLayoutEffect(() => {
    if (reduce) mix.jump(Number(stopping))
    else mix.set(Number(stopping))
  }, [mix, reduce, stopping])

  return <button
    type={stop ? "button" : "submit"}
    className={`ct-composer__send ${styles.send}`}
    data-prompt-send={stop ? "stop" : "send"}
    disabled={stop ? stop.requested : disabled}
    onClick={stop?.run}
    aria-label={stop ? "Stop this instruction" : "Send instruction"}
  >
    <motion.span aria-hidden="true" className={styles.glyph} style={{ scale: arrowScale, rotate }}>
      <ArrowUp size={17} />
    </motion.span>
    <motion.span aria-hidden="true" className={styles.glyph} style={{ scale: stopScale }}>
      <span className={styles.stop} />
    </motion.span>
  </button>
}

const barHeights = [4, 7, 11, 8, 13, 8, 5]

export function PromptVoiceSignal({ speaking }: { speaking: boolean }) {
  return <span className={styles.voiceSignal} data-speech={speaking} aria-hidden="true">
    {barHeights.map((bar, index) => (
      <span key={index} style={{ height: bar, animationDelay: `${index * -63}ms` }} />
    ))}
  </span>
}

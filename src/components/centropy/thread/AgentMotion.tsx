"use client"

import { AnimatePresence, motion, useReducedMotion } from "framer-motion"
import { Check, CircleAlert, CircleCheck, Clock3, Minus } from "lucide-react"
import { useEffect, useRef, useState, type ReactNode } from "react"
import styles from "./AgentMotion.module.css"

export function RecentInstructionSteps({ rows }: {
  rows: ReadonlyArray<{ seq: number; title: string; tone: "neutral" | "active" | "waiting" | "success" | "failure" }>
}) {
  const reduce = useReducedMotion()
  if (!rows.length) return null
  return <ol className={styles.steps} aria-label="Recent recorded events">
    <AnimatePresence initial={false} mode="popLayout">
      {rows.map((row) => <motion.li
        key={row.seq}
        layout={!reduce}
        initial={reduce ? false : { opacity: 0, y: 7 }}
        animate={{ opacity: 1, y: 0 }}
        exit={reduce ? { opacity: 0 } : { opacity: 0, y: -5 }}
        transition={reduce ? { duration: 0 } : { duration: .22, ease: [.23, 1, .32, 1] }}
        className={styles.step}
        data-tone={row.tone}
      >
        <span className={styles.stepMark}>{row.tone === "success" ? <Check size={12} aria-hidden /> : row.tone === "failure" || row.tone === "waiting" ? <CircleAlert size={12} aria-hidden /> : <Minus size={12} aria-hidden />}</span>
        <span>{row.title}</span>
      </motion.li>)}
    </AnimatePresence>
  </ol>
}

export function useReplyArrival(threadId: string | null, latestId: string | null, loaded: boolean) {
  const previous = useRef<{ threadId: string | null; latestId: string | null } | null>(null)
  const arrival = loaded && latestId && previous.current?.threadId === threadId && previous.current.latestId !== latestId ? latestId : null
  useEffect(() => {
    if (loaded) previous.current = { threadId, latestId }
  }, [latestId, loaded, threadId])
  return arrival
}

export function AssistantReplyText({ text, arriving }: { text: string; arriving: boolean }) {
  const reduce = useReducedMotion()
  const [newReply] = useState(arriving)
  // Format matched emphasis as React text, keeping HTML and code examples inert.
  if (text.includes("**") && !text.includes("`")) {
    const parts = text.split(/(?<![\w\\*])\*\*([^\s*](?:[^*\n]*[^\s*])?)\*\*(?![\w*])/u)
    if (parts.length > 1) return <p>{parts.map((part, i) => i % 2 ? <strong key={i}>{part}</strong> : part)}</p>
  }
  if (!newReply || reduce) return <p>{text}</p>

  const lead = text.match(/^(?:\s*\S+){1,12}/u)?.[0] ?? ""
  return <p data-arriving-reply>
    {lead.split(/(\s+)/u).map((part, index) => index % 2 || !part ? part : (
      <motion.span
        key={index}
        className={styles.replyWord}
        initial={{ opacity: .38, y: 4, filter: "blur(1.5px)" }}
        animate={{ opacity: 1, y: 0, filter: "blur(0px)" }}
        transition={{ type: "spring", stiffness: 340, damping: 26, delay: index * .024 }}
      >{part}</motion.span>
    ))}
    {text.slice(lead.length)}
  </p>
}

export function WorkStageGlyph({ state }: { state: "verified" | "active" | "waiting" | "blocked" }) {
  const reduce = useReducedMotion()
  const Glyph = state === "verified" ? CircleCheck : state === "blocked" ? CircleAlert : Clock3
  return <span className="ct-work-stages__icon" aria-hidden="true">
    <AnimatePresence initial={false}>
      <motion.span
        key={state}
        className={styles.stageArt}
        initial={reduce ? false : { opacity: 0, scale: .78 }}
        animate={{ opacity: 1, scale: 1 }}
        exit={{ opacity: 0 }}
        transition={reduce ? { duration: 0 } : { type: "spring", stiffness: 420, damping: 28 }}
      >
        <Glyph size={17} />
      </motion.span>
    </AnimatePresence>
  </span>
}

export function EffectReviewReveal({ children, className }: { children: ReactNode; className: string }) {
  const reduce = useReducedMotion()
  return <motion.div
    className={className}
    initial={reduce ? false : { opacity: .35, y: -4 }}
    animate={{ opacity: 1, y: 0 }}
    transition={reduce ? { duration: 0 } : { duration: .22, ease: [.23, 1, .32, 1] }}
  >{children}</motion.div>
}

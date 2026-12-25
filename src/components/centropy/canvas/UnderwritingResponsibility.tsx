"use client"

import { useCallback, useEffect, useRef, useState } from "react"
import { z } from "zod"
import { centropyGet, centropyPost } from "../lib/api"
import { usePrivateRequestScope } from "../lib/use-private-request-scope"
import { userMessage } from "../lib/user-message"

const uuid = z.string().uuid()
const responsibility = z.object({
  id: uuid, revision: z.number().int().positive(), state: z.enum(["active", "paused", "revoked"]), baselineRunId: uuid,
  deadlineSeconds: z.number().int().positive(), sourceRunId: uuid.nullable(), workId: uuid.nullable(),
  deadlineAt: z.string().datetime({ offset: true }).nullable(), acceptedAt: z.string().datetime({ offset: true }).nullable(),
})
const snapshot = z.object({ caseId: uuid, modelId: uuid, truncated: z.boolean(), responsibilities: z.array(responsibility) })
const labels = { create: "Enroll this base", revise: "Replace baseline and deadline", revoke: "Revoke permanently",
  trigger: "Check this new run", pause: "Pause", resume: "Resume" }
type Action = keyof typeof labels
type Enrollment = z.infer<typeof responsibility>

export function UnderwritingResponsibility({ caseId, modelId, runId, writable }: {
  caseId: string; modelId: string; runId: string; writable: boolean
}) {
  const { key, allowed, isCurrent } = usePrivateRequestScope(JSON.stringify([caseId, modelId, runId]))
  const [data, setData] = useState<z.infer<typeof snapshot> | null>(null)
  const [deadline, setDeadline] = useState("")
  const [error, setError] = useState("")
  const [notice, setNotice] = useState("")
  const [open, setOpen] = useState(false)
  const [review, setReview] = useState<{ command: Action; entry?: Enrollment; requestId: string } | null>(null)
  const [busy, setBusy] = useState(false)
  const lock = useRef(false)
  const generation = useRef(0)
  const fetchSnapshot = useCallback(async () => {
    const result = snapshot.parse(await centropyGet("investment-cases/" + caseId + "/underwriting", { view: "responsibilities", modelId }))
    if (result.caseId !== caseId || result.modelId !== modelId) throw new Error("The selected case or model changed.")
    return result
  }, [caseId, modelId])

  const refresh = useCallback(() => {
    if (lock.current || !isCurrent(key)) return
    const token = ++generation.current
    setReview(null)
    setData(null)
    setNotice("")
    setError("")
    void fetchSnapshot().then(next => {
      if (isCurrent(key) && token === generation.current) setData(next)
    }).catch(cause => {
      if (isCurrent(key) && token === generation.current) setError(userMessage(cause, "Responsibilities are unavailable."))
    })
  }, [fetchSnapshot, key, isCurrent])

  useEffect(() => {
    if (open && allowed) refresh()
    const current = generation
    return () => { current.current++ }
  }, [allowed, open, refresh])
  useEffect(() => { if (!writable) setReview(null) }, [writable])
  const seconds = Number(deadline)
  const valid = Number.isInteger(seconds) && seconds >= 60 && seconds <= 604800
  const controls = !busy && writable && allowed && !!data

  async function confirm() {
    if (!controls || !review || lock.current || !isCurrent(key)) return
    const { entry, command, requestId } = review
    const terms = command === "create" || command === "revise"
    if (terms && !valid) return
    const body = { command,
      ...(entry ? { responsibilityId: entry.id, expectedRevision: entry.revision,
        ...(command === "trigger" ? { sourceRunId: runId } : { expectedState: entry.state }) } : { requestId }),
      ...(terms ? { baselineRunId: runId, deadlineSeconds: seconds } : {}),
    }
    lock.current = true
    setBusy(true)
    setError("")
    setNotice("")
    try {
      const outcome = await centropyPost<unknown>("outcome-packs/underwriting-responsibility", body)
      if (!isCurrent(key)) return
      const next = await fetchSnapshot()
      if (!isCurrent(key)) return
      const saved = next.responsibilities.find(row => row.id === (entry?.id ?? requestId))
      if (!saved) throw new Error("The enrollment was not found on refresh.")
      if (command === "trigger") {
        const response = z.object({ kind: z.literal("trigger"), status: z.string(),
          obligation: z.object({ responsibilityId: uuid, sourceRunId: uuid }), duplicate: z.boolean() }).parse(outcome)
        if (response.obligation.responsibilityId !== saved.id || !response.duplicate && response.obligation.sourceRunId !== runId) {
          throw new Error("The returned check belongs to another run.")
        }
        setNotice((response.duplicate ? "Existing check" : "Check") + " " + response.status.replaceAll("_", " "))
      } else {
        const expectedState = command === "pause" ? "paused" : command === "revoke" ? "revoked"
          : command === "revise" ? entry?.state : "active"
        if (saved.state !== expectedState || saved.revision !== (entry ? entry.revision + Number(terms) : 1) ||
            terms && (saved.baselineRunId !== runId || saved.deadlineSeconds !== seconds)) {
          throw new Error("The saved revision or state has changed.")
        }
        setNotice("Confirmed from the saved record " + saved.state)
      }
      setReview(null)
      setData(next)
      setDeadline("")
    } catch (cause) {
      if (isCurrent(key)) {
        setData(null)
        setReview(null)
        setError(userMessage(cause, "The change could not be confirmed.") + " Refresh before trying again.")
      }
    } finally {
      lock.current = false
      if (isCurrent(key)) setBusy(false)
    }
  }

  const button = (command: Action, entry?: Enrollment) => <button type="button" className="ct-scenario-lab__button"
    disabled={!controls || !!review || (command === "create" || command === "revise") && !valid}
    onClick={() => setReview({ command, entry, requestId: crypto.randomUUID() })}>{labels[command]}</button>
  return <details onToggle={event => setOpen(event.currentTarget.open)} className="ct-record-controls">
    <summary>Underwriting checks</summary>
    <p>Enroll a valid base, then select a newer run to check it. Each check is read-only. Its deadline starts when the new run was computed and continues during pauses.</p>
    <button type="button" disabled={busy} onClick={refresh}>Refresh checks</button>
    {error && <p role="alert">{error}</p>}
    {notice && <p role="status">{notice}</p>}
    {allowed && data && <>
      <label>Time allowed for a new or revised check (seconds)
        <input type="number" min={60} max={604800} step={1} disabled={!controls || !!review}
          placeholder="60–604800" value={deadline} onChange={event => setDeadline(event.target.value)} />
      </label>
      {!data.truncated && !data.responsibilities.some(entry => entry.state !== "revoked" && entry.baselineRunId === runId) && button("create")}
      {data.truncated && <p>Showing the first 100 records. New enrollment is unavailable with a partial list.</p>}
      {data.responsibilities.map(entry => <section key={entry.id}>
        <strong><span className="ct-facts"><span>{entry.state}</span><span>revision {entry.revision}</span><span>{entry.deadlineSeconds}s</span></span></strong>
        <p><span className="ct-facts"><span>Baseline {entry.baselineRunId}</span><span>enrollment {entry.id}</span></span></p>
        {entry.sourceRunId && <p><span className="ct-facts"><span>Last source {entry.sourceRunId}</span><span>{entry.acceptedAt
          ? "Verified " + new Date(entry.acceptedAt).toLocaleString()
          : "No acceptance receipt" + (entry.deadlineAt ? " deadline " + new Date(entry.deadlineAt).toLocaleString() : "")}</span></span></p>}
        {entry.state !== "revoked" && <>
          {button(entry.state === "paused" ? "resume" : "pause", entry)}
          {entry.state === "active" && entry.baselineRunId !== runId && button("trigger", entry)}
          {button("revise", entry)}{button("revoke", entry)}
        </>}
      </section>)}
      {review && <div className="ct-record-review">
        <strong>{labels[review.command]}</strong>
        {review.entry && <p><span className="ct-facts"><span>Enrollment {review.entry.id}</span><span>revision {review.entry.revision}</span></span></p>}
        <p>Selected base {runId}{["create", "revise"].includes(review.command) && " " + seconds + " seconds"}</p>
        <button type="button" disabled={busy} onClick={() => setReview(null)}>Cancel</button>
        <button type="button" disabled={!controls} onClick={() => void confirm()}>{busy ? "Checking…" : "Confirm " + labels[review.command]}</button>
      </div>}
    </>}
  </details>
}

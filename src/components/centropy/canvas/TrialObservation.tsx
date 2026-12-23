"use client"

import { useRef, useState } from "react"
import { z } from "zod"
import { centropyGet, centropyPost } from "../lib/api"
import { usePrivateRequestScope } from "../lib/use-private-request-scope"
import { userMessage } from "../lib/user-message"

const uuid = z.string().uuid()
const instant = z.string().datetime({ offset: true })
const ref = z.object({ owner: z.string(), id: z.string(), version: z.string(), contentDigest: z.string().regex(/^[a-f0-9]{64}$/) })
const assignment = z.object({ ref, body: z.object({
  assignmentId: uuid, requestId: uuid, arm: z.enum(["ORIGINAL", "TRANSFORMED"]), processId: z.string(),
  unit: z.object({ workId: uuid, workInputId: uuid }), assignedAt: instant, executionAuthorityGranted: z.literal(false),
}) })
const trial = z.object({ access: z.literal("EVALUATOR"), requestId: uuid, executionAuthorityGranted: z.literal(false),
  trial: z.object({ body: z.object({ requestId: uuid, parentWorkId: uuid, evaluatorPrincipalId: uuid,
    sourceClass: z.enum(["CONTROLLED", "FIELD"]), originalDeadline: instant }) }),
  assignments: z.array(assignment).max(512), observedAssignmentIds: z.array(uuid).max(512),
})
type Trial = z.infer<typeof trial>
type Assignment = z.infer<typeof assignment>
type Review = ReturnType<typeof prepare>
const sameRef = (a: z.infer<typeof ref>, b: z.infer<typeof ref>) => a.owner === b.owner && a.id === b.id &&
  a.version === b.version && a.contentDigest === b.contentDigest

function prepare(data: Trial, item: Assignment, values: FormData) {
  const a = item.body
  const observedAt = new Date(String(values.get("observedAt"))).toISOString()
  const validUntil = new Date(String(values.get("validUntil"))).toISOString()
  const elapsedSeconds = Number(values.get("elapsed"))
  if (Date.parse(observedAt) < Date.parse(a.assignedAt) || Date.parse(observedAt) > Date.now() ||
    Date.parse(observedAt) > Date.parse(data.trial.body.originalDeadline) || Date.parse(validUntil) <= Date.now() ||
    elapsedSeconds > Math.ceil((Date.parse(observedAt) - Date.parse(a.assignedAt)) / 1000)) {
    throw new Error("Check the observation time, elapsed time and source expiry against the assigned interval.")
  }
  const useKey = a.arm === "TRANSFORMED" ? String(values.get("useKey")).trim() : null
  if (useKey === "") throw new Error("Enter the recorded process use key.")
  return { workId: a.unit.workId, sourceClass: data.trial.body.sourceClass, observedAt, validUntil,
    kind: "OPERATING_OBSERVATION", idempotencyKey: crypto.randomUUID(), body: {
      schema: "finnor.organization-prospective-outcome.v1", requestId: a.requestId, assignmentRef: item.ref,
      workId: a.unit.workId, workInputId: a.unit.workInputId, processId: a.processId, arm: a.arm, observedAt, elapsedSeconds,
      useKey, humanSeconds: values.get("human") ? Number(values.get("human")) : null,
      serviceRetained: values.get("service") ? values.get("service") === "yes" : null,
    } }
}

export function TrialObservation({ workId, principal }: { workId: string; principal: string }) {
  const [requestId, setRequest] = useState("")
  const [data, setData] = useState<Trial | null>(null)
  const [selected, setSelected] = useState("")
  const [review, setReview] = useState<Review | null>(null)
  const [notice, setNotice] = useState("")
  const [error, setError] = useState("")
  const [busy, setBusy] = useState(false)
  const lock = useRef(false)
  const scope = usePrivateRequestScope(JSON.stringify([workId, principal, requestId]), "WORKFORCE_PARTICIPANT")
  const current = () => scope.isCurrent(scope.key)
  const available = data?.assignments.filter(row => !data.observedAssignmentIds.includes(row.body.assignmentId)) ?? []
  const item = available.find(row => row.body.assignmentId === selected)

  async function load() {
    const result = trial.parse(await centropyGet("organization/transformation-programs/trial", { requestId, audience: "EVALUATOR" }))
    const binding = result.trial.body
    if (result.requestId !== requestId || binding.requestId !== requestId || binding.parentWorkId !== workId ||
        binding.evaluatorPrincipalId !== principal || result.assignments.some(a => a.body.requestId !== requestId)) {
      throw new Error("This assignment could not be confirmed for the selected trial.")
    }
    return result
  }

  async function run(action: "read" | "record") {
    if (lock.current || !current()) return
    lock.current = true
    setBusy(true)
    setError("")
    setNotice("")
    try {
      if (action === "record" && review && item) {
        const fresh = await load()
        if (!current()) return
        const id = item.body.assignmentId
        if (!fresh.assignments.some(a => a.body.assignmentId === id && sameRef(a.ref, item.ref)) ||
          fresh.observedAssignmentIds.includes(id)) throw new Error("The assignment changed or was already recorded. Reload the trial.")
        const source = z.object({ ref: ref.extend({ owner: z.literal("S1") }) }).parse(
          await centropyPost("organization/transformation-programs/source?audience=EVALUATOR", review))
        if (!current()) return
        const saved = z.object({ requestId: uuid, assignmentRef: ref, observationRef: ref, executionAuthorityGranted: z.literal(false) })
          .parse(await centropyPost("organization/transformation-programs/trial-observation?audience=EVALUATOR", {
            requestId, assignmentRef: item.ref, evidenceRef: source.ref, idempotencyKey: review.idempotencyKey,
          }))
        if (!current()) return
        const confirmed = await load()
        if (!current()) return
        if (saved.requestId !== requestId || !sameRef(saved.assignmentRef, item.ref) ||
          !sameRef(saved.observationRef, source.ref) || !confirmed.observedAssignmentIds.includes(id))
          throw new Error("The trial has not confirmed this observation. Reload before retrying.")
        setData(confirmed)
        setNotice("Observation recorded for " + id + ". The trial has not established a business benefit.")
      } else {
        const result = await load()
        if (!current()) return
        setData(result)
      }
      setReview(null)
      setSelected("")
    } catch (cause) {
      if (current()) {
        if (action === "read") { setData(null); setSelected(""); setReview(null) }
        setError(userMessage(cause, "The evaluator record could not be confirmed. Reload to check the outcome."))
      }
    } finally {
      lock.current = false
      if (current()) setBusy(false)
    }
  }

  if (!scope.allowed) return null
  return <details className="ct-record-controls">
    <summary>Record an independent trial observation</summary>
    <p>Only the assigned evaluator can read these units. Leave unknown time and service outcomes blank.</p>
    <label>Trial request reference<input value={requestId} disabled={busy} onChange={event => {
      setRequest(event.target.value.trim()); setReview(null); setSelected(""); setData(null); setError(""); setNotice("")
    }} /></label>
    <button type="button" disabled={busy || !uuid.safeParse(requestId).success} onClick={() => void run("read")}>Read assigned trial</button>
    {error && <p role="alert">{error}</p>}
    {notice && <p role="status">{notice}</p>}
    {data && <label>Unrecorded units<select value={selected} disabled={busy || !!review} onChange={e => setSelected(e.target.value)}>
      <option value="">{available.length ? "Choose an assigned unit" : "No outstanding units"}</option>
      {available.map(({ body }) => <option key={body.assignmentId} value={body.assignmentId}>{body.arm} {body.unit.workId}</option>)}
    </select></label>}
    {data && item && <form key={selected} onSubmit={event => {
      event.preventDefault()
      try { setReview(prepare(data, item, new FormData(event.currentTarget))); setError("") }
      catch (failure) { setError(userMessage(failure, "Check the observation fields.")) }
    }}>
      <p><span className="ct-facts"><span>Assigned {new Date(item.body.assignedAt).toLocaleString()}</span><span>deadline {new Date(data.trial.body.originalDeadline).toLocaleString()}</span></span></p>
      <fieldset disabled={busy || !!review}>
        <label>Observed at (local time)<input required name="observedAt" type="datetime-local" step={1} /></label>
        <label>Evidence valid until (local time)<input required name="validUntil" type="datetime-local" step={1} /></label>
        <label>Elapsed seconds<input required name="elapsed" min={0} max={2000000000} type="number" /></label>
        <label>Human seconds<input name="human" min={0} max={2000000000} type="number" /></label>
        <label>Service retained<select name="service"><option value="">Unknown</option><option value="yes">Yes</option><option value="no">No</option></select></label>
        {item.body.arm === "TRANSFORMED" && <label>Recorded use key<input required name="useKey" maxLength={240} /></label>}
        <button type="submit">Review observation</button>
      </fieldset>
      {review && <>
        <p>Record the displayed values for Work {review.workId} as {review.sourceClass.toLowerCase()} evidence. A recorded outcome cannot be replaced.</p>
        <button type="button" disabled={busy} onClick={() => setReview(null)}>Edit</button>
        <button type="button" disabled={busy} onClick={() => void run("record")}>Confirm source and outcome</button>
      </>}
    </form>}
  </details>
}

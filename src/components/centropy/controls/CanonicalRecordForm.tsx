"use client"

import { ForecastFeedback } from "../pe/ForecastFeedback"
import { useLayoutEffect, useRef, useState, type ReactNode } from "react"
import Link from "next/link"
import { centropyDelete, centropyPost, centropyPut } from "@/components/centropy/lib/api"
import { RecordedFields, StructuredFields, schemaDefaults, type FieldSchema } from "./StructuredFields"
import { userMessage } from "../lib/user-message"
import { useWorkspaceOperation, useWorkspaceRecord } from "../shell/workspace-interaction"

export type HumanForm = { id: string; capabilityId: string; group: string; title: string; method: "POST" | "PUT" | "DELETE"; routePattern: string; pathFields: string[]; readOnly: boolean; humanOnly: boolean; operation: string | null; owner: string; schema: FieldSchema }
type Review = { body: Record<string, unknown>; path: string; pathValues: Record<string, string> }
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i

export function CanonicalRecordForm({ form, original, onBusy, initialValues = {}, fixedValues = {}, pathValues = {}, writable = true, validate, verify, renderReadback, onRecorded, draftScope }: { form: HumanForm; original?: Record<string, unknown>; onBusy?: (value: boolean) => void; initialValues?: Record<string, unknown>; fixedValues?: Record<string, unknown>; pathValues?: Record<string, string>; writable?: boolean; validate?: (body: Record<string, unknown>) => string | null; verify?: (response: unknown, body: Record<string, unknown>) => Promise<unknown>; renderReadback?: (phase: "accepted" | "verified", value: unknown, failed: boolean) => ReactNode; onRecorded: () => void; draftScope?: string }) {
  const identity = JSON.stringify([form.id, form.method, form.routePattern, initialValues, fixedValues, pathValues])
  const [draft, setDraft, completion] = useWorkspaceRecord(`${draftScope ?? "local"}:form`, identity, { kind: "session" }, () => ({
    body: { ...(schemaDefaults(form.schema, initialValues) as Record<string, unknown> ?? {}), ...initialValues, ...(form.operation ? { operation: form.operation } : {}) },
    paths: pathValues, review: null as Review | null, ack: false, idempotencyKey: crypto.randomUUID(), namedFacts: {} as Record<string, string>,
  }), Boolean(draftScope))
  const { body, paths, review, ack } = draft
  const forecast = (body as Record<string, unknown>).forecast
  const operation = useWorkspaceOperation(`${draftScope ?? "local"}:record`, identity, { kind: "session" }, Boolean(draftScope))
  const busy = Boolean(operation.pending)
  useLayoutEffect(() => {
    if (!writable && (ack || review)) setDraft(previous => ({ ...previous, review: null, ack: false }))
  }, [ack, review, setDraft, writable])
  const [error, setError] = useState<string | null>(null)
  const [observed, setObserved] = useState<unknown>(null)
  const [verification, setVerification] = useState<"accepted" | "verified" | null>(null)
  const element = useRef<HTMLFormElement>(null)
  const omit = [...(form.operation ? ["operation"] : []), ...Object.keys(fixedValues), ...(form.schema.properties?.actionType?.const ? ["actionType"] : []), ...(form.schema.properties?.idempotencyKey ? ["idempotencyKey"] : [])]
  function edit(next: Record<string, unknown>) { setDraft(previous => ({ ...previous, body: next, review: null, ack: false, idempotencyKey: crypto.randomUUID() })); setObserved(null); setVerification(null) }
  function prepare() {
    if (!element.current?.reportValidity() || !writable || busy) return
    if (form.pathFields.some((key) => !paths[key] || (key !== "ref" && key !== "key" && !UUID.test(paths[key])))) { setError("Select an exact recorded reference before proceeding."); return }
    const path = form.routePattern.replaceAll(/:([A-Za-z]+)/g, (_, key: string) => encodeURIComponent(paths[key]))
    const next = original ?? { ...body, ...fixedValues, ...(form.schema.properties?.idempotencyKey ? { idempotencyKey: draft.idempotencyKey } : {}) }
    const blocker = validate?.(next)
    if (blocker) { setError(blocker); return }
    setVerification(null); setObserved(null)
    setDraft(previous => ({ ...previous, review: { body: next, path, pathValues: { ...paths } }, ack: false })); setError(null)
  }
  async function record() {
    if (!review || (!form.readOnly && !ack) || !writable || busy) return
    const request = operation.begin(draft.idempotencyKey)
    if (!request) return
    setError(null); setObserved(null); setVerification(null)
    const submitted = completion.capture()
    onBusy?.(true)
    try {
      const result = form.method === "DELETE" ? await centropyDelete(review.path, review.body) : form.method === "PUT" ? await centropyPut(review.path, review.body) : await centropyPost(review.path, review.body)
      setObserved(result); setVerification("accepted")
      if (verify) { const readback = await verify(result, review.body); setObserved(readback); setVerification("verified") }
      completion.complete(submitted, previous => ({ ...previous, review: null, ack: false })); onRecorded()
    } catch (cause) { setError(`${userMessage(cause, "The operation could not be confirmed.")} Refresh its record before retrying.`); onRecorded() }
    finally { operation.finish(request); onBusy?.(false) }
  }
  return <section className="ct-record-form" aria-label={form.title} data-workspace-control={draftScope ? `record:${draftScope}:${identity}` : undefined}>
    {form.humanOnly ? <p>Only you can confirm this decision.</p> : null}
    <form ref={element} onSubmit={(e) => { e.preventDefault(); prepare() }}>
      <fieldset disabled={busy || !writable} style={{ border: 0, padding: 0, margin: 0, minWidth: 0 }}>
      {form.pathFields.map((key) => <label className="ct-record-field__scalar" key={key}>{key === "id" ? "Exact record reference" : `${key.replace(/([a-z])([A-Z])/g, "$1 $2")} reference`}<input data-workspace-field={`path:${key}`} required value={paths[key] ?? ""} readOnly={Boolean(pathValues[key])} onChange={(e) => { setObserved(null); setVerification(null); setError(null); setDraft(previous => ({ ...previous, paths: { ...previous.paths, [key]: e.target.value.trim() }, review: null, ack: false, idempotencyKey: crypto.randomUUID() })) }} /></label>)}
      {Object.keys(fixedValues).length ? <RecordedFields value={fixedValues} /> : null}
      {original ? <p>The original fields are locked. Review the complete record before submitting it.</p> : <StructuredFields schema={form.schema} value={body} set={edit} omit={omit} namedFacts={draft.namedFacts} onNamedFact={(name, value) => setDraft(previous => ({ ...previous, namedFacts: { ...previous.namedFacts, [name]: value } }))} />}
      {form.routePattern === "private-equity/ic/cases/:id/finalize" && forecast && typeof forecast === "object"
        ? <ForecastFeedback forecast={forecast as Record<string, unknown>} /> : null}
      {!review ? <button data-workspace-field={draftScope ? "prepare" : undefined} className="ct-record-primary" type="submit" disabled={!writable || busy}>{form.readOnly ? "Review query" : "Review record change"}</button> : null}
      </fieldset>
    </form>
    {review ? <div className="ct-record-review"><strong>{form.readOnly ? "Exact query" : "Exact change for your review"}</strong>{Object.keys(review.pathValues).length ? <RecordedFields value={review.pathValues} /> : null}{original ? <pre style={{ whiteSpace: "pre-wrap", overflowWrap: "anywhere", maxHeight: "24rem", overflowY: "auto" }}>{JSON.stringify(original, null, 2)}</pre> : <RecordedFields value={Object.fromEntries(Object.entries(review.body).filter(([key]) => key !== "idempotencyKey"))} />}{!form.readOnly ? <label className="ct-record-field__include"><input data-workspace-field="ack" type="checkbox" checked={ack} onChange={(e) => setDraft(previous => ({ ...previous, ack: e.target.checked }))} /> I reviewed this exact record change.</label> : null}<div><button data-workspace-field="cancel" type="button" disabled={busy} onClick={() => setDraft(previous => ({ ...previous, review: null, ack: false }))}>Cancel</button><button data-workspace-field="record" className="ct-record-primary" type="button" disabled={busy || !writable || (!form.readOnly && !ack)} onClick={() => void record()}>{busy ? (form.readOnly ? "Reading…" : "Recording…") : form.readOnly ? "Read canonical result" : "Record reviewed change"}</button></div></div> : null}
    {!writable ? <p role="status">Refresh the record before making a change.</p> : null}
    {error ? <p role="alert" className="ct-record-error">{error}</p> : null}
    {verification ? <div className="ct-record-result" role="status">{renderReadback?.(verification, observed, Boolean(error)) ?? <><strong>{verification === "verified" ? "Canonical readback verified" : form.readOnly ? "Canonical query returned" : "Owning API accepted the change"}</strong>{observed && typeof observed === "object" && "threadId" in observed && typeof observed.threadId === "string" && UUID.test(observed.threadId) ? <p><Link href={`/centropy/investigations/${observed.threadId}`}>Open this decision in its Investigation</Link></p> : null}<RecordedFields value={observed} /></>}</div> : null}
  </section>
}

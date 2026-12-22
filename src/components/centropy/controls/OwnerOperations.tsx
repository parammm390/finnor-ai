"use client"

import { useRef, useState } from "react"
import areas from "@/lib/centropy/owner-forms.generated.json"
import { usePrivateRequestScope } from "../lib/use-private-request-scope"
import type { PeWorldRootRef } from "../pe/contracts"
import { CanonicalRecordForm, type HumanForm } from "./CanonicalRecordForm"
import { OwnerResult } from "./OwnerResult"
import { inputProblem } from "./owner-input"
import { readOriginal } from "./original-record"

type Task = HumanForm & { sealed: boolean }
type Area = { group: string; guidance: string; forms: Task[] }
type Selection = { workId?: string; root?: PeWorldRootRef }
const catalogue = areas as unknown as Area[]

function TaskForm({ task, selection, busy, onBusy }: {
  task: Task; selection: Selection; busy: boolean; onBusy: (busy: boolean) => void
}) {
  const fixedValues = Object.fromEntries(Object.entries(selection).filter(([field, value]) =>
    value && task.schema.properties?.[field]))
  const [original, setOriginal] = useState<Record<string, unknown>>()
  const [error, setError] = useState<string | null>(null)
  const generation = useRef(0)
  async function load(file?: File) {
    const attempt = ++generation.current
    setOriginal(undefined)
    setError(null)
    if (!file) return
    try {
      const record = await readOriginal(file, task.schema, fixedValues)
      if (attempt === generation.current) setOriginal(record)
    } catch (cause) {
      if (attempt === generation.current) setError(cause instanceof Error ? cause.message : "This record could not be opened.")
    }
  }
  return <>
    {task.sealed && <>
      <p>Use the original JSON record from the issuing service. The service checks its authority when submitted. Opening the file sends nothing.</p>
      <label>Original record for {task.title}<input disabled={busy} type="file" accept=".json,application/json"
        onChange={event => void load(event.target.files?.[0])} /></label>
      {error && <p role="alert">{error}</p>}
    </>}
    {(!task.sealed || original) && <CanonicalRecordForm key={generation.current} form={task} original={original}
      renderReadback={(_, value) => <OwnerResult route={task.routePattern} value={value} readOnly={task.readOnly} />}
      fixedValues={fixedValues} validate={value => inputProblem(task.schema, value)} onBusy={onBusy} onRecorded={() => {}} />}
  </>
}

function Records({ selection }: { selection: Selection }) {
  const [group, setGroup] = useState(catalogue[0].group)
  const [chosen, setChosen] = useState("")
  const [busy, setBusy] = useState(false)
  const area = catalogue.find(a => a.group === group)!
  const task = area.forms.find(f => f.id === chosen) ?? area.forms[0]
  const reads = area.forms.filter(f => f.readOnly)
  const changes = area.forms.filter(f => !f.readOnly)
  return <section className="ct-record-controls" aria-label="Owner operations">
    <div className="ct-human-controls">
      <label>Record area<select disabled={busy} value={group} onChange={event => { setGroup(event.target.value); setChosen("") }}>
        {catalogue.map(item => <option key={item.group}>{item.group}</option>)}
      </select></label>
      <label>Task<select disabled={busy} value={task.id} onChange={event => setChosen(event.target.value)}>
        {[{ name: "Inspect records", options: reads }, { name: "Review a change", options: changes }]
          .map(({ name, options }) => options.length ? <optgroup key={name} label={name}>{options.map(item =>
            <option key={item.id} value={item.id}>{item.title}</option>)}</optgroup> : null)}
      </select></label>
      <p>{area.guidance}</p>
      {!task.readOnly && <p>Submitting can change records or start execution. Check the returned status before taking further action.</p>}
      <TaskForm key={task.id} task={task} selection={selection} busy={busy} onBusy={setBusy} />
    </div>
  </section>
}

export default function OwnerOperations(selection: Selection) {
  const scope = usePrivateRequestScope(JSON.stringify(selection))
  return scope.allowed ? <Records key={scope.key} selection={selection} /> : <p>Owner access is required.</p>
}

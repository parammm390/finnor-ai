"use client"

import { useId, type ReactNode } from "react"
import catalogue from "@/lib/centropy/human-forms.generated.json"
import { CanonicalRecordForm, type HumanForm } from "./CanonicalRecordForm"
import { useWorkspaceRecord } from "../shell/workspace-interaction"

const forms = catalogue.forms as unknown as HumanForm[]
export const GROUP_NAMES: Record<string, string> = { "institutional-records": "Institutional records", "committee-records": "Committee record", "committee-configuration": "Committee membership", microsoft: "Microsoft 365", connections: "Provider connections", workforce: "Specialist profiles", "operating-profile": "Operating profile", preferences: "My preferences", "workflow-controls": "Workflow controls", "work-controls": "Work responsibility", "memory-corrections": "Recorded answer corrections", "reconciliation-controls": "Effect reconciliation", "computer-controls": "Computer execution", "closing-waivers": "Closing condition waiver", "closing-verification": "Closing item verification", autonomy: "Autonomy grants", "model-records": "Model records" }

export function HumanControlDesk({ groups, routePatterns, context = {}, fixedFields = [], paths = {}, writable = true, eligibility, validate, verify, verificationRoutes, renderReadback, onRecorded, draftScope }: { groups: string[]; routePatterns?: string[]; context?: Record<string, unknown>; fixedFields?: string[]; paths?: Record<string, string>; writable?: boolean; eligibility?: (form: HumanForm) => string[]; validate?: (body: Record<string, unknown>) => string | null; verify?: (form: HumanForm, response: unknown, body: Record<string, unknown>) => Promise<unknown>; verificationRoutes?: string[]; renderReadback?: (form: HumanForm, phase: "accepted" | "verified", value: unknown, failed: boolean) => ReactNode; onRecorded: () => void; draftScope?: string }) {
  const id = useId()
  const [selection, setSelection] = useWorkspaceRecord(`${draftScope ?? id}:selection`, JSON.stringify([groups, routePatterns, context, fixedFields, paths]),
    { kind: "session" }, () => ({ group: groups[0], choice: "" }), Boolean(draftScope))
  const { group, choice } = selection
  const available = forms.filter((form) => groups.includes(form.group) && form.group === group && (!routePatterns || routePatterns.includes(form.routePattern))).sort((a, b) => Number(a.method === "DELETE") - Number(b.method === "DELETE"))
  const selected = available.find(form => form.id === choice)
    ?? available.find(form => form.routePattern === "workforce/profiles") ?? available[0]
  const blockers = selected ? eligibility?.(selected) ?? [] : []
  const initial = selected ? Object.fromEntries(Object.entries(context).filter(([key]) => selected.schema.properties?.[key])) : {}
  const fixed = Object.fromEntries(Object.entries(initial).filter(([key]) => fixedFields.includes(key)))
  const selectedPaths = selected ? Object.fromEntries(Object.entries(paths).filter(([key]) => selected.pathFields.includes(key))) : {}
  return <div className="ct-human-controls" data-workspace-control={draftScope ? `${draftScope}:selection` : undefined}>
    {groups.length > 1 ? <label htmlFor={`${id}-group`}>Record area<select data-workspace-field="group" id={`${id}-group`} value={group} onChange={(e) => setSelection({ group: e.target.value, choice: "" })}>{groups.map((key) => <option key={key} value={key}>{GROUP_NAMES[key] ?? key}</option>)}</select></label> : null}
    {available.length ? <label htmlFor={`${id}-operation`}>Record operation<select data-workspace-field="operation" id={`${id}-operation`} value={selected?.id ?? ""} onChange={(e) => setSelection(previous => ({ ...previous, choice: e.target.value }))}>{available.map((form) => <option key={form.id} value={form.id}>{form.routePattern === "workforce/participants" ? "Add a participant"
      : form.routePattern === "workforce/participants/:id" ? "Update a participant" : form.title}</option>)}</select></label> : null}
    {blockers.length ? <div role="status"><strong>This operation is currently blocked.</strong><ul>{blockers.map((blocker) => <li key={blocker}>{blocker.replaceAll("_", " ")}</li>)}</ul></div> : null}
    {selected ? <CanonicalRecordForm key={`${selected.id}:${JSON.stringify(initial)}:${JSON.stringify(selectedPaths)}`} draftScope={draftScope} form={selected} initialValues={initial} fixedValues={fixed} pathValues={selectedPaths} writable={writable && !blockers.length} validate={validate} verify={verify && (!verificationRoutes || verificationRoutes.includes(selected.routePattern)) ? (response, body) => verify(selected, response, body) : undefined} renderReadback={renderReadback ? (phase, value, failed) => renderReadback(selected, phase, value, failed) : undefined} onRecorded={onRecorded} /> : null}
  </div>
}

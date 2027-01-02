import { useEffect, useState } from "react"
import type { z } from "zod"
import type { ReportingPerimeter } from "../../../../finnor-os/packages/shared-types/src/mission-ports"
import { centropyGet, centropyPost } from "../lib/api"
import { userMessage } from "../lib/user-message"

type Scope = z.infer<typeof ReportingPerimeter>
type Snapshot = {
  companies: { id: string; name: string }[]
  revision: number
  editable: boolean
  scope: Scope | null
  ownershipNote: string
  consolidationNote: string
}

export function MandateScope({ workId, onChanged }: { workId: string; onChanged?: () => void }) {
  const [snapshot, setSnapshot] = useState<Snapshot | null>(null)
  const [choices, setChoices] = useState<Record<string, "include" | "exclude">>({})
  const [basis, setBasis] = useState("")
  const [error, setError] = useState("")
  const [reload, setReload] = useState(0)
  const [saving, setSaving] = useState(false)
  const [saved, setSaved] = useState(false)
  useEffect(() => {
    const controller = new AbortController()
    void centropyGet<Snapshot>(`works/${workId}/mandate-scope`, undefined, controller.signal).then(result => {
      if (controller.signal.aborted) return
      setSnapshot(result)
      setChoices(Object.fromEntries([
        ...(result.scope?.includedEntityIds ?? []).map(id => [id, "include" as const]),
        ...(result.scope?.excludedEntityIds ?? []).map(id => [id, "exclude" as const]),
      ]))
      setBasis(result.scope?.consolidationBasis ?? "")
    }, cause => { if (!controller.signal.aborted) setError(userMessage(cause, "Could not load companies.")) })
    return () => controller.abort()
  }, [workId, reload])

  const included = snapshot?.companies.filter(company => choices[company.id] === "include") ?? []
  const excluded = snapshot?.companies.filter(company => choices[company.id] === "exclude") ?? []
  async function save() {
    if (!snapshot?.editable || saving || !included.length) return
    setSaving(true)
    setError("")
    setSaved(false)
    try {
      const result = await centropyPost<{ revision: number; scope: Scope }>(`works/${workId}/mandate-scope`, {
        includedEntityIds: included.map(company => company.id),
        excludedEntityIds: excluded.map(company => company.id),
        ...(basis.trim() && { consolidationBasis: basis.trim() }),
        expectedRevision: snapshot.revision,
      })
      setSnapshot({ ...snapshot, ...result })
      setSaved(true)
      onChanged?.()
    } catch (cause) { setError(userMessage(cause, "Could not save company scope.")) }
    finally { setSaving(false) }
  }

  return <section className="ct-mandate-card" aria-label="Company scope">
    <h3>Which companies count toward this target?</h3>
    {error && <p role="alert">{error}{" "}
      <button type="button" disabled={saving} onClick={() => {
        setError(""); setSnapshot(null); setSaved(false); setReload(n => n + 1)
      }}>Reload companies</button></p>}
    {!snapshot && !error && <p role="status">Loading companies you can access…</p>}
    {snapshot && <>
      <p>{snapshot.ownershipNote}</p>
      <p>{snapshot.consolidationNote}</p>
      {!snapshot.companies.length ? <p>No eligible companies are visible. <a href="?settings=connections">Open connections</a>, or ask your workspace administrator for access.</p>
        : <form onSubmit={event => { event.preventDefault(); void save() }}>
          <fieldset disabled={!snapshot.editable || saving}>
            <legend>Companies you can include</legend>
            {snapshot.companies.map(company => <label className="ct-mandate-scope__company" key={company.id}>
              <span>{company.name}</span>
              <select value={choices[company.id] ?? ""} onChange={event => {
                const choice = event.target.value
                setSaved(false)
                setChoices(previous => {
                  const updated = { ...previous }
                  if (choice === "include" || choice === "exclude") updated[company.id] = choice
                  else delete updated[company.id]
                  return updated
                })
              }}>
                <option value="">Not selected</option><option value="include">Include</option><option value="exclude">Exclude</option>
              </select>
            </label>)}
            <label className="ct-mandate-scope__company"><span>Consolidation basis (optional)</span>
              <input value={basis} maxLength={256} placeholder="e.g. Standalone" onChange={event => { setBasis(event.target.value); setSaved(false) }} />
            </label>
          </fieldset>
          <p aria-live="polite"><strong>Scope preview</strong> · {included.length ? included.map(company => company.name).join(", ") : "No companies included"}
            {excluded.length > 0 && <> · Excluding {excluded.map(company => company.name).join(", ")}</>}
            {basis.trim() && <> · {basis.trim()}</>}
          </p>
          {snapshot.editable && <button type="submit" disabled={!included.length || saving}>{saving ? "Saving…" : "Save company scope"}</button>}
          {saved && <p role="status">Company scope saved. Profit still requires independent financial evidence.</p>}
        </form>}
    </>}
  </section>
}

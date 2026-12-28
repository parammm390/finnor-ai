"use client"

import { useEffect, useRef, useState } from "react"
import { centropyGet } from "@/components/centropy/lib/api"
import { CalendarSources } from "./CalendarSources"
import { NangoConnectionDesk } from "../canvas/NangoConnectionDesk"
import { defaults, type BrowserSettings } from "./browser-preferences"
import { GROUP_NAMES, HumanControlDesk } from "./HumanControlDesk"
import { RecordedFields } from "./StructuredFields"
import { userMessage } from "../lib/user-message"
import { changeView, settingsAreas, type SettingsArea } from "../shell/workspace-view"
import { useWorkspaceInteraction, useWorkspaceRecord, useWorkspaceSettlements } from "../shell/workspace-interaction"

const sections: Record<SettingsArea, string> = {
  preferences: "Change how you read and send messages on this browser.",
  connections: "Check available apps, permissions and sync history.",
  microsoft: "Manage Microsoft 365 sources and their access.",
  workforce: "Review which specialists are enabled and what they can take on.",
  "operating-profile": "Choose how FINNOR works with your team.",
  "committee-configuration": "Manage who participates in committee decisions.",
  autonomy: "Review which actions FINNOR can take on your behalf.",
}
const choices = [
  ["text", "Message size", [["standard", "Standard"], ["large", "Large"], ["larger", "Larger"]]],
  ["width", "Chat width", [["focused", "Focused"], ["wide", "Wide"]]],
  ["motion", "Bot motion", [["system", "System"], ["reduced", "Paused"]]],
  ["send", "Send with", [["enter", "Enter"], ["modified", "⌘ / Ctrl + Enter"]]],
] as const

function ReadingPreferences({ browser }: { browser: BrowserSettings }) {
  return <section className="ct-reading" aria-label="This browser">
    {choices.map(([key, title, options]) => <fieldset key={key}>
      <legend>{title}</legend>
      <div>{options.map(([value, label]) => <label key={value}>
        <input type="radio" name={key} value={value} checked={browser.value[key] === value}
          onChange={() => browser.update({ ...browser.value, [key]: value })} /><span>{label}</span>
      </label>)}</div>
    </fieldset>)}
    <footer><small role="status">{browser.persisted ? "Saved on this browser" : "Storage is unavailable. Changes last until you reload."}</small>
      <button type="button" onClick={() => browser.update(defaults)}>Reset browser preferences</button></footer>
  </section>
}

export function SettingsDialog({ browser, initialArea, area: selectedArea, onClose, onChanged }: {
  browser: BrowserSettings; initialArea?: SettingsArea; area?: SettingsArea; onClose: () => void; onChanged: () => void
}) {
  const [savedArea, saveArea] = useWorkspaceRecord("settings:area", "settings", { kind: "session" }, () => initialArea ?? "preferences")
  const area = selectedArea ?? savedArea
  function setArea(value: string) {
    const settings = settingsAreas.find(item => item === value)
    if (!settings) return
    if (selectedArea) changeView({ settings }, "replace")
    else saveArea(settings)
  }
  const dialog = useRef<HTMLDialogElement>(null)
  const [preferences, setPreferences] = useState<Record<string, unknown> | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [revision, setRevision] = useState(0)
  const interaction = useWorkspaceInteraction()
  const settledWrites = useWorkspaceSettlements("settings:record", onChanged)
  const [view, setView] = useWorkspaceRecord("settings:view", "settings", { kind: "session" }, () => ({ preferencesOpen: false }))
  useEffect(() => {
    const previous = document.activeElement as HTMLElement | null
    const current = dialog.current
    current?.showModal()
    interaction.restoreFocus(current)
    return () => { current?.close(); previous?.focus() }
  }, [interaction])
  useEffect(() => {
    let active = true
    void centropyGet<{ prefs: Record<string, unknown> }>("user-prefs").then((result) => { if (active) { setPreferences(result.prefs); setError(null) } }).catch((cause) => { if (active) setError(userMessage(cause, "Preferences are unavailable")) })
    return () => { active = false }
  }, [revision, settledWrites])
  return <dialog ref={dialog} className="ct-settings" data-workspace-control="settings-dialog" aria-labelledby="ct-settings-title" onCancel={(e) => { e.preventDefault(); onClose() }}>
    <header><div><h2 id="ct-settings-title">Settings</h2></div><button data-workspace-field="close" type="button" aria-label="Close Settings" onClick={onClose}>×</button></header>
    <div className="ct-settings__layout">
      <nav aria-label="Settings sections">{settingsAreas.map(key => <button key={key} type="button" title={sections[key]} aria-current={key === area ? "page" : undefined} onClick={() => setArea(key)}>{GROUP_NAMES[key]}</button>)}</nav>
      <section className="ct-settings__body">
        <select title={sections[area]} data-workspace-field="group" aria-label="Record area" value={area} onChange={e => setArea(e.target.value)}>
          {settingsAreas.map(key => <option key={key} value={key}>{GROUP_NAMES[key]}</option>)}
        </select>
        {area === "preferences" && <ReadingPreferences browser={browser} />}
        {area === "connections" && <><CalendarSources /><NangoConnectionDesk /></>}
        <h3>{area === "preferences" ? "Account preferences" : "Review a change"}</h3>
        {area === "preferences" && error ? <p role="alert">{error}</p> : null}
    <HumanControlDesk key={area} draftScope="settings" groups={[area]} verificationRoutes={["user-prefs", "outcome-packs/control"]} verify={async (form, _result, body) => {
      if (form.routePattern === "outcome-packs/control") {
        const catalog = await centropyGet<{ packs: Array<{ definition: { id: string }; setting: { enabled: boolean; reason?: string } }> }>("outcome-packs")
        const pack = catalog.packs.find((entry) => entry.definition.id === body.packId)
        if (!pack || pack.setting.enabled !== body.enabled || pack.setting.reason !== body.reason) throw new Error("The mission setting did not match the exact reviewed change.")
        return pack
      }
      const read = await centropyGet<{ prefs: Record<string, unknown> }>("user-prefs")
      if (form.method === "PUT" && Object.entries(body).some(([key, value]) => JSON.stringify(read.prefs[key]) !== JSON.stringify(value))) throw new Error("The saved preferences differ from the reviewed change.")
      return read
    }} onRecorded={() => { setRevision((value) => value + 1) }} />
    {area === "preferences" && preferences ? <details className="ct-settings-current" open={view.preferencesOpen} onToggle={event => { const open = event.currentTarget.open; if (open !== view.preferencesOpen) setView({ preferencesOpen: open }) }}><summary data-workspace-field="preferences">Inspect my recorded preferences</summary><RecordedFields value={preferences} /></details> : null}
      </section>
    </div>
  </dialog>
}

"use client"

import Link from "next/link"
import { ArrowLeft, ArrowRight, ChevronDown, Globe2, Pencil, SlidersHorizontal } from "lucide-react"
import { useEffect, useState, type CSSProperties, type ReactNode } from "react"
import { BotSwarm, type SwarmProps } from "./BotSwarm"
import { BotEditor } from "./BotEditor"
import { BotAvatar } from "./BotAvatar"
import { BotConversations } from "./BotConversations"
import { botCasings, botFinishes, botScale, bots, type BotAppearance, type BotFinish, type BotProfile } from "./bot-profiles"
import "./bots.css"
import "./swarm.css"

type Appearances = Partial<Record<BotProfile["packId"], BotAppearance>>
const preferenceKey = "centropy:bot-appearance"

export function useBotAppearance(paused: boolean, setPaused: (paused: boolean) => void) {
  const [choices, setChoices] = useState<Appearances>({})
  useEffect(() => {
    try {
      const value: unknown = JSON.parse(window.localStorage.getItem(preferenceKey) ?? "{}")
      if (!value || typeof value !== "object") return
      const next: Appearances = {}
      for (const { packId } of bots) {
        const entry: unknown = Object.getOwnPropertyDescriptor(value, packId)?.value
        if (!entry || typeof entry !== "object" || !("casing" in entry) || !("finish" in entry)) continue
        const casing = botCasings.find(option => option === entry.casing)
        const finish = Object.keys(botFinishes).find(option => option === entry.finish) as BotFinish | undefined
        if (casing && finish) next[packId] = { casing, finish }
      }
      setChoices(next)
    } catch { /* Cosmetic settings are optional. */ }
  }, [])
  function update(profile: BotProfile, value: BotAppearance) {
    const next = { ...choices, [profile.packId]: value }
    setChoices(next)
    try { window.localStorage.setItem(preferenceKey, JSON.stringify(next)) } catch { /* The current preview remains usable. */ }
  }
  return {
    appearance: (profile: BotProfile) => profile.saved ? profile.appearance : choices[profile.packId] ?? profile.appearance,
    update, paused, setPaused,
  }
}
export type BotAppearanceControls = ReturnType<typeof useBotAppearance>

export function botTint(appearance: BotAppearance): CSSProperties {
  return { "--ct-bot-tint": botFinishes[appearance.finish] } as CSSProperties
}

export function BotDirectory({
  selected, hrefFor, homeHref, dealLabel, appearance, onOpen, onExample, onChooseDeal, hasDeal,
  composer, mission, drafts, directory, setup, fleet, missing,
}: SwarmProps & {
  selected: BotProfile | null
  missing: boolean
  homeHref: string
  dealLabel: string | null
  setup: boolean
  onExample: () => void
  onChooseDeal: () => void
  hasDeal: boolean
  composer: ReactNode
  mission: ReactNode
}) {
  const [editing, setEditing] = useState<string | null>(null)
  if (!selected) return <main className="ct-bots-page" data-motion={appearance.paused ? "paused" : undefined} aria-labelledby="ct-bots-title">
    <BotSwarm appearance={appearance} fleet={fleet} directory={directory} hrefFor={hrefFor} drafts={drafts} onOpen={onOpen}
      missing={missing} />
  </main>
  const look = appearance.appearance(selected)
  return <main key={selected.slug} className="ct-bots-page" data-selected="true" data-motion={appearance.paused ? "paused" : undefined} aria-labelledby="ct-bot-profile-title">
    <div className="ct-bots-page__content">
      <header className="ct-bots-page__header">
        <Link className="ct-workspace-action" href={homeHref}><ArrowLeft size={15} aria-hidden />All bots</Link>
        {selected.saved && <button className="ct-workspace-action" onClick={() => setEditing(selected.slug)} type="button"><Pencil size={15} aria-hidden /> Edit bot</button>}
      </header>
      <div className="ct-bot-profile" style={botTint(look)}>
        <section className="ct-bot-profile__main" aria-labelledby="ct-bot-profile-title">
          {setup ? <div className="ct-swarm-setup">
            <BotAvatar profile={selected} appearance={look} mode="stage" paused={appearance.paused} />
            <div><h2 id="ct-bot-profile-title">Set up {selected.name}</h2>
            <p>{selected.responsibility}</p>
            <div className="ct-swarm-setup__actions">{hasDeal && <button type="button" className="ct-workspace-action" onClick={onChooseDeal}><Globe2 size={15} aria-hidden /> {dealLabel} · Change deal</button>}
            <Link className="ct-workspace-action" href={hrefFor(selected)}>Open bot <ArrowRight size={15} aria-hidden /></Link></div></div>
          </div> : <div className="ct-bot-profile__console">
            <div className="ct-bot-profile__identity">
              <div className="ct-bot-profile__intro" key={selected.slug}>
                <h2 id="ct-bot-profile-title">{selected.name}</h2>
                <p>{selected.saved ? "Review your instructions below. You can change them for this conversation." : selected.responsibility}</p>
                <button className="ct-workspace-action" type="button" onClick={onExample}>{selected.saved ? "Insert instructions" : "Try a prompt"} <ArrowRight size={15} aria-hidden /></button>
              </div>
              <div style={{ width: botScale(selected) * 85 + "%", justifySelf: "center" }}><BotAvatar profile={selected} appearance={look} mode="stage" paused={appearance.paused} /></div>
            </div>
            <p>Messages can start individual tasks. To run this Bot’s mission, select a deal and use the mission controls below.</p>
            <div className="ct-bot-profile__draft">{composer}</div>
          </div>}
          {hasDeal ? mission : <button type="button" className="ct-bot-profile__deal ct-workspace-action" onClick={onChooseDeal}><Globe2 size={16} aria-hidden /> {setup ? "Choose a deal to review the mission" : "Choose a deal for a mission"} <ArrowRight size={14} aria-hidden /></button>}
          {!selected.saved && <details className="ct-bot-appearance" key={selected.slug}>
            <summary><SlidersHorizontal size={15} aria-hidden /> Appearance <ChevronDown size={14} aria-hidden /></summary>
            <div className="ct-bot-appearance__controls">
              <fieldset><legend>Casing</legend><div className="ct-bot-appearance__casings">{botCasings.map(casing => <label key={casing}>
                <input type="radio" name="centropy-bot-casing" value={casing} checked={look.casing === casing}
                  onChange={() => appearance.update(selected, { ...look, casing })} />
                <BotAvatar profile={selected} appearance={{ casing, finish: look.finish }} />
                <span>{casing}</span>
              </label>)}</div></fieldset>
              <fieldset><legend>Finish</legend><div className="ct-bot-appearance__finishes">{Object.entries(botFinishes).map(([finish, color]) => <label key={finish} title={finish}>
                <input type="radio" name="centropy-bot-finish" value={finish} aria-label={finish} checked={look.finish === finish}
                  onChange={() => appearance.update(selected, { ...look, finish: finish as BotFinish })} />
                <i style={{ backgroundColor: color }} aria-hidden />
              </label>)}</div></fieldset>
            </div>
            <button type="button" className="ct-workspace-action" onClick={() => appearance.update(selected, selected.appearance)}>Reset appearance</button>
          </details>}
        </section>
        <BotConversations key={selected.slug} profile={selected} onOpen={onOpen} drafts={drafts} initialThreads={directory.threads} withAttention />
      </div>
      {editing === selected.slug && <BotEditor choice={{ profile: selected }} fleet={fleet} paused={appearance.paused}
        onClose={() => setEditing(null)} onSaved={() => setEditing(null)} />}
    </div>
  </main>
}

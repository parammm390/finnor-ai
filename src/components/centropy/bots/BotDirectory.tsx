"use client"

import Link from "next/link"
import { ArrowLeft, ArrowRight, ChevronDown, Globe2, LayoutGrid, MessageSquare, Orbit, Pause, Play, SlidersHorizontal } from "lucide-react"
import { useEffect, useRef, useState, type CSSProperties, type ReactNode } from "react"
import { BotSwarm, type SwarmProps } from "./BotSwarm"
import { InstallCentropy } from "./InstallCentropy"
import { BotAvatar } from "./BotAvatar"
import { BotConversations } from "./BotConversations"
import { botCasings, botFinishes, bots, type BotAppearance, type BotFinish, type BotProfile } from "./bot-profiles"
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
    appearance: (profile: BotProfile) => choices[profile.packId] ?? profile.appearance,
    update, paused, setPaused,
  }
}
export type BotAppearanceControls = ReturnType<typeof useBotAppearance>

export function botTint(appearance: BotAppearance): CSSProperties {
  return { "--ct-bot-tint": botFinishes[appearance.finish] } as CSSProperties
}

export function BotShelf({ appearance, hrefFor }: { appearance: BotAppearanceControls; hrefFor: (profile: BotProfile) => string }) {
  return <section className="ct-bot-shelf" aria-labelledby="ct-bot-shelf">
    <header><h2 id="ct-bot-shelf">Bots</h2><Link href="/centropy/bots">View all bots <ArrowRight size={14} aria-hidden /></Link></header>
    <ul>{bots.map(profile => {
      const look = appearance.appearance(profile)
      return <li key={profile.packId}><Link href={hrefFor(profile)} title={profile.responsibility} style={botTint(look)}>
        <BotAvatar profile={profile} appearance={look} mode="tile" paused={appearance.paused} />
        <span><strong>{profile.name}</strong></span>
        <ArrowRight size={13} aria-hidden />
      </Link></li>
    })}</ul>
  </section>
}

export function BotDirectory({
  selected, hrefFor, homeHref, dealLabel, appearance, onOpen, onExample, onChooseDeal, hasDeal, composer, mission, drafts, directory, setup,
}: SwarmProps & {
  selected: BotProfile | null
  homeHref: string
  dealLabel: string | null
  setup: boolean
  onExample: () => void
  onChooseDeal: () => void
  hasDeal: boolean
  composer: ReactNode
  mission: ReactNode
}) {
  const [grid, setGrid] = useState(false)
  const swarm = !selected && !grid
  const { threads } = directory
  const look = selected && appearance.appearance(selected)
  const nextSelection = useRef<string | null>(null)
  const page = useRef<HTMLElement>(null)
  const slug = selected?.slug
  useEffect(() => {
    if (!slug || nextSelection.current !== slug) return
    nextSelection.current = null
    page.current?.scrollTo({ top: 0, behavior: "instant" })
  }, [slug])
  return <main ref={page} className="ct-bots-page" data-swarm={swarm || undefined} data-selected={selected ? "true" : undefined} data-motion={appearance.paused ? "paused" : undefined} aria-labelledby="ct-bots-title">
    <div className="ct-bots-page__content">
      <header className="ct-bots-page__header">
        <h1 id="ct-bots-title">Bots</h1>
        {selected ? <Link className="ct-workspace-action" href={homeHref} onNavigate={() => setGrid(false)}>
          <ArrowLeft size={15} aria-hidden />Swarm
        </Link> : <div role="group" aria-label="Bot view" className="ct-swarm-switch">
          <button type="button" aria-pressed={!grid} onClick={() => setGrid(false)}><Orbit size={15} aria-hidden />Swarm</button>
          <button type="button" aria-pressed={grid} onClick={() => setGrid(true)}><LayoutGrid size={15} aria-hidden />Directory</button>
        </div>}
        <div className="ct-swarm-controls">
          <button className="ct-swarm-motion" type="button" onClick={() => appearance.setPaused(!appearance.paused)}
            aria-pressed={appearance.paused} aria-label={appearance.paused ? "Resume motion" : "Pause motion"}
            title={appearance.paused ? "Resume motion" : "Pause motion"}>
            {appearance.paused ? <Play size={15} aria-hidden /> : <Pause size={15} aria-hidden />}
          </button>
          <InstallCentropy />
        </div>
      </header>
      {swarm ? <BotSwarm appearance={appearance} directory={directory} hrefFor={hrefFor} drafts={drafts} onOpen={onOpen} /> : <ul className="ct-bots-grid" aria-label="Bot responsibilities">
        {bots.map(profile => {
          const look = appearance.appearance(profile)
          const recent = selected ? undefined : threads.find(thread => thread.botPackId === profile.packId)
          return <li key={profile.packId} style={botTint(look)}>
            <Link href={hrefFor(profile) + (setup ? "&setup=1" : "")} title={profile.responsibility} scroll={false} onNavigate={() => { nextSelection.current = profile.slug }}
              aria-current={profile === selected ? "page" : undefined}>
              <BotAvatar profile={profile} appearance={look} mode="tile" paused={appearance.paused} />
              <span className="ct-bots-grid__label"><strong>{profile.name}</strong><ArrowRight size={15} aria-hidden />
                {selected && drafts.get(`bot:${profile.packId}`)?.text.trim() ? <span className="ct-bots-grid__draft">Draft</span> : null}
              </span>
            </Link>
            {recent ? <button type="button" className="ct-bots-grid__resume" onClick={() => onOpen(recent.id, recent)} title={recent.title ?? undefined}>
              <MessageSquare size={14} aria-hidden /><span><span className="ct-visually-hidden">Resume </span>{recent.title || "Untitled conversation"}</span>
              {drafts.get(recent.id)?.text.trim() ? <em className="ct-session-draft">Draft</em> : null}
              <ArrowRight size={13} aria-hidden />
            </button> : null}
          </li>
        })}
      </ul>}
      {selected && look ? <div className="ct-bot-profile" style={botTint(look)}>
        <section className="ct-bot-profile__main" aria-labelledby="ct-bot-profile-title">
          {setup ? <div className="ct-swarm-setup">
            <h2 id="ct-bot-profile-title">Set up {selected.name}</h2>
            <p>{selected.responsibility}</p>
            {hasDeal && <button type="button" className="ct-workspace-action" onClick={onChooseDeal}><Globe2 size={15} aria-hidden /> {dealLabel} · Change deal</button>}
            <Link className="ct-workspace-action" href={hrefFor(selected)}>Open bot <ArrowRight size={15} aria-hidden /></Link>
          </div> : <div className="ct-bot-profile__console">
            <div className="ct-bot-profile__identity">
              <div className="ct-bot-profile__intro" key={selected.packId}>
                <h2 id="ct-bot-profile-title">{selected.name}</h2>
                <p>{selected.responsibility}</p>
                <button className="ct-workspace-action" type="button" onClick={onExample}>Try a prompt <ArrowRight size={15} aria-hidden /></button>
              </div>
              <BotAvatar profile={selected} appearance={look} mode="stage" paused={appearance.paused} />
            </div>
            <p>Messages can start individual tasks. To run this Bot’s mission, select a deal and use the mission controls below.</p>
            <div className="ct-bot-profile__draft">{composer}</div>
          </div>}
          {hasDeal ? mission : <button type="button" className="ct-bot-profile__deal ct-workspace-action" onClick={onChooseDeal}><Globe2 size={16} aria-hidden /> {setup ? "Choose a deal to review installation" : "Choose a deal for a mission"} <ArrowRight size={14} aria-hidden /></button>}
          <details className="ct-bot-appearance" key={selected.packId}>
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
          </details>
        </section>
        <BotConversations key={selected.packId} profile={selected} onOpen={onOpen} drafts={drafts} initialThreads={threads} withAttention />
      </div> : null}
    </div>
  </main>
}

"use client"

import Link from "next/link"
import { ArrowRight, ChevronDown, Globe2, MessageSquare, Pause, Play, SlidersHorizontal } from "lucide-react"
import { useEffect, useRef, useState, type CSSProperties, type ReactNode } from "react"
import { BotAvatar } from "./BotAvatar"
import { BotConversations } from "./BotConversations"
import { botCasings, botFinishes, botHref, bots, type BotAppearance, type BotFinish, type BotProfile } from "./bot-profiles"
import type { ConversationDraft } from "../thread/Composer"
import type { ConversationThreadSummary } from "../thread/thread-contract"
import "./bots.css"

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

export function BotShelf({ appearance }: { appearance: BotAppearanceControls }) {
  return <section className="ct-bot-shelf" aria-labelledby="ct-bot-shelf">
    <header><h2 id="ct-bot-shelf">Bots</h2><Link href="/centropy/bots">Open directory <ArrowRight size={14} aria-hidden /></Link></header>
    <ul>{bots.map(profile => {
      const look = appearance.appearance(profile)
      return <li key={profile.packId}><Link href={botHref(profile)} style={botTint(look)}>
        <BotAvatar profile={profile} appearance={look} mode="tile" paused={appearance.paused} />
        <span><strong>{profile.name}</strong><small>{profile.responsibility}</small></span>
        <ArrowRight size={13} aria-hidden />
      </Link></li>
    })}</ul>
  </section>
}

export function BotDirectory({
  selected, hrefFor, appearance, onOpen, onExample, onChooseDeal, hasDeal, composer, mission, drafts, threads,
}: {
  selected: BotProfile | null
  hrefFor: (profile: BotProfile) => string
  appearance: BotAppearanceControls
  onOpen: (id: string, summary?: ConversationThreadSummary) => void
  onExample: () => void
  onChooseDeal: () => void
  hasDeal: boolean
  composer: ReactNode
  mission: ReactNode
  drafts: ReadonlyMap<string, ConversationDraft>
  threads: readonly ConversationThreadSummary[]
}) {
  const look = selected && appearance.appearance(selected)
  const nextSelection = useRef<string | null>(null)
  const page = useRef<HTMLElement>(null)
  const slug = selected?.slug
  useEffect(() => {
    if (!slug || nextSelection.current !== slug) return
    nextSelection.current = null
    page.current?.scrollTo({ top: 0, behavior: "instant" })
  }, [slug])
  return <main ref={page} className="ct-bots-page" data-selected={selected ? "true" : undefined} data-motion={appearance.paused ? "paused" : undefined} aria-labelledby="ct-bots-title">
    <div className="ct-bots-page__content">
      <header className="ct-bots-page__header"><div><h1 id="ct-bots-title">Bots</h1>{selected ? null : <p>Choose a responsibility to start a conversation or pick up related Work.</p>}</div>
        <button className="ct-workspace-action" type="button" onClick={() => appearance.setPaused(!appearance.paused)} aria-pressed={appearance.paused}>
          {appearance.paused ? <Play size={15} aria-hidden /> : <Pause size={15} aria-hidden />}
          {appearance.paused ? "Resume motion" : "Pause motion"}
        </button>
      </header>
      <ul className="ct-bots-grid" aria-label="Bot responsibilities">
        {bots.map(profile => {
          const look = appearance.appearance(profile)
          const recent = selected ? undefined : threads.find(thread => thread.botPackId === profile.packId)
          return <li key={profile.packId} style={botTint(look)}>
            <Link href={hrefFor(profile)} scroll={false} onNavigate={() => { nextSelection.current = profile.slug }}
              aria-current={profile === selected ? "page" : undefined}>
              <BotAvatar profile={profile} appearance={look} mode="tile" paused={appearance.paused} />
              <span className="ct-bots-grid__label"><strong>{profile.name}</strong><ArrowRight size={15} aria-hidden />
                {selected && drafts.get(`bot:${profile.packId}`)?.text.trim() ? <span className="ct-bots-grid__draft"><span className="ct-visually-hidden">Private draft</span></span> : null}
              </span>
              {selected ? null : <small>{profile.responsibility}</small>}
            </Link>
            {recent ? <button type="button" className="ct-bots-grid__resume" onClick={() => onOpen(recent.id, recent)} title={recent.title ?? undefined}>
              <MessageSquare size={14} aria-hidden /><span><span className="ct-visually-hidden">Resume </span>{recent.title || "Untitled conversation"}</span>
              {drafts.get(recent.id)?.text.trim() ? <em className="ct-session-draft">Draft</em> : null}
              <ArrowRight size={13} aria-hidden />
            </button> : null}
          </li>
        })}
      </ul>
      {selected && look ? <div className="ct-bot-profile" style={botTint(look)}>
        <section className="ct-bot-profile__main" aria-labelledby="ct-bot-profile-title">
          <div className="ct-bot-profile__console">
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
          </div>
          {hasDeal ? mission : <button type="button" className="ct-bot-profile__deal ct-workspace-action" onClick={onChooseDeal}><Globe2 size={16} aria-hidden /> Choose a deal for a mission <ArrowRight size={14} aria-hidden /></button>}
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

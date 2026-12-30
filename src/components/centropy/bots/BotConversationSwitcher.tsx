"use client"

import Link from "next/link"
import { ArrowUpRight, ChevronsUpDown, Search, X } from "lucide-react"
import { useId, useRef, useState, type KeyboardEvent, type MouseEvent } from "react"
import { BotAvatar } from "./BotAvatar"
import { BotConversations } from "./BotConversations"
import { botTint, type BotAppearanceControls } from "./BotDirectory"
import { bots, type BotProfile } from "./bot-profiles"
import type { ConversationDraft } from "../thread/Composer"
import type { ConversationThreadSummary } from "../thread/thread-contract"

export function BotConversationSwitcher({ profiles, profile, appearance, activeThread, drafts, threads, hrefFor, onOpen }: {
  profiles: BotProfile[]
  profile: BotProfile
  appearance: BotAppearanceControls
  activeThread: string | null
  drafts: ReadonlyMap<string, ConversationDraft>
  threads: readonly ConversationThreadSummary[]
  hrefFor: (profile: BotProfile) => string
  onOpen: (id: string, summary?: ConversationThreadSummary) => void
}) {
  const id = useId()
  const dialog = useRef<HTMLDialogElement>(null)
  const input = useRef<HTMLInputElement>(null)
  const [open, setOpen] = useState(false)
  const [selected, setSelected] = useState(profile.slug)
  const [filter, setFilter] = useState("")
  const choices = [...profiles.filter(bot => !bot.saved?.archived || bot.slug === profile.slug), ...bots]
  const selectedProfile = choices.find(bot => bot.slug === selected) ?? profile

  function show(event: MouseEvent<HTMLButtonElement>) {
    const panel = dialog.current
    if (!panel || panel.open || document.querySelector("dialog[open]")) return
    const anchor = event.currentTarget.getBoundingClientRect()
    panel.style.setProperty("--ct-switch-left", `${anchor.left}px`)
    panel.style.setProperty("--ct-switch-top", `${Math.min(anchor.bottom + 8, window.innerHeight * .24)}px`)
    setSelected(profile.slug)
    setFilter("")
    panel.showModal()
    setOpen(true)
    if (!event.detail) input.current?.focus()
  }

  function selectWithArrow(event: KeyboardEvent<HTMLDivElement>) {
    const tabs = Array.from(event.currentTarget.querySelectorAll<HTMLButtonElement>("[role=tab]"))
    const index = tabs.findIndex(button => button === event.target)
    if (index < 0) return
    const rtl = getComputedStyle(event.currentTarget).direction === "rtl"
    const direction = rtl ? -1 : 1
    let next = index
    switch (event.key) {
      case "ArrowLeft": next -= direction; break
      case "ArrowRight": next += direction; break
      case "Home": next = 0; break
      case "End": next = tabs.length - 1; break
      default: return
    }
    event.preventDefault()
    const button = tabs[(next + tabs.length) % tabs.length]
    button.focus()
    button.click()
  }

  function navigateResults(event: KeyboardEvent<HTMLDialogElement>) {
    if (event.nativeEvent.isComposing) return
    const rows = Array.from(event.currentTarget.querySelectorAll<HTMLButtonElement>("[data-conversation-row]"))
    const index = rows.findIndex(button => button === event.target)
    const inSearch = event.target === input.current
    if (!rows.length || (!inSearch && index < 0)) return
    if (event.key === "Enter" && inSearch) {
      event.preventDefault()
      rows[0].click()
    } else if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault()
      const offset = event.key === "ArrowDown" ? 1 : -1
      if (index + offset < 0) input.current?.focus()
      else rows[Math.min(index + offset, rows.length - 1)].focus()
    }
  }

  return <div className="ct-bot-thread-menu" data-motion={appearance.paused ? "paused" : undefined}>
    <button type="button" className="ct-bot-thread-menu__trigger" aria-haspopup="dialog" aria-expanded={open}
      aria-controls={id} aria-label={`Switch ${profile.name} conversation`} onClick={show}
      style={botTint(appearance.appearance(profile))}>
      <BotAvatar profile={profile} appearance={appearance.appearance(profile)} mode="tile" paused={appearance.paused} />
      <span>{profile.name}</span><ChevronsUpDown size={13} aria-hidden />
    </button>
    <dialog ref={dialog} id={id} className="ct-bot-switcher" aria-labelledby={id + "-title"}
      onClose={event => { if (!event.currentTarget.open) setOpen(false) }} onKeyDown={navigateResults}
      onClick={event => {
        if (event.target !== event.currentTarget) return
        const bounds = event.currentTarget.getBoundingClientRect()
        if (event.clientX < bounds.left || event.clientX > bounds.right || event.clientY < bounds.top || event.clientY > bounds.bottom) event.currentTarget.close()
      }} style={botTint(appearance.appearance(selectedProfile))}>
      <header className="ct-bot-switcher__heading">
        <h2 id={id + "-title"}>Switch conversation</h2>
        <button type="button" aria-label="Close conversation switcher" onClick={() => dialog.current?.close()}><X size={17} aria-hidden /></button>
      </header>
      <div className="ct-bot-switcher__bots" role="tablist" aria-label="Bots" onKeyDown={selectWithArrow}>
        {choices.map(bot => {
          const look = appearance.appearance(bot)
          const chosen = selectedProfile.slug === bot.slug
          return <button type="button" role="tab" key={bot.slug} id={id + "-" + bot.slug}
            aria-selected={chosen} aria-controls={id + "-results"} tabIndex={chosen ? 0 : -1}
            onClick={() => setSelected(bot.slug)} style={botTint(look)}>
            <BotAvatar profile={bot} appearance={look} mode="tile" paused={appearance.paused} />
            <span>{bot.name}</span>
          </button>
        })}
      </div>
      <div className="ct-bot-switcher__results" role="tabpanel" id={id + "-results"} aria-labelledby={id + "-" + selectedProfile.slug}>
        <label className="ct-bot-switcher__find"><Search size={16} aria-hidden />
          <input ref={input} value={filter} onChange={event => setFilter(event.target.value)} type="search"
            placeholder={`Find in ${selectedProfile.name}…`} aria-label="Find a conversation" />
        </label>
        {open ? <BotConversations profile={selectedProfile} drafts={drafts} activeThread={activeThread} initialThreads={threads} filter={filter}
          onOpen={(id, summary) => { dialog.current?.close(); onOpen(id, summary) }} /> : null}
      </div>
      <footer className="ct-bot-switcher__footer">
        <Link href={selectedProfile.saved?.archived ? "/centropy/bots" : hrefFor(selectedProfile)} onClick={() => dialog.current?.close()}>{selectedProfile.saved?.archived ? "Browse bots" : "Open " + selectedProfile.name}<ArrowUpRight size={14} aria-hidden /></Link>
      </footer>
    </dialog>
  </div>
}

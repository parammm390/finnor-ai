"use client"

import Link from "next/link"
import { ArrowDown, ArrowRight, ArrowUp, Bot, BriefcaseBusiness, ChevronDown, CornerDownLeft, Globe2, House, LogOut, PanelLeft, PanelsTopLeft, Plus, Search, Settings, X } from "lucide-react"
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent as ReactKeyboardEvent, type ReactNode } from "react"
import { useWorkspaceInteraction } from "./workspace-interaction"
import { botTint, type BotAppearanceControls } from "../bots/BotDirectory"
import { botProfiles } from "../bots/bot-profiles"
import { investigationHeading, investigationTitle } from "../thread/thread-contract"
import type { ConversationDraft } from "../thread/Composer"
import type { useInvestigationDirectory } from "../thread/use-investigation-directory"

export type WorkspaceView = "home" | "investigation" | "bots" | "work" | "world"
type Directory = ReturnType<typeof useInvestigationDirectory>

function searchable(text: string) {
  return text.normalize("NFKD").replace(/\p{Diacritic}/gu, "").toLocaleLowerCase()
}

function ThreadList({ directory, selected, onOpen, drafts, appearance, filter = "" }: {
  directory: Directory
  selected: string | null
  onOpen: (id: string) => void
  drafts: ReadonlyMap<string, ConversationDraft>
  appearance: BotAppearanceControls["appearance"]
  filter?: string
}) {
  const [page, setPage] = useState({ filter, limit: 8 })
  const limit = page.filter === filter ? page.limit : 8
  const filtering = Boolean(filter.trim())
  // Heading parsing includes the deal request grammar. Reuse a search index
  // while the same directory is open, and only build it for an actual search.
  const index = useMemo(() => filtering ? directory.threads.map(thread => {
    const profile = thread.botPackId && botProfiles[thread.botPackId]
    return searchable([thread.title, investigationTitle(thread.title), thread.summary, thread.activeDeal?.label,
      thread.activeDeal?.id, profile ? profile.name : ""].join(" "))
  }) : null, [directory.threads, filtering])
  const threads = useMemo(() => {
    if (!index) return directory.threads
    const terms = searchable(filter.trim()).split(/\s+/).filter(Boolean)
    return directory.threads.filter((_, i) => terms.every(term => index[i].includes(term)))
  }, [directory.threads, index, filter])
  const shown = useMemo(() => {
    const page = threads.slice(0, limit)
    const current = threads.find(thread => thread.id === selected)
    if (current && !page.includes(current)) page[limit - 1] = current
    return page.map(thread => {
      const { name, subject } = investigationHeading(thread.title)
      const updated = new Date(thread.lastActivityAt)
      const context = subject || (thread.activeDeal?.label !== name ? thread.activeDeal?.label : null)
      return { thread, name, context, title: updated.toLocaleString(),
        time: updated.toLocaleString(undefined, { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" }) }
    })
  }, [threads, limit, selected])
  function showMore() {
    setPage({ filter, limit: limit + 10 })
    if (threads.length <= limit && directory.nextCursor) void directory.loadOlder()
  }
  return <>
    {directory.loading && !threads.length ? <div className="ct-list-skeleton" role="status"><span className="ct-visually-hidden">Loading Investigations…</span><i /><i /><i /></div> : null}
    {directory.error ? <p className="ct-session-state" role="alert">{directory.error} <button type="button" onClick={() => void (directory.nextCursor ? directory.loadOlder() : directory.refresh())}>Retry</button></p> : null}
    {!directory.loading && !threads.length && !directory.error && filtering ? <p className="ct-session-state">No matches in these investigations.</p> : null}
    <ul className="ct-session-list">
      {shown.map(({ thread, name, context, title, time }) => {
        const profile = thread.botPackId && botProfiles[thread.botPackId]
        return <li key={thread.id}><button data-thread-option type="button" style={profile ? botTint(appearance(profile)) : undefined} aria-current={thread.id === selected ? "page" : undefined} onClick={() => onOpen(thread.id)} title={thread.title ?? undefined}>
          <span>
            <strong>{name || "Untitled investigation"}</strong>
            <small className="ct-session-meta">
              {context && <span>{context}</span>}
              <time dateTime={thread.lastActivityAt} title={title}>{time}</time>
            </small>
            {profile && <small>{profile.name}</small>}
            {drafts.get(thread.id)?.text.trim() && <em className="ct-session-draft">Draft</em>}
          </span>
          <ArrowRight size={14} aria-hidden />
        </button></li>
      })}
    </ul>
    {threads.length > limit || directory.nextCursor ? <button className="ct-session-more" type="button" onClick={showMore} disabled={directory.olderLoading}>{directory.olderLoading ? "Loading…" : "Show more"} <ChevronDown size={13} aria-hidden /></button> : null}
  </>
}

export function WorkspaceFrame({
  view, density, preferences, mobilePane, onPaneChange, directory, threadId, email, appearance, drafts,
  onNew, onOpen, onWorld, onCanvas, onSettings, onSignOut, children,
}: {
  view: WorkspaceView
  density: "comfortable" | "compact"
  preferences?: import("../controls/browser-preferences").BrowserPreferences
  mobilePane: "thread" | "canvas"
  onPaneChange: (pane: "thread" | "canvas") => void
  directory: Directory
  appearance: BotAppearanceControls["appearance"]
  drafts: ReadonlyMap<string, ConversationDraft>
  threadId: string | null
  email?: string
  onNew: () => void
  onOpen: (id: string) => void
  onWorld: () => void
  onCanvas: () => void
  onSettings: () => void
  onSignOut: () => void
  children: ReactNode
}) {
  const interaction = useWorkspaceInteraction()
  const workspace = useRef<HTMLDivElement>(null)
  useLayoutEffect(() => {
    const element = workspace.current
    return () => interaction.captureFocus(element)
  }, [interaction])
  useEffect(() => { interaction.restoreFocus(workspace.current) }, [interaction, view, threadId])
  const [sidebar, setSidebar] = useState(true)
  const [filter, setFilter] = useState("")
  const [finderOpen, setFinderOpen] = useState(false)
  const search = useRef<HTMLDialogElement>(null)
  const searchInput = useRef<HTMLInputElement>(null)
  const account = useRef<HTMLDetailsElement>(null)

  const showFinder = useCallback(() => {
    const dialog = search.current
    if (!dialog) return
    if (!dialog.open) {
      if (document.querySelector("dialog[open]")) return
      setFilter("")
      dialog.showModal()
      setFinderOpen(true)
    }
    searchInput.current?.focus({ preventScroll: true })
  }, [])

  useEffect(() => {
    function shortcut(event: KeyboardEvent) {
      if (event.key.toLocaleLowerCase() !== "k" || !(event.ctrlKey || event.metaKey) || event.repeat) return
      const dialog = search.current
      if (!dialog || document.querySelector("dialog[open]") && !dialog.open) return
      event.preventDefault()
      showFinder()
    }
    window.addEventListener("keydown", shortcut)
    return () => window.removeEventListener("keydown", shortcut)
  }, [showFinder])

  function open(id: string) {
    search.current?.close()
    onOpen(id)
  }
  function start() {
    search.current?.close()
    onNew()
  }

  function navigateResults(event: ReactKeyboardEvent<HTMLDialogElement>) {
    if (event.nativeEvent.isComposing) return
    const results = Array.from(event.currentTarget.querySelectorAll<HTMLButtonElement>("[data-thread-option]"))
    const index = results.findIndex(button => button === event.target)
    const inInput = event.target === searchInput.current
    if (!results.length || (!inInput && index === -1)) return
    if (event.key === "Enter" && inInput) {
      event.preventDefault()
      results[0].click()
    } else if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault()
      const next = index + (event.key === "ArrowDown" ? 1 : -1)
      if (next < 0) searchInput.current?.focus()
      else results[Math.min(next, results.length - 1)].focus()
    }
  }

  return <div ref={workspace} className="ct-app ct-workspace" data-view={view} data-mobile-pane={mobilePane} data-density={density} data-text={preferences?.text} data-reading={preferences?.width} data-motion={preferences?.motion} data-sidebar={sidebar ? "open" : "closed"}>
    <header className="ct-topbar">
      <button type="button" className="ct-side-toggle" aria-label={sidebar ? "Hide sidebar" : "Show sidebar"} aria-expanded={sidebar} aria-controls="ct-workspace-sidebar" onClick={() => setSidebar(value => !value)}><PanelLeft size={17} aria-hidden /></button>
      <Link className="ct-brand" href="/centropy" aria-label="Centropy new Investigation"><span className="ct-brand__mark" aria-hidden /><strong>Centropy</strong></Link>
      <div className="ct-topbar__actions">
        <button type="button" aria-label="Investigations" title="Find an Investigation" aria-keyshortcuts="Control+K Meta+K" onClick={showFinder}><Search size={16} aria-hidden /><span>Find</span><kbd>⌘ K</kbd></button>
        {view === "world" ? <button type="button" aria-label="Open Canvas" onClick={onCanvas}><PanelsTopLeft size={16} aria-hidden /><span>Canvas</span></button> : null}
        <details className="ct-account" ref={account}>
          <summary aria-label="Account menu">{email?.slice(0, 1).toUpperCase() ?? "•"}</summary>
          <div><span>{email}</span><button type="button" onClick={() => { if (account.current) account.current.open = false; onSettings() }}><Settings size={15} aria-hidden /> Settings</button>
          <Link href="/centropy/desk"><BriefcaseBusiness size={15} aria-hidden /> Employee desk</Link>
          <Link href="/centropy/workforce"><Bot size={15} aria-hidden /> Workforce contracts</Link>
          <button type="button" onClick={onSignOut}><LogOut size={15} aria-hidden /> Sign out</button></div>
        </details>
      </div>
    </header>

    <nav className="ct-rail" aria-label="Workspace">
      <Link href="/centropy" aria-label="Home" title="Home" aria-current={view === "home" ? "page" : undefined}><House size={18} aria-hidden /><span>Home</span></Link>
      <Link href="/centropy/bots" aria-label="Bots" title="Bots" aria-current={view === "bots" ? "page" : undefined}><Bot size={19} aria-hidden /><span>Bots</span></Link>
      <Link href="/centropy?view=work" aria-label="Work" title="Work" aria-current={view === "work" ? "page" : undefined}><BriefcaseBusiness size={18} aria-hidden /><span>Work</span></Link>
      <button type="button" aria-label="Open World" title="World" aria-current={view === "world" ? "page" : undefined} onClick={onWorld}><Globe2 size={18} aria-hidden /><span>World</span></button>
    </nav>

    <aside className="ct-sidebar" id="ct-workspace-sidebar" aria-label="Investigation history" inert={!sidebar}>
      <div className="ct-sidebar__head"><h2>Investigations</h2></div>
      <button type="button" className="ct-sidebar__new" onClick={start}><Plus size={16} aria-hidden /> New investigation</button>
      <div className="ct-sidebar__list"><ThreadList directory={directory} selected={threadId} onOpen={open} appearance={appearance} drafts={drafts} /></div>
    </aside>

    <div className="ct-mobile-switch" role="group" aria-label="Workspace view">
      <button type="button" aria-pressed={mobilePane === "thread"} onClick={() => onPaneChange("thread")}>Thread</button>
      <button type="button" aria-pressed={mobilePane === "canvas"} onClick={() => onPaneChange("canvas")}>{view === "world" ? "World" : "Canvas"}</button>
    </div>
    <div className="ct-workspace__body">{children}</div>

    <dialog className="ct-investigations ct-finder" ref={search} onClose={() => setFinderOpen(false)} onKeyDown={navigateResults} aria-label="Recent Investigations">
      <header>
        <label><Search size={16} aria-hidden /><input ref={searchInput} autoFocus value={filter} onChange={event => setFilter(event.target.value)} placeholder="Find an Investigation…" aria-label="Filter loaded Investigations" /></label>
        <button type="button" onClick={() => search.current?.close()} aria-label="Close Investigations"><X size={17} aria-hidden /></button>
      </header>
      <button type="button" className="ct-investigations__new" onClick={start}><Plus size={16} aria-hidden /> New investigation <ArrowRight size={14} aria-hidden /></button>
      {finderOpen && <ThreadList directory={directory} selected={threadId} onOpen={open} filter={filter} appearance={appearance} drafts={drafts} />}
      <footer aria-hidden><span><ArrowUp size={12} /><ArrowDown size={12} /> Navigate</span><span><CornerDownLeft size={12} /> Open</span></footer>
    </dialog>
  </div>
}

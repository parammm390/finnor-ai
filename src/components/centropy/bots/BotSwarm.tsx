"use client"

import Link from "next/link"
import {
  Archive, ArchiveRestore, ArrowRight, ChevronRight, CircleCheck, CircleDashed, CirclePause, Copy, Orbit, LayoutGrid, List, Workflow,
  MessageSquare, Pause, Pencil, Play, Plus, RefreshCw, Search, TriangleAlert, X,
} from "lucide-react"
import { useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties } from "react"
import { onBusinessInvalidation } from "../lib/business-invalidation"
import { useWorkforceStatus } from "../pe/use-pe-data"
import { investigationTitle, type ConversationThreadSummary } from "../thread/thread-contract"
import { useInvestigationDirectory } from "../thread/use-investigation-directory"
import type { ConversationDraft } from "../thread/Composer"
import { SwarmField } from "./SwarmField"
import { BotWorkMap } from "./BotWorkMap"
import { BotAvatar } from "./BotAvatar"
import type { BotAppearanceControls } from "./BotDirectory"
import { BotEditor, type EditorChoice } from "./BotEditor"
import { InstallCentropy } from "./InstallCentropy"
import { botFinishes, botKey, botProfiles, botScale, bots, type BotProfile } from "./bot-profiles"
import { inFlight, projectSwarm, type SwarmGroup, type SwarmTask } from "./swarm-model"
import { useBotFleet, type BotFleet } from "./use-bot-fleet"

export type SwarmProps = {
  appearance: BotAppearanceControls
  fleet: BotFleet
  directory: ReturnType<typeof useInvestigationDirectory>
  onOpen: (id: string, summary?: ConversationThreadSummary, workId?: string) => void
  hrefFor: (profile: BotProfile) => string
  drafts: ReadonlyMap<string, ConversationDraft>
}

function count(n: number, word: string) {
  return n + " " + word + (n === 1 ? "" : "s")
}


function title(thread: ConversationThreadSummary) {
  return investigationTitle(thread.title) || thread.activeDeal?.label || "Untitled conversation"
}

function description({ specialist, assignment }: SwarmTask) {
  return specialist + " · " + assignment.capability.replace(/^(query|action|check|wait):/, "").replaceAll("_", " ")
}


function activity(group: SwarmGroup) {
  const active = group.tasks.filter(inFlight)
  if (active.length) return { state: "working", label: active.some(task => task.assignment.state === "running") ? "Working" : "Queued" }
  if (group.tasks.some(task => task.assignment.state === "waiting")) return { state: "waiting", label: "Waiting" }
  if (group.tasks.some(task => task.assignment.state === "failed")) return { state: "failed", label: "Failed" }
  if (group.tasks.some(task => task.assignment.state === "completed")) return { state: "done", label: "Completed" }
  return { state: "quiet", label: group.threads.length ? count(group.threads.length, "chat") : botProfiles[group.profile.packId].name }
}

function Inspector({ group, hrefFor, onOpen, drafts, edit, archive, saving, error, close }: {
  group: SwarmGroup
  edit: (choice: EditorChoice) => void
  archive: () => void
  saving: boolean
  error: string
  close?: () => void
} & Pick<SwarmProps, "hrefFor" | "onOpen" | "drafts">) {
  const { profile, tasks, threads } = group
  const { saved } = profile
  const [all, setAll] = useState(false)
  const [expanded, setExpanded] = useState(false)
  const archived = saved?.archived
  const brief = profile.responsibility
  return <div className="ct-inspector">
    <header>
      <span>{botProfiles[profile.packId].name}{saved ? "" : " · Template"}</span>
      {saved && !archived && <button aria-label="Edit bot" title="Edit bot" disabled={saving} onClick={() => edit({ profile })}><Pencil size={15} /></button>}
      {saved && <button aria-label="Duplicate bot" title="Duplicate bot" disabled={saving} onClick={() => edit({ profile, duplicate: true })}><Copy size={15} /></button>}
      {saved && !archived && <button aria-label="Archive bot" title="Archive bot" disabled={saving} onClick={archive}>
        <Archive size={16} />
      </button>}
      {close && <button onClick={close} aria-label="Close bot details"><X size={18} /></button>}
    </header>
    <h2 id="ct-fleet-name">{profile.name}</h2>
    <p>{expanded || brief.length <= 220 ? brief : brief.slice(0, 216) + "…"}{brief.length > 220 &&
      <button className="ct-inline" onClick={() => setExpanded(!expanded)}>{expanded ? "Less" : "More"}</button>}</p>
    {error && <p role="alert">{error}</p>}
    <div className="ct-inspector__actions">
      {archived ? <button className="ct-fleet-btn" disabled={saving} onClick={archive}><ArchiveRestore size={16} /> Restore bot</button> : <>
        <Link className="ct-fleet-btn ct-fleet-btn--light" href={hrefFor(profile)}><MessageSquare size={14} />{drafts.get("bot:" + botKey(profile))?.text.trim() ? "Draft" : "Message"}</Link>
        <Link className="ct-fleet-btn" href={hrefFor(profile) + "&setup=1"}>Set up mission</Link>
      </>}
    </div>
    {!saved && <button className="ct-inline" onClick={() => edit({ profile })}><Plus size={14} /> Create a bot from this template</button>}
    {tasks.length > 0 && <section aria-label="Linked work">
      <h3>Linked work <span>{tasks.length}</span></h3>
      {(all ? tasks : tasks.slice(0, 4)).map(task => {
        const { assignment, thread } = task
        const state = assignment.state
        const Icon = state === "waiting" ? CirclePause : state === "completed" ? CircleCheck : state === "failed" ? TriangleAlert : CircleDashed
        return <button key={assignment.id} onClick={() => onOpen(thread.id, thread, assignment.workId)}
          title={description(task)} data-state={state}>
          <Icon size={16} aria-hidden /><span><strong>{title(thread)}</strong><small>{task.specialist} · {state}</small></span>
          <ChevronRight size={14} aria-hidden />
        </button>
      })}
      {tasks.length > 4 && <button className="ct-inline" onClick={() => setAll(!all)}>{all ? "Show less" : "Show all " + tasks.length}</button>}
    </section>}
    <section aria-label="Recent conversations">
      <h3>Conversations <span>{threads.length}</span></h3>
      {threads.slice(0, 5).map(thread => <button key={thread.id} onClick={() => onOpen(thread.id, thread)}>
        <MessageSquare size={15} /><span><strong>{title(thread)}</strong>
          {thread.activeDeal?.label && thread.activeDeal.label !== title(thread) && <small>{thread.activeDeal.label}</small>}</span>
        {drafts.get(thread.id)?.text.trim() ? <small>Draft</small> : <ChevronRight size={14} />}
      </button>)}
      {!threads.length && <p>No recent conversations</p>}
      {threads.length > 5 && !archived && <Link className="ct-inline" href={hrefFor(profile)}>View conversations <ArrowRight size={13} /></Link>}
    </section>
  </div>
}

export function InlineSwarm(props: Omit<SwarmProps, "fleet" | "directory">) {
  const directory = useInvestigationDirectory(true, undefined, undefined, true)
  const fleet = useBotFleet(true)
  return <div className="ct-swarm-embed">
    <BotSwarm {...props} directory={directory} fleet={fleet} missing={false} inline />
  </div>
}

export function BotSwarm({ appearance, fleet, directory, hrefFor, onOpen, drafts, missing, inline }: SwarmProps & { missing: boolean; inline?: boolean }) {
  const [selectedKey, select] = useState<string | null>(null)
  const [filter, setFilter] = useState("all")
  const [query, search] = useState("")
  const [view, setView] = useState<"swarm" | "gallery" | "list" | "map">("swarm")
  const field = view === "swarm"
  const list = view === "list"
  const [editor, edit] = useState<EditorChoice | null>(null)
  const [compact, setCompact] = useState(false)
  const [showDetails, reveal] = useState(false)
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState("")
  const panel = useRef<HTMLDialogElement>(null)
  const root = useRef<HTMLDivElement>(null)
  const gallery = useRef<HTMLUListElement>(null)
  const linked = directory.threads.some(thread => thread.botPackId && thread.activeWorkId)
  const { data, reload, status, truthState } = useWorkforceStatus(linked)
  const groups = useMemo(() => projectSwarm([...fleet.profiles, ...bots], directory.threads, data)
    .filter(group => group.profile.saved || group.threads.length), [fleet.profiles, data, directory.threads])
  const live = groups.filter(group => !group.profile.saved?.archived)
  const archive = groups.filter(group => group.profile.saved?.archived)
  const working = live.filter(group => group.tasks.some(inFlight))
  const attention = live.filter(group => group.tasks.some(t => ["waiting", "failed"].includes(t.assignment.state)))
  const collection = filter === "archived" ? archive : filter === "working" ? working : filter === "attention" ? attention : live
  const term = query.trim().toLowerCase()
  const filtered = collection.filter(({ profile, threads }) => !term ||
    [profile.name, profile.responsibility, botProfiles[profile.packId].name, ...threads.map(title)]
      .some(text => text.toLowerCase().includes(term)))
  const candidates = view === "map" ? filtered.filter(group => group.tasks.length) : filtered
  const selected = candidates.find(group => group.profile.slug === selectedKey) ?? candidates[0]
  function choose(slug: string) {
    select(slug)
    reveal(field || compact)
    setError("")
  }
  const active = groups.some(({ tasks }) => tasks.some(task => inFlight(task) || task.assignment.state === "waiting"))
  const partial = (linked && truthState === "PARTIAL") || data?.truncated || data?.page?.hasMore || directory.nextCursor
  const unavailable = linked && (status === "error" || truthState === "UNAVAILABLE")
  const loading = fleet.loading || (directory.loading && !groups.length)
  const start = !loading && !live.length && !fleet.error && !directory.error && filter === "all" && !term
  const notice = fleet.error || (missing && !fleet.loading ? "This bot is unavailable or archived." : directory.error ? "Conversations unavailable"
    : unavailable ? "Assignments unavailable" : partial ? "Partial activity" : "")
  const sheet = (field || compact) && showDetails && Boolean(selected) && !editor
  useLayoutEffect(() => {
    if (!root.current) return
    const observer = new ResizeObserver(([entry]) => setCompact(entry.contentRect.width < 800))
    observer.observe(root.current)
    return () => observer.disconnect()
  }, [])
  useLayoutEffect(() => {
    const dialog = panel.current
    if (sheet) dialog?.showModal()
    return () => dialog?.close()
  }, [sheet])
  // New Work can change a thread's activeWorkId independently of the
  // assignment projection. Debounce bursts without discarding paged history.
  const syncThreads = directory.refresh
  useEffect(() => {
    if (directory.error || directory.olderLoading || directory.threads.length > 100) return
    let timer: number | undefined
    const unsubscribe = onBusinessInvalidation(signal => {
      if (!signal.tags.some(tag => tag === "agents" || tag === "work") || timer !== undefined) return
      timer = window.setTimeout(() => {
        timer = undefined
        if (!document.hidden) void syncThreads()
      }, 400)
    })
    return () => { unsubscribe(); window.clearTimeout(timer) }
  }, [directory.error, directory.olderLoading, directory.threads.length, syncThreads])
  // Invalidation handles newly assigned work. Follow existing assignments
  // while visible, and avoid overlapping an in-flight read or retrying a denial.
  useEffect(() => {
    if (!active || status !== "ready" || unavailable) return
    const refresh = () => { if (!document.hidden) reload() }
    const timer = window.setTimeout(refresh, field && working.length ? 2500 : 5000)
    document.addEventListener("visibilitychange", refresh)
    return () => {
      clearTimeout(timer)
      document.removeEventListener("visibilitychange", refresh)
    }
  }, [active, data, field, reload, status, unavailable, working.length])


  function refresh() {
    fleet.reload()
    if (linked) reload()
    void directory.refresh()
  }
  function reset() {
    setFilter("all")
    search("")
  }
  async function toggleArchive() {
    if (!selected?.profile.saved || saving) return
    const { id, revision, ...definition } = selected.profile.saved
    setSaving(true)
    setError("")
    try {
      await fleet.save({ ...definition, archived: !definition.archived }, id, revision)
      reveal(false)
      if (definition.archived) { reset(); select(id) }
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Couldn’t update this bot.")
    } finally {
      setSaving(false)
    }
  }
  const inspector = selected && <Inspector key={selected.profile.slug} group={selected} drafts={drafts} onOpen={onOpen}
    edit={edit} saving={saving} error={error} archive={() => void toggleArchive()} hrefFor={hrefFor}
    close={field || compact ? () => reveal(false) : undefined} />
  return <div className="ct-fleet" data-field={field || undefined} ref={root}>
    {inline ? <div className="ct-swarm-embed__bar">
      <Link href="/centropy/bots">Bots <ArrowRight size={13}/></Link>
      <button type="button" onClick={() => appearance.setPaused(!appearance.paused)}>{appearance.paused ? "Resume motion" : "Pause motion"}</button>
      <button type="button" onClick={refresh} disabled={saving || fleet.loading}>Refresh</button>
    </div> : <><header className="ct-fleet__header">
      <h1 id="ct-bots-title">Bots{live.length > 0 && !fleet.loading && <span aria-hidden>{live.length}</span>}</h1>
      <div className="ct-fleet__tools">
        <InstallCentropy />
        <button type="button" className="ct-fleet-btn ct-fleet-btn--light" disabled={fleet.loading || !!fleet.error} onClick={() => edit({})}>
          <Plus size={16} aria-hidden />New bot
        </button>
      </div>
    </header>
    <div className="ct-fleet__bar">
      <div className="ct-fleet__filters">
        <select aria-label="Filter bots" value={filter} onChange={event => { setFilter(event.target.value); setError("") }}>
          <option value="all">All bots</option><option value="working">Working ({working.length})</option>
          <option value="attention">Waiting or failed ({attention.length})</option><option value="archived">Archived ({archive.length})</option>
        </select>
        <label><Search size={15} /><input value={query} type="search" placeholder="Search" aria-label="Search bots" onChange={event => search(event.target.value)} /></label>
      </div>
      <div className="ct-fleet__tools">
        <button type="button" onClick={refresh} aria-label="Refresh bot activity" title="Refresh bot activity" disabled={saving || fleet.loading}><RefreshCw size={15} /></button>
        <button type="button" onClick={() => appearance.setPaused(!appearance.paused)} aria-pressed={appearance.paused}
          aria-label={appearance.paused ? "Resume motion" : "Pause motion"} title={appearance.paused ? "Resume motion" : "Pause motion"}>
          {appearance.paused ? <Play size={15} /> : <Pause size={15} />}
        </button>
        <div role="group" aria-label="Bot view">
          <button aria-label="Swarm" aria-pressed={field} title="Swarm" onClick={() => setView("swarm")}><Orbit size={17}/></button>
          <button aria-label="Gallery" aria-pressed={view === "gallery"} title="Gallery" onClick={() => setView("gallery")}><LayoutGrid size={16}/></button>
          <button aria-label="List" aria-pressed={list} title="List" onClick={() => setView("list")}><List size={17}/></button>
          <button aria-label="Assignment map" aria-pressed={view === "map"} title="Assignment map" onClick={() => setView("map")}><Workflow size={16} /></button>
        </div>
      </div>
    </div>
    </>}
    {notice && <div className="ct-fleet__notice" role="status">{notice}
      {directory.nextCursor && <button className="ct-inline" disabled={directory.olderLoading} onClick={() => void directory.loadOlder()}>Load older conversations</button>}
    </div>}
    {loading ? <p role="status">Loading bots…</p> : start && !field ? <section className="ct-starters">
      <h2>Create your first bot</h2><p>Start with a template. Give each bot its own instructions and appearance.</p>
      <div>{bots.map(profile => <button type="button" key={profile.slug} onClick={() => edit({ profile })}>
        <span className="ct-fleet__portrait" style={{ "--scale": botScale(profile) } as CSSProperties}>
          <BotAvatar mode="tile" profile={profile} appearance={appearance.appearance(profile)} paused={appearance.paused} />
        </span>
        <strong>{profile.name} <ArrowRight size={15} /></strong><small>{profile.responsibility}</small>
      </button>)}</div>
    </section> : !selected && !start ? <div className="ct-fleet__empty"><p>{fleet.error ? "Refresh to try again." : view === "map" ? "No linked assignments in the current results" : "No matching bots"}</p>
      {(filter !== "all" || query || view === "map") && <button className="ct-fleet-btn" onClick={() => { reset(); setView("gallery") }}>Show all bots</button>}
    </div> : <div className="ct-fleet__body" data-compact={field || compact || undefined}>
      {field ? <SwarmField groups={start ? bots.map(profile => ({ profile, tasks: [], threads: [] })) : candidates} activity={activity}
        projection={unavailable || directory.error ? "Activity unavailable" : linked && !data ? "Checking activity…" : undefined}
        templates={start} onOpen={onOpen} hrefFor={hrefFor} appearance={appearance}
        choose={start ? slug => edit({ profile: bots.find(p => p.slug === slug) }) : choose} /> : view === "map" ? <BotWorkMap groups={candidates} appearance={appearance} selected={compact ? undefined : selected.profile}
        onOpen={onOpen} choose={choose} /> : <ul ref={gallery} className="ct-fleet__items" aria-label="Your bots" data-list={list || undefined} data-dense={live.length > 8 || undefined}>
        {filtered.map(group => {
          const { profile } = group
          const look = appearance.appearance(profile)
          const { state, label } = activity(group)
          return <li key={profile.slug}>
            <button aria-pressed={selected === group && !compact} type="button" onClick={() => choose(profile.slug)}
              style={{ "--scale": botScale(profile), "--ct-bot-tint": botFinishes[look.finish] } as CSSProperties}>
              <span className="ct-fleet__portrait"><BotAvatar profile={profile} appearance={look} mode="tile" paused={appearance.paused} /></span>
              <strong title={profile.name}>{profile.name}</strong>
              <small data-state={state}>{label}</small>
              {list && <ChevronRight size={15} />}
            </button>
          </li>
        })}
      </ul>}
      {field || compact ? <dialog ref={panel} aria-labelledby="ct-fleet-name" className="ct-fleet-modal ct-bot-sheet"
        onCancel={() => reveal(false)}>{sheet && inspector}</dialog> :
        <aside aria-label="Bot details">{inspector}</aside>}
    </div>}
    {editor && <BotEditor choice={editor} fleet={fleet} paused={appearance.paused} onClose={() => edit(null)}
      onSaved={saved => {
        edit(null)
        reset()
        if (view === "map") setView("gallery")
        select(saved.id)
        reveal(field || compact)
        setError("")
        requestAnimationFrame(() => gallery.current?.querySelector('[aria-pressed="true"]')?.scrollIntoView({ block: "nearest" }))
      }} />}
  </div>
}

"use client"

import Link from "next/link"
import { Activity, ArrowRight, ChevronDown, ChevronRight, Plus, RefreshCw, X } from "lucide-react"
import { useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties } from "react"
import { useWorkforceStatus } from "../pe/use-pe-data"
import { investigationTitle, type ConversationThreadSummary } from "../thread/thread-contract"
import type { useInvestigationDirectory } from "../thread/use-investigation-directory"
import type { ConversationDraft } from "../thread/Composer"
import { BotAvatar } from "./BotAvatar"
import type { BotAppearanceControls } from "./BotDirectory"
import type { BotProfile } from "./bot-profiles"
import { palette } from "./swarm-art"
import { inFlight, projectSwarm, type SwarmGroup, type SwarmTask } from "./swarm-model"
import { mountSwarm, visibleTasks } from "./swarm-scene"

export type SwarmProps = {
  appearance: BotAppearanceControls
  directory: ReturnType<typeof useInvestigationDirectory>
  onOpen: (id: string, summary?: ConversationThreadSummary, workId?: string) => void
  hrefFor: (profile: BotProfile) => string
  drafts: ReadonlyMap<string, ConversationDraft>
}

function count(n: number, word: string) {
  return n + " " + word + (n === 1 ? "" : "s")
}

function label(group: SwarmGroup) {
  if (group.tasks.length) {
    const running = group.tasks.filter(task => task.assignment.state === "running").length
    if (running) return running + " in progress"
    const pending = group.tasks.filter(inFlight).length
    if (pending) return pending + " pending"
    const failed = group.tasks.filter(t => t.assignment.state === "failed").length
    if (failed) return failed + " failed"
    const waiting = group.tasks.filter(t => t.assignment.state === "waiting").length
    if (waiting) return waiting + " waiting"
    return count(group.tasks.length, "assignment")
  }
  return group.threads.length ? count(group.threads.length, "conversation") : "Open bot"
}

function title(thread: ConversationThreadSummary) {
  return investigationTitle(thread.title) || thread.activeDeal?.label || "Untitled conversation"
}

function description({ specialist, assignment }: SwarmTask) {
  return specialist + " · " + assignment.capability.replace(/^(query|action|check|wait):/, "").replaceAll("_", " ")
}

export function BotSwarm({ appearance, directory, hrefFor, onOpen, drafts }: SwarmProps) {
  const stage = useRef<HTMLDivElement>(null)
  const canvas = useRef<HTMLCanvasElement>(null)
  const scene = useRef<ReturnType<typeof mountSwarm>>(undefined)
  const activity = useRef<HTMLDialogElement>(null)
  const setup = useRef<HTMLDialogElement>(null)
  const [panel, setPanel] = useState<"setup" | "activity" | null>(null)
  const [expanded, setExpanded] = useState<string | null>(null)
  const linked = directory.threads.some(thread => thread.botPackId && thread.activeWorkId)
  const { data, reload, status, truthState } = useWorkforceStatus(linked)
  const groups = useMemo(() => projectSwarm(directory.threads, data), [data, directory.threads])
  const teams = groups.map(group => ({ ...group, look: appearance.appearance(group.profile) }))
  const tasks = groups.flatMap(group => group.tasks)
  const conversations = groups.reduce((sum, group) => sum + group.threads.length, 0)
  const active = tasks.some(task => inFlight(task) || task.assignment.state === "waiting")
  const partial = (linked && truthState === "PARTIAL") || data?.truncated || data?.page?.hasMore || directory.nextCursor
  const unavailable = linked && (status === "error" || truthState === "UNAVAILABLE")
  const busy = directory.loading || directory.olderLoading || status === "loading"
  const asOf = data?.asOf && Number.isFinite(Date.parse(data.asOf)) ? new Date(data.asOf).toLocaleString(undefined, {
    month: "short", day: "numeric", hour: "numeric", minute: "2-digit",
  }) : null
  const summary = directory.error ? "Conversations unavailable" : unavailable ? "Assignments unavailable" :
    busy && !data ? "Checking activity…" : data?.configurationState === "unconfigured" ? "Specialists not configured" :
    partial ? "Partial activity" : tasks.length ? count(tasks.length, "assignment") :
    conversations ? count(conversations, "conversation") : "Choose a bot to begin"

  useLayoutEffect(() => {
    if (!stage.current || !canvas.current) return
    scene.current = mountSwarm(stage.current, canvas.current)
    return () => scene.current?.dispose()
  }, [])
  useLayoutEffect(() => { scene.current?.update(teams, appearance.paused || panel !== null) })
  useLayoutEffect(() => {
    if (panel === "setup") setup.current?.showModal()
    if (panel === "activity") activity.current?.showModal()
  }, [panel])

  function inspect(packId: string | null = null) {
    setExpanded(packId)
    setPanel("activity")
  }

  // Invalidation handles newly assigned work. Follow existing assignments
  // while visible, and avoid overlapping an in-flight read or retrying a denial.
  useEffect(() => {
    if (!active || status !== "ready" || unavailable) return
    const refresh = () => { if (!document.hidden) reload() }
    const timer = window.setTimeout(refresh, 5000)
    document.addEventListener("visibilitychange", refresh)
    return () => {
      clearTimeout(timer)
      document.removeEventListener("visibilitychange", refresh)
    }
  }, [active, data, reload, status, unavailable])

  function refresh() {
    reload()
    void directory.refresh()
  }
  function openTask({ thread, assignment }: SwarmTask) {
    onOpen(thread.id, thread, assignment.workId)
  }

  return <section className="ct-swarm" aria-label="Bot swarm">
    <div className="ct-swarm__stage" ref={stage}>
      <canvas aria-hidden ref={canvas} />
      {teams.map((group, i) => {
        const { profile, look } = group
        const draft = drafts.get("bot:" + profile.packId)?.text.trim()
        return <div key={profile.packId} data-side={i === 0 || i === 3 ? "left" : "right"} data-row={i < 2 ? "top" : "bottom"} className="ct-swarm__group" style={{ "--tint": palette(look).color } as CSSProperties}>
          <Link href={hrefFor(profile)} draggable={false} data-leader={i} title={profile.responsibility} scroll={false}
            aria-label={profile.name + " · " + (draft ? "Draft" : label(group))}>
            <span><strong>{profile.name}</strong><small>{draft ? "Draft" : label(group)}
              {!draft && !group.threads.length && <ArrowRight size={12} aria-hidden />}</small></span>
          </Link>
          {group.tasks.slice(0, visibleTasks).map((task, j) => {
            const name = description(task) + " · " + task.assignment.state + " · " + title(task.thread)
            return <button type="button" key={task.assignment.id} data-satellite={i + "-" + j}
              aria-label={name} onClick={() => openTask(task)}>
              <span className="ct-swarm__peek" aria-hidden>
                <small>{profile.name} · {task.assignment.state}</small>
                <strong>{description(task)}</strong>
                <span>{title(task.thread)}</span>
              </span>
            </button>
          })}
          {group.tasks.length > visibleTasks && <button type="button" data-more={i} aria-haspopup="dialog"
            onClick={() => inspect(profile.packId)} aria-label={"Show all " + group.tasks.length + " " + profile.name + " assignments"}>
            +{group.tasks.length - visibleTasks}
          </button>}
        </div>
      })}
      <button data-hub type="button" aria-label="Inspect swarm activity" aria-haspopup="dialog"
        onClick={() => inspect()}><span>Activity <ChevronDown size={12} aria-hidden /></span></button>
    </div>
    <footer className="ct-swarm__dock">
      <div className="ct-swarm__sync">
        <button type="button" aria-label="Refresh bot activity" title="Refresh bot activity" onClick={refresh} disabled={busy}>
          <RefreshCw size={16} aria-hidden /></button>
        <div><strong>{summary}</strong>{asOf && !unavailable && <small>As of {asOf}</small>}</div>
      </div>
      <button type="button" className="ct-swarm__primary" aria-haspopup="dialog" onClick={() => setPanel("setup")}>
        <Plus size={17} aria-hidden />Install a bot
      </button>
      <button type="button" className="ct-swarm__activity" aria-haspopup="dialog" onClick={() => inspect()}>
        <Activity size={17} aria-hidden />Activity <ChevronDown size={14} aria-hidden />
      </button>
    </footer>
    {panel === "setup" && <dialog ref={setup} onClose={() => setPanel(null)} className="ct-swarm-dialog" aria-labelledby="ct-setup-heading">
      <header><h2 id="ct-setup-heading">Install a bot</h2>
        <button type="button" aria-label="Close bot setup" onClick={() => setup.current?.close()}><X size={18} /></button>
      </header>
      <p>Choose a responsibility, then select a deal to review sources, permissions and approvals.</p>
      {teams.map(({ profile, look }) => <Link key={profile.packId} className="ct-swarm__row" href={hrefFor(profile) + "&setup=1"} scroll={false}>
        <BotAvatar profile={profile} appearance={look} paused={appearance.paused} />
        <span><strong>{profile.name}</strong><small>{profile.responsibility}</small></span><ChevronRight size={16} aria-hidden />
      </Link>)}
    </dialog>}
    {panel === "activity" && <dialog ref={activity} onClose={() => setPanel(null)} className="ct-swarm-dialog" aria-labelledby="ct-swarm-activity">
      <header><h2 id="ct-swarm-activity">Swarm activity</h2>
        <button type="button" aria-label="Close activity" onClick={() => activity.current?.close()}><X size={18} /></button>
      </header>
      <p>{directory.error || (unavailable ? "Specialist assignments are unavailable." : busy && !data ? "Checking activity…" :
        "Showing assignments linked to your loaded bot conversations.")} {asOf && !unavailable && "As of " + asOf + "."}</p>
      {partial && <p className="ct-swarm__note">Partial activity. Other conversations or assignments may be missing.</p>}
      {tasks.length > 0 && <p>Up to {visibleTasks} assignments orbit each bot. Open any assignment below to see its work.</p>}
      {teams.map(group => <details className="ct-swarm__stack" key={group.profile.packId} open={expanded === group.profile.packId}>
        <summary><i style={{ backgroundColor: palette(group.look).color }} /><strong>{group.profile.name}</strong>
          <small>{group.threads.length ? label(group) : "View bot"}</small><ChevronDown size={15} aria-hidden /></summary>
        {group.tasks.map(task => <button type="button" className="ct-swarm__row" key={task.assignment.id} onClick={() => openTask(task)}>
          <span><strong>{description(task)}</strong><small>{title(task.thread)}</small></span>
          <em data-state={task.assignment.state}>{task.assignment.state}</em><ArrowRight size={15} aria-hidden />
        </button>)}
        {group.threads.map(thread => <button type="button" key={thread.id} className="ct-swarm__row" onClick={() => onOpen(thread.id, thread)}>
          <span><strong>{title(thread)}</strong><small>{drafts.get(thread.id)?.text.trim() ? "Draft" : "Conversation"}</small></span>
          <ArrowRight size={15} aria-hidden /></button>)}
        <Link className="ct-swarm__row" href={hrefFor(group.profile)}><span>Open {group.profile.name}</span><ArrowRight size={15} aria-hidden /></Link>
      </details>)}
      <div className="ct-swarm__actions">
        <button type="button" className="ct-workspace-action" onClick={refresh} disabled={busy}>{busy ? "Checking…" : "Refresh"}</button>
        {directory.nextCursor && <button type="button" className="ct-workspace-action" disabled={busy}
          onClick={() => void directory.loadOlder()}>Load older conversations</button>}
      </div>
    </dialog>}
  </section>
}

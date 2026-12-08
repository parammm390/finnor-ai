"use client"

import { ArrowRight, ChevronDown, CircleAlert, MessageSquare } from "lucide-react"
import { useEffect, useState } from "react"
import { useInvestigationDirectory } from "../thread/use-investigation-directory"
import type { ConversationDraft } from "../thread/Composer"
import type { ConversationThreadSummary } from "../thread/thread-contract"
import { usePrivateRequestScope } from "../lib/use-private-request-scope"
import { userMessage } from "../lib/user-message"
import { readWorkspaceAttention } from "../shell/workspace-attention"
import type { BotProfile } from "./bot-profiles"

function BotAttention({ threads, onOpen }: { threads: ConversationThreadSummary[]; onOpen: (id: string, summary?: ConversationThreadSummary) => void }) {
  const [open, setOpen] = useState(false)
  const [revision, setRevision] = useState(0)
  const { key, allowed, isCurrent } = usePrivateRequestScope("bot-attention")
  const [result, setResult] = useState<{ key: string; data: Awaited<ReturnType<typeof readWorkspaceAttention>> } | null>(null)
  const [error, setError] = useState<{ key: string; message: string } | null>(null)

  useEffect(() => {
    if (!open || !allowed) return
    let active = true
    setError(null)
    setResult(null)
    void readWorkspaceAttention().then(data => {
      if (active && isCurrent(key)) setResult({ key, data })
    }).catch(cause => {
      if (active && isCurrent(key)) setError({ key, message: userMessage(cause, "Attention is unavailable") })
    })
    return () => { active = false }
  }, [open, revision, key, allowed, isCurrent])

  const visible = allowed && result?.key === key ? result.data : null
  const message = allowed && error?.key === key ? error.message : null
  const matches = visible?.items.flatMap(item => {
    const thread = threads.find(candidate => candidate.activeWorkId === item.workId)
    return thread ? [{ item, thread }] : []
  }) ?? []
  return <details className="ct-bot-conversations ct-bot-attention" onToggle={event => setOpen(event.currentTarget.open)}>
    <summary><CircleAlert size={15} aria-hidden /> Needs attention <ChevronDown size={14} aria-hidden /></summary>
    {open ? <div>
      {message ? <p role="alert">{message} <button type="button" onClick={() => setRevision(value => value + 1)}>Retry</button></p> : null}
      {!message && !visible ? <p role="status">Reading the Work queue…</p> : null}
      {visible && !matches.length ? <p>No items returned for the loaded conversations.</p> : null}
      {visible?.sourceStatus.status && visible.sourceStatus.status !== "complete" ? <p>Attention coverage is {visible.sourceStatus.status}.</p> : null}
      {matches.length ? <ul>{matches.map(({ item, thread }) => <li key={item.id}>
        <button type="button" onClick={() => onOpen(thread.id, thread)}>
          <span><strong>{item.reason}</strong><small>{item.nextHumanBoundary.description}</small></span><ArrowRight size={14} aria-hidden />
        </button>
      </li>)}</ul> : null}
    </div> : null}
  </details>
}

export function BotConversations({ profile, onOpen, drafts, withAttention = false, activeThread, initialThreads, filter = "" }: {
  profile: BotProfile
  onOpen: (id: string, summary?: ConversationThreadSummary) => void
  drafts: ReadonlyMap<string, ConversationDraft>
  withAttention?: boolean
  activeThread?: string | null
  initialThreads: readonly ConversationThreadSummary[]
  filter?: string
}) {
  const directory = useInvestigationDirectory(true, profile.packId)
  const threads = directory.loading ? initialThreads.filter(thread => thread.botPackId === profile.packId) : directory.threads
  const words = filter.trim().toLocaleLowerCase().split(/\s+/).filter(Boolean)
  const matching = words.length ? threads.filter(thread => {
    const label = [thread.title, thread.summary].join(" ").toLocaleLowerCase()
    return words.every(word => label.includes(word))
  }) : threads
  return <div className="ct-bot-conversation-column"><section className="ct-bot-conversations" aria-label={`${profile.name} conversations`}>
    <h3>Conversations</h3>
    {directory.loading && !threads.length ? <div className="ct-list-skeleton" role="status"><span className="ct-visually-hidden">Loading conversations…</span><i /><i /></div> : null}
    {directory.error ? <p role="alert">{directory.error} <button type="button" onClick={() => void (directory.nextCursor ? directory.loadOlder() : directory.refresh())}>Retry</button></p> : null}
    {!directory.loading && !directory.error && !threads.length ? <div className="ct-bot-conversations__empty"><MessageSquare size={21} aria-hidden /><p>Start a conversation to keep this Bot’s Work together.</p></div> : null}
    {words.length && threads.length && !matching.length ? <p className="ct-bot-conversations__no-match" role="status">No matching conversations in this list.</p> : null}
    <ul>{matching.map(thread => <li key={thread.id}>
      <button type="button" data-conversation-row onClick={() => onOpen(thread.id, thread)} aria-current={thread.id === activeThread ? "page" : undefined}>
        <MessageSquare size={15} aria-hidden />
        <span><strong>{thread.title || "Untitled conversation"}</strong><small>{thread.activeWorkId ? "Linked Work · " : ""}<time dateTime={thread.lastActivityAt}>{new Date(thread.lastActivityAt).toLocaleDateString([], { month: "short", day: "numeric" })}</time>{drafts.get(thread.id)?.text.trim() ? <em className="ct-session-draft">Draft</em> : null}</small></span>
        <ArrowRight size={14} aria-hidden />
      </button>
    </li>)}</ul>
    {directory.nextCursor ? <button type="button" className="ct-session-more" disabled={directory.olderLoading} onClick={() => void directory.loadOlder()}>Load older conversations</button> : null}
  </section>
    {withAttention && directory.threads.some(thread => thread.activeWorkId)
      ? <BotAttention threads={directory.threads} onOpen={onOpen} /> : null}
  </div>
}

"use client"

import { ArrowRight, ChevronDown, CircleAlert } from "lucide-react"
import { useEffect, useState } from "react"
import { useInvestigationDirectory } from "../thread/use-investigation-directory"
import type { ConversationDraft } from "../thread/Composer"
import type { ConversationThreadSummary } from "../thread/thread-contract"
import { usePrivateRequestScope } from "../lib/use-private-request-scope"
import { userMessage } from "../lib/user-message"
import { ReviewDeadline } from "../shell/ReviewDeadline"
import { attentionRows, readWorkspaceAttention } from "../shell/workspace-attention"
import type { BotProfile } from "./bot-profiles"

function BotAttention({ threads, onOpen }: { threads: ConversationThreadSummary[]; onOpen: (id: string, summary?: ConversationThreadSummary) => void }) {
  const [open, setOpen] = useState(false)
  const [limit, setLimit] = useState(5)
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
      if (active && isCurrent(key)) setError({ key, message: userMessage(cause, "Review requests are unavailable.") })
    })
    return () => { active = false }
  }, [open, revision, key, allowed, isCurrent])

  const visible = allowed && result?.key === key ? result.data : null
  const message = allowed && error?.key === key ? error.message : null
  const byWork = new Map<string, ConversationThreadSummary>()
  for (const thread of threads) {
    if (thread.activeWorkId && !byWork.has(thread.activeWorkId)) byWork.set(thread.activeWorkId, thread)
  }
  const works = Array.from(byWork, ([id, thread]) => ({ id, initialInstruction: thread.title || "Untitled conversation" }))
  const matches = attentionRows(visible?.items ?? [], works).flatMap(notice => {
    const thread = byWork.get(notice.item.workId)
    return thread ? [{ ...notice, thread }] : []
  })
  return <details className="ct-bot-conversations ct-bot-attention" onToggle={event => setOpen(event.currentTarget.open)}>
    <summary><CircleAlert size={15} aria-hidden /> Needs review <ChevronDown size={14} aria-hidden /></summary>
    {open ? <div>
      {message ? <p role="alert">{message} <button type="button" onClick={() => setRevision(value => value + 1)}>Retry</button></p> : null}
      {!message && !visible ? <div className="ct-list-skeleton" role="status"><span className="ct-visually-hidden">Loading review requests…</span><i /><i /></div> : null}
      {visible?.incomplete ? <p role="alert">Some review requests may be missing.</p>
        : visible && !matches.length ? <p>No review requests for these conversations.</p> : null}
      {matches.length ? <ul>{matches.slice(0, limit).map(({ item, thread, title, guidance }) => <li key={item.id}>
        <button type="button" onClick={() => onOpen(thread.id, thread)}>
          <span>
            <strong>{title}</strong>
            {guidance !== title && <small>{guidance}</small>}
            {item.deadline && <ReviewDeadline value={item.deadline} />}
          </span>
          <ArrowRight size={14} aria-hidden />
        </button>
      </li>)}</ul> : null}
      {matches.length > limit && <button type="button" className="ct-session-more" onClick={() => setLimit(count => count + 5)}>Show more</button>}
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
  const directory = useInvestigationDirectory(true, profile.packId, profile.saved?.id)
  const threads = (directory.loading ? initialThreads : directory.threads).filter(thread =>
    thread.botPackId === profile.packId && thread.botId === profile.saved?.id)
  const [page, setPage] = useState({ filter, limit: 8 })
  const limit = page.filter === filter ? page.limit : 8
  const words = filter.trim().toLocaleLowerCase().split(/\s+/).filter(Boolean)
  const matching = words.length ? threads.filter(thread => {
    const label = [thread.title, thread.summary].join(" ").toLocaleLowerCase()
    return words.every(word => label.includes(word))
  }) : threads
  return <div className="ct-bot-conversation-column"><section className="ct-bot-conversations" aria-label={`${profile.name} conversations`}>
    {(directory.loading || directory.error || threads.length > 0) && <h3>Conversations</h3>}
    {directory.loading && !threads.length ? <div className="ct-list-skeleton" role="status"><span className="ct-visually-hidden">Loading conversations…</span><i /><i /></div> : null}
    {directory.error ? <p role="alert">{directory.error} <button type="button" onClick={() => void (directory.nextCursor ? directory.loadOlder() : directory.refresh())}>Retry</button></p> : null}
    {words.length && threads.length && !matching.length ? <p className="ct-bot-conversations__no-match" role="status">No matching conversations in this list.</p> : null}
    <ul>{matching.slice(0, limit).map(thread => <li key={thread.id}>
      <button type="button" data-conversation-row onClick={() => onOpen(thread.id, thread)} aria-current={thread.id === activeThread ? "page" : undefined}>
        <span><strong>{thread.title || "Untitled conversation"}</strong>{drafts.get(thread.id)?.text.trim() ? <em className="ct-session-draft">Draft</em> : null}</span>
        <ArrowRight size={14} aria-hidden />
      </button>
    </li>)}</ul>
    {matching.length > limit || directory.nextCursor ? <button type="button" className="ct-session-more" disabled={directory.olderLoading} onClick={() => {
      setPage({ filter, limit: limit + 10 })
      if (matching.length <= limit && directory.nextCursor) void directory.loadOlder()
    }}>Show more</button> : null}
  </section>
    {withAttention && threads.some(thread => thread.activeWorkId)
      ? <BotAttention threads={threads} onOpen={onOpen} /> : null}
  </div>
}

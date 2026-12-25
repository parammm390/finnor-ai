"use client"

import { useCallback, useEffect, useRef, useState } from "react"
import { earliestMessageSequence, mergeConversationMessages, type LoadedConversationThread } from "./thread-contract"
import { loadInvestigation } from "./thread-api"
import { usePrivateRequestScope } from "../lib/use-private-request-scope"
import { CentropyApiError } from "../lib/api"
import { userMessage } from "../lib/user-message"

export interface InvestigationState {
  forThreadId: string | null
  forScope?: string
  readRevision?: number
  loaded: LoadedConversationThread | null
  status: "idle" | "loading" | "ready" | "error"
  error: string | null
  olderLoading: boolean
  olderError: string | null
  hasOlder: boolean
}

const EMPTY: InvestigationState = { forThreadId: null, loaded: null, status: "idle", error: null, olderLoading: false, olderError: null, hasOlder: false }
const PAGE_SIZE = 100

function lostAccess(cause: unknown) {
  return typeof cause === "object" && cause !== null && "status" in cause
    && (cause.status === 401 || cause.status === 403 || cause.status === 404)
}

/** A failed history fetch is not failure of the already-loaded conversation.
 * Authentication / thread revocation is different: purge previously loaded
 * private turns rather than leaving revoked content visible.
 */
export function olderPageFailureState(
  previous: InvestigationState,
  threadId: string,
  scopeKey: string,
  cause: unknown,
): InvestigationState {
  if (previous.forThreadId !== threadId || previous.forScope !== scopeKey || previous.loaded?.thread.id !== threadId) return previous
  if (lostAccess(cause)) {
    return { ...EMPTY, forThreadId: threadId, forScope: scopeKey, status: "error", error: "Investigation access is no longer available" }
  }
  return {
    ...previous,
    status: "ready",
    olderLoading: false,
    olderError: userMessage(cause, "Older turns unavailable"),
  }
}

/** A failed latest-page refresh is not permission to discard already loaded
 * canonical messages and their linked Work. However, explicit access denial
 * must purge private data immediately.
 */
export function refreshFailureState(
  previous: InvestigationState,
  threadId: string,
  scopeKey: string,
  cause: unknown,
): InvestigationState {
  if (lostAccess(cause)) {
    return { ...EMPTY, forThreadId: threadId, forScope: scopeKey, status: "error", error: "Investigation access is no longer available" }
  }
  const message = userMessage(cause, "Investigation refresh unavailable")
  if (previous.forThreadId === threadId && previous.forScope === scopeKey && previous.loaded?.thread.id === threadId) {
    return { ...previous, status: "ready", error: message, olderLoading: false }
  }
  return { ...EMPTY, forThreadId: threadId, forScope: scopeKey, status: "error", error: message }
}

/** Browser state is a cache of the authenticated employee thread, never its owner. */
export function useInvestigation(
  threadId: string | null, enabled: boolean, refreshToken = 0,
  readSequence?: (threadId: string) => number | undefined,
  selectedWorkId: string | null = null,
) {
  const { key: scopeKey, allowed, isCurrent } = usePrivateRequestScope(JSON.stringify([threadId, selectedWorkId]))
  enabled = enabled && allowed
  const [state, setState] = useState<InvestigationState>(EMPTY)
  const generation = useRef(0)
  const latestRead = useRef<AbortController | null>(null)
  const olderRead = useRef<AbortController | null>(null)
  const loadedScope = useRef<string | null>(null)

  const refresh = useCallback(async () => {
    if (!threadId || !enabled) return
    latestRead.current?.abort()
    olderRead.current?.abort()
    const controller = new AbortController()
    latestRead.current = controller
    const request = ++generation.current
    const current = () => !controller.signal.aborted && request === generation.current && isCurrent(scopeKey)
    const sequence = loadedScope.current === scopeKey ? undefined : readSequence?.(threadId)
    setState((previous) => previous.forScope === scopeKey && previous.loaded?.thread.id === threadId
      ? { ...previous, forThreadId: threadId, status: "ready", error: null, olderLoading: false, olderError: null }
      : { ...EMPTY, forThreadId: threadId, forScope: scopeKey, status: "loading" })
    try {
      const loaded = await loadInvestigation(threadId, { selectedWorkId, signal: controller.signal }).catch(cause => {
        if (!(cause instanceof CentropyApiError) || !cause.retryable || !current()) throw cause
        return loadInvestigation(threadId, { selectedWorkId, signal: controller.signal })
      })
      if (!current()) return
      const pages = [loaded.messages]
      let earliest = earliestMessageSequence(loaded.messages)
      let hasOlder = loaded.messages.length === PAGE_SIZE && earliest !== null && earliest > 1
      let olderError = null
      // A reading position may point past the latest page. Re-read those turns through the owner.
      while (sequence && earliest && sequence < earliest && hasOlder) {
        try {
          const page = await loadInvestigation(threadId, { limit: PAGE_SIZE, beforeSequence: earliest, signal: controller.signal })
          if (!current()) return
          const before = earliestMessageSequence(page.messages)
          if (before === null || before >= earliest) {
            hasOlder = false
            break
          }
          pages.unshift(page.messages)
          earliest = before
          hasOlder = page.messages.length === PAGE_SIZE && earliest > 1
        } catch (cause) {
          if (lostAccess(cause)) throw cause
          if (!current()) return
          olderError = userMessage(cause, "Earlier turns unavailable")
          break
        }
      }
      const restoredMessages = pages.flat()
      loadedScope.current = scopeKey
      setState((previous) => {
        const sameThread = previous.forScope === scopeKey && previous.loaded?.thread.id === threadId
        const messages = sameThread ? mergeConversationMessages(previous.loaded!.messages, restoredMessages) : restoredMessages
        return {
          ...previous,
          forThreadId: threadId,
          forScope: scopeKey,
          readRevision: refreshToken,
          loaded: { ...loaded, messages },
          status: "ready", error: null, olderError,
          // Refreshing the latest page must not forget older pages already loaded.
          hasOlder: sameThread ? previous.hasOlder : hasOlder,
        }
      })
    } catch (cause) {
      if (!current()) return
      if (lostAccess(cause)) loadedScope.current = null
      setState((previous) => refreshFailureState(previous, threadId, scopeKey, cause))
    }
  }, [enabled, threadId, scopeKey, isCurrent, readSequence, selectedWorkId, refreshToken])

  useEffect(() => {
    if (!threadId || !enabled) {
      generation.current += 1
      setState(EMPTY)
      return
    }
    let active = true
    queueMicrotask(() => { if (active) void refresh() })
    return () => {
      active = false
      generation.current += 1
      latestRead.current?.abort()
      olderRead.current?.abort()
    }
  }, [enabled, refresh, refreshToken, threadId])

  const loadOlder = useCallback(async () => {
    if (!threadId || !enabled || state.loaded?.thread.id !== threadId || state.olderLoading || !state.hasOlder) return
    const earliest = earliestMessageSequence(state.loaded.messages)
    if (!earliest) return
    olderRead.current?.abort()
    const controller = new AbortController()
    olderRead.current = controller
    const request = generation.current
    setState((previous) => ({ ...previous, olderLoading: true, olderError: null }))
    try {
      const page = await loadInvestigation(threadId, { limit: PAGE_SIZE, beforeSequence: earliest, signal: controller.signal })
      if (controller.signal.aborted || request !== generation.current || !isCurrent(scopeKey)) return
      setState((previous) => previous.loaded?.thread.id !== threadId ? previous : ({
        ...previous, olderLoading: false, olderError: null,
        loaded: { ...previous.loaded, messages: mergeConversationMessages(page.messages, previous.loaded.messages) },
        hasOlder: page.messages.length === PAGE_SIZE && earliestMessageSequence(page.messages) !== 1,
      }))
    } catch (cause) {
      if (controller.signal.aborted || request !== generation.current || !isCurrent(scopeKey)) return
      if (lostAccess(cause)) loadedScope.current = null
      setState((previous) => olderPageFailureState(previous, threadId, scopeKey, cause))
    }
  }, [enabled, state.hasOlder, state.loaded, state.olderLoading, threadId, scopeKey, isCurrent])

  // The route can change before its effect starts the next fetch. Never hand a
  // previous thread's messages, Work, or pagination state to the new route.
  const visible = enabled && state.forThreadId === threadId && state.forScope === scopeKey ? state : {
    ...EMPTY,
    status: threadId && enabled ? "loading" as const : "idle" as const,
  }
  return { ...visible, refresh, loadOlder }
}

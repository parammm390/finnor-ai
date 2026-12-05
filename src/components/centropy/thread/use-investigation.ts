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
  loaded: LoadedConversationThread | null
  status: "idle" | "loading" | "ready" | "error"
  error: string | null
  refreshing?: boolean
  olderLoading: boolean
  olderError: string | null
  hasOlder: boolean
}

const EMPTY: InvestigationState = { forThreadId: null, loaded: null, status: "idle", error: null, olderLoading: false, olderError: null, hasOlder: false }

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
  const status = cause && typeof cause === "object" && "status" in cause ? (cause as { status?: unknown }).status : null
  if (status === 401 || status === 403 || status === 404) {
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
  const status = cause && typeof cause === "object" && "status" in cause ? (cause as { status?: unknown }).status : null
  if ([401, 403, 404].includes(status as number)) {
    return { ...EMPTY, forThreadId: threadId, forScope: scopeKey, status: "error", error: "Investigation access is no longer available" }
  }
  const message = userMessage(cause, "Investigation refresh unavailable")
  if (previous.forThreadId === threadId && previous.forScope === scopeKey && previous.loaded?.thread.id === threadId) {
    return { ...previous, status: "ready", error: message, refreshing: false, olderLoading: false }
  }
  return { ...EMPTY, forThreadId: threadId, forScope: scopeKey, status: "error", error: message }
}

/** Browser state is a cache of the authenticated employee thread, never its owner. */
export function useInvestigation(threadId: string | null, enabled: boolean, refreshToken = 0, selectedWorkId: string | null = null) {
  const { allowed, key, isCurrent } = usePrivateRequestScope(threadId ?? "none")
  enabled = enabled && allowed
  const [state, setState] = useState<InvestigationState>(EMPTY)
  const generation = useRef(0)
  const latestRead = useRef<AbortController | null>(null)
  const olderRead = useRef<AbortController | null>(null)

  const refresh = useCallback(async () => {
    if (!threadId || !enabled) return
    latestRead.current?.abort()
    olderRead.current?.abort()
    olderRead.current = null
    const controller = new AbortController()
    latestRead.current = controller
    const request = ++generation.current
    const current = () => !controller.signal.aborted && request === generation.current && isCurrent(key)
    setState((previous) => previous.forScope === key && previous.loaded?.thread.id === threadId
      ? { ...previous, status: "ready", refreshing: true, error: null, olderLoading: false }
      : { ...EMPTY, forThreadId: threadId, forScope: key, status: "loading" })
    const read = () => loadInvestigation(threadId, { selectedWorkId, signal: controller.signal })
    try {
      const loaded = await read().catch(cause => {
        if (!(cause instanceof CentropyApiError) || !cause.retryable || !current()) throw cause
        return read()
      })
      if (!current()) return
      setState((previous) => {
        const previousThread = previous.forScope === key && previous.loaded?.thread.id === threadId ? previous.loaded : null
        const messages = previousThread ? mergeConversationMessages(previousThread.messages, loaded.messages) : loaded.messages
        const earliest = earliestMessageSequence(messages)
        return {
          ...previous,
          forThreadId: threadId, forScope: key, loaded: { ...loaded, messages },
          status: "ready", refreshing: false, error: null,
          hasOlder: earliest !== null && earliest > 1 && (previousThread ? previous.hasOlder : loaded.messages.length === 100),
        }
      })
    } catch (cause) {
      if (current()) setState((previous) => refreshFailureState(previous, threadId, key, cause))
    } finally {
      if (latestRead.current === controller) latestRead.current = null
    }
  }, [enabled, threadId, key, isCurrent, selectedWorkId])

  useEffect(() => {
    if (!threadId || !enabled) {
      setState(EMPTY)
      return
    }
    void refresh()
    return () => {
      generation.current += 1
      latestRead.current?.abort()
      olderRead.current?.abort()
      latestRead.current = olderRead.current = null
    }
  }, [enabled, refresh, refreshToken, threadId])

  const loadOlder = useCallback(async () => {
    if (!threadId || !enabled || latestRead.current || olderRead.current || state.forScope !== key
      || state.loaded?.thread.id !== threadId || !state.hasOlder) return
    const earliest = earliestMessageSequence(state.loaded.messages)
    if (!earliest) return
    const controller = new AbortController()
    olderRead.current = controller
    const request = generation.current
    const current = () => !controller.signal.aborted && request === generation.current && isCurrent(key)
    setState((previous) => ({ ...previous, olderLoading: true, olderError: null }))
    try {
      const page = await loadInvestigation(threadId, { limit: 100, beforeSequence: earliest, signal: controller.signal })
      if (!current()) return
      setState((previous) => previous.loaded?.thread.id !== threadId || previous.forScope !== key ? previous : ({
        ...previous, olderLoading: false, olderError: null,
        loaded: { ...previous.loaded, messages: mergeConversationMessages(page.messages, previous.loaded.messages) },
        hasOlder: page.messages.length === 100 && earliestMessageSequence(page.messages) !== 1,
      }))
    } catch (cause) {
      if (current()) setState((previous) => olderPageFailureState(previous, threadId, key, cause))
    } finally {
      if (olderRead.current === controller) olderRead.current = null
    }
  }, [enabled, state.forScope, state.hasOlder, state.loaded, threadId, key, isCurrent])

  // The route can change before its effect starts the next fetch. Never hand a
  // previous thread's messages, Work, or pagination state to the new route.
  const visible = enabled && state.forThreadId === threadId && state.forScope === key ? state : {
    ...EMPTY,
    status: threadId && enabled ? "loading" as const : "idle" as const,
  }
  return { ...visible, refresh, loadOlder }
}

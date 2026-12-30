"use client"

import { useCallback, useEffect, useRef, useState } from "react"
import type { OutcomePackId } from "../../../../finnor-os/packages/shared-types/src/outcome-packs"
import { usePrivateRequestScope } from "../lib/use-private-request-scope"
import { CentropyApiError } from "../lib/api"
import { userMessage } from "../lib/user-message"
import { listInvestigationPage } from "./thread-api"
import type { ConversationThreadSummary } from "./thread-contract"

type Directory = {
  key: string
  threads: ConversationThreadSummary[]
  nextCursor: string | null
  loading: boolean
  olderLoading: boolean
  error: string | null
}

const empty = (key: string): Directory => ({
  key, threads: [], nextCursor: null, loading: true, olderLoading: false, error: null,
})

export function useInvestigationDirectory(enabled: boolean, botPackId?: OutcomePackId, botId?: string, botsOnly = false) {
  const { key, isCurrent, allowed } = usePrivateRequestScope(`investigation-directory:${botPackId ?? "all"}:${botId ?? ""}:${botsOnly}`)
  const [state, setState] = useState(() => empty(key))
  const request = useRef(0)
  const paging = useRef(false)
  const visible = state.key === key && allowed ? state : empty(key)
  const cursor = visible.nextCursor

  const refresh = useCallback(async () => {
    if (!enabled || !isCurrent(key)) return
    const sequence = ++request.current
    paging.current = false
    setState(previous => previous.key === key && previous.threads.length
      ? { ...previous, error: null, olderLoading: false }
      : empty(key))
    try {
      const page = await listInvestigationPage(botsOnly ? 100 : 30, undefined, botPackId, botId, botsOnly)
      if (request.current === sequence && isCurrent(key)) setState({ ...empty(key), ...page, loading: false })
    } catch (cause) {
      if (request.current === sequence && isCurrent(key))
        setState({ ...empty(key), loading: false, error: userMessage(cause, "Investigations are unavailable") })
    }
  }, [botId, botsOnly, botPackId, enabled, isCurrent, key])

  const loadOlder = useCallback(async () => {
    if (!cursor || paging.current || !enabled || !isCurrent(key)) return
    const sequence = ++request.current
    paging.current = true
    setState(previous => ({ ...previous, olderLoading: true, error: null }))
    try {
      const page = await listInvestigationPage(botsOnly ? 100 : 30, cursor, botPackId, botId, botsOnly)
      if (request.current !== sequence || !isCurrent(key)) return
      setState(previous => {
        const seen = new Set(previous.threads.map(thread => thread.id))
        return {
          ...previous, olderLoading: false, nextCursor: page.nextCursor,
          threads: [...previous.threads, ...page.threads.filter(thread => !seen.has(thread.id))],
        }
      })
    } catch (cause) {
      if (request.current !== sequence || !isCurrent(key)) return
      const denied = cause instanceof CentropyApiError && [401, 403, 404].includes(cause.status)
      setState(previous => ({
        ...(denied ? empty(key) : previous), loading: false, olderLoading: false,
        error: userMessage(cause, "Older Investigations are unavailable"),
      }))
    } finally {
      if (request.current === sequence) paging.current = false
    }
  }, [botId, botsOnly, botPackId, cursor, enabled, isCurrent, key])

  useEffect(() => {
    let active = true
    queueMicrotask(() => { if (active) void refresh() })
    return () => { active = false }
  }, [refresh])
  return { ...visible, refresh, loadOlder }
}

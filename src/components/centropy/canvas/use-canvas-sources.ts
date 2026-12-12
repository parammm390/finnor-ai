"use client"

import { useEffect, useRef, useState } from "react"
import { CentropyApiError, centropyPostRead } from "../lib/api"
import type { PeWorldRootRef } from "../pe/contracts"
import { onBusinessInvalidation } from "../lib/business-invalidation"
import { usePrivateRequestScope } from "../lib/use-private-request-scope"
import { userMessage } from "../lib/user-message"
import { affectsCanvas, canvasOwnerNames, stageCanvasCut, type CanvasCut } from "./canvas-read-cut"
import type { CanvasOwner } from "../../../../finnor-os/packages/shared-types/src/canvas-cut"

interface SourceState<T> { data: T | null; status: "idle" | "loading" | "ready" | "error"; error: string | null; key: string | null }
const SOURCE_REFRESH_MS = 30_000
const ACTIVE_WORK_REFRESH_MS = 5_000
const WORK_RETRY_MS = 10_000

type Display = { scope: string; cut: CanvasCut | null; refreshing: boolean; error?: string }
const authorityTags = new Set(["authority", "connections", "m365"])
const relevantTags = new Set(["work", "company-brain", "underwriting", "ic"])

export function useCanvasSources(workId: string | null, root: PeWorldRootRef | null, enabled: boolean, revision: number, underwritingRevision = 0, icCaseId: string | null = null, icAsOf: string | null | false = null, completedInstructionId: string | null = null) {
  const rootType = root?.entityType
  const rootId = root?.entityId
  const { key, isCurrent, allowed } = usePrivateRequestScope(JSON.stringify([workId, rootType, rootId, icCaseId, icAsOf]))
  const open = enabled && allowed && Boolean(workId || rootId)
  const [display, setDisplay] = useState<Display | null>(null)
  const refresh = useRef<(() => void) | null>(null)
  const nonce = JSON.stringify([revision, underwritingRevision, completedInstructionId])
  const previousNonce = useRef(nonce)

  useEffect(() => {
    if (!open) return
    const selection = { workId, root: rootType && rootId ? { entityType: rootType, entityId: rootId } : null, icCaseId, ...(icAsOf === null ? {} : { icAsOf }) }
    let disposed = false
    const current = () => !disposed && isCurrent(key)
    let timer: ReturnType<typeof setTimeout>
    let shown: CanvasCut | null = null
    let inFlight: AbortController | null = null
    let pending = false
    const read = async () => {
      if (!current()) return
      clearTimeout(timer)
      if (inFlight) {
        pending = true
        return
      }
      const request = new AbortController()
      inFlight = request
      const admitted = () => inFlight === request && current()
      let nextDelay = SOURCE_REFRESH_MS
      setDisplay(previous => ({ scope: key, cut: previous?.scope === key ? previous.cut : null,
        error: previous?.scope === key ? previous.error : undefined, refreshing: true }))
      let received = false
      try {
        const raw = await centropyPostRead<unknown>("company-brain/canvas-cut", selection, { signal: request.signal, isCurrent: admitted })
        received = true
        const staged = await stageCanvasCut(raw, selection)
        if (!admitted()) return
        shown = staged
        setDisplay({ scope: key, cut: staged, refreshing: false })
        if (staged.manifest.unavailable.includes("work")) nextDelay = WORK_RETRY_MS
        else if (staged.work && !["completed", "failed", "cancelled"].includes(staged.work.work.status)) nextDelay = ACTIVE_WORK_REFRESH_MS
      } catch (cause) {
        if (!admitted()) return
        if (received || !(cause instanceof CentropyApiError && cause.retryable)) shown = null
        setDisplay({ scope: key, cut: shown, refreshing: false, error: userMessage(cause, "Canvas sources unavailable") })
        if (workId) nextDelay = WORK_RETRY_MS
      } finally {
        if (inFlight === request) {
          inFlight = null
          if (current()) timer = setTimeout(() => void read(), pending ? 0 : nextDelay)
          pending = false
        }
      }
    }
    refresh.current = () => void read()
    const release = onBusinessInvalidation(({ tags, path }) => {
      if (tags.some(tag => authorityTags.has(tag))) {
        inFlight?.abort()
        inFlight = null
        pending = false
        shown = null
        setDisplay({ scope: key, cut: null, refreshing: true })
        void read()
        return
      }
      if (tags.some(tag => relevantTags.has(tag)) && affectsCanvas(selection, shown, path)) void read()
    })
    void read()
    return () => {
      disposed = true
      inFlight?.abort()
      clearTimeout(timer)
      release()
      refresh.current = null
    }
  }, [open, key, isCurrent, workId, rootType, rootId, icCaseId, icAsOf])

  useEffect(() => {
    if (previousNonce.current === nonce) return
    previousNonce.current = nonce
    refresh.current?.()
  }, [nonce])

  const visible = open && display?.scope === key ? display : null
  const cut = visible?.cut ?? null
  const source = <K extends CanvasOwner,>(owner: K, requested: boolean, id: string | null): SourceState<CanvasCut[K]> => {
    const unavailable = cut?.manifest.unavailable.includes(owner)
    const error = unavailable ? canvasOwnerNames[owner] + " could not be verified for this cut" : requested ? visible?.error ?? null : null
    const data = cut?.[owner] ?? null
    return { data, status: error ? "error" : data ? "ready" : requested && (!visible || visible.refreshing) ? "loading" : "idle", error, key: id }
  }
  return {
    work: source("work", open && Boolean(workId), workId),
    projection: source("projection", open && Boolean(rootId), rootId ?? null),
    underwriting: source("underwriting", open && Boolean(rootId), cut?.underwriting?.investmentCase.id ?? null),
    ic: source("ic", open && Boolean(rootId), cut?.ic?.case.id ?? null),
    signature: cut?.signature ?? null,
    checkedAt: cut?.manifest.checkedAt,
    refreshing: visible?.refreshing ?? open,
  }
}

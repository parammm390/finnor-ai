"use client"

import { useLayoutEffect, useRef, useState } from "react"
import { getCurrentSessionKey, getVerifiedWorkspaceIdentity } from "../lib/centropy-auth"
import { CentropyApiError, centropyPostRead } from "../lib/api"
import type { PeWorldRootRef } from "../pe/contracts"
import { createCanvasWorkRefresh } from "./canvas-work-refresh"
import { onBusinessInvalidation } from "../lib/business-invalidation"
import { usePrivateRequestScope } from "../lib/use-private-request-scope"
import { userMessage } from "../lib/user-message"
import { affectsCanvas, canvasOwnerNames, decisionGap, decisionVersion, stageCanvasCut, type CanvasCut } from "./canvas-read-cut"
import type { CanvasOwner } from "../../../../finnor-os/packages/shared-types/src/canvas-cut"

interface SourceState<T> { data: T | null; status: "idle" | "loading" | "ready" | "error"; error: string | null; key: string | null }
const SOURCE_REFRESH_MS = 30_000
const ACTIVE_WORK_REFRESH_MS = 5_000
const WORK_RETRY_MS = 10_000

type Display = { recheckVote?: (signal: AbortSignal) => Promise<NonNullable<CanvasCut["ic"]>>; scope: string; cut: CanvasCut | null; refreshing: boolean; error?: string; live?: () => boolean; generation: number; pending?: boolean }
const authorityTags = new Set(["authority", "connections", "m365"])
const relevantTags = new Set(["work", "company-brain", "underwriting", "ic", "artifacts", "documents", "receipt", "corrections", "closing"])

function remainingLife(cut: CanvasCut) {
  const { ic, work, manifest } = cut
  const committee = ic?.packetRevision ? nextBoundary(ic, manifest.checkedAt) : Infinity
  const view = work?.canvasChoices
  if (!view) return committee
  const proposal = view.exploration.result
  const choice = proposal.alternatives.find(a => a.key === proposal.proposal)
  return Math.min(committee, Math.min(choice?.latest ?? Infinity, Date.parse(proposal.assumptions.terms.commitBy),
    Date.parse(view.latestExclusive)) - Date.parse(manifest.checkedAt))
}

function nextBoundary(ic: NonNullable<CanvasCut["ic"]>, checkedAt: string) {
  const evaluated = Date.parse(ic.asOf)
  let next = Infinity
  function include(value: unknown) {
    const time = typeof value === "string" ? Date.parse(value) : NaN
    if (time > evaluated) next = Math.min(next, time)
  }
  for (const member of ic.committee.members) {
    include(member.effectiveFrom)
    include(member.effectiveUntil)
  }
  for (const question of ic.questions) for (const source of question.sources) include(source.expiresAt)
  const citations = ic.currentRecommendation?.sources
  if (Array.isArray(citations)) for (const source of citations) include(source?.expiresAt)
  return next - Math.max(evaluated, Date.parse(checkedAt))
}

export function useCanvasSources(workId: string | null, root: PeWorldRootRef | null, enabled: boolean, revision: number, underwritingRevision = 0, icCaseId: string | null = null, icAsOf: string | null | false = null, completedInstructionId: string | null = null) {
  const rootType = root?.entityType
  const rootId = root?.entityId
  const { key, isCurrent, allowed } = usePrivateRequestScope(JSON.stringify([enabled, workId, rootType, rootId, icCaseId, icAsOf]))
  // The layout cleanup clears all callbacks before a different scope opens.
  const [workRefresh] = useState(() => createCanvasWorkRefresh(ACTIVE_WORK_REFRESH_MS))
  const open = enabled && allowed && Boolean(workId || rootId)
  const [display, setDisplay] = useState<Display | null>(null)
  const refresh = useRef<(() => void) | null>(null)
  const withdraw = useRef<(() => void) | null>(null)
  const nonce = JSON.stringify([revision, underwritingRevision, completedInstructionId])
  const previousRead = useRef({ key, nonce })

  useLayoutEffect(() => {
    if (!open) return
    const selection = { workId, root: rootType && rootId ? { entityType: rootType, entityId: rootId } : null, icCaseId, ...(icAsOf === null ? {} : { icAsOf }) }
    let disposed = false
    const current = () => !disposed && isCurrent(key)
    let timer: ReturnType<typeof setTimeout>
    let shown: CanvasCut | null = null
    let reviewedVersion: string | null = null
    let inFlight: AbortController | null = null
    let queued = false
    let pending = false
    let generation = 0
    let expiry: ReturnType<typeof setTimeout> | undefined
    let stale = false
    let stalled: ReturnType<typeof setTimeout> | undefined
    // This token also fences an already-started vote recheck.
    // Invalidating it is synchronous, even before React commits an update.
    function invalidate(withdraw: boolean) {
      if (!current()) return
      generation++
      stale = true
      if (withdraw) {
        clearTimeout(expiry)
        clearTimeout(stalled)
        inFlight?.abort()
        inFlight = null
        pending = false
        shown = null
      }
      setDisplay({ scope: key, cut: shown, refreshing: true, pending: true, generation })
      // One signed read per synchronous notification batch. The previous
      // confirmation is already unusable, even before this microtask runs.
      if (!queued) {
        queued = true
        queueMicrotask(() => {
          queued = false
          if (current()) void read()
        })
      }
    }
    const read = async () => {
      if (!current()) return
      clearTimeout(timer)
      if (inFlight) {
        if (!pending) stalled = setTimeout(() => {
          if (!current() || !pending) return
          inFlight?.abort()
          inFlight = null
          pending = false
          void read()
        }, ACTIVE_WORK_REFRESH_MS)
        pending = true
        return
      }
      const request = new AbortController()
      inFlight = request
      const started = performance.now()
      const issued = generation
      const admitted = () => inFlight === request && current() && issued === generation
      let nextDelay = SOURCE_REFRESH_MS
      setDisplay(previous => previous?.scope === key ? { ...previous, refreshing: true }
        : { scope: key, cut: null, refreshing: true, generation: issued })
      let received = false
      try {
        const raw = await centropyPostRead<unknown>("company-brain/canvas-cut", selection, { signal: request.signal, isCurrent: admitted })
        received = true
        if (!admitted()) return
        const session = getCurrentSessionKey()
        const viewer = session && getVerifiedWorkspaceIdentity(session)
        if (!viewer || typeof viewer !== "object") throw new Error("Workspace identity unavailable")
        const staged = await stageCanvasCut(raw, selection, viewer)
        if (!admitted()) return
        if (shown && Date.parse(staged.manifest.checkedAt) < Date.parse(shown.manifest.checkedAt)) {
          throw new Error("An older Canvas response arrived. Refresh to verify the current records.")
        }
        const ic = staged.ic
        const version = decisionVersion(staged)
        const packetChanged = version !== reviewedVersion
        reviewedVersion = version
        // Use the owner's clock, subtract the full request duration and never
        // extend a membership or source beyond the next known change.
        const remaining = remainingLife(staged)
        const expires = started + remaining
        if (expires <= performance.now()) {
          shown = null
          throw new Error("Committee eligibility changed during this read.")
        }
        if (packetChanged) generation++
        const accepted = generation
        stale = false
        shown = staged
        clearTimeout(expiry)
        const live = () => !stale && generation === accepted && current() && performance.now() < expires
        if (remaining < 2_147_483_647) expiry = setTimeout(() => invalidate(true), expires - performance.now())
        // A missed Work event need not change the IC packet. Confirm the
        // complete decision again at the explicit submit boundary. Never
        // replace the displayed decision from this independent read.
        async function recheckVote(signal: AbortSignal) {
          const stillCurrent = () => !signal.aborted && live()
          const start = performance.now()
          const raw = await centropyPostRead<unknown>("company-brain/canvas-cut", selection, { signal, isCurrent: stillCurrent })
          const session = getCurrentSessionKey()
          const viewer = session && getVerifiedWorkspaceIdentity(session)
          if (!stillCurrent() || !viewer || typeof viewer !== "object") throw new Error("Review closed.")
          const fresh = await stageCanvasCut(raw, selection, viewer)
          if (!stillCurrent()) throw new Error("Review closed.")
          if (!fresh.ic || decisionGap(fresh) || !fresh.ic.controls.recordVote
            || decisionVersion(fresh) !== version
            || Date.parse(fresh.manifest.checkedAt) < Date.parse(staged.manifest.checkedAt)
            || start + remainingLife(fresh) <= performance.now()) {
            if (fresh.manifest.unavailable.length || !fresh.ic) invalidate(true)
            throw new Error("This decision changed. Check the new evidence before confirming your vote.")
          }
          return fresh.ic
        }
        setDisplay({ scope: key, cut: staged, refreshing: false, generation: accepted, live, recheckVote })
        if (staged.manifest.unavailable.includes("work")) nextDelay = WORK_RETRY_MS
        else if (ic?.case.state === "VOTING" || staged.work && !["completed", "failed", "cancelled"].includes(staged.work.work.status)) nextDelay = ACTIVE_WORK_REFRESH_MS
      } catch (cause) {
        if (!admitted()) return
        if (received || !(cause instanceof CentropyApiError && cause.retryable)) shown = null
        stale = true
        generation++
        setDisplay({ scope: key, cut: shown, refreshing: false, generation, error: userMessage(cause, "Canvas sources unavailable") })
        if (workId) nextDelay = WORK_RETRY_MS
      } finally {
        if (inFlight === request) {
          clearTimeout(stalled)
          inFlight = null
          const retry = pending
          pending = false
          if (current()) {
            // Give the current decision priority over detail reads. While
            // superseded, retain one trailing read per panel up to its bound.
            if (retry) queueMicrotask(() => void read())
            else {
              timer = setTimeout(() => void read(), nextDelay)
              workRefresh.finish()
            }
          }
        }
      }
    }
    refresh.current = () => invalidate(false)
    withdraw.current = () => invalidate(true)
    const release = onBusinessInvalidation(signal => {
      const { tags, path, source } = signal
      const withdraw = source === "resync" || tags.some(tag => authorityTags.has(tag))
      if (!withdraw && !tags.some(tag => relevantTags.has(tag))) return
      if (!withdraw && !affectsCanvas(selection, shown, path)) return
      if (withdraw) workRefresh.clear()
      else workRefresh.begin(signal)
      invalidate(withdraw)
    })
    void read()
    return () => {
      disposed = true
      clearTimeout(stalled)
      inFlight?.abort()
      clearTimeout(timer)
      clearTimeout(expiry)
      release()
      workRefresh.clear()
      refresh.current = null
      withdraw.current = null
    }
  }, [open, key, isCurrent, workId, rootType, rootId, icCaseId, icAsOf, workRefresh])

  useLayoutEffect(() => {
    const previous = previousRead.current
    previousRead.current = { key, nonce }
    // Accepting a new Work changes both its scope and its refresh revision.
    // The layout effect above already started a read for that new selection.
    // Only invalidate an in-flight read when its own scope changed revision.
    if (previous.key === key && previous.nonce !== nonce) refresh.current?.()
  }, [key, nonce])

  const visible = open && display?.scope === key ? display : null
  const cut = visible?.cut ?? null
  const source = <K extends CanvasOwner,>(owner: K, requested: boolean, id: string | null): SourceState<CanvasCut[K]> => {
    const unavailable = cut?.manifest.unavailable.includes(owner)
    const error = unavailable ? canvasOwnerNames[owner] + " could not be verified for this cut" : requested ? visible?.error ?? null : null
    const data = cut?.[owner] ?? null
    return { data, status: error ? "error" : data && visible?.pending ? "loading" : data ? "ready" : requested && (!visible || visible.refreshing) ? "loading" : "idle", error, key: id }
  }
  return {
    work: source("work", open && Boolean(workId), workId),
    projection: source("projection", open && Boolean(rootId), rootId ?? null),
    underwriting: source("underwriting", open && Boolean(rootId), cut?.underwriting?.investmentCase.id ?? null),
    ic: source("ic", open && Boolean(rootId), cut?.ic?.case.id ?? null),
    gap: visible?.pending ? "Records changed. Checking the latest decision before you can act."
      : visible?.error ? "The last read could not be refreshed. Controls are paused."
      : cut ? decisionGap(cut) : null,
    generation: visible?.generation,
    scope: key,
    workRefresh,
    isLive: visible?.live,
    recheckVote: visible?.recheckVote,
    withdraw: () => { if (isCurrent(key)) withdraw.current?.() },
    signature: cut?.signature ?? null,
    checkedAt: cut?.manifest.checkedAt,
    refreshing: visible?.refreshing ?? open,
  }
}

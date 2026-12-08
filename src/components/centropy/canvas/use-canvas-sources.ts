"use client"

import { useEffect, useState } from "react"
import { CentropyApiError, centropyGet, centropyPostRead } from "@/components/centropy/lib/api"
import type { PeWorldRootRef, CompanyBrainProjection } from "@/components/centropy/pe/contracts"
import type { IcWorkspace, UnderwritingRun, UnderwritingWorkspace, WorkAggregateView } from "@/components/centropy/product/contracts"
import { verifiedWorkDeck, verifiedWorkIcCase } from "./work-deck-model"
import { readScopedQueryResult } from "./answer-result"
import { onBusinessInvalidation } from "../lib/business-invalidation"
import { usePrivateRequestScope } from "../lib/use-private-request-scope"
import { userMessage } from "../lib/user-message"

interface SourceState<T> { data: T | null; status: "idle" | "loading" | "ready" | "error"; error: string | null; key: string | null; scope?: string }
const idle = <T,>(): SourceState<T> => ({ data: null, status: "idle", error: null, key: null })

const SOURCE_REFRESH_MS = 30_000
const ACTIVE_WORK_REFRESH_MS = 5_000
const WORK_RETRY_MS = 10_000

type CanvasReadScope = { signal: AbortSignal; isCurrent: () => boolean }

// Local writes refresh immediately. Serial background reads also observe changes
// committed by other owners without restarting a slow read on a timer.
function observeSource(
  isInScope: () => boolean,
  read: (scope: CanvasReadScope) => Promise<number | void>,
) {
  const controller = new AbortController()
  const scope = { signal: controller.signal, isCurrent: () => !controller.signal.aborted && isInScope() }
  let timer: number | undefined
  const refresh = async () => {
    if (!scope.isCurrent()) return
    const delay = await read(scope)
    if (scope.isCurrent()) timer = window.setTimeout(refresh, delay ?? SOURCE_REFRESH_MS)
  }
  void refresh()
  return () => {
    controller.abort()
    window.clearTimeout(timer)
  }
}

/** Loads only sources relevant to the selected Investigation. Previous data is never shown for a different identity. */
export function useCanvasSources(workId: string | null, root: PeWorldRootRef | null, enabled: boolean, revision: number, underwritingRevision = 0, icCaseOverride: string | null = null, icAsOf: string | null | false = null) {
  const rootType = root?.entityType
  const rootId = root?.entityId
  const rootKey = rootType && rootId ? `${rootType}:${rootId}` : null
  const { key: scopeKey, isCurrent, allowed } = usePrivateRequestScope(`${workId ?? "none"}:${root?.entityType ?? "none"}:${root?.entityId ?? "none"}`)
  const { key: workScopeKey, isCurrent: isWorkCurrent, allowed: workAllowed } = usePrivateRequestScope(workId ?? "no-work")
  const { key: graphScopeKey, isCurrent: isGraphCurrent, allowed: graphAllowed } = usePrivateRequestScope(rootKey ?? "no-root")
  enabled = enabled && allowed
  const workEnabled = enabled && workAllowed
  const graphEnabled = enabled && graphAllowed
  const [work, setWork] = useState<SourceState<WorkAggregateView>>(idle)
  const [projection, setProjection] = useState<SourceState<CompanyBrainProjection>>(idle)
  const [underwriting, setUnderwriting] = useState<SourceState<UnderwritingWorkspace & { exactPin?: UnderwritingRun }>>(idle)
  const [ic, setIc] = useState<SourceState<IcWorkspace>>(idle)
  const [invalidations, setInvalidations] = useState({ work: 0, companyBrain: 0, underwriting: 0, ic: 0 })
  const currentProjection = graphEnabled && projection.key === rootKey && projection.scope === graphScopeKey ? projection : idle<CompanyBrainProjection>()
  const dealId = root?.entityType === "pe_deal" ? root.entityId : null
  const currentWork = workEnabled && work.key === workId && work.scope === workScopeKey ? work : idle<WorkAggregateView>()
  const workDeck = verifiedWorkDeck(currentWork.data, dealId)
  const workIcCaseId = verifiedWorkIcCase(currentWork.data, dealId)
  const committeeRead = readScopedQueryResult(currentWork.data)
  const icCaseId = icAsOf === false ? null : dealId && icCaseOverride ? icCaseOverride
    : committeeRead?.committee ? committeeRead.dealId === dealId ? committeeRead.caseId : null
    : workIcCaseId
    ?? workDeck?.caseId
    ?? currentProjection.data?.nodes.find((node) => node.type === "pe_ic_case")?.ref.id ?? null
  const icKey = icCaseId ? `${icCaseId}:${icAsOf ?? "live"}` : null
  const currentIc = enabled && ic.scope === scopeKey && ic.key === icKey ? ic : idle<IcWorkspace>()
  const caseId = currentIc.data?.case.investmentCaseId ?? currentProjection.data?.nodes.find((node) => node.type === "pe_investment_case")?.ref.id ?? null
  const pinId = currentIc.data?.case.primaryUnderwritingRunId

  useEffect(() => {
    if (!enabled) return
    return onBusinessInvalidation(({ tags }) => {
      const work = Number(tags.includes("work"))
      const companyBrain = Number(tags.includes("company-brain"))
      const underwriting = Number(tags.includes("underwriting"))
      const ic = Number(tags.includes("ic"))
      if (work || companyBrain || underwriting || ic) {
        setInvalidations((previous) => ({
          work: previous.work + work,
          companyBrain: previous.companyBrain + companyBrain,
          underwriting: previous.underwriting + underwriting,
          ic: previous.ic + ic,
        }))
      }
    })
  }, [enabled])

  useEffect(() => {
    if (!workEnabled || !workId) { setWork(idle()); return }
    setWork((previous) => ({ data: previous.key === workId && previous.scope === workScopeKey ? previous.data : null, key: workId, scope: workScopeKey, status: "loading", error: null }))
    return observeSource(() => isWorkCurrent(workScopeKey), async ({ isCurrent }) => {
      try {
        const result = await centropyGet<{ work: WorkAggregateView }>(`works/${workId}`)
        if (!isCurrent()) return
        if (!result.work || result.work.work.id !== workId) throw new Error("Work response did not match the selected Investigation")
        const { work } = result
        setWork({ data: work, status: "ready", error: null, key: workId, scope: workScopeKey })
        if (!["completed", "failed", "cancelled"].includes(work.work.status)) return ACTIVE_WORK_REFRESH_MS
      } catch (cause) {
        if (!isCurrent()) return
        setWork(previous => ({ data: cause instanceof CentropyApiError && cause.retryable
          && previous.key === workId && previous.scope === workScopeKey ? previous.data : null,
          status: "error", error: userMessage(cause, "Work unavailable"), key: workId, scope: workScopeKey }))
        return WORK_RETRY_MS
      }
    })
  }, [workEnabled, revision, invalidations.work, workId, workScopeKey, isWorkCurrent])

  useEffect(() => {
    if (!graphEnabled || !rootType || !rootId || !rootKey) { setProjection(idle()); return }
    setProjection((previous) => ({ data: previous.key === rootKey && previous.scope === graphScopeKey ? previous.data : null, key: rootKey, scope: graphScopeKey, status: "loading", error: null }))
    return observeSource(() => isGraphCurrent(graphScopeKey), async (scope) => {
      try {
        const result = await centropyPostRead<CompanyBrainProjection>("company-brain/projection",
          { root: { entityType: rootType, entityId: rootId } }, scope)
        if (!scope.isCurrent()) return
        if (result.root?.entityType !== rootType || result.root?.entityId !== rootId || !Array.isArray(result.nodes)) throw new Error("Company Brain response did not match the selected context")
        setProjection({ data: result, status: "ready", error: null, key: rootKey, scope: graphScopeKey })
      } catch (cause) {
        if (scope.isCurrent()) setProjection({ data: null, status: "error", error: userMessage(cause, "Company Brain unavailable"), key: rootKey, scope: graphScopeKey })
      }
    })
  }, [graphEnabled, revision, invalidations.companyBrain, rootKey, rootType, rootId, graphScopeKey, isGraphCurrent])

  useEffect(() => {
    if (!enabled || !caseId) { setUnderwriting(idle()); return }
    setUnderwriting((previous) => ({ data: previous.key === caseId && previous.scope === scopeKey ? previous.data : null, key: caseId, scope: scopeKey, status: "loading", error: null }))
    return observeSource(() => isCurrent(scopeKey), async (scope) => {
      try {
        const result = await centropyGet<UnderwritingWorkspace>(`investment-cases/${caseId}/underwriting`)
        if (!scope.isCurrent()) return
        if (result.investmentCase?.id !== caseId || (dealId && result.investmentCase.dealId !== dealId) || result.complete !== true || !Array.isArray(result.runs) || !Array.isArray(result.models)) throw new Error("Underwriting response did not match the selected Deal and Investment Case")
        const pinInWorkspace = result.runs.some(run => run.id === pinId) || result.invalidatedRuns?.some(run => run.id === pinId)
        const exactPin = pinId && !pinInWorkspace
          ? await centropyGet<UnderwritingRun>(`underwriting/runs/${pinId}`, undefined, scope.signal).catch(() => undefined)
          : undefined
        if (!scope.isCurrent()) return
        setUnderwriting({ data: { ...result, exactPin }, status: "ready", error: null, key: caseId, scope: scopeKey })
      } catch (cause) {
        if (scope.isCurrent()) setUnderwriting({ data: null, status: "error", error: userMessage(cause, "Underwriting unavailable"), key: caseId, scope: scopeKey })
      }
    })
  }, [enabled, revision, underwritingRevision, invalidations.underwriting, caseId, dealId, pinId, scopeKey, isCurrent])

  useEffect(() => {
    if (!enabled || !icCaseId || !icKey) { setIc(idle()); return }
    setIc((previous) => ({ data: previous.key === icKey && previous.scope === scopeKey ? previous.data : null, key: icKey, scope: scopeKey, status: "loading", error: null }))
    return observeSource(() => isCurrent(scopeKey), async (scope) => {
      try {
        const result = await centropyGet<IcWorkspace>(`private-equity/ic/cases/${icCaseId}`, icAsOf ? { asOf: icAsOf } : undefined, scope.signal)
        if (!scope.isCurrent()) return
        if (result.case?.id !== icCaseId || (dealId && result.case.dealId !== dealId) || !result.readiness || !Array.isArray(result.readiness.blockers) || !Array.isArray(result.questions)) throw new Error("IC response did not match the selected Deal and case")
        setIc({ data: result, status: "ready", error: null, key: icKey, scope: scopeKey })
      } catch (cause) {
        if (scope.isCurrent()) setIc({ data: null, status: "error", error: userMessage(cause, "IC unavailable"), key: icKey, scope: scopeKey })
      }
    })
  }, [enabled, revision, invalidations.ic, icCaseId, icKey, icAsOf, dealId, scopeKey, isCurrent])

  return {
    work: currentWork,
    projection: currentProjection,
    underwriting: enabled && underwriting.scope === scopeKey && underwriting.key === caseId ? underwriting : idle<UnderwritingWorkspace & { exactPin?: UnderwritingRun }>(),
    ic: currentIc,
  }
}

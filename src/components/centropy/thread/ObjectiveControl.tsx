"use client"

import { MISSING_MONITOR_SCOPE } from "../../../../finnor-os/packages/shared-types/src/workspace-questions"
import { MandateProgress } from "./MandateProgress"
import { DealPicker } from "../bots/DealPicker"
import { PublicResearchSetup } from "./PublicResearchSetup"
import { useCallback, useState, useSyncExternalStore } from "react"
import { Pause, Play, RotateCcw } from "lucide-react"
import { centropyGet, centropyPost } from "@/components/centropy/lib/api"
import type { WorkAggregateView } from "../product/contracts"
import { userMessage } from "../lib/user-message"
import { missingSearchPermission, objectiveBlockForDisplay } from "../canvas/investigation-progress"
import { useWorkspaceOperation, useWorkspaceSettlements } from "../shell/workspace-interaction"

// The server enforces current authority on every read and worker claim.
// Stop displaying the cached decision at its known boundary, including
// when a suspended tab wakes up or the refresh fails.
function useExpiredDecision(boundary: string | number | null | undefined, refresh: () => void) {
  const deadline = typeof boundary === "number" ? boundary : boundary ? Date.parse(boundary) : Infinity
  const subscribe = useCallback((notify: () => void) => {
    if (!Number.isFinite(deadline) || deadline <= Date.now()) return () => {}
    let timer: ReturnType<typeof setTimeout>
    const check = () => {
      clearTimeout(timer)
      const remaining = deadline - Date.now()
      if (remaining > 0) timer = setTimeout(check, Math.min(remaining, 2_000_000_000))
      else {
        document.removeEventListener("visibilitychange", check)
        notify()
        refresh()
      }
    }
    document.addEventListener("visibilitychange", check)
    check()
    return () => {
      clearTimeout(timer)
      document.removeEventListener("visibilitychange", check)
    }
  }, [deadline, refresh])
  return useSyncExternalStore(subscribe, () => Date.now() >= deadline, () => false)
}

export function ObjectiveControl({ workId, source, compact = false, visibleReason, redirecting, onRedirectToggle, onChanged }: {
  workId: string
  source: { data: WorkAggregateView | null; status: "idle" | "loading" | "ready" | "error"; error: string | null }
  compact?: boolean
  visibleReason?: string
  redirecting: boolean
  onRedirectToggle: () => void
  onChanged: () => void
}) {
  const [error, setError] = useState<string | null>(null)
  const [choosing, setChoosing] = useState(false)
  const [choice, setChoice] = useState<{ id: string; label: string; revision: number; requestId: string } | null>(null)
  useWorkspaceSettlements("objective:control", onChanged)
  const operation = useWorkspaceOperation("objective:control", workId, { kind: "work", target: workId })
  const busy = Boolean(operation.pending)
  const expired = useExpiredDecision(source.data?.mandateProgress?.fieldEvidence?.recheckAt, onChanged)

  // An expired quote removes only the suggestion. Current evidence and
  // outstanding obligations remain visible while the new read is pending.
  const advice = source.data?.computeAdvice
  const quoteExpired = useExpiredDecision(advice?.validUntil, onChanged)

  // Canvas polling temporarily replaces controls with a loading indicator.
  // Keep the review tied to this Work and step across those reads.
  const verifierSetup = useVerifierSetup(source.data?.objectiveSteps.at(-1)?.id ?? source.data?.objectiveLoop?.id)

  async function control(command: "interrupt" | "continue" | "redirect") {
    if (busy) return
    const request = operation.begin(command)
    if (!request) return
    setError(null)
    try {
      const body = command === "redirect" && choice
        ? { command, objective: choice.id, expectedRevision: choice.revision, instructionId: choice.requestId, idempotencyKey: choice.requestId }
        : { command, expectedRevision: source.data?.objectiveLoop?.revision }
      const response = await centropyPost<{ objective: NonNullable<WorkAggregateView["objectiveLoop"]> }>(`works/${workId}/objective`, body)
      if (command === "redirect" && response.objective?.reason === MISSING_MONITOR_SCOPE) {
        setError("That deal is unavailable. Choose an active deal to resume monitoring.")
        setChoice(null)
        return
      }
      if (!response.objective || response.objective.workId !== workId) throw new Error("Objective control returned a different Work")
    } catch (cause) { setError(userMessage(cause, "Objective control failed")) }
    finally { operation.finish(request) }
  }

  if (source.status === "loading" || source.status === "idle") return <p className="ct-objective__loading" role="status">Reading Objective control state…</p>
  if (source.status === "error") return <p className="ct-objective__error" role="alert">Objective controls unavailable: {source.error}</p>
  const work = source.data
  if (!work || work.work.id !== workId) return <p className="ct-objective__error" role="alert">Objective controls unavailable: Work response did not match this Investigation.</p>
  const objective = work.objectiveLoop
  if (!objective) return null
  if (objective.workId !== workId) return <p className="ct-objective__error" role="alert">Objective controls unavailable: Objective response did not match this Work.</p>
  const needsScope = objective.state === "blocked" && objective.reason === MISSING_MONITOR_SCOPE
  const workStatus = work.work.status
  const terminal = objective.state === "completed" || objective.state === "cancelled"
  const blocked = objective.state === "blocked" || objective.state === "failed"
  const workTerminal = workStatus === "completed" || workStatus === "failed" || workStatus === "cancelled"
  const needsWorkRecovery = workStatus === "failed" || workStatus === "recovery"
  const { detail: reason, canReviewVerifier } = objectiveBlockForDisplay(objective.reason, work.objectiveSteps)
  return <section className="ct-objective" aria-label="Durable Objective controls">
    <div className="ct-objective__top"><span>Objective</span><strong>{objective.state.replaceAll("_", " ")}</strong></div>
    {!compact && !work.mandateProgress ? <p>{objective.objective}</p> : null}
    {work.mandateProgress && (expired
      ? <p role="status">Evidence needs a current check. <button type="button" onClick={onChanged}>Refresh decision</button></p>
      : <MandateProgress value={work.mandateProgress} compact={compact}
          onScopeChanged={onChanged}
          advice={quoteExpired || terminal || workTerminal || blocked ? undefined : advice} />)}
    {reason ? <small className={reason === visibleReason ? "ct-objective__mobile-reason" : undefined}>{reason}</small> : null}
    {workStatus === "blocked" && objective.state === "blocked" && work.read?.complete === true &&
      (canReviewVerifier || objective.reason?.startsWith("This Work needs an active verifier with check:objective_success.")) ?
      verifierSetup : null}
    {workStatus === "blocked" && objective.state === "blocked" && work.read?.complete === true &&
      objective.reason === "No enabled AgentProfileRevision is eligible for search_web." &&
      missingSearchPermission(work.objectiveSteps.at(-1)?.observation) ?
      <PublicResearchSetup key={work.objectiveSteps.at(-1)?.id} /> : null}
    {workTerminal && !terminal && !blocked ? <p className="ct-objective__mismatch" role="status">Work is {workStatus}, while this Objective still reports {objective.state}. These are separate persisted states; inspect Work and recovery before proceeding.</p> : null}
    {needsWorkRecovery ? <p className="ct-objective__mismatch" role="status">Recover this Work through its recorded retry control before continuing the Objective.</p> : null}
    {!terminal && !needsWorkRecovery ? <div className="ct-objective__actions">
      {needsScope ? <>
        {choosing ? <DealPicker onClose={() => setChoosing(false)}
          description="Choose the deal for this responsibility. You’ll review your selection before monitoring starts."
          onSelect={(root, label) => {
            setChoice({ id: root.entityId, label, revision: objective.revision, requestId: crypto.randomUUID() })
            setChoosing(false)
            setError(null)
          }} /> : null}
        {choice?.revision === objective.revision ? <button type="button" disabled={busy} onClick={() => void control("redirect")}><span className="ct-facts"><span>Monitor {choice.label}</span><span>{choice.id.slice(0, 8)}</span></span></button> : null}
        <button type="button" disabled={busy} onClick={() => setChoosing(true)}>Choose a deal</button>
      </> : blocked ? <button type="button" onClick={() => void control("continue")} disabled={busy}><Play size={14} /> Continue</button> : <button type="button" onClick={() => void control("interrupt")} disabled={busy}><Pause size={14} /> Interrupt</button>}
      <button type="button" onClick={onRedirectToggle} aria-pressed={redirecting} disabled={busy}><RotateCcw size={14} /> Redirect</button>
    </div> : null}
    {error ? <p className="ct-objective__error" role="alert">{error}</p> : null}
  </section>
}

function useVerifierSetup(stepId: string | undefined) {
  type Phase = "idle" | "reading" | "review" | "saving" | "ready" | "configured"
  const [state, setState] = useState<{ stepId?: string; phase: Phase; error?: string }>({ phase: "idle" })
  const { phase, error } = state.stepId === stepId ? state : { phase: "idle" }
  function setPhase(next: Phase, message?: string) {
    setState({ stepId, phase: next, error: message })
  }
  async function review(create: boolean) {
    setPhase(create ? "saving" : "reading")
    try {
      const { data, verifierReady } = await centropyGet<{ verifierReady?:boolean; data: { configurationState: string; page: { totalCount: number } } }>("workforce/profiles")
      if (verifierReady) { setPhase("ready"); return }
      if (verifierReady === undefined && (data.configurationState !== "unconfigured" || data.page.totalCount !== 0)) {
        setPhase("configured")
        return
      }
      if (!create) { setPhase("review"); return }
      const result = await centropyPost<{ profile: { status: string }; revision: { status: string; capabilityGrants: { kind: string; capability: string }[] } }>("workforce/profiles", {
        key: data.page.totalCount ? "objective-verifier-" + stepId : "objective-verifier", name: "Objective verifier",
        capabilityGrants: [{ kind: "check", capability: "check:objective_success" }],
      })
      const grants = result.revision.capabilityGrants
      if (result.profile.status !== "enabled" || result.revision.status !== "active" || grants.length !== 1 ||
        grants[0].kind !== "check" || grants[0].capability !== "check:objective_success") throw new Error("Unexpected profile")
      setPhase("ready")
    } catch {
      setPhase("idle", create ? "Couldn’t confirm setup. Check specialist access and your configuration permissions." : "Couldn’t read current specialist access.")
    }
  }
  if (phase === "ready") return <p role="status">Completion checks are enabled. Select Continue to resume this Work.</p>
  if (phase === "configured") return <p role="status">Profiles already exist. Review specialist access for completion checks before continuing.</p>
  if (phase === "reading" || phase === "saving") return <p role="status">{phase === "reading" ? "Checking profiles…" : "Saving verifier…"}</p>
  return <div className="ct-objective__actions">
    {phase === "review" ? <>
      <p>Enable a verifier for the whole workspace? It can check whether an objective is complete. It gets no action or query permissions. Work stays paused until you continue.</p>
      <button type="button" onClick={() => void review(true)}>Enable completion checks</button>
      <button type="button" onClick={() => setPhase("idle")}>Cancel</button>
    </> : <button type="button" onClick={() => void review(false)}>Review verifier setup</button>}
    {error ? <p role="alert">{error}</p> : null}
  </div>
}

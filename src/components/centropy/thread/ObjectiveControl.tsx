"use client"

import { useState } from "react"
import { Pause, Play, RotateCcw } from "lucide-react"
import { centropyPost } from "@/components/centropy/lib/api"
import type { WorkAggregateView } from "../product/contracts"
import { userMessage } from "../lib/user-message"
import { objectiveReasonForDisplay } from "../canvas/investigation-progress"
import { useWorkspaceOperation, useWorkspaceSettlements } from "../shell/workspace-interaction"

export function ObjectiveControl({ workId, source, compact = false, redirecting, onRedirectToggle, onChanged }: {
  workId: string
  source: { data: WorkAggregateView | null; status: "idle" | "loading" | "ready" | "error"; error: string | null }
  compact?: boolean
  redirecting: boolean
  onRedirectToggle: () => void
  onChanged: () => void
}) {
  const [error, setError] = useState<string | null>(null)
  useWorkspaceSettlements("objective:control", onChanged)
  const operation = useWorkspaceOperation("objective:control", workId, { kind: "work", target: workId })
  const busy = Boolean(operation.pending)

  async function control(command: "interrupt" | "continue") {
    if (busy) return
    const request = operation.begin(command)
    if (!request) return
    setError(null)
    try {
      const response = await centropyPost<{ objective: NonNullable<WorkAggregateView["objectiveLoop"]> }>(`works/${workId}/objective`, { command })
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
  const workStatus = work.work.status
  const terminal = objective.state === "completed" || objective.state === "cancelled"
  const blocked = objective.state === "blocked" || objective.state === "failed"
  const workTerminal = workStatus === "completed" || workStatus === "failed" || workStatus === "cancelled"
  const needsWorkRecovery = workStatus === "failed" || workStatus === "recovery"
  const reason = objectiveReasonForDisplay(objective.reason, work.objectiveSteps.at(-1)?.failure)
  return <section className="ct-objective" aria-label="Durable Objective controls">
    <div className="ct-objective__top"><span>{compact ? "WORK" : `OBJECTIVE · REVISION ${objective.revision}`}</span><strong>{objective.state.replaceAll("_", " ")}</strong></div>
    {!compact ? <p>{objective.objective}</p> : null}
    {reason ? <small>{reason}</small> : null}
    {workTerminal && !terminal && !blocked ? <p className="ct-objective__mismatch" role="status">Work is {workStatus}, while this Objective still reports {objective.state}. These are separate persisted states; inspect Work and recovery before proceeding.</p> : null}
    {needsWorkRecovery ? <p className="ct-objective__mismatch" role="status">Recover this Work through its recorded retry control before continuing the Objective.</p> : null}
    {!terminal && !needsWorkRecovery ? <div className="ct-objective__actions">
      {blocked ? <button type="button" onClick={() => void control("continue")} disabled={busy}><Play size={14} /> Continue</button> : <button type="button" onClick={() => void control("interrupt")} disabled={busy}><Pause size={14} /> Interrupt</button>}
      <button type="button" onClick={onRedirectToggle} aria-pressed={redirecting} disabled={busy}><RotateCcw size={14} /> Redirect</button>
    </div> : null}
    {error ? <p className="ct-objective__error" role="alert">{error}</p> : null}
  </section>
}

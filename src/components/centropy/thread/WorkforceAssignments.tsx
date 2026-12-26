"use client"

import { useEffect, useState } from "react"
import { RefreshCw, RotateCcw } from "lucide-react"
import { z } from "zod"
import { centropyGet, centropyPost } from "@/components/centropy/lib/api"
import type { WorkAggregateView } from "@/components/centropy/product/contracts"
import { userMessage } from "../lib/user-message"
import { permissionsForReview } from "../canvas/investigation-progress"
import { useWorkspaceOperation, useWorkspaceRecord, useWorkspaceSettlements } from "../shell/workspace-interaction"

const UUID = z.string().uuid()
const AssignmentSchema = z.object({
  id: UUID, workId: UUID, planRevisionId: UUID, planNodeId: z.string(), objectiveLoopId: UUID.nullable(), objectiveStepId: UUID.nullable(),
  agentProfileId: UUID, agentRevisionId: UUID, capability: z.string(), nodeKind: z.string(),
  state: z.string(), attempt: z.number().int(), assignmentReason: z.string(),
  previousAssignmentId: UUID.nullable(), reassignmentReason: z.string().nullable(),
  domainActionId: UUID.nullable(), failure: z.record(z.string(), z.unknown()).nullable(),
  startedAt: z.string().nullable(), completedAt: z.string().nullable(), createdAt: z.string(),
}).passthrough()
const WorkerSchema = z.object({
  id: UUID, name: z.string(), key: z.string(), profileStatus: z.string(),
  activeRevision: z.object({ id: UUID, revision: z.number().int(), capabilityGrants: z.array(z.object({ capability: z.string(), kind: z.string() }).passthrough()) }).passthrough().nullable(),
}).passthrough()
const PageSchema = z.object({
  view: z.literal("workforce-status"),
  data: z.object({
    configurationState: z.enum(["configured", "unconfigured"]),
    assignments: z.array(AssignmentSchema), currentAssignments: z.array(AssignmentSchema),
    workers: z.array(WorkerSchema), asOf: z.string(),
    page: z.object({ hasMore: z.boolean(), nextCursor: UUID.nullable() }).passthrough(),
    sourceStatus: z.object({ status: z.enum(["complete", "partial"]), truncatedSources: z.array(z.string()) }).passthrough(),
  }).passthrough(),
}).passthrough()

type Assignment = z.infer<typeof AssignmentSchema>
type Worker = z.infer<typeof WorkerSchema>
interface WorkforceRead { assignments: Assignment[]; workers: Worker[]; asOf: string; configured: boolean; partial: boolean; truncatedSources: string[] }
const label = (value: string) => value.replaceAll("_", " ").toLowerCase()
function dateLabel(value: string | null) { return value && Number.isFinite(Date.parse(value)) ? new Date(value).toLocaleString() : "Not recorded" }
function failureLabel(value: Record<string, unknown> | null) { return value && typeof value.code === "string" ? label(value.code) : value && typeof value.message === "string" ? value.message : null }

async function readWorkforce(workId: string): Promise<WorkforceRead> {
  const assignments = new Map<string, Assignment>()
  const workers = new Map<string, Worker>()
  let cursor: string | null = null
  let asOf = ""
  let configured = false
  let partial = false
  const truncatedSources = new Set<string>()
  for (let pageNumber = 0; pageNumber < 3; pageNumber += 1) {
    const response: unknown = await centropyGet("read-models/workforce-status", { limit: "100", ...(cursor ? { cursor } : {}) })
    const parsed = PageSchema.parse(response).data
    if (!Number.isFinite(Date.parse(parsed.asOf))) throw new Error("Workforce read omitted its as-of time.")
    if (pageNumber > 0) partial = true // Pagination has no shared snapshot token.
    asOf = parsed.asOf
    configured ||= parsed.configurationState === "configured"
    partial ||= parsed.sourceStatus.status === "partial"
    parsed.sourceStatus.truncatedSources.forEach((source) => truncatedSources.add(source))
    parsed.workers.forEach((worker) => workers.set(worker.id, worker))
    for (const assignment of [...parsed.assignments, ...parsed.currentAssignments]) {
      if (assignment.workId === workId) assignments.set(assignment.id, assignment)
    }
    if (!parsed.page.hasMore) return { assignments: [...assignments.values()].sort((a, b) => b.createdAt.localeCompare(a.createdAt)), workers: [...workers.values()], asOf, configured, partial, truncatedSources: [...truncatedSources] }
    if (!parsed.page.nextCursor || parsed.page.nextCursor === cursor) throw new Error("Workforce pagination did not advance.")
    cursor = parsed.page.nextCursor
  }
  return { assignments: [...assignments.values()].sort((a, b) => b.createdAt.localeCompare(a.createdAt)), workers: [...workers.values()], asOf, configured, partial: true, truncatedSources: [...new Set([...truncatedSources, "agent_profiles beyond page 3"])] }
}

export function WorkforceAssignments({ workId, aggregate, onChanged, onManage }: { onManage: () => void; workId: string; aggregate: WorkAggregateView | null; onChanged: () => void }) {
  const [revision, setRevision] = useState(0)
  const settledWrites = useWorkspaceSettlements("workforce:reassign", onChanged)
  const [state, setState] = useState<{ data: WorkforceRead | null; error: string | null; loading: boolean; settlement: number }>({ data: null, error: null, loading: true, settlement: -1 })
  const currentRead = !state.loading && !state.error && state.settlement === settledWrites
  const [draft, setDraft, completion] = useWorkspaceRecord("workforce:review", workId, { kind: "work", target: workId },
    () => ({ reviewingId: null as string | null, grants: {} as Record<string, boolean> }))
  const { reviewingId } = draft
  const setReviewingId = (reviewingId: string | null) => setDraft(previous => ({ ...previous, reviewingId }))
  const operation = useWorkspaceOperation("workforce:reassign", workId, { kind: "work", target: workId })
  const reassigningId = operation.pending?.detail ?? null
  const [controlError, setControlError] = useState<string | null>(null)
  const [controlNotice, setControlNotice] = useState<string | null>(null)
  useEffect(() => {
    let active = true
    setState((previous) => ({ ...previous, error: null, loading: true }))
    void readWorkforce(workId).then((data) => { if (active) setState({ data, error: null, loading: false, settlement: settledWrites }) })
      .catch((cause) => { if (active) setState((previous) => ({ ...previous, error: userMessage(cause, "Workforce status unavailable"), loading: false })) })
    return () => { active = false }
  }, [workId, revision, settledWrites])

  const workActive = Boolean(aggregate && !["completed", "failed", "cancelled"].includes(aggregate.work.status))
  const assignmentActive = Boolean(state.data?.assignments.some((assignment) => ["queued", "claimed", "running", "waiting"].includes(assignment.state)))
  useEffect(() => {
    if (state.loading || (!workActive && !assignmentActive)) return
    const timer = window.setTimeout(() => setRevision((value) => value + 1), 2_500)
    return () => window.clearTimeout(timer)
  }, [assignmentActive, state.data, state.loading, workActive])

  async function reassign(assignment: Assignment) {
    if (!currentRead || reassigningId || !["queued", "claimed", "running", "waiting"].includes(assignment.state)) return
    const request = operation.begin(assignment.id)
    if (!request) return
    const submitted = completion.capture()
    setControlError(null); setControlNotice(null)
    try {
      const result = await centropyPost<{ assignment: Assignment }>(`workforce/assignments/${assignment.id}/reassign`, {})
      if (result.assignment?.id !== assignment.id || result.assignment.state !== "reassigned") throw new Error("The reassignment response did not confirm this exact specialist assignment.")
      completion.complete(submitted, previous => ({ ...previous, reviewingId: null }))
      setControlNotice(`Assignment ${assignment.id.slice(0, 8)} was relinquished. The Objective will select an eligible specialist in a new recorded assignment.`)
    } catch (cause) {
      setControlError(userMessage(cause, "Specialist reassignment could not be confirmed. Refresh before trying again."))
    } finally { operation.finish(request) }
  }

  const tasks = aggregate?.work.id === workId && aggregate.read?.complete && aggregate.work.status === "blocked"
    ? permissionsForReview(aggregate.objectiveSteps) : []
  const [limit, setLimit] = useState(5)
  const profiles = state.data?.workers ?? []
  const workers = new Map(profiles.map(worker => [worker.id, worker]))
  return <section className="ct-workforce" data-workspace-control={`workforce:${workId}`} aria-label="Persisted specialist assignments">
    <header><div><strong>Specialist assignments</strong></div><button type="button" aria-label="Refresh specialist assignments" onClick={() => setRevision((value) => value + 1)} disabled={state.loading}><RefreshCw size={14} /></button></header>
    {state.loading && !state.data ? <div className="ct-list-skeleton" role="status"><span className="ct-visually-hidden">Loading assignments…</span><i /><i /></div> : null}
    {state.error ? <p role="alert" className="ct-workforce__error">{state.error}</p> : null}
    {controlError ? <p role="alert" className="ct-workforce__error">{controlError}</p> : null}
    {controlNotice ? <p role="status">{controlNotice}</p> : null}
    {state.data ? <>
      {state.data.partial && <p className="ct-workforce__caveat" role="status">Some profiles or assignments may be missing.</p>}
      {!state.data.configured && !state.data.partial && <p>No specialists are configured.</p>}
      {!state.error && tasks.length > 0 && profiles.length > 0 && <section aria-label="Current specialist permissions">
        <h4 title="A listed permission does not guarantee availability. Workspace policy and limits still apply.">Current permissions</h4>
        <ul className="ct-workforce__permissions">
          {tasks.map(({ capability, task }) => {
            const matches = profiles.filter(worker =>
              worker.activeRevision?.capabilityGrants.some(grant => grant.capability === capability))
            return <li key={capability}>
              <strong>{task[0].toUpperCase() + task.slice(1)}</strong>
              {matches.length ? matches.map(worker => <span key={worker.id}>{worker.name} ({label(worker.profileStatus)})</span>)
                : <span>No matching permission found.</span>}
            </li>
          })}
        </ul>
      </section>}
      {currentRead && aggregate?.work.status === "blocked" && aggregate.work.id === workId &&
        <button className="ct-session-more" type="button" onClick={onManage}>Manage specialist profiles</button>}
      {state.data.configured && !tasks.length && !state.data.assignments.length && !state.data.partial &&
        <p>No assignments for this investigation.</p>}
      <ol>{state.data.assignments.slice(0, limit).map((assignment) => {
        const worker = workers.get(assignment.agentProfileId)
        const action = aggregate?.actions.find((item) => item.id === assignment.domainActionId)
        const effect = aggregate?.businessEffects.find((item) => item.domainActionId === assignment.domainActionId)
        const receipt = aggregate?.receipts.find((item) => item.domainActionId === assignment.domainActionId)
        return <li key={assignment.id} data-state={assignment.state}><div><strong>{worker?.name ?? `Agent profile ${assignment.agentProfileId.slice(0, 8)}`}</strong><span>{label(assignment.state)}</span></div><p><span className="ct-facts"><span>{label(assignment.nodeKind)}</span><span>{label(assignment.capability)}</span><span>attempt {assignment.attempt}</span></span></p><p><span className="ct-facts"><span>Reason</span><span>{assignment.assignmentReason}</span></span></p><dl><div><dt>Profile</dt><dd>{worker ? `${worker.key} ${label(worker.profileStatus)}` : "Outside loaded profile page"}</dd></div><div><dt>Revision</dt><dd>{worker?.activeRevision?.id === assignment.agentRevisionId ? worker.activeRevision.revision : assignment.agentRevisionId.slice(0, 8)}</dd></div><div><dt>Objective</dt><dd>{assignment.objectiveLoopId ?? "Not linked"}</dd></div><div><dt>Objective step</dt><dd>{assignment.objectiveStepId ?? "Not linked"}</dd></div><div><dt>Plan node</dt><dd>{assignment.planNodeId}</dd></div><div><dt>Started</dt><dd>{dateLabel(assignment.startedAt)}</dd></div></dl>{failureLabel(assignment.failure) ? <p className="ct-workforce__caveat"><span className="ct-facts"><span>Failure</span><span>{failureLabel(assignment.failure)}</span></span></p> : null}{assignment.reassignmentReason ? <p className="ct-workforce__caveat"><span className="ct-facts"><span>Reassignment</span><span>{assignment.reassignmentReason}</span></span></p> : null}{assignment.domainActionId ? <p><span className="ct-facts"><span>Linked action {assignment.domainActionId.slice(0, 8)}</span><span>{action ? label(action.status) : "not in loaded Work"}</span><span>effect {effect ? label(effect.status) : "not recorded"}</span><span>receipt {receipt ? receipt.finalizedAt ? "finalized" : "pending" : "not recorded"}</span></span></p> : null}{worker?.activeRevision?.id === assignment.agentRevisionId ? <details open={draft.grants[assignment.id] ?? false} onToggle={event => { const open = event.currentTarget.open; if (open !== (draft.grants[assignment.id] ?? false)) setDraft(previous => ({ ...previous, grants: { ...previous.grants, [assignment.id]: open } })) }}><summary data-workspace-field={`grants:${assignment.id}`}>View permissions</summary><ul>{worker.activeRevision.capabilityGrants.map((grant) => <li key={`${grant.kind}:${grant.capability}`}><span className="ct-facts"><span>{label(grant.kind)}</span><span>{grant.capability}</span></span></li>)}</ul></details> : null}{["queued", "claimed", "running", "waiting"].includes(assignment.state) && workActive ? reviewingId === assignment.id ? <div className="ct-workforce__review"><p>Reassign this step? The current specialist can no longer finish it. Centropy will look for another eligible specialist.</p><button data-workspace-field={`cancel:${assignment.id}`} type="button" onClick={() => setReviewingId(null)} disabled={!currentRead || reassigningId === assignment.id}>Cancel</button><button data-workspace-field={`reassign:${assignment.id}`} type="button" onClick={() => void reassign(assignment)} disabled={!currentRead || reassigningId === assignment.id}><RotateCcw size={13} /> {reassigningId === assignment.id ? "Reassigning…" : "Confirm reassignment"}</button></div> : <button data-workspace-field={`review:${assignment.id}`} type="button" className="ct-workforce__reassign" disabled={!currentRead || Boolean(reassigningId)} onClick={() => { setReviewingId(assignment.id); setControlError(null) }}><RotateCcw size={13} /> Reassign specialist</button> : null}</li>
      })}</ol>
      {state.data.assignments.length > limit &&
        <button type="button" className="ct-session-more" onClick={() => setLimit(count => count + 10)}>Show more</button>}
    </> : null}
  </section>
}

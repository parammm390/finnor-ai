"use client"

import { useEffect, useState } from "react"
import { ArrowRight, CheckCircle2, CircleAlert, ShieldCheck } from "lucide-react"
import { z } from "zod"
import { centropyGet, centropyPost } from "@/components/centropy/lib/api"
import type { PeWorldRootRef } from "@/components/centropy/pe/contracts"
import type { WorkAggregateView } from "@/components/centropy/product/contracts"
import { dealChecks, dealMissionGap, buildGeneralDealMissionInput, buildReviewerReceiptPayload, formatInstallationStage, isInstallationStageAccepted, type DealMissionCheck } from "./outcome-pack-model"
import { userMessage } from "../lib/user-message"
import { INSTALLATION_READINESS_STAGES, OUTCOME_PACK_IDS, type OutcomePackId } from "../../../../finnor-os/packages/shared-types/src/outcome-packs"

const PackId = z.enum(OUTCOME_PACK_IDS)
const Mode = z.enum(["shadow", "approval", "autopilot"])
const InstallationStage = z.enum(INSTALLATION_READINESS_STAGES)
const InstallationTemplate = z.object({
  templateVersion: z.number().int(),
  templateFingerprint: z.string(),
  responsibilitySummary: z.string(),
  runBudget: z.object({
    maxSteps: z.number().int(),
    maxActions: z.number().int(),
    maxQueries: z.number().int(),
    defaultDeadlineMinutes: z.number().int(),
  }),
  reviewerContract: z.object({
    roleDescription: z.string(),
    acceptanceCriteria: z.array(z.string()),
    requireIndependentReviewer: z.boolean(),
  }),
  rollbackPolicy: z.object({
    pauseBehavior: z.string(),
    revokeBehavior: z.string(),
  }),
})
const InstallationPreflight = z.object({
  stage: InstallationStage,
  readyForActivation: z.boolean(),
  templateFingerprint: z.string(),
  missingItems: z.array(z.string()),
  sourceChecks: z.array(z.object({
    capability: z.string(),
    label: z.string(),
    required: z.boolean(),
    status: z.enum(["ready", "missing", "blocked", "warning"]),
    connectionStatus: z.string().nullable(),
    freshnessState: z.string().nullable(),
    missingScopes: z.array(z.string()),
    reasonCodes: z.array(z.string()),
    remediation: z.string().nullable(),
  })),
  permissionCheck: z.object({
    actorRole: z.enum(["owner", "participant"]),
    canRequest: z.boolean(),
    canReview: z.boolean(),
    canApproveEffects: z.boolean(),
    requireIndependentReviewer: z.boolean(),
    visibilityBoundary: z.string(),
  }),
  preview: z.object({
    mode: z.enum(["restricted_sample", "labeled_fixture"]),
    countsTowardReadiness: z.literal(false),
    label: z.string(),
    description: z.string(),
    reads: z.array(z.string()),
    produces: z.array(z.string()),
    visibleTo: z.array(z.string()),
    requiresApprovalFor: z.array(z.string()),
    blockedByPreflight: z.boolean(),
  }),
  latestReviewerReceipt: z.object({
    receiptId: z.string(),
    runId: z.string(),
    outcome: z.enum(["accepted", "rejected"]),
    reviewerEmployeeId: z.string(),
    reviewerRole: z.enum(["owner", "participant"]),
    evidenceDigest: z.string(),
    note: z.string(),
    acceptedAt: z.string(),
  }).nullable(),
  eligibleReviewRunId: z.string().nullable(),
  metrics: z.object({
    acceptedRealResultsCount: z.number().int(),
    verifiedShadowRunsCount: z.number().int(),
    verifiedRealRunsCount: z.number().int(),
    kickoffToFirstAcceptedMinutes: z.number().nullable(),
  }),
})
const Pack = z.object({
  definition: z.object({
    id: PackId,
    title: z.string(),
    objectiveClass: z.string(),
    evidenceRequirements: z.array(z.string()),
    approvalBoundaries: z.array(z.string()),
    terminalBlockedConditions: z.array(z.string()),
    verificationRules: z.array(z.string()),
  }),
  setting: z.object({ enabled: z.boolean(), defaultMode: Mode, revision: z.number().int() }),
  readiness: z.object({
    state: z.string(), eligible: z.boolean(), evaluatedAt: z.string(),
    gates: z.array(z.object({ code: z.string(), passed: z.boolean() })),
    metrics: z.object({ totalRuns: z.number(), verifiedRuns: z.number(), verificationCoverage: z.number() }),
  }),
  template: InstallationTemplate.optional(),
  installation: InstallationPreflight.optional(),
})
type OutcomePack = z.infer<typeof Pack>
type PackIdValue = z.infer<typeof PackId>
type PackMode = z.infer<typeof Mode>

function words(value: string) { return value.replaceAll("_", " ").toLowerCase() }
function verificationState(value: unknown): string | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null
  const state = (value as Record<string, unknown>).state
  return typeof state === "string" ? state : null
}

export function OutcomePacks({ root, run, onStart, preferredPack, setup = false, saved }: {
  saved?: import("../../../../finnor-os/packages/shared-types/src/employee-bots").SavedBot
  setup?: boolean
  root: PeWorldRootRef | null
  run: WorkAggregateView["outcomePack"]
  onStart?: (packId: PackIdValue, mode: PackMode, title: string, input: Record<string, unknown>) => Promise<void>
  preferredPack?: OutcomePackId
}) {
  const [open, setOpen] = useState(setup)
  const [catalog, setCatalog] = useState<OutcomePack[] | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [selected, setSelected] = useState<PackIdValue | null>(null)
  const [mode, setMode] = useState<PackMode>("approval")
  const [busy, setBusy] = useState(false)
  const [reviewBusy, setReviewBusy] = useState(false)
  const [reviewNote, setReviewNote] = useState("")
  const [reviewNotice, setReviewNotice] = useState<string | null>(null)
  const [reload, setReload] = useState(0)
  const [generalObjective, setGeneralObjective] = useState("")
  const [generalCheck, setGeneralCheck] = useState<DealMissionCheck>("closing_readiness")
  const checkGap = dealMissionGap(generalObjective, generalCheck)
  const dealId = root?.entityType === "pe_deal" ? root.entityId : null
  const canStart = Boolean(onStart)

  useEffect(() => {
    if (!open || !canStart) return
    let active = true
    setCatalog(null)
    setError(null)
    void centropyGet<unknown>("outcome-packs", dealId ? { dealId } : undefined).then((result) => {
      if (!active) return
      setCatalog(z.object({ packs: Pack.array() }).parse(result).packs)
      setError(null)
    }).catch((cause) => {
      if (active) setError(userMessage(cause, "Outcome Pack catalog unavailable"))
    })
    return () => { active = false }
  }, [open, reload, canStart, dealId])

  useEffect(() => {
    setSelected(setup && preferredPack ? preferredPack : null)
    if (setup) setMode("shadow")
    setGeneralObjective(saved?.brief ?? "")
    setGeneralCheck(saved?.check ?? "closing_readiness")
    setReviewNote("")
    setReviewNotice(null)
  }, [dealId, preferredPack, setup, saved?.brief, saved?.check])

  async function submitReviewerReceipt(pack: OutcomePack, outcome: "accepted" | "rejected") {
    const runId = pack.installation?.eligibleReviewRunId
    if (!runId || reviewBusy) return
    setReviewBusy(true)
    setError(null)
    setReviewNotice(null)
    try {
      const payload = buildReviewerReceiptPayload({
        packId: pack.definition.id,
        runId,
        outcome,
        note: reviewNote,
        expectedTemplateFingerprint: pack.installation?.templateFingerprint,
      })
      await centropyPost("outcome-packs/installations/review", payload)
      setReviewNote("")
      setReviewNotice(outcome === "accepted" ? "Independent reviewer acceptance recorded." : "Reviewer rejection recorded.")
      setReload((value) => value + 1)
    } catch (cause) {
      setError(userMessage(cause, "Reviewer receipt was not accepted"))
    } finally {
      setReviewBusy(false)
    }
  }

  async function start(pack: OutcomePack) {
    if (!dealId || busy || !onStart) return
    setBusy(true)
    setError(null)
    try {
      const general = pack.definition.id === "general_operator_objective"
      const input = general
        ? buildGeneralDealMissionInput({ dealId, mode, objective: generalObjective, check: generalCheck })
        : { dealId, mode }
      await onStart(pack.definition.id, mode, general ? generalObjective.trim() : pack.definition.title, input)
      setSelected(null)
      setOpen(false)
    } catch (cause) {
      setError(userMessage(cause, "The mission was not accepted"))
    } finally { setBusy(false) }
  }

  if (preferredPack && dealId && !onStart) return <p role="status">Mission setup is unavailable for this workspace.</p>
  if ((!dealId || !onStart) && !run) return null
  return <section className="ct-missions" aria-label="Outcome Pack missions">
    {run ? <div className="ct-missions__current">
      <span>{words(run.mode)}</span>
      <strong>{run.objective}</strong>
      <dl>
        <div><dt>Pack</dt><dd>{words(run.packId)}</dd></div>
        <div><dt>Run</dt><dd>{words(run.status)}</dd></div>
        <div><dt>Completion proof</dt><dd>{verificationState(run.finalVerification) ? words(verificationState(run.finalVerification)!) : "not recorded"}</dd></div>
        {run.latestAutonomyDecision ? <div><dt>Last authority decision</dt><dd>{words(run.latestAutonomyDecision.outcome)}</dd></div> : null}
      </dl>
      {run.blockedReason ? <p className="ct-missions__caveat">Blocked: {run.blockedReason}</p> : null}
      {run.latestAutonomyDecision?.reasonCodes.length ? <p className="ct-missions__caveat">Authority reasons: {run.latestAutonomyDecision.reasonCodes.map(words).join(", ")}</p> : null}
      <small>Progress and verification are read from this Work and its persisted Outcome Pack run.</small>
    </div> : null}
    {dealId && onStart ? <button type="button" className="ct-missions__toggle" aria-expanded={open} onClick={() => setOpen((value) => !value)}><ShieldCheck size={15} aria-hidden /> {preferredPack ? (open ? "Close installation review" : "Review bot installation") : (open ? "Close bounded missions" : "Explore bounded missions")} <ArrowRight size={14} aria-hidden /></button> : null}
    {open && onStart ? <div className="ct-missions__catalog">
      {preferredPack && catalog && !catalog.some(pack => pack.definition.id === preferredPack) &&
        <p role="status">This bot is unavailable for the selected deal.</p>}
      {setup ? <p>Check what this bot can read and what needs approval. A shadow run simulates effects. Starting a run creates work for this deal.</p> :
        <p>Deal missions bind one exact Deal to durable Work, an explicit success condition, and recorded evidence. Starting one changes the active Work in this Investigation.</p>}
      {!catalog && !error ? <p role="status">Reading mission readiness…</p> : null}
      {error ? <p className="ct-missions__error" role="alert">{error} <button type="button" onClick={() => { setError(null); setReload((value) => value + 1) }}>Retry</button></p> : null}
      {reviewNotice ? <p className="ct-missions__notice" role="status">{reviewNotice}</p> : null}
      {catalog?.filter(pack => !preferredPack || pack.definition.id === preferredPack).map((pack) => <article key={pack.definition.id}>
        <button type="button" className="ct-missions__pack" aria-expanded={selected === pack.definition.id} onClick={() => { setSelected(selected === pack.definition.id ? null : pack.definition.id); setReviewNote(""); setReviewNotice(null); setMode(!setup && ["APPROVAL_CERTIFIED", "AUTOPILOT_ELIGIBLE"].includes(pack.readiness.state) ? "approval" : "shadow") }}><span><strong>{pack.definition.title}</strong><small><span className="ct-facts"><span>{pack.installation ? `${formatInstallationStage(pack.installation.stage)} ` : ""}{pack.readiness.state.replaceAll("_", " ")}</span><span>{pack.setting.enabled ? "enabled" : "disabled"}</span></span></small></span><ArrowRight size={15} aria-hidden /></button>
        {selected === pack.definition.id ? <div className="ct-missions__review">
          {pack.template && pack.installation ? <div className="ct-missions__install">
            <div className="ct-missions__install-head">
              <span className={`ct-missions__stage ${isInstallationStageAccepted(pack.installation.stage) ? "ct-missions__stage--ready" : pack.installation.preview.blockedByPreflight ? "ct-missions__stage--blocked" : ""}`}>
                {isInstallationStageAccepted(pack.installation.stage) ? <CheckCircle2 size={12} aria-hidden /> : <CircleAlert size={12} aria-hidden />}
                {formatInstallationStage(pack.installation.stage)}
              </span>
              <small><span className="ct-facts"><span>Template v{pack.template.templateVersion}</span><span>Budget {pack.template.runBudget.maxSteps} steps / {pack.template.runBudget.maxActions} actions</span><span>{pack.template.runBudget.defaultDeadlineMinutes}m deadline</span></span></small>
            </div>
            <p>{pack.template.responsibilitySummary}</p>
            {pack.installation.missingItems.length > 0 ? <ul className="ct-missions__checks">
              {pack.installation.missingItems.map((item) => <li key={item} className="ct-missions__caveat"><CircleAlert size={12} aria-hidden /> {item}</li>)}
            </ul> : null}
            {pack.installation.sourceChecks.length > 0 ? <dl className="ct-missions__sources">
              {pack.installation.sourceChecks.map((source) => <div key={source.capability}>
                <dt>{source.label} ({source.required ? "required" : "optional"})</dt>
                <dd>{words(source.status)}{source.connectionStatus ? ` conn ${words(source.connectionStatus)}` : ""}{source.freshnessState ? ` ${words(source.freshnessState)}` : ""}{source.missingScopes.length > 0 ? ` missing scopes: ${source.missingScopes.join(", ")}` : ""}</dd>
              </div>)}
            </dl> : null}
            <div className="ct-missions__preview">
              <strong>{pack.installation.preview.label}</strong>
              <p>{pack.installation.preview.description}</p>
              <p>Reads: {pack.installation.preview.reads.join(", ")}</p>
              <p>Produces: {pack.installation.preview.produces.join(", ")}</p>
              <p>Visible to: {pack.installation.preview.visibleTo.join(", ")}</p>
              <p>Requires approval for: {pack.installation.preview.requiresApprovalFor.join(", ")}</p>
              <small>Rollback: {pack.template.rollbackPolicy.pauseBehavior} Simulated previews never count toward readiness.</small>
            </div>
            {pack.installation.latestReviewerReceipt ? <div className="ct-missions__receipt">
              <strong>Latest reviewer receipt: {words(pack.installation.latestReviewerReceipt.outcome)}</strong>
              <p><span className="ct-facts"><span>Run {pack.installation.latestReviewerReceipt.runId.slice(0, 8)}</span><span>Reviewer {pack.installation.latestReviewerReceipt.reviewerEmployeeId.slice(0, 8)} ({pack.installation.latestReviewerReceipt.reviewerRole})</span><span>Digest {pack.installation.latestReviewerReceipt.evidenceDigest.slice(0, 12)}</span></span></p>
              <p>{pack.installation.latestReviewerReceipt.note}</p>
            </div> : null}
            {pack.installation.eligibleReviewRunId ? <div className="ct-missions__receipt">
              <strong>Independent reviewer acceptance (run {pack.installation.eligibleReviewRunId.slice(0, 8)})</strong>
              <small>{pack.template.reviewerContract.roleDescription}. {pack.installation.permissionCheck.visibilityBoundary}</small>
              {pack.installation.permissionCheck.canReview ? <>
                <label>Reviewer acceptance note <textarea value={reviewNote} maxLength={2_000} onChange={(event) => setReviewNote(event.target.value)} placeholder="Record what you verified on this real run before accepting installation readiness" /></label>
                <div className="ct-missions__actions">
                  <button type="button" className="ct-missions__start" disabled={reviewBusy || !reviewNote.trim()} onClick={() => void submitReviewerReceipt(pack, "accepted")}>{reviewBusy ? "Recording…" : "Accept first real result"}</button>
                  <button type="button" className="ct-missions__reject" disabled={reviewBusy || !reviewNote.trim()} onClick={() => void submitReviewerReceipt(pack, "rejected")}>Reject result</button>
                </div>
              </> : <small>Current role ({pack.installation.permissionCheck.actorRole}) cannot sign installation acceptance; an eligible workspace owner must review this real run.</small>}
            </div> : <small>Installation readiness requires a verified real run accepted by an independent reviewer ({pack.installation.metrics.verifiedShadowRunsCount} shadow, {pack.installation.metrics.verifiedRealRunsCount} verified real, {pack.installation.metrics.acceptedRealResultsCount} accepted).</small>}
          </div> : null}
          <p>Evidence: {pack.definition.evidenceRequirements.join(", ")}</p>
          <p>Human boundaries: {pack.definition.approvalBoundaries.join(", ")}</p>
          <p>Verification: {pack.definition.verificationRules.join(", ")}</p>
          <p>Recorded runs: {pack.readiness.metrics.verifiedRuns} verified of {pack.readiness.metrics.totalRuns} terminal; coverage {Math.round(pack.readiness.metrics.verificationCoverage * 100)}%.</p>
          {pack.readiness.gates.some((gate) => !gate.passed) ? <p className="ct-missions__caveat"><CircleAlert size={13} aria-hidden /> Autopilot gates unmet: {pack.readiness.gates.filter((gate) => !gate.passed).map((gate) => words(gate.code)).join(", ")}.</p> : null}
          {pack.definition.id === "general_operator_objective" ? <>
            <p>Choose the Deal condition to verify. Payments, renewals and other outcomes need separate evidence.</p>
            {checkGap && <p role="status">{checkGap} <button type="button" disabled={busy} onClick={() => setGeneralObjective(dealChecks[generalCheck].sample)}>{generalObjective.trim() ? "Replace objective with this check" : "Use this check"}</button></p>}
            <label>Objective <textarea value={generalObjective} maxLength={10_000} onChange={(event) => setGeneralObjective(event.target.value)} placeholder="State the bounded outcome for this Deal" /></label>
            <label>Completion check <select value={generalCheck} onChange={(event) => setGeneralCheck(event.target.value as DealMissionCheck)}><option value="closing_readiness">Closing readiness is eligible</option><option value="open_requests">No open Deal requests</option><option value="critical_dependencies">No unresolved critical dependencies</option></select></label>
          </> : null}
          <>
            <label>Execution mode <select value={mode} onChange={(event) => setMode(Mode.parse(event.target.value))}><option value="shadow">Shadow: hypothetical effects</option><option value="approval" disabled={!(["APPROVAL_CERTIFIED", "AUTOPILOT_ELIGIBLE"].includes(pack.readiness.state))}>Approval: human gates</option><option value="autopilot" disabled={!pack.readiness.eligible}>Autopilot: eligible grant required</option></select></label>
            <button type="button" className="ct-missions__start" disabled={busy || !pack.setting.enabled || !dealId || (pack.definition.id === "general_operator_objective" && Boolean(checkGap)) || (mode === "autopilot" && !pack.readiness.eligible)} onClick={() => void start(pack)}>{busy ? "Starting…" : `Start for Deal ${dealId?.slice(0, 8)}`} <ArrowRight size={14} aria-hidden /></button>
          </>
          <small>Current readiness is a catalog evaluation. The runtime still checks policy and authority for each effect.</small>
        </div> : null}
      </article>)}
    </div> : null}
  </section>
}

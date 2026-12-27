"use client"

import { useEffect, useMemo, useRef, useState, type FormEvent } from "react"
import { ArrowRight, RotateCcw } from "lucide-react"
import { centropyGet, centropyPost } from "@/components/centropy/lib/api"
import type { UnderwritingBranchExecutionProof, UnderwritingLineage, UnderwritingRun, UnderwritingRunDiff, UnderwritingValue, UnderwritingWorkspace } from "@/components/centropy/product/contracts"
import { editableCanvasScenarioInputs, formatSignedUnderwritingDelta, formatUnderwritingDisplayValue, formatUnderwritingValue, inputChangeKindLabel, matchingBaseRun, parseCanvasScenarioValue, underwritingPeriodLabel } from "@/components/centropy/product/scenario-branch-model"
import { useProductRequest } from "@/components/centropy/product/useProductRequest"
import { UnderwritingResponsibility } from "./UnderwritingResponsibility"
import { UnderwritingSensitivityLab } from "./UnderwritingSensitivityLab"
import { DecisionSlicePanel } from "./DecisionSlicePanel"
import { useCentropyAuth as useJarvisAuth } from "@/components/centropy/lib/centropy-auth"
import { userMessage } from "../lib/user-message"

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i
const label = (value: string) => value.replace(/^output[._]/i, "").replace(/[._]/g, " ").replace(/([a-z0-9])([A-Z])/g, "$1 $2").toLowerCase()
const dated = (value: string) => new Date(value).toLocaleString([], { dateStyle: "medium", timeStyle: "short" })

type ScenarioChange = { nodeId: string; value: UnderwritingValue; baseValue: UnderwritingValue | null; unit: string }
type ReviewedChange = { signature: string; baseId: string; changes: ScenarioChange[]; name: string; reason: string }

export function UnderwritingScenarioLab({ workspace, writable, onRefresh, workId = null }: { workspace: UnderwritingWorkspace; writable: boolean; onRefresh: () => void; workId?: string | null }) {
  const auth = useJarvisAuth()
  const baseScope = `${auth.session?.user.id ?? "anonymous"}:${workId}:${workspace.investmentCase.id}`
  const baseStorageKey = `finnor-scenario-base:${baseScope}`
  const [baseSelection, setBaseSelection] = useState({ scope: "", id: "" })
  const [branchId, setBranchId] = useState("")
  const [nodeId, setNodeId] = useState("")
  const [raw, setRaw] = useState("")
  const [name, setName] = useState("")
  const [reason, setReason] = useState("")
  const [staged, setStaged] = useState<ScenarioChange[]>([])
  const [reviewed, setReviewed] = useState<ReviewedChange | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [notice, setNotice] = useState<string | null>(null)
  const [writing, setWriting] = useState<"idle" | "recording" | "running">("idle")
  const [pendingScenarioId, setPendingScenarioId] = useState<string | null>(null)
  const [outputId, setOutputId] = useState<string | null>(null)
  const [branchDismissed, setBranchDismissed] = useState(false)
  const [executionProofs, setExecutionProofs] = useState<Record<string, UnderwritingBranchExecutionProof>>({})
  const writeLock = useRef(false)

  const baseRuns = useMemo(() => workspace.runs.filter((run) => !run.scenarioId && !run.sensitivityCell).sort((left, right) => Date.parse(right.computedAt) - Date.parse(left.computedAt)), [workspace.runs])
  const baseId = baseSelection.scope === baseScope ? baseSelection.id : ""
  useEffect(() => {
    const stored = sessionStorage.getItem(baseStorageKey)
    const id = stored && UUID.test(stored) && baseRuns.some(run => run.id === stored) ? stored : ""
    if (stored && !id) sessionStorage.removeItem(baseStorageKey)
    setBaseSelection({ scope: baseScope, id })
  }, [baseScope, baseStorageKey, baseRuns])
  function selectBase(id: string) {
    if (!baseRuns.some(run => run.id === id)) return
    sessionStorage.setItem(baseStorageKey, id)
    setBaseSelection({ scope: baseScope, id })
  }
  const base = baseRuns.find((run) => run.id === baseId) ?? baseRuns[0] ?? null
  const editable = useMemo(() => editableCanvasScenarioInputs(base), [base])
  const activeInput = editable.find((input) => input.nodeId === nodeId) ?? editable[0] ?? null
  const branchRuns = workspace.runs.filter((run) => run.scenarioId && base && matchingBaseRun(workspace.runs, run, base.id) && workspace.scenarios.some((scenario) => scenario.id === run.scenarioId && scenario.modelVersionId === run.modelVersionId))
    .sort((left, right) => Date.parse(right.computedAt) - Date.parse(left.computedAt))
  const branch = branchDismissed ? null : (branchId ? branchRuns.find((run) => run.id === branchId) ?? null : branchRuns[0] ?? null)
  const scenario = workspace.scenarios.find((item) => item.id === branch?.scenarioId) ?? null
  const activeExecutionProof = branch ? executionProofs[branch.id] ?? null : null
  const unrunScenarios = workspace.scenarios.filter((item) => item.modelVersionId === base?.modelVersionId && !workspace.runs.some((run) => run.scenarioId === item.id))
  const draftSignature = JSON.stringify([base?.id, name.trim(), reason.trim(), staged, activeInput?.nodeId, raw])
  const proposedSeries = activeInput?.shape === "series" && activeInput.value && typeof activeInput.value === "object"
    ? (raw ? JSON.parse(raw) : activeInput.value) as Record<string, string | boolean> : null
  const currentReview = reviewed?.signature === draftSignature ? reviewed : null
  const modelVersion = workspace.modelVersions.find((item) => item.id === base?.modelVersionId)
  const model = workspace.models.find((item) => item.id === modelVersion?.modelId)

  const pairKey = base && branch ? `${base.id}:${branch.id}` : ""
  const diffResource = useProductRequest({
    enabled: Boolean(base && branch), key: pairKey,
    load: async () => {
      const result = await centropyGet<UnderwritingRunDiff>("underwriting/runs/diff", { left: base!.id, right: branch!.id })
      if (result.leftRunId !== base!.id || result.rightRunId !== branch!.id || !result.changedInputs || !result.changedOutputs) throw new Error("The comparison did not match these persisted runs.")
      return result
    },
  })
  const diff = diffResource.data && base && branch && diffResource.data.leftRunId === base.id && diffResource.data.rightRunId === branch.id ? diffResource.data : null
  const lineageResource = useProductRequest({
    enabled: Boolean(branch && outputId && diff?.changedOutputs[outputId]), key: branch && outputId ? `${branch.id}:${outputId}` : "",
    load: async () => {
      const data = await centropyGet<UnderwritingLineage>(`underwriting/runs/${branch!.id}/explain`, { nodeId: outputId! })
      if (data.nodeId !== outputId) throw new Error("The lineage response did not match the selected output.")
      return { runId: branch!.id, data }
    },
  })
  const lineage = lineageResource.data && branch && outputId && lineageResource.data.runId === branch.id && lineageResource.data.data.nodeId === outputId ? lineageResource.data.data : null

  function proposedChange(input: NonNullable<typeof activeInput>, valueText: string): ScenarioChange {
    const value = parseCanvasScenarioValue(input, valueText)
    if (JSON.stringify(value) === JSON.stringify(input.value)) throw new Error(`The proposed value for ${label(input.nodeId)} matches the base input.`)
    return { nodeId: input.nodeId, value, baseValue: input.value, unit: input.unit }
  }

  function stageChange() {
    setError(null)
    setReviewed(null)
    if (!activeInput) return
    try {
      const change = proposedChange(activeInput, raw)
      setStaged((current) => [...current.filter((item) => item.nodeId !== change.nodeId), change])
      setRaw("")
      setPendingScenarioId(null)
    } catch (cause) { setError(userMessage(cause, "This input cannot be staged.")) }
  }

  function review(event: FormEvent) {
    event.preventDefault()
    setError(null)
    setReviewed(null)
    if (!base || !activeInput) return
    try {
      const changes = [...staged]
      if (raw.trim()) {
        const change = proposedChange(activeInput, raw)
        const prior = changes.findIndex((item) => item.nodeId === change.nodeId)
        if (prior >= 0) changes[prior] = change
        else changes.push(change)
      }
      if (!changes.length) throw new Error("Add at least one changed input before reviewing this branch.")
      if (changes.length > 100) throw new Error("A branch cannot change more than 100 model inputs.")
      const scenarioName = name.trim()
      const scenarioReason = reason.trim()
      if (!scenarioName || scenarioName.length > 240) throw new Error("Name this scenario in 1–240 characters.")
      if (!scenarioReason || scenarioReason.length > 1_000) throw new Error("Record the reason in 1–1,000 characters.")
      setReviewed({ signature: draftSignature, baseId: base.id, changes, name: scenarioName, reason: scenarioReason })
    } catch (cause) { setError(userMessage(cause, "This input cannot be reviewed.")) }
  }

  async function runPersistedScenario(scenarioId: string, selectedBase: UnderwritingRun) {
    setWriting("running")
    const result = await centropyPost<{ id: string; executionProof?: UnderwritingBranchExecutionProof }>("underwriting/runs", {
      investmentCaseId: workspace.investmentCase.id, modelVersionId: selectedBase.modelVersionId,
      worldAt: selectedBase.worldAt, scenarioId, baseRunId: selectedBase.id,
      idempotencyKey: `centropy-scenario:${scenarioId}:${selectedBase.id}`,
    })
    if (!UUID.test(result.id)) throw new Error("The underwriting engine did not return a persisted run ID.")
    if (result.executionProof) {
      setExecutionProofs((current) => ({ ...current, [result.id]: result.executionProof! }))
    }
    setBranchDismissed(false)
    setBranchId(result.id)
    setPendingScenarioId(null)
    setNotice("The scenario run was persisted. Loading the engine comparison.")
    onRefresh()
  }

  function returnToParentBasis() {
    setBranchDismissed(true)
    setBranchId("")
    setOutputId(null)
    setStaged([])
    setRaw("")
    setReviewed(null)
    setPendingScenarioId(null)
    setNotice("Returned to the immutable parent basis. Persisted branches remain available.")
  }

  async function recordAndRun() {
    if (!currentReview || !base || !writable || writeLock.current) return
    writeLock.current = true
    setError(null)
    setNotice(null)
    try {
      setWriting("recording")
      const created = await centropyPost<{ id: string }>("underwriting/scenarios", {
        investmentCaseId: workspace.investmentCase.id, modelVersionId: base.modelVersionId,
        scenario: { schemaVersion: "underwriting-scenario.v1", name: currentReview.name, overrides: currentReview.changes.map((change) => ({ nodeId: change.nodeId, value: change.value, reason: currentReview.reason })) },
      })
      if (!UUID.test(created.id)) throw new Error("The underwriting engine did not return a persisted scenario ID.")
      setPendingScenarioId(created.id)
      onRefresh()
      await runPersistedScenario(created.id, base)
    } catch (cause) {
      setError(userMessage(cause, "The scenario could not be completed."))
      onRefresh()
    } finally { writeLock.current = false; setWriting("idle") }
  }

  async function retryRun(scenarioId: string) {
    if (!base || !writable || writeLock.current) return
    writeLock.current = true
    setError(null)
    try { await runPersistedScenario(scenarioId, base) }
    catch (cause) { setError(userMessage(cause, "The scenario run failed.")); onRefresh() }
    finally { writeLock.current = false; setWriting("idle") }
  }

  return <section className="ct-scenario-lab" aria-label="Underwriting scenario laboratory">
    <header><h4 title="Changing an assumption leaves the original calculation intact.">Test assumptions</h4></header>
    {!base ? <p>No persisted base run is available for a scenario branch.</p> : <>
      <div className="ct-scenario-lab__base"><label>Base run<select value={base.id} onChange={(event) => { selectBase(event.target.value); setBranchDismissed(false); setBranchId(""); setOutputId(null); setReviewed(null); setPendingScenarioId(null); setStaged([]); setRaw("") }}>{baseRuns.map((run) => <option key={run.id} value={run.id}>{dated(run.computedAt)} {run.id.slice(0, 8)} {run.validity}</option>)}</select></label><div><strong>{model?.name ?? "Underwriting model"}</strong><span><span className="ct-facts"><span>{modelVersion?.versionKey ?? "Version unavailable"}</span><span>world at {dated(base.worldAt)}</span><span>result {base.resultHash.slice(0, 10)}</span></span></span></div></div>
      {!writable ? <p className="ct-scenario-lab__error">The underwriting source is not current. Refresh Canvas before recording or running a scenario.</p> : null}
      {modelVersion && base.status === "SUCCEEDED" && base.validity === "VALID" &&
        <UnderwritingResponsibility key={base.id} caseId={workspace.investmentCase.id} modelId={modelVersion.modelId}
          runId={base.id} writable={writable && writing === "idle"} />}
      <div className="ct-scenario-lab__grid"><form onSubmit={review}><span className="ct-scenario-lab__step">01 / Set a branch</span>
        {editable.length ? <><label>Input<select value={activeInput?.nodeId ?? ""} onChange={(event) => { setNodeId(event.target.value); setRaw(""); setReviewed(null); setPendingScenarioId(null) }}>{editable.map((input) => <option key={input.nodeId} value={input.nodeId}>{label(input.nodeId)}</option>)}</select></label>
          <div className="ct-scenario-lab__baseline"><span>Recorded base value</span><strong>{formatUnderwritingValue(activeInput?.value)} <small>{activeInput?.unit}</small></strong><span><span className="ct-facts"><span>{activeInput?.truthClass}</span><span>{activeInput?.status}</span></span></span></div>
          {proposedSeries ? <fieldset className="ct-scenario-periods"><legend>Proposed period values {activeInput?.unit}</legend>{Object.entries(proposedSeries).map(([period, amount]) => <label key={period}>Proposed value {underwritingPeriodLabel(period)}{activeInput?.valueType === "boolean" ? <select value={String(amount)} onChange={(event) => { setRaw(JSON.stringify({ ...proposedSeries, [period]: event.target.value === "true" })); setReviewed(null); setPendingScenarioId(null) }}><option value="true">True</option><option value="false">False</option></select> : <input type={activeInput?.valueType === "date" ? "date" : "text"} inputMode={activeInput?.valueType === "decimal" ? "decimal" : undefined} value={String(amount)} onChange={(event) => { setRaw(JSON.stringify({ ...proposedSeries, [period]: event.target.value })); setReviewed(null); setPendingScenarioId(null) }} />}</label>)}</fieldset> : <label>Proposed value {activeInput?.valueType}{activeInput?.valueType === "boolean" ? <select value={raw} onChange={(event) => { setRaw(event.target.value); setReviewed(null); setPendingScenarioId(null) }}><option value="">Choose value</option><option value="true">True</option><option value="false">False</option></select> : <input type={activeInput?.valueType === "date" ? "date" : "text"} inputMode={activeInput?.valueType === "decimal" ? "decimal" : undefined} value={raw} onChange={(event) => { setRaw(event.target.value); setReviewed(null); setPendingScenarioId(null) }} placeholder={activeInput?.valueType === "decimal" ? "Exact decimal, e.g. 0.09" : "New value"} />}</label>}
          {proposedSeries ? <p className="ct-scenario-lab__series-note">Each recorded period remains explicit. Rates use decimal values: 0.07 means 7%.</p> : null}
          <button type="button" className="ct-scenario-lab__button" onClick={stageChange} disabled={!raw.trim()}>Add input to branch</button>
          {staged.length ? <div className="ct-scenario-lab__staged"><strong><span className="ct-facts"><span>Branch inputs</span><span>{staged.length}</span></span></strong>{staged.map((change) => <div key={change.nodeId}><span>{label(change.nodeId)}: {formatUnderwritingValue(change.baseValue)} <ArrowRight size={12} /> {formatUnderwritingValue(change.value)}</span><button type="button" onClick={() => { setStaged((current) => current.filter((item) => item.nodeId !== change.nodeId)); setReviewed(null); setPendingScenarioId(null) }} aria-label={`Remove ${label(change.nodeId)}`}>Remove</button></div>)}</div> : null}
          <label>Scenario name<input value={name} maxLength={240} onChange={(event) => { setName(event.target.value); setReviewed(null); setPendingScenarioId(null) }} placeholder="Revenue downside" /></label>
          <label>Reason<textarea value={reason} maxLength={1000} rows={2} onChange={(event) => { setReason(event.target.value); setReviewed(null); setPendingScenarioId(null) }} placeholder="Question this change tests" /></label>
          <button type="submit" className="ct-scenario-lab__button">Review exact changes <ArrowRight size={15} /></button>
          {currentReview ? <div className="ct-scenario-lab__review"><span><span className="ct-facts"><span>Reviewed</span><span>Awaiting results</span></span></span><strong>{currentReview.changes.length} changed model input{currentReview.changes.length === 1 ? "" : "s"}</strong>{currentReview.changes.map((change) => <p key={change.nodeId}>{label(change.nodeId)}: {formatUnderwritingValue(change.baseValue)} <ArrowRight size={14} /> {formatUnderwritingValue(change.value)} <small>{change.unit}</small></p>)}<small>{currentReview.reason}</small><button type="button" disabled={!writable || writing !== "idle"} onClick={() => void (pendingScenarioId ? retryRun(pendingScenarioId) : recordAndRun())}>{writing === "recording" ? "Recording scenario…" : writing === "running" ? "Running model…" : pendingScenarioId ? "Retry recorded scenario run" : "Record scenario and run model"}</button></div> : null}</> : <p>This base run has no resolved model inputs supported by this editor.</p>}
        {pendingScenarioId ? <p className="ct-scenario-lab__notice">Scenario {pendingScenarioId.slice(0, 8)} is recorded. A failed or interrupted run can be retried below after refresh.</p> : null}
        {error ? <p role="alert" className="ct-scenario-lab__error">{error}</p> : null}{notice ? <p role="status" className="ct-scenario-lab__notice">{notice}</p> : null}
      </form><div className="ct-scenario-lab__comparison"><span className="ct-scenario-lab__step">02 / Read consequences</span>
        {unrunScenarios.length ? <div className="ct-scenario-lab__unrun"><strong>Recorded scenarios awaiting a run</strong>{unrunScenarios.map((item) => <div key={item.id}><span>{item.name}</span><button type="button" disabled={!writable || writing !== "idle"} onClick={() => void retryRun(item.id)}>Run</button></div>)}</div> : null}
        {branchRuns.length ? <label>Persisted branch<select value={branch?.id ?? ""} onChange={(event) => { const next = event.target.value; setBranchDismissed(!next); setBranchId(next); setOutputId(null) }}>{branchDismissed ? <option value="">Parent basis only (no branch selected)</option> : null}{branchId && !branch && !branchDismissed ? <option value="" disabled>New run awaiting refresh</option> : null}{branchRuns.map((run) => <option key={run.id} value={run.id}>{workspace.scenarios.find((item) => item.id === run.scenarioId)?.name ?? "Scenario"} {dated(run.computedAt)}</option>)}</select></label> : null}
        {branchId && !branch && !branchDismissed ? <p>New persisted run {branchId.slice(0, 8)} has not appeared in this source snapshot. Refresh Canvas to check it.</p> : null}
        {branch ? <><div className="ct-scenario-lab__pair"><span>Original<br /><strong>{base.id.slice(0, 8)}</strong></span><ArrowRight size={17} /><span>Scenario<br /><strong>{scenario?.name ?? branch.id.slice(0, 8)}</strong></span><button type="button" className="ct-scenario-lab__revert" onClick={returnToParentBasis}><RotateCcw size={13} /> Return to parent</button></div>
          <div className="ct-scenario-lab__basis">
            <span title={`Parent run ${base.id} input hash ${base.inputHash} result hash ${base.resultHash}`}>Parent basis: <strong>{base.id.slice(0, 8)}</strong><span className="ct-facts"><span>input {base.inputHash.slice(0, 10)}</span><span>result {base.resultHash.slice(0, 10)}</span><span>immutable, never rebased or promoted</span></span></span>
            {branch.inputSnapshot.parentBasis ? <span title={`Pinned parent ${branch.inputSnapshot.parentBasis.parentRunId} input ${branch.inputSnapshot.parentBasis.parentInputHash} result ${branch.inputSnapshot.parentBasis.parentResultHash} source cut ${branch.inputSnapshot.parentBasis.sourceCutDigest}`}>Pinned ref: <strong>{branch.inputSnapshot.parentBasis.parentRunId.slice(0, 8)}</strong><span className="ct-facts"><span>source cut {branch.inputSnapshot.parentBasis.sourceCutDigest.slice(0, 10)}</span><span>rebased: {String(branch.inputSnapshot.parentBasis.rebased)}</span><span>promoted: {String(branch.inputSnapshot.parentBasis.promoted)}</span></span></span> : null}
            {activeExecutionProof ? <span className="ct-scenario-lab__proof">{activeExecutionProof.mode === "EXACT_INCREMENTAL" ? `Exact incremental ${activeExecutionProof.recomputedNodeCount}/${activeExecutionProof.totalNodeCount} recomputed ${activeExecutionProof.reusedNodeCount} reused` : `Full fallback (${activeExecutionProof.fallbackReason ?? "conservative"}) ${activeExecutionProof.recomputedNodeCount}/${activeExecutionProof.totalNodeCount} nodes`}</span> : null}
          </div>
          {diffResource.status === "loading" && !diff ? <p>Reading the persisted run comparison…</p> : null}
          {diffResource.error ? <p role="alert" className="ct-scenario-lab__error">{diffResource.error} <button type="button" onClick={diffResource.reload}>Retry</button></p> : null}
          {diff ? <><div className="ct-scenario-lab__counts"><span><strong>{Object.keys(diff.changedOutputs).length}</strong> outputs changed</span><span><strong>{Object.keys(diff.changedInputs).length}</strong> inputs changed</span><span><strong>{diff.changedChecks.length}</strong> checks changed</span>{diff.inputChangesByKind ? <><span><strong>{diff.inputChangesByKind.assumptionChangedIds.length}</strong> assumption</span>{diff.inputChangesByKind.sourceDataChangedIds.length ? <span><strong>{diff.inputChangesByKind.sourceDataChangedIds.length}</strong> source data</span> : null}{diff.inputChangesByKind.truthStatusChangedIds.length ? <span><strong>{diff.inputChangesByKind.truthStatusChangedIds.length}</strong> truth status</span> : null}</> : null}</div>
            {diff.modelVersionChanged || diff.modelSemanticHashChanged || diff.engineVersionChanged || diff.artifactBindingChanged || diff.worldAtChanged || diff.sourceCutChanged || Object.keys(diff.changedInputs).some((id) => !scenario?.definition.overrides.some((override) => override.nodeId === id)) ? <p className="ct-scenario-lab__caveat">Other model, engine, source-cut, binding, or input changes are present. This comparison does not isolate the proposed assumption’s effect.</p> : null}
            {diff.interactionAnalysis?.hasNonAdditiveInteraction ? <p className="ct-scenario-lab__caveat" role="status">Non-additive multi-input interaction detected: standalone assumption effects do not sum to the joint outcome.</p> : null}
            {Object.entries(diff.changedOutputs).length ? <div className="ct-scenario-lab__outputs">{Object.entries(diff.changedOutputs).map(([id, change]) => {
              const unit = branch.result.outputs[id]?.unit ?? base.result.outputs[id]?.unit
              const interaction = diff.interactionAnalysis?.outputs[id]
              return <button key={id} type="button" aria-pressed={outputId === id} onClick={() => setOutputId(id)}><strong>{label(id)}</strong><span title={`Exact source values: ${formatUnderwritingValue(change.left)} → ${formatUnderwritingValue(change.right)}`}>{formatUnderwritingDisplayValue(change.left, base.result.outputs[id]?.unit)} <ArrowRight size={13} /> {formatUnderwritingDisplayValue(change.right, branch.result.outputs[id]?.unit)}</span><small>{diff.causalAttribution === "DEPENDENCY_GRAPH" ? (diff.causalChangedInputsByOutput[id] ?? []).length ? `Dependency path: ${(diff.causalChangedInputsByOutput[id] ?? []).map(label).join(", ")}` : "No changed input on the recorded dependency path" : "Dependency attribution unavailable"}</small>{interaction && diff.interactionAnalysis?.multiInput ? <small className="ct-scenario-lab__interaction"><span className="ct-facts"><span>{interaction.classification === "NON_ADDITIVE_INTERACTION" ? "Non-additive interaction" : interaction.classification === "EXACTLY_ADDITIVE" ? "Exactly additive" : interaction.classification === "INDETERMINATE_STANDALONE_FAILURE" ? "Indeterminate (standalone run failed)" : "Single-input effect"}</span><span>Joint {formatSignedUnderwritingDelta(interaction.jointDelta, unit)}</span><span>Standalone sum {formatSignedUnderwritingDelta(interaction.sumOfStandaloneDeltas, unit)}</span><span>Residual {formatSignedUnderwritingDelta(interaction.interactionResidual, unit)}</span></span></small> : null}</button>
            })}</div> : <p>No output value changed between these two persisted runs.</p>}
            {outputId && diff.changedOutputs[outputId] ? <div className="ct-scenario-lab__lineage"><strong>Why did {label(outputId)} change?</strong>{lineageResource.status === "loading" && !lineage ? <p>Reading exact output lineage…</p> : null}{lineageResource.error ? <p role="alert">{lineageResource.error}</p> : null}{lineage ? <><p>{lineage.calculation}</p><small><span className="ct-facts"><span>{lineage.directDependencies.length ? `Direct dependencies: ${lineage.directDependencies.map(label).join(", ")}` : "No direct dependencies"}</span><span>{lineage.sourceProvenance.length} source references</span></span></small></> : null}{diff.interactionAnalysis?.outputs[outputId] && diff.interactionAnalysis.multiInput ? <div className="ct-scenario-lab__standalone"><strong>Standalone vs joint decomposition</strong>{diff.interactionAnalysis.outputs[outputId]!.standaloneEffects.map((effect) => <small key={effect.nodeId}>{label(effect.nodeId)} alone: {formatSignedUnderwritingDelta(effect.standaloneDelta, branch.result.outputs[outputId]?.unit ?? base.result.outputs[outputId]?.unit)}</small>)}</div> : null}</div> : null}
            {Object.keys(diff.changedInputs).length ? <details><summary><span className="ct-facts"><span>Changed input snapshots</span><span>{Object.keys(diff.changedInputs).length}</span></span></summary>{Object.entries(diff.changedInputs).map(([id, change]) => <div className="ct-scenario-lab__input-change" key={id}><strong>{label(id)} <em className="ct-scenario-lab__tag">{inputChangeKindLabel(diff.inputChangesByKind?.byNodeId[id]?.kind)}</em></strong><span>{formatUnderwritingValue(change.left?.value)} <ArrowRight size={12} /> {formatUnderwritingValue(change.right?.value)}</span></div>)}</details> : null}
          </> : null}</> : branchDismissed ? <p><span className="ct-facts"><span>Viewing the immutable parent basis ({base.id.slice(0, 8)}</span><span>{base.resultHash.slice(0, 10)}). Select a persisted branch above to compare.</span></span></p> : branchId ? null : <p>No persisted branch run exists for this base run yet.</p>}
      </div></div>
      <UnderwritingSensitivityLab key={base.id} workspace={workspace} base={base} writable={writable} onRefresh={onRefresh} />
    </>}
    <DecisionSlicePanel workId={workId} investmentCaseId={workspace.investmentCase.id} modelVersionId={base?.modelVersionId ?? workspace.modelVersions[0]?.id ?? null} scenarioIds={branch?.scenarioId ? [branch.scenarioId] : []} writable={writable && baseSelection.scope === baseScope} onRefresh={onRefresh} />
  </section>
}

"use client"

import { useMemo, useState, type FormEvent } from "react"
import { z } from "zod"
import { centropyGet, centropyPost } from "@/components/centropy/lib/api"
import type { UnderwritingRun, UnderwritingWorkspace } from "@/components/centropy/product/contracts"
import { formatUnderwritingDisplayValue, formatUnderwritingValue } from "@/components/centropy/product/scenario-branch-model"
import { checkSensitivityGrid, parseSensitivityAxis, sensitivityOutput, sensitivityScale } from "@/components/centropy/product/sensitivity-model"
import { useProductRequest } from "@/components/centropy/product/useProductRequest"
import { userMessage } from "../lib/user-message"

const UUID = z.string().uuid()
const ValueSchema = z.union([z.string(), z.boolean(), z.record(z.string(), z.union([z.string(), z.boolean()]))])
const SensitivitySchema = z.object({
  id: UUID, baseRunId: UUID, name: z.string(), status: z.string(), cellCount: z.number().int().nonnegative(), complete: z.boolean(),
  definition: z.object({ rowAxis: z.object({ nodeId: z.string(), values: z.array(ValueSchema) }), columnAxis: z.object({ nodeId: z.string(), values: z.array(ValueSchema) }).optional(), outputNodeIds: z.array(z.string()) }),
  cells: z.array(z.object({ rowIndex: z.number().int(), columnIndex: z.number().int(), runId: UUID, runStatus: z.string(), runValidity: z.string(), result: z.object({
    outputs: z.record(z.string(), z.object({ value: ValueSchema, unit: z.string().optional(), currency: z.string().optional() })),
    failure: z.object({ code: z.string() }).optional(),
  }) })),
})
type ReviewedSweep = { baseRunId: string; name: string; rowNodeId: string; rowValues: Array<string | boolean | Record<string, string | boolean>>; columnNodeId: string; columnValues: Array<string | boolean | Record<string, string | boolean>>; outputNodeId: string; idempotencyKey: string }
const label = (value: string) => value.replace(/[._]/g, " ").replace(/([a-z0-9])([A-Z])/g, "$1 $2").toLowerCase()
  .replace(/\b(moic|ebitda|xirr|irr|npv|usd)\b/g, acronym => acronym.toUpperCase())
  .replace(/^./, first => first.toUpperCase())

export function UnderwritingSensitivityLab({ workspace, base, writable, onRefresh }: { workspace: UnderwritingWorkspace; base: UnderwritingRun; writable: boolean; onRefresh: () => void }) {
  const decimals = Object.values(base.inputSnapshot.values).filter((input) => input.shape === "scalar" && input.valueType === "decimal").sort((a, b) => a.nodeId.localeCompare(b.nodeId))
  const outputs = Object.keys(base.result.outputs).sort()
  const [rowNodeId, setRowNodeId] = useState(decimals[0]?.nodeId ?? "")
  const [rowRaw, setRowRaw] = useState("")
  const [columnNodeId, setColumnNodeId] = useState("")
  const [columnRaw, setColumnRaw] = useState("")
  const [outputNodeId, setOutputNodeId] = useState(outputs[0] ?? "")
  const [name, setName] = useState("")
  const [reviewed, setReviewed] = useState<ReviewedSweep | null>(null)
  const [selectedId, setSelectedId] = useState("")
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const existing = workspace.sensitivities.filter((item) => item.baseRunId === base.id)
  const activeId = selectedId || existing[0]?.id || ""
  const resource = useProductRequest({
    enabled: Boolean(activeId), key: activeId,
    load: async () => {
      const result = SensitivitySchema.parse(await centropyGet<unknown>(`underwriting/sensitivities/${activeId}`, { view: "grid" }))
      if (result.id !== activeId || result.baseRunId !== base.id) throw new Error("The sweep read did not match this base run.")
      checkSensitivityGrid(result)
      return result
    },
  })
  const sensitivity = resource.data?.id === activeId ? resource.data : null
  function review(event: FormEvent) {
    event.preventDefault()
    setError(null)
    const row = decimals.find((input) => input.nodeId === rowNodeId)
    const column = decimals.find((input) => input.nodeId === columnNodeId)
    if (!row || !outputs.includes(outputNodeId)) { setReviewed(null); setError("Select an available input and output."); return }
    try {
      if (!name.trim() || name.trim().length > 240) throw new Error("Name this sweep in 1–240 characters.")
      if (columnNodeId && (!column || columnNodeId === rowNodeId)) throw new Error("Choose a different column input.")
      const rowValues = parseSensitivityAxis(row, rowRaw)
      const columnValues = column ? parseSensitivityAxis(column, columnRaw) : []
      setReviewed({ baseRunId: base.id, name: name.trim(), rowNodeId, rowValues, columnNodeId, columnValues, outputNodeId, idempotencyKey: `centropy-sensitivity:${crypto.randomUUID()}` })
    } catch (cause) { setReviewed(null); setError(userMessage(cause, "The sweep cannot be reviewed.")) }
  }

  async function run() {
    if (!reviewed || !writable || busy || reviewed.baseRunId !== base.id) return
    setBusy(true); setError(null)
    try {
      const result = z.object({ id: UUID }).parse(await centropyPost<unknown>("underwriting/sensitivities", {
        baseRunId: reviewed.baseRunId,
        idempotencyKey: reviewed.idempotencyKey,
        definition: {
          schemaVersion: "underwriting-sensitivity.v1", name: reviewed.name,
          rowAxis: { nodeId: reviewed.rowNodeId, values: reviewed.rowValues },
          ...(reviewed.columnNodeId ? { columnAxis: { nodeId: reviewed.columnNodeId, values: reviewed.columnValues } } : {}),
          outputNodeIds: [reviewed.outputNodeId],
        },
      }))
      setSelectedId(result.id)
      setReviewed(null)
      onRefresh()
    } catch (cause) { setError(`${userMessage(cause, "Sensitivity run unavailable")} Retry keeps the same exact sweep and idempotency key.`) }
    finally { setBusy(false) }
  }

  return <section className="ct-sensitivity" aria-label="Underwriting sensitivity sweep">
    <span className="ct-scenario-lab__step">03 / Sensitivity</span>
    <h4>Trace a range of assumptions</h4>
    <p>Each cell is a persisted model run from base {base.id.slice(0, 8)}. This tool limits each axis to 20 values.</p>
    {decimals.length && outputs.length ? <form onSubmit={review}>
      <label>Sweep name<input value={name} maxLength={240} onChange={(event) => { setName(event.target.value); setReviewed(null) }} placeholder="Exit multiple range" /></label>
      <label>Row input<select value={rowNodeId} onChange={(event) => { setRowNodeId(event.target.value); if (event.target.value === columnNodeId) setColumnNodeId(""); setReviewed(null) }}>{decimals.map((input) => <option key={input.nodeId} value={input.nodeId}>{label(input.nodeId)}</option>)}</select></label>
      <label>Row values comma separated<input value={rowRaw} onChange={(event) => { setRowRaw(event.target.value); setReviewed(null) }} placeholder="4, 4.5, 5" /></label>
      <label>Column input<select value={columnNodeId} onChange={(event) => { setColumnNodeId(event.target.value); setReviewed(null) }}><option value="">One dimensional sweep</option>{decimals.filter((input) => input.nodeId !== rowNodeId).map((input) => <option key={input.nodeId} value={input.nodeId}>{label(input.nodeId)}</option>)}</select></label>
      {columnNodeId ? <label>Column values comma separated<input value={columnRaw} onChange={(event) => { setColumnRaw(event.target.value); setReviewed(null) }} placeholder="0.08, 0.10, 0.12" /></label> : null}
      <label>Output<select value={outputNodeId} onChange={(event) => { setOutputNodeId(event.target.value); setReviewed(null) }}>{outputs.map((id) => <option key={id} value={id}>{label(id)}</option>)}</select></label>
      <button type="submit" className="ct-scenario-lab__button">Review sweep</button>
    </form> : <p>No decimal inputs and outputs are available for a sensitivity sweep.</p>}
    {reviewed ? <div className="ct-scenario-lab__review"><span><span className="ct-facts"><span>Review changes</span><span>{reviewed.rowValues.length * (reviewed.columnValues.length || 1)} PERSISTED RUNS</span></span></span><strong>{reviewed.name}</strong><p>{label(reviewed.rowNodeId)}: {reviewed.rowValues.map(formatUnderwritingValue).join(", ")}</p>{reviewed.columnNodeId ? <p>{label(reviewed.columnNodeId)}: {reviewed.columnValues.map(formatUnderwritingValue).join(", ")}</p> : null}<p>Read {label(reviewed.outputNodeId)} from each completed cell.</p><button type="button" disabled={!writable || busy} onClick={() => void run()}>{busy ? "Running exact sweep…" : error ? "Retry exact sweep" : "Persist sensitivity sweep"}</button></div> : null}
    {error ? <p role="alert" className="ct-scenario-lab__error">{error}</p> : null}
    {existing.length || selectedId ? <div className="ct-sensitivity__results"><label>Persisted sweep<select value={activeId} onChange={(event) => setSelectedId(event.target.value)}>{selectedId && !existing.some((item) => item.id === selectedId) ? <option value={selectedId}>{selectedId.slice(0, 8)} refreshing source</option> : null}{existing.map((item) => <option key={item.id} value={item.id}>{item.name} {item.status}</option>)}</select></label>
      {resource.status === "loading" && !sensitivity ? <p>Reading persisted cells…</p> : null}
      {resource.error ? <p role="alert" className="ct-scenario-lab__error">{resource.error} <button type="button" onClick={resource.reload}>Retry read</button></p> : null}
      {sensitivity ? <SensitivityResults key={sensitivity.id} grid={sensitivity} baseOutputs={base.result.outputs} /> : null}
    </div> : null}
  </section>
}

export function SensitivityResults({ grid, baseOutputs }: {
  grid: z.infer<typeof SensitivitySchema>
  baseOutputs: UnderwritingRun["result"]["outputs"]
}) {
  const { rowAxis, columnAxis, outputNodeIds } = grid.definition
  const [selection, setSelection] = useState(outputNodeIds[0])
  const outputId = outputNodeIds.includes(selection) ? selection : outputNodeIds[0]
  const [inspect, setInspect] = useState<string | null>(null)
  const cells = useMemo(() => new Map(grid.cells.map(cell => [cell.rowIndex + ":" + cell.columnIndex, cell])), [grid.cells])
  const base = baseOutputs[outputId]
  const scale = useMemo(() => sensitivityScale(grid.cells, outputId, base?.unit, base?.currency),
    [grid.cells, outputId, base?.unit, base?.currency])
  const selected = grid.cells.find(cell => cell.runId === inspect)
  const exact = selected && sensitivityOutput(selected, outputId)
  const valueLabel = (value: string) => formatUnderwritingDisplayValue(value, base?.unit)
  return <>
    <p role="status"><span className="ct-facts"><span>{grid.cells.length} of {grid.cellCount} runs loaded</span><span>{grid.complete ? "Complete grid" : "Partial grid"}</span><span>{grid.status}</span></span></p>
    <label>Displayed output<select value={outputId} onChange={event => setSelection(event.target.value)}>
      {outputNodeIds.map(id => <option key={id} value={id}>{label(id)}</option>)}
    </select></label>
    <div className="ct-sensitivity__table-wrap" role="region" aria-label="Saved sensitivity results" tabIndex={0}>
      <table data-matrix={Boolean(columnAxis)}>
        <caption>
          <strong>{label(outputId)}{base?.currency ? " " + base.currency : ""}</strong>
          {scale ? <span><span className="ct-facts"><span>{scale.count} valid values</span><span>Scale {valueLabel(scale.low)} to {valueLabel(scale.high)}</span><span>Vertical line marks zero</span></span></span> : null}
          <span>Select a cell to inspect the saved run.</span>
        </caption>
        <thead><tr>
          <th scope="col">{label(rowAxis.nodeId)}{columnAxis ? " / " + label(columnAxis.nodeId) : ""}</th>
          {(columnAxis?.values ?? ["Output"]).map((value, index) => <th scope="col" key={index}>{formatUnderwritingValue(value)}</th>)}
        </tr></thead>
        <tbody>{rowAxis.values.map((rowValue, rowIndex) => <tr key={rowIndex}>
          <th scope="row">{formatUnderwritingValue(rowValue)}</th>
          {(columnAxis?.values ?? ["Output"]).map((_, columnIndex) => {
            const cell = cells.get(rowIndex + ":" + columnIndex)
            if (!cell) return <td key={columnIndex}>No recorded cell</td>
            const output = sensitivityOutput(cell, outputId)
            const bar = scale?.bars.get(cell.runId)
            const reason = cell.result.failure?.code ?? (cell.runValidity !== "VALID" ? cell.runValidity : cell.runStatus !== "SUCCEEDED" ? cell.runStatus : "Output missing")
            return <td key={columnIndex}>
              <button type="button" className="ct-sensitivity__cell" aria-pressed={inspect === cell.runId}
                onClick={() => setInspect(inspect === cell.runId ? null : cell.runId)}>
                {output ? formatUnderwritingDisplayValue(output.value, output.unit ?? base?.unit) : <span>{reason}</span>}
                {bar && scale ? <span aria-hidden="true" className="ct-sensitivity__scale">
                  <i data-negative={bar.negative} style={{ left: bar.start + "%", width: bar.width + "%" }} />
                  <b style={{ left: scale.origin + "%" }} />
                </span> : null}
              </button>
            </td>
          })}
        </tr>)}</tbody>
      </table>
    </div>
    {selected ? <section className="ct-sensitivity__source" aria-live="polite" aria-label="Selected sensitivity run">
      <strong><span className="ct-facts"><span>{label(outputId)}</span><span>{exact ? formatUnderwritingDisplayValue(exact.value, exact.unit ?? base?.unit) : "Unavailable"}</span></span></strong>
      {exact ? <span>Stored value <code>{formatUnderwritingValue(exact.value)}</code> {exact.currency ?? exact.unit ?? base?.unit}</span> : null}
      <span>{label(rowAxis.nodeId)} {formatUnderwritingValue(rowAxis.values[selected.rowIndex])}
        {columnAxis ? " " + label(columnAxis.nodeId) + " " + formatUnderwritingValue(columnAxis.values[selected.columnIndex]) : ""}</span>
      <span><span className="ct-facts"><span>{selected.runStatus}</span><span>{selected.runValidity}{selected.result.failure ? " " + selected.result.failure.code : ""}</span></span></span>
      <span>Run <code>{selected.runId}</code></span>
    </section> : null}
  </>
}

"use client"

import { useSourceReview, type ReviewProps } from "./use-source-review"

import { useEffect, useRef, useState } from "react"
import { z } from "zod"
import { VisualDocument } from "../../../../finnor-os/packages/shared-types/src/interactive-visual"
import VisualReply from "./VisualReply"
import { centropyGet, centropyPost } from "../lib/api"
import { userMessage } from "../lib/user-message"

const response = z.object({ run: z.object({
  id: z.string().uuid(), kind: z.literal("modal_execute"),
  request: z.object({ kind: z.literal("modal_execute"), code: z.string() }),
  status: z.enum(["QUEUED", "RUNNING", "WAITING_PROVIDER", "SUCCEEDED", "FAILED", "UNKNOWN", "CANCELLED"]),
  failureCode: z.string().nullable(), result: z.unknown(),
}) })
type Run = z.infer<typeof response>["run"]

const receipt = z.object({
  schema: z.literal("finnor.modal-execution.v1"), terminationAcknowledged: z.literal(true),
  executionStatus: z.enum(["PROGRAM_COMPLETED", "PROGRAM_FAILED"]),
  program: z.object({ stdoutBase64: z.string().max(1398104), stderrBase64: z.string().max(174764),
    exitCode: z.number().int(), failure: z.string().nullable() }),
})
const decode = (data: string) => new TextDecoder().decode(Uint8Array.from(atob(data), c => c.charCodeAt(0)))

export function computeOutput(result: unknown) {
  const parsed = receipt.safeParse(result)
  if (!parsed.success) return null
  const { program, executionStatus } = parsed.data
  try {
    return { ok: executionStatus === "PROGRAM_COMPLETED" && program.exitCode === 0 && program.failure === null,
      stdout: decode(program.stdoutBase64), stderr: decode(program.stderrBase64), exit: program.exitCode }
  } catch { return null }
}

// Only decode successful, terminated runs. The stdout contract cannot embed
// an executable string or request server actions, even on a restored run.
export function computeVisual(output: ReturnType<typeof computeOutput>) {
  if (!output?.ok || output.stdout.length > 32000 || !output.stdout.trimStart().startsWith("{")) return
  try {
    const parsed = VisualDocument.safeParse(JSON.parse(output.stdout))
    if (parsed.success) return parsed.data
  } catch { /* ordinary stdout */ }
}

const visualExample = `import json
items = [{"label": f"Year {i}", "value": round(100 * 1.08 ** i, 2),
          "detail": "Example with 8% annual growth."} for i in range(8)]
print(json.dumps({"version": 1, "pages": [
    {"title": "Compound growth", "mode": "compare",
     "tone": "lime", "unit": "USD", "items": items}
]}))`

export async function lastProgram(signal: AbortSignal): Promise<Run | null> {
  const kind = "modal_execute"
  const listing = z.object({ runs: z.array(z.object({ id: z.string().uuid(), kind: z.literal(kind) })).max(1) })
  const { runs } = listing.parse(await centropyGet("capabilities/runs", { kind, limit: "1" }, signal))
  const id = runs[0]?.id
  if (!id) return null
  const { run } = response.parse(await centropyGet("capabilities/runs/" + id, undefined, signal))
  if (run.id !== id) throw new Error("Unexpected saved program.")
  return run
}

export function ComputeDesk({ review, onAccepted }: ReviewProps = {}) {
  const [code, setCode] = useState("")
  const [run, setRun] = useState<Run | null>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState("")
  const intent = useRef<{ code: string; key: string } | null>(null)
  const controller = useRef<AbortController | null>(null)
  useEffect(() => () => controller.current?.abort(), [])
  const active = run && ["QUEUED", "RUNNING", "WAITING_PROVIDER"].includes(run.status)
  useSourceReview(review, busy || !!active || run?.status === "UNKNOWN" || !!intent.current, setCode, "ct-python-code")
  async function submit() {
    if (controller.current || active || run?.status === "UNKNOWN") return
    if (intent.current?.code !== code) intent.current = { code, key: crypto.randomUUID() }
    const control = new AbortController()
    controller.current = control
    setBusy(true); setRun(null); setError("")
    try {
      const { run: next } = response.parse(await centropyPost("capabilities/runs", {
        kind: "modal_execute", code, sources: [], stdin: "", timeoutMs: 60000, idempotencyKey: intent.current.key,
      }, control.signal))
      if (next.request.code !== code) throw new Error("Unexpected program")
      if (!control.signal.aborted) { setRun(next); intent.current = null; onAccepted?.(code) }
    } catch (cause) {
      if (!control.signal.aborted) setError(userMessage(cause, "Submission unconfirmed.") + " Retry unchanged code to reuse the same submission key.")
    } finally {
      controller.current = null
      if (!control.signal.aborted) setBusy(false)
    }
  }
  async function restore() {
    if (controller.current || active || code.trim() || intent.current) return
    const control = new AbortController()
    controller.current = control
    setBusy(true)
    setError("")
    try {
      const saved = await lastProgram(control.signal)
      if (control.signal.aborted) return
      if (!saved) { setError("No saved Python run yet."); return }
      setCode(saved.request.code)
      setRun(saved)
    } catch (cause) {
      if (!control.signal.aborted) setError(userMessage(cause, "Could not load the saved Python run."))
    } finally {
      controller.current = null
      if (!control.signal.aborted) setBusy(false)
    }
  }
  const [refresh, setRefresh] = useState(0)
  useEffect(() => {
    if (!run || (!active && run.status !== "UNKNOWN")) return
    const control = new AbortController()
    const stop = Date.now() + 75000
    let timer: ReturnType<typeof setTimeout>
    async function read(current: Run) {
      try {
        const { run: next } = response.parse(await centropyGet("capabilities/runs/" + current.id, undefined, control.signal))
        if (next.id !== current.id || next.request.code !== current.request.code) throw new Error("Unexpected run")
        if (control.signal.aborted) return
        if (next.status !== current.status) { setRun(next); return }
        if (current.status === "UNKNOWN") return
        if (Date.now() >= stop) { setError("Still waiting for the saved run. Refresh to check its status."); return }
        timer = setTimeout(() => void read(current), 2500)
      } catch {
        if (!control.signal.aborted) setError("Status unavailable. Refresh this run without submitting again.")
      }
    }
    timer = setTimeout(() => void read(run), 1500)
    return () => { clearTimeout(timer); control.abort() }
  }, [active, run, refresh])
  const output = run?.status === "SUCCEEDED" ? computeOutput(run.result) : null
  const visual = computeVisual(output)
  return <section className="ct-source-diagnostics" aria-label="Python computation">
    <p>Only this code goes to the isolated Python environment. It runs offline and uses workspace credits.</p>
    <label>Python code<textarea id="ct-python-code" rows={4} style={{ width: "100%", fontFamily: "monospace" }} value={code}
      disabled={busy || Boolean(active) || run?.status === "UNKNOWN"} spellCheck={false} maxLength={100000}
      onChange={event => { setCode(event.target.value); setError(""); setRun(null) }} /></label>
    <button type="button" onClick={() => void submit()} disabled={busy || Boolean(active) || run?.status === "UNKNOWN" ||
      !code.trim() || new TextEncoder().encode(code).length > 100000}>{busy ? (code.trim() ? "Submitting…" : "Loading…") : "Run Python"}</button>
    {!code.trim() && !intent.current && <button type="button" disabled={busy || Boolean(active)}
      onClick={() => void restore()}>Load last Python run</button>}
    {!code.trim() && !intent.current && <button type="button" disabled={busy || Boolean(active)}
      onClick={() => { setCode(visualExample); setRun(null); setError("") }}>Insert interactive example</button>}
    {error && <p role="alert">{error}</p>}
    {run && <div aria-live="polite">
      <small>Run {run.id}</small>
      {output ? <>
        <p><span className="ct-facts"><span>{output.ok ? "Program completed" : "Program failed"}</span><span>exit {output.exit}</span><span>sandbox terminated</span></span></p>
        {visual ? <>
          <VisualReply key={run.id} source="python" document={visual} />
          <details><summary>Program output</summary><pre style={{ whiteSpace: "pre-wrap", overflowWrap: "anywhere" }}>{output.stdout}</pre></details>
        </> : <pre style={{ whiteSpace: "pre-wrap", overflowWrap: "anywhere" }}>{output.stdout || "(no output)"}</pre>}
        {output.stderr && <pre style={{ whiteSpace: "pre-wrap" }}>{output.stderr}</pre>}
      </> : <p>{run.status === "SUCCEEDED" ? "Program output could not be verified." :
        run.status === "UNKNOWN" ? "Outcome unknown. Check this run before retrying." : run.status.replaceAll("_", " ")} {run.failureCode}</p>}
      {(active || run.status === "UNKNOWN") && <button type="button" onClick={() => { setError(""); setRefresh(n => n + 1) }}>Refresh run</button>}
    </div>}
  </section>
}

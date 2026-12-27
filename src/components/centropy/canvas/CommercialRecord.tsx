"use client"

import { useRef, useState } from "react"
import { z } from "zod"
import type { CanvasChoices } from "../../../../finnor-os/apps/api/lib/canvas-choices"
import { readOriginal } from "../controls/original-record"
import { centropyPost } from "../lib/api"
import { userMessage } from "../lib/user-message"
import { usePrivateRequestScope } from "../lib/use-private-request-scope"

const id = z.string().uuid()
const kind = z.enum(["custodian", "register", "mandate", "seller", "lender"])
const statement = z.object({
  schema: z.literal("commercial-financing.v1"), workId: id, evidenceWorkId: id, tenantId: id, principalId: id,
  revision: z.number().int().positive(), rightsRevision: z.number().int(), keyId: id, entityId: id,
  effectiveAt: z.number().int(), expires: z.number().int(), source: z.object({ kind }),
})
const receipt = z.object({ workId: id, kind, revision: z.number().int(), authorityGranted: z.literal(false) })
type Pending = { original: Record<string, unknown>; record: z.infer<typeof statement>; target: string }

export function CommercialRecord({ view, live }: { view: CanvasChoices; live: () => boolean }) {
  const scope = usePrivateRequestScope(JSON.stringify([view.workId, view.planRevisionId, view.decisionDigest, view.authorityRevision]))
  const [pending, setPending] = useState<Pending | null>(null)
  const [busy, setBusy] = useState(false)
  const [message, setMessage] = useState("")
  const [error, setError] = useState("")
  const serial = useRef(0)
  const sending = useRef(false)
  const current = () => scope.isCurrent(scope.key) && live()
  const valid = (s: Pending["record"]) => s.tenantId === view.tenantId && s.principalId === view.employeeId &&
    s.workId === view.workId && s.evidenceWorkId !== view.workId && s.rightsRevision === view.authorityRevision &&
    s.effectiveAt <= Date.now() && Date.now() < Math.min(s.expires, Date.parse(view.latestExclusive))

  async function review(file?: File) {
    const generation = ++serial.current
    setPending(null)
    setMessage("")
    setError("")
    if (!file || sending.current) return
    try {
      const original = await readOriginal(file, { properties: { statement: {}, signature: {} }, required: ["statement", "signature"] }, {}, 65536)
      if (generation !== serial.current || !current()) return
      const record = statement.parse(original.statement)
      if (!valid(record) || !z.string().regex(/^[A-Za-z0-9_-]{86}$/).safeParse(original.signature).success) throw new Error()
      const target = ["custodian", "register"].includes(record.source.kind) ? record.evidenceWorkId : record.workId
      setPending({ original, record, target })
    } catch {
      if (generation === serial.current && current()) setError("Choose an unexpired signed financing statement for this Work, owner and rights revision (up to 64 KiB).")
    }
  }
  async function submit() {
    if (!pending || sending.current) return
    if (!current() || !valid(pending.record)) {
      setPending(null)
      setError("This review expired. Refresh the Work before selecting a statement.")
      return
    }
    sending.current = true
    setBusy(true)
    try {
      const result = receipt.parse(await centropyPost("works/" + pending.target, pending.original))
      if (result.workId !== pending.target || result.kind !== pending.record.source.kind || result.revision !== pending.record.revision)
        throw new Error("The receipt did not match this statement.")
      if (scope.isCurrent(scope.key)) setMessage("Statement recorded " + result.kind + " revision " + result.revision + ". No payment authority was granted.")
    } catch (cause) {
      if (scope.isCurrent(scope.key)) setError(userMessage(cause, "Could not confirm the statement.") + " Refresh the evidence before retrying.")
    } finally {
      sending.current = false
      if (scope.isCurrent(scope.key)) { setBusy(false); setPending(null) }
    }
  }
  return <details>
    <summary>Record a signed financing statement</summary>
    <p>Only an original statement issued for this decision can be recorded. The server verifies the signer and current authority.</p>
    <label>Signed statement<input type="file" accept=".json,application/json" disabled={busy || !scope.allowed}
      onChange={e => { void review(e.currentTarget.files?.[0]); e.currentTarget.value = "" }} /></label>
    {error && <p role="alert">{error}</p>}
    {message && <p role="status">{message}</p>}
    {pending && <div>
      <strong><span className="ct-facts"><span>{pending.record.source.kind}</span><span>revision {pending.record.revision}</span></span></strong>
      <p><span className="ct-facts"><span>Record on Work {pending.target}</span><span>expires {new Date(pending.record.expires).toLocaleString()}</span></span></p>
      <pre style={{ whiteSpace: "pre-wrap", overflowWrap: "anywhere", maxHeight: "20rem", overflowY: "auto" }}>{JSON.stringify(pending.original.statement, null, 2)}</pre>
      <button type="button" disabled={busy} onClick={() => setPending(null)}>Cancel</button>
      <button type="button" disabled={busy} onClick={() => void submit()}>{busy ? "Checking…" : "Confirm and record statement"}</button>
    </div>}
  </details>
}

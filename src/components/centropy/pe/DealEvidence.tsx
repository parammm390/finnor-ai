"use client"

import { useRef, useState } from "react"
import { z } from "zod"
import { centropyPost } from "../lib/api"
import { usePrivateRequestScope } from "../lib/use-private-request-scope"
import { userMessage } from "../lib/user-message"
import type { CompanyBrainNode, CompanyBrainObjectRef, PeWorldRootRef } from "./contracts"

const rootSchema = z.object({ entityType: z.literal("pe_deal"), entityId: z.string().uuid() })
const belief = z.object({
  schema: z.literal("finnor.belief-view.v1"),
  root: rootSchema,
  pin: z.object({ root: rootSchema, knowledgeAt: z.string().datetime({ offset: true }), dependencyDigest: z.string() }).passthrough(),
  claims: z.array(z.unknown()),
  contradictions: z.array(z.object({ reason: z.string() })),
  coverage: z.object({ canonicalStatus: z.string(), truncated: z.boolean() }),
})
const check = z.object({
  status: z.enum(["CURRENT", "UNAVAILABLE", "INVALIDATED"]), reason: z.string(), executionAuthorityGranted: z.literal(false),
})
type Evidence = { count: number; coverage: string; conflicts: string[]; checked: string; sources: number; current: boolean; reason: string }

export function DealEvidence({ root, subject }: { root: PeWorldRootRef; subject: CompanyBrainObjectRef }) {
  const scope = usePrivateRequestScope(JSON.stringify([root, subject]))
  const [result, setResult] = useState<Evidence | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [pending, setPending] = useState(false)
  const lock = useRef(false)
  async function inspect() {
    if (!scope.allowed || lock.current) return
    const current = () => scope.isCurrent(scope.key)
    lock.current = true
    setPending(true)
    setError(null)
    setResult(null)
    try {
      const [{ context }, { object }] = await Promise.all([
        centropyPost<{ context: { root: PeWorldRootRef; selectedObject: CompanyBrainObjectRef } }>(
          "company-brain/context", { root, selectedObject: subject, workId: null }),
        centropyPost<{ object: CompanyBrainNode }>("company-brain/object", { root, ref: subject }),
      ])
      if (!current()) return
      if (!Array.isArray(object?.provenanceRefs) || context.root.entityId !== root.entityId || context.root.entityType !== root.entityType ||
          [context.selectedObject, object.ref].some(ref => ref.id !== subject.id || ref.type !== subject.type || ref.owner !== subject.owner)) {
        throw new Error("Could not confirm this deal.")
      }
      const view = belief.parse(await centropyPost("company-brain/belief-view", { root }))
      if (!current()) return
      if (view.root.entityId !== root.entityId || view.pin.root.entityId !== root.entityId) throw new Error("The evidence scope changed.")
      const status = check.parse(await centropyPost("company-brain/belief-pin", view.pin))
      if (!current()) return
      setResult({ count: view.claims.length, coverage: view.coverage.truncated ? "limited" : view.coverage.canonicalStatus.toLowerCase(),
        checked: view.pin.knowledgeAt, sources: object.provenanceRefs.length, current: status.status === "CURRENT",
        conflicts: view.contradictions.map(row => row.reason), reason: status.reason.toLowerCase().replaceAll("_", " ") })
    } catch (cause) {
      if (current()) setError(userMessage(cause, "The evidence could not be confirmed."))
    } finally {
      lock.current = false
      if (current()) setPending(false)
    }
  }
  return <div>
    <button type="button" onClick={() => void inspect()} disabled={pending || !scope.allowed}>
      {pending ? "Checking evidence…" : result ? "Recheck evidence" : "Check evidence"}
    </button>
    {error && <p role="alert">{error}</p>}
    {result && <div role="status">
      <strong>{result.current ? "Evidence current at check" : "Evidence could not be verified"}</strong>
      {result.current ? <p><span className="ct-facts"><span>{result.count} {result.count === 1 ? "claim" : "claims"}</span><span>{result.sources} source {result.sources === 1 ? "reference" : "references"}</span><span>{result.conflicts.length} {result.conflicts.length === 1 ? "conflict" : "conflicts"}</span></span></p> : <p>{result.reason}</p>}
      <small><span className="ct-facts"><span>{result.coverage} coverage</span><span>{new Date(result.checked).toLocaleString()}</span></span></small>
    </div>}
  </div>
}

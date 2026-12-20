"use client"

import { useState } from "react"
import { z } from "zod"
import { centropyGet, centropyPost } from "../lib/api"

const grant = z.object({ kind: z.string(), capability: z.string() })
const access = z.object({
  verifierReady: z.boolean(),
  data: z.object({
    page: z.object({ totalCount: z.number().int(), hasMore: z.literal(false) }),
    workers: z.array(z.object({
      key: z.string(), profileStatus: z.string(),
      activeRevision: z.object({ capabilityGrants: z.array(grant) }).nullable(),
    })),
  }),
})
const key = "public-web-research"
const search = { kind: "action", capability: "search_web" }
const check = { kind: "check", capability: "check:objective_success" }

export function researchSetup(value: unknown) {
  const { data, verifierReady } = access.parse(value)
  if (data.page.totalCount !== data.workers.length) throw new Error("Incomplete profile read")
  const enabled = data.workers.some(worker => worker.profileStatus === "enabled" &&
    worker.activeRevision?.capabilityGrants.some(g => g.kind === search.kind && g.capability === search.capability))
  if (enabled && verifierReady) return "ready"
  if (enabled || data.workers.some(worker => worker.key === key)) return "existing"
  return verifierReady ? "search" : "both"
}

type Phase = ReturnType<typeof researchSetup> | "idle" | "busy" | "unknown"

export function PublicResearchSetup() {
  const [phase, setPhase] = useState<Phase>("idle")
  async function review(save: boolean) {
    setPhase("busy")
    try {
      const current = researchSetup(await centropyGet("workforce/profiles"))
      if (!save || current !== phase || (current !== "search" && current !== "both")) {
        setPhase(current)
        return
      }
      const capabilityGrants = current === "both" ? [search, check] : [search]
      const saved = z.object({
        profile: z.object({ key: z.literal(key), status: z.literal("enabled") }),
        revision: z.object({ status: z.literal("active"), capabilityGrants: z.array(grant) }),
      }).parse(await centropyPost("workforce/profiles", {
        key, name: "Public web research", capabilityGrants, maxConcurrentAssignments: 2,
      }))
      const actual = saved.revision.capabilityGrants
      if (actual.length !== capabilityGrants.length || !capabilityGrants.every(g =>
        actual.some(a => a.kind === g.kind && a.capability === g.capability))) throw new Error("Unexpected grant")
      setPhase("ready")
    } catch { setPhase("unknown") }
  }
  if (phase === "ready") return <p role="status">Search and completion checks are enabled. Select Continue to resume this Work.</p>
  if (phase === "existing") return <p role="status">A research profile already exists. Review specialist access before continuing.</p>
  if (phase === "busy") return <p role="status">Checking workspace access…</p>
  return <div className="ct-objective__actions">
    {phase === "search" || phase === "both" ? <>
      <p>Enable public search for this workspace? Authorized Work can send search terms to external search providers.
        {phase === "both" ? " This specialist can also check whether Work is complete." : ""}
        {" "}No browser or business changes are granted. Work stays paused until you continue.</p>
      <button type="button" onClick={() => void review(true)}>{phase === "both" ? "Enable search and completion checks" : "Enable public search"}</button>
      <button type="button" onClick={() => setPhase("idle")}>Cancel</button>
    </> : <>
      {phase === "unknown" ? <p role="alert">Access could not be confirmed. Check current profiles before retrying.</p> : null}
      <button type="button" onClick={() => void review(false)}>Review public search access</button>
    </>}
  </div>
}

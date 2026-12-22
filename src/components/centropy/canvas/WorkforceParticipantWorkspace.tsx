"use client"

import { lazy, Suspense, useEffect, useState } from "react"
import { useSearchParams } from "next/navigation"
import Link from "next/link"
import { z } from "zod"
import { useCentropyAuth } from "../lib/centropy-auth"
import { usePrivateRequestScope } from "../lib/use-private-request-scope"
import { centropyGet, centropyPost } from "../lib/api"
import { WorkforceExecutionPanel } from "./WorkforceExecutionPanel"
import { RealWorldServicePanel } from "../world/RealWorldServicePanel"
import { GrowthBusinessInvitations } from "../world/GrowthOperatingProgramPanel"
import { userMessage } from "../lib/user-message"
import "../centropy-theme.css"
import "./participants.css"

const TrialObservation = lazy(() => import("./TrialObservation").then(module => ({ default: module.TrialObservation })))
const OrganizationTransformationPanel = lazy(() => import("./OrganizationTransformationPanel").then(module => ({ default: module.OrganizationTransformationPanel })))

const enrollment = z.object({ id: z.string().uuid(), contactId: z.string().uuid(),
  recipientPrincipalId: z.string().uuid(), purpose: z.string(), validUntil: z.string(),
  proposalDigest: z.string(), status: z.enum(["PROPOSED", "CONFIRMED", "REVOKED", "EXPIRED"]), revision: z.number().int().nonnegative() })
const enrollments = z.object({ complete: z.literal(true), data: z.array(enrollment).max(128) })
export function WorkforceParticipantWorkspace() {
  const auth = useCentropyAuth(), query = useSearchParams()
  const candidate = z.string().uuid().safeParse(query.get("workId")), workId = candidate.success ? candidate.data : null
  const { isCurrent, key: scopeKey, allowed, invalidate } = usePrivateRequestScope("workforce-participant:" + (workId ?? "enrollments"), "WORKFORCE_PARTICIPANT")
  const [read, setRead] = useState<{ key: string; data: z.infer<typeof enrollment>[] } | null>(null)
  const [error, setError] = useState<{ key: string; message: string } | null>(null)
  const [refresh, setRefresh] = useState(0), [busy, setBusy] = useState<string | null>(null)
  useEffect(() => {
    const key = scopeKey
    let cancelled = false
    if (allowed && navigator.onLine && document.visibilityState !== "hidden") void centropyGet("workforce/participants").then(value => {
      const result = enrollments.parse(value)
      if (!cancelled && isCurrent(key)) setRead({ key, data: result.data })
    }).catch(cause => {
      if (!cancelled && isCurrent(key)) setError({ key, message: userMessage(cause, "Enrollment unavailable") })
    })
    const withdraw = () => { setRead(null); setError(null); invalidate() }
    window.addEventListener("offline", withdraw)
    window.addEventListener("online", withdraw)
    document.addEventListener("visibilitychange", withdraw)
    return () => { cancelled = true; window.removeEventListener("offline", withdraw); window.removeEventListener("online", withdraw)
      document.removeEventListener("visibilitychange", withdraw) }
  }, [allowed, scopeKey, isCurrent, invalidate, refresh])
  async function respond(item: z.infer<typeof enrollment>, action: "CONFIRM" | "REVOKE") {
    if (busy === scopeKey || !isCurrent(scopeKey)) return
    const key = scopeKey
    setBusy(key); setRead(null); setError(null)
    try {
      await centropyPost("workforce/participants/" + item.id, { action, proposalDigest: item.proposalDigest,
        expectedRevision: item.revision, idempotencyKey: "workforce-enrollment-ui:" + crypto.randomUUID() })
      if (isCurrent(key)) setRefresh(value => value + 1)
    } catch (cause) {
      if (isCurrent(key)) setError({ key, message: userMessage(cause, "Response uncertain; refresh before retry") })
    } finally { if (isCurrent(key)) setBusy(null) }
  }
  return <main className="ct-participant" aria-label="Your accountable workforce contracts">
    <nav aria-label="Workforce navigation">
      {auth.role === "owner" && <Link href="/centropy">← Back to Centropy</Link>}
      <Link href="/centropy/desk">Employee desk</Link>
      {auth.session ? <button type="button" onClick={() => void auth.signOut()}>Sign out</button> : <Link href="/centropy/login">Sign in</Link>}
    </nav>
    <div className="ct-participant__body">
    <header><small>WORKFORCE</small><h1>Your workforce contracts</h1>
      <p>Review invitations and confirm how your identity is used. Opening this page grants no additional access.</p></header>
    {!allowed ? <p role="status">{auth.roleError ?? auth.authError ?? "Verify your authenticated role to read your contracts."}</p> : <>
      {workId ? <WorkforceExecutionPanel key={scopeKey + workId} workId={workId} participant /> :
        <p className="ct-participant__tip">To see a specific assignment, open the Work link sent to you.</p>}
      {workId && !auth.loading && !auth.roleLoading && auth.role !== "owner" ? <Suspense fallback={<p role="status">Opening your organization process offers…</p>}>
        <OrganizationTransformationPanel key={`organization:${scopeKey}:${workId}`} workId={workId} />
      </Suspense> : null}
      {workId && auth.session && <Suspense fallback={null}>
        <TrialObservation key={scopeKey + workId} workId={workId} principal={auth.session.user.id} />
      </Suspense>}
      <section aria-label="Your external identity enrollments"><h2>Identity confirmations</h2>
        <p>Confirm only your actual identity and stated purpose. Enrollment is not acceptance of any assignment, employment, payment or a new grant.</p>
        {read?.key === scopeKey && !read.data.length && <p>No identity confirmations to review.</p>}
        {read?.key === scopeKey ? read.data.map(item => <article key={item.id}>
          <h3>{item.status.toLowerCase()}: {item.purpose}</h3>
          <p>Contact {item.contactId}. Valid until {item.validUntil}. Exact proposal {item.proposalDigest}.</p>
          {item.recipientPrincipalId === auth.session?.user.id && item.status === "PROPOSED" ?
            <button type="button" disabled={busy === scopeKey} onClick={() => void respond(item, "CONFIRM")}>Confirm my existing identity binding</button> : null}
          {item.status === "PROPOSED" || item.status === "CONFIRMED" ? <button type="button" disabled={busy === scopeKey} onClick={() => void respond(item, "REVOKE")}>Revoke this binding without erasing obligations</button> : null}
        </article>) : error?.key !== scopeKey && <p role="status">Reading current enrollments…</p>}
        {error?.key === scopeKey ? <p role="alert">{error.message}</p> : null}
      </section>
      <aside className="ct-invitations" aria-label="Invitations">
        <h2>Invitations</h2>
        <GrowthBusinessInvitations key={scopeKey} contextKey={scopeKey} workId={workId ?? undefined} />
        <details><summary>Service invitations and reports</summary><RealWorldServicePanel participant /></details>
      </aside>
    </>}
    </div>
  </main>
}

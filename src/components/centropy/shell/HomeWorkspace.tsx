"use client"

import { lazy, Suspense, useSyncExternalStore } from "react"
import { useCentropyAuth } from "../lib/centropy-auth"
import { LoadingWorkspace, SignedOutWorkspace } from "./WorkspaceEntry"

const PrivateHome = lazy(() => import("./PrivateHome"))
const subscribe = () => () => {}
const client = () => true
const server = () => false

export function HomeWorkspace() {
  const auth = useCentropyAuth()
  // The parent can resolve the session before a streamed page hydrates.
  const hydrated = useSyncExternalStore(subscribe, client, server)
  if (!hydrated || auth.loading) return <LoadingWorkspace />
  if (!auth.session && !auth.authError && !auth.roleError) return <SignedOutWorkspace />
  // Load the workspace alongside role verification. Its own admission,
  // recovery and private-scope checks still decide which UI can mount.
  return <Suspense fallback={<LoadingWorkspace />}><PrivateHome /></Suspense>
}
